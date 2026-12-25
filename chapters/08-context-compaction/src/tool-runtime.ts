/**
 * Chapter 04 tool runtime: the merged pipeline of Chapter 03 split into two phases (faithful to Pi's function structure).
 *
 * In Pi these were two functions all along:
 * - `prepareToolCall` (L600-668): lookup → prepareArguments → validate → beforeToolCall
 *   returns PreparedToolCall (executable) or ImmediateToolCallOutcome (not found/validation failed/blocked)
 * - `executePreparedToolCall` (L670-711) + `finalizeExecutedToolCall` (L713-758):
 *   execute + onUpdate + afterToolCall, producing FinalizedToolCallOutcome
 *
 * The two-phase split is the prerequisite for parallelism (Pi L489-554): prepare runs sequentially (side-effect safe, immediate failures are finalized first),
 * execute runs concurrently. For the separation of message events and end events, see executeToolCallsParallel in agent-loop.ts.
 */
import { validateToolArguments } from "../../00-minimal-llm-call/src/index.ts";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AssistantMessage,
  Message,
  Tool,
  ToolCall,
  ToolResult,
} from "../../00-minimal-llm-call/src/index.ts";

/** Event output (same as previous chapter). */
export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/** A prepared, executable tool call (Pi `PreparedToolCall`, agent-loop.ts L556-561). */
export interface PreparedToolCall {
  kind: "prepared";
  tool: Tool;
  args: unknown;
  toolCall: ToolCall;
}

/** Immediately finalized result: not found / validation failed / blocked by hook (Pi `ImmediateToolCallOutcome` L563-567). */
export interface ImmediateToolOutcome {
  kind: "immediate";
  message: Message;
  terminate: boolean;
}

/** Result after execution and finalization (Pi `FinalizedToolCallOutcome` L574-578). */
export interface FinalizedToolOutcome {
  toolCall: ToolCall;
  result: ToolResult;
  isError: boolean;
}

/** Normalized tool result message (Pi `createToolResultMessage` L777-791). */
export interface ToolResultMessage {
  message: Message;
  terminate: boolean;
}

/**
 * Phase 1: prepare (Pi L600-668).
 * Runs sequentially (regardless of whether execution is ultimately parallel): lookup → argument compatibility → validation → beforeToolCall.
 * Immediate failures (not found/validation failed/blocked) are finalized here and do not need to enter the concurrent phase.
 */
export async function prepareToolCall(
  context: AgentContext,
  assistantMessage: AssistantMessage,
  toolCall: ToolCall,
  config: AgentLoopConfig,
  emit: AgentEventSink,
  signal?: AbortSignal,
): Promise<PreparedToolCall | ImmediateToolOutcome> {
  // tool_execution_start: Pi L445-450 emits it before prepare, carrying the original arguments (even not-found has a start, guaranteeing end pairing)
  await emit({ type: "tool_execution_start", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments });

  // lookup (Pi L607)
  const tool = context.tools?.find((t) => t.name === toolCall.name);
  if (!tool) {
    return immediate(toolCall, `Tool ${toolCall.name} not found`, false, emit);
  }

  // Argument compatibility layer (Pi L586-598)
  let args: unknown = toolCall.arguments;
  if (tool.prepareArguments) {
    try {
      args = tool.prepareArguments(toolCall.arguments);
    } catch (error) {
      return immediate(toolCall, `argument preparation failed: ${messageOf(error)}`, false, emit);
    }
  }

  // schema validation (Pi L618)
  const validation = validateToolArguments(tool, args);
  if (!validation.ok) {
    return immediate(toolCall, `argument validation failed: ${validation.error}`, false, emit);
  }

  // Pi L629-635: after abort, prepare does not continue (Operation aborted semantics)
  if (signal?.aborted) {
    return immediate(toolCall, "Operation aborted", false, emit);
  }

  // beforeToolCall (Pi L619-647)
  if (config.beforeToolCall) {
    let before;
    try {
      before = await config.beforeToolCall({ assistantMessage, toolCall, args, context });
    } catch (error) {
      // Pi L616-667: hook throws → immediate error result, does not break through the batch
      return immediate(toolCall, `beforeToolCall hook threw: ${messageOf(error)}`, false, emit);
    }
    if (before?.block) {
      return immediate(toolCall, before.reason || "tool execution blocked", before.terminate === true, emit);
    }
  }

  // Pi L648-654: check abort again after beforeToolCall
  if (signal?.aborted) {
    return immediate(toolCall, "Operation aborted", false, emit);
  }

  return { kind: "prepared", tool, args, toolCall };
}

/**
 * Phase 2a: execute + finalize (Pi `executePreparedToolCall` L670-711 + `finalizeExecutedToolCall` L713-758).
 * Placed in a thunk for concurrent execution: only emits tool_execution_end (completion order), produces no message events (messages are generated uniformly in source order).
 */
export async function executeAndFinalize(
  prepared: PreparedToolCall,
  config: AgentLoopConfig,
  emit: AgentEventSink,
  context: AgentContext,
  assistantMessage: AssistantMessage,
  signal?: AbortSignal,
): Promise<FinalizedToolOutcome> {
  const { tool, args, toolCall } = prepared;
  let result: ToolResult;
  let isError = false;
  let acceptingUpdates = true;  // Pi L676/L684: ignore late onUpdate after execute settles

  try {
    // Pi L679-682: signal is passed through to the tool's execute (long tasks can abort themselves)
    result = await tool.execute(args as never, (partial) => {
      // A subscriber throwing on an update event does not kill tool execution (fire-and-forget with catch to prevent unhandled rejections)
      // A subscriber throwing on an update event does not kill tool execution (Promise.resolve wrapper to prevent unhandled rejections)
      if (!acceptingUpdates) return;  // Pi L684: ignore after settle
      void Promise.resolve(
        emit({
          type: "tool_execution_update",
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          args: toolCall.arguments,  // Pi L691: original arguments (the model's arguments before prepare)
          partialResult: partial,
        }),
      ).catch((error: unknown) => {
        console.error("subscriber failed to handle tool_execution_update:", error instanceof Error ? error.message : String(error));
      });
    }, signal);
  } catch (error) {
    result = { content: messageOf(error) };
    isError = true;
  } finally {
    acceptingUpdates = false;  // Pi L708-710
  }

  if (config.afterToolCall) {
    // Pi L726-736: afterToolCall receives the current context and assistantMessage
    let after;
    try {
      after = await config.afterToolCall({ assistantMessage, toolCall, args, result, isError, context });
    } catch (error) {
      // Pi L747-750: hook throws → error result, does not break through the whole batch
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

  // Pi L767-775: tool_execution_end is emitted immediately after finalize (completion order)
  await emit({ type: "tool_execution_end", toolCallId: toolCall.id, toolName: toolCall.name, result, isError });
  return { toolCall, result, isError };
}

/** Phase 2b: normalization + message events (Pi `createToolResultMessage` L777-791 + `emitToolResultMessage` L793-796). Called in assistant source order. */
export async function emitToolResultMessage(
  finalized: FinalizedToolOutcome,
  emit: AgentEventSink,
): Promise<ToolResultMessage> {
  const message: Message = {
    role: "toolResult",
    toolCallId: finalized.toolCall.id,
    toolName: finalized.toolCall.name,
    text: finalized.result.content ?? "",  // Pi L782-784: content ?? [], null does not enter history/provider
    isError: finalized.isError,
    ...(finalized.result.details !== undefined ? { details: finalized.result.details } : {}),
    ...(finalized.result.usage !== undefined ? { usage: finalized.result.usage } : {}),
    ...(finalized.result.terminate !== undefined ? { terminate: finalized.result.terminate } : {}),
    ...(finalized.result.addedToolNames?.length ? { addedToolNames: finalized.result.addedToolNames } : {}),
  };
  await emit({ type: "message_start", message: { ...message } });
  await emit({ type: "message_end", message: { ...message } });
  return { message, terminate: finalized.result.terminate === true };
}

/** Immediate failure finalization: end event + message event (Pi L454-459 sequential path / L508-519 parallel path). */
async function immediate(toolCall: ToolCall, text: string, terminate: boolean, emit: AgentEventSink): Promise<ImmediateToolOutcome> {
  const message: Message = {
    role: "toolResult",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    text,
    isError: true,
    ...(terminate ? { terminate: true } : {}),
  };
  // Pi parallel L508-519: immediate only emits end (completion order); message events are emitted in order by the execution path
  // (sequential: emitted immediately in execution order L472-474; parallel: emitted together at the end in source order L543-548)
  await emit({ type: "tool_execution_end", toolCallId: toolCall.id, toolName: toolCall.name, result: { content: text }, isError: true });
  return { kind: "immediate", message, terminate };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
