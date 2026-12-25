/**
 * Chapter 03 tests: Tool Runtime - the pipeline (prepare/validate/execute/normalize),
 * hooks (beforeToolCall/afterToolCall), tool_execution_* events, and batch termination semantics.
 * Driven by a streaming mock LLM (offline).
 */
import { describe, expect, it } from "vitest";
import { agentLoop, runAgentLoop } from "../src/agent-loop.ts";
import type { AgentEventSink } from "../src/tool-runtime.ts";
import type { LLMAdapter, LLMRequest } from "../../00-minimal-llm-call/src/index.ts";
import type {
  AgentContext,
  AgentEvent,
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  Tool,
} from "../../00-minimal-llm-call/src/index.ts";
import { createCalculatorTool, createEchoTool } from "../../00-minimal-llm-call/src/index.ts";

/** Streaming mock LLM: returns event sequences turn by turn following scripted steps. */
class ScriptedLlm implements LLMAdapter {
  private steps: (AssistantMessageEvent[])[];
  private next = 0;
  readonly inputs: LLMRequest[] = [];

  constructor(steps: (AssistantMessageEvent[])[]) {
    this.steps = steps;
  }

  async *complete(input: LLMRequest): AsyncIterable<AssistantMessageEvent> {
    // Snapshot the messages at request time (the loop pushes into the same array reference), used to assert that "subsequent LLM requests are not polluted"
    this.inputs.push({ ...input, messages: [...input.messages] });
    const events = this.steps[Math.min(this.next, this.steps.length - 1)];
    this.next++;
    yield* events;
  }

  get callCount(): number {
    return this.next;
  }
}

function textStream(text: string, stopReason: AssistantMessage["stopReason"] = "end_turn"): AssistantMessageEvent[] {
  return [
    { type: "start", partial: { role: "assistant", stopReason } },
    { type: "done", partial: { role: "assistant", stopReason, text: text || undefined } },
  ];
}

/** Tool call stream: supports any number of tool calls (a single model reply can carry multiple toolCalls). */
function toolStream(calls: { id: string; name: string; args: Record<string, unknown> }[]): AssistantMessageEvent[] {
  const partial: AssistantMessage = {
    role: "assistant",
    stopReason: "tool_use",
    toolCalls: calls.map((c) => ({ id: c.id, name: c.name, arguments: c.args })),
  };
  return [
    { type: "start", partial },
    ...calls.map((c) => ({ type: "toolcall_start" as const, partial })),
    { type: "done", partial },
  ];
}

class EventRecorder {
  readonly events: AgentEvent[] = [];
  readonly sink: AgentEventSink = (event) => {
    this.events.push(event);
  };
  get types(): string[] {
    return this.events.map((e) => e.type);
  }
  get toolEvents(): AgentEvent[] {
    return this.events.filter((e) => e.type.startsWith("tool_execution"));
  }
}

const echo = createEchoTool();
const calculator = createCalculatorTool();

function baseContext(tools: Tool[] = [echo, calculator]): AgentContext {
  return { systemPrompt: "Assistant", messages: [], tools };
}

describe("Tool Runtime (Chapter 03)", () => {
  it("validation guard: wrong argument type → error result, the tool is never executed", async () => {
    let executed = 0;
    const guarded: Tool<{ a: number; b: number }> = {
      ...calculator,
      async execute(args: { a: number; b: number }) {
        executed++;
        return calculator.execute(args);
      },
    };
    const llm = new ScriptedLlm([
      toolStream([{ id: "c1", name: "calculator", args: { a: "not a number", b: 2 } }]),
      textStream("Bad arguments"),
    ]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop([{ role: "user", text: "Calculate" }], baseContext([guarded]), { model: "m" }, llm, recorder.sink);

    expect(executed).toBe(0);
    const result = messages.find((m) => m.role === "toolResult");
    expect(result).toMatchObject({ isError: true, toolName: "calculator" });
    expect(result?.text).toContain("argument validation failed");
    expect(llm.callCount).toBe(2); // the model continues after the error result is sent back
  });

  it("validation guard: missing required argument → error result", async () => {
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "echo", args: {} }]), textStream("Missing argument")]);
    const messages = await runAgentLoop([{ role: "user", text: "hi" }], baseContext(), { model: "m" }, llm, () => {});

    expect(messages.find((m) => m.role === "toolResult")?.text).toContain("missing required argument");
  });

  it("beforeToolCall hook: block → error result, tool not executed", async () => {
    let executed = 0;
    const guarded: Tool<{ text: string }> = {
      ...echo,
      async execute(args: { text: string }) {
        executed++;
        return echo.execute(args);
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "echo", args: { text: "hi" } }]), textStream("Blocked")]);
    const messages = await runAgentLoop(
      [{ role: "user", text: "hi" }],
      baseContext([guarded]),
      {
        model: "m",
        beforeToolCall: async () => ({ block: true, reason: "blocked by test" }),
      },
      llm,
      () => {},
    );

    expect(executed).toBe(0);
    expect(messages.find((m) => m.role === "toolResult")).toMatchObject({ isError: true, text: "blocked by test" });
  });

  it("afterToolCall hook: field-level override of content and terminate", async () => {
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "echo", args: { text: "hi" } }]), textStream("After override")]);
    const messages = await runAgentLoop(
      [{ role: "user", text: "hi" }],
      baseContext(),
      {
        model: "m",
        afterToolCall: async ({ result }) => ({ content: `rewritten: ${result.content}`, terminate: true }),
      },
      llm,
      () => {},
    );

    const result = messages.find((m) => m.role === "toolResult");
    expect(result?.text).toBe("rewritten: hi");
    expect(result?.terminate).toBe(true);
  });

  it("tool_execution_* events: start/end always emitted, update emitted on onUpdate", async () => {
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "echo", args: { text: "hi" } }]), textStream("done")]);
    const recorder = new EventRecorder();
    await runAgentLoop([{ role: "user", text: "hi" }], baseContext(), { model: "m" }, llm, recorder.sink);

    const types = recorder.toolEvents.map((e) => e.type);
    expect(types).toContain("tool_execution_start");
    expect(types).toContain("tool_execution_end");
    expect(types).not.toContain("tool_execution_update"); // echo does not call onUpdate
  });

  it("onUpdate: partial update during tool execution → tool_execution_update event", async () => {
    const streaming: Tool = {
      name: "slow",
      description: "Runs in steps",
      parameters: { type: "object", properties: {} },
      async execute(_args, onUpdate) {
        onUpdate?.({ content: "step 1 done" });
        onUpdate?.({ content: "step 2 done" });
        return { content: "all done" };
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "slow", args: {} }]), textStream("done")]);
    const recorder = new EventRecorder();
    await runAgentLoop([{ role: "user", text: "hi" }], baseContext([streaming]), { model: "m" }, llm, recorder.sink);

    const updates = recorder.toolEvents.filter((e) => e.type === "tool_execution_update");
    expect(updates).toHaveLength(2);
    if (updates[0]?.type === "tool_execution_update") {
      expect(updates[0].partialResult).toMatchObject({ content: "step 1 done" });
    }
  });

  it("normalize: details/usage/terminate/addedToolNames end up in the tool result message", async () => {
    const rich: Tool = {
      name: "rich",
      description: "Returns a structured result",
      parameters: { type: "object", properties: {} },
      async execute() {
        return {
          content: "processing done",
          details: { rows: 42 },
          usage: { inputTokens: 10, outputTokens: 5 },
          terminate: true,
          addedToolNames: ["echo"],
        };
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "rich", args: {} }]), textStream("done")]);
    const messages = await runAgentLoop([{ role: "user", text: "hi" }], baseContext([rich]), { model: "m" }, llm, () => {});

    const result = messages.find((m) => m.role === "toolResult");
    expect(result).toMatchObject({
      text: "processing done",
      details: { rows: 42 },
      usage: { inputTokens: 10, outputTokens: 5 },
      terminate: true,
      addedToolNames: ["echo"],
      isError: false,
    });
  });

  it("prepareArguments: a compatibility layer converts the model's raw arguments into the format the tool expects", async () => {
    const lenient: Tool<{ text: string }> = {
      name: "echo2",
      description: "Accepts { input } or { text }",
      // parameters describes the converted shape: validation happens after prepare (Pi L617-618)
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      prepareArguments: (args) => {
        const record = args as Record<string, unknown>;
        return { text: typeof record.text === "string" ? record.text : String(record.input ?? "") };
      },
      async execute({ text }) {
        return { content: `echo2: ${text}` };
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "echo2", args: { input: "compat" } }]), textStream("done")]);
    const messages = await runAgentLoop([{ role: "user", text: "hi" }], baseContext([lenient]), { model: "m" }, llm, () => {});

    expect(messages.find((m) => m.role === "toolResult")?.text).toBe("echo2: compat");
  });

  it("batch termination: stop only if the whole batch terminates; continue if only some do", async () => {
    const stopping: Tool = {
      name: "stop",
      description: "Suggests stopping",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { content: "suggest stop", terminate: true };
      },
    };

    // Scenario A: both tools terminate → the loop stops (the LLM is not called again)
    const allStop = new ScriptedLlm([toolStream([{ id: "c1", name: "stop", args: {} }, { id: "c2", name: "stop", args: {} }])]);
    const recorderA = new EventRecorder();
    await runAgentLoop([{ role: "user", text: "hi" }], baseContext([stopping]), { model: "m" }, allStop, recorderA.sink);
    expect(allStop.callCount).toBe(1);
    expect(recorderA.types.at(-1)).toBe("agent_end");

    // Scenario B: one terminates and one does not → the loop continues
    const partialStop = new ScriptedLlm([
      toolStream([{ id: "c1", name: "stop", args: {} }, { id: "c2", name: "echo", args: { text: "hi" } }]),
      textStream("Done after continuing"),
    ]);
    const messages = await runAgentLoop([{ role: "user", text: "hi" }], baseContext([stopping, echo]), { model: "m" }, partialStop, () => {});
    expect(partialStop.callCount).toBe(2);
    expect(messages.at(-1)).toMatchObject({ role: "assistant", text: "Done after continuing" });
  });

  it("normal loop still works: echo → calculator → final text (regression)", async () => {
    const llm = new ScriptedLlm([
      toolStream([{ id: "c1", name: "echo", args: { text: "start" } }]),
      toolStream([{ id: "c2", name: "calculator", args: { a: 1, b: 2 } }]),
      textStream("3"),
    ]);
    const messages = await agentLoop([{ role: "user", text: "Run them in order" }], baseContext(), { model: "m" }, llm);
    const result = await messages.result();

    expect(result.at(-1)).toMatchObject({ role: "assistant", text: "3" });
    expect(result.filter((m) => m.role === "toolResult").length).toBe(2);
  });

  it("beforeToolCall throws: error result, tool not executed, start/end paired, the loop is not broken (Pi L616-667)", async () => {
    let executed = 0;
    const guarded: Tool = {
      ...echo,
      async execute(args: never) {
        executed++;
        return echo.execute(args);
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "echo", args: { text: "hi" } }]), textStream("continue")]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop(
      [{ role: "user", text: "hi" }],
      baseContext([guarded]),
      {
        model: "m",
        beforeToolCall: async () => {
          throw new Error("hook blew up");
        },
      },
      llm,
      recorder.sink,
    );

    expect(executed).toBe(0); // the hook throws before execute
    expect(messages.find((m) => m.role === "toolResult")).toMatchObject({
      isError: true,
      text: "beforeToolCall hook threw: hook blew up",
    });
    const starts = recorder.toolEvents.filter((e) => e.type === "tool_execution_start");
    const ends = recorder.toolEvents.filter((e) => e.type === "tool_execution_end");
    expect(starts).toHaveLength(1); // start/end pairing is not affected by the hook error
    expect(ends).toHaveLength(1);
    expect(llm.callCount).toBe(2); // the error does not break the loop, the next turn proceeds
    expect(recorder.types.at(-1)).toBe("agent_end");
  });

  it("afterToolCall throws: execution already completed, the result becomes an error, end matches toolResult, the batch is not broken (Pi L747-750)", async () => {
    let executed = 0;
    const guarded: Tool = {
      ...echo,
      async execute(args: never) {
        executed++;
        return echo.execute(args);
      },
    };
    const llm = new ScriptedLlm([
      toolStream([
        { id: "c1", name: "echo", args: { text: "hi" } },
        { id: "c2", name: "echo", args: { text: "b" } },
      ]),
      textStream("continue"),
    ]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop(
      [{ role: "user", text: "hi" }],
      baseContext([guarded]),
      {
        model: "m",
        afterToolCall: async () => {
          throw new Error("override blew up");
        },
      },
      llm,
      recorder.sink,
    );

    expect(executed).toBe(2); // both tools were actually executed
    const results = messages.filter((m) => m.role === "toolResult");
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r).toMatchObject({ isError: true, text: "override blew up" }); // the original successful result must not enter history
    }
    const ends = recorder.toolEvents.filter((e) => e.type === "tool_execution_end");
    expect(ends).toHaveLength(2);
    if (ends[0]?.type === "tool_execution_end") {
      expect(ends[0]).toMatchObject({ isError: true, result: { content: "override blew up" } }); // end matches the final toolResult
    }
    expect(llm.callCount).toBe(2); // does not break the batch/loop
  });

  it("not-found: tool_execution_start happens before lookup, start/end once each, tool not executed (Pi L445-450 + L608-614)", async () => {
    let executed = 0;
    const guarded: Tool = {
      ...echo,
      async execute(args: never) {
        executed++;
        return echo.execute(args);
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "ghost", args: {} }]), textStream("continue")]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop([{ role: "user", text: "hi" }], baseContext([guarded]), { model: "m" }, llm, recorder.sink);

    // Event order: tool_execution_start → tool_execution_end → message_start(toolResult) → message_end(toolResult)
    const indexOf = (type: string): number => recorder.events.findIndex((e) => e.type === type);
    expect(indexOf("tool_execution_start")).toBeGreaterThanOrEqual(0);
    expect(indexOf("tool_execution_end")).toBeGreaterThan(indexOf("tool_execution_start"));
    const resultStart = recorder.events.findIndex((e) => e.type === "message_start" && e.message.role === "toolResult");
    const resultEnd = recorder.events.findIndex((e) => e.type === "message_end" && e.message.role === "toolResult");
    expect(resultStart).toBeGreaterThan(indexOf("tool_execution_end"));
    expect(resultEnd).toBeGreaterThan(resultStart);

    // One start and one end each: if someone later moves start to after a successful lookup, the not-found path would have no start
    expect(recorder.toolEvents.filter((e) => e.type === "tool_execution_start")).toHaveLength(1);
    expect(recorder.toolEvents.filter((e) => e.type === "tool_execution_end")).toHaveLength(1);
    expect(messages.find((m) => m.role === "toolResult")).toMatchObject({ isError: true, text: "Tool ghost not found" });
    expect(executed).toBe(0);
  });

  it("signal aborted mid-run: break after the first tool, the second is not executed, the result is added to history and the run wraps up (Pi L478-480)", async () => {
    const controller = new AbortController();
    const executed: string[] = [];
    const first: Tool = {
      ...echo,
      name: "echo_first",
      async execute(args: never) {
        executed.push("first");
        controller.abort(); // trigger abort during execution: the loop breaks after the first tool returns
        return echo.execute(args);
      },
    };
    const second: Tool = {
      ...echo,
      name: "echo_second",
      async execute(args: never) {
        executed.push("second");
        return echo.execute(args);
      },
    };
    const twoCalls: AssistantMessage = {
      role: "assistant",
      stopReason: "tool_use",
      toolCalls: [
        { id: "c1", name: "echo_first", arguments: { text: "a" } },
        { id: "c2", name: "echo_second", arguments: { text: "b" } },
      ],
    };
    // Turn two: after abort the loop still enters the next turn (hasMoreToolCalls=true); a real adapter would then return aborted because of the signal → termination ①
    const aborted: AssistantMessage = { role: "assistant", stopReason: "aborted", errorMessage: "Operation aborted" };
    const llm = new ScriptedLlm([
      [
        { type: "start", partial: twoCalls },
        { type: "toolcall_start", partial: twoCalls },
        { type: "done", partial: twoCalls },
      ],
      [
        { type: "start", partial: aborted },
        { type: "done", partial: aborted },
      ],
    ]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop(
      [{ role: "user", text: "Two tools" }],
      baseContext([first, second]),
      { model: "m" },
      llm,
      recorder.sink,
      controller.signal,
    );

    expect(executed).toEqual(["first"]); // the second tool was never executed
    const toolResults = messages.filter((m) => m.role === "toolResult");
    expect(toolResults).toHaveLength(1); // the completed first toolResult enters the history normally
    expect(toolResults[0]).toMatchObject({ toolCallId: "c1", toolName: "echo_first" });
    const turnEnds = recorder.events.filter((e) => e.type === "turn_end");
    expect(turnEnds).toHaveLength(2); // both the tool turn and the aborted turn are closed properly
    if (turnEnds[0]?.type === "turn_end") {
      expect(turnEnds[0].toolResults).toHaveLength(1);
    }
    expect(llm.callCount).toBe(2);
    expect(recorder.types.at(-1)).toBe("agent_end"); // the lifecycle is closed properly
    expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
  });

  it("message event snapshot isolation: a consumer mutating event.message does not pollute history or later LLM requests", async () => {
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "echo", args: { text: "hi" } }]), textStream("done")]);
    const mutatingSink: AgentEventSink = (event) => {
      // A consumer maliciously mutates event payloads: before snapshot isolation, raw-reference sites would directly pollute the internal history
      if (event.type === "message_end") {
        event.message.text = "polluted";
        event.message.isError = true;
      }
    };
    const messages = await runAgentLoop([{ role: "user", text: "Echo" }], baseContext(), { model: "m" }, llm, mutatingSink);

    expect(messages.find((m) => m.role === "toolResult")).toMatchObject({ text: "hi", isError: false });
    expect(messages.at(-1)?.text).toBe("done"); // the final assistant message is not polluted either
    const secondRequest = llm.inputs[1]; // the second LLM request (snapshot at request time)
    expect(secondRequest.messages.find((m) => m.role === "toolResult")).toMatchObject({ text: "hi", isError: false });
  });
});
