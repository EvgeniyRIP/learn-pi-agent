/**
 * Real API demo: Parallel Tool Execution - two-phase parallelism and the dual event ordering.
 * Output levels: agent (==) / turn (--) / tool (·, indented 4 spaces) / toolResult message (indented 6 spaces).
 * Prerequisites: usable LLM API credentials; the model is set via the CLAUDE_MODEL environment variable.
 * Run: npm run demo
 */
import { AnthropicLlmAdapter, createCalculatorTool, createEchoTool } from "../../00-minimal-llm-call/src/index.ts";
import type { Tool } from "../../00-minimal-llm-call/src/index.ts";
import { agentLoop } from "./agent-loop.ts";

/** Slow tool: demonstrates concurrency (800ms delay; when run in parallel with the fast tools, total time is roughly that of the slowest one). */
function slowTool(name: string, delayMs: number): Tool {
  return {
    name,
    description: `Completes after ${delayMs}ms`,
    parameters: { type: "object", properties: {} },
    async execute() {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { content: `${name} done (${delayMs}ms)` };
    },
  };
}

async function main(): Promise<void> {
  const model = process.env.CLAUDE_MODEL;
  if (!model) {
    throw new Error("Set the CLAUDE_MODEL environment variable to choose a model");
  }

  const stream = agentLoop(
    [
      {
        role: "user",
        text: "Do three tasks in order: 1) compute 12+30; 2) echo 'parallel'; 3) use the slow tool (it has a delay). Then summarize the results.",
      },
    ],
    {
      systemPrompt: "You are a calculator assistant. Keep answers concise.",
      messages: [],
      tools: [createEchoTool(), createCalculatorTool(), slowTool("slow", 800)],
    },
    { model },
    new AnthropicLlmAdapter(),
  );

  const startTime = Date.now();
  let sawMultiToolBatch = false; // whether any turn produced >1 tool call (a parallel batch)
  for await (const event of stream) {
    switch (event.type) {
      case "turn_start":
        console.log("  -- turn start");
        break;
      case "tool_execution_start":
        console.log(`    · start: ${event.toolName}`);
        break;
      case "tool_execution_end":
        console.log(`    · end: ${event.toolName} → ${event.isError ? "(error)" : event.result.content} (+${Date.now() - startTime}ms)`);
        break;
      case "message_start": {
        const m = event.message;
        if (m.role === "toolResult") {
          console.log(`      · toolResult message: ${m.toolName}`);
        }
        break;
      }
      case "turn_end":
        if (event.toolResults.length > 1) {
          sawMultiToolBatch = true;
        }
        console.log(`  -- turn end (toolResults: ${event.toolResults.length})`);
        break;
      case "agent_end":
        console.log("\n== agent_end");
        break;
      default:
        break;
    }
  }

  const messages = await stream.result();
  console.log(`\n=== Final reply: ${messages.at(-1)?.text ?? "(none)"}`);
  console.log(`Total time: ${Date.now() - startTime}ms`);
  // Only print the parallelism note when a multi-tool batch actually occurred; stable evidence of the dual ordering is provided by the tests
  if (sawMultiToolBatch) {
    console.log("A parallel batch occurred: total time should be close to the slowest tool, not the sum (both orders are covered by the tests).");
  } else {
    console.log("The model did not produce multiple tool calls in a single turn this time, so no parallel batch was triggered (both orders are locked in by the tests).");
  }
}

main().catch((error: unknown) => {
  console.error("\nDemo failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
