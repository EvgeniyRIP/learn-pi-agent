/**
 * Site sync script: copies each chapter README into a site page.
 *
 * Anti-drift design: site pages are not hand-maintained copies; they are regenerated before every docs:dev / docs:build.
 * It handles the following:
 * 1. Copy: chapters/<dir>/README.md → website/chapters/
 * 2. Frontmatter: title is taken from the H1, description from the first paragraph (SEO)
 *
 * Chapter READMEs refer to each other only as plain text "Chapter NN", never as relative repo links,
 * so syncing is a purely mechanical copy with no link rewriting.
 * 3. Canonical: injects a canonical URL into every chapter page (SEO, avoids duplicate-content penalties)
 * 4. Russian version: chapters/<dir>/README.ru.md → website/ru/chapters/ (skipped if missing)
 */
import { existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SITE_URL = "https://yiz-hhh.github.io/learn-pi-agent";
const OUT_DIR = join(ROOT, "website", "chapters");

let copied = 0;
const chapterDirs = readdirSync(join(ROOT, "chapters"), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();
mkdirSync(OUT_DIR, { recursive: true });
const currentPages = new Set(chapterDirs.map((name) => `${name}.md`));
for (const file of readdirSync(OUT_DIR)) {
  if (file.endsWith(".md") && !currentPages.has(file)) {
    unlinkSync(join(OUT_DIR, file));
    console.log(`removed stale page: website/chapters/${file}`);
  }
}
for (const name of chapterDirs) {
  const readmePath = join(ROOT, "chapters", name, "README.md");
  const raw = readFileSync(readmePath, "utf-8"); // every chapter directory must have a README; a missing file fails loudly (no silently dropped pages)
  const outFile = join(OUT_DIR, `${name}.md`);
  writeFileSync(outFile, buildPage(raw, `${SITE_URL}/chapters/${name}`), "utf-8");
  copied++;
  console.log(`synced: chapters/${name}/README.md → website/chapters/${name}.md`);
}
console.log(`\ndone: ${copied} page(s) synced to website/chapters/`);

// Russian version (README.ru.md → website/ru/chapters/)
const RU_OUT_DIR = join(ROOT, "website", "ru", "chapters");
mkdirSync(RU_OUT_DIR, { recursive: true });
for (const file of readdirSync(RU_OUT_DIR)) {
  if (file.endsWith(".md") && !currentPages.has(file)) unlinkSync(join(RU_OUT_DIR, file));
}
let copiedRu = 0;
for (const name of chapterDirs) {
  const readmePath = join(ROOT, "chapters", name, "README.ru.md");
  if (!existsSync(readmePath)) {
    console.warn(`skipped (no Russian version): chapters/${name}/README.ru.md`);
    continue;
  }
  const raw = readFileSync(readmePath, "utf-8");
  writeFileSync(join(RU_OUT_DIR, `${name}.md`), buildPage(raw, `${SITE_URL}/ru/chapters/${name}`), "utf-8");
  copiedRu++;
}
console.log(`done: ${copiedRu} Russian page(s) synced to website/ru/chapters/`);

/** Assembles a page: frontmatter (YAML-safe quoting, including the canonical head) + body. */
function buildPage(raw, canonical) {
  const { title, description } = extractFrontmatter(raw);
  // YAML-safe quoting: JSON string syntax is compatible with YAML double-quoted strings (escapes \n \t, etc.)
  const yamlString = (value) => JSON.stringify(value);
  const head = [["link", { rel: "canonical", href: canonical }]];
  const frontmatter = [
    "---",
    title ? `title: ${yamlString(title)}` : undefined,
    description ? `description: ${yamlString(description)}` : undefined,
    `head: ${yamlString(head)}`,
    "---",
    "",
  ]
    .filter((line) => line !== undefined)
    .join("\n");
  return `${frontmatter}${raw}`;
}

function extractFrontmatter(text) {
  const titleMatch = text.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1].trim() : undefined;
  const firstParagraph = text
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#") && !line.startsWith(">"))
    .find((line) => line.trim().length > 10);
  const description = firstParagraph ? firstParagraph.replace(/[*`]/g, "").trim().slice(0, 150) : undefined;
  return { title, description };
}
