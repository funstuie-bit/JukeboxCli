/**
 * Run with node --import tsx scripts/bench-library.ts [tracks] [latencyMs] [runs].
 * Run the same script from another checkout to compare the code in that cwd.
 * Latency is a timer per readdir/access, not a measurement of a physical NAS.
 */
import assert from "node:assert/strict";
import { promises as fs, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const n = Number(process.argv[2] ?? 10000);
const latency = Number(process.argv[3] ?? 0);
const runs = Number(process.argv[4] ?? 5);
assert(Number.isSafeInteger(n) && n > 0 && n <= 100000);
assert(Number.isFinite(latency) && latency >= 0);
assert(Number.isSafeInteger(runs) && runs > 0 && runs % 2 === 1);

const profile = await fs.mkdtemp(path.join(os.tmpdir(), "jukebox-library-"));
process.env.JUKEBOXCLI_HOME = profile;
const root = path.join(profile, "music");
const { readdir, access } = fs;
try {
  const source = (name: string) => pathToFileURL(path.resolve("src/library", name)).href;
  const { Library }: typeof import("../src/library/library") = await import(source("library.ts"));
  const { reconcileLibrary }: typeof import("../src/library/reconcile") = await import(source("reconcile.ts"));
  const library = await Library.load();
  await library.upsertMany(Array.from({ length: n }, (_, i) => {
    const artist = `Artist ${Math.floor(i / 240)}`;
    const album = `Album ${Math.floor(i / 20)}`;
    const dir = path.join(root, artist, album);
    if (i % 20 === 0) mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `Track ${i}.flac`);
    writeFileSync(filePath, "audio");
    return { id: `local:${i}`, title: `Track ${i}`, artist, album, source: "local" as const,
      sourceTrackId: String(i), filePath, fileSize: 5, addedAt: new Date(i * 1000).toISOString() };
  }));
  library.flushSync();
  let reads = 0, checks = 0;
  fs.readdir = (async (...args: Parameters<typeof readdir>) => {
    reads++;
    if (latency) await sleep(latency);
    return readdir(...args);
  }) as typeof readdir;
  fs.access = async (...args) => {
    checks++;
    if (latency) await sleep(latency);
    return access(...args);
  };

  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const db = await Library.load();
    assert.equal(db.all().length, n); // warm the sorted index, as boot migration does
    reads = checks = 0;
    const start = performance.now();
    const result = await reconcileLibrary(db, new Map(), root);
    times.push(Number((performance.now() - start).toFixed(2)));
    assert.equal(db.getVersion(), 0);
    assert(Object.values(result).every(value => value === 0));
  }
  const medianMs = [...times].sort((a, b) => a - b)[Math.floor(runs / 2)];
  console.log({ node: process.version, tracks: n, latency, reads, checks, times, medianMs });
} finally {
  fs.readdir = readdir;
  fs.access = access;
  await fs.rm(profile, { recursive: true, force: true });
}
