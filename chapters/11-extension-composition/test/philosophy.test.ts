/**
 * 11 章测试：三个案例（permission-gate / plan-mode / subagent）的纯函数与集成。
 * 核心断言：三个工作流全部走 10 章 Extension Runtime，循环与 Agent 零改动；
 * plan-mode 的 /plan 经 10 章 ctx.setActiveTools 动作对 running Agent 立即生效
 * （provider 可见工具列表变化，不重建 Agent）；subagent 的 child 失败走 isError。
 * 流式 mock LLM 驱动（离线）。
 */
import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { ExtensionRunner } from "../../10-extension-runtime/src/runner.ts";
import { createExtensionAwareConfig } from "../../10-extension-runtime/src/index.ts";
import type { ExtensionFactory, RuntimeConfig } from "../../10-extension-runtime/src/extension-api.ts";
import type { LLMAdapter, Tool } from "../../00-minimal-llm-call/src/index.ts";
import type { AssistantMessageEvent, Message } from "../../00-minimal-llm-call/src/index.ts";
import { createCalculatorTool } from "../../00-minimal-llm-call/src/index.ts";
import { Agent } from "../../07-session-tree/src/agent.ts";
import { TreeSession } from "../../07-session-tree/src/session-tree.ts";
import permissionGate, { decidePermission, isDangerousCommand } from "../src/permission-gate.ts";
import planMode, { isSafeCommand } from "../src/plan-mode.ts";
import subagent from "../src/subagent.ts";
import { createBashTool } from "../src/bash-tool.ts";

/** 演示环境工具集（真实存在的工具名：内置 bash/calculator + 注册 subagent）。 */
const DEMO_ACTIVE_TOOLS = ["bash", "calculator", "subagent"];

/** 流式 mock LLM：步骤用尽后重复最后一步；记录每轮请求的 provider 可见工具名与末条消息文本。 */
class ScriptedLlm implements LLMAdapter {
  private steps: (AssistantMessageEvent[])[];
  private next = 0;
  /** 每轮 complete 请求的快照（setActiveTools 全链路与 context 注入的验证依据）。 */
  calls: { tools: string[]; lastMessage?: string }[] = [];

  constructor(steps: (AssistantMessageEvent[])[]) {
    this.steps = steps;
  }

  async *complete(request: { tools?: { name: string }[]; messages?: { text?: string }[] }): AsyncIterable<AssistantMessageEvent> {
    this.calls.push({
      tools: (request.tools ?? []).map((t) => t.name),
      lastMessage: request.messages?.at(-1)?.text,
    });
    const events = this.steps[Math.min(this.next, this.steps.length - 1)];
    this.next++;
    yield* events;
  }
}

/** 流式 mock LLM：complete 直接抛错（child provider failure 用）。 */
class ThrowingLlm implements LLMAdapter {
  async *complete(): AsyncIterable<AssistantMessageEvent> {
    throw new Error("child failed");
  }
}

function textStream(text: string): AssistantMessageEvent[] {
  return [
    { type: "start", partial: { role: "assistant", stopReason: "end_turn" } },
    { type: "done", partial: { role: "assistant", stopReason: "end_turn", text } },
  ];
}

function toolStream(calls: { id: string; name: string; args: Record<string, unknown> }[]): AssistantMessageEvent[] {
  const partial = {
    role: "assistant",
    stopReason: "tool_use",
    toolCalls: calls.map((c) => ({ id: c.id, name: c.name, arguments: c.args })),
  } as const;
  return [
    { type: "start", partial },
    ...calls.map((c) => ({ type: "toolcall_start" as const, partial })),
    { type: "done", partial },
  ];
}

/** 教学 fixture 工具工厂：read/write 占位（只出现在测试；11 章不做真编码工具，12 章才做）。 */
function fixturesFactory(): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "read_fixture",
      description: "Read-only placeholder",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { content: "r" };
      },
    });
    pi.registerTool({
      name: "write_fixture",
      description: "Write placeholder",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { content: "w" };
      },
    });
  };
}

/** plan-mode 测试包装：禁用 write_fixture（Pi 硬编码 PLAN_MODE_DISABLED_TOOLS 的 fixture 注入形）。 */
function planModeWithFixtures(): ExtensionFactory {
  return (pi) => planMode(pi, { disabledToolNames: ["write_fixture"] });
}

/** 建 runner 并加载工厂（activeTools 默认演示工具集）。 */
async function makeRunner(factories: ExtensionFactory[]): Promise<ExtensionRunner> {
  const config: RuntimeConfig = { model: "m", activeTools: [...DEMO_ACTIVE_TOOLS] };
  const runner = new ExtensionRunner({ cwd: tmpdir(), config, session: new TreeSession() });
  await runner.load(factories);
  return runner;
}

/** 组装：07 Agent + 完整工具宇宙 + bindToolRuntime 绑定 + 扩展钩子（三个案例统一的组装层）。 */
function makeBoundAgent(runner: ExtensionRunner, builtins: Tool[], llm: LLMAdapter): Agent {
  const allTools = [...builtins, ...runner.getRegisteredTools()];
  const agent = new Agent({
    systemPrompt: "Assistant",
    tools: allTools,
    llm,
    config: { model: "m", ...createExtensionAwareConfig(runner) },
  });
  runner.bindToolRuntime({
    resolve: (names) => allTools.filter((t) => names.includes(t.name)),
    apply: (tools) => {
      agent.state.tools = tools;
    },
  });
  return agent;
}

describe("permission-gate (Chapter 11 case 1, No permission popups → extension)", () => {
  it("pure function: dangerous pattern matching (Pi permission-gate.ts L11, three regexes)", () => {
    expect(isDangerousCommand("rm -rf /tmp/x")).toBe(true);
    expect(isDangerousCommand("sudo apt install x")).toBe(true);
    expect(isDangerousCommand("chmod 777 /tmp/x")).toBe(true);
    expect(isDangerousCommand("echo hello")).toBe(false);
    expect(isDangerousCommand("ls -la")).toBe(false);
  });

  it("pure function: decision (no UI → deny by default; allow simulates user confirmation; safe commands pass)", () => {
    expect(decidePermission("rm -rf /tmp/x", false)).toMatchObject({ block: true });
    expect(decidePermission("rm -rf /tmp/x", false).reason).toContain("dangerous command");
    expect(decidePermission("rm -rf /tmp/x", true)).toEqual({ block: false }); // 用户允许
    expect(decidePermission("echo hello", false)).toEqual({ block: false }); // 安全命令
  });

  it("integration: a dangerous bash command becomes an error result (full Intercept chain), a safe command really runs", async () => {
    const runner = await makeRunner([permissionGate]);
    const agent = new Agent({
      systemPrompt: "Assistant",
      tools: [createBashTool(), ...runner.getVisibleTools()],
      llm: new ScriptedLlm([
        toolStream([{ id: "c1", name: "bash", args: { command: "rm -rf /tmp/lpia-11-nonexistent" } }]),
        toolStream([{ id: "c2", name: "bash", args: { command: "echo hello" } }]),
        textStream("done"),
      ]),
      config: { model: "m", ...createExtensionAwareConfig(runner) },
    });
    await agent.prompt("Run");
    // 拦截证明 = reason 文本：若 execute 真发生过，结果会是 rm 的 stderr 而非拦截原因
    const rmResult = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "bash" && m.text?.includes("dangerous command"));
    expect(rmResult?.isError).toBe(true);
    const echoResult = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "bash" && m.text === "hello");
    expect(echoResult?.isError).toBe(false);
  });
});

describe("plan-mode (Chapter 11 case 2, No plan mode → extension)", () => {
  it("pure function: bash allowlist check (Pi plan-mode/utils.ts isSafeCommand L97-101)", () => {
    expect(isSafeCommand("cat file.txt")).toBe(true);
    expect(isSafeCommand("ls -la")).toBe(true);
    expect(isSafeCommand("echo hello")).toBe(true);
    expect(isSafeCommand("rm file.txt")).toBe(false);
    expect(isSafeCommand("mv a b")).toBe(false);
    expect(isSafeCommand("ls > out.txt")).toBe(false); // 重定向
    expect(isSafeCommand("git add .")).toBe(false);
  });

  it("integration: /plan takes effect on a running Agent immediately — provider-visible tools change, context is injected, exiting restores (Chapter 10 Reconfigure seam check)", async () => {
    const config: RuntimeConfig = { model: "m", activeTools: [...DEMO_ACTIVE_TOOLS, "read_fixture", "write_fixture"] };
    const runner = new ExtensionRunner({ cwd: tmpdir(), config, session: new TreeSession() });
    await runner.load([subagent, fixturesFactory(), planModeWithFixtures()]);

    // 1-2. 构造 running Agent（工具快照 = 全部 5 个），初始 provider 可见 read + write
    const llm = new ScriptedLlm([textStream("initial turn"), textStream("read-only turn"), textStream("restored turn")]);
    const agent = makeBoundAgent(runner, [createBashTool(), createCalculatorTool()], llm);
    await agent.prompt("Initial");
    expect(llm.calls[0].tools).toEqual(["bash", "calculator", "subagent", "read_fixture", "write_fixture"]);

    // 3-4. /plan：不重建 Agent，动作经 ctx.setActiveTools 写 running agent.state.tools
    await runner.runCommand("plan");
    expect(agent.state.tools.map((t) => (t as Tool).name)).toEqual(["bash", "calculator", "subagent", "read_fixture"]);
    expect(config.activeTools).toEqual(["bash", "calculator", "subagent", "read_fixture"]); // 配置同步

    // 5-7. 下一次 provider call：write_fixture 消失、PLAN MODE context 注入存在
    await agent.prompt("Read-only exploration");
    expect(llm.calls[1].tools).toEqual(["bash", "calculator", "subagent", "read_fixture"]);
    expect(llm.calls[1].lastMessage).toContain("[PLAN MODE ACTIVE]");

    // 8-10. /plan 退出：进入前工具集完整恢复，下一次 provider call 看到 write_fixture 回归
    await runner.runCommand("plan");
    expect(agent.state.tools.map((t) => (t as Tool).name)).toEqual(["bash", "calculator", "subagent", "read_fixture", "write_fixture"]);
    await agent.prompt("Restore");
    expect(llm.calls[2].tools).toEqual(["bash", "calculator", "subagent", "read_fixture", "write_fixture"]);
  });

  it("integration: plan mode bash allowlist interception (non-allowlisted blocked, allowlisted passes), same Agent with zero rebuilds", async () => {
    const runner = await makeRunner([planMode, subagent]);
    const agent = makeBoundAgent(
      runner,
      [createBashTool(), createCalculatorTool()],
      new ScriptedLlm([
        toolStream([{ id: "c1", name: "bash", args: { command: "rm file.txt" } }]), // 非白名单 → 拦
        toolStream([{ id: "c2", name: "bash", args: { command: "echo ok" } }]), // 白名单 → 放行
        textStream("done"),
      ]),
    );
    await runner.runCommand("plan"); // 先构造 Agent 后 /plan（与 demo 同序）
    await agent.prompt("Explore");
    const blocked = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "bash" && m.text?.includes("allowlist"));
    expect(blocked?.isError).toBe(true);
    expect(agent.state.messages.some((m) => m.role === "toolResult" && m.toolName === "bash" && m.text === "ok")).toBe(true);

    // /plan 关闭：同一 Agent 的工具集恢复（不重建）
    await runner.runCommand("plan");
    expect(agent.state.tools.map((t) => (t as Tool).name)).toEqual(DEMO_ACTIVE_TOOLS);
  });

  it("Inject: after /plan is enabled, context gets a read-only hint ([PLAN MODE ACTIVE])", async () => {
    const runner = await makeRunner([planMode]);
    const ctx = runner.createContext();
    expect(await runner.emitContext([{ role: "user", text: "Task" }])).toHaveLength(1); // 未开启不注入
    await runner.runCommand("plan", ctx);
    const out = await runner.emitContext([{ role: "user", text: "Task" }]);
    expect(out.at(-1)?.text).toContain("[PLAN MODE ACTIVE]");
  });
});

describe("subagent (Chapter 11 case 3, No sub-agents → extension)", () => {
  it("delegation: the sub-agent runs independently (separate context), its result returns to the main history; sub-agent internal messages stay out of the parent history", async () => {
    const config = { model: "m", activeTools: ["subagent", "calculator"], llm: new ScriptedLlm([textStream("Subtask done")]) } as RuntimeConfig;
    const runner = new ExtensionRunner({ cwd: tmpdir(), config, session: new TreeSession() });
    await runner.load([subagent]);

    const agent = new Agent({
      systemPrompt: "Assistant",
      tools: [createCalculatorTool(), ...runner.getVisibleTools()],
      llm: new ScriptedLlm([
        toolStream([{ id: "c1", name: "subagent", args: { task: "Research the project structure" } }]),
        textStream("Main done"),
      ]),
      config: { model: "m" },
    });
    await agent.prompt("Delegate");

    // 父历史 = user → assistant(tool call) → toolResult → assistant（子内部消息一条都不进父历史）
    expect(agent.state.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    const result = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "subagent");
    expect(result?.isError).toBe(false);
    expect(result?.text).toContain("Sub-agent reply: Subtask done");
    // 隔离证据：父只能经 ToolResult 看到子 agent 最终回答，子历史只有计数投影
    expect(agent.state.messages.filter((m) => m.text?.includes("Subtask done"))).toHaveLength(1);
    expect(result?.details).toMatchObject({ subMessages: 2 }); // 子侧：task + assistant 回复
  });

  it("child failure: the sub LLM throws → the parent receives an isError ToolResult (Pi exitCode/stopReason → isError; teaching version via Chapter 07 errorMessage + throw), the parent continues", async () => {
    const config = { model: "m", activeTools: ["subagent"], llm: new ThrowingLlm() } as RuntimeConfig;
    const runner = new ExtensionRunner({ cwd: tmpdir(), config, session: new TreeSession() });
    await runner.load([subagent]);

    const agent = new Agent({
      systemPrompt: "Assistant",
      tools: [...runner.getVisibleTools()],
      llm: new ScriptedLlm([
        toolStream([{ id: "c1", name: "subagent", args: { task: "Task" } }]),
        textStream("Main continues"),
      ]),
      config: { model: "m", ...createExtensionAwareConfig(runner) },
    });
    await agent.prompt("Delegate");
    const result = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "subagent");
    expect(result?.isError).toBe(true);
    expect(result?.text).toContain("sub-agent failed");
    expect(result?.text).toContain("child failed");
    // 父 loop 收到错误结果后仍继续下一轮
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", text: "Main continues" });
  });

  it("abort boundary: parent signal aborts → throws once detected after the child finishes (Chapter 07 Agent has no public abort seam; Pi uses child-process SIGTERM/SIGKILL)", async () => {
    const config = { model: "m", activeTools: ["subagent"], llm: new ScriptedLlm([textStream("Sub done")]) } as RuntimeConfig;
    const runner = new ExtensionRunner({ cwd: tmpdir(), config, session: new TreeSession() });
    await runner.load([subagent]);
    const tool = runner.getRegisteredTools().find((t) => t.name === "subagent");
    if (!tool) throw new Error("subagent not registered");
    const aborted = new AbortController();
    aborted.abort();
    await expect(tool.execute({ task: "Task" }, undefined, aborted.signal)).rejects.toThrow("aborted");
  });

  it("parallel: two subagent calls in one batch each build their own sub-Agent, results do not leak into each other (teaching equivalent of Pi parallel mode: per-execute isolation)", async () => {
    const config = {
      model: "m",
      activeTools: ["subagent"],
      llm: new ScriptedLlm([textStream("A result"), textStream("B result")]),
    } as RuntimeConfig;
    const runner = new ExtensionRunner({ cwd: tmpdir(), config, session: new TreeSession() });
    await runner.load([subagent]);

    const agent = new Agent({
      systemPrompt: "Assistant",
      tools: [...runner.getVisibleTools()],
      llm: new ScriptedLlm([
        toolStream([
          { id: "c1", name: "subagent", args: { task: "Task A" } },
          { id: "c2", name: "subagent", args: { task: "Task B" } },
        ]),
        textStream("All done"),
      ]),
      config: { model: "m", ...createExtensionAwareConfig(runner) },
    });
    await agent.prompt("Delegate in parallel");
    const results = agent.state.messages.filter((m) => m.role === "toolResult" && m.toolName === "subagent");
    expect(results).toHaveLength(2);
    const texts = results.map((r) => r.text);
    expect(texts.some((t) => t?.includes("A result"))).toBe(true);
    expect(texts.some((t) => t?.includes("B result"))).toBe(true);
    // 互不污染：每个结果只含自己子 agent 的回复
    expect(texts.filter((t) => t?.includes("A result"))[0]).not.toContain("B result");
    expect(texts.filter((t) => t?.includes("B result"))[0]).not.toContain("A result");
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", text: "All done" });
  });
});

describe("extension composition (three cases coexisting)", () => {
  it("three workflows coexist in one run: permission-gate blocks rm + plan-mode blocks + subagent delegates, zero loop changes", async () => {
    const config = {
      model: "m",
      activeTools: [...DEMO_ACTIVE_TOOLS],
      llm: new ScriptedLlm([textStream("Sub done")]),
    } as RuntimeConfig;
    const runner = new ExtensionRunner({ cwd: tmpdir(), config, session: new TreeSession() });
    await runner.load([permissionGate, planMode, subagent]);
    // 先构造 + 绑定，再 /plan：与 demo 同序，锁定「运行中切换」语义
    const agent = makeBoundAgent(
      runner,
      [createBashTool(), createCalculatorTool()],
      new ScriptedLlm([
        toolStream([{ id: "c1", name: "bash", args: { command: "rm -rf /tmp/lpia-11-x" } }]), // permission-gate 拦（plan 也拦，先到先得）
        toolStream([{ id: "c2", name: "bash", args: { command: "echo safe" } }]), // plan 白名单放行
        toolStream([{ id: "c3", name: "subagent", args: { task: "Subtask" } }]), // subagent 委托
        textStream("All done"),
      ]),
    );
    await runner.runCommand("plan");
    await agent.prompt("Run");
    const msgs = agent.state.messages;
    // permission-gate 拦截优先命中（first-block 短路）
    expect(msgs.some((m) => m.role === "toolResult" && m.toolName === "bash" && m.isError && m.text?.includes("dangerous command"))).toBe(true);
    // plan 白名单放行
    expect(msgs.some((m) => m.role === "toolResult" && m.toolName === "bash" && m.text === "safe")).toBe(true);
    // subagent 委托成功
    expect(msgs.some((m) => m.role === "toolResult" && m.toolName === "subagent" && m.text?.includes("Sub done"))).toBe(true);
    // 收尾断言：末条 assistant 正常（循环未被任何扩展破坏）
    expect(msgs.at(-1)).toMatchObject({ role: "assistant", text: "All done" });
  });
});
