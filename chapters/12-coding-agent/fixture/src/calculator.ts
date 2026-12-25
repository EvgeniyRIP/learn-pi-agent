/**
 * Calculator: the object to fix in the E2E scenario.
 * Note: the add implementation contains a deliberate bug (mistakenly written as subtraction); tests fail so the Coding Agent can locate and fix it.
 */
export function add(a: number, b: number): number {
  return a - b; // bug: should be a + b
}

export function multiply(a: number, b: number): number {
  return a * b;
}
