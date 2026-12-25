/**
 * 真实 API 演示：Extension Runtime。
 * 流程：加载 extensions/ 目录四个扩展 → 打印注册的工具/命令 → 组装（07 Agent + TreeSession
 * + createExtensionAwareConfig + 事件转发）→ 模型使用 hello/todo 工具、delete_file 被 guard
 * 拦截 → /todos 命令查看待办。
 * 前置条件：可用的 LLM API 凭据；模型经环境变量 CLAUDE_MODEL 指定。
 * 运行：npm run demo
 */
import { fileURLToPath } from "node:url";
import { AnthropicLlmAdapter, createCalculatorTool } from "../../00-minimal-llm-call/src/index.ts";
import { Agent } from "../../07-session-tree/src/agent.ts";
import { TreeSession } from "../../07-session-tree/src/session-tree.ts";
import { ExtensionRunner } from "./runner.ts";
import { loadExtensionsFromDir } from "./loader.ts";
import { createExtensionAwareConfig, forwardAgentEvents } from "./index.ts";

const EXTENSIONS_DIR = fileURLToPath(new URL("../extensions", import.meta.url));

async function main(): Promise<void> {
  const model = process.env.CLAUDE_MODEL;
  if (!model) {
    throw new Error("Set the CLAUDE_MODEL environment variable to choose a model");
  }

  // 1. 加载扩展（loader：目录发现 + default export 工厂）
  const factories = await loadExtensionsFromDir(EXTENSIONS_DIR);
  const runner = new ExtensionRunner({
    cwd: process.cwd(),
    config: { model, activeTools: [] },
    session: new TreeSession(),
  });
  await runner.load(factories);

  // 2. 激活全部注册工具（Reconfigure 动作：ctx.setActiveTools，与 11 章 plan-mode 同一 seam）
  const ctx = runner.createContext();
  ctx.setActiveTools(runner.getRegisteredTools().map((t) => t.name));

  console.log("=== Extensions loaded ===");
  console.log("· Tools:", runner.getVisibleTools().map((t) => t.name).join(", "));
  console.log("· Commands:", runner.getCommands().map((c) => `/${c.name}`).join(", "));
  console.log(`· tool_call interceptor registered: ${runner.hasHandlers("tool_call")}`);

  // 3. 组装：07 Agent + 扩展钩子（beforeToolCall → Intercept、transformContext → Inject、loadTools 联动）
  //    + 事件转发（Observe）+ 消息写会话树（Persist 的落点）
  const agent = new Agent({
    systemPrompt: "You are an assistant. Available tools: calculator (calculate), hello (greet), todo (todos), delete_file (delete a file).",
    tools: [createCalculatorTool(), ...runner.getVisibleTools()],
    llm: new AnthropicLlmAdapter(),
    config: { model, ...createExtensionAwareConfig(runner) },
  });
  agent.subscribe(forwardAgentEvents(runner));
  agent.subscribe((event) => {
    if (event.type === "message_end") {
      ctx.session.appendMessage(event.message);
    }
  });
  agent.subscribe((event) => {
    if (event.type === "tool_execution_end") {
      const tag = event.isError ? " (blocked)" : "";
      console.log(`· Tool: ${event.toolName} → ${event.result.content}${tag}`);
    }
    if (event.type === "message_end" && event.message.role === "assistant" && event.message.text) {
      console.log(`· Reply: ${event.message.text}`);
    }
  });

  console.log("\n=== Run (hello + todo + delete_file blocked) ===");
  await agent.prompt(
    "First use the hello tool to greet Alice, then use the todo tool to add two todos: write a code review, fix the bug; finally try to delete /tmp/learn-pi-agent-demo-remove-me.txt with delete_file.",
  );

  // 4. 命令演示：/todos 查看当前分支的待办（Persist：状态从会话树推导）
  console.log("\n=== /todos command (state derived from the session tree branch) ===");
  await runner.runCommand("todos", ctx);
  console.log(`Session tree leaf: ${ctx.session.getLeafId()}`);
}

main().catch((error: unknown) => {
  console.error("\nDemo failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
