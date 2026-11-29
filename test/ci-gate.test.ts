import { expect, it } from "vitest";

// Deliberately failing, to check that a red test blocks the deploy (#5). Reverted next.
it("blocks the deploy", () => {
  expect(1).toBe(2);
});
