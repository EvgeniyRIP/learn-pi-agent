/**
 * Chapter 00 shared foundation: the LLM adapter (end-to-end streaming, Pi-shaped).
 *
 * Corresponds to Pi's `StreamFn` (agent package types.ts L28-32) - Pi has no non-streaming path:
 * `Models.streamSimple` always returns an `AssistantMessageEventStream`, and the loop uniformly consumes stream events
 * (agent-loop.ts L317-361). This chapter's interface follows the same design: `complete()` returns an AsyncIterable event stream.
 *
 * Contract (same as the Pi StreamFn comment): failures do not throw, they are encoded into the stream - on error the `done` event's
 * partial carries `stopReason: "error"` and an `errorMessage` text (pi-ai L439).
 */
import "./env.ts"; // load .env and the default model first, then read CLAUDE_MODEL
import Anthropic from "@anthropic-ai/sdk";
import type { AssistantMessage, AssistantMessageEvent, Message, StopReason, Tool } from "./types.ts";

/** Input of a single LLM call: the V0 shape of Pi's `Context` (agent-loop.ts L298-302). */
export interface LLMRequest {
  model: string;
  systemPrompt: string;
  messages: Message[];
  tools: Tool[];
  /** API key resolved dynamically on every call (where the Chapter 06 getApiKey hook lands; Pi L304-306). */
  apiKey?: string;
}

/** LLM adapter interface: `complete()` returns a sequence of streaming events (end-to-end streaming). */
export interface LLMAdapter {
  complete(input: LLMRequest, signal?: AbortSignal): AsyncIterable<AssistantMessageEvent>;
}

/**
 * The model ID is injected by the runtime environment (CLAUDE_MODEL), or passed explicitly via the complete parameters when unset; this chapter does not cover model selection.
 */
const DEFAULT_MODEL = process.env.CLAUDE_MODEL ?? "";

/** Anthropic implementation: maps SDK `client.messages.stream()` events to unified stream events. */
export class AnthropicLlmAdapter implements LLMAdapter {
  private client: Anthropic;
  private model: string;

  constructor(opts?: { apiKey?: string; model?: string; baseURL?: string }) {
    this.client = new Anthropic({ apiKey: opts?.apiKey, baseURL: opts?.baseURL });
    this.model = opts?.model ?? DEFAULT_MODEL;
  }

  async *complete({ model, systemPrompt, messages, tools, apiKey }: LLMRequest, signal?: AbortSignal): AsyncIterable<AssistantMessageEvent> {
    const resolvedModel = model || this.model;
    if (!resolvedModel) {
      throw new Error("No model specified: pass a model ID via the CLAUDE_MODEL environment variable or the complete() options");
    }
    let textAcc = "";
    let thinkingAcc = "";
    let thinkingSignature: string | undefined;
    // blockIndex: the SDK's content block index (includes text blocks, so it cannot be used as an array index)
    let toolCalls: { id: string; name: string; argsJson: string; blockIndex: number }[] = [];
    let stopReason: StopReason = "end_turn";
    let errorMessage: string | undefined;
    let sawStopReason = false;  // whether the stream received a stop_reason in message_delta (Pi L775-777 reports an error if not)

    const snapshot = (): AssistantMessage => ({
      role: "assistant",
      text: textAcc || undefined,
      thinking: thinkingAcc || undefined,
      thinkingSignature,
      toolCalls: toolCalls.map(({ id, name, argsJson }) => ({ id, name, arguments: parseArgs(argsJson) })),
      stopReason,
      errorMessage,
    });

    const callNo = ++debugCallCount;
    try {
      const params = {
        model: resolvedModel,
        max_tokens: 16000,
        system: systemPrompt,
        messages: convertToLlm(messages),
        tools: tools.map(toAnthropicTool),
      };
      debugLog(`→ REQUEST #${callNo}`, params);
      const stream = this.client.messages.stream(
        params,
        // apiKey: resolved dynamically on every call (where the Chapter 06 getApiKey hook lands).
        // SDK 0.121's RequestOptions has no apiKey field, so the per-request override goes through the x-api-key request header.
        { signal, ...(apiKey ? { headers: { "x-api-key": apiKey } } : {}) },
      );

      // Contract (Pi L319-324): emit start as soon as the stream begins. It must be yielded after stream() is established -
      // the request body is snapshotted when stream() is called, so a consumer pushing the start partial into context no longer affects the request already sent
      yield { type: "start", partial: snapshot() };

      for await (const event of stream) {
        switch (event.type) {
          case "content_block_start":
            if (event.content_block.type === "thinking") {
              thinkingSignature = event.content_block.signature;
            } else if (event.content_block.type === "redacted_thinking") {
              // Moderation redaction: Pi L629-638 maps it to a [Reasoning redacted] thinking block + signature=data
              // (data is an opaque payload, sent back verbatim as the signature, as the protocol requires)
              thinkingAcc = "[Reasoning redacted]";
              thinkingSignature = event.content_block.data;
            } else if (event.content_block.type === "tool_use") {
              toolCalls.push({
                id: event.content_block.id,
                name: event.content_block.name,
                argsJson: "",
                blockIndex: event.index,
              });
            }
            break;
          case "content_block_delta":
            if (event.delta.type === "text_delta") {
              textAcc += event.delta.text;
              yield { type: "text_delta", partial: snapshot() };
            } else if (event.delta.type === "thinking_delta") {
              // Reasoning deltas: accumulated per block (no streaming thinking events)
              thinkingAcc += event.delta.thinking;
            } else if (event.delta.type === "input_json_delta") {
              const tc = toolCalls.find((t) => t.blockIndex === event.index);
              if (tc) {
                tc.argsJson += event.delta.partial_json;
              }
            } else if (event.delta.type === "signature_delta") {
              // The thinking signature arrives in chunks via streaming signature_delta (accumulated in Pi anthropic-messages.ts L691-697);
              // the signature in content_block_start is usually empty; without accumulation the signature round-trip guard would never be satisfied
              thinkingSignature = (thinkingSignature ?? "") + event.delta.signature;
            }
            break;
          case "message_delta":
            if (event.delta.stop_reason) {
              sawStopReason = true;
              const mapped = mapStopReason(event.delta.stop_reason);
              stopReason = mapped.reason;
              errorMessage = mapped.errorMessage ?? errorMessage;
            }
            break;
        }
      }

      // Pi L775-777: stream ended without a stop_reason → report an error explicitly (the teaching version encodes it into the done stopReason)
      if (!sawStopReason) {
        stopReason = "error";
        errorMessage = "stream ended without a stop_reason";
      }
    } catch (error) {
      // Contract: failures do not throw, everything is encoded into the stream (Pi L784-794: every error → error event); abort → aborted
      if (signal?.aborted) {
        stopReason = "aborted";
        errorMessage = "operation aborted";
      } else {
        stopReason = "error";
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    }

    const final = snapshot();
    debugLog(`← RESPONSE #${callNo}`, final);
    yield { type: "done", partial: final };
  }
}

/**
 * LLM_DEBUG=1 (shell or .env): prints every full request sent to Anthropic and the response received (AssistantMessage, including stopReason / errorMessage) as JSON to stderr,
 * making it easy to observe the context the model actually sees.
 */
const DEBUG = process.env.LLM_DEBUG === "1";
let debugCallCount = 0;
function debugLog(title: string, payload: unknown): void {
  if (!DEBUG) return;
  console.error(`\n──── ${title} ────\n${JSON.stringify(payload, null, 2)}\n`);
}

/** provider stop_reason → unified StopReason (with error text, for cases like refusal). */
function mapStopReason(reason: Anthropic.Message["stop_reason"]): { reason: StopReason; errorMessage?: string } {
  switch (reason) {
    case "tool_use":
      return { reason: "tool_use" };
    case "max_tokens":
      return { reason: "length" };
    case "end_turn":
      return { reason: "end_turn" };
    case "refusal":
      // A safety refusal is a real response (HTTP 200), distinct from a hard API error: error + explicit text
      return { reason: "error", errorMessage: "model refused the request (refusal)" };
    case "pause_turn":
    case "stop_sequence":
      // Pi L1365-1390: both are treated as a normal end (the pause_turn comment says "Stop is good enough -> resubmit"),
      // and must not be misreported as error (pause_turn shows up with long outputs)
      return { reason: "end_turn" };
    default:
      return { reason: "error" };
  }
}

/** A parse failure degrades to an empty object: semantic argument validation belongs to the later Tool Runtime chapter; this chapter only recovers from provider decoding. */
function parseArgs(json: string): Record<string, unknown> {
  if (!json) return {};
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * ★ Boundary conversion (Pi design point 1): unified `Message[]` → provider `MessageParam[]`
 * (Pi call site agent-loop.ts L295; defined in agent.ts L33-37).
 *
 * Consecutive toolResults are merged into a single user message: Pi does the same thing in the provider-layer convertMessages
 * (anthropic-messages.ts L1266-1291, with the comment "needed for z.ai Anthropic endpoint").
 * Folding this provider normalization into this function is a teaching simplification; Pi does not
 * merge in convertToLlm. Protocol rationale: Anthropic recommends putting all tool results in the same user message
 * (splitting them across messages confuses the model's understanding of parallel tool calls); tested against a real endpoint: when split, the second-turn call gets an
 * error (see the Chapter 05 demo diagnostics).
 */
export function convertToLlm(messages: Message[]): Anthropic.MessageParam[] {
  const result: Anthropic.MessageParam[] = [];
  let pendingToolResults: Anthropic.ToolResultBlockParam[] = [];

  const flushToolResults = () => {
    if (pendingToolResults.length > 0) {
      result.push({ role: "user", content: pendingToolResults });
      pendingToolResults = [];
    }
  };

  for (const m of messages) {
    // Filter out UI-only messages (Pi comment example: Filter out UI-only messages, types.ts L170-172)
    if (m.uiOnly) {
      continue;
    }
    switch (m.role) {
      case "toolResult":
        pendingToolResults.push({
          type: "tool_result",
          tool_use_id: m.toolCallId ?? "",
          content: m.text ?? "",
          is_error: m.isError ?? false,
        });
        break;
      case "user":
        flushToolResults();
        // Pi convertMessages L1169-1176: user messages with empty/whitespace-only text are filtered out (protocol hygiene); content:"" must never be sent
        if (m.text?.trim()) {
          result.push({ role: "user", content: m.text });
        }
        break;
      case "assistant": {
        flushToolResults();
        const blocks: Anthropic.ContentBlockParam[] = [];
        // Sending thinking back (protocol requirement: thinking blocks returned by the model must be sent back verbatim, otherwise 400;
        // the SDK types require the signature together with the text. Round-trip conditions (a thinking block is sent only if met):
        // 1) both the text and the signature are present (a missing signature, e.g. lost in a JSON round trip → drop thinking and send only text)
        // 2) the message also has text or toolCalls (the protocol requires thinking to be followed by text/tool_use;
        //    a thinking-only block (e.g. a partial from a mid-stream error/aborted) → skip thinking to avoid a 400)
        const assistant = m as AssistantMessage;
        if (assistant.thinking) {
          if (assistant.thinkingSignature && (assistant.text || (assistant.toolCalls?.length ?? 0) > 0)) {
            // Round-trip condition: both text and signature are present, and the message has text or toolCalls (teaching guard to avoid a 400)
            blocks.push({ type: "thinking", thinking: assistant.thinking, signature: assistant.thinkingSignature });
          } else if (!assistant.thinkingSignature) {
            // No signature (aborted / lost in a JSON round trip): Pi L1232-1243 converts it to a text block to keep the reasoning content instead of dropping it
            blocks.push({ type: "text", text: assistant.thinking });
          }
        }
        if (m.text) {
          blocks.push({ type: "text", text: m.text });
        }
        for (const tc of m.toolCalls ?? []) {
          blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
        }
        // Empty assistant (no blocks at all): Pi L1261 drops the whole message (no content: [] is produced, which also removes the protocol 400 risk)
        if (blocks.length === 0) {
          break;
        }
        result.push({ role: "assistant", content: blocks });
        break;
      }
    }
  }
  flushToolResults();
  return result;
}

function toAnthropicTool(tool: Tool): Anthropic.Tool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  };
}
