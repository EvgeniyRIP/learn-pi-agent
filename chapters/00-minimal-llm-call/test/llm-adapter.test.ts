/**
 * Chapter 00 tests: end-to-end streaming event mapping in AnthropicLlmAdapter.
 *
 * Covers the critical paths of the foundation layer: start timing, delta accumulation,
 * thinking signatures (signature_delta), the apiKey header, refusal, resolvedModel,
 * redacted_thinking, and pause_turn mapping. This file injects an SDK mock via vi.mock and verifies everything offline.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage, AssistantMessageEvent, Message, StopReason } from "../src/types.ts";

const asst = (m: Partial<AssistantMessage>): AssistantMessage => ({ role: "assistant", stopReason: "end_turn", ...m });

/** A mock SDK that records the sequence of stream events. */
const streamEvents: (Record<string, unknown>)[] = [];
const calls: { headers?: Record<string, string>; model?: string }[] = [];
/** Simulates a provider exception mid-request: when non-empty, the mock stream throws after yielding the preset events. */
let mockFailure: Error | null = null;

vi.mock("@anthropic-ai/sdk", () => {
  class MockAnthropic {
    messages = {
      stream: (opts: { model: string; system?: string; messages?: unknown[]; tools?: unknown[]; max_tokens?: number }, requestOptions?: { headers?: Record<string, string> }) => {
        calls.push({ headers: requestOptions?.headers, model: opts.model });
        const events = [...streamEvents];
        return {
          async *[Symbol.asyncIterator]() {
            for (const e of events) {
              yield e;
            }
            if (mockFailure) {
              throw mockFailure;
            }
          },
        };
      },
    };
  }
  return { default: MockAnthropic };
});

import { AnthropicLlmAdapter } from "../src/llm.ts";

const req = {
  model: "",
  systemPrompt: "s",
  messages: [{ role: "user" as const, text: "hi" }],
  tools: [],
};

/** Event builders: simplified event shapes. */
const textBlockStart = { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
const textDelta = (t: string) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } });
const thinkingBlockStart = { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } };
const thinkingDelta = (t: string) => ({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: t } });
const signatureDelta = (s: string) => ({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: s } });
const toolBlockStart = (id: string, name: string) => ({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id, name, input: {} } });
const inputJsonDelta = (j: string) => ({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: j } });
const messageDelta = (stop_reason: string) => ({ type: "message_delta", delta: { stop_reason } });

async function drain(iter: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
  const out: AssistantMessageEvent[] = [];
  for await (const e of iter) out.push(e);
  return out;
}

afterEach(() => {
  streamEvents.length = 0;
  calls.length = 0;
  mockFailure = null;
  vi.clearAllMocks();
});

describe("adapter end to end (vs Pi anthropic-messages.ts L575-795)", () => {
  it("yields start after stream() is created (mutating the start partial does not affect the sent request)", async () => {
    streamEvents.push(textBlockStart, textDelta("Hello"), { type: "content_block_stop", index: 0 }, messageDelta("end_turn"));
    const llm = new AnthropicLlmAdapter({ model: "claude-test" });
    // Iterate the AsyncIterable manually: take the first event (start)
    const events: AssistantMessageEvent[] = [];
    for await (const e of llm.complete(req)) {
      events.push(e);
      break;  // take only start
    }
    const first = events[0];
    expect(first?.type).toBe("start");
    // The consumer pushes the start partial into its own context (as the teaching loop does)
    const consumed = first as { type: "start"; partial: { text?: string } };
    consumed.partial.text = "tampered";
    // Evidence that the request was already sent: the mock was called before the start event arrived (the request body was snapshotted at stream() time)
    expect(calls.length).toBe(1);
  });

  it("accumulates text_delta and maps stopReason (end_turn)", async () => {
    streamEvents.push(textBlockStart, textDelta("Hel"), textDelta("lo"), { type: "content_block_stop", index: 0 }, messageDelta("end_turn"));
    const llm = new AnthropicLlmAdapter({ model: "claude-test" });
    const events = await drain(llm.complete(req));
    expect(events.map((e) => e.type)).toEqual(["start", "text_delta", "text_delta", "done"]);
    const done = events.at(-1) as { type: "done"; partial: { text?: string; stopReason?: StopReason } };
    expect(done.partial.text).toBe("Hello");
    expect(done.partial.stopReason).toBe("end_turn");
  });

  it("accumulates signature_delta: thinking signature arrives in stream chunks (Pi L691-697)", async () => {
    streamEvents.push(thinkingBlockStart, thinkingDelta("reasoning"), signatureDelta("SIG-ABC-123"), messageDelta("end_turn"));
    const llm = new AnthropicLlmAdapter({ model: "claude-test" });
    const events = await drain(llm.complete(req));
    const done = events.at(-1) as { type: "done"; partial: { thinking?: string; thinkingSignature?: string } };
    expect(done.partial.thinking).toBe("reasoning");
    expect(done.partial.thinkingSignature).toBe("SIG-ABC-123");
  });

  it("maps redacted_thinking to [Reasoning redacted] + signature=data (Pi L629-638)", async () => {
    streamEvents.push(
      { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "redacted-payload" } },
      messageDelta("end_turn"),
    );
    const llm = new AnthropicLlmAdapter({ model: "claude-test" });
    const events = await drain(llm.complete(req));
    const done = events.at(-1) as { type: "done"; partial: { thinking?: string; thinkingSignature?: string } };
    expect(done.partial.thinking).toBe("[Reasoning redacted]");
    expect(done.partial.thinkingSignature).toBe("redacted-payload");
  });

  it("sends apiKey via the x-api-key header (SDK 0.121 RequestOptions has no apiKey field)", async () => {
    streamEvents.push(textBlockStart, textDelta("ok"), messageDelta("end_turn"));
    const llm = new AnthropicLlmAdapter({ model: "claude-test" });
    await drain(llm.complete({ ...req, apiKey: "sk-test-123" }));
    expect(calls[0]?.headers).toEqual({ "x-api-key": "sk-test-123" });
  });

  it("refusal → stopReason=error with an explicit message (Pi L1365-1390)", async () => {
    streamEvents.push(textBlockStart, textDelta("refused"), messageDelta("refusal"));
    const llm = new AnthropicLlmAdapter({ model: "claude-test" });
    const events = await drain(llm.complete(req));
    const done = events.at(-1) as { type: "done"; partial: { stopReason?: StopReason; errorMessage?: string } };
    expect(done.partial.stopReason).toBe("error");
    expect(done.partial.errorMessage).toContain("refusal");
  });

  it("pause_turn/stop_sequence → end_turn (Pi: Stop is good enough)", async () => {
    streamEvents.push(textBlockStart, textDelta("long output"), messageDelta("pause_turn"));
    const llm = new AnthropicLlmAdapter({ model: "claude-test" });
    const events = await drain(llm.complete(req));
    const done = events.at(-1) as { type: "done"; partial: { stopReason?: StopReason } };
    expect(done.partial.stopReason).toBe("end_turn");
  });

  it("resolvedModel: complete() option overrides the constructor option", async () => {
    streamEvents.push(textBlockStart, textDelta("ok"), messageDelta("end_turn"));
    const llm = new AnthropicLlmAdapter({ model: "constructor-model" });
    await drain(llm.complete({ ...req, model: "complete-model" }));
    expect(calls[0]?.model).toBe("complete-model");
    calls.length = 0;
    await drain(llm.complete(req));
    expect(calls[0]?.model).toBe("constructor-model");
  });

  it("tool_use block: input_json_delta accumulates by blockIndex (index is not an array position)", async () => {
    streamEvents.push(
      textBlockStart,
      textDelta("First"),
      toolBlockStart("call_1", "calculator"),
      inputJsonDelta('{"a":12,"b":30}'),
      messageDelta("tool_use"),
    );
    const llm = new AnthropicLlmAdapter({ model: "claude-test" });
    const events = await drain(llm.complete(req));
    const done = events.at(-1) as { type: "done"; partial: { text?: string; toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[] } };
    expect(done.partial.text).toBe("First");
    expect(done.partial.toolCalls?.[0]).toEqual({ id: "call_1", name: "calculator", arguments: { a: 12, b: 30 } });
  });

  it("encodes a mid-request provider error into the final done event instead of throwing (StreamFn contract)", async () => {
    streamEvents.push(textBlockStart, textDelta("partial content received"));
    mockFailure = new Error("provider stream broken");
    const llm = new AnthropicLlmAdapter({ model: "claude-test" });
    // Contract assertion: the consumer drains the whole event stream without receiving any throw
    const events = await drain(llm.complete(req));
    // The failure happens after the request was established (start already emitted, partial text already arrived)
    expect(events.map((e) => e.type)).toEqual(["start", "text_delta", "done"]);
    const done = events.at(-1) as { type: "done"; partial: { stopReason?: StopReason; errorMessage?: string } };
    expect(done.type).toBe("done");
    expect(done.partial.stopReason).toBe("error");
    expect(done.partial.errorMessage).toContain("provider stream broken");
  });
});

describe("convertToLlm edge cases", () => {
  it("filters out user messages with empty text (Pi L1169-1176)", async () => {
    const { convertToLlm } = await import("../src/llm.ts");
    const out = convertToLlm([{ role: "user", text: "" }, { role: "user", text: "valid" }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ role: "user", content: "valid" });
  });

  it("drops an empty assistant message (no text, no tool calls) (Pi L1261)", async () => {
    const { convertToLlm } = await import("../src/llm.ts");
    const out = convertToLlm([asst({ stopReason: "error", errorMessage: "failed" })]);
    expect(out).toHaveLength(0);
  });

  it("thinking without signature → converted to a text block to keep the reasoning (Pi L1232-1243)", async () => {
    const { convertToLlm } = await import("../src/llm.ts");
    const out = convertToLlm([asst({ thinking: "reasoning steps", text: "answer" })]);
    const blocks = out[0].content as { type: string; text?: string }[];
    expect(blocks.map((b) => b.type)).toEqual(["text", "text"]);
    expect(blocks[0].text).toBe("reasoning steps");
    expect(blocks[1].text).toBe("answer");
  });

  it("thinking with signature and text → thinking block passed through as is (Pi L1246-1250)", async () => {
    const { convertToLlm } = await import("../src/llm.ts");
    const out = convertToLlm([asst({ thinking: "reasoning", thinkingSignature: "sig-1", text: "answer" })]);
    const blocks = out[0].content as { type: string; thinking?: string; signature?: string }[];
    expect(blocks).toEqual([
      { type: "thinking", thinking: "reasoning", signature: "sig-1" },
      { type: "text", text: "answer" },
    ]);
  });
});
