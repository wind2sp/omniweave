import { describe, expect, it } from "vitest";
import { keepRatio } from "../src/ui/shell/AspectRow";

// W ⛓ H in the right panel: with the chain on, the other side keeps the old pair's ratio
describe("keepRatio", () => {
  it("scales the other side by the same factor", () => {
    expect(keepRatio(221, 442, 402)).toBeCloseTo(201, 5);
    expect(keepRatio(900, 1200, 400, 16, 16384, 1)).toBe(300);
  });
  it("rounds to the field's step and stays inside its range", () => {
    expect(keepRatio(100, 300, 100)).toBeCloseTo(33.3, 5);
    expect(keepRatio(100, 300, 100, 16, 16384, 1)).toBe(33);
    expect(keepRatio(20, 1000, 300, 16, 16384, 1)).toBe(16);
    expect(keepRatio(16000, 1000, 3000, 16, 16384, 1)).toBe(16384);
  });
  it("a zero side leaves the other at the same value", () => {
    expect(keepRatio(50, 0, 10)).toBe(50);
  });
});
