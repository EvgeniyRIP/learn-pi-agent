/**
 * 真实 API 演示：Tool Calling 闭环（00 基座 + 01 循环）。
 * 前置条件：可用的 LLM API 凭据；模型经环境变量 CLAUDE_MODEL 指定。
 * 运行：npm run demo
 */
import { AnthropicLlmAdapter, createDemoTools } from "../../00-minimal-llm-call/src/index.ts";
import { agentLoop } from "./agent-loop.ts";

async function main(): Promise<void> {
  const model = process.env.CLAUDE_MODEL;
  if (!model) {
    throw new Error("Set the CLAUDE_MODEL environment variable to choose a model");
  }

  const messages = await agentLoop({
    model,
    systemPrompt: "You are a calculator assistant. Answer only by using the provided tools, and keep answers concise.",
    messages: [{ role: "user", text: "What is 12 + 30?" }],
    tools: createDemoTools(),
    llm: new AnthropicLlmAdapter(),
  });

  for (const m of messages) {
    if (m.role === "assistant") {
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          console.log(`[assistant] requesting tool: ${tc.name}(${JSON.stringify(tc.arguments)})`);
        }
      }
      if (m.text) {
        console.log(`[assistant] ${m.text}`);
      }
    } else if (m.role === "toolResult") {
      console.log(`[toolResult] ${m.toolName}: ${m.text}${m.isError ? " (error)" : ""}`);
    } else {
      console.log(`[user] ${m.text}`);
    }
  }
}

main().catch((error: unknown) => {
  console.error("Demo failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
