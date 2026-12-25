/**
 * 真实 API 演示：Parallel Tool Execution——两阶段并行与事件双顺序。
 * 输出层级：agent（==）/ turn（--）/ tool（·，缩进 4 格）/ toolResult 消息（缩进 6 格）。
 * 前置条件：可用的 LLM API 凭据；模型经环境变量 CLAUDE_MODEL 指定。
 * 运行：npm run demo
 */
import { AnthropicLlmAdapter, createCalculatorTool, createEchoTool } from "../../00-minimal-llm-call/src/index.ts";
import type { Tool } from "../../00-minimal-llm-call/src/index.ts";
import { agentLoop } from "./agent-loop.ts";

/** 慢工具：演示并发（延迟 800ms，与快工具并行时总耗时约等于最慢者）。 */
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
  let sawMultiToolBatch = false; // 是否有任何一轮出现 >1 个工具调用（并行批次）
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
  // 只有真实出现 multi-tool batch 时才给出并行说明；双顺序的稳定证据由测试提供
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
