/**
 * Chapter 07 Phase 2: JSONL persistence for the Entry tree (corresponds to the coding-agent v3 file format, docs/session-format.md).
 *
 * How the format evolves from Phase 1 (session.ts):
 * - v1 (Phase 1 scaffold): header line + message lines, linear;
 * - v2 (this file): header line + entry lines, id/parentId form a tree, branching in place without creating a new file.
 * Pi's version history is the same (session-format.md: Version 1 linear → Version 2 tree).
 *
 * Fault tolerance carries over from Phase 1: skip broken lines and keep going; on a missing trailing newline, append adds it first;
 * Pi's atomic repair (the torn tail rewrite in harness/session/jsonl/storage.ts L86-106) is not covered in this course.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { TreeSession, type Entry } from "./session-tree.ts";

/** Session header (v2 = Entry tree format). */
export interface TreeSessionHeader {
  version: 2;
  systemPrompt: string;
  model: string;
}

/** Append an entry line to the session file (Pi JsonlSessionRepo append semantics + Phase 1 fault tolerance). */
export function appendEntries(file: string, header: TreeSessionHeader, entries: Entry[]): void {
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
  for (const entry of entries) {
    lines.push(JSON.stringify(entry));
  }
  writeFileSync(file, lines.join("\n") + "\n", { flag: "a" });
}

/** Restore the tree from the session file (header + entry lines; returns null if the file is missing or the header is corrupt). leaf = the last entry (Pi _buildIndex L959). */
export function loadTree(file: string): { header: TreeSessionHeader; tree: TreeSession } | null {
  if (!existsSync(file)) {
    return null;
  }
  const lines = readFileSync(file, "utf-8").split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    return null;
  }
  let header: TreeSessionHeader;
  try {
    header = JSON.parse(lines[0]) as TreeSessionHeader;
    if (typeof header?.systemPrompt !== "string" || header?.version !== 2) {
      return null; // corrupt header (not a v2 session file, or half-written) → unrecoverable
    }
  } catch {
    return null;
  }
  // line-by-line fault tolerance: skip broken lines so a single bad line does not kill the whole session
  const entries: Entry[] = [];
  for (const line of lines.slice(1)) {
    try {
      entries.push(JSON.parse(line) as Entry);
    } catch {
      console.warn("session file has corrupted lines, skipped:", line.slice(0, 60));
    }
  }
  const tree = new TreeSession();
  tree.load(entries);
  return { header, tree };
}
