/**
 * 06 章测试：Context Transformation——transformContext/getApiKey/prepareNextTurn/shouldStopAfterTurn。
 * 流式 mock LLM 驱动（离线）。
 */
import { describe, expect, it } from "vitest";
import { runAgentLoop, type AgentEventSink } from "../src/agent-loop.ts";
import type { LLMAdapter } from "../../00-minimal-llm-call/src/index.ts";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AssistantMessage,
  AssistantMessageEvent,
  Message,
} from "../../00-minimal-llm-call/src/index.ts";
import { createCalculatorTool, createEchoTool } from "../../00-minimal-llm-call/src/index.ts";

/** 流式 mock LLM：记录每次调用的输入（消息、apiKey、model、systemPrompt）。 */
class ScriptedLlm implements LLMAdapter {
  private steps: (AssistantMessageEvent[])[];
  private next = 0;
  readonly seenInputs: { messages: Message[]; apiKey?: string; model: string; systemPrompt: string }[] = [];

  constructor(steps: (AssistantMessageEvent[])[]) {
    this.steps = steps;
  }

  async *complete(input: Parameters<LLMAdapter["complete"]>[0]): AsyncIterable<AssistantMessageEvent> {
    this.seenInputs.push({ messages: [...input.messages], apiKey: input.apiKey, model: input.model, systemPrompt: input.systemPrompt });
    const events = this.steps[Math.min(this.next, this.steps.length - 1)];
    this.next++;
    yield* events;
  }

  get callCount(): number {
    return this.next;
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

/** stopReason = error / aborted 的最终流（适配器契约：失败编码进流，不 throw）。 */
function failStream(stopReason: "error" | "aborted"): AssistantMessageEvent[] {
  return [
    { type: "start", partial: { role: "assistant", stopReason } },
    {
      type: "done",
      partial: {
        role: "assistant",
        stopReason,
        errorMessage: stopReason === "error" ? "request failed" : "request aborted",
      },
    },
  ];
}

/** 消息标签：用于断言 LLM/transform 输入序列。 */
function labelOf(m: Message): string {
  if (m.role === "user") return `U:${m.text}`;
  if (m.role === "toolResult") return `T:${m.toolName}`;
  return "A";
}

class EventRecorder {
  readonly events: AgentEvent[] = [];
  readonly sink: AgentEventSink = (event) => {
    this.events.push(event);
  };
  get types(): string[] {
    return this.events.map((e) => e.type);
  }
}

const echo = createEchoTool();
const calculator = createCalculatorTool();

function baseContext(): AgentContext {
  return { systemPrompt: "assistant", messages: [], tools: [echo, calculator] };
}

describe("Context Transformation (Chapter 06)", () => {
  it("transformContext: messages are transformed before the LLM call (trim/inject, Pi L289-292)", async () => {
    const config: AgentLoopConfig = {
      model: "m",
      transformContext: async (messages) => [
        ...messages,
        { role: "user", text: "[system context] current time 12:00" },
      ],
    };
    const llm = new ScriptedLlm([textStream("done")]);
    await runAgentLoop([{ role: "user", text: "what time is it" }], baseContext(), config, llm, () => {});

    // 模型收到的消息包含变换注入的背景（但 context 本身不被修改）
    const seen = llm.seenInputs[0].messages;
    expect(seen.some((m) => m.text === "[system context] current time 12:00")).toBe(true);
  });

  it("transformContext timing: runs before every LLM call (including the next round after tools)", async () => {
    let transformCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      transformContext: async (messages) => {
        transformCalls++;
        return messages;
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("3")]);
    await runAgentLoop([{ role: "user", text: "compute" }], baseContext(), config, llm, () => {});

    expect(transformCalls).toBe(2); // 两轮 LLM 调用各一次
  });

  it("transformContext only affects messages sent to the LLM and does not rewrite context history", async () => {
    const config: AgentLoopConfig = {
      model: "m",
      transformContext: async (messages) => messages.slice(0, 1), // 只留第一条
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("3")]);
    await runAgentLoop([{ role: "user", text: "compute" }], baseContext(), config, llm, () => {});

    // 第二轮发给 LLM 的消息被裁剪（只有第一条）
    expect(llm.seenInputs[1].messages).toHaveLength(1);
  });

  it("getApiKey: resolved before every LLM call and passed to complete (Pi L304-306)", async () => {
    let apiKeyCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      getApiKey: () => {
        apiKeyCalls++;
        return "sk-dynamic-key";
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("3")]);
    await runAgentLoop([{ role: "user", text: "compute" }], baseContext(), config, llm, () => {});

    expect(apiKeyCalls).toBe(2);
    expect(llm.seenInputs[0].apiKey).toBe("sk-dynamic-key");
    expect(llm.seenInputs[1].apiKey).toBe("sk-dynamic-key");
  });

  it("prepareNextTurn: replaces context and model, taking effect next round (Pi L232-245)", async () => {
    let nextTurnCalls = 0;
    const config: AgentLoopConfig = {
      model: "model-a",
      prepareNextTurn: async ({ context }) => {
        nextTurnCalls++;
        if (nextTurnCalls === 1) {
          return {
            model: "model-b",
            context: { ...context, systemPrompt: "replaced system prompt" },
          };
        }
        return undefined;
      },
    };
    // 第 1 轮带工具 → hasMoreToolCalls=true → 第 2 轮（model-b 生效）
    const llm = new ScriptedLlm([
      toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]),
      textStream("second round"),
    ]);
    await runAgentLoop([{ role: "user", text: "task" }], baseContext(), config, llm, () => {});

    expect(llm.callCount).toBe(2);
    expect(llm.seenInputs[1]).toMatchObject({ model: "model-b" });
    // context replacement 真正生效：下一轮 LLM 请求看到替换后的 systemPrompt（不只是 model 切换）
    expect(llm.seenInputs[1].systemPrompt).toBe("replaced system prompt");
    // 第 2 轮输入历史：prompt + assistant(tool_use) + toolResult
    expect(llm.seenInputs[1].messages).toHaveLength(3);
  });

  it("shouldStopAfterTurn: true → graceful stop (the current turn ends normally, tool results are persisted)", async () => {
    const config: AgentLoopConfig = {
      model: "m",
      shouldStopAfterTurn: async ({ toolResults }) => toolResults.length > 0, // 有工具结果就停
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }])]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop([{ role: "user", text: "compute" }], baseContext(), config, llm, recorder.sink);

    expect(llm.callCount).toBe(1); // 工具回合后立即停，不再调用 LLM
    expect(recorder.types.at(-1)).toBe("agent_end");
    // 工具结果已落盘（优雅停止的保证）
    expect(messages.some((m) => m.role === "toolResult" && m.text === "3")).toBe(true);
  });

  it("combined: transformContext + prepareNextTurn + shouldStopAfterTurn end to end + regression", async () => {
    const config: AgentLoopConfig = {
      model: "m",
      transformContext: async (messages) => messages,
      getApiKey: () => "key",
      shouldStopAfterTurn: async ({ message }) => message.text === "done",
    };
    const llm = new ScriptedLlm([textStream("done")]);
    const messages = await runAgentLoop([{ role: "user", text: "task" }], baseContext(), config, llm, () => {});

    expect(messages.at(-1)).toMatchObject({ role: "assistant", text: "done" });
  });

  it("canonical vs LLM view: transform input is the full canonical context; its return value only goes into this LLM request (not written back automatically)", async () => {
    // canonical 预置历史：U1 / A1 / U2（与本次任务无关）
    const oldReply: AssistantMessage = { role: "assistant", text: "A1", stopReason: "end_turn" };
    const history: Message[] = [
      { role: "user", text: "U1" },
      oldReply,
      { role: "user", text: "U2" },
    ];
    const transformInputs: Message[][] = [];
    const config: AgentLoopConfig = {
      model: "m",
      transformContext: async (messages) => {
        transformInputs.push([...messages]); // 记录输入快照（输入是 canonical 原引用）
        return messages.slice(-1);           // 只把最后一条投影给 LLM
      },
    };
    // 两个 LLM 调用：工具回合 + 最终回复，用于验证第二轮 transform 仍从完整 canonical 出发
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("3")]);
    const messages = await runAgentLoop(
      [{ role: "user", text: "U3" }],
      { systemPrompt: "SYS", messages: history, tools: [echo, calculator] },
      config,
      llm,
      () => {},
    );

    // 1. transform 输入 = 完整 canonical（旧历史 + 本轮 prompt）
    expect(transformInputs[0].map(labelOf)).toEqual(["U:U1", "A", "U:U2", "U:U3"]);
    // 2. LLM 第 1 次请求只看到投影（最后一条）
    expect(llm.seenInputs[0].messages.map(labelOf)).toEqual(["U:U3"]);
    // 3. 第 2 轮 transform 输入仍来自完整 canonical（6 条：历史 + 本轮 prompt + assistant + toolResult），
    //    不是第 1 次 slice(-1) 的残留——transform return value 不自动写回 canonical
    expect(transformInputs[1]).toHaveLength(6);
    expect(transformInputs[1].at(-1)).toMatchObject({ role: "toolResult" });
    // 4. 第 2 次 LLM 请求同样只看到该轮投影（最后一条 toolResult）
    expect(llm.seenInputs[1].messages.map(labelOf)).toEqual(["T:calculator"]);
    // 5. newMessages 只含本 run 新增消息（U3/A/T/A），不含预置历史 U1/A1/U2
    expect(messages.map(labelOf)).toEqual(["U:U3", "A", "T:calculator", "A"]);
  });

  it("copy policy + dynamic message visibility: tampering with the steering message_end payload does not pollute canonical/transform/LLM; follow-up is visible to transform in its round", async () => {
    let steeringCalls = 0;
    let followUpCalls = 0;
    const transformInputs: Message[][] = [];
    const config: AgentLoopConfig = {
      model: "m",
      transformContext: async (messages) => {
        transformInputs.push([...messages]);
        return messages;
      },
      getSteeringMessages: async () => {
        steeringCalls++;
        return steeringCalls === 2 ? [{ role: "user", text: "S-between-turns" }] : [];
      },
      getFollowUpMessages: async () => {
        followUpCalls++;
        return followUpCalls === 1 ? [{ role: "user", text: "F-after-stop" }] : [];
      },
    };
    const llm = new ScriptedLlm([textStream("A"), textStream("B"), textStream("C")]);
    let mutated = false;
    const sink: AgentEventSink = (event) => {
      // 消费者收到 steering 的 message_end 后篡改事件 payload（payload 是浅拷贝快照）
      if (event.type === "message_end" && event.message.role === "user" && event.message.text === "S-between-turns") {
        event.message.text = "MUTATED";
        mutated = true;
      }
    };
    const messages = await runAgentLoop([{ role: "user", text: "task" }], baseContext(), config, llm, sink);

    // 篡改确实发生在事件侧
    expect(mutated).toBe(true);
    // steering 轮的 transform 输入（canonical 原引用内容）与 LLM input 未被污染
    expect(transformInputs[1].some((m) => m.text === "S-between-turns")).toBe(true);
    expect(transformInputs[1].some((m) => m.text === "MUTATED")).toBe(false);
    expect(llm.seenInputs[1].messages.some((m) => m.text === "S-between-turns")).toBe(true);
    expect(llm.seenInputs[1].messages.some((m) => m.text === "MUTATED")).toBe(false);
    // newMessages 未被污染
    expect(messages.some((m) => m.text === "S-between-turns")).toBe(true);
    expect(messages.some((m) => m.text === "MUTATED")).toBe(false);
    // follow-up 轮的 transform 输入同时包含 steering 与 follow-up（transform 永远发生在注入之后）
    const thirdUsers = transformInputs[2].filter((m) => m.role === "user").map((m) => m.text);
    expect(thirdUsers).toEqual(["task", "S-between-turns", "F-after-stop"]);
  });

  it("turn boundary order: turn_end → prepareNextTurn → shouldStopAfterTurn → steeringPoll (with replacement semantics)", async () => {
    const order: string[] = [];
    let shouldStopContextSystemPrompt = "";
    const config: AgentLoopConfig = {
      model: "m",
      prepareNextTurn: async ({ context }) => {
        order.push("prepareNextTurn");
        return { context: { ...context, systemPrompt: "v2" } };
      },
      shouldStopAfterTurn: async ({ context }) => {
        order.push("shouldStopAfterTurn");
        shouldStopContextSystemPrompt = context.systemPrompt;
        return false;
      },
      getSteeringMessages: async () => {
        order.push("steeringPoll");
        return [];
      },
      getFollowUpMessages: async () => {
        order.push("followUpPoll");
        return [];
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("3")]);
    const sink: AgentEventSink = (event) => {
      if (event.type === "turn_start" || event.type === "turn_end") order.push(event.type);
    };
    await runAgentLoop([{ role: "user", text: "compute" }], baseContext(), config, llm, sink);

    // 每个正常 turn 后严格满足：turn_end → prepareNextTurn → shouldStopAfterTurn → steeringPoll；
    // 初始 steeringPoll（Chapter 05 既有机制）位于首个 turn_start 之后、首轮 LLM 之前
    expect(order).toEqual([
      "turn_start",
      "steeringPoll",
      "turn_end",
      "prepareNextTurn",
      "shouldStopAfterTurn",
      "steeringPoll",
      "turn_start",
      "turn_end",
      "prepareNextTurn",
      "shouldStopAfterTurn",
      "steeringPoll",
      "followUpPoll",
    ]);
    // shouldStopAfterTurn 收到的是 prepareNextTurn 替换后的 context
    expect(shouldStopContextSystemPrompt).toBe("v2");
    // 下一轮 LLM 请求看到替换后的 canonical systemPrompt
    expect(llm.seenInputs[1].systemPrompt).toBe("v2");
  });

  it("shouldStopAfterTurn=true: skips the turn-end steering poll and follow-up (agent_end is emitted directly)", async () => {
    let steeringPolls = 0;
    let followUpPolls = 0;
    let prepareCalls = 0;
    let shouldStopCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      prepareNextTurn: async () => {
        prepareCalls++;
        return undefined;
      },
      shouldStopAfterTurn: async () => {
        shouldStopCalls++;
        return true;
      },
      getSteeringMessages: async () => {
        steeringPolls++;
        return [{ role: "user", text: "should not be injected" }];
      },
      getFollowUpMessages: async () => {
        followUpPolls++;
        return [{ role: "user", text: "should not be injected" }];
      },
    };
    const llm = new ScriptedLlm([textStream("done")]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop([{ role: "user", text: "task" }], baseContext(), config, llm, recorder.sink);

    // 当前 turn 正常落盘：turn_end 已发、结果进 newMessages
    expect(recorder.types).toContain("turn_end");
    expect(messages.at(-1)).toMatchObject({ role: "assistant", text: "done" });
    // prepareNextTurn 与 shouldStopAfterTurn 都被调用
    expect(prepareCalls).toBe(1);
    expect(shouldStopCalls).toBe(1);
    // steering 总轮询 = 仅初始（turn-end poll 被跳过）；follow-up 0；无新 turn
    expect(steeringPolls).toBe(1);
    expect(followUpPolls).toBe(0);
    expect(recorder.types.filter((t) => t === "turn_start")).toHaveLength(1);
    // agent_end 收尾
    expect(recorder.types.at(-1)).toBe("agent_end");
  });

  it.each([
    { stopReason: "aborted" as const, label: "aborted" },
    { stopReason: "error" as const, label: "error" },
  ])("stopReason=$label: early exit skips prepareNextTurn/shouldStopAfterTurn/turn-end steering/follow-up", async ({ stopReason }) => {
    let transformCalls = 0;
    let apiKeyCalls = 0;
    let prepareCalls = 0;
    let shouldStopCalls = 0;
    let steeringPolls = 0;
    let followUpPolls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      transformContext: async (messages) => {
        transformCalls++;
        return messages;
      },
      getApiKey: () => {
        apiKeyCalls++;
        return "k";
      },
      prepareNextTurn: async () => {
        prepareCalls++;
        return undefined;
      },
      shouldStopAfterTurn: async () => {
        shouldStopCalls++;
        return false;
      },
      getSteeringMessages: async () => {
        steeringPolls++;
        return [];
      },
      getFollowUpMessages: async () => {
        followUpPolls++;
        return [];
      },
    };
    const llm = new ScriptedLlm([failStream(stopReason)]);
    const recorder = new EventRecorder();
    await runAgentLoop([{ role: "user", text: "task" }], baseContext(), config, llm, recorder.sink);

    // 调用前钩子已执行（LLM 请求确实发出）
    expect(transformCalls).toBe(1);
    expect(apiKeyCalls).toBe(1);
    // 早退边界：turn 后钩子全部跳过（Pi L196-200 return 在 L226/L247/L259/L263 之前）
    expect(prepareCalls).toBe(0);
    expect(shouldStopCalls).toBe(0);
    expect(steeringPolls).toBe(1); // 仅初始 poll
    expect(followUpPolls).toBe(0);
    // 事件收尾：turn_end → agent_end
    expect(recorder.types).toContain("turn_end");
    expect(recorder.types.at(-1)).toBe("agent_end");
  });

  it("transformContext throws: not caught by runLoop, LLM is not called (top-level fallback)", async () => {
    const config: AgentLoopConfig = {
      model: "m",
      transformContext: async () => {
        throw new Error("transform exploded");
      },
    };
    const llm = new ScriptedLlm([textStream("should not be reached")]);
    await expect(
      runAgentLoop([{ role: "user", text: "task" }], baseContext(), config, llm, () => {}),
    ).rejects.toThrow("transform exploded");
    expect(llm.callCount).toBe(0);
  });
});
