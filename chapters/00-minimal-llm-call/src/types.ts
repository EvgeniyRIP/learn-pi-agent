/**
 * Chapter 00 shared foundation: the complete type definitions (done once; later chapters only evolve the implementation and no longer change the types).
 *
 * Corresponds to Pi's `packages/agent/src/types.ts` and the pi-ai base types:
 * - `Message`/`Tool`/`AgentContext`: simplifications of Pi's `AgentMessage` (types.ts L325)/`AgentTool` (L386-409)/`AgentContext` (L412-419)
 * - `errorMessage`: Pi's error message text field (pi-ai L439)
 * - `StopReason`: five values in the teaching version (Pi has seven, including pending/deferred, trimmed for teaching)
 * - `AssistantMessageEvent`: a simplification of Pi's stream events (pi-ai L535-556) (the standalone toolcall_delta/thinking/error events are not reproduced)
 * - `AgentEvent`: a subset of Pi's `AgentEvent` (types.ts L428-443) (message_update carries a reference to the streaming event)
 * - `AgentLoopConfig`: a V0 subset of Pi's `AgentLoopConfig` (types.ts L149-293) - later chapters extend this interface as needed
 */

/** Message roles: the same three roles as Pi's base `Message`. */
export type MessageRole = "user" | "assistant" | "toolResult";

/** A tool call block requested by the model: corresponds to Pi's `AgentToolCall` (types.ts L53). */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** Unified message model: corresponds to Pi's `AgentMessage` (types.ts L325). */
export interface Message {
  role: MessageRole;
  text?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  /** Error text: present when `stopReason === "error"` (Pi pi-ai types.ts L439). */
  errorMessage?: string;
  /** toolResult only: structured result details (Pi `AgentToolResult.details`, types.ts L365). */
  details?: unknown;
  /** toolResult only: tool execution usage (Pi types.ts L366-367; not counted toward main context billing). */
  usage?: { inputTokens?: number; outputTokens?: number };
  /** toolResult only: hints that the loop should stop after this batch of tool executions (Pi types.ts L374; batch termination semantics). */
  terminate?: boolean;
  /** toolResult only: names of tools introduced by this result and available from then on (Pi types.ts L368-369; Chapter 09 dynamic tools). */
  addedToolNames?: string[];
  /** UI-only message marker: filtered out by convertToLlm (Pi comment example: Filter out UI-only messages, types.ts L170-172). */
  uiOnly?: boolean;
}

/** Stop reason (five values in the teaching version). */
export type StopReason = "end_turn" | "tool_use" | "length" | "error" | "aborted";

/** assistant message: `stopReason` is what the loop branches on (used explicitly from Chapter 02 on). */
export interface AssistantMessage extends Message {
  role: "assistant";
  stopReason: StopReason;
  /**
   * Reasoning text (block-level, not streaming events).
   * Real endpoints return thinking blocks, and the Anthropic protocol requires sending them back verbatim (otherwise 400) -
   * teaching simplification: no streaming thinking events, but the adapter keeps the text and sends it back.
   */
  thinking?: string;
  /** Signature of the thinking block (the protocol requires sending it back together with the text; required by the SDK types). */
  thinkingSignature?: string;
}

/**
 * LLM streaming events (a simplification of Pi's `AssistantMessageEvent`, pi-ai L535-556).
 * Every event carries `partial`: a full snapshot of the current assistant message (the replacement mechanism in agent-loop.ts L335-343 relies on this).
 * - start: the stream begins (consumed at Pi L319-324); note that partial.toolCalls is an empty array at this point
 *   (tool call blocks only arrive mid-stream, so the start snapshot does not contain them; they are complete at done, see the adapter implementation)
 * - text_* / toolcall_*: delta events (the standalone toolcall_delta event is not reproduced; the adapter only emits events for
 *   text_delta, so a pure tool-call turn has no delta events and consumers rely on the done snapshot)
 * - done: the stream is complete and partial is the final message (errors are encoded into done's stopReason)
 */
export type AssistantMessageEvent =
  | { type: "start"; partial: AssistantMessage }
  | { type: "text_start" | "text_delta" | "text_end"; partial: AssistantMessage }
  | { type: "toolcall_start" | "toolcall_end"; partial: AssistantMessage }
  | { type: "done"; partial: AssistantMessage };

/** Minimal JSON Schema (see validate.ts for the validator; the index signature satisfies the Anthropic SDK InputSchema). */
export interface ToolParameters {
  type: "object";
  properties: Record<string, { type: string; description?: string }>;
  required?: string[];
  [key: string]: unknown;
}

/**
 * Tool execution result: corresponds to Pi's `AgentToolResult` (types.ts L361-375).
 * From Chapter 03 on, tools return structured results rather than just a content string.
 */
export interface ToolResult {
  /** Content sent back to the model (Pi `content`, types.ts L363). */
  content: string;
  /** Structured data for logs/UI (types.ts L365). */
  details?: unknown;
  /** Tool execution usage (types.ts L366-367). */
  usage?: { inputTokens?: number; outputTokens?: number };
  /** Hints that the loop should stop after this batch of tool executions (types.ts L374; batch termination semantics). */
  terminate?: boolean;
  /** Names of tools introduced by this result and available from then on (types.ts L368-369). */
  addedToolNames?: string[];
}

/**
 * Tool definition: corresponds to Pi's `AgentTool` (types.ts L386-409).
 * - `prepareArguments`: a compatibility layer that converts the model's raw arguments into the format the tool expects (Pi L393-394)
 * - `execute`: throws on failure; `onUpdate` is the partial-update callback; `signal` is the abort signal
 *   (Pi L395-400: execute(toolCallId, params, signal, onUpdate); the teaching version drops toolCallId and keeps signal)
 * - `executionMode`: per-tool execution mode override (Pi L402-408; used in Chapter 04)
 */
export interface Tool<TArgs extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: ToolParameters;
  prepareArguments?: (args: unknown) => TArgs;
  execute(args: TArgs, onUpdate?: (partial: ToolResult) => void, signal?: AbortSignal): Promise<ToolResult>;
  executionMode?: "sequential" | "parallel";
}

/** Loop input context: corresponds to Pi's `AgentContext` (types.ts L412-419). */
export interface AgentContext {
  systemPrompt: string;
  messages: Message[];
  tools?: Tool[];
}

/** Return value of `beforeToolCall`: can block execution (Pi `BeforeToolCallResult`, types.ts L61-69). */
export interface BeforeToolCallResult {
  block?: boolean;
  reason?: string;
  /** Also takes part in the batch termination decision when blocking. */
  terminate?: boolean;
}

/** Input of `beforeToolCall` (Pi types.ts L98-107). */
export interface BeforeToolCallContext {
  assistantMessage: AssistantMessage;
  toolCall: ToolCall;
  args: unknown;
  context: AgentContext;
}

/** Return value of `afterToolCall`: field-level overrides (Pi `AfterToolCallResult`, types.ts L84-95; no deep merge). */
export interface AfterToolCallResult {
  content?: string;
  details?: unknown;
  usage?: { inputTokens?: number; outputTokens?: number };
  terminate?: boolean;
  addedToolNames?: string[];
  isError?: boolean;
}

/** Input of `afterToolCall` (Pi types.ts L110-123). */
export interface AfterToolCallContext {
  assistantMessage: AssistantMessage;
  toolCall: ToolCall;
  args: unknown;
  result: ToolResult;
  isError: boolean;
  context: AgentContext;
}

/** Tool execution mode: Pi `ToolExecutionMode` (types.ts L37-42). Defaults to "parallel". */
export type ToolExecutionMode = "sequential" | "parallel";

/** Return value of `prepareNextTurn`: replaces the next turn's context/model/thinkingLevel (Pi `AgentLoopTurnUpdate`, types.ts L138-145). */
export interface AgentLoopTurnUpdate {
  context?: AgentContext;
  model?: string;
}

/**
 * Loop configuration: a subset of Pi's `AgentLoopConfig` (types.ts L149-293).
 * The type surface is declared here in one place; the corresponding runtime mechanisms are implemented step by step in later chapters
 * (transformContext/prepareNextTurn/shouldStopAfterTurn/getApiKey → Chapter 06).
 */
export interface AgentLoopConfig {
  model: string;
  /** Hook before tool execution: can block (Pi L619-647). */
  beforeToolCall?: (context: BeforeToolCallContext) => Promise<BeforeToolCallResult | undefined>;
  /** Hook after tool execution: field-level overrides of the result (Pi L724-751). */
  afterToolCall?: (context: AfterToolCallContext) => Promise<AfterToolCallResult | undefined>;
  /** Tool batch execution mode: parallel by default (Pi types.ts L266-268; dispatch decision L411-426). */
  toolExecution?: ToolExecutionMode;
  /**
   * Mid-run injection (steering): polled once after each turn (Pi L259, initial poll at L167).
   * The returned messages enter the history before the next LLM call (L182-190) - "an interruption within the current workflow".
   * Contract (Pi types.ts L242-243/L255-256): with no messages it must return [], never undefined or a throw -
   * otherwise the inner loop condition (pendingMessages.length > 0) would never be satisfied and the loop would hang forever.
   */
  getSteeringMessages?: () => Promise<Message[]>;
  /**
   * Post-stop injection (follow-up): polled once after the inner loop exits (no tools, no steering) (Pi L263-268).
   * If non-empty, control returns to the outer loop and continues - "a fresh start after the current workflow ends".
   * Same contract as steering: return [] when there are no messages.
   */
  getFollowUpMessages?: () => Promise<Message[]>;
  /**
   * Context transformation before the LLM call (Pi L289-292): AgentMessage[] → AgentMessage[].
   * Used for context window management (pruning old messages) and injecting external material (types.ts L180-200).
   * It happens before convertToLlm and transforms the internal messages (Context as a Hook).
   */
  transformContext?: (messages: Message[], signal?: AbortSignal) => Promise<Message[]>;
  /**
   * Resolves the API key dynamically before every LLM call (Pi L304-306; the OAuth expiry case is in types.ts L202-210).
   * Returns undefined when not set.
   */
  getApiKey?: () => Promise<string | undefined> | string | undefined;
  /**
   * Called after turn_end: returns a replacement context/model for the next turn (Pi L232-245 + types.ts L138-145).
   * Returning undefined keeps the current ones.
   */
  prepareNextTurn?: (context: { message: AssistantMessage; toolResults: Message[]; context: AgentContext; newMessages: Message[] }) => Promise<AgentLoopTurnUpdate | undefined>;
  /**
   * Called after turn_end: returning true stops gracefully (Pi L247-257, e.g. when the context is about to fill up, types.ts L218).
   * Unlike termination ① (stop immediately on error): the current turn's tool results have already been persisted normally.
   */
  shouldStopAfterTurn?: (context: { message: AssistantMessage; toolResults: Message[]; context: AgentContext; newMessages: Message[] }) => boolean | Promise<boolean>;
  /**
   * Dynamic tool loading: called when a tool result carries addedToolNames, adding the new tools to context.tools for subsequent turns
   * (Pi ToolResultMessage comment: Names from Context.tools that became available after this result).
   */
  loadTools?: (names: string[]) => Tool[];
}

/**
 * Event model: all four categories of Pi's `AgentEvent` (types.ts L428-443).
 * Chapter 03 completes `tool_execution_*` (the tool execution lifecycle, L441-450/L767-775).
 */
export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messages: Message[] }
  | { type: "turn_start" }
  | { type: "turn_end"; message: Message; toolResults: Message[] }
  | { type: "message_start"; message: Message }
  | { type: "message_update"; message: Message; assistantMessageEvent: AssistantMessageEvent }
  | { type: "message_end"; message: Message }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; args: unknown; partialResult: ToolResult }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: ToolResult; isError: boolean };
