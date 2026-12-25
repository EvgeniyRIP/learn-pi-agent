/**
 * 00 章演示：一次 LLM 调用（全链路流式接口的第一次使用）。
 * 消费流事件但只关心最终结果——后续章节（01 起）在此基础上加循环。
 * 前置条件：可用的 LLM API 凭据；模型经环境变量 CLAUDE_MODEL 指定。
 * 运行：npm run demo
 */
import { AnthropicLlmAdapter } from "./llm.ts";
import { createDemoTools } from "./tools.ts";

async function main(): Promise<void> {
  const model = process.env.CLAUDE_MODEL;
  if (!model) {
    throw new Error("Set the CLAUDE_MODEL environment variable to choose a model");
  }

  const llm = new AnthropicLlmAdapter();
  let finalText = "";

  for await (const event of llm.complete(
    {
      model,
      systemPrompt: "You are a concise assistant.",
      messages: [{ role: "user", text: "Introduce yourself in one sentence" }],
      tools: createDemoTools(),
    },
  )) {
    if (event.type === "text_delta") {
      process.stdout.write(`\r· ${event.partial.text}`);
    }
    if (event.type === "done") {
      finalText = event.partial.text ?? "";
    }
  }

  console.log(`\n=== Final reply: ${finalText}`);
  console.log("(Chapter 00: one request → one response; Chapter 01 adds a loop on top)");
}

main().catch((error: unknown) => {
  console.error("\nDemo failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
