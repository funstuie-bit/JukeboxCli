import { expect, it } from "vitest";
import { ansiToSvg } from "../scripts/ansi-to-svg";

it("clips complete graphemes and places the next run after a wide character", () => {
  const svg = ansiToSvg("界\x1b[31mXYZ\n\x1b[0m12界", { cols: 3 });
  expect(svg).toContain('x="51.2"');
  expect(svg).toContain(">X</text>");
  expect(svg).toContain(">12</text>");
  expect(svg).not.toContain("XYZ");
});

it("honours inverse foregrounds and full backgrounds for vertical rules", () => {
  const svg = ansiToSvg("\x1b[38;2;255;0;0;48;2;0;255;0;7m│\x1b[1mX", { cols: 2 });
  expect(svg).toContain('width="9.6" height="22" fill="#ff0000"');
  expect(svg).toContain('width="1.4" height="22" fill="#00ff00"');
  expect(svg).toMatch(/fill="#00ff00"[^>]*>X<\/text>/);
});
