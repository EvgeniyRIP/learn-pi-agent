/**
 * 07 章测试（Phase 1）：Agent 封装（状态机/prompt/continue/subscribe）与线性 JSONL 会话脚手架。
 * Entry 树会话的测试见 session-tree.test.ts（Phase 2）。
 * 流式 mock LLM 驱动（离线）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent.ts";
import { appendToSession, clearSession, loadSession } from "../src/session.ts";
import type { LLMAdapter } from "../../00-minimal-llm-call/src/index.ts";
import type { AgentEvent, AssistantMessage, AssistantMessageEvent, Message } from "../../00-minimal-llm-call/src/index.ts";
import { createCalculatorTool } from "../../00-minimal-llm-call/src/index.ts";

/** 流式 mock LLM：步骤用尽后重复最后一步。 */
class ScriptedLlm implements LLMAdapter {
  private steps: (AssistantMessageEvent[])[];
  private next = 0;

  constructor(steps: (AssistantMessageEvent[])[]) {
    this.steps = steps;
  }

  async *complete(): AsyncIterable<AssistantMessageEvent> {
    const events = this.steps[Math.min(this.next, this.steps.length - 1)];
    this.next++;
    yield* events;
  }
}

function textStream(text: string): AssistantMessageEvent[] {
  return [
    { type: "start", partial: { role: "assistant", stopReason: "end_turn" } },
    { type: "done", partial: { role: "assistant", stopReason: "end_turn", text } },
  ];
}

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

function makeAgent(llm: LLMAdapter, initialMessages?: Message[]): Agent {
  return new Agent({
    systemPrompt: "assistant",
    tools: [createCalculatorTool()],
    llm,
    config: { model: "m" },
    initialMessages,
  });
}

/** 临时会话文件。 */
function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "lpia-07-")), "session.jsonl");
}

describe("Agent wrapper (Chapter 07)", () => {
  it("state.messages fully accumulates after prompt (event-driven, Pi processEvents)", async () => {
    const agent = makeAgent(new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("3")]));
    await agent.prompt("compute 1+2");

    expect(agent.state.messages.length).toBe(4); // user + assistant(tool_use) + toolResult + assistant
    expect(agent.state.messages[3]).toMatchObject({ role: "assistant", text: "3" });
    expect(agent.state.isStreaming).toBe(false);
    expect(agent.state.errorMessage).toBeUndefined();
  });

  it("isStreaming lifecycle: true during the run, false afterwards", async () => {
    const agent = makeAgent(new ScriptedLlm([textStream("done")]));
    const streamingStates: boolean[] = [];
    agent.subscribe((event) => {
      if (event.type === "message_start") streamingStates.push(agent.state.isStreaming);
    });
    await agent.prompt("hi");

    expect(streamingStates).toEqual([true, true]); // prompt 消息 + assistant 消息都在 run 期间
    expect(agent.state.isStreaming).toBe(false);
  });

  it("streamingMessage lifecycle: set on message_start, cleared on message_end", async () => {
    const agent = makeAgent(new ScriptedLlm([textStream("done")]));
    const seen: (Message | undefined)[] = [];
    agent.subscribe((event) => {
      if (event.type === "message_start" || event.type === "message_end") {
        seen.push(agent.state.streamingMessage);
      }
    });
    await agent.prompt("hi");

    expect(seen[0]).toBeDefined(); // message_start 时 streamingMessage 有值
    expect(seen[1]).toBeUndefined(); // message_end 时清空
  });

  it("pendingToolCalls: the set is maintained by tool_execution_start/end", async () => {
    const agent = makeAgent(new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("3")]));
    const states: number[] = [];
    agent.subscribe((event) => {
      if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
        states.push(agent.state.pendingToolCalls.size);
      }
    });
    await agent.prompt("compute");

    expect(states).toEqual([1, 0]); // start 时 1 个 pending，end 后 0 个
  });

  it("continue: a trailing user/toolResult can be continued; a trailing assistant throws (Pi L74-76)", async () => {
    const agent = makeAgent(new ScriptedLlm([textStream("first round"), textStream("second round")]));
    await agent.prompt("task");
    // 末条是 assistant → continue 抛错
    await expect(agent.continue()).rejects.toThrow("assistant");
  });

  it("continue semantics: continue from a trailing toolResult (tool retry scenario)", async () => {
    // 场景：工具结果 terminate=true → 循环停在 toolResult 末条 → continue 可继续（Pi L361-410）
    const stopping = {
      ...createCalculatorTool(),
      async execute(args: { a: number; b: number }) {
        return { content: String(args.a + args.b), terminate: true };
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("answer after continue")]);
    const agent = new Agent({
      systemPrompt: "assistant",
      tools: [stopping],
      llm,
      config: { model: "m" },
    });
    await agent.prompt("compute");
    // 末条是 toolResult（terminate 停在工具结果后）
    expect(agent.state.messages.at(-1)?.role).toBe("toolResult");
    // continue：从 toolResult 末条重新询问模型
    const results = await agent.continue();
    expect(results.at(-1)).toMatchObject({ role: "assistant", text: "answer after continue" });
  });

  it("errors are observable: turn_end errorMessage → state.errorMessage", async () => {
    const errorStep: AssistantMessageEvent[] = [
      { type: "start", partial: { role: "assistant", stopReason: "error", errorMessage: "API failed" } },
      { type: "done", partial: { role: "assistant", stopReason: "error", errorMessage: "API failed" } },
    ];
    const agent = makeAgent(new ScriptedLlm([errorStep]));
    await agent.prompt("hi");

    expect(agent.state.errorMessage).toBe("API failed");
  });

  it("run failure → handleRunFailure: failure message enters history, errorMessage is set, state is reset (Pi L512-526)", async () => {
    const crashingLlm: LLMAdapter = {
      async *complete(): AsyncIterable<AssistantMessageEvent> {
        throw new Error("LLM network interrupted");
      },
    };
    const agent = makeAgent(crashingLlm);
    const result = await agent.prompt("hi");
    expect(result).toEqual([]);
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
    expect(agent.state.errorMessage).toContain("LLM network interrupted");
    expect(agent.state.isStreaming).toBe(false);
    expect(agent.state.pendingToolCalls.size).toBe(0);
    // continue 约束生效：失败回合末条为 assistant → 抛错（不静默放行）
    await expect(agent.continue()).rejects.toThrow("assistant");
  });

  it("concurrency guard: calling prompt again while one is in progress throws (Pi L352-356)", async () => {
    let resolveFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const llm: LLMAdapter = {
      async *complete() {
        await gate; // 挂起第一个 run
        yield { type: "start", partial: { role: "assistant", stopReason: "end_turn" } };
        yield { type: "done", partial: { role: "assistant", stopReason: "end_turn", text: "done" } };
      },
    };
    const agent = makeAgent(llm);
    const first = agent.prompt("task one");
    await expect(agent.prompt("task two")).rejects.toThrow("already processing");
    resolveFirst();
    await first;
  });
});

describe("JSONL session persistence (Chapter 07)", () => {
  it("load after append restores everything (including tool results and assistant replies)", async () => {
    const file = tempFile();
    appendToSession(file, { version: 1, systemPrompt: "assistant", model: "m" }, [
      { role: "user", text: "compute 1+2" },
      { role: "assistant", text: "3" },
    ]);

    const loaded = loadSession(file);
    expect(loaded?.header).toMatchObject({ systemPrompt: "assistant", model: "m" });
    expect(loaded?.messages).toHaveLength(2);
    expect(loaded?.messages[1]).toMatchObject({ role: "assistant", text: "3" });
  });

  it("append semantics: multiple appends do not overwrite existing content", async () => {
    const file = tempFile();
    appendToSession(file, { version: 1, systemPrompt: "assistant", model: "m" }, [{ role: "user", text: "first round" }]);
    appendToSession(file, { version: 1, systemPrompt: "assistant", model: "m" }, [{ role: "assistant", text: "reply" }]);

    const loaded = loadSession(file);
    expect(loaded?.messages.map((m) => m.text)).toEqual(["first round", "reply"]);
  });

  it("continue the conversation after restore: load → Agent(initialMessages) → multi-round prompt", async () => {
    const file = tempFile();
    appendToSession(file, { version: 1, systemPrompt: "assistant", model: "m" }, [
      { role: "user", text: "compute 1+2" },
      { role: "assistant", text: "3" },
    ]);

    const loaded = loadSession(file);
    expect(loaded).not.toBeNull();
    const agent = makeAgent(new ScriptedLlm([textStream("history seen")]), loaded?.messages);
    await agent.prompt("one more round");
    expect(agent.state.messages.length).toBe(4); // 恢复 2 条 + 新 prompt + 新回复
    expect(agent.state.messages[0]).toMatchObject({ text: "compute 1+2" });
  });

  it("JSONL fault tolerance: corrupted lines in the middle are skipped; append adds a newline first if the trailing newline is missing", async () => {
    const file = tempFile();
    appendToSession(file, { version: 1, systemPrompt: "assistant", model: "m" }, [
      { role: "user", text: "first message" },
      { role: "assistant", text: "second message" },
    ]);
    const raw = readFileSync(file, "utf8");
    // 破坏中间行：单行损坏不杀死整个会话
    const lines = raw.split("\n").filter((l) => l);
    writeFileSync(file, [lines[0], "{{{broken json", ...lines.slice(1)].join("\n") + "\n", "utf8");
    const loaded = loadSession(file);
    expect(loaded?.messages.map((m) => m.text)).toEqual(["first message", "second message"]);  // 损坏行跳过，其余完整恢复
    // 缺尾换行：外部写入后无换行 → append 先补换行，不合并损坏
    writeFileSync(file, raw.trimEnd(), "utf8");
    appendToSession(file, { version: 1, systemPrompt: "assistant", model: "m" }, [{ role: "user", text: "third message" }]);
    const loaded2 = loadSession(file);
    expect(loaded2?.messages.map((m) => m.text)).toEqual(["first message", "second message", "third message"]);
  });

  it("loadSession returns null when the file does not exist; clearSession clears it", async () => {
    const file = tempFile();
    expect(loadSession(file)).toBeNull();
    appendToSession(file, { version: 1, systemPrompt: "assistant", model: "m" }, [{ role: "user", text: "x" }]);
    clearSession(file);
    expect(loadSession(file)).toBeNull();
  });

  afterEach(() => {
    // 清理临时目录
    rmSync(join(tmpdir(), "lpia-07-"), { recursive: true, force: true });
  });
});
