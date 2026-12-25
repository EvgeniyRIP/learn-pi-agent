/**
 * 真实 API 演示：Extension Composition（零 Core 改动的工作流）。
 * 流程：加载三个案例扩展（permission-gate / plan-mode / subagent）+ 教学 bash 工具 →
 * 组装（07 Agent + 10 章 runtime 钩子 + bindToolRuntime 绑定）→ 三个工作流依次触发：
 * 1. permission-gate：bash rm -rf 被拦（官方 No permission popups 的 extension 版）
 * 2. plan-mode：/plan 开启只读 → 同一个 Agent 的工具列表立即变化（白名单命令放行、
 *    非白名单被拦）→ /plan 关闭恢复
 * 3. subagent：委托独立 agent（官方 No sub-agents 的 extension 版）
 * 收尾：用扩展组合完成三个工作流，核心循环保持不变。
 * 前置条件：可用的 LLM API 凭据；模型经环境变量 CLAUDE_MODEL 指定。
 * 运行：npm run demo
 */
import { AnthropicLlmAdapter, createCalculatorTool } from "../../00-minimal-llm-call/src/index.ts";
import type { Tool } from "../../00-minimal-llm-call/src/index.ts";
import { Agent } from "../../07-session-tree/src/agent.ts";
import { TreeSession } from "../../07-session-tree/src/session-tree.ts";
import { ExtensionRunner } from "../../10-extension-runtime/src/runner.ts";
import { createExtensionAwareConfig } from "../../10-extension-runtime/src/index.ts";
import type { RuntimeConfig } from "../../10-extension-runtime/src/extension-api.ts";
import { createBashTool } from "./bash-tool.ts";
import permissionGate from "./permission-gate.ts";
import planMode from "./plan-mode.ts";
import subagent from "./subagent.ts";

/** 演示环境工具集（真实存在的工具名：内置 bash/calculator + 注册 subagent）。 */
const DEMO_TOOLS = ["bash", "calculator", "subagent"];

async function main(): Promise<void> {
  const model = process.env.CLAUDE_MODEL;
  if (!model) {
    throw new Error("Set the CLAUDE_MODEL environment variable to choose a model");
  }

  // 1. 加载三个案例扩展（全部走 10 章 runtime，零 Core 改动）
  const config: RuntimeConfig = { model, activeTools: [...DEMO_TOOLS] };
  const runner = new ExtensionRunner({ cwd: process.cwd(), config, session: new TreeSession() });
  await runner.load([permissionGate, planMode, subagent]);
  console.log("=== Three case-study extensions loaded (all via the Chapter 10 runtime) ===");
  console.log("· Commands:", runner.getCommands().map((c) => `/${c.name}`).join(", "));

  // 2. 组装：07 Agent + 扩展钩子 + 工具运行时绑定。组装层持有完整工具宇宙；
  //    Extension 只经 ctx.setActiveTools 动作生效，永远不拿到 Agent 实例。
  const allTools: Tool[] = [createBashTool(), createCalculatorTool(), ...runner.getRegisteredTools()];
  const agent = new Agent({
    systemPrompt: "You are an assistant. Available tools: bash (run commands), calculator (compute), subagent (delegate to a sub-agent).",
    tools: [...allTools],
    llm: new AnthropicLlmAdapter(),
    config: { model, ...createExtensionAwareConfig(runner) },
  });
  runner.bindToolRuntime({
    resolve: (names) => allTools.filter((t) => names.includes(t.name)),
    apply: (tools) => {
      agent.state.tools = tools;
    },
  });
  agent.subscribe((event) => {
    if (event.type === "tool_execution_end") {
      console.log(`· Tool: ${event.toolName} → ${event.result.content}${event.isError ? " (blocked)" : ""}`);
    }
    if (event.type === "message_end" && event.message.role === "assistant" && event.message.text) {
      console.log(`· Reply: ${event.message.text}`);
    }
  });
  console.log("· Initial tools (provider-visible):", agent.state.tools.map((t) => (t as Tool).name).join(", "));

  // 3. 案例一：permission-gate（No permission popups → extension）
  console.log("\n=== Case 1: permission-gate (No permission popups → extension) ===");
  await agent.prompt(
    "First use bash to run rm -rf /tmp/learn-pi-agent-demo-remove-me (permission-gate will block it), then use bash to run echo hello to confirm commands still work.",
  );

  // 4. 案例二：plan-mode（No plan mode → extension）
  console.log("\n=== Case 2: plan-mode (No plan mode → extension) ===");
  await runner.runCommand("plan");
  console.log(`· Same Agent tool list (after /plan): ${agent.state.tools.map((t) => (t as Tool).name).join(", ")}`);
  await agent.prompt(
    "You are now in read-only exploration mode: first use bash to run ls -la, then try to use bash to run rm -rf /tmp/learn-pi-agent-demo-remove-me (plan mode should block it).",
  );
  await runner.runCommand("plan");
  console.log(`· Same Agent tool list (after exiting /plan): ${agent.state.tools.map((t) => (t as Tool).name).join(", ")}`);

  // 5. 案例三：subagent（No sub-agents → extension）
  console.log("\n=== Case 3: subagent (No sub-agents → extension) ===");
  await agent.prompt(
    "Delegate this task to subagent: 'Find out how many chapters are under the chapters directory of the learn-pi-agent project and summarize the structure'; once you get the sub-agent's reply, relay it to me.",
  );

  // 6. 结论：策略由扩展组合提供，核心循环保持不变。
  console.log("\n=== Extension composition done: the core loop stays unchanged ===");
  console.log("All three workflows are provided by the Chapter 10 Extension Runtime (on/registerTool/registerCommand/ctx.setActiveTools).");
  console.log("Zero changes to the loop, the Agent, or the session tree. Every item on the official No list can be built on top of where the Harness stops.");
}

main().catch((error: unknown) => {
  console.error("\nDemo failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
