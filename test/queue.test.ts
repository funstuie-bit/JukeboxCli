import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { tempDir } from "./temp-dir";

// Run per-track retry backoffs with zero delay so timing assertions stay fast.
beforeAll(() => {
  process.env.SOUNDCLI_RETRY_BASE_MS = "0";
});

// Keep downloads from actually running: a never-resolving stub leaves items
// "downloading" so we can assert enqueue's dedupe accounting.
vi.mock("../src/ytdlp/ytdlp", () => ({
  downloadTrack: vi.fn(() => new Promise(() => {})),
  enumerate: vi.fn(async () => ({ entries: [] })),
}));

// Control Spotify lazy URL resolution so we can assert the resolved URL is
// used and the ytsearch1 fallback tags the item as an unverified match.
const resolveMock = vi.hoisted(() =>
  vi.fn<typeof import("../src/sources/spotify/resolve").resolveSpotifyDownloadUrl>(async () => null),
);
vi.mock("../src/sources/spotify/resolve", () => ({
  resolveSpotifyDownloadUrl: resolveMock,
}));

const findDownloadedFileMock = vi.fn(async (p: string) => p as string | undefined);
vi.mock("../src/util/recover-path", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/util/recover-path")>();
  return {
    ...orig,
    findDownloadedFile: (p: string) => findDownloadedFileMock(p),
  };
});

import { downloadTrack, enumerate } from "../src/ytdlp/ytdlp";
import type { DownloadProgress } from "../src/ytdlp/progress";
import {
  DownloadQueue,
  type EnqueueInput,
  isPermanentTrackError,
  isSourceBlockedError,
  blockedBackoffMs,
  WAITING_FOR_TOOLS,
} from "../src/download/queue";
import { defaultConfig } from "../src/config/config";
import type { Library } from "../src/library/library";
import { libId, type SourceId, type Track } from "../src/library/types";
import * as drift from "../src/library/drift";

afterEach(() => {
  // mockReset restores the original pending transfer and identity lookup.
  vi.mocked(downloadTrack).mockReset();
  vi.mocked(enumerate).mockReset();
  resolveMock.mockReset();
  findDownloadedFileMock.mockReset();
  vi.unstubAllEnvs();
});

function input(source: SourceId, id: string, title = id, artist?: string): EnqueueInput {
  return {
    source,
    sourceLabel: source,
    track: { id, title, artist, downloadUrl: "x" },
  };
}

function spotifyInput(id: string) {
  return {
    source: "spotify" as SourceId,
    sourceLabel: "Spotify",
    track: {
      id,
      title: "Velvet Signal",
      artist: "Circuit Fauna",
      downloadUrl: "ytsearch1:Circuit Fauna Velvet Signal",
    },
  };
}

// Library that reports one track as already saved and is otherwise empty.
const fakeLib = {
  has: (id: string) => id === "youtube:already",
  get: () => undefined,
  all: () => [],
} as unknown as Library;

describe("download queue dedupe", () => {
  function singleTrackLibrary(existing: Track, writes: Partial<Pick<Library, "upsert" | "upsertMany">>) {
    return {
      has: (id: string) => id === existing.id,
      get: (id: string) => (id === existing.id ? existing : undefined),
      all: () => [existing],
      ...writes,
    } as unknown as Library;
  }

  it("skips library duplicates and in-batch duplicates", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    const r = q.enqueue([
      input("youtube", "already"), // in library → skip
      input("youtube", "a"), // new
      input("youtube", "a"), // dup id → skip
      input("soundcloud", "b"), // distinct song → new
    ]);
    expect(r.added).toBe(2);
    expect(r.skipped).toBe(2);
    expect(r.total).toBe(4);
    expect(r.alreadySaved).toBe(1);
    expect(r.newTracks).toBe(2);
    expect(q.stats().inputTotal).toBe(4);
    expect(q.stats().alreadySaved).toBe(1);
    expect(q.stats().newTracks).toBe(2);
  });

  it("skips tracks already in the queue on a later enqueue", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib);
    q.enqueue([input("youtube", "b")]);
    const r = q.enqueue([input("youtube", "b")]);
    expect(r.added).toBe(0);
    expect(r.skipped).toBe(1);
  });

  it("only computes signatures for each arriving playlist", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1, () => new Promise(() => {}));
    q.enqueue([input("youtube", "a", "Song", "Artist")]);
    const signature = vi.spyOn(drift, "trackSignature");
    try {
      for (let i = 0; i < 100; i++) {
        expect(q.enqueue([
          input("youtube", "a", "New title"),
          input("soundcloud", "same", "Song 🔥", "ARTIST"),
          input("youtube", "new-" + i),
        ])).toMatchObject({ added: 1, skipped: 2 });
      }
      expect(signature).toHaveBeenCalledTimes(300);
      expect(q.stats()).toMatchObject({ downloading: 1, pending: 100 });
    } finally {
      signature.mockRestore();
    }
  });

  it("owns immutable metadata even when a caller reuses an input or restored row", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1, () => new Promise(() => {}));
    const item = input("youtube", "a", "Alpha");
    q.enqueue([item]);
    Object.assign(item.track, { id: "b", title: "Beta" });
    q.restore([{ ...item, status: "pending" }]);
    expect(q.enqueue([item]).skipped).toBe(1);
    Object.assign(item.track, { id: "c", title: "Gamma" });
    expect(q.enqueue([item]).added).toBe(1);
    expect(q.getItems().map(i => i.track.title)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(q.getItems().every(i => Object.isFrozen(i.track))).toBe(true);
  });

  it("releases canceled keys even if a gather abort listener re-enters enqueue", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1, () => new Promise(() => {}));
    const pending = input("youtube", "b");
    q.enqueue([input("youtube", "a"), pending]);
    q.beginGather().addEventListener("abort", () => q.enqueue([pending]));
    q.cancelAll();
    expect(q.getItems().map(i => i.track.id)).toEqual(["a"]);
    expect(q.enqueue([pending]).added).toBe(1);
  });

  it("matches a fresh scan after mixed batches and queue transitions", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 3, () => new Promise(() => {}));
    let seed = 49;
    const pick = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor(seed / 2 ** 32 * n);
    };
    for (let step = 0; step < 300; step++) {
      const rows = q.getItems();
      const row = rows[pick(rows.length)];
      if (row) {
        switch (pick(10)) {
          case 0: q.pause(row.id); break;
          case 1: q.resume(row.id); break;
          case 2: q.cancel(row.id); break;
          case 3: q.pauseAll(); break;
          case 4: q.resumeAll(); break;
          case 5: q.clearFinished(); break;
          case 6: q.cancelAll(); break;
        }
      }
      const batch = Array.from({ length: 5 }, () =>
        input(pick(2) ? "youtube" : "soundcloud", "id" + pick(20), "Title " + pick(20)));
      const active = q.getItems().filter(i => ["pending", "downloading", "paused", "done", "skipped"].includes(i.status));
      const ids = new Set(active.map(i => libId(i.source, i.track.id, i.track.owner)));
      const signatures = new Set(active.map(i => drift.trackSignature({ ...i.track, source: i.source })));
      const expected = [];
      for (const candidate of batch) {
        const id = libId(candidate.source, candidate.track.id);
        const signature = drift.trackSignature({ ...candidate.track, source: candidate.source });
        if (ids.has(id) || signatures.has(signature)) continue;
        ids.add(id);
        signatures.add(signature);
        expected.push(candidate.track);
      }
      const before = q.getItems().length;
      expect(q.enqueue(batch)).toMatchObject({ added: expected.length, skipped: batch.length - expected.length });
      expect(q.getItems().slice(before).map(i => i.track)).toEqual(expected);
    }
  });

  it("keeps dedupe in sync across pause, re-add, resume, cancellation and restore", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    const song = input("youtube", "b", "Song", "Artist");
    const same = input("soundcloud", "c", "SONG", "artist");
    q.enqueue([input("youtube", "a"), song]);
    const id = q.getItems()[1]!.id;
    q.pause(id);
    // Paused items stay queued so re-adding the same song cannot run two workers on one partial.
    expect(q.enqueue([same]).added).toBe(0);
    q.resume(id);
    expect(q.enqueue([input("youtube", "b", "Changed")]).added).toBe(0);
    q.cancel(id);
    expect(q.enqueue([same]).added).toBe(1);
    q.cancelAll();
    expect(q.enqueue([song]).added).toBe(1);
    q.clearAll();
    expect(q.enqueue([same]).added).toBe(1);
    q.restore([{ ...input("youtube", "restored"), status: "pending" }]);
    expect(q.enqueue([input("youtube", "restored")]).added).toBe(0);
  });

  it("skips the same song from a different source (never two copies)", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    const r = q.enqueue([
      input("youtube", "yt1", "Ember", "Lumen"),
      input("soundcloud", "sc1", "Ember", "Lumen"), // same song → skip
    ]);
    expect(r.added).toBe(1);
    expect(r.skipped).toBe(1);
  });

  it("downloads the same song under two owners twice", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    const a = input("youtube", "yt1", "Song", "Artist");
    a.track.owner = "owner1";
    const b = input("youtube", "yt1", "Song", "Artist");
    b.track.owner = "owner2";
    const r = q.enqueue([a, b]);
    expect(r.added).toBe(2);
    expect(r.skipped).toBe(0);
  });

  it("dedupes same owner likes and set within the same batch", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    const a = input("youtube", "yt1", "Song", "Artist");
    a.track.owner = "owner1";
    a.track.playlistTitle = "Liked Songs";
    const b = input("youtube", "yt1", "Song", "Artist");
    b.track.owner = "owner1";
    b.track.playlistTitle = "Set";
    const r = q.enqueue([a, b]);
    expect(r.added).toBe(1);
    expect(r.skipped).toBe(1);
  });

  it("copies an already-downloaded track into a requested playlist folder", async () => {
    const root = await tempDir();
    const liked = path.join(root, "SoundCloud", "owner1", "Liked Songs");
    const src = path.join(liked, "Artist - Song.m4a");
    await fs.mkdir(liked, { recursive: true });
    await fs.writeFile(src, "audio");

    const existing = {
      id: "soundcloud:owner1:sc1",
      source: "soundcloud" as SourceId,
      sourceTrackId: "sc1",
      title: "Song",
      artist: "Artist",
      durationSec: 99,
      filePath: src,
      playlist: "Liked Songs",
      owner: "owner1",
      addedAt: new Date().toISOString(),
    };
    const upsert = vi.fn(async () => {});
    const lib = singleTrackLibrary(existing, { upsert });
    const q = new DownloadQueue({ ...defaultConfig, libraryDir: root }, lib, 1);
    // The set feed offers only a bare-id stub for this track: the copy's
    // metadata must come from the existing entry, never the stub.
    const r = q.enqueue([
      {
        source: "soundcloud",
        sourceLabel: "SoundCloud",
        track: {
          id: "sc1",
          title: "900000005",
          downloadUrl: "https://api-v2.soundcloud.com/tracks/900000005",
          owner: "owner1",
          playlistTitle: "Set A",
          position: 4,
        },
      },
    ]);
    expect(r.added).toBe(1);
    expect(r.skipped).toBe(0);
    expect(r.alreadySaved).toBe(1);
    expect(r.newTracks).toBe(0);
    expect(q.stats().inputTotal).toBe(1);
    expect(q.stats().alreadySaved).toBe(1);
    expect(q.stats().newTracks).toBe(0);
    await vi.waitFor(() => expect(q.stats().done).toBe(1));

    const copied = path.join(root, "SoundCloud", "owner1", "Set A", "Artist - Song.m4a");
    await expect(fs.readFile(copied, "utf8")).resolves.toBe("audio");
    expect(vi.mocked(downloadTrack)).not.toHaveBeenCalled();
    // The copy is indexed immediately as the "local" entry reconcile's
    // adoption would mint, but with the track's real metadata.
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `local:${path.relative(root, copied)}`,
        source: "local",
        title: "Song",
        artist: "Artist",
        durationSec: 99,
        filePath: copied,
        playlist: "Set A",
        playlistPos: 4,
        owner: "owner1",
      }),
    );
    // The original keeps its own playlist's position: only the copy is stamped.
    expect(upsert).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: existing.id }),
    );
    expect(q.getItems().length).toBe(0);
  });

  it("heals a bare id title on a redownload attempt", async () => {
    const root = await tempDir();
    const setDir = path.join(root, "SoundCloud", "owner1", "Set A");
    const src = path.join(setDir, "900000006.m4a");
    await fs.mkdir(setDir, { recursive: true });
    await fs.writeFile(src, "audio");

    const existing = {
      id: "soundcloud:owner1:900000006",
      source: "soundcloud" as SourceId,
      sourceTrackId: "900000006",
      title: "900000006",
      filePath: src,
      playlist: "Set A",
      owner: "owner1",
      addedAt: new Date().toISOString(),
    };
    const upsert = vi.fn(async () => {});
    const lib = singleTrackLibrary(existing, { upsert, upsertMany: vi.fn(async () => {}) });
    vi.mocked(enumerate).mockResolvedValue({
      entries: [
        {
          id: "900000006",
          title: "healed demo song",
          url: "https://soundcloud.com/demoartist/demo-track-one",
          uploader: "demo artist name",
        },
      ],
    });
    const q = new DownloadQueue({ ...defaultConfig, libraryDir: root }, lib, 1);
    const r = q.enqueue([
      {
        source: "soundcloud",
        sourceLabel: "SoundCloud",
        track: {
          id: "900000006",
          title: "900000006",
          downloadUrl: "https://api-v2.soundcloud.com/tracks/900000006",
          owner: "owner1",
          playlistTitle: "Set A",
        },
      },
    ]);
    expect(r.added).toBe(1);
    await vi.waitFor(() => expect(q.stats().done).toBe(1));

    // File and entry both carry the real name, in the layout's stem shape.
    const healed = path.join(setDir, "demo artist name - healed demo song.m4a");
    await expect(fs.readFile(healed, "utf8")).resolves.toBe("audio");
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: existing.id,
        title: "healed demo song",
        artist: "demo artist name",
        filePath: healed,
      }),
    );
    expect(vi.mocked(downloadTrack)).not.toHaveBeenCalled();
  });

  it("heals an empty title from the enqueued track without probing", async () => {
    const root = await tempDir();
    const setDir = path.join(root, "SoundCloud", "owner1", "Set A");
    const src = path.join(setDir, "900000007.m4a");
    await fs.mkdir(setDir, { recursive: true });
    await fs.writeFile(src, "audio");

    const existing = {
      id: "soundcloud:owner1:900000007",
      source: "soundcloud" as SourceId,
      sourceTrackId: "900000007",
      title: "",
      filePath: src,
      playlist: "Set A",
      owner: "owner1",
      addedAt: new Date().toISOString(),
    };
    const upsert = vi.fn(async () => {});
    const lib = singleTrackLibrary(existing, { upsert, upsertMany: vi.fn(async () => {}) });
    const q = new DownloadQueue({ ...defaultConfig, libraryDir: root }, lib, 1);
    q.enqueue([
      {
        source: "soundcloud",
        sourceLabel: "SoundCloud",
        track: {
          id: "900000007",
          title: "demo track two",
          artist: "demo artist name",
          downloadUrl: "https://soundcloud.com/demoartist/demo-track-two",
          owner: "owner1",
          playlistTitle: "Set A",
        },
      },
    ]);
    await vi.waitFor(() => expect(q.stats().done).toBe(1));

    // The enqueued entry already knew the real name: no metadata probe.
    expect(vi.mocked(enumerate)).not.toHaveBeenCalled();
    const healed = path.join(setDir, "demo artist name - demo track two.m4a");
    await expect(fs.readFile(healed, "utf8")).resolves.toBe("audio");
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: existing.id,
        title: "demo track two",
        artist: "demo artist name",
        filePath: healed,
      }),
    );
  });

  function enqueueOwnedTrack(stored?: number, incoming?: number) {
    const root = path.join(os.tmpdir(), "soundcli-fake-root");
    const existing = {
      id: "soundcloud:owner1:sc9",
      source: "soundcloud" as SourceId,
      sourceTrackId: "sc9",
      title: "Song",
      artist: "Artist",
      filePath: path.join(root, "SoundCloud", "owner1", "Set A", "Artist - Song.m4a"),
      playlist: "Set A",
      ...(stored === undefined ? {} : { playlistPos: stored }),
      owner: "owner1",
      addedAt: new Date().toISOString(),
    };
    const upsertMany = vi.fn(async () => {});
    const lib = singleTrackLibrary(existing, { upsertMany });
    const q = new DownloadQueue({ ...defaultConfig, libraryDir: root }, lib, 1);
    const r = q.enqueue([
      {
        source: "soundcloud",
        sourceLabel: "SoundCloud",
        track: {
          id: "sc9",
          title: "Song",
          artist: "Artist",
          downloadUrl: "https://soundcloud.com/a/song",
          owner: "owner1",
          playlistTitle: "Set A",
          ...(incoming === undefined ? {} : { position: incoming }),
        },
      },
    ]);
    return { r, existing, upsertMany };
  }

  it("still skips owned in-folder tracks with real titles at enqueue", () => {
    const { r, upsertMany } = enqueueOwnedTrack();
    expect(upsertMany).not.toHaveBeenCalled();
    expect(r.added).toBe(0);
    expect(r.skipped).toBe(1);
    expect(r.alreadySaved).toBe(1);
  });

  it("re-stamps a stale playlist position on an in-folder skip", () => {
    const { r, existing, upsertMany } = enqueueOwnedTrack(7, 2);
    // Still a pure metadata heal: nothing enters the queue.
    expect(r.added).toBe(0);
    expect(r.skipped).toBe(1);
    expect(upsertMany).toHaveBeenCalledWith([
      expect.objectContaining({ id: existing.id, playlistPos: 2 }),
    ]);
  });

  it("leaves the library alone when the in-folder position already matches", () => {
    const { upsertMany } = enqueueOwnedTrack(2, 2);
    expect(upsertMany).not.toHaveBeenCalled();
  });
});

describe("download queue pause/resume", () => {
  // concurrency 1: first item downloads (mock hangs), the rest stay pending.
  function setup() {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue([input("youtube", "a"), input("youtube", "b"), input("youtube", "c")]);
    return q;
  }

  it("pauses and resumes a pending item", () => {
    const q = setup();
    const b = q.getItems().find((i) => i.track.id === "b")!;
    expect(b.status).toBe("pending");
    q.pause(b.id);
    expect(q.getItems().find((i) => i.id === b.id)!.status).toBe("paused");
    expect(q.stats().paused).toBe(1);
    q.resume(b.id);
    expect(q.getItems().find((i) => i.id === b.id)!.status).toBe("pending");
  });

  it("pauseAll holds the queued items", () => {
    const q = setup();
    q.pauseAll();
    // b and c (pending) become paused; a (downloading) is left to its abort.
    expect(q.stats().paused).toBe(2);
    q.resumeAll();
    expect(q.stats().paused).toBe(0);
  });

  it("publishes one complete pending-row change for a large batch and ignores no-ops", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1, () => new Promise(() => {}));
    const batch = Array.from({ length: 10_000 }, (_, i) => input("youtube", "song-" + i));
    q.enqueue(batch);
    const updates: number[] = [];
    q.on("update", () => updates.push(q.stats().paused));
    q.pauseAll();
    q.pauseAll();
    expect(updates).toEqual([9999]);
    q.resumeAll();
    q.resumeAll();
    expect(updates).toEqual([9999, 0]);
    expect(q.stats()).toMatchObject({ downloading: 1, pending: 9999 });
  });

  it("keeps duplicate keys across pause/resume transitions and releases them on cancel", () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1, () => new Promise(() => {}));
    const batch = ["a", "b", "c"].map(id => input("youtube", id));
    q.enqueue(batch);
    q.pauseAll();
    expect(q.enqueue([batch[0]!, batch[1]!])).toMatchObject({ added: 0, skipped: 2 });
    const pausedB = q.getItems().find(i => i.track.id === "b")!;
    q.cancel(pausedB.id);
    expect(q.enqueue([batch[1]!])).toMatchObject({ added: 1, skipped: 0 });
    q.resumeAll();
    expect(q.enqueue([batch[2]!]).added).toBe(0);
  });

  it("aborts a slow transfer, keeps partial progress and resumes within the worker limit", async () => {
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    vi.mocked(downloadTrack).mockImplementationOnce(({ signal }, report) =>
      new Promise(resolve => {
        report?.({ status: "downloading", percent: 38 });
        signal!.addEventListener("abort", () => resolve({ status: "canceled" }), { once: true });
        started();
      }),
    );
    const q = setup();
    await ready;
    q.pauseAll();
    await vi.waitFor(() => expect(q.stats()).toMatchObject({ paused: 3, canceled: 0 }));
    expect(q.getItems()[0]!.percent).toBe(38);
    q.resumeAll();
    expect(q.stats()).toMatchObject({ downloading: 1, pending: 2, paused: 0 });
    expect(q.getItems()[0]!.track.id).toBe("a");
  });

  it("matches individual controls on mixed queues, including worker capacity and order", () => {
    for (const limit of [1, 3, 8]) {
      const make = () => {
        const q = new DownloadQueue(defaultConfig, fakeLib, limit, () => new Promise(() => {}));
        q.enqueue(Array.from({ length: 50 }, (_, i) => input("youtube", "song-" + i)));
        q.getItems().forEach((item, i) => {
          if (i > limit && i % 5 === 0) q.cancel(item.id);
          else if (i > limit && i % 7 === 0) q.pause(item.id);
        });
        return q;
      };
      const bulk = make();
      const single = make();
      const states = (q: DownloadQueue) =>
        q.getItems().map(i => [i.track.id, i.status, i.percent, i.error]);
      for (let i = 0; i < 4; i++) {
        bulk.pauseAll();
        for (const row of single.getItems()) single.pause(row.id);
        expect(states(bulk)).toEqual(states(single));
        bulk.resumeAll();
        for (const row of single.getItems()) single.resume(row.id);
        expect(states(bulk)).toEqual(states(single));
        expect(bulk.stats()).toMatchObject({ downloading: limit, paused: 0 });
      }
    }
  });

  it("settles a pause while tools are pending and ignores late readiness", async () => {
    const ready = Promise.withResolvers<void>();
    const q = new DownloadQueue(defaultConfig, fakeLib, 2, () => ready.promise);
    const batch = ["a", "b", "c"].map(id => input("youtube", id));
    const download = vi.mocked(downloadTrack).mockClear();
    q.enqueue(batch);
    q.pauseAll();
    await vi.waitFor(() => expect(q.stats().paused).toBe(3));
    ready.resolve();
    await new Promise(r => setImmediate(r));
    expect(download).not.toHaveBeenCalled();
    q.resumeAll();
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2));
    expect(q.stats()).toMatchObject({ downloading: 2, pending: 1, paused: 0 });
  });

  it("finishes the batch before synchronous abort listeners can enqueue another track", async () => {
    const ready = Promise.withResolvers<void>();
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    const pending = input("youtube", "b");
    const extra = input("youtube", "c");
    let dupAdded = -1;
    let added = 0;
    vi.mocked(downloadTrack).mockImplementationOnce(({ signal }) =>
      new Promise((_, reject) => {
        signal!.addEventListener("abort", () => {
          dupAdded = q.enqueue([pending]).added;
          added = q.enqueue([extra]).added;
          reject(new Error("connection reset by peer"));
        }, { once: true });
        ready.resolve();
      }),
    );
    q.enqueue([input("youtube", "a"), pending]);
    await ready.promise;
    q.pauseAll();
    expect(dupAdded).toBe(0);
    expect(added).toBe(1);
    await vi.waitFor(() => expect(q.stats()).toMatchObject({ paused: 2, downloading: 1, failed: 0 }));
    expect(q.enqueue([extra]).added).toBe(0);
  });

  it("honours a fast resume only after the previous worker releases its slot", async () => {
    const ready = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<{ status: "canceled" }>();
    const download = vi.mocked(downloadTrack).mockClear().mockImplementationOnce(() => {
      ready.resolve();
      return stopped.promise;
    });
    const q = setup();
    await ready.promise;
    q.pauseAll();
    q.resumeAll();
    expect(download).toHaveBeenCalledTimes(1);
    stopped.resolve({ status: "canceled" });
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2));
    expect(q.getItems().map(i => i.status)).toEqual(["downloading", "pending", "pending"]);
    q.cancelAll();
  });

  it("keeps canceled work canceled when an outstanding tool check fails", async () => {
    const gate = Promise.withResolvers<void>();
    const q = new DownloadQueue(defaultConfig, fakeLib, 2, () => gate.promise);
    q.enqueue(["a", "b", "c"].map(id => input("youtube", id)));
    q.pauseAll();
    q.resumeAll();
    q.cancelAll();
    gate.reject(new Error("connection reset by peer"));
    await vi.waitFor(() => expect(q.stats()).toMatchObject({
      rateLimited: false, pending: 0, paused: 0, downloading: 0, canceled: 3,
    }));
  });

  it("paused items are excluded from activeCount and survive clearFinished", () => {
    const q = setup();
    const b = q.getItems().find((i) => i.track.id === "b")!;
    q.pause(b.id);
    expect(q.activeCount).toBe(2); // a downloading + c pending (not the paused b)
    q.clearFinished();
    expect(q.getItems().some((i) => i.id === b.id)).toBe(true);
  });
});

describe("download queue rate limiting", () => {
  it("lets a failed track retry after a dropped connection and blocks duplicates again", async () => {
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    const song = input("youtube", "reset", "Signal");
    const mock = vi.mocked(downloadTrack);
    mock.mockRejectedValue(new Error("connection reset by peer"));
    q.enqueue([song]);
    await vi.waitFor(() => expect(q.stats().failed).toBe(1));
    mock.mockImplementation(() => new Promise(() => {}));
    // A failed row no longer blocks the same song in another playlist.
    expect(q.enqueue([input("soundcloud", "other", "Signal")]).added).toBe(1);
    q.retryFailed();
    expect(q.enqueue([input("youtube", "reset", "Retitled")]).added).toBe(0);
  });

  it("keeps paused keys deduplicated on a platform throttle until canceled", async () => {
    vi.mocked(downloadTrack).mockResolvedValueOnce({ status: "ratelimited" });
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    const batch = [input("youtube", "a"), input("youtube", "b")];
    q.enqueue(batch);
    await vi.waitFor(() => expect(q.stats().paused).toBe(2));
    expect(q.enqueue(batch).added).toBe(0);
    q.cancelAll();
    expect(q.enqueue(batch).added).toBe(2);
  });

  it("auto-pauses the whole queue when a download is rate-limited", async () => {
    vi.mocked(downloadTrack).mockResolvedValue({ status: "ratelimited" });
    const q = new DownloadQueue(defaultConfig, fakeLib, 2);
    q.enqueue([input("youtube", "a"), input("youtube", "b"), input("youtube", "c")]);
    await new Promise((r) => setTimeout(r, 30));

    const st = q.stats();
    expect(st.rateLimited).toBe(true);
    expect(st.downloading).toBe(0);
    expect(st.pending).toBe(0);
    expect(st.paused).toBeGreaterThan(0);

    q.resumeAll(); // user signals ready → banner clears (synchronously)
    expect(q.stats().rateLimited).toBe(false);
  });

  it("retryFailed re-attempts errored items", async () => {
    const mock = vi.mocked(downloadTrack).mockRejectedValue(new Error("boom"));
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue([input("youtube", "a")]);
    await vi.waitFor(() => expect(q.getItems()[0]?.status).toBe("error"));

    // The automatic retry budget is already spent. Only a manual retry
    // should make another call and let this row finish.
    mock.mockClear().mockResolvedValue({ status: "already" });
    q.retryFailed();
    await vi.waitFor(() => expect(q.stats().skipped).toBe(1));
    expect(mock).toHaveBeenCalledTimes(1);
  });
});

describe("download queue per-track retry", () => {
  it("does not retry or pause the batch for live-stream download refusals", async () => {
    vi.mocked(downloadTrack).mockRejectedValue(new Error("Live streams cannot be downloaded. Choose a finished video."));
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue(Array.from({ length: 8 }, (_, i) => input("youtube", `live-${i}`)));
    await vi.waitFor(() => expect(q.stats().failed).toBe(8));
    expect(downloadTrack).toHaveBeenCalledTimes(8);
    expect(q.stats().rateLimited).toBe(false);
    expect(q.stats().failingSource).toBe(null);
    expect(q.stats().paused).toBe(0);
  });

  it("retries a transient throw then succeeds without erroring", async () => {
    let calls = 0;
    vi.mocked(downloadTrack).mockImplementation(async () => {
      calls++;
      if (calls < 2) throw new Error("transient network blip");
      return { status: "downloaded", meta: { id: "a", title: "A", filepath: "/x" } };
    });
    const lib = {
      has: () => false,
      all: () => [],
      upsert: vi.fn(async () => {}),
    } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([input("youtube", "a")]);
    await new Promise((r) => setTimeout(r, 60));
    expect(q.getItems().length).toBe(0);
    expect(q.stats().done).toBe(1);
    expect(calls).toBe(2);
  });

  it("indexes a fresh download with the enqueued name when meta echoes a bare id", async () => {
    vi.mocked(downloadTrack).mockResolvedValue({
      status: "downloaded",
      meta: { id: "900000006", title: "900000006", filepath: "/x" },
    });
    const upsert = vi.fn(async () => {});
    const lib = {
      has: () => false,
      all: () => [],
      upsert,
    } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([
      {
        source: "soundcloud",
        sourceLabel: "soundcloud",
        track: {
          id: "900000006",
          title: "demo song",
          artist: "demo artist name",
          downloadUrl: "x",
          playlistTitle: "Set A",
          position: 3,
        },
      },
    ]);
    await new Promise((r) => setTimeout(r, 60));
    expect(q.stats().done).toBe(1);
    // A bare-id/empty meta title never lands in the library when the enqueued
    // entry knows the real name; the feed position rides into the entry.
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "demo song",
        artist: "demo artist name",
        playlistPos: 3,
      }),
    );
  });

  it("gives up after the bounded retries and marks error", async () => {
    vi.mocked(downloadTrack).mockRejectedValue(new Error("always fails"));
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue([input("youtube", "a")]);
    await new Promise((r) => setTimeout(r, 60));
    expect(q.getItems()[0]!.status).toBe("error");
    // 1 initial + 2 retries = 3 attempts for the single item.
    expect(vi.mocked(downloadTrack).mock.calls.length).toBe(3);
  });

  it("pauses after a failure streak until the user resumes", async () => {
    vi.stubEnv("SOUNDCLI_FAILURE_STREAK", "3");
    // 403s now take the source-block backoff (seconds, not the 0ms retry
    // base): scale it away so the breaker still trips inside this test.
    vi.stubEnv("SOUNDCLI_BLOCKED_SCALE", "0.001");
    vi.mocked(downloadTrack).mockRejectedValue(new Error("HTTP Error 403"));
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue([
      input("youtube", "a"),
      input("youtube", "b"),
      input("youtube", "c"),
      input("youtube", "d"),
      input("youtube", "e"),
    ]);
    // 3 failures in a row trip the breaker → the queue pauses itself.
    await vi.waitFor(() => expect(q.stats().rateLimited).toBe(true));
    expect(q.stats().failed).toBe(3);
    // The remaining items are parked as paused, not burned through as failed.
    expect(q.stats().paused).toBe(2);
    // Nothing resumes on its own: still stopped well after the breaker tripped.
    await new Promise((r) => setTimeout(r, 100));
    expect(q.stats().rateLimited).toBe(true);
    expect(q.stats().paused).toBe(2);
    // Only the user's resume drains the rest.
    q.resumeAll();
    expect(q.stats().rateLimited).toBe(false);
    await vi.waitFor(() => expect(q.stats().failed).toBe(5));
    expect(q.stats().paused).toBe(0);
  });

  it("classifies permanent track errors vs transient platform errors", () => {
    expect(isPermanentTrackError("This video is unavailable")).toBe(true);
    expect(isPermanentTrackError("Private video")).toBe(true);
    expect(isPermanentTrackError("HTTP Error 404: Not Found")).toBe(true);
    expect(isPermanentTrackError("not available in your country")).toBe(true);
    expect(isPermanentTrackError("This video is DRM protected")).toBe(true);
    expect(isPermanentTrackError("HTTP Error 403: Forbidden")).toBe(false);
    expect(isPermanentTrackError("HTTP Error 429: Too Many Requests")).toBe(false);
    expect(isPermanentTrackError("read timed out")).toBe(false);
  });

  it("identifies source blocks (403/forbidden) as their own failure kind", () => {
    expect(isSourceBlockedError("HTTP Error 403: Forbidden")).toBe(true);
    expect(isSourceBlockedError("failed with 403")).toBe(false); // bare 403 is too generic
    expect(isSourceBlockedError("Access denied: forbidden")).toBe(true);
    expect(isSourceBlockedError("HTTP Error 404: Not Found")).toBe(false);
    expect(isSourceBlockedError("read timed out")).toBe(false);
  });

  it("blockedBackoffMs jitters inside the window and caps at the last row", () => {
    // Deterministic randoms: lo, mid, hi.
    expect(blockedBackoffMs(0, () => 0)).toBe(3000);
    expect(blockedBackoffMs(0, () => 0.5)).toBe(5500);
    expect(blockedBackoffMs(0, () => 1)).toBe(8000);
    expect(blockedBackoffMs(1, () => 0)).toBe(15000);
    expect(blockedBackoffMs(1, () => 1)).toBe(30000);
    // Beyond the table, clamp to the last row rather than growing forever.
    expect(blockedBackoffMs(9, () => 0.5)).toBe(22500);
    // Always inside the window, whatever the random.
    for (let i = 0; i < 200; i++) {
      const ms = blockedBackoffMs(0);
      expect(ms).toBeGreaterThanOrEqual(3000);
      expect(ms).toBeLessThanOrEqual(8000);
    }
  });

  it("scattered dead tracks never park the queue (a success resets the streak)", async () => {
    // Since v1.5.0-style honesty, a *run* of dead tracks parks the queue
    // under a "tracks missing" banner. But dead tracks scattered through a
    // playlist — with real songs between them — must never park it: every
    // success resets the failure streak.
    vi.stubEnv("SOUNDCLI_FAILURE_STREAK", "3");
    let calls = 0;
    vi.mocked(downloadTrack).mockImplementation(async () => {
      calls++;
      // fail, fail, succeed, fail, fail, succeed, fail: the streak never
      // reaches 3 without a success in between.
      const succeed = calls === 3 || calls === 6;
      if (succeed) {
        return {
          status: "downloaded",
          meta: { id: `t${calls}`, title: `T${calls}`, filepath: "/x" },
        };
      }
      throw new Error("ERROR: This track is unavailable");
    });
    const lib = {
      has: () => false,
      all: () => [],
      upsert: vi.fn(async () => {}),
    } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([
      input("youtube", "a"),
      input("youtube", "b"),
      input("youtube", "c"),
      input("youtube", "d"),
      input("youtube", "e"),
      input("youtube", "f"),
      input("youtube", "g"),
    ]);
    await new Promise((r) => setTimeout(r, 150));
    expect(q.stats().rateLimited).toBe(false);
    expect(q.stats().paused).toBe(0);
    expect(q.stats().done).toBe(2);
    expect(q.stats().failed).toBe(5);
    // Dead tracks skip the per-track retries: one attempt each.
    expect(vi.mocked(downloadTrack).mock.calls.length).toBe(7);
  });

  it("skips an item already in the library without downloading it", async () => {
    // has() is false at enqueue (so it queues) but true by the time run() picks
    // it up (its twin finished first), so the pre-download guard must skip it.
    let seen = 0;
    const lib = {
      has: (id: string) => {
        if (id !== "youtube:a") return false;
        seen++;
        return seen >= 2;
      },
      get: () => undefined,
      all: () => [],
    } as unknown as Library;
    vi.mocked(downloadTrack).mockRejectedValue(new Error("must not run"));
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([input("youtube", "a")]);
    await new Promise((r) => setTimeout(r, 40));
    expect(q.getItems().length).toBe(0);
    expect(q.stats().skipped).toBe(1);
    expect(vi.mocked(downloadTrack)).not.toHaveBeenCalled();
  });
});

describe("download queue Spotify lazy resolution", () => {
  it("downloads the resolved exact URL when matching succeeds", async () => {
    resolveMock.mockResolvedValue("https://www.youtube.com/watch?v=EXACT");
    let usedUrl = "";
    vi.mocked(downloadTrack).mockImplementation(async (params) => {
      usedUrl = params.url;
      return { status: "downloaded", meta: { id: "EXACT", title: "Velvet Signal", filepath: "/x" } };
    });
    const lib = {
      has: () => false,
      all: () => [],
      upsert: vi.fn(async () => {}),
    } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([spotifyInput("s1")]);
    await new Promise((r) => setTimeout(r, 60));
    expect(resolveMock).toHaveBeenCalled();
    expect(usedUrl).toBe("https://www.youtube.com/watch?v=EXACT");
    expect(q.getItems().length).toBe(0);
    expect(q.stats().done).toBe(1);
  });

  it.each([
    { requested: "s2", returned: "s1", result: "no match" },
    { requested: "s1", returned: "s1", result: "no match" },
    { requested: "s3", returned: "s3", result: "error" },
  ])("retains the unverified fallback for $requested on $result", async ({ requested, returned, result }) => {
    if (result === "error") resolveMock.mockRejectedValue(new Error("search failed"));
    else resolveMock.mockResolvedValue(null);
    const download = vi.mocked(downloadTrack).mockResolvedValue({
      status: "downloaded",
      meta: { id: returned, title: "Velvet Signal", filepath: "/x" },
    });
    const lib = { has: () => false, all: () => [], upsert: vi.fn(async () => {}) } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([spotifyInput(requested)]);
    await vi.waitFor(() => expect(q.stats().done).toBe(1));
    expect(resolveMock).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0]![0].url).toBe("ytsearch1:Circuit Fauna Velvet Signal");
    expect(q.getItems()).toMatchObject([{ status: "done", unverifiedMatch: true }]);
  });
});

describe("download queue library indexing", () => {
  it.each([false, true])("records the completed size and protects inferred paths (recovered=%s)", async recovered => {
    const file = path.join(await tempDir(), "track.mp3");
    await fs.writeFile(file, "fixture");
    findDownloadedFileMock.mockResolvedValue(file);
    vi.mocked(downloadTrack).mockResolvedValue({
      status: "downloaded",
      meta: { id: "a", title: "A", filepath: recovered ? file + ".webm" : file },
    });
    const upsert = vi.fn(async (_track: Track) => {});
    const lib = { has: () => false, all: () => [], upsert } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([input("youtube", "a")]);
    await vi.waitFor(() => expect(upsert).toHaveBeenCalledTimes(1));
    const saved = upsert.mock.calls[0]![0];
    expect(saved).toMatchObject({ filePath: file, fileSize: 7 });
    expect(!!saved.preserveOriginal).toBe(recovered);
  });

  it("marks error instead of indexing when the finished file is missing", async () => {
    findDownloadedFileMock.mockResolvedValue(undefined);
    vi.mocked(downloadTrack).mockResolvedValue({
      status: "downloaded",
      meta: { id: "a", title: "A", filepath: "/gone" },
    });
    const upsert = vi.fn(async () => {});
    const lib = { has: () => false, all: () => [], upsert } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([input("youtube", "a")]);
    await new Promise((r) => setTimeout(r, 60));
    expect(q.getItems()[0]!.status).toBe("error");
    expect(upsert).not.toHaveBeenCalled();
  });

  it("stamps addedAt at completion time, so later finishes sort newer", async () => {
    const saved: { id: string; addedAt: string }[] = [];
    const upsert = vi.fn(async (t: { id: string; addedAt: string }) => {
      saved.push(t);
    });
    const lib = { has: () => false, all: () => [], upsert } as unknown as Library;

    // Two items, concurrency 2: the FIRST enqueued finishes LAST.
    let resolveA!: (r: {
      status: "downloaded";
      meta: { id: string; title: string; filepath: string };
    }) => void;
    vi.mocked(downloadTrack).mockImplementation((params) => {
      if (params.url === "url-a")
        return new Promise((res) => {
          resolveA = res;
        });
      return Promise.resolve({
        status: "downloaded" as const,
        meta: { id: "b", title: "B", filepath: "/x" },
      });
    });

    const q = new DownloadQueue(defaultConfig, lib, 2);
    q.enqueue([
      { source: "youtube", sourceLabel: "YouTube", track: { id: "a", title: "A", downloadUrl: "url-a" } },
      { source: "youtube", sourceLabel: "YouTube", track: { id: "b", title: "B", downloadUrl: "url-b" } },
    ]);
    await new Promise((r) => setTimeout(r, 40)); // b lands first
    resolveA({ status: "downloaded", meta: { id: "a", title: "A", filepath: "/x" } });
    await new Promise((r) => setTimeout(r, 40)); // a lands second

    expect(saved.map((t) => t.id)).toEqual(["youtube:b", "youtube:a"]);
    // The later finish gets the newer stamp, so it sorts to the top.
    expect(saved[1]!.addedAt.localeCompare(saved[0]!.addedAt)).toBeGreaterThan(0);
  });
});

describe("download queue auto-clear", () => {
  async function completedQueue() {
    vi.mocked(downloadTrack).mockResolvedValue({
      status: "downloaded",
      meta: { id: "a", title: "A", filepath: "/x" },
    });
    const lib = { has: () => false, all: () => [], upsert: vi.fn(async () => {}) } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([input("youtube", "a")]);
    // Flush the setImmediate before indexing without advancing the linger clock.
    await vi.advanceTimersByTimeAsync(0);
    expect(q.stats().done).toBe(1);
    return q;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(drift, "fileSizeOf").mockResolvedValue(7);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("clears immediately at zero linger and keeps the totals", async () => {
    const q = await completedQueue();
    expect(q.getItems()).toHaveLength(0);
    expect(q.stats().total).toBe(1);
  });

  it("clearFinished and clearAll zero counters, cancelAll preserves totals", async () => {
    const q = await completedQueue();

    q.cancelAll();
    expect(q.stats().total).toBe(1);
    expect(q.stats().done).toBe(1);

    q.clearFinished();
    expect(q.stats().total).toBe(0);
    expect(q.stats().done).toBe(0);

    q.enqueue([input("youtube", "b")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(q.stats().done).toBe(1);
    q.clearAll();
    expect(q.stats().total).toBe(0);
    expect(q.stats().done).toBe(0);
  });

  it("enqueue-on-empty resets, enqueue-on-nonempty doesn't", async () => {
    const q = await completedQueue();
    // Queue is empty because item auto-cleared, but totals are kept until new enqueue
    expect(q.stats().total).toBe(1);

    // enqueue on empty queue -> resets totals
    q.enqueue([input("youtube", "b")]);
    expect(q.stats().total).toBe(1); // just the new item

    // pause it so it stays in queue
    q.pause(q.getItems()[0]!.id);
    expect(q.getItems().length).toBe(1);

    // enqueue on nonempty -> doesn't reset totals
    q.enqueue([input("youtube", "c")]);
    expect(q.stats().total).toBe(2);
  });
});

describe("download queue stale-downloader notice", () => {
  // The real stderr a broken SoundCloud extractor produces for LIVE tracks:
  // classified permanent per-track, but a burst of them means the tool.
  const dead = new Error(
    "yt-dlp failed (exit 1): ERROR: [soundcloud] Unable to download JSON metadata: HTTP Error 404: Not Found",
  );

  it("flags 5 consecutive permanent failures without pausing and clears the notice on clearAll", async () => {
    vi.mocked(downloadTrack).mockRejectedValue(dead);
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue(["a", "b", "c", "d", "e"].map((id) => input("soundcloud", id)));
    await vi.waitFor(() => expect(q.stats().failed).toBe(5));
    const s = q.stats();
    expect(s.failingSource).toBe("soundcloud");
    expect(s.rateLimited).toBe(false);
    expect(s.paused).toBe(0);
    q.clearAll();
    expect(q.stats().failingSource).toBe(null);
  });

  it("stays quiet below the threshold", async () => {
    vi.mocked(downloadTrack).mockRejectedValue(dead);
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue(["a", "b", "c", "d"].map((id) => input("soundcloud", id)));
    await new Promise((r) => setTimeout(r, 120));
    expect(q.stats().failed).toBe(4);
    expect(q.stats().failingSource).toBe(null);
  });

  it("a success from that source clears the notice and resets the streak", async () => {
    vi.mocked(downloadTrack).mockRejectedValue(dead);
    const lib = {
      has: () => false,
      all: () => [],
      upsert: vi.fn(async () => {}),
    } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue(["a", "b", "c", "d", "e"].map((id) => input("soundcloud", id)));
    await new Promise((r) => setTimeout(r, 150));
    expect(q.stats().failingSource).toBe("soundcloud");

    vi.mocked(downloadTrack).mockResolvedValue({
      status: "downloaded",
      meta: { id: "ok", title: "OK", filepath: "/x" },
    });
    q.enqueue([input("soundcloud", "ok")]);
    await new Promise((r) => setTimeout(r, 60));
    expect(q.stats().failingSource).toBe(null);

    // The streak reset too: four more dead tracks stay below the threshold.
    vi.mocked(downloadTrack).mockRejectedValue(dead);
    q.enqueue(["f", "g", "h", "i"].map((id) => input("soundcloud", id)));
    await new Promise((r) => setTimeout(r, 120));
    expect(q.stats().failingSource).toBe(null);
  });

  it("streaks are per source, so scattered dead tracks stay quiet", async () => {
    vi.mocked(downloadTrack).mockRejectedValue(dead);
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue([
      input("soundcloud", "a"),
      input("youtube", "b"),
      input("soundcloud", "c"),
      input("youtube", "d"),
      input("soundcloud", "e"),
      input("youtube", "f"),
    ]);
    await new Promise((r) => setTimeout(r, 180));
    expect(q.stats().failed).toBe(6);
    expect(q.stats().failingSource).toBe(null);
  });

  it("a DRM burst never blames the downloader (it's the platform's truth)", async () => {
    vi.mocked(downloadTrack).mockRejectedValue(
      new Error("ERROR: [soundcloud] 900000008: This video is DRM protected"),
    );
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue(["a", "b", "c", "d", "e"].map((id) => input("soundcloud", id)));
    await new Promise((r) => setTimeout(r, 150));
    const s = q.stats();
    expect(s.failed).toBe(5);
    expect(s.failingSource).toBe(null);
    expect(s.rateLimited).toBe(false);
    // Permanent: one attempt each, no retry burn.
    expect(vi.mocked(downloadTrack).mock.calls.length).toBe(5);
  });
});

describe("download queue tool gate", () => {
  it("a failing ensureTools parks the queue waiting instead of failing items", async () => {
    let ensureOk = false;
    let ensureCalls = 0;
    const ensureTools = async (): Promise<void> => {
      ensureCalls++;
      if (!ensureOk) throw new Error("offline: no audio engine yet");
    };
    vi.mocked(downloadTrack).mockResolvedValue({
      status: "downloaded",
      meta: { id: "a", title: "A", filepath: "/x" },
    });
    const lib = {
      has: () => false,
      all: () => [],
      upsert: vi.fn(async () => {}),
    } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1, ensureTools);
    q.enqueue([input("youtube", "a")]);
    await new Promise((r) => setTimeout(r, 30));

    // The item is parked, not burned: a missing tool is never its fault.
    const s = q.stats();
    expect(s.rateLimited).toBe(true);
    expect(s.rateLimitReason).toBe(WAITING_FOR_TOOLS);
    expect(s.failed).toBe(0);
    expect(s.paused).toBe(1);
    expect(vi.mocked(downloadTrack)).not.toHaveBeenCalled();

    // The engine arrives; resume re-awaits a fresh ensure and proceeds.
    ensureOk = true;
    q.resumeAll();
    await new Promise((r) => setTimeout(r, 30));
    expect(q.stats().rateLimited).toBe(false);
    expect(q.stats().done).toBe(1);
    expect(ensureCalls).toBe(2);
  });
});

describe("download queue source blocking (403)", () => {
  it("narrows to one concurrent start on a 403 and reopens after a success", async () => {
    vi.stubEnv("SOUNDCLI_BLOCKED_SCALE", "0");
    const retry = Promise.withResolvers<void>();
    const batch = Promise.withResolvers<void>();
    const starts: string[] = [];
    vi.mocked(downloadTrack).mockImplementation(async ({ url }) => {
      starts.push(url);
      if (starts.length === 1) throw new Error("HTTP Error 403: Forbidden");
      await (url === "a" ? retry : batch).promise;
      return { status: "downloaded", meta: { id: url, title: url, filepath: "/x" } };
    });
    const lib = { has: () => false, all: () => [], upsert: vi.fn(async () => {}) } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 3);
    const songs = ["a", "b", "c", "d", "e"].map(id => {
      const song = input("youtube", id);
      song.track.downloadUrl = id;
      return song;
    });

    // Hold the retry open, then offer new work to the two spare workers.
    q.enqueue(songs.slice(0, 1));
    await vi.waitFor(() => expect(starts).toEqual(["a", "a"]));
    q.enqueue(songs.slice(1));
    expect(q.stats()).toMatchObject({ downloading: 1, pending: 4, rateLimited: false });
    expect(starts).toEqual(["a", "a"]);

    // A single success must reopen all three slots while the fourth waits.
    retry.resolve();
    await vi.waitFor(() => expect(starts).toEqual(["a", "a", "b", "c", "d"]));
    expect(q.stats()).toMatchObject({ done: 1, downloading: 3, pending: 1 });
    batch.resolve();
    await vi.waitFor(() => expect(q.stats().done).toBe(5));
    expect(q.stats()).toMatchObject({ failed: 0, rateLimited: false });
    expect(starts).toEqual(["a", "a", "b", "c", "d", "e"]);
  });

  it("labels the auto-pause banner with the failure that tripped it", async () => {
    vi.stubEnv("SOUNDCLI_FAILURE_STREAK", "2");
    vi.stubEnv("SOUNDCLI_BLOCKED_SCALE", "0.001");
    vi.mocked(downloadTrack).mockRejectedValue(
      new Error("HTTP Error 403: Forbidden"),
    );
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue([input("youtube", "a"), input("youtube", "b"), input("youtube", "c")]);
    await new Promise((r) => setTimeout(r, 100));
    // The breaker tripped on source blocks, so the banner says so rather
    // than pinning it on a rate limit the platform never announced.
    expect(q.stats().rateLimited).toBe(true);
    expect(q.stats().rateLimitReason).toBe("source blocking");
  });

  it("a dead-track streak parks the queue as tracks missing", async () => {
    vi.stubEnv("SOUNDCLI_FAILURE_STREAK", "2");
    vi.mocked(downloadTrack).mockRejectedValue(
      new Error("ERROR: This track is unavailable"),
    );
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue([input("youtube", "a"), input("youtube", "b"), input("youtube", "c")]);
    await new Promise((r) => setTimeout(r, 100));
    expect(q.stats().rateLimited).toBe(true);
    expect(q.stats().rateLimitReason).toBe("tracks missing");
  });
});

describe("download queue completion linger", () => {
  it("forgets duplicate keys once a retained row disappears", async () => {
    vi.stubEnv("SOUNDCLI_LINGER_MS", "1000");
    vi.useFakeTimers();
    try {
      vi.mocked(downloadTrack).mockResolvedValueOnce({ status: "already" });
      const q = new DownloadQueue(defaultConfig, fakeLib, 1);
      const song = input("youtube", "retained");
      q.enqueue([song]);
      await vi.advanceTimersByTimeAsync(0);
      expect(q.stats().skipped).toBe(1);
      expect(q.enqueue([song]).skipped).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(q.enqueue([song]).added).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a finished row long enough to be seen, then clears it", async () => {
    vi.stubEnv("SOUNDCLI_LINGER_MS", "80");
    vi.mocked(downloadTrack).mockResolvedValue({
      status: "downloaded",
      meta: {
        id: "linger-a",
        filepath: "/tmp/linger-a.opus",
        title: "Linger A",
      },
    } as unknown as Awaited<ReturnType<typeof downloadTrack>>);
    const lib = {
      has: () => false,
      all: () => [],
      upsert: vi.fn(async () => {}),
    } as unknown as Library;
    const q = new DownloadQueue(defaultConfig, lib, 1);
    q.enqueue([input("youtube", "a")]);
    await new Promise((r) => setTimeout(r, 30));
    // While the flash lasts the row is still listed, already marked done.
    expect(q.getItems()).toMatchObject([{ status: "done" }]);
    expect(q.stats().done).toBe(1);
    await new Promise((r) => setTimeout(r, 120));
    // After the flash the row is gone and the counters still tell the truth.
    expect(q.getItems()).toHaveLength(0);
    expect(q.stats().done).toBe(1);
  });
});

describe("download queue live phase", () => {
  it("walks the row through fetch → convert → tag, painting each step", async () => {
    // Drive a download the way yt-dlp really reports one: a sub-second burst
    // of byte lines, then post-processor started/finished pairs. The
    // onProgress callback the queue hands downloadTrack is the exact surface
    // the real child process feeds.
    vi.mocked(downloadTrack).mockImplementation(
      (_params, onProgress?: (p: DownloadProgress) => void) => {
        onProgress?.({
          status: "downloading",
          downloadedBytes: 500,
          totalBytes: 1000,
          speed: 4000000,
          eta: 0,
          percent: 50,
        });
        onProgress?.({
          status: "finished",
          downloadedBytes: 1000,
          totalBytes: 1000,
          percent: 100,
        });
        onProgress?.({ status: "started", postprocessor: "ExtractAudio" });
        onProgress?.({ status: "finished", postprocessor: "ExtractAudio" });
        onProgress?.({ status: "started", postprocessor: "Metadata" });
        onProgress?.({ status: "started", postprocessor: "MoveFiles" });
        return new Promise(() => {});
      },
    );
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    // Every phase transition must emit an update immediately: the whole byte
    // burst can land inside one 250 ms throttle window, so waiting would mean
    // a fast track never paints a mid-download frame at all.
    const phasesSeen: Array<string | undefined> = [];
    q.on("update", () => {
      const it = q.getItems()[0];
      if (it && it.status === "downloading") {
        if (phasesSeen[phasesSeen.length - 1] !== it.phase) {
          phasesSeen.push(it.phase);
        }
      }
    });
    q.enqueue([input("youtube", "a")]);
    await new Promise((r) => setTimeout(r, 30));
    // All three phases were observed, in order, without waiting out the
    // throttle between them (the script fires them back-to-back).
    expect(phasesSeen).toEqual(["fetch", "convert", "tag"]);
    // The item stayed in the downloading state throughout the phases.
    expect(q.getItems()[0]!.status).toBe("downloading");
  });

  it("keeps showing the last phase when byte lines stop arriving", async () => {
    // Bytes land, then only post-process events follow: the row must end on
    // "tag" (MoveFiles), not fall back to "starting…" when speed goes quiet.
    vi.mocked(downloadTrack).mockImplementation(
      (_params, onProgress?: (p: DownloadProgress) => void) => {
        onProgress?.({
          status: "downloading",
          downloadedBytes: 900,
          totalBytes: 1000,
          percent: 90,
        });
        onProgress?.({ status: "started", postprocessor: "ExtractAudio" });
        onProgress?.({ status: "started", postprocessor: "EmbedThumbnail" });
        return new Promise(() => {});
      },
    );
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    q.enqueue([input("youtube", "a")]);
    await new Promise((r) => setTimeout(r, 30));
    const it = q.getItems()[0]!;
    expect(it.status).toBe("downloading");
    expect(it.phase).toBe("tag");
    expect(it.percent).toBe(90);
  });

  it("releases remembered stage records for skipped, evicted error, and cleared rows", async () => {
    vi.mocked(downloadTrack).mockResolvedValue({ status: "already" });
    const q = new DownloadQueue({ ...defaultConfig, libraryDir: "/tmp/jb-stage-mem" }, fakeLib, 4);
    for (let batch = 0; batch < 2; batch++) {
      q.enqueue(Array.from({ length: 100 }, (_, i) => input("youtube", `skip-${batch}-${i}`)));
      await vi.waitFor(() => expect(q.activeCount).toBe(0), { timeout: 5000 });
      q.clearFinished();
      expect((Reflect.get(q, "itemStageDirs") as Map<string, Set<string>>).size).toBe(0);
    }

    // Error rows evicted past RETAINED_ROWS_CAP also drop their stage records.
    const prevStreak = process.env.SOUNDCLI_FAILURE_STREAK;
    process.env.SOUNDCLI_FAILURE_STREAK = "1000";
    try {
      vi.mocked(downloadTrack).mockRejectedValue(new Error("404 unavailable"));
      q.enqueue(Array.from({ length: 220 }, (_, i) => input("youtube", `err-${i}`)));
      await vi.waitFor(() => expect(q.activeCount).toBe(0), { timeout: 5000 });
      expect((Reflect.get(q, "itemStageDirs") as Map<string, Set<string>>).size).toBeLessThanOrEqual(200);
      q.clearAll();
      expect((Reflect.get(q, "itemStageDirs") as Map<string, Set<string>>).size).toBe(0);
    } finally {
      if (prevStreak === undefined) delete process.env.SOUNDCLI_FAILURE_STREAK;
      else process.env.SOUNDCLI_FAILURE_STREAK = prevStreak;
      q.suspend();
    }
  });

  it("removes obsolete stages when a paused job resumes and finishes in a new format", async () => {
    const { promises: fs } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { stageLocationFor } = await import("../src/ytdlp/stage");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jb-fmt-cleanup-"));
    try {
      const cfgMp3 = { ...defaultConfig, libraryDir: dir, audioFormat: "mp3" as const };
      const cfgFlac = { ...defaultConfig, libraryDir: dir, audioFormat: "flac" as const };
      const url = "https://example.invalid/fmt-switch.mp3";
      const oldStage = stageLocationFor({ url, sourceLabel: "Links", config: cfgMp3 }).stageDir;
      await fs.mkdir(oldStage, { recursive: true });
      await fs.writeFile(path.join(oldStage, "old.part"), "mp3-partial");
      const oldSt = await fs.lstat(oldStage);

      const outFile = path.join(dir, "Links", "Singles", "Song.flac");
      await fs.mkdir(path.dirname(outFile), { recursive: true });
      await fs.writeFile(outFile, "flac-data");
      findDownloadedFileMock.mockResolvedValue(outFile);

      let attempt = 0;
      vi.mocked(downloadTrack).mockImplementation(async ({ signal, onStageClaimed }) => {
        attempt++;
        if (attempt === 1) {
          onStageClaimed?.({ dir: oldStage, name: path.basename(oldStage), dev: oldSt.dev, ino: oldSt.ino });
          return new Promise(resolve => {
            signal!.addEventListener("abort", () => resolve({ status: "canceled" }), { once: true });
          });
        }
        return {
          status: "downloaded",
          meta: { id: "1", title: "Song", filepath: outFile },
        };
      });

      const lib = { ...fakeLib, upsert: vi.fn(async () => {}) } as unknown as Library;
      const q = new DownloadQueue(cfgMp3, lib, 1);
      q.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "Song", downloadUrl: url } }]);
      await vi.waitFor(() => expect(attempt).toBe(1), { timeout: 3000 });
      q.pauseAll();
      await vi.waitFor(() => expect(q.stats().paused).toBe(1), { timeout: 3000 });

      q.updateConfig(cfgFlac);
      q.resumeAll();
      await vi.waitFor(() => expect(q.activeCount).toBe(0), { timeout: 3000 });
      expect(q.stats().done).toBe(1);
      await expect(fs.stat(oldStage)).rejects.toMatchObject({ code: "ENOENT" });
      q.suspend();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not scan remaining pending jobs on ordinary queue completions", async () => {
    const stageMod = await import("../src/ytdlp/stage");
    const spy = vi.spyOn(stageMod, "stageLocationFor");
    vi.mocked(downloadTrack).mockResolvedValue({ status: "already" });
    const q = new DownloadQueue(defaultConfig, fakeLib, 1);
    const n = 200;
    q.enqueue(
      Array.from({ length: n }, (_, i) => ({
        source: "link" as const,
        sourceLabel: "Links",
        track: { id: String(i), title: `Song ${i}`, downloadUrl: `https://example.invalid/${i}` },
      })),
    );
    await vi.waitFor(() => expect(q.activeCount).toBe(0), { timeout: 5000 });
    expect(q.stats().skipped).toBe(n);
    // Must stay O(N) (or 0 when no obsolete stages exist), never O(N^2) (~20,000 calls).
    expect(spy.mock.calls.length).toBeLessThanOrEqual(n);
    spy.mockRestore();
    q.suspend();
  });

  it("refreshes ownedStages before automatic retries so a dropped attempt resumes its own stage", async () => {
    const seenOwned: number[] = [];
    let attempt = 0;
    vi.mocked(downloadTrack).mockImplementation(async (p) => {
      seenOwned.push(p.ownedStages?.length ?? 0);
      attempt++;
      if (attempt === 1) {
        p.onStageClaimed?.({
          dir: "/tmp/stage-retry/.jukebox-stage-0123456789abcdef",
          name: ".jukebox-stage-0123456789abcdef",
          dev: 1,
          ino: 42,
        });
        throw new Error("connection reset");
      }
      return { status: "already" };
    });
    const prevBase = process.env.SOUNDCLI_RETRY_BASE_MS;
    process.env.SOUNDCLI_RETRY_BASE_MS = "0";
    try {
      const q = new DownloadQueue(defaultConfig, fakeLib, 1);
      q.enqueue([
        { source: "link", sourceLabel: "Links", track: { id: "r1", title: "Retry", downloadUrl: "https://example.invalid/retry" } },
      ]);
      await vi.waitFor(() => expect(q.activeCount).toBe(0), { timeout: 3000 });
      expect(seenOwned).toEqual([0, 1]);
      expect(q.stats().skipped).toBe(1);
      q.suspend();
    } finally {
      if (prevBase === undefined) delete process.env.SOUNDCLI_RETRY_BASE_MS;
      else process.env.SOUNDCLI_RETRY_BASE_MS = prevBase;
    }
  });
});
