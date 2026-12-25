/**
 * Teaching extension: guard interception (the Intercept capability).
 * Subscribes to the tool_call event and blocks dangerous tools (delete_file) outright (a minimal version of Pi's permission-gate;
 * the full case study is in Chapter 11, Extension Composition).
 */
import type { ExtensionAPI } from "../src/extension-api.ts";

export default function (pi: ExtensionAPI): void {
  pi.on("tool_call", async (event) => {
    if (event.toolCall.name === "delete_file") {
      return { block: true, reason: "guard extension: file deletion forbidden (dangerous operation)" };
    }
    return undefined;
  });
}
