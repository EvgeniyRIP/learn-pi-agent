/**
 * Chapter 07 Phase 1: a linear JSONL session (teaching scaffold).
 *
 * Chapter 07 is taught in two phases: first the most natural linear approach (this file) exposes the problems, then we upgrade to the Phase 2 Entry tree
 * (session-tree.ts + jsonl.ts). This file is kept as a scaffold and for comparison; the final mechanism does not reuse it.
 *
 * - one JSON line per message (appended on write, parsed line by line on restore)
 * - an additional session header (the first line records systemPrompt/model so the full context can be restored)
 *
 * The three flaws of the linear approach (README §2):
 * 1. You can't restart from a historical node (to go back to message N and continue, you have to copy the file and truncate it);
 * 2. You can't keep branches (another path needs a separate file, and the two files have no relationship);
 * 3. A session only has a "last" and no "position" (there is no way to express "where we are now").
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import type { Message } from "../../00-minimal-llm-call/src/index.ts";

/** Session file header: the first JSON line (system prompt and model, used to rebuild the context on restore). */
export interface SessionHeader {
  version: 1;
  systemPrompt: string;
  model: string;
}

/** Session file: header + message lines. */
export interface LoadedSession {
  header: SessionHeader;
  messages: Message[];
}

/** Append a message to the session file (a minimal version of Pi JsonlSessionRepo's append semantics). */
export function appendToSession(file: string, header: SessionHeader, messages: Message[]): void {
  const lines: string[] = [];
  // only an existing, non-empty file counts as an "existing session"; an empty file (e.g. after clearSession) needs the header written again
  const hasContent = existsSync(file) && readFileSync(file, "utf-8").trim() !== "";
  if (!hasContent) {
    lines.push(JSON.stringify(header));
  } else {
    // if the file exists but lacks a trailing newline (crash truncation, etc.), add the newline first so it does not merge with the next line into broken JSON
    const existing = readFileSync(file, "utf-8");
    if (!existing.endsWith("\n")) {
      writeFileSync(file, "\n", { flag: "a" });
    }
  }
  for (const message of messages) {
    lines.push(JSON.stringify(message));
  }
  writeFileSync(file, lines.join("\n") + "\n", { flag: "a" });
}

/** Restore from the session file (header + messages; returns null if the file does not exist). */
export function loadSession(file: string): LoadedSession | null {
  if (!existsSync(file)) {
    return null;
  }
  const lines = readFileSync(file, "utf-8").split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    return null;
  }
  let header: SessionHeader;
  try {
    header = JSON.parse(lines[0]) as SessionHeader;
    if (typeof header?.systemPrompt !== "string" || header?.version !== 1) {
      return null;  // corrupt header (not a session file, or half-written) → unrecoverable
    }
  } catch {
    return null;
  }
  // line-by-line fault tolerance: skip broken lines so a single bad line does not kill the whole session
  const messages: Message[] = [];
  for (const line of lines.slice(1)) {
    try {
      messages.push(JSON.parse(line) as Message);
    } catch {
      console.warn("session file has corrupted lines, skipped:", line.slice(0, 60));
    }
  }
  return { header, messages };
}

/** Clear the session file (start a new session). */
export function clearSession(file: string): void {
  writeFileSync(file, "");
}
