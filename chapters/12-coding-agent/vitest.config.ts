/**
 * Chapter 12 vitest config: run only the test/ directory and exclude fixture/.
 * fixture is the temporary E2E project; its tests/calculator.test.ts is a script-style assertion run by the product bash tool
 * (npm test), not a vitest case (and while it contains the bug it is supposed to fail).
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
  },
});
