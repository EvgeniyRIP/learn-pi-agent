/**
 * The minimal extension points of Chapter 09: letting capabilities enter the Harness as data.
 *
 * 1. **Skill** (Pi harness/types.ts L46-56): name/description/content/filePath.
 *    content exists only in the skill file; the system prompt lists only the catalog (name/description/location),
 *    and once the model matches a description it reads the file on demand with the read tool (the mechanism of Pi system-prompt.ts L3-25).
 * 2. **formatSkillsForSystemPrompt** (Pi harness/system-prompt.ts): the catalog block.
 *    Teaching simplification: attribute format `<skill name=… location=…>` (Pi uses child elements), no XML escaping.
 * 3. **readSkillContent / loadSkillFromFile** (Pi harness/skills.ts L50-76): reads the skill file on demand.
 *    Teaching simplification: reads the file directly, with no directory scanning/frontmatter/ignore parsing.
 * 4. **formatSkillInvocation** (Pi harness/skills.ts L38-41): the full skill block injected after reading.
 * 5. **addedToolNames** (Pi types.ts L368-369 + the ToolResultMessage comment): tool results bring in new tools
 *    (paired with the loadTools hook from the 00 base and the dynamic merge on the loop side).
 *
 * Together with the uiOnly message filtering from the 00 base (Pi comment example: Filter out UI-only messages),
 * Chapter 09 covers three forms of extension: message model extension, prompt extension, and tool set extension.
 */
import { readFileSync } from "node:fs";
import type { Tool } from "../../00-minimal-llm-call/src/index.ts";

/** Skill: a teaching subset of Pi's `Skill` (harness/types.ts L46-56) (4 fields; disableModelInvocation is not taught). */
export interface Skill {
  /** Stable skill name (used in the model-visible list). */
  name: string;
  /** A short description of when to use the skill (the model uses it to decide whether to read the file). */
  description: string;
  /** Full skill instructions (loaded from the skill file; not injected into the system prompt). */
  content: string;
  /** Skill file location: the location in the catalog block, which the model uses to read it (Pi filePath). */
  filePath: string;
}

/**
 * Skills → the system prompt catalog block (Pi `formatSkillsForSystemPrompt`, system-prompt.ts L3-25).
 * Mechanism aligned with Pi: lists only name/description/location, content stays in the skill file,
 * and the model reads it on demand once it matches a description (Pi L9 instruction: Read the full skill file when the task matches its description).
 * Teaching simplification: attribute format (Pi uses child elements), no XML escaping.
 */
export function formatSkillsForSystemPrompt(skills: Skill[]): string {
  if (skills.length === 0) {
    return "";
  }
  const lines = [
    "The following skills provide specialized instructions for specific tasks. When a task matches a skill's description, first read the corresponding skill file (location) and follow the full instructions in it.",
    "",
    "<available_skills>",
  ];
  for (const skill of skills) {
    lines.push(`  <skill name="${skill.name}" location="${skill.filePath}">`);
    lines.push(`    <description>${skill.description}</description>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

/** Read a skill file on demand (Pi: skills are files that the model reads with a tool once it matches a description; the teaching version reads the file directly). */
export function readSkillContent(filePath: string): string {
  return readFileSync(filePath, "utf-8");
}

/**
 * Load a skill from a skill file: content = the file body (a minimal version of Pi `loadSkills`;
 * file discovery details such as directory scanning/SKILL.md/frontmatter/ignore are not taught).
 */
export function loadSkillFromFile(filePath: string, name: string, description: string): Skill {
  return { name, description, content: readSkillContent(filePath), filePath };
}

/** Skill invocation block (Pi `formatSkillInvocation`, skills.ts L38-41): the full instruction format injected after reading.
 * Aligned with Pi: additionalInstructions is checked for truthiness (passing "" appends nothing, skills.ts L40);
 * Trimmed: Pi's block includes a references hint line (L39 References are relative to...); the course does not resolve relative references. */
export function formatSkillInvocation(skill: Skill, additionalInstructions?: string): string {
  const block = `<skill name="${skill.name}" location="${skill.filePath}">\n${skill.content}\n</skill>`;
  return additionalInstructions ? `${block}\n\n${additionalInstructions}` : block;
}

/** Simple tool registry: used by loadTools hook implementations (name → Tool). */
export function createToolRegistry(initial: Tool[]): { find: (name: string) => Tool | undefined; load: (names: string[]) => Tool[] } {
  const tools = new Map(initial.map((t) => [t.name, t]));
  return {
    find: (name) => tools.get(name),
    load: (names) => names.map((name) => tools.get(name)).filter((t): t is Tool => t !== undefined),
  };
}
