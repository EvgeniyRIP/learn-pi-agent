/**
 * Real API demo: Context Transformation - the projection relationship between the canonical context and the LLM view (the core idea).
 * Old history stays in the canonical context; transformContext projects only the messages the current task needs to the LLM.
 * It doesn't rely on the model happening to produce a 2nd turn: whether the model uses a tool or answers directly, the projection is shown reliably.
 * Prerequisites: usable LLM API credentials; the model is set via the CLAUDE_MODEL environment variable.
 * Run: npm run demo
 */
import { AnthropicLlmAdapter, createCalculatorTool } from "../../00-minimal-llm-call/src/index.ts";
import type { AgentLoopConfig, AssistantMessage, Message } from "../../00-minimal-llm-call/src/index.ts";
import { agentLoop } from "./agent-loop.ts";

async function main(): Promise<void> {
  const model = process.env.CLAUDE_MODEL;
  if (!model) {
    throw new Error("Set the CLAUDE_MODEL environment variable to choose a model");
  }

  // Canonical history: an old conversation unrelated to the current task (kept in the Runtime, not included in this LLM view)
  const oldReply: AssistantMessage = { role: "assistant", text: "Yesterday was sunny, 24 degrees.", stopReason: "end_turn" };
  const oldHistory: Message[] = [
    { role: "user", text: "What was the weather like yesterday?" },
    oldReply,
  ];

  const config: AgentLoopConfig = {
    model,
    // Core idea: the input is the full canonical context; the view projected to the LLM starts from the last user message.
    // Protocol constraint: a toolResult must be preceded by the corresponding assistant tool_use block, otherwise real endpoints return 400 -
    // so a simple slice(-N) won't do; cutting from "the last user message" onward is a protocol-safe window.
    // The return value is used only as the messages for this LLM request; it is not automatically written back to canonical
    transformContext: async (messages) => {
      let lastUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user") {
          lastUserIdx = i;
          break;
        }
      }
      const view = messages.slice(lastUserIdx);
      console.log(`[transformContext] canonical=${messages.length} messages → llmView=${view.length} messages`);
      return view;
    },
    // getApiKey: resolved before every LLM call (for OAuth expiry scenarios); this demo uses environment credentials and returns undefined
    getApiKey: () => {
      console.log("[getApiKey] resolved before each call (this demo returns undefined and uses environment credentials)");
      return undefined;
    },
    // shouldStopAfterTurn: shows the post-turn checkpoint; this demo doesn't rely on it to stop (the model's path is unpredictable) and only records calls
    shouldStopAfterTurn: async () => {
      console.log("[shouldStopAfterTurn] post-turn check → do not stop");
      return false;
    },
  };

  const stream = agentLoop(
    [{ role: "user", text: "Please compute: what is 12 + 30?" }],
    { systemPrompt: "You are a calculation assistant. Keep your answers concise.", messages: oldHistory, tools: [createCalculatorTool()] },
    config,
    new AnthropicLlmAdapter(),
  );

  for await (const event of stream) {
    switch (event.type) {
      case "tool_execution_end":
        console.log(`· tool: ${event.toolName} → ${event.result.content}`);
        break;
      case "agent_end":
        console.log("== agent_end");
        break;
      default:
        break;
    }
  }

  const messages = await stream.result();
  console.log(`\n=== Final reply: ${messages.at(-1)?.text ?? "(none)"}`);
  console.log(`newMessages in this run: ${messages.length} (the ${oldHistory.length} old history messages in canonical were not trimmed automatically)`);
}

main().catch((error: unknown) => {
  console.error("\nDemo failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
