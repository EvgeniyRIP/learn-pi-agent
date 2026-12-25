/**
 * A minimal teaching bash tool (the interception target of the Chapter 11 case studies; the full product tool set is in Chapter 12).
 *
 * Design point: the bash tool itself is **unguarded** (it runs arbitrary commands). That is exactly the teaching point:
 * permission policy does not live in the tool but in extensions (permission-gate / plan-mode intercept before execute).
 * Dangerous commands (rm -rf, etc.) are never actually executed in this course: the demo/tests only send safe commands, and dangerous ones are always intercepted.
 */
import { execFileSync } from "node:child_process";
import type { Tool } from "../../00-minimal-llm-call/src/index.ts";

/** Creates the bash tool (a minimal teaching version of Pi harness/tools/bash.ts; Chapter 12 builds the full version). */
export function createBashTool(): Tool<{ command: string }> {
  return {
    name: "bash",
    description: "Run a shell command",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "Command to run" } },
      required: ["command"],
    },
    async execute(args) {
      const stdout = execFileSync("/bin/sh", ["-c", args.command], { encoding: "utf-8", timeout: 5000 });
      return { content: stdout.trim() || "(no output)" };
    },
  };
}
