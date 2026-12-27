// Run from either checkout with node --import tsx /path/to/scripts/bench-session-restore.mjs
import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const home = process.env.JUKEBOXCLI_HOME = await fs.mkdtemp(join(tmpdir(), "jukebox-restore-"));
const from = file => join(process.cwd(), "src", file);
const { Playback } = await import(from("player/playback.ts"));
const { Library } = await import(from("library/library.ts"));
const helper = from("player/session-files.ts");
const sessionFiles = existsSync(helper) && (await import(helper)).sessionFiles;
const median = values => +values.sort((a,b) => a-b)[Math.floor(values.length / 2)].toFixed(3);
const block = new Int32Array(new SharedArrayBuffer(4));
const library = Library.empty();
const tracks = Array.from({ length: 10000 }, (_, i) => ({
  id: "local:" + i, source: "local", title: "Test " + i, sourceTrackId: String(i),
  addedAt: new Date(0).toISOString(), filePath: join(home, i + ".flac"),
}));

async function run(count, delay = 0, workers = 64, drop = false) {
  const queue = new Playback(null);
  const list = tracks.slice(0, count);
  queue.enqueueMany(list);
  const session = { ...queue.session(), index: 1, position: 46 };
  const times = [], stalls = [];
  for (let i = 0; i < (delay ? 3 : 7); i++) {
    const p = new Playback(null);
    let active = 0, calls = 0;
    const waiting = [];
    async function delayedCheck(file) {
      const index = calls++;
      if (active >= workers) await new Promise(resolve => waiting.push(resolve));
      active++;
      await sleep(delay);
      active--;
      waiting.shift()?.();
      if (drop && index >= count/2) return false;
      return fs.access(file).then(() => true, () => false);
    }
    const start = performance.now();
    const tick = sleep(0).then(() => performance.now() - start);
    if (sessionFiles) {
      const found = await sessionFiles(session.ids, library, delay ? delayedCheck : undefined);
      await p.restoreSession(session, id => found.get(id));
    } else {
      await p.restoreSession(session, id => {
        const t = library.get(id);
        if (delay) Atomics.wait(block, 0, 0, delay);
        if (drop && calls++ >= count/2) return;
        return t && existsSync(t.filePath) ? t : undefined;
      });
    }
    times.push(performance.now() - start);
    stalls.push(await tick);
    const state = p.getState();
    assert.deepEqual(state.list, drop ? list.slice(0, count/2) : list);
    assert.equal(state.track, list[1]);
    assert.equal(state.paused, true);
    assert.equal(state.position, 46);
  }
  console.log({ count, delay, workers, drop, wallMs: median(times), firstTimerMs: median(stalls) });
}

try {
  for (let i = 0; i < tracks.length; i += 100) {
    await Promise.all(tracks.slice(i, i + 100).map(t => fs.writeFile(t.filePath, "")));
  }
  await library.upsertMany(tracks);
  library.flushSync();
  await run(20);
  await run(10000);
  await run(500, 4, 4);
  await run(500, 4, 4, true);
  await run(500, 4);
} finally {
  await fs.rm(home, { recursive: true, force: true });
}
