/**
 * Teaching extension: a set of dangerous tools (the demo target intercepted by guard).
 * delete_file: deletes a single file (a temporary file for the demo); it does not run when guard's tool_call intercepts it.
 * Note: it deletes only a single file, never recursively; after guard intercepts, execute is never triggered at all.
 */
import { rm } from "node:fs/promises";
import type { ExtensionAPI } from "../src/extension-api.ts";

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "delete_file",
    description: "Delete the given file (dangerous operation, blocked by guard)",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Path of the file to delete" } },
      required: ["path"],
    },
    async execute(args) {
      const path = String(args.path);
      await rm(path, { force: true });
      return { content: `Deleted ${path}` };
    },
  });
}
