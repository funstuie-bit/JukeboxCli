/**
 * Reduce whatever the user pasted to a bare handle. Accepts a plain handle
 * ("lumen"), an "@handle", or a full/partial URL ("soundcloud.com/lumen/likes",
 * "https://www.youtube.com/@NASA") and returns just "lumen" / "NASA".
 */
export function normalizeHandle(input: string): string {
  let s = input.trim();
  // If a URL (or host/path) was pasted, take the first path segment.
  const m = s.match(/^(?:https?:\/\/)?[^/\s]*\/(@?[^/?#\s]+)/i);
  if (m?.[1]) {
    try {
      const decoded = decodeURIComponent(m[1]);
      if (!/[/\\\x00-\x1f\x7f]/.test(decoded)) s = decoded;
    } catch {
      // Keep raw segment if malformed; callers validating URLs reject it via detectInput.
    }
  }
  return s.replace(/^@/, "").trim().normalize("NFC");
}

/**
 * The canonical owner key for a handle: normalized and lowercased, so
 * "Lumen", "@lumen", and "soundcloud.com/lumen" all map to one collection.
 * Used for folder names, dedupe, and library grouping (never for URLs, which
 * keep the handle's original casing).
 */
export function ownerFromHandle(input: string): string {
  return normalizeHandle(input).toLowerCase();
}
