import { describe, it, expect } from "vitest";
import { wrapStep } from "../src/ui/move";

describe("wrapStep", () => {
  it.each([
    ["steps forward", 1, 1, 5, 2],
    ["steps backward", 3, -1, 5, 2],
    ["wraps to the bottom", 0, -1, 5, 4],
    ["wraps to the top", 4, 1, 5, 0],
    ["stays on one row moving forward", 0, 1, 1, 0],
    ["stays on one row moving backward", 0, -1, 1, 0],
    ["returns zero moving forward on empty", 0, 1, 0, 0],
    ["returns zero moving backward on empty", 3, -1, 0, 0],
  ] as const)("%s", (_, index, step, count, expected) => {
    expect(wrapStep(index, step, count)).toBe(expected);
  });
});
