/**
 * 09 章测试：三种扩展形态，技能目录 + 按需读取、uiOnly 消息过滤、addedToolNames 动态工具。
 * 流式 mock LLM 驱动（离线）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop } from "../src/agent-loop.ts";
import {
  createToolRegistry,
  formatSkillInvocation,
  formatSkillsForSystemPrompt,
  loadSkillFromFile,
  readSkillContent,
  type Skill,
} from "../src/extensions.ts";
import { convertToLlm } from "../../00-minimal-llm-call/src/index.ts";
import type { LLMAdapter } from "../../00-minimal-llm-call/src/index.ts";
import type { AssistantMessageEvent, Message, Tool } from "../../00-minimal-llm-call/src/index.ts";
import { createCalculatorTool, createEchoTool } from "../../00-minimal-llm-call/src/index.ts";

/** 流式 mock LLM：记录输入（含 tools）。 */
class ChatLlm implements LLMAdapter {
  private steps: (AssistantMessageEvent[])[];
  private next = 0;
  readonly seenInputs: { messages: Message[]; tools: unknown[] }[] = [];

  constructor(steps: (AssistantMessageEvent[])[]) {
    this.steps = steps;
  }

  async *complete(input: Parameters<LLMAdapter["complete"]>[0]): AsyncIterable<AssistantMessageEvent> {
    this.seenInputs.push({ messages: [...input.messages], tools: [...(input.tools ?? [])] });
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

/** 返回 addedToolNames 的工具：引入 "echo" 工具。 */
function dynamicTool(): Tool {
  return {
    name: "unlock",
    description: "Unlock the echo tool",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: "echo unlocked", addedToolNames: ["echo"] };
    },
  };
}

/** 按需读取工具：read_skill 返回技能文件内容（模型凭 location 调用）。 */
function readSkillTool(filePath: string): Tool {
  return {
    name: "read_skill",
    description: "Read a skill file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async execute(args: { path: string }) {
      return { content: readSkillContent(args.path) };
    },
  };
}

/** 临时技能文件（afterEach 统一清理）。 */
let skillCounter = 0;
let tempRoot: string | undefined;
function tempSkillFile(content: string): string {
  tempRoot ??= mkdtempSync(join(tmpdir(), "lpia-09-"));
  const file = join(tempRoot, `skill-${skillCounter++}.md`);
  writeFileSync(file, content, "utf8");
  return file;
}

describe("extensions (Chapter 09)", () => {
  it("formatSkillsForSystemPrompt: catalog block contains only name/description/location, not content (Pi system-prompt.ts L3-25)", () => {
    const file = tempSkillFile("Calculate with the calculator tool");
    const block = formatSkillsForSystemPrompt([
      { name: "calc", description: "Handle calculation tasks", content: "Calculate with the calculator tool", filePath: file },
    ]);
    expect(block).toContain("<available_skills>");
    expect(block).toContain(`<skill name="calc" location="${file}">`);
    expect(block).toContain("Handle calculation tasks");
    // content 不注入系统提示词：模型凭 location 按需读取
    expect(block).not.toContain("Calculate with the calculator tool");
    expect(formatSkillsForSystemPrompt([])).toBe("");
  });

  it("readSkillContent / loadSkillFromFile: read the skill file on demand (minimal Pi skills.ts L50-76)", () => {
    const file = tempSkillFile("Use the calculator tool to compute the result.");
    const skill = loadSkillFromFile(file, "calc", "Handle arithmetic calculations");
    expect(skill).toMatchObject({ name: "calc", description: "Handle arithmetic calculations", filePath: file });
    expect(skill.content).toBe("Use the calculator tool to compute the result.");
    expect(readSkillContent(file)).toBe("Use the calculator tool to compute the result.");
  });

  it("formatSkillInvocation: full skill block (Pi skills.ts L38-41), extra instructions can be appended", () => {
    const skill: Skill = { name: "calc", description: "Calculate", content: "Calculate with calculator", filePath: "/tmp/calc.md" };
    const block = formatSkillInvocation(skill);
    expect(block).toContain('<skill name="calc" location="/tmp/calc.md">');
    expect(block).toContain("Calculate with calculator");
    expect(formatSkillInvocation(skill, "Keep the answer concise")).toContain("Keep the answer concise");
  });

  it("uiOnly messages are filtered by convertToLlm (Pi comment example: Filter out UI-only messages)", () => {
    const messages: Message[] = [
      { role: "user", text: "Task" },
      { role: "user", text: "UI notice: connecting", uiOnly: true },
      { role: "assistant", text: "Reply" },
    ];
    const llm = convertToLlm(messages);
    expect(llm).toHaveLength(2);
    expect(llm.some((m) => m.role === "user" && (m as { content?: unknown }).content === "UI notice: connecting")).toBe(false);
  });

  it("addedToolNames dynamic tools: the result introduces a new tool, visible to the model in later turns (Pi types.ts L368-369)", async () => {
    const registry = createToolRegistry([createCalculatorTool(), createEchoTool()]);
    const chat = new ChatLlm([toolStream([{ id: "c1", name: "unlock", args: {} }]), textStream("Done after unlocking")]);

    await runAgentLoop(
      [{ role: "user", text: "Unlock" }],
      { systemPrompt: "Assistant", messages: [], tools: [createCalculatorTool(), dynamicTool()] },
      {
        model: "m",
        loadTools: (names) => registry.load(names),
      },
      chat,
      () => {},
    );

    // 第 2 轮 LLM 输入的工具列表包含动态引入的 echo
    expect(chat.seenInputs.length).toBe(2);
    const secondTools = chat.seenInputs[1].tools.map((t) => (t as { name: string }).name);
    expect(secondTools).toContain("echo");
  });

  it("across runs: dynamically loaded tools are written back to the caller context (Pi transcript point onward semantics)", async () => {
    const registry = createToolRegistry([createCalculatorTool(), createEchoTool()]);
    const context: Parameters<typeof runAgentLoop>[1] = {
      systemPrompt: "Assistant",
      messages: [],
      tools: [createCalculatorTool(), dynamicTool()],
    };
    // run 1：解锁 echo
    const chat1 = new ChatLlm([toolStream([{ id: "c1", name: "unlock", args: {} }]), textStream("Done after unlocking")]);
    await runAgentLoop(
      [{ role: "user", text: "Unlock" }],
      context,
      { model: "m", loadTools: (names) => registry.load(names) },
      chat1,
      () => {},
    );
    // 调用方持有的 context.tools 已回写：echo 在 run 2 可用
    expect(context.tools?.map((t) => (t as { name: string }).name)).toContain("echo");
    // run 2：模型直接请求 echo
    const chat2 = new ChatLlm([toolStream([{ id: "c2", name: "echo", args: { text: "Hello" } }]), textStream("Done")]);
    const run2 = await runAgentLoop(
      [{ role: "user", text: "Echo" }],
      context,
      { model: "m", loadTools: (names) => registry.load(names) },
      chat2,
      () => {},
    );
    const echoResult = run2.find((m) => m.role === "toolResult" && m.toolName === "echo");
    expect(echoResult).toMatchObject({ isError: false, text: "Hello" });
  });

  it("combined: skill catalog + uiOnly filtering + dynamic tools end to end", async () => {
    const skillFile = tempSkillFile("Calculate with the calculator tool");
    const skillsBlock = formatSkillsForSystemPrompt([
      { name: "calc", description: "Calculation tasks", content: "Calculate with the calculator tool", filePath: skillFile },
    ]);
    const systemPrompt = `You are an assistant.\n${skillsBlock}`;
    const registry = createToolRegistry([createEchoTool()]);
    const chat = new ChatLlm([toolStream([{ id: "c1", name: "unlock", args: {} }]), textStream("Done")]);

    await runAgentLoop(
      [{ role: "user", text: "Unlock and calculate" }, { role: "user", text: "(connection status)", uiOnly: true }],
      { systemPrompt, messages: [], tools: [createCalculatorTool(), dynamicTool()] },
      {
        model: "m",
        loadTools: (names) => registry.load(names),
      },
      chat,
      () => {},
    );

    // 第 1 轮输入：内部历史含 uiOnly 消息（过滤发生在 convertToLlm，adapter 内部；独立用例验证）
    expect(chat.seenInputs[0].messages).toHaveLength(2);
    expect(chat.seenInputs[0].messages[0]).toMatchObject({ role: "user", text: "Unlock and calculate" });
  });

  it("on-demand chain: the model reads the skill file on demand and follows its instructions (Pi catalog + on-demand read mechanism)", async () => {
    const skillFile = tempSkillFile("Use the calculator tool to compute the result and keep the answer concise.");
    const skill: Skill = { name: "calc", description: "Calculation tasks", content: readSkillContent(skillFile), filePath: skillFile };
    const systemPrompt = "You are a calculation assistant.\n" + formatSkillsForSystemPrompt([skill]);
    const chat = new ChatLlm([
      toolStream([{ id: "c1", name: "read_skill", args: { path: skillFile } }]),
      toolStream([{ id: "c2", name: "calculator", args: { a: 1, b: 2 } }]),
      textStream("Result 3"),
    ]);

    const results = await runAgentLoop(
      [{ role: "user", text: "Calculate 1+2" }],
      { systemPrompt, messages: [], tools: [createCalculatorTool(), readSkillTool(skillFile)] },
      { model: "m" },
      chat,
      () => {},
    );

    // read_skill 的结果把技能内容带回历史（模型可见）
    const readResult = results.find((m) => m.role === "toolResult" && m.toolName === "read_skill");
    expect(readResult).toMatchObject({ isError: false });
    expect(readResult?.text).toContain("Use the calculator tool to compute the result");
    // 随后模型按技能指令调用 calculator
    expect(results.some((m) => m.role === "toolResult" && m.toolName === "calculator")).toBe(true);
  });

  it("regression: behavior unchanged without extensions (no uiOnly, no dynamic tools)", async () => {
    const chat = new ChatLlm([textStream("Done")]);
    await runAgentLoop(
      [{ role: "user", text: "hi" }],
      { systemPrompt: "Assistant", messages: [], tools: [createCalculatorTool()] },
      { model: "m" },
      chat,
      () => {},
    );
    expect(chat.seenInputs[0].messages).toHaveLength(1);
    expect(chat.seenInputs[0].tools.map((t) => (t as { name: string }).name)).toEqual(["calculator"]);
  });
});

afterEach(() => {
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});
