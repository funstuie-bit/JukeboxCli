import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Playback } from "../src/player/playback";
import { SavedPlaylistsStore, WatchLaterStore } from "../src/player/saved-lists";
import { MAX_SESSION_TRACKS, persistListeningSession, readSession } from "../src/player/session";
import { trackFromUrl } from "../src/player/url";

const file = join(process.env.JUKEBOXCLI_HOME!, "fixture.json");
const track = trackFromUrl("https://example.invalid/audio");

it("restores only local IDs in v1 and never resolves inherited stream keys in v2", async () => {
  for (const version of [1, 2] as const) {
    const player = new Playback(null);
    writeFileSync(file, JSON.stringify({ ...player.session(), version, ids: ["constructor", track.id],
      order: [1, 0], index: 0, streams: version === 1 ? { [track.id]: { title: "invalid" } } : {} }));
    const session = readSession(file)!;
    expect(session.version).toBe(version);
    if (version === 1) expect(session.streams).toBeUndefined();
    await player.restoreSession(session, () => undefined);
    expect(player.getState().list).toEqual([]);
  }
});

it("drops invalid embedded metadata from both saved stores while retaining local lookup IDs", async () => {
  const entries = [{ id: "wrong" }, { artist: 5 }, { durationSec: -1 }, { thumbnailUrl: "file:///bad" }, {}]
    .map(patch => ({ id: track.id, stream: { ...track, ...patch, headers: "secret" }, addedAt: "2026-01-01" }));
  writeFileSync(file, JSON.stringify({ version: 1, entries, playlists: [{ id: "list", name: "mix", entries }] }));
  for (const rows of [(await WatchLaterStore.load(file)).all(), (await SavedPlaylistsStore.load(file)).all()[0]!.entries]) {
    expect(rows.map(row => row.stream?.id)).toEqual([undefined, undefined, undefined, undefined, track.id]);
    expect(rows.every(row => row.id === track.id)).toBe(true);
    expect(rows.at(-1)!.stream).not.toHaveProperty("headers");
  }
});

it("round trips more than 10,000 distinct queued streams and preserves checkpoints", async () => {
  const player = new Playback(null);
  player.enqueueMany(Array.from({ length: 10_001 }, (_, i) => ({ ...track, id: "stream:" + i })));
  const saver = persistListeningSession(player, file);
  saver.flush();
  saver.flush();
  expect(readFileSync(file + ".progress", "utf8").length).toBeLessThan(256);
  saver.close();
  const session = readSession(file)!;
  expect(session.ids).toHaveLength(10_001);
  expect(session.streams?.["stream:10000"]?.id).toBe("stream:10000");
});

it("bounds snapshots of larger queues and keeps the current occurrence, order and history", async () => {
  const player = new Playback(null, () => {});
  const list = Array.from({ length: MAX_SESSION_TRACKS + 2 }, (_, i) => ({
    id: String(i), title: String(i), source: "local" as const, sourceTrackId: String(i), filePath: "fixture", addedAt: "",
  }));
  await player.play(list.at(-3)!, list, list.length - 3);
  expect(player.getState().notice).toContain("50,000");
  await player.next();
  expect(player.getState().notice).toBeUndefined();
  expect(player.getState().list).toHaveLength(list.length);
  persistListeningSession(player, file).close();
  const saved = readSession(file)!;
  expect(saved.ids).toHaveLength(MAX_SESSION_TRACKS);
  expect(saved.ids[saved.index]).toBe(list.at(-2)!.id);
  expect(saved.ids[saved.order.at(-1)!]).toBe(list.at(-1)!.id);
  expect(saved.ids[saved.backStack[0]!]).toBe(list.at(-3)!.id);
  writeFileSync(file, JSON.stringify({ ...saved, ids: list.map(t => t.id), order: list.map((_, i) => i) }));
  expect(readSession(file)).toBeNull();
});
