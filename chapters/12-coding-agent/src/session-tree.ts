/**
 * Chapter 08 core (session layer): the Chapter 07 Entry tree + CompactionEntry and the rebuilt projection.
 * Reused for Chapter 12 assembly: this file is kept identical to the corresponding Chapter 08 file (synced copy of the session layer for Product Assembly).
 *
 * Chapter 07 baseline (mechanism unchanged):
 * - Entry{type,id,parentId,timestamp}: a subset of coding-agent v3 SessionEntryBase
 * - append writes the leaf and moves it forward (Pi _appendEntry session-manager.ts L1045-1050)
 * - branch: only moves the leaf pointer, never modifies or deletes any entry (L1361-1366)
 * - getBranch: walks parentId toward the root, then reverses (L1261-1271)
 * - getTree / load: carried over from Chapter 07
 *
 * New in Chapter 08 (all anchored to the coding-agent product stack session-manager.ts, not the low-level harness):
 * - CompactionEntry (L69-80 teaching subset: summary/firstKeptEntryId/tokensBefore;
 *   details/usage/fromHook trimmed)
 * - appendCompaction (L1097-1120): exactly the same append mechanism as a regular Entry,
 *   parentId = current leaf, leaf moves forward after append. No deletion/rewriting/side channel of any kind.
 * - buildContextEntries (L418-454): active path → latest compaction →
 *   [compaction] + kept entries starting at firstKeptEntryId + everything after the compaction.
 *   If firstKeptEntryId is not found it does not throw; it degrades to [compaction] + everything after (same leniency as Pi).
 * - buildSessionContext (L461-470): buildContextEntries → per-entry projection → Message[].
 * - sessionEntryToContextMessages (subset of L383-408): a compaction entry is projected as
 *   a marked summary message (internally Pi uses role=compactionSummary → provider user;
 *   the teaching Message has only three roles and no such role, so it is projected directly as user + prefix/suffix text).
 *
 * Compaction as an Entry: compaction takes the form of "appending one persisted entry";
 * history is never deleted or modified (getEntries contract matches Pi L1297-1304); context is shortened by the rebuilt projection.
 *
 * Uses the firstKeptEntryId model (product stack), not the low-level harness retainedTail snapshot model.
 */
import { randomUUID } from "node:crypto";
import type { Message } from "../../00-minimal-llm-call/src/index.ts";

/** Entry base: a teaching subset of Pi EntryBase (harness/session/types.ts L14-20) (no seq; ISO timestamp matches the v3 format). */
export interface EntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string; // ISO (coding-agent v3 format: new Date().toISOString())
}

/** Message entry: carries a conversation message (Pi MessageEntry). */
export interface MessageEntry extends EntryBase {
  type: "message";
  message: Message;
}

/** Custom entry: persists extension state, does not take part in the LLM context (Pi CustomEntry, session-format.md). */
export interface CustomEntry extends EntryBase {
  type: "custom";
  customType: string;
  data?: unknown;
}

/**
 * Compaction entry (Pi CompactionEntry, teaching subset of session-manager.ts L69-80):
 * - summary: LLM summary of the compacted prefix (the persisted compaction artifact)
 * - firstKeptEntryId: id of the first entry kept after compaction (the slicing switch for the rebuilt projection)
 * - tokensBefore: estimated token count of the canonical context before compaction
 * Trimmed: details/usage/fromHook are not reproduced (extension/cost metadata, not covered in teaching).
 */
export interface CompactionEntry extends EntryBase {
  type: "compaction";
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
}

/** Entry union: teaching subset (message/custom/compaction; model_change/branch_summary etc. not covered). */
export type Entry = MessageEntry | CustomEntry | CompactionEntry;

/** Tree node (used by getTree): entry + child nodes. */
export interface TreeNode {
  entry: Entry;
  children: TreeNode[];
}

/** Summary message markers (Pi coding-agent messages.ts L11-20, verbatim). */
export const COMPACTION_SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
export const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";

/**
 * Generate a unique short ID (8 hex chars, collision-checked): Pi generateId (session-manager.ts L221, randomUUID().slice(0,8)).
 */
export function generateId(existing: ReadonlySet<string>): string {
  for (let i = 0; i < 100; i++) {
    const id = randomUUID().slice(0, 8);
    if (!existing.has(id)) return id;
  }
  return randomUUID();
}

/**
 * Single entry → LLM context messages (teaching subset of Pi sessionEntryToContextMessages L383-408).
 * - message → the original message
 * - compaction → a marked user summary message (teaching projection, see the divergence note in the file header)
 * - custom → produces no message (extension state does not enter the LLM context)
 */
export function sessionEntryToContextMessages(entry: Entry): Message[] {
  if (entry.type === "message") {
    return [entry.message];
  }
  if (entry.type === "compaction") {
    return [{ role: "user", text: COMPACTION_SUMMARY_PREFIX + entry.summary + COMPACTION_SUMMARY_SUFFIX }];
  }
  return [];
}

/**
 * Session tree: append-only entry tree + current leaf pointer (teaching subset of Pi SessionManager).
 * Every write is an append (entries are never modified or deleted); branching only moves the leaf pointer.
 */
export class TreeSession {
  private entries: Entry[] = [];
  private byId = new Map<string, Entry>();
  private _leafId: string | null = null;

  /** Current leaf (Pi getLeafId, L1196). */
  getLeafId(): string | null {
    return this._leafId;
  }

  /** Look up an entry by id (Pi getEntry, L1204). */
  getEntry(id: string): Entry | undefined {
    return this.byId.get(id);
  }

  /** All entries (file order, header excluded; Pi getEntries, L1302 — append-only, returns a shallow copy). */
  getEntries(): Entry[] {
    return [...this.entries];
  }

  /** Direct children of an entry (Pi getChildren, L1211). */
  getChildren(parentId: string): Entry[] {
    return this.entries.filter((e) => e.parentId === parentId);
  }

  /** Append a message as a child of the current leaf, then move the leaf forward; returns the full entry (Pi appendMessage L1058 + _appendEntry L1045). */
  appendMessage(message: Message): MessageEntry {
    return this.append({ type: "message", message } as MessageEntry);
  }

  /** Append a custom entry (extension state, does not enter the LLM context; Pi appendCustomEntry L1123). */
  appendCustomEntry(customType: string, data?: unknown): CustomEntry {
    return this.append({ type: "custom", customType, data } as CustomEntry);
  }

  /**
   * Append a compaction entry as a child of the current leaf, then move the leaf forward (Pi appendCompaction L1097-1120).
   * Locked semantics: parentId = old leaf; after append, leaf = CompactionEntry.id.
   * Shares the same mechanism as a regular append: never deletes or modifies any old entry, never writes back to an old MessageEntry.
   */
  appendCompaction(summary: string, firstKeptEntryId: string, tokensBefore: number): CompactionEntry {
    return this.append({ type: "compaction", summary, firstKeptEntryId, tokensBefore } as CompactionEntry);
  }

  /** Branch: move the leaf to a historical entry. Only moves the pointer, never modifies or deletes any entry (Pi branch L1361-1366). */
  branch(entryId: string): void {
    if (!this.byId.has(entryId)) {
      throw new Error(`Entry ${entryId} not found`);
    }
    this._leafId = entryId;
  }

  /** Reset the leaf to null (the next append creates a new root; Pi resetLeaf L1373). */
  resetLeaf(): void {
    this._leafId = null;
  }

  /** Walk toward the root: from fromId (default leaf) follow parentId up to the root, return in root→leaf order (Pi getBranch L1261-1271). */
  getBranch(fromId?: string): Entry[] {
    const path: Entry[] = [];
    const startId = fromId ?? this._leafId;
    let current = startId ? this.byId.get(startId) : undefined;
    while (current) {
      path.push(current);
      current = current.parentId ? this.byId.get(current.parentId) : undefined;
    }
    path.reverse();
    return path;
  }

  /**
   * Old Chapter 07 interface: projects message entries on the branch path directly (not compaction-aware).
   * The Chapter 08 canonical reconstruction is buildSessionContext();
   * this interface is kept for comparison with Chapter 07 semantics (the two are equivalent without compaction, locked by tests).
   */
  getMessages(): Message[] {
    return this.getBranch()
      .filter((e): e is MessageEntry => e.type === "message")
      .map((e) => e.message);
  }

  /**
   * First layer of the rebuilt projection (teaching subset of Pi buildContextEntries L418-454):
   * take the compaction entry at the [latest position] on the active path (if there are several, only the latest counts);
   * result = [compaction] + entries in the path starting at firstKeptEntryId + all entries after the compaction.
   * firstKeptEntryId not found: does not throw, degrades to [compaction] + everything after (same leniency as Pi).
   * No compaction: returns the full path (equivalent to Chapter 07 behavior).
   */
  buildContextEntries(): Entry[] {
    const path = this.getBranch();

    let compaction: CompactionEntry | null = null;
    for (const entry of path) {
      if (entry.type === "compaction") {
        compaction = entry; // overwriting assignment → the last compaction on the path wins
      }
    }
    if (!compaction) {
      return path;
    }

    const compactionIndex = path.findIndex((entry) => entry.id === compaction.id);
    if (compactionIndex < 0) {
      return path;
    }

    const result: Entry[] = [compaction];
    let foundFirstKept = false;
    for (let i = 0; i < compactionIndex; i++) {
      const entry = path[i];
      if (entry.id === compaction.firstKeptEntryId) {
        foundFirstKept = true;
      }
      if (foundFirstKept) {
        result.push(entry);
      }
    }
    result.push(...path.slice(compactionIndex + 1));
    return result;
  }

  /**
   * Second layer of the rebuilt projection (teaching subset of Pi buildSessionContext L461-470):
   * buildContextEntries → per-entry projection → canonical Message[].
   * This is the single slicing point of Chapter 08 "active path → canonical messages":
   * compaction only changes the result here, never any data in the tree.
   */
  buildSessionContext(): Message[] {
    return this.buildContextEntries().flatMap(sessionEntryToContextMessages);
  }

  /** Tree structure: orphans (missing parent) become roots, children sorted by timestamp (Pi getTree L1311-1349). */
  getTree(): TreeNode[] {
    const nodeMap = new Map<string, TreeNode>();
    const roots: TreeNode[] = [];
    for (const entry of this.entries) {
      nodeMap.set(entry.id, { entry, children: [] });
    }
    for (const entry of this.entries) {
      const node = nodeMap.get(entry.id)!;
      if (entry.parentId === null || entry.parentId === entry.id) {
        roots.push(node);
      } else {
        const parent = nodeMap.get(entry.parentId);
        if (parent) {
          parent.children.push(node);
        } else {
          roots.push(node); // orphan becomes a root (Pi L1332-1335)
        }
      }
    }
    const stack: TreeNode[] = [...roots];
    while (stack.length > 0) {
      const node = stack.pop()!;
      node.children.sort((a, b) => a.entry.timestamp.localeCompare(b.entry.timestamp));
      stack.push(...node.children);
    }
    return roots;
  }

  /** Rebuild from a parsed entry list (for loading): leaf = last entry (Pi _buildIndex L959-978). */
  load(entries: Entry[]): void {
    this.entries = [...entries];
    this.byId.clear();
    this._leafId = null;
    for (const entry of this.entries) {
      this.byId.set(entry.id, entry);
      this._leafId = entry.id;
    }
  }

  /** Internal write: assign id/parentId/timestamp, append and move the leaf forward (Pi _appendEntry L1045-1050). */
  private append<T extends Entry>(entry: T): T {
    const full: Entry = {
      ...entry,
      id: generateId(new Set(this.byId.keys())),
      parentId: this._leafId,
      timestamp: new Date().toISOString(),
    };
    this.entries.push(full);
    this.byId.set(full.id, full);
    this._leafId = full.id;
    return full as T;
  }
}
