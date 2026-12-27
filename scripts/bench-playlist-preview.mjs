// From each checkout, run node --import tsx /path/to/scripts/bench-playlist-preview.mjs
// Use --no-opt before --import to approximate slower JS execution.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const root = process.env.JUKEBOXCLI_HOME = await fs.mkdtemp(join(tmpdir(), "jukeboxcli-preview-"));
const stat = fs.stat;
try {
  const { readPlaylist, writePlaylist } = await import(pathToFileURL(join(process.cwd(), "src/library/portable-playlist.ts")));
  const list = Array.from({ length: 100_000 }, (_, i) => ({
    id: "local:" + i, source: "local", sourceTrackId: String(i), title: "Fixture " + i,
    addedAt: "2026-01-01", filePath: join(root, i + ".flac"),
  }));
  // Only local playlist entries need a file. Stream previews never access media.
  for (let i = 0; i < 10_000; i += 100) {
    await Promise.all(list.slice(i, i + 100).map(t => fs.writeFile(t.filePath, "")));
  }
  const streams = Array.from({ length: 50 }, (_, i) => "https://example.invalid/channel/" + i);

  async function bench(name, count, { remote = false, lag = 0, cap = Infinity, drop = false } = {}) {
    const tracks = list.slice(0, count);
    const file = join(root, name + ".m3u");
    if (remote) await fs.writeFile(file, "#EXTM3U\n" + streams.join("\n"));
    else await writePlaylist(file, tracks, root);

    let calls = 0, active = 0, peak = 0;
    const waiting = [];
    // The delay is injected in JS. A cap of four models a saturated default
    // worker pool where the stat itself occupies a worker for that time.
    fs.stat = async (...args) => {
      const index = calls++;
      if (active >= cap) await new Promise(resolve => waiting.push(resolve));
      peak = Math.max(peak, ++active);
      try {
        if (lag) await delay(lag);
        if (drop && index >= count / 2) throw Object.assign(new Error("offline"), { code: "EIO" });
        return await stat(...args);
      } finally {
        active--;
        waiting.shift()?.();
      }
    };
    const elapsed = [];
    const runs = lag ? 3 : 7;
    for (let i = 0; i < runs; i++) {
      calls = 0;
      const start = performance.now();
      const preview = await readPlaylist(file, tracks, root);
      elapsed.push(performance.now() - start);
      assert.equal(calls, remote ? 0 : count);
      assert.equal(preview.invalid, 0);
      assert.equal(preview.missing, drop ? count / 2 : 0);
      if (remote) assert.deepEqual(preview.tracks.map(t => t.streamUrl), streams);
      else {
        assert.equal(preview.tracks.length, count - preview.missing);
        preview.tracks.forEach((track, i) => assert.equal(track, tracks[i]));
      }
    }
    fs.stat = stat;
    elapsed.sort((a, b) => a - b);
    console.log(name, { calls, peak, runs, medianMs: +elapsed[Math.floor(runs / 2)].toFixed(3) });
  }

  await bench("50-streams-100k-library", 100_000, { remote: true });
  await bench("50-streams-10k-library", 10_000, { remote: true });
  await bench("20-local", 20);
  await bench("10k-local", 10_000);
  await bench("500-4ms", 500, { lag: 4 });
  await bench("500-4ms-drop", 500, { lag: 4, drop: true });
  await bench("500-4ms-pool4", 500, { lag: 4, cap: 4 });
} finally {
  fs.stat = stat;
  await fs.rm(root, { recursive: true, force: true });
}
