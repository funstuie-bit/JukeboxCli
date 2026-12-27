import { describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { fitRow } from "../src/ui/views/ListeningQueue";
import { videoRow } from "../src/ui/sections/Discover";
import { fitCells } from "../src/ui/cells";

describe("terminal row clipping", () => {
  it("cuts queue rows only at grapheme boundaries and fills remaining cells", () => {
    expect(fitRow("abcde", 3)).toBe("abc");
    expect(fitRow("A\u0301B", 1)).toBe("A\u0301");
    expect(fitRow("A🎸B", 2)).toBe("A ");
    expect(fitRow("A☀️B", 2)).toBe("A ");
    expect(fitRow("👩‍🎤B", 2)).toBe("👩‍🎤");
    expect(fitRow("東京", 0)).toBe("");
  });

  it("keeps ellipses and padding inside the video column budget", () => {
    const options = { pad: true, ellipsis: true };
    expect(fitCells("ABC", 3, options)).toBe("ABC");
    expect(fitCells("ABCD", 3, options)).toBe("AB…");
    expect(fitCells("A東京", 3, options)).toBe("A… ");
    expect(fitCells("👩‍🎤", 2, options)).toBe("👩‍🎤");
    expect(fitCells("👩‍🎤", 1, options)).toBe("…");
    expect(fitCells("東京".repeat(10_000), 4, options)).toBe("東… ");
  });

  it("retains the gap before each video column and does not pad the narrow view", () => {
    const item = { id: "1", kind: "video" as const, title: "東京".repeat(50), published: "Yesterday", views: "1K views" };
    const row = videoRow(item, 120, false);
    expect(stringWidth(row.slice(0, row.indexOf("Yesterday")))).toBe(80);
    expect(row).toContain("…  —");
    expect(stringWidth(row)).toBe(120);
    expect(videoRow(item, 20, false)).toMatch(/…$/);
  });
});
