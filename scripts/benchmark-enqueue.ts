// From the checkout to measure: node --import tsx scripts/benchmark-enqueue.ts
// Add --no-opt to stress CPU throughput. Requires no network, media or tools.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Library } from "../src/library/library";

const profile = mkdtempSync(join(tmpdir(), "jukeboxcli-enqueue-"));
process.env.JUKEBOXCLI_HOME = profile;
process.once("exit", () => rmSync(profile, { recursive: true, force: true }));
// Resolve from cwd so the same script can also measure the base checkout.
const { DownloadQueue } = await import(join(process.cwd(), "src/download/queue.ts")) as typeof import("../src/download/queue");
const { defaultConfig } = await import(join(process.cwd(), "src/config/config.ts")) as typeof import("../src/config/config");
const library = { has: () => false, all: () => [] } as unknown as Library;
// Keep the three download slots occupied behind the first-run tools gate.
// This isolates synchronous queue work and no child processes can start.
const wait = () => new Promise<void>(() => {});

function run(playlists: number, size: number) {
  const batches = Array.from({ length: playlists }, (_, p) =>
    Array.from({ length: size }, (_, i) => ({
      source: "youtube" as const,
      sourceLabel: "YouTube",
      track: {
        id: `id-${p}-${i}`, title: `Fixture ${p} / song ${i}`, artist: `Artist ${i % 20}`,
        playlistTitle: `Playlist ${p}`, downloadUrl: "https://example.invalid/fixture",
      },
    })));
  const queue = new DownloadQueue(defaultConfig, library, 3, wait);
  let added = 0;
  const start = performance.now();
  for (const batch of batches) added += queue.enqueue(batch).added;
  const elapsed = performance.now() - start;
  assert.equal(added, playlists * size);
  assert.equal(queue.stats().downloading, 3);
  assert.equal(queue.stats().pending, added - 3);
  return elapsed;
}

run(10, 100);
for (const [playlists, size] of [[1, 100], [1, 10_000], [100, 100], [200, 50]] as const) {
  const times = Array.from({ length: 5 }, () => run(playlists, size)).sort((a, b) => a - b);
  console.log(`${playlists} × ${size} tracks: ${times[2]!.toFixed(2)} ms median (${times.map(t => t.toFixed(2)).join(", ")})`);
}
