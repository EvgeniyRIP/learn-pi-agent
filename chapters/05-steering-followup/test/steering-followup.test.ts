/**
 * 05 章测试：Steering & Follow-up——双层循环、两种生命周期的注入时机、
 * steering 三取点、follow-up 单取点、组合流程与回归。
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

/** 流式 mock LLM：记录每次调用收到的历史（验证 steering/follow-up 进入历史）。 */
class ScriptedLlm implements LLMAdapter {
  private steps: (AssistantMessageEvent[])[];
  private next = 0;
  readonly seenHistories: Message[][] = [];

  constructor(steps: (AssistantMessageEvent[])[]) {
    this.steps = steps;
  }

  async *complete(input: Parameters<LLMAdapter["complete"]>[0]): AsyncIterable<AssistantMessageEvent> {
    this.seenHistories.push([...input.messages]);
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

/** 记录注入消息进入历史的时序（以 LLM 调用为锚点）。 */
function textsAt(llm: ScriptedLlm, callIndex: number): string[] {
  return llm.seenHistories[callIndex]?.filter((m) => m.role === "user").map((m) => m.text ?? "") ?? [];
}

describe("Steering & Follow-up (Chapter 05)", () => {
  it("steering turn-end poll: after the turn fully ends, the next turn starts and the model sees it next round (L259)", async () => {
    let steeringCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      // 初始取点（L167）返回空；轮末取点（L259）返回 steering——区分两种取点（见下一条测试）
      getSteeringMessages: async () => {
        steeringCalls++;
        return steeringCalls === 2 ? [{ role: "user", text: "mid-run message" }] : [];
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("done")]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop([{ role: "user", text: "compute" }], baseContext(), config, llm, recorder.sink);

    // 第一轮 LLM 调用（回合 1）尚未包含 steering
    expect(textsAt(llm, 0)).toEqual(["compute"]);
    // 第二轮 LLM 调用时历史里已有 steering（注入在回合之间，L182-190）
    expect(textsAt(llm, 1)).toContain("mid-run message");
    // steering 消息进入 newMessages
    expect(messages.some((m) => m.text === "mid-run message")).toBe(true);
    // steering 消息有消息事件
    const startEvents = recorder.events.filter((e) => e.type === "message_start");
    expect(startEvents.some((e) => e.type === "message_start" && e.message.text === "mid-run message")).toBe(true);

    // 事件相对顺序（README 关键事实）：
    // toolResult 消息事件 → turn_end → 下一 turn_start → steering 消息事件 → 下一 assistant 消息事件
    const toolResultMsg = recorder.events.findIndex(
      (e) => e.type === "message_start" && e.message.role === "toolResult",
    );
    const firstTurnEnd = recorder.events.findIndex((e) => e.type === "turn_end");
    const secondTurnStart = recorder.events.findIndex((e, i) => e.type === "turn_start" && i > toolResultMsg);
    const steeringMsg = recorder.events.findIndex(
      (e) => e.type === "message_start" && e.message.text === "mid-run message",
    );
    const assistantStarts = recorder.events
      .map((e, i) => (e.type === "message_start" && e.message.role === "assistant" ? i : -1))
      .filter((i) => i >= 0);
    const secondAssistantMsg = assistantStarts[1];
    expect(toolResultMsg).toBeLessThan(firstTurnEnd);
    expect(firstTurnEnd).toBeLessThan(secondTurnStart);
    expect(secondTurnStart).toBeLessThan(steeringMsg);
    expect(steeringMsg).toBeLessThan(secondAssistantMsg);
    // steering 轮询共三次：初始（空）+ 回合 1 轮末（返回消息）+ 回合 2 轮末（空，内层退出）
    expect(steeringCalls).toBe(3);
  });

  it("steering timing: messages from the initial poll enter history before the first LLM call (L167)", async () => {
    let steeringCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      // 有界：只返回一次。契约：无消息时必须返回 []（Pi types.ts L242-243），否则内层循环不停
      getSteeringMessages: async () => {
        steeringCalls++;
        return steeringCalls === 1 ? [{ role: "user", text: "warm-up message" }] : [];
      },
    };
    const llm = new ScriptedLlm([textStream("done")]);
    await runAgentLoop([{ role: "user", text: "compute" }], baseContext(), config, llm, () => {});

    // 第一次 LLM 调用已包含初始 steering
    expect(textsAt(llm, 0)).toEqual(["compute", "warm-up message"]);
  });

  it("follow-up: injected after the inner loop exits → outer loop continues → new turn (L263-268)", async () => {
    let followUpCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      getFollowUpMessages: async () => {
        followUpCalls++;
        return followUpCalls === 1 ? [{ role: "user", text: "new task after exit" }] : [];
      },
    };
    const llm = new ScriptedLlm([textStream("first round done"), textStream("second round done")]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop([{ role: "user", text: "task one" }], baseContext(), config, llm, recorder.sink);

    expect(llm.callCount).toBe(2);
    expect(textsAt(llm, 1)).toContain("new task after exit");
    expect(messages.at(-1)).toMatchObject({ role: "assistant", text: "second round done" });
    // agent_end 只在最后
    expect(recorder.types.filter((t) => t === "agent_end")).toHaveLength(1);
  });

  it("empty follow-up: the run ends when the inner loop exits (regression, same behavior as Chapter 04)", async () => {
    const llm = new ScriptedLlm([textStream("done")]);
    const recorder = new EventRecorder();
    await runAgentLoop([{ role: "user", text: "compute" }], baseContext(), { model: "m" }, llm, recorder.sink);

    expect(llm.callCount).toBe(1);
    expect(recorder.types.at(-1)).toBe("agent_end");
  });

  it("combined flow: steering (between turns) + tool execution + follow-up (after exit) end to end", async () => {
    let steeringCalls = 0;
    let followUpCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      getSteeringMessages: async () => {
        steeringCalls++;
        return steeringCalls === 1 ? [{ role: "user", text: "changed my mind, compute 10*10" }] : [];
      },
      getFollowUpMessages: async () => {
        followUpCalls++;
        return followUpCalls === 1 ? [{ role: "user", text: "now echo hello" }] : [];
      },
    };
    const llm = new ScriptedLlm([
      toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), // 第 1 轮：原任务
      textStream("100"),                                                    // 第 2 轮：看到 steering 后
      textStream("echoed hello"),                                           // 第 3 轮：follow-up
    ]);
    const messages = await runAgentLoop([{ role: "user", text: "compute 1+2" }], baseContext(), config, llm, () => {});

    expect(llm.callCount).toBe(3);
    // 历史顺序：原任务 → 工具结果 → steering → 第二回复 → follow-up → 第三回复
    const userTexts = messages.filter((m) => m.role === "user").map((m) => m.text);
    expect(userTexts).toEqual(["compute 1+2", "changed my mind, compute 10*10", "now echo hello"]);
    // 第二轮 LLM 调用时历史包含工具结果与 steering（历史累积正确）
    const secondHistory = llm.seenHistories[1];
    expect(secondHistory.some((m) => m.role === "toolResult" && m.text === "3")).toBe(true);
    expect(secondHistory.some((m) => m.role === "user" && m.text === "changed my mind, compute 10*10")).toBe(true);
  });

  it("injection position: steering message events come between turns, follow-up before agent_end", async () => {
    let steeringCalls = 0;
    let followUpCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      // steering：第 1 次（初始取点 L167）返回空，第 2 次（轮末重取 L259）返回 S
      // → S 出现在第一个回合结束后、第二个回合开始时（回合之间）
      getSteeringMessages: async () => {
        steeringCalls++;
        return steeringCalls === 2 ? [{ role: "user", text: "S" }] : [];
      },
      getFollowUpMessages: async () => {
        followUpCalls++;
        return followUpCalls === 1 ? [{ role: "user", text: "F" }] : [];
      },
    };
    const llm = new ScriptedLlm([textStream("A"), textStream("B")]);
    const recorder = new EventRecorder();
    await runAgentLoop([{ role: "user", text: "task" }], baseContext(), config, llm, recorder.sink);

    // steering S 的消息事件：发生在第一个 turn_end 之后（回合之间）
    const sIdx = recorder.types.findIndex((t, i) => t === "message_start" && recorder.events[i].type === "message_start" && recorder.events[i].message.text === "S");
    const firstTurnEnd = recorder.types.indexOf("turn_end");
    expect(sIdx).toBeGreaterThan(firstTurnEnd);
    // follow-up F 的消息事件：在 S 之后、agent_end 之前；
    // 它在被注入的那个回合的开头进入（L182-190），而不是独立出现在 agent_end 前
    const fIdx = recorder.types.findIndex((t, i) => t === "message_start" && recorder.events[i].type === "message_start" && recorder.events[i].message.text === "F");
    const agentEnd = recorder.types.lastIndexOf("agent_end");
    expect(fIdx).toBeGreaterThan(sIdx);
    expect(fIdx).toBeLessThan(agentEnd);
    expect(llm.callCount).toBe(3); // 原任务 → steering 后 → follow-up 后
  });

  it("copy policy: a consumer mutating the steering message_end payload does not pollute internal history", async () => {
    let steeringCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      getSteeringMessages: async () => {
        steeringCalls++;
        return steeringCalls === 2 ? [{ role: "user", text: "mid-run message" }] : [];
      },
    };
    const llm = new ScriptedLlm([toolStream([{ id: "c1", name: "calculator", args: { a: 1, b: 2 } }]), textStream("done")]);
    let mutated = false;
    // 消费者收到 message_end 后篡改事件 payload（payload 是浅拷贝快照）
    const sink: AgentEventSink = (event) => {
      if (event.type === "message_end" && event.message.role === "user" && event.message.text === "mid-run message") {
        event.message.text = "MUTATED";
        mutated = true;
      }
    };
    const messages = await runAgentLoop([{ role: "user", text: "compute" }], baseContext(), config, llm, sink);

    // 篡改确实发生在事件侧
    expect(mutated).toBe(true);
    // 内部历史（下一轮 LLM input）未被污染
    expect(textsAt(llm, 1)).toContain("mid-run message");
    expect(textsAt(llm, 1)).not.toContain("MUTATED");
    // 返回的 newMessages 未被污染
    expect(messages.some((m) => m.text === "mid-run message")).toBe(true);
    expect(messages.some((m) => m.text === "MUTATED")).toBe(false);
  });

  it("a single poll returning several messages: array order preserved, one message event per message (steering + follow-up)", async () => {
    let steeringCalls = 0;
    let followUpCalls = 0;
    const config: AgentLoopConfig = {
      model: "m",
      getSteeringMessages: async () => {
        steeringCalls++;
        return steeringCalls === 2
          ? [{ role: "user", text: "S1" }, { role: "user", text: "S2" }]
          : [];
      },
      getFollowUpMessages: async () => {
        followUpCalls++;
        return followUpCalls === 1
          ? [{ role: "user", text: "F1" }, { role: "user", text: "F2" }]
          : [];
      },
    };
    const llm = new ScriptedLlm([textStream("A"), textStream("B"), textStream("C")]);
    const recorder = new EventRecorder();
    const messages = await runAgentLoop([{ role: "user", text: "task" }], baseContext(), config, llm, recorder.sink);

    // 同一次数组内顺序保持：下一次 LLM input 按同序看到（S1→S2、F1→F2）
    expect(textsAt(llm, 1)).toEqual(["task", "S1", "S2"]);
    expect(textsAt(llm, 2)).toEqual(["task", "S1", "S2", "F1", "F2"]);
    // 每条消息分别产生 message_start / message_end，不合并成一条
    const dynTexts = ["S1", "S2", "F1", "F2"];
    const startTexts = recorder.events.flatMap((e) =>
      e.type === "message_start" && e.message.role === "user" && dynTexts.includes(e.message.text ?? "")
        ? [e.message.text]
        : [],
    );
    const endTexts = recorder.events.flatMap((e) =>
      e.type === "message_end" && e.message.role === "user" && dynTexts.includes(e.message.text ?? "")
        ? [e.message.text]
        : [],
    );
    expect(startTexts).toEqual(["S1", "S2", "F1", "F2"]);
    expect(endTexts).toEqual(["S1", "S2", "F1", "F2"]);
    // newMessages 最终顺序：initial → S1 → S2 → F1 → F2
    expect(messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["task", "S1", "S2", "F1", "F2"]);
  });
});
