// Run from each checkout with node --import tsx /path/to/scripts/bench-session.mjs.
// Each flush substitutes for the one-second timer. Data stays in a disposable profile.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const profile = mkdtempSync(join(tmpdir(), "jukeboxcli-session-"));
process.env.JUKEBOXCLI_HOME = profile;
const { Playback } = await import(join(process.cwd(), "src/player/playback.ts"));
const { persistListeningSession, readSession } = await import(join(process.cwd(), "src/player/session.ts"));

// Pass 125 saves to include two periodic full snapshots during steady playback.
const saves = Number(process.argv[2] ?? 25);
assert(Number.isSafeInteger(saves) && saves > 0);

function median(samples) {
  return samples.slice().sort((a, b) => a - b)[Math.floor(samples.length / 2)];
}

async function measure(n) {
  const file = join(profile, n + ".json");
  const player = new Playback(null);
  player.enqueueMany(Array.from({ length: n }, (_, i) => ({
    id: "stream:video:" + i, source: "youtube", sourceTrackId: "vid" + i, kind: "stream",
    title: "Fixture track " + i, artist: "Fixture artist " + (i % 10), album: "Fixture album " + (i % 100),
    streamUrl: "https://example.org/watch?v=" + i, thumbnailUrl: "https://example.org/art/" + i + ".jpg",
    durationSec: 260, addedAt: "2026-11-12T00:00:00.000Z",
  })));
  await player.restoreSession({ ...player.session(), index: 0 }, () => undefined);
  const saver = persistListeningSession(player, file);
  const times = [], heapDeltas = [];
  const inodes = new Map();
  let bytes = 0;
  for (let position = 1; position <= saves; position++) {
    player.getState().position = position;
    player.emit("state", player.getState());
    const before = process.memoryUsage().heapUsed;
    const start = performance.now();
    saver.flush();
    times.push(performance.now() - start);
    heapDeltas.push(process.memoryUsage().heapUsed - before);
    assert.equal(saver.error, null);
    // Atomic rename replaces the inode. Count only newly written JSON payloads.
    for (const candidate of [file, file + ".progress"]) {
      const stat = statSync(candidate, { throwIfNoEntry: false });
      if (stat && stat.ino !== inodes.get(candidate)) {
        bytes += stat.size;
        inodes.set(candidate, stat.ino);
      }
    }
  }
  assert.deepEqual(readSession(file), player.session());
  saver.close();
  assert.deepEqual(readSession(file), player.session());
  console.log({ tracks: n, saves, medianMs: median(times), totalMs: times.reduce((a, b) => a + b, 0),
    bytes, medianHeapDelta: median(heapDeltas) });
}

try {
  for (const n of [10, 1000, 10_000]) await measure(n);
} finally {
  rmSync(profile, { recursive: true, force: true });
}
