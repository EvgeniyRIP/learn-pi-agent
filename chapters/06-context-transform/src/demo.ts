/**
 * 真实 API 演示：Context Transformation——canonical context 与 LLM view 的投影关系（核心）。
 * 旧历史保留在 canonical context 中；transformContext 只把当前任务需要的消息投影给 LLM。
 * 不依赖模型恰好产生第 2 个回合：无论模型走工具还是直接作答，投影关系都会稳定展示。
 * 前置条件：可用的 LLM API 凭据；模型经环境变量 CLAUDE_MODEL 指定。
 * 运行：npm run demo
 */
import { AnthropicLlmAdapter, createCalculatorTool } from "../../00-minimal-llm-call/src/index.ts";
import type { AgentLoopConfig, AssistantMessage, Message } from "../../00-minimal-llm-call/src/index.ts";
import { agentLoop } from "./agent-loop.ts";

async function main(): Promise<void> {
  const model = process.env.CLAUDE_MODEL;
  if (!model) {
    throw new Error("Set the CLAUDE_MODEL environment variable to choose a model");
  }

  // canonical 历史：一段与当前任务无关的旧对话（保留在 Runtime，不进入本次 LLM view）
  const oldReply: AssistantMessage = { role: "assistant", text: "Yesterday was sunny, 24 degrees.", stopReason: "end_turn" };
  const oldHistory: Message[] = [
    { role: "user", text: "What was the weather like yesterday?" },
    oldReply,
  ];

  const config: AgentLoopConfig = {
    model,
    // 核心：输入是完整 canonical；view 从最后一条 user 消息开始投影给 LLM。
    // 协议约束：toolResult 之前必须有对应的 assistant tool_use 块，否则真实端点 400——
    // 所以不能简单 slice(-N)，从「最后一条 user」起截取是协议安全的窗口。
    // 返回值只作为本次 LLM 请求的 messages，不自动写回 canonical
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
    // getApiKey：每次 LLM 调用前解析（OAuth 过期场景）；本 demo 用环境凭据，返回 undefined
    getApiKey: () => {
      console.log("[getApiKey] resolved before each call (this demo returns undefined and uses environment credentials)");
      return undefined;
    },
    // shouldStopAfterTurn：展示回合后检查点；本 demo 不依赖它叫停（模型路径不定），仅记录调用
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
