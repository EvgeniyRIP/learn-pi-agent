/**
 * Chapter 10 core: the extension loader (a teaching subset of Pi loader.ts).
 *
 * Pi's discovery logic (loader.ts): resolveExtensionEntries checks the pi.extensions field in package.json
 * or an index.ts entry (around L758), and loadExtensions (L648) dynamically imports each file; the default export is the extension factory.
 * Teaching simplification: every .ts/.js file in the directory is an extension entry (package.json field discovery is not covered).
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionFactory } from "./extension-api.ts";

/** Loads all extension factories from a directory (a simplified teaching version of Pi loadExtensions L648).
 *
 * Failure isolation (a teaching version of Pi collecting errors per path and continuing to load, loader.ts L566-588):
 * a single file failing to import / a default export that is not a function only warns + skips, without killing the other extensions.
 * Failure isolation during factory execution lives in runner.load's staging registry (commit/discard).
 */
export async function loadExtensionsFromDir(dir: string): Promise<ExtensionFactory[]> {
  const factories: ExtensionFactory[] = [];
  const entries = readdirSync(dir).sort();
  for (const name of entries) {
    if (!name.endsWith(".ts") && !name.endsWith(".js")) continue;
    try {
      const mod = await import(pathToFileURL(join(dir, name)).href);
      const factory = mod.default as unknown;
      if (typeof factory === "function") {
        factories.push(factory as ExtensionFactory);
      } else {
        // Pi reports a loader error for a non-function default export (loader.ts L578-580); the teaching version skips + warns
        console.warn(`extension file ${name}: default export is not a function, skipped`);
      }
    } catch (error) {
      console.warn(`extension file ${name} failed to load, skipped:`, error instanceof Error ? error.message : String(error));
    }
  }
  return factories;
}
