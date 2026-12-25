/**
 * 真实 API 演示：Agent 封装 + Entry 树会话（07 章 Phase 2）。
 * 流程：分支 A 提问 → resetLeaf（Pi navigateTree 对 root user 的语义：重写首条提问 = leaf 移到其 parent）
 * → 分支 B 全新根提问 → 结构断言 → 文件恢复（leaf = 分支 B）→ branch-at 切回分支 A 继续 → 打印树。
 * 原语选择锚定 Pi 产品层语义（agent-session.ts L3208-3249）：
 * 重写一条 user 提问用 resetLeaf（root 特例）；从 assistant/toolResult 等已有状态继续用 branch。
 * 前置条件：可用的 LLM API 凭据；模型经环境变量 CLAUDE_MODEL 指定。
 * 运行：npm run demo
 */
import { AnthropicLlmAdapter, createCalculatorTool } from "../../00-minimal-llm-call/src/index.ts";
import type { Message } from "../../00-minimal-llm-call/src/index.ts";
import { Agent } from "./agent.ts";
import { clearSession } from "./session.ts";
import { appendEntries, loadTree } from "./jsonl.ts";
import { TreeSession, type Entry, type MessageEntry, type TreeNode } from "./session-tree.ts";

const SESSION_FILE = "/tmp/learn-pi-agent-demo-session-tree.jsonl";
const HEADER = { version: 2 as const, systemPrompt: "You are a calculation assistant. Keep your answers concise.", model: "" };

/** 一次完整回合：以当前分支路径为 initialMessages 重建 Agent，结束后把新消息写进树并落盘。 */
async function runTurn(tree: TreeSession, input: string): Promise<void> {
  const agent = new Agent({
    systemPrompt: HEADER.systemPrompt,
    tools: [createCalculatorTool()],
    llm: new AnthropicLlmAdapter(),
    config: { model: HEADER.model },
    initialMessages: tree.getMessages(),
  });
  agent.subscribe((event) => {
    if (event.type === "turn_start") console.log("-- turn start");
    if (event.type === "tool_execution_end") console.log(`· tool: ${event.toolName} → ${event.result.content}`);
    if (event.type === "message_end" && event.message.role === "assistant" && event.message.text) {
      console.log(`· reply: ${event.message.text}`);
    }
  });
  const before = tree.getMessages().length;
  await agent.prompt(input);
  const entries = agent.state.messages.slice(before).map((m) => tree.appendMessage(m));
  appendEntries(SESSION_FILE, HEADER, entries);
}

/** 树结构文本渲染（缩进 + leaf 标记）。 */
function renderTree(tree: TreeSession, node: TreeNode, depth: number, out: string[]): void {
  const e = node.entry;
  const label =
    e.type === "message"
      ? `${(e as MessageEntry).message.role}: ${((e as MessageEntry).message.text ?? "(tool call)").slice(0, 30)}`
      : `custom(${(e as Entry & { customType: string }).customType})`;
  const leafMark = e.id === tree.getLeafId() ? " ← leaf" : "";
  out.push("  ".repeat(depth) + `${e.id} [${label}]${leafMark}`);
  for (const child of node.children) {
    renderTree(tree, child, depth + 1, out);
  }
}

/** 程序化断言：demo 自带结构自检，失败即抛错退出（不依赖具体模型文本或固定 entry 数量）。 */
function check(condition: boolean, label: string): void {
  if (!condition) {
    throw new Error(`structural assertion failed: ${label}`);
  }
  console.log(`✓ ${label}`);
}

async function main(): Promise<void> {
  const model = process.env.CLAUDE_MODEL;
  if (!model) {
    throw new Error("Set the CLAUDE_MODEL environment variable to choose a model");
  }
  HEADER.model = model;

  console.log("=== Phase 1 (session.ts, linear) ===");
  console.log("A linear JSONL can only be appended in order: to continue from message 1 you must copy the file and truncate it; a branch needs a separate file.");
  console.log("Upgrade: an Entry{id,parentId} tree (session-tree.ts + jsonl.ts); branching only moves the leaf pointer.\n");

  console.log("=== Session: Entry tree (branch A / fresh branch B / branch-at continue / restore) ===");
  const tree = new TreeSession();

  // 分支 A：提问，记录 root 与最新回复（后者是 branch-at 的合法目标：非 user entry）
  console.log("\n[Branch A] First question:");
  await runTurn(tree, "Please compute: what is 12 + 30?");
  const branchARootId = tree.getBranch()[0].id;
  const branchAReplyId = tree.getLeafId()!;
  const branchAPathIds = tree.getBranch().map((e) => e.id);
  const entriesBeforeReset = tree.getEntries().length;

  // 全新问题：Pi navigateTree 对 user 目标 = leaf 移到 target.parentId（root user → null），文本进编辑器重写。
  // 教学没有 editor 编排，用 resetLeaf() 表达同一语义——分支 B 不共享 A 的 root user。
  console.log("\n[Branch B] Fresh question (resetLeaf, does not share A's root user):");
  tree.resetLeaf();
  check(tree.getLeafId() === null, "leaf is empty after resetLeaf");
  check(tree.getEntries().length === entriesBeforeReset, "resetLeaf does not delete or modify any existing entry");

  await runTurn(tree, "Please compute: what is 100 - 40?");
  const branchBLeafId = tree.getLeafId()!;
  const branchBPathIds = tree.getBranch().map((e) => e.id);

  check(tree.getEntry(branchBPathIds[0])?.parentId === null, "Branch B's first entry becomes a new root (parentId === null)");
  check(branchBPathIds[0] !== branchARootId, "Branch B root ≠ branch A root");
  check(branchBPathIds.every((id) => !branchAPathIds.includes(id)), "Branch B's path shares nothing with A (neither A's root user nor its reply)");
  check(tree.getBranch(branchAReplyId).map((e) => e.id).join() === branchAPathIds.join(), "Branch A's original path can still be fully rebuilt");
  check(tree.getEntries().length === entriesBeforeReset + branchBPathIds.length, "Branches A and B live in the same append-only entry set");

  // 落盘 → 恢复：leaf = 最后 append 的分支 B
  const loaded = loadTree(SESSION_FILE);
  if (!loaded) {
    throw new Error("session restore failed");
  }
  console.log("\n=== Restore from file ===");
  check(loaded.tree.getLeafId() === branchBLeafId, "after restore, active leaf = branch B, the last one appended");
  check(loaded.tree.getBranch().map((e) => e.id).join() === branchBPathIds.join(), "after restore, rebuild = branch B's path only");
  check(loaded.tree.getBranch(branchAReplyId).map((e) => e.id).join() === branchAPathIds.join(), "old branch A can still be rebuilt via its leaf id");

  // 切回分支 A 继续：目标是 assistant 回复（非 user entry）→ branch AT，目标保留在新路径中
  console.log("\n[Branch A] branch-at continue (target is the assistant reply):");
  tree.branch(branchAReplyId);
  await runTurn(tree, "Great, now compute: what is 5 * 3?");
  check(tree.getBranch(branchBLeafId).map((e) => e.id).join() === branchBPathIds.join(), "after continuing branch A, branch B's path is untouched");

  // 树结构与 leaf（双根并存：分支 A 根 + 分支 B 根）
  const out: string[] = [];
  for (const node of tree.getTree()) {
    renderTree(tree, node, 0, out);
  }
  console.log("\n=== Tree structure (branches A/B coexist, two roots) ===");
  console.log(out.join("\n"));
  console.log(`leaf: ${tree.getLeafId()}`);
}

main()
  .finally(() => {
    clearSession(SESSION_FILE); // finally 先于 catch，保证失败路径也清理会话文件
  })
  .catch((error: unknown) => {
    console.error("\nDemo failed:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
