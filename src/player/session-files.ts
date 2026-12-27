import { access } from "node:fs";
import type { Library } from "../library/library";
import type { Track } from "../library/types";
import { mapLimit } from "../util/map-limit";

function exists(file: string): Promise<boolean> {
  return new Promise(resolve => {
    try { access(file, error => resolve(!error)); }
    catch { resolve(false); } // Invalid path in a damaged index.
  });
}

/** Check the saved queue without blocking the UI on every filesystem lookup. */
export async function sessionFiles(
  ids: readonly string[],
  library: Pick<Library, "get">,
  check = exists,
): Promise<Map<string, Track>> {
  const found = new Map<string, Track>();
  // Scope lookup results to this startup. Playback keeps the original order,
  // duplicate occurrences, and stream fallback when a local file is missing.
  for (const id of ids) {
    const track = library.get(id);
    if (track) found.set(id, track);
  }
  await mapLimit([...found], 64, async ([id, track]) => {
    if (!await check(track.filePath)) found.delete(id);
  });
  return found;
}
