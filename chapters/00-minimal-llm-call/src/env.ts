/**
 * 本地运行环境：读取仓库根目录的 .env（若存在），并给 CLAUDE_MODEL 一个默认值。
 * llm.ts 首先 import 本文件，因此所有章节的 demo 都共用这一处配置。
 * 已在 shell 中设置的环境变量优先，不会被 .env 覆盖。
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
