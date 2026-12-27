import stringWidth from "string-width";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Fit plain, cleaned text to terminal cells without splitting a grapheme. */
export function fitCells(text: string, width: number, options: { ellipsis?: boolean; pad?: boolean }): string {
  if (width <= 0) return "";
  const { ellipsis, pad } = options;
  // Look one character past the cut so a combining mark cannot be stranded.
  if (text.length > width && /^[\x20-\x7e]+$/.test(text.slice(0, width + 1))) {
    return ellipsis ? text.slice(0, width - 1) + "…" : text.slice(0, width);
  }
  // Measure ordinary labels once. Skip the full scan on very long metadata.
  if (text.length <= 2 * width) {
    const cells = stringWidth(text);
    if (cells <= width) return pad ? text + " ".repeat(width - cells) : text;
  }

  // Track the last boundary that leaves room for an ellipsis, but only
  // emit it if the text really overflows (a long string may be zero-width).
  const budget = ellipsis ? width - 1 : width;
  let cells = 0;
  let end = 0;
  let used = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    cells += stringWidth(segment);
    if (cells > width) {
      const value = text.slice(0, end) + (ellipsis ? "…" : "");
      return pad ? value + " ".repeat(budget - used) : value;
    }
    if (cells <= budget) {
      end = index + segment.length;
      used = cells;
    }
  }
  return pad ? text + " ".repeat(width - cells) : text;
}
