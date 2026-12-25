/**
 * Chapter 11 tests: pure functions and integration for the three case studies (permission-gate / plan-mode / subagent).
 * Core assertion: all three workflows go through the Chapter 10 Extension Runtime, with zero changes to the loop and the Agent;
 * plan-mode's /plan takes effect on the running Agent immediately via the Chapter 10 ctx.setActiveTools action
 * (the provider-visible tool list changes without rebuilding the Agent); a subagent child failure goes down the isError path.
 * Driven by a streaming mock LLM (offline).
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

/** Demo environment tool set (tool names that actually exist: built-in bash/calculator + the registered subagent). */
const DEMO_ACTIVE_TOOLS = ["bash", "calculator", "subagent"];

/** Streaming mock LLM: repeats the last step once the steps run out; records each round's provider-visible tool names and last message text. */
class ScriptedLlm implements LLMAdapter {
  private steps: (AssistantMessageEvent[])[];
  private next = 0;
  /** Snapshot of each round's complete request (the basis for verifying the full setActiveTools pipeline and context injection). */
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

/** Streaming mock LLM: complete throws immediately (used for child provider failure). */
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

/** Teaching fixture tool factory: read/write placeholders (test-only; Chapter 11 does not build real coding tools, Chapter 12 does). */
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

/** plan-mode test wrapper: disables write_fixture (the fixture-injected form of Pi's hardcoded PLAN_MODE_DISABLED_TOOLS). */
function planModeWithFixtures(): ExtensionFactory {
  return (pi) => planMode(pi, { disabledToolNames: ["write_fixture"] });
}

/** Creates a runner and loads the factories (activeTools defaults to the demo tool set). */
async function makeRunner(factories: ExtensionFactory[]): Promise<ExtensionRunner> {
  const config: RuntimeConfig = { model: "m", activeTools: [...DEMO_ACTIVE_TOOLS] };
  const runner = new ExtensionRunner({ cwd: tmpdir(), config, session: new TreeSession() });
  await runner.load(factories);
  return runner;
}

/** Assembly: 07 Agent + full tool universe + bindToolRuntime binding + extension hooks (the shared assembly layer for the three case studies). */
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
    expect(decidePermission("rm -rf /tmp/x", true)).toEqual({ block: false }); // user allowed
    expect(decidePermission("echo hello", false)).toEqual({ block: false }); // safe command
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
    // Proof of interception = the reason text: had execute actually run, the result would be rm's stderr rather than the block reason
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
    expect(isSafeCommand("ls > out.txt")).toBe(false); // redirection
    expect(isSafeCommand("git add .")).toBe(false);
  });

  it("integration: /plan takes effect on a running Agent immediately — provider-visible tools change, context is injected, exiting restores (Chapter 10 Reconfigure seam check)", async () => {
    const config: RuntimeConfig = { model: "m", activeTools: [...DEMO_ACTIVE_TOOLS, "read_fixture", "write_fixture"] };
    const runner = new ExtensionRunner({ cwd: tmpdir(), config, session: new TreeSession() });
    await runner.load([subagent, fixturesFactory(), planModeWithFixtures()]);

    // 1-2. Construct the running Agent (tool snapshot = all 5); initially the provider sees read + write
    const llm = new ScriptedLlm([textStream("initial turn"), textStream("read-only turn"), textStream("restored turn")]);
    const agent = makeBoundAgent(runner, [createBashTool(), createCalculatorTool()], llm);
    await agent.prompt("Initial");
    expect(llm.calls[0].tools).toEqual(["bash", "calculator", "subagent", "read_fixture", "write_fixture"]);

    // 3-4. /plan: without rebuilding the Agent, the action writes the running agent.state.tools via ctx.setActiveTools
    await runner.runCommand("plan");
    expect(agent.state.tools.map((t) => (t as Tool).name)).toEqual(["bash", "calculator", "subagent", "read_fixture"]);
    expect(config.activeTools).toEqual(["bash", "calculator", "subagent", "read_fixture"]); // config synced

    // 5-7. Next provider call: write_fixture is gone and the PLAN MODE context injection is present
    await agent.prompt("Read-only exploration");
    expect(llm.calls[1].tools).toEqual(["bash", "calculator", "subagent", "read_fixture"]);
    expect(llm.calls[1].lastMessage).toContain("[PLAN MODE ACTIVE]");

    // 8-10. Exit /plan: the pre-entry tool set is fully restored, and the next provider call sees write_fixture again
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
        toolStream([{ id: "c1", name: "bash", args: { command: "rm file.txt" } }]), // not allowlisted → blocked
        toolStream([{ id: "c2", name: "bash", args: { command: "echo ok" } }]), // allowlisted → allowed
        textStream("done"),
      ]),
    );
    await runner.runCommand("plan"); // construct the Agent first, then /plan (same order as the demo)
    await agent.prompt("Explore");
    const blocked = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "bash" && m.text?.includes("allowlist"));
    expect(blocked?.isError).toBe(true);
    expect(agent.state.messages.some((m) => m.role === "toolResult" && m.toolName === "bash" && m.text === "ok")).toBe(true);

    // /plan off: the same Agent's tool set is restored (no rebuild)
    await runner.runCommand("plan");
    expect(agent.state.tools.map((t) => (t as Tool).name)).toEqual(DEMO_ACTIVE_TOOLS);
  });

  it("Inject: after /plan is enabled, context gets a read-only hint ([PLAN MODE ACTIVE])", async () => {
    const runner = await makeRunner([planMode]);
    const ctx = runner.createContext();
    expect(await runner.emitContext([{ role: "user", text: "Task" }])).toHaveLength(1); // no injection when not enabled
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

    // Parent history = user → assistant(tool call) → toolResult → assistant (not a single child-internal message enters the parent history)
    expect(agent.state.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    const result = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "subagent");
    expect(result?.isError).toBe(false);
    expect(result?.text).toContain("Sub-agent reply: Subtask done");
    // Isolation evidence: the parent sees the sub-agent's final answer only via the ToolResult; the child history appears only as a count projection
    expect(agent.state.messages.filter((m) => m.text?.includes("Subtask done"))).toHaveLength(1);
    expect(result?.details).toMatchObject({ subMessages: 2 }); // child side: task + assistant reply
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
    // The parent loop still continues to the next round after receiving the error result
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
    // No cross-contamination: each result contains only its own sub-agent's reply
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
    // Construct + bind first, then /plan: same order as the demo, locking in the "switch while running" semantics
    const agent = makeBoundAgent(
      runner,
      [createBashTool(), createCalculatorTool()],
      new ScriptedLlm([
        toolStream([{ id: "c1", name: "bash", args: { command: "rm -rf /tmp/lpia-11-x" } }]), // blocked by permission-gate (plan would block it too; first come, first served)
        toolStream([{ id: "c2", name: "bash", args: { command: "echo safe" } }]), // allowed by the plan allowlist
        toolStream([{ id: "c3", name: "subagent", args: { task: "Subtask" } }]), // subagent delegation
        textStream("All done"),
      ]),
    );
    await runner.runCommand("plan");
    await agent.prompt("Run");
    const msgs = agent.state.messages;
    // permission-gate interception wins first (first-block short-circuit)
    expect(msgs.some((m) => m.role === "toolResult" && m.toolName === "bash" && m.isError && m.text?.includes("dangerous command"))).toBe(true);
    // allowed by the plan allowlist
    expect(msgs.some((m) => m.role === "toolResult" && m.toolName === "bash" && m.text === "safe")).toBe(true);
    // subagent delegation succeeds
    expect(msgs.some((m) => m.role === "toolResult" && m.toolName === "subagent" && m.text?.includes("Sub done"))).toBe(true);
    // Wrap-up assertion: the last assistant message is normal (the loop was not broken by any extension)
    expect(msgs.at(-1)).toMatchObject({ role: "assistant", text: "All done" });
  });
});
