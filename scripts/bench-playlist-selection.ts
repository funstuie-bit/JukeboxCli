// node --import tsx scripts/bench-playlist-selection.ts
// Add --no-opt before --import for a constrained V8 run.
import assert from "node:assert/strict";
import { selectedPlaylists } from "../src/download/selected-playlists";
import type { SourcePlaylist } from "../src/sources/types";

// Original onSubmitLists lookup from Download.tsx at 505eaf6.
function original(lists: SourcePlaylist[], selectedIds: string[]) {
  return selectedIds
    .map((id) => lists.find((l) => l.id === id))
    .filter((l): l is SourcePlaylist => Boolean(l));
}

for (const size of [100, 500, 2_000, 5_000, 10_000]) {
  const lists = Array.from({ length: size }, (_, i) => ({
    id: "PL-" + (BigInt(i) * 12345678901n).toString(32).padStart(17, "0"),
    count: 10, title: "List " + i, url: "https://example.invalid/" + i,
  }));
  for (const selection of [lists, lists.slice(-1)]) {
    const ids = selection.map((list) => list.id);
    const times = new Map([[original, [] as number[]], [selectedPlaylists, [] as number[]]]);
    for (let run = 0; run < 6; run++) {
      for (const fn of run % 2 ? [original, selectedPlaylists] : [selectedPlaylists, original]) {
        const start = performance.now();
        const result = fn(lists, ids);
        const elapsed = performance.now() - start;
        if (run > 0) times.get(fn)!.push(elapsed);
        assert.equal(result.length, selection.length);
        assert.ok(result.every((item, i) => item === selection[i]));
      }
    }
    const median = (fn: typeof original) => times.get(fn)!.sort((a, b) => a - b)[2]!;
    console.log(`${ids.length} of ${size} playlists: ${median(original).toFixed(4)} → ${median(selectedPlaylists).toFixed(4)} ms`);
  }
}
