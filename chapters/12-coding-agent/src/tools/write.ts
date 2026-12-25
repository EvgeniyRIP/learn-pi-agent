/**
 * Chapter 12 product tool: write_file (writes a file; Pi blueprint harness/tools/write.ts, 39 lines in total).
 *
 * Mechanisms aligned with Pi:
 * - parameters schema (Pi writeSchema L8-11): path / content
 * - automatically creates parent directories (from Pi's description: Automatically creates parent directories, env.writeFile semantics)
 * - success receipt includes the byte count (Pi L33: Successfully wrote ${content.length} bytes to ${path})
 * - write failure throws, and the Chapter 01 pipeline turns it into an error toolResult
 *
 * Trimmed for teaching:
 * - the concurrent file write queue (Pi withFileMutationQueue, file-mutation-queue.ts, 56 lines in total) is not covered;
 *   concurrent writes to the same path are kept safe by the simplified teaching environment itself (demo/tests run serially)
 * - env abstraction (Pi ExecutionEnv.writeFile) simplified to direct fs calls
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Tool } from "../../../00-minimal-llm-call/src/index.ts";
import { describeError, resolveToolPath } from "./path-utils.ts";

/** Create the write_file tool (Pi createWriteTool, harness/tools/write.ts). */
export function createWriteFileTool(cwd: string): Tool<{ path: string; content: string }> {
  return {
    name: "write_file",
    description: "Write file content. Creates the file if it does not exist, overwrites it otherwise. Creates parent directories automatically.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the file to write (relative or absolute)" },
        content: { type: "string", description: "Full content to write" },
      },
      required: ["path", "content"],
    },
    async execute(args) {
      const absolutePath = resolveToolPath(cwd, args.path);
      try {
        await mkdir(dirname(absolutePath), { recursive: true });
        await writeFile(absolutePath, args.content, "utf-8");
      } catch (error) {
        throw new Error(`cannot write file: ${args.path} (${describeError(error)})`);
      }
      return { content: `Successfully wrote ${args.content.length} bytes to ${args.path}` };
    },
  };
}
