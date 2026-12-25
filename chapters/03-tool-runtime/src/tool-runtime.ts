/**
 * Chapter 03 core: the tool execution pipeline (Tool Runtime).
 *
 * A tool call is upgraded from "find it and call it" (Chapters 01/02) to a five-step pipeline, all anchored to Pi:
 *   lookup    → find the tool (Pi L607; not found → error result L608-614)
 *   prepare   → argument compatibility layer (Pi `prepareToolCallArguments` L586-598)
 *   validate  → schema validation (Pi `validateToolArguments` L618)
 *   execute   → execution + onUpdate incremental callback (Pi L670-711 + L683-697)
 *   normalize → result normalization: details/usage/terminate/addedToolNames/isError (Pi `createToolResultMessage` L777-791)
 *
 * Two hooks (Pi's boundary design, Philosophy 3):
 *   beforeToolCall  → can block before execution (L619-647)
 *   afterToolCall   → field-level overrides after execution (L724-751)
 *
 * The three tool_execution_* events complete Pi's four-category event model (L441-450/L767-775).
 */
import { validateToolArguments } from "../../00-minimal-llm-call/src/index.ts";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AssistantMessage,
  Message,
  ToolCall,
  ToolResult,
} from "../../00-minimal-llm-call/src/index.ts";

/** Event output (same as the previous chapter). */
export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/** Result of one tool execution: the normalized message + whether stopping is suggested. */
export interface ToolExecutionOutcome {
  message: Message;
  /** Whether this result suggests stopping after this turn (Pi `result.terminate`, types.ts L374). */
  terminate: boolean;
}

/**
 * Executes a single tool call through the whole five-step pipeline.
 * Corresponds to the sequential path of Pi's `prepareToolCall` (L600-668) + `executePreparedToolCall` (L670-711)
 * + `finalizeExecutedToolCall` (L713-758) + `createToolResultMessage` (L777-791).
 */
export async function executeToolCall(
  context: AgentContext,
  assistantMessage: AssistantMessage,
  toolCall: ToolCall,
  config: AgentLoopConfig,
  emit: AgentEventSink,
  signal?: AbortSignal,
): Promise<ToolExecutionOutcome> {
  // tool_execution_start: Pi L445-450 emits it before prepare, carrying the raw arguments (start is emitted even when the tool is not found, so every end has a matching start)
  await emit({ type: "tool_execution_start", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments });

  // 0. lookup: Pi L607
  const tool = context.tools?.find((t) => t.name === toolCall.name);
  if (!tool) {
    // Pi L608-614: not found → immediate error result (errors are data)
    return immediateOutcome(toolCall, `Tool ${toolCall.name} not found`, false, emit);
  }

  // 1. prepare: argument compatibility layer (Pi L586-598). A conversion failure also produces an error result instead of interrupting the loop.
  let args: unknown = toolCall.arguments;
  if (tool.prepareArguments) {
    try {
      args = tool.prepareArguments(toolCall.arguments);
    } catch (error) {
      return immediateOutcome(toolCall, `argument preparation failed: ${messageOf(error)}`, false, emit);
    }
  }

  // 2. validate: schema validation (Pi L618). Validation failures are caught before execute, so bad arguments never reach the tool.
  const validation = validateToolArguments(tool, args);
  if (!validation.ok) {
    return immediateOutcome(toolCall, `argument validation failed: ${validation.error}`, false, emit);
  }

  // Pi L629-635: after abort, prepare does not continue (Operation aborted semantics)
  if (signal?.aborted) {
    return immediateOutcome(toolCall, "Operation aborted", false, emit);
  }

  // 3. beforeToolCall hook (Pi L619-647): can block (with a reason), and a block can also take part in the batch termination decision
  if (config.beforeToolCall) {
    let before;
    try {
      before = await config.beforeToolCall({ assistantMessage, toolCall, args, context });
    } catch (error) {
      // Pi L616-667: hook throws → immediate error result, without breaking the batch
      return immediateOutcome(toolCall, `beforeToolCall hook threw: ${messageOf(error)}`, false, emit);
    }
    if (before?.block) {
      return immediateOutcome(toolCall, before.reason || "tool execution blocked", before.terminate === true, emit);
    }
  }

  // Pi L648-654: check abort again after beforeToolCall
  if (signal?.aborted) {
    return immediateOutcome(toolCall, "Operation aborted", false, emit);
  }

  // 5. execute + onUpdate (Pi L670-711; partial updates flow out via tool_execution_update events, L683-697)
  let result: ToolResult;
  let isError = false;
  let acceptingUpdates = true;  // Pi L676/L684: late onUpdate calls are ignored once execute settles

  try {
    // Pi L679-682: the signal is passed through to the tool's execute (long-running tasks can abort themselves)
    result = await tool.execute(args as never, (partial) => {
      if (!acceptingUpdates) return;  // Pi L684: ignore after settle
      void emit({
        type: "tool_execution_update",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        args: toolCall.arguments,  // Pi L691: raw arguments (the model's arguments before prepare)
        partialResult: partial,
      });
    }, signal);
  } catch (error) {
    // Pi L701-707: exception → error result (continued)
    result = { content: messageOf(error) };
    isError = true;
  } finally {
    acceptingUpdates = false;  // Pi L708-710
  }

  // 6. afterToolCall hook (Pi L724-751): field-level overrides, no deep merge
  if (config.afterToolCall) {
    let after;
    try {
      after = await config.afterToolCall({ assistantMessage, toolCall, args, result, isError, context });
    } catch (error) {
      // Pi L747-750: hook throws → error result, without breaking the whole batch
      result = { content: messageOf(error) };
      isError = true;
    }
    if (after) {
      result = {
        content: after.content ?? result.content,
        details: after.details ?? result.details,
        usage: after.usage ?? result.usage,
        terminate: after.terminate ?? result.terminate,
        addedToolNames: after.addedToolNames ?? result.addedToolNames,
      };
      if (after.isError !== undefined) {
        isError = after.isError;
      }
    }
  }

  // 7. normalize (Pi L777-791) + tool_execution_end (L767-775) + message events (L793-796)
  const message: Message = {
    role: "toolResult",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    text: result.content ?? "",  // Pi L782-784: content ?? [], null never reaches the history/provider
    isError,
    ...(result.details !== undefined ? { details: result.details } : {}),
    ...(result.usage !== undefined ? { usage: result.usage } : {}),
    ...(result.terminate !== undefined ? { terminate: result.terminate } : {}),
    ...(result.addedToolNames?.length ? { addedToolNames: result.addedToolNames } : {}),
  };
  await emit({ type: "tool_execution_end", toolCallId: toolCall.id, toolName: toolCall.name, result, isError });
  await emit({ type: "message_start", message: { ...message } });
  await emit({ type: "message_end", message: { ...message } });
  return { message, terminate: result.terminate === true };
}

/** Tool not found / prepare / validate failure: error result + events (Pi L608-614 path; end and message events are always emitted). */
async function immediateOutcome(
  toolCall: ToolCall,
  text: string,
  terminate: boolean,
  emit: AgentEventSink,
): Promise<ToolExecutionOutcome> {
  const message: Message = {
    role: "toolResult",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    text,
    isError: true,
    ...(terminate ? { terminate: true } : {}),
  };
  await emit({ type: "tool_execution_end", toolCallId: toolCall.id, toolName: toolCall.name, result: { content: text }, isError: true });
  await emit({ type: "message_start", message: { ...message } });
  await emit({ type: "message_end", message: { ...message } });
  return { message, terminate };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
