/**
 * Chapter 01 increment: Tool Calling - implementing a minimal Agent Loop on top of the Chapter 00 foundation.
 *
 * End-to-end streaming (Pi-shaped): the LLM interface is always an event stream (Chapter 00 foundation), but this chapter **only cares about the final result** -
 * it consumes stream events but ignores deltas (start/delta are skipped, the snapshot is taken from done); consuming deltas only starts in Chapter 03.
 *
 * Corresponds to the inner loop of Pi's `runLoop` (agent-loop.ts L155-275); what is trimmed:
 * - event model (AgentEvent) → Chapter 02
 * - termination ① error/aborted, newMessages semantics, truncation protection → Chapter 02
 * - steering/follow-up, parallelism, hooks → Chapters 06/05/04
 * - AbortSignal pass-through (the loop does not accept a signal) → Chapter 02
 *
 * This chapter returns the **full history** (a copy of context.messages) - Pi returns only this run's new messages, newMessages (L103);
 * those semantics are introduced in Chapter 02 ("what should the return value be" is a teaching point of Chapter 02).
 */
import type { LLMAdapter } from "../../00-minimal-llm-call/src/index.ts";
import type { AgentContext, AssistantMessage, Message, Tool, ToolCall } from "../../00-minimal-llm-call/src/index.ts";

/** Entry parameters of agent_loop. */
export interface AgentLoopOptions {
  model: string;
  systemPrompt: string;
  messages: Message[];
  tools: Tool[];
  llm: LLMAdapter;
}

/**
 * Minimal agent loop: alternates between the LLM and tools until the model stops requesting tools.
 * Returns the full conversation history (newMessages semantics are deferred to Chapter 02).
 */
export async function agentLoop({ model, systemPrompt, messages, tools, llm }: AgentLoopOptions): Promise<Message[]> {
  const context: AgentContext = { systemPrompt, messages: [...messages], tools };

  let hasMoreToolCalls = true;
  while (hasMoreToolCalls) {
    // Consuming the streaming interface: take only the done snapshot (a simplification of Pi streamAssistantResponse L317-361 - deltas are handled starting in Chapter 03)
    let assistantMessage: AssistantMessage | null = null;
    for await (const event of llm.complete(
      { model, systemPrompt: context.systemPrompt, messages: context.messages, tools: context.tools ?? [] },
    )) {
      if (event.type === "done") {
        assistantMessage = event.partial;
        break;
      }
    }
    // Teaching guard: the Chapter 00 foundation adapter always ends with done, so this branch is unreachable in practice (Pi has no such guard and relies on response.result() to finish)
    if (!assistantMessage) {
      throw new Error("LLM stream ended without a done event");
    }
    context.messages.push(assistantMessage);

    const toolCalls = assistantMessage.toolCalls ?? [];
    hasMoreToolCalls = false;

    if (toolCalls.length > 0) {
      // Sequential execution (hooks/validation in Chapter 03; parallelism in Chapter 04)
      for (const toolCall of toolCalls) {
        context.messages.push(await executeToolCall(context, toolCall));
      }
      hasMoreToolCalls = true;
    }
  }

  return context.messages;
}

/**
 * Executes a single tool call and builds the toolResult message.
 * Corresponds to Pi's `prepareToolCall` (L600-668; L607 lookup / L608-614 not found)
 * + `executePreparedToolCall` (L670-711; L701-707 turns exceptions into error results)
 * + `createToolResultMessage` (L777-791).
 */
async function executeToolCall(context: AgentContext, toolCall: ToolCall): Promise<Message> {
  const tool = context.tools?.find((t) => t.name === toolCall.name);
  if (!tool) {
    return {
      role: "toolResult",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      text: `Tool ${toolCall.name} not found`,
      isError: true,
    };
  }

  try {
    const result = await tool.execute(toolCall.arguments);
    return {
      role: "toolResult",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      text: result.content ?? "",  // Pi createToolResultMessage L782-784: content ?? [], null never reaches the history/provider
      isError: false,
    };
  } catch (error) {
    return {
      role: "toolResult",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
}
