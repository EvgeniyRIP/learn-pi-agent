/**
 * Local runtime environment: reads the .env in the repository root (if present) and gives CLAUDE_MODEL a default value.
 * llm.ts imports this file first, so the demos of all chapters share this single configuration.
 * Environment variables already set in the shell take precedence and are not overridden by .env.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const envPath = fileURLToPath(new URL("../../../.env", import.meta.url));

if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
    }
  }
}

process.env.CLAUDE_MODEL ??= "claude-haiku-5-5";
