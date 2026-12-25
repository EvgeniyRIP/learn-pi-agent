/**
 * Chapter 00 demo: a single LLM call (the first use of the end-to-end streaming interface).
 * Consumes stream events but only cares about the final result - later chapters (from 01 on) add a loop on top of this.
 * Prerequisites: working LLM API credentials; the model is specified via the CLAUDE_MODEL environment variable.
 * Run: npm run demo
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
