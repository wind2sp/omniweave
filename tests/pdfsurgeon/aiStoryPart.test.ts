// 2027-01-01: one line on the page can be several text objects in Illustrator ("M" and a phone number side by side).
import { describe, expect, it } from "vitest";
import { storyPart } from "../../src/io/pdfsurgeon/aiPrivate";
import { rgbToCmyk } from "../../src/io/pdfsurgeon/cmyk";

describe("a line of several Illustrator text objects", () => {
  const texts = ["M\r", "010.1234.5678\r", "E \r", "a@b.com\r"];
  it("finds the object that holds the change", () => {
    expect(storyPart("M 010.1234.5678", "M 010.1234.9999", texts)).toEqual({ from: "010.1234.5678", to: "010.1234.9999" });
    expect(storyPart("E a@b.com", "E a@bc.com", texts)).toEqual({ from: "a@b.com", to: "a@bc.com" });
  });
  it("gives up when the change reaches two objects, or a part is no whole object", () => {
    expect(storyPart("M 010.1234.5678", "T 010.1234.9999", texts)).toBeNull();
    expect(storyPart("X 010.1234.5678", "X 010.1234.9999", texts)).toBeNull();
    expect(storyPart("M 010.1234.5678", "M ", texts)).toBeNull();
  });
});

it("a pure red is written without black ink", () => expect(rgbToCmyk([1, 0, 0]).map((v) => Math.round(v * 100))).toEqual([0, 100, 100, 0]));
