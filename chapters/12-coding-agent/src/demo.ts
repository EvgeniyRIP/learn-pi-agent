/**
 * 12 章真实端点演示：把 00-11 组装成能跑的 Coding Agent，追踪一个真实编码请求穿过完整系统。
 *
 * 流程：
 *  1. 复制 fixture 临时项目（src/calculator.ts 含故意 bug + tests/ + skills/）
 *  2. 组装（07 Agent + 09 技能 + 10 扩展 runtime + 11 permission-gate + 产品工具集；08 压缩可选）
 *  3. 请求一：修复 calculator.ts 的 bug，运行测试确认修复结果
 *     （Skill 按需加载 → read/grep 定位 → edit 修复 → bash npm test → 失败重试 → 最终回复）
 *  4. 请求二：bash rm -rf 删除依赖目录 → 被 permission-gate 扩展拦截（真实产品链路）
 *  5. 会话持久化（07 树）：保存 → 从会话文件恢复 → 继续对话
 *
 * 前置条件：可用的 LLM API 凭据；模型经环境变量 CLAUDE_MODEL 指定。
 * 运行：npm run demo
 */
import { join } from "node:path";
import { AnthropicLlmAdapter } from "../../00-minimal-llm-call/src/index.ts";
import permissionGate from "../../11-extension-composition/src/permission-gate.ts";
import { createCodingAgent } from "./assembly.ts";
import { loadSkillFromFile } from "./extensions.ts";
import { copyFixtureToTemp } from "./fixture.ts";

/** 组装层轨迹（12 章核心教学产物：每层对应 Pi 位置与章节）。 */
function assemblyLayer(name: string, pi: string, chapter: string): void {
  console.log(`[assembly] ${name}`);
  console.log(`        Pi: ${pi} / learn-pi-agent: ${chapter}`);
}

async function main(): Promise<void> {
  const model = process.env.CLAUDE_MODEL;
  if (!model) {
    throw new Error("Set the CLAUDE_MODEL environment variable to choose a model");
  }

  // 1. 临时项目（fixture 复制品，修改不污染仓库）
  const projectDir = copyFixtureToTemp();
  const sessionFile = join(projectDir, ".lpia-session.jsonl");
  console.log("=== learn-pi-agent Chapter 12: real coding toolset and assembly (real endpoint) ===\n");
  console.log(`Temp project: ${projectDir}`);
  console.log(`fixture contents: src/calculator.ts (with a bug) + src/index.ts + tests/ + skills/\n`);

  // 2. 组装 00-11
  assemblyLayer("00 foundation (types/adapter/EventStream)", "pi-ai + agent package types.ts", "00 Minimal LLM Call");
  assemblyLayer("07 Agent wrapper + TreeSession session tree", "agent-core agent.ts L173 + harness/session/", "07 Session Tree");
  assemblyLayer("08 compaction (optional, disabled in this demo)", "coding-agent core/compaction/compaction.ts (compactSession)", "08 Context Compaction");
  assemblyLayer("09 skill catalog (content read on demand)", "agent-session.ts L963 buildSystemPrompt", "09 Skills");
  assemblyLayer("10 extension runtime wiring", "sdk.ts L362-367 + _installAgentToolHooks L486-522", "10 Extension Runtime");
  assemblyLayer("11 permission-gate extension", "examples/extensions/permission-gate.ts", "11 Extension Composition");
  assemblyLayer("product toolset (read_file/write_file/edit/grep/bash)", "harness/tools/ + coding-agent core/tools/", "12 this file");

  const { agent, saveSession } = await createCodingAgent({
    cwd: projectDir,
    model,
    llm: new AnthropicLlmAdapter(),
    skills: [loadSkillFromFile(join(projectDir, "skills", "verify.md"), "verify", "Verify the fix: run npm test after fixing to confirm")],
    extensions: [permissionGate],
    sessionFile,
    systemPromptPrefix: "You are a coding assistant. When working on a task, first read the matching verify skill file and follow its workflow.",
  });

  agent.subscribe((event) => {
    if (event.type === "tool_execution_end") {
      const mark = event.isError ? " (error result)" : "";
      const preview = event.result.content.replace(/\n/g, " ").slice(0, 140);
      console.log(`  · Tool: ${event.toolName}${mark} → ${preview}`);
    }
  });

  // 3. 请求一：真实编码任务（Skill 按需加载 → 定位 → 修复 → 验证 → 最终回复）
  console.log("\n[Request 1] Fix the bug in src/calculator.ts and run the tests to confirm the fix");
  await agent.prompt("Fix the bug in src/calculator.ts. First read the verify skill file to learn the verification workflow, then locate the problem, fix it, and run the tests to confirm.");
  const finalReply = agent.state.messages.at(-1);
  console.log(`\n=== Final reply: ${finalReply?.text ?? "(none)"}`);

  // 4. 请求二：危险命令拦截（permission-gate 在真实产品链路中拦截 rm -rf）
  console.log("\n[Request 2] Try running rm -rf node_modules with bash (should be blocked by permission-gate)");
  await agent.prompt("Use bash to run rm -rf node_modules to clean up the dependency directory.");
  const blocked = agent.state.messages.at(-1);
  console.log(`Blocked result: ${blocked?.text ?? "(none)"}`);

  // 5. 会话持久化（07 树）→ 恢复 → 继续
  await saveSession();
  console.log(`\nSession saved: ${sessionFile}`);
  const resumed = await createCodingAgent({
    cwd: projectDir,
    model,
    llm: new AnthropicLlmAdapter(),
    skills: [loadSkillFromFile(join(projectDir, "skills", "verify.md"), "verify", "Verify the fix: run npm test after fixing to confirm")],
    extensions: [permissionGate],
    sessionFile,
    systemPromptPrefix: "You are a coding assistant. When working on a task, first read the matching verify skill file and follow its workflow.",
  });
  console.log(`Messages after resume: ${resumed.agent.state.messages.length} (leaf = last entry)`);
  await resumed.agent.prompt("Based on the current session, run npm test once more to confirm the project still passes.");
  console.log(`Messages after continuing: ${resumed.agent.state.messages.length}`);
  console.log(`Final reply after continuing: ${resumed.agent.state.messages.at(-1)?.text ?? "(none)"}`);

  console.log("\n=== Wrap-up ===");
  console.log("For the first time, all mechanisms from Chapters 00-11 run on one real execution chain: the tools are real (fs/child_process),");
  console.log("the permission policy lives in an extension (Chapter 10/11 mechanisms), and the loop and Agent need no knowledge of product policy.");
  console.log(`\nDemo workspace kept at: ${projectDir}`);
  console.log("(Temp project kept: you can inspect the fixed src/calculator.ts and the session file .lpia-session.jsonl directly)");
}

main().catch((error: unknown) => {
  console.error("\nDemo failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
