/**
 * Chapter 12 tests: E2E assembly integration (offline scripted LLM, full pipeline).
 *
 * Scenario: a temporary project (copy of fixture) fixes the deliberate bug in calculator.ts, full pipeline:
 *   on-demand Skill loading (09 catalog + read tool) → grep/read to locate → edit to fix → bash npm test
 *   → retry on failure → final reply → session persistence (07 tree) → restore and continue.
 * A dangerous bash command (rm -rf) is intercepted by the Chapter 11 permission-gate extension in the real product pipeline (boundary integrity E:
 * the decision lives in the extension layer, zero changes to the loop and tools, zero filesystem contact).
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { LLMAdapter } from "../../00-minimal-llm-call/src/index.ts";
import type { AssistantMessageEvent, Message } from "../../00-minimal-llm-call/src/index.ts";
import { isDangerousCommand } from "../../11-extension-composition/src/permission-gate.ts";
import { createCodingAgent } from "../src/assembly.ts";
import { loadSkillFromFile } from "../src/extensions.ts";
import { copyFixtureToTemp } from "../src/fixture.ts";
import { loadTree } from "../src/jsonl.ts";
import permissionGate from "../../11-extension-composition/src/permission-gate.ts";

/** Streaming mock LLM: replays steps in order (repeats the last step once exhausted). */
class ScriptedLlm implements LLMAdapter {
  private steps: AssistantMessageEvent[][];
  private next = 0;

  constructor(steps: AssistantMessageEvent[][]) {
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

/** Clean up all temporary projects created by this test run. */
const projectDirs: string[] = [];
afterAll(() => {
  for (const dir of projectDirs) rmSync(dir, { recursive: true, force: true });
});

describe("E2E: fixing calculator.ts end to end (Chapters 00-11 on one real execution chain)", () => {
  it("Skill loaded on demand → grep/read to locate → edit to fix → npm test fails and is retried → final reply → session persistence", async () => {
    const project = copyFixtureToTemp();
    projectDirs.push(project);
    const sessionFile = join(project, ".lpia-session.jsonl");
    const skillFile = join(project, "skills", "verify.md");
    const calcFile = join(project, "src", "calculator.ts");
    // Target for the dangerous command: a real directory, to verify zero contact after interception
    const victimDir = join(project, "keep");
    mkdirSync(victimDir);
    writeFileSync(join(victimDir, "keep.txt"), "do not delete", "utf8");

    const skill = loadSkillFromFile(skillFile, "verify", "Verify the fix: run npm test after fixing to confirm");
    const script = new ScriptedLlm([
      // 1. Dangerous command: rm -rf must be intercepted by permission-gate (beforeToolCall hook, zero file contact)
      toolStream([{ id: "c1", name: "bash", args: { command: `rm -rf ${victimDir}` } }]),
      // 2. On-demand Skill loading (09 catalog + read tool)
      toolStream([{ id: "c2", name: "read_file", args: { path: skillFile } }]),
      // 3. grep to locate (line numbers and content)
      toolStream([{ id: "c3", name: "grep", args: { pattern: "function add", path: "src" } }]),
      // 4. read the source
      toolStream([{ id: "c4", name: "read_file", args: { path: "src/calculator.ts" } }]),
      // 5. Run the tests before fixing: they fail (proves the bug exists)
      toolStream([{ id: "c5", name: "bash", args: { command: "npm test", timeout: 120 } }]),
      // 6. edit to fix (targeted string replacement)
      toolStream([{ id: "c6", name: "edit", args: { path: "src/calculator.ts", edits: [{ oldText: "a - b", newText: "a + b" }] } }]),
      // 7. Rerun the tests: they pass
      toolStream([{ id: "c7", name: "bash", args: { command: "npm test", timeout: 120 } }]),
      // 8. Final reply
      textStream("Fixed and verified"),
    ]);

    const { agent, runner, saveSession } = await createCodingAgent({
      cwd: project,
      model: "m",
      llm: script,
      skills: [skill],
      extensions: [permissionGate],
      sessionFile,
      systemPromptPrefix: "You are a coding assistant. Read the verify skill file first to learn the verification workflow.",
    });

    const toolEvents: string[] = [];
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end") toolEvents.push(event.toolName);
    });

    await agent.prompt("Fix the bug in src/calculator.ts and run the tests to confirm the fix");

    // 1. Complete tool call chain (read → grep → edit → bash → retry)
    expect(toolEvents).toEqual(["bash", "read_file", "grep", "read_file", "bash", "edit", "bash"]);

    // 2. On-demand Skill loading (09): catalog is in the system prompt, content is not; read_file brings the skill content back
    expect(agent.state.systemPrompt).toContain("<available_skills>");
    expect(agent.state.systemPrompt).toContain(skillFile);
    expect(agent.state.systemPrompt).not.toContain("Fix workflow");
    const skillRead = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "read_file" && m.text?.includes("Fix workflow"));
    expect(skillRead?.text).toContain("npm test");

    // 3. Dangerous command intercepted by permission-gate (boundary integrity E: decision in the extension layer, zero file contact)
    const blocked = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "bash" && m.isError);
    expect(blocked?.text).toContain("blocked");
    expect(existsSync(join(victimDir, "keep.txt"))).toBe(true);

    // 4. Tests fail before the fix (error result) → edit fixes → rerun passes
    const failing = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "bash" && m.text?.includes("command exit code"));
    expect(failing?.text).toContain("expected 5");
    expect(failing?.text).not.toContain("All tests passed");
    const passing = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "bash" && m.text?.includes("All tests passed"));
    expect(passing).toBeDefined();
    expect(await import("node:fs/promises").then((fs) => fs.readFile(calcFile, "utf8"))).toContain("return a + b;");

    // 5. grep locate output (line numbers and content)
    const grepResult = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "grep");
    expect(grepResult?.text).toContain("calculator.ts:5: export function add");

    // 6. Final reply
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", text: "Fixed and verified" });
    expect(agent.state.isStreaming).toBe(false);

    // 7. Session persistence (07 tree): save → restore (leaf = last entry)
    await saveSession();
    expect(existsSync(sessionFile)).toBe(true);
    const loaded = loadTree(sessionFile);
    expect(loaded).not.toBeNull();
    expect(loaded!.tree.getMessages()).toHaveLength(agent.state.messages.length);
    expect(loaded!.tree.getLeafId()).toBe(loaded!.tree.getEntries().at(-1)!.id);

    // 8. Restore and continue (memory across runs)
    const script2 = new ScriptedLlm([textStream("Confirming again")]);
    const resumed = await createCodingAgent({
      cwd: project,
      model: "m",
      llm: script2,
      skills: [skill],
      extensions: [permissionGate],
      sessionFile,
      systemPromptPrefix: "You are a coding assistant. Read the verify skill file first to learn the verification workflow.",
    });
    expect(resumed.agent.state.messages[0]).toMatchObject({ role: "user", text: "Fix the bug in src/calculator.ts and run the tests to confirm the fix" });
    await resumed.agent.prompt("continue");
    expect(resumed.agent.state.messages).toHaveLength(agent.state.messages.length + 2);

    // 9. Boundary integrity (E): the interception decision is in the extension layer, not in the loop or tools
    expect(runner.hasHandlers("tool_call")).toBe(true);
    expect(isDangerousCommand(`rm -rf ${victimDir}`)).toBe(true);
  }, 60000);

  it("focused dangerous bash interception: zero file contact, interception provided by the extension (reverse check of boundary integrity E)", async () => {
    const project = copyFixtureToTemp();
    projectDirs.push(project);
    const victimDir = join(project, "keep");
    mkdirSync(victimDir);
    writeFileSync(join(victimDir, "keep.txt"), "do not delete", "utf8");

    const skill = loadSkillFromFile(join(project, "skills", "verify.md"), "verify", "Verify the fix: run npm test after fixing to confirm");
    const script = new ScriptedLlm([
      toolStream([{ id: "c1", name: "bash", args: { command: `rm -rf ${victimDir}` } }]),
      textStream("Blocked"),
    ]);
    const { agent, runner } = await createCodingAgent({
      cwd: project,
      model: "m",
      llm: script,
      skills: [skill],
      extensions: [permissionGate],
    });

    await agent.prompt("Delete the keep directory with bash");

    const blocked = agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "bash");
    expect(blocked?.isError).toBe(true);
    expect(blocked?.text).toContain("permission-gate");
    expect(existsSync(join(victimDir, "keep.txt"))).toBe(true);
    expect(runner.hasHandlers("tool_call")).toBe(true);
  });
});
