// In either checkout, run node --import tsx /path/to/scripts/bench-download-controls.ts.
// All tracks are synthetic. No network requests or subprocesses are started.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "jukebox-controls-"));
process.env.JUKEBOXCLI_HOME = dir;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const { DownloadQueue } = await import(join(process.cwd(), "src/download/queue.ts")) as typeof import("../src/download/queue");
const { Library } = await import(join(process.cwd(), "src/library/library.ts")) as typeof import("../src/library/library");
const { defaultConfig } = await import(join(process.cwd(), "src/config/config.ts")) as typeof import("../src/config/config");

function run(size: number, observeDone: boolean) {
  // Leave one slot waiting for tools while the other tracks are pending.
  const q = new DownloadQueue(defaultConfig, Library.empty(), 1, () => new Promise<void>(() => {}));
  q.enqueue(Array.from({ length: size }, (_, i) => ({
    source: "youtube" as const, sourceLabel: "YouTube",
    track: { id: String(i), title: "Song " + i, downloadUrl: "https://example.invalid/" + i },
  })));
  let updates = 0;
  q.on("update", () => {
    updates++;
    if (observeDone) void q.doneCount;
  });
  const pause = performance.now();
  q.pauseAll();
  const pauseMs = performance.now() - pause;
  const pauseUpdates = updates;
  assert.equal(q.stats().paused, size - 1);
  updates = 0;
  const resume = performance.now();
  q.resumeAll();
  const resumeMs = performance.now() - resume;
  assert.equal(q.stats().pending, size - 1);
  assert.equal(q.stats().downloading, 1);
  return { pauseMs, resumeMs, pauseUpdates, resumeUpdates: updates };
}

const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!.toFixed(3);
for (const observeDone of [false, true]) {
  run(100, observeDone);
  for (const size of [100, 1000, 10000]) {
    const results = Array.from({ length: 5 }, () => run(size, observeDone));
    console.log({ size, observeDone,
      pauseMs: median(results.map(r => r.pauseMs)), resumeMs: median(results.map(r => r.resumeMs)),
      pauseUpdates: results[0]!.pauseUpdates, resumeUpdates: results[0]!.resumeUpdates });
  }
}
