/**
 * Chapter 12 product toolset registration (assembly view of the Pi blueprint coding-agent/src/core/tools/index.ts createAllToolDefinitions).
 *
 * Five real tools:
 * - read_file (Pi harness/tools/read.ts): read files
 * - write_file (Pi harness/tools/write.ts): write files
 * - edit (Pi harness/tools/edit.ts): targeted string replacement
 * - grep (Pi coding-agent/src/core/tools/grep.ts): search file contents, product layer only
 * - bash (Pi harness/tools/bash.ts + coding-agent core/tools/bash.ts): run commands
 *
 * Tool layering teaching point: read/write/edit/bash live in the harness layer of the agent package (with an env abstraction, swappable backends),
 * grep lives only in the coding-agent product layer (a product tool that depends on ripgrep). In the teaching version all five go straight to fs and
 * child_process; the layering difference is explained in README §4.
 */
import type { Tool } from "../../../00-minimal-llm-call/src/index.ts";
import { createBashTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createGrepTool } from "./grep.ts";
import { createReadFileTool } from "./read.ts";
import { createWriteFileTool } from "./write.ts";

/** Names of the five product tools (registered into RuntimeConfig.activeTools at assembly time). */
export const PRODUCT_TOOL_NAMES = ["read_file", "write_file", "edit", "grep", "bash"] as const;

/** Create all product tools (teaching version of Pi createAllToolDefinitions, cwd is the project root directory). */
export function createProductTools(cwd: string): Tool[] {
  return [
    createReadFileTool(cwd),
    createWriteFileTool(cwd),
    createEditTool(cwd),
    createGrepTool(cwd),
    createBashTool(cwd),
  ];
}
