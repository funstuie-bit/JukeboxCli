import { describe, it, expect, vi, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { reconcileLibrary } from "../src/library/reconcile";
import type { Library } from "../src/library/library";
import type { Track } from "../src/library/types";

function track(over: Partial<Track>): Track {
  return {
    id: "youtube:x",
    source: "youtube",
    sourceTrackId: "x",
    title: "Ember",
    artist: "Lumen",
    filePath: "/nope.mp3",
    addedAt: "2024-01-01T00:00:00.000Z",
    ...over,
  };
}

/** A minimal in-memory Library (no disk persistence) for testing reconcile. */
function fakeLibrary(tracks: Track[]): Library {
  const map = new Map(tracks.map((t) => [t.id, t]));
  let version = 0;
  return {
    getVersion: () => version,
    all: () => [...map.values()],
    get: (id: string) => map.get(id),
    remove: async (id: string) => {
      version++;
      map.delete(id);
    },
    upsert: async (t: Track) => {
      version++;
      map.set(t.id, t);
    },
    upsertMany: async (ts: Track[]) => {
      version++;
      for (const t of ts) map.set(t.id, t);
    },
  } as unknown as Library;
}

describe("reconcileLibrary", () => {
  it("prunes missing files, merges duplicates, and keeps one real copy", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-recon-"));
    const kept = path.join(dir, "kept.mp3");
    const dup = path.join(dir, "dup.mp3");
    await fs.writeFile(kept, "audio");
    await fs.writeFile(dup, "audio");
    const gone = path.join(dir, "gone.mp3"); // never created

    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: kept, addedAt: "2024-01-01T00:00:00Z" }),
      track({
        id: "soundcloud:b", // same song, added later → loses
        source: "soundcloud",
        filePath: dup,
        addedAt: "2024-02-01T00:00:00Z",
      }),
      track({ id: "youtube:c", title: "Gone", artist: "X", filePath: gone }),
    ]);

    const r = await reconcileLibrary(library);

    expect(r.prunedMissing).toBe(1);
    expect(r.mergedDuplicates).toBe(1);
    expect(r.deletedFiles).toBe(1);

    // Only the earliest copy survives.
    expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);
    // The kept file is intact; the redundant one is deleted.
    await expect(fs.access(kept)).resolves.toBeUndefined();
    await expect(fs.access(dup)).rejects.toThrow();

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("is a no-op for a tidy library", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-recon-"));
    const f = path.join(dir, "song.mp3");
    await fs.writeFile(f, "audio");

    const library = fakeLibrary([track({ id: "youtube:a", filePath: f })]);
    const r = await reconcileLibrary(library);

    expect(r).toEqual({
      prunedMissing: 0,
      mergedDuplicates: 0,
      deletedFiles: 0,
      relinked: 0,
      adopted: 0,
      healedOwners: 0,
    });
    expect(library.all()).toHaveLength(1);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("re-links a file moved within the library instead of pruning it", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-move-"));
    const moved = path.join(dir, "sub", "song.mp3");
    await fs.mkdir(path.dirname(moved), { recursive: true });
    await fs.writeFile(moved, "audio");
    // The index still points at the old location; only the moved file exists.
    const stale = path.join(dir, "song.mp3");

    const library = fakeLibrary([track({ id: "youtube:a", filePath: stale })]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(1);
    expect(r.prunedMissing).toBe(0);
    expect(library.all()[0]!.filePath).toBe(moved);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("still prunes a file that is genuinely gone", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-gone-"));
    const filePath = path.join(dir, "ghost.mp3");
    await fs.writeFile(filePath, "audio");
    const library = fakeLibrary([track({ id: "youtube:a", filePath })]);
    // Observe the mounted directory before deleting its sole file.
    await fs.utimes(dir, 1, 1);
    await reconcileLibrary(library, undefined, dir);
    await fs.unlink(filePath);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(0);
    expect(r.prunedMissing).toBe(1);
    expect(library.all()).toHaveLength(0);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never steals a present track's file when re-linking", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-claim-"));
    const present = path.join(dir, "song.mp3");
    await fs.writeFile(present, "audio"); // belongs to a, still on disk

    // b points at a missing path with the same basename; a's file is the only one.
    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: present }),
      track({
        id: "youtube:b",
        title: "Other",
        artist: "Z",
        filePath: path.join(dir, "missing", "song.mp3"),
      }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    // b can't take a's file, so b is pruned and a survives untouched.
    expect(r.relinked).toBe(0);
    expect(r.prunedMissing).toBe(1);
    expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);
    expect(library.all()[0]!.filePath).toBe(present);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("re-links a renamed file by its recorded content size", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-rename-"));
    const renamed = path.join(dir, "a totally different name.mp3");
    await fs.writeFile(renamed, "some audio bytes"); // 16 bytes
    const stale = path.join(dir, "original.mp3"); // gone, different basename

    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: stale, fileSize: 16 }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(1);
    expect(r.prunedMissing).toBe(0);
    expect(library.all()[0]!.filePath).toBe(renamed);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("prunes a renamed file when no size was ever recorded", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-norec-"));
    await fs.writeFile(path.join(dir, "renamed.mp3"), "audio");
    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: path.join(dir, "old.mp3") }), // no fileSize
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(0);
    expect(r.prunedMissing).toBe(1);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("adopts a hand-added file as a local track grouped by its folder", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-adopt-"));
    const f = path.join(dir, "My Mix", "Lumen - Ember.mp3");
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, "audio");

    const library = fakeLibrary([]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.adopted).toBe(1);
    const t = library.all()[0]!;
    expect(t.source).toBe("local");
    expect(t.title).toBe("Ember");
    expect(t.artist).toBe("Lumen");
    expect(t.playlist).toBe("My Mix");
    expect(t.filePath).toBe(f);
    expect(t.fileSize).toBe(5);

    // A second run adopts nothing new: the entry claims its file.
    const again = await reconcileLibrary(library, undefined, dir);
    expect(again.adopted).toBe(0);
    expect(library.all()).toHaveLength(1);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never adopts a file a download already claims", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-claimed-"));
    const f = path.join(dir, "song.mp3");
    await fs.writeFile(f, "audio");

    const library = fakeLibrary([track({ id: "youtube:a", filePath: f })]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.adopted).toBe(0);
    expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("drops a local shadow once a download lands on the same file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-shadow-"));
    const f = path.join(dir, "song.mp3");
    await fs.writeFile(f, "audio");

    const library = fakeLibrary([
      track({ id: "local:song.mp3", source: "local", filePath: f }),
      track({ id: "youtube:a", filePath: f }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.adopted).toBe(0);
    expect(library.all().map((t) => t.id)).toEqual(["youtube:a"]);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never dedupe-deletes hand-added files, even twins", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-twins-"));
    const a = path.join(dir, "one", "Lumen - Ember.mp3");
    const b = path.join(dir, "two", "Lumen - Ember.mp3");
    for (const f of [a, b]) {
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, "audio");
    }

    const library = fakeLibrary([]);
    const r = await reconcileLibrary(library, undefined, dir);

    // Both adopted; the duplicate pass leaves user files alone.
    expect(r.adopted).toBe(2);
    expect(r.mergedDuplicates).toBe(0);
    expect(r.deletedFiles).toBe(0);
    await expect(fs.access(a)).resolves.toBeUndefined();
    await expect(fs.access(b)).resolves.toBeUndefined();

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("follows a hand-added track moved to another folder", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-lmove-"));
    const before = path.join(dir, "Focus", "song.mp3");
    await fs.mkdir(path.dirname(before), { recursive: true });
    await fs.writeFile(before, "audio");

    const library = fakeLibrary([]);
    await reconcileLibrary(library, undefined, dir);
    expect(library.all()[0]!.playlist).toBe("Focus");

    // Move it in a file manager; the entry follows instead of duplicating.
    const after = path.join(dir, "Sleep", "song.mp3");
    await fs.mkdir(path.dirname(after), { recursive: true });
    await fs.rename(before, after);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(1);
    expect(r.adopted).toBe(0);
    expect(library.all()).toHaveLength(1);
    expect(library.all()[0]!.filePath).toBe(after);
    expect(library.all()[0]!.playlist).toBe("Sleep");

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("re-sorts a re-linked track under its new folder's playlist", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-resort-"));
    const moved = path.join(dir, "Chillwave", "song.mp3");
    await fs.mkdir(path.dirname(moved), { recursive: true });
    await fs.writeFile(moved, "audio");
    // The index still has the old folder (renamed on disk) and its old name.
    const stale = path.join(dir, "Chill", "song.mp3");

    const library = fakeLibrary([
      track({ id: "youtube:a", filePath: stale, playlist: "Chill" }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.relinked).toBe(1);
    expect(library.all()[0]!.filePath).toBe(moved);
    expect(library.all()[0]!.playlist).toBe("Chillwave");

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("backfills file sizes for present tracks so future renames re-link", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-size-"));
    const f = path.join(dir, "song.mp3");
    await fs.writeFile(f, "audio"); // 5 bytes
    const library = fakeLibrary([track({ id: "youtube:a", filePath: f })]);

    await reconcileLibrary(library, undefined, dir);

    expect(library.all()[0]!.fileSize).toBe(5);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("heals ownerless strays into the owner whose handle names the folder", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-heal-"));
    const liked = path.join(dir, "SoundCloud", "lumen", "Liked Songs");
    await fs.mkdir(liked, { recursive: true });
    const owned = path.join(liked, "nyx - reverie.m4a");
    const stray = path.join(liked, "grey tide - eos.opus");
    const visitor = path.join(liked, "guest - tune.m4a");
    const handAdded = path.join(liked, "Murmurlin - her.m4a");
    for (const f of [owned, stray, visitor, handAdded]) {
      await fs.writeFile(f, "audio");
    }

    const library = fakeLibrary([
      track({
        id: "soundcloud:a",
        source: "soundcloud",
        owner: "lumen",
        playlist: "Liked Songs",
        filePath: owned,
      }),
      // Downloaded via another source into the same folder: no owner.
      track({
        id: "youtube:b",
        title: "eos",
        artist: "grey tide",
        playlist: "Liked Songs",
        filePath: stray,
      }),
      // Another handle's track sorted into the folder by hand: it neither
      // heals nor blocks, and keeps its own owner.
      track({
        id: "soundcloud:v",
        source: "soundcloud",
        owner: "someone_else",
        title: "tune",
        artist: "guest",
        playlist: "Liked Songs",
        filePath: visitor,
      }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    // The hand-added file was adopted, then every ownerless track in the
    // folder inherits lumen, so the sets panel shows a single "Liked Songs".
    expect(r.adopted).toBe(1);
    expect(r.healedOwners).toBe(2);
    expect(library.get("soundcloud:v")!.owner).toBe("someone_else");
    for (const t of library.all()) {
      if (t.id === "soundcloud:v") continue;
      expect(t.owner).toBe("lumen");
      expect(t.playlist).toBe("Liked Songs");
    }

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never heals outside the download layout's owner folders", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "soundcli-mixed-"));
    const mix = path.join(dir, "Mix");
    await fs.mkdir(mix, { recursive: true });
    const a = path.join(mix, "a.mp3");
    const b = path.join(mix, "b.mp3");
    for (const f of [a, b]) await fs.writeFile(f, "audio");

    const library = fakeLibrary([
      // Owned, but "Mix" is not <Source>/<owner>: no owner to arbitrate.
      track({ id: "soundcloud:a", source: "soundcloud", owner: "one", filePath: a }),
      track({ id: "youtube:b", title: "B", filePath: b }),
    ]);
    const r = await reconcileLibrary(library, undefined, dir);

    expect(r.healedOwners).toBe(0);
    expect(library.get("youtube:b")!.owner).toBeUndefined();

    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe("background library scans", () => {
  let dir: string;
  async function fixture() {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "jukebox-rescan-"));
    const filePath = path.join(dir, "song.mp3");
    await fs.writeFile(filePath, "audio");
    return track({ filePath, fileSize: 5 });
  }
  const disconnected = Object.assign(new Error("share disconnected"), { code: "EIO" });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  it("trusts exact regular paths but checks skipped links and unlisted extensions", async () => {
    const listed = await fixture();
    const link = path.join(dir, "linked.mp3");
    const other = path.join(dir, "track.aiff");
    await fs.symlink(listed.filePath, link);
    await fs.writeFile(other, "audio");
    const library = fakeLibrary([listed,
      track({ id: "link", title: "Link", filePath: link, fileSize: 5 }),
      track({ id: "other", title: "Other", filePath: other, fileSize: 5 }),
    ]);
    const access = vi.spyOn(fs, "access");
    await reconcileLibrary(library, new Map([[listed.filePath, false]]), dir);
    expect(access).toHaveBeenCalledTimes(2);
    expect(access).toHaveBeenCalledWith(link);
    expect(access).toHaveBeenCalledWith(other);
    expect(library.getVersion()).toBe(0);

    await fs.unlink(link);
    const r = await reconcileLibrary(library, new Map(), dir);
    expect(r.prunedMissing).toBe(1);
    expect(library.get("link")).toBeUndefined();
  });

  it("does not prune or adopt after a partial walk on a disconnected drive", async () => {
    await fixture();
    const nested = path.join(dir, "nested");
    await fs.mkdir(nested);
    const original = track({ filePath: path.join(nested, "song.mp3") });
    const library = fakeLibrary([original]);
    const read = fs.readdir;
    vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
      if (args[0] === nested) throw disconnected;
      return read(...args);
    });
    await reconcileLibrary(library, new Map(), dir);
    expect(library.getVersion()).toBe(0);
    expect(library.all()).toEqual([original]);
  });

  it("treats an unlisted path with a failed probe as unknown, even after a cached miss", async () => {
    const listed = await fixture();
    const unknown = path.join(dir, "missing.mp3");
    const library = fakeLibrary([listed, track({ id: "b", filePath: unknown })]);
    vi.spyOn(fs, "access").mockRejectedValueOnce(disconnected);
    await reconcileLibrary(library, new Map([[unknown, false]]), dir);
    expect(library.getVersion()).toBe(0);
  });

  it("rechecks the retained copy before deleting a duplicate", async () => {
    const listed = await fixture();
    const dup = path.join(dir, "other.mp3");
    await fs.writeFile(dup, "audio");
    const library = fakeLibrary([listed, track({ id: "b", filePath: dup })]);
    vi.spyOn(fs, "access").mockRejectedValueOnce(disconnected);
    const r = await reconcileLibrary(library, new Map(), dir);
    expect(r.deletedFiles).toBe(0);
    expect(library.getVersion()).toBe(0);
    await expect(fs.readFile(dup, "utf8")).resolves.toBe("audio");
  });

  it("aborts pruning when the root disappears after the listing", async () => {
    await fixture();
    const library = fakeLibrary([track({ filePath: path.join(dir, "missing.mp3") })]);
    vi.spyOn(fs, "access").mockRejectedValue(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await reconcileLibrary(library, new Map(), dir);
    expect(library.getVersion()).toBe(0);
  });

  it("retains the index when a readable but empty mount replaces the original", async () => {
    const listed = await fixture();
    const library = fakeLibrary([listed]);
    await reconcileLibrary(library, new Map(), dir);
    const original = dir + "-offline";
    await fs.rename(dir, original);
    try {
      await fs.mkdir(dir);
      for (let i = 0; i < 2; i++) {
        const r = await reconcileLibrary(library, new Map(), dir);
        expect(r.prunedMissing).toBe(0);
        expect(library.all()).toEqual([listed]);
      }
    } finally {
      await fs.rmdir(dir);
      await fs.rename(original, dir);
    }
    await reconcileLibrary(library, new Map(), dir);
    expect(library.getVersion()).toBe(0);
  });

  it("keeps a cold index intact on an empty share even if all probes would return ENOENT", async () => {
    const listed = await fixture();
    await fs.unlink(listed.filePath);
    const tracks = [listed, track({ id: "b", filePath: path.join(dir, "other.mp3") })];
    const library = fakeLibrary(tracks);
    await reconcileLibrary(library, new Map(), dir);
    expect(library.all()).toEqual(tracks);
  });

  it("skips physical duplicate cleanup if a path now points at a replacement", async () => {
    const listed = await fixture();
    const dup = path.join(dir, "other.mp3");
    await fs.writeFile(dup, "different audio");
    const library = fakeLibrary([listed, track({ id: "b", filePath: dup, fileSize: 5 })]);
    const r = await reconcileLibrary(library, new Map(), dir);
    expect(r.deletedFiles).toBe(0);
    expect(library.getVersion()).toBe(0);
    await expect(fs.readFile(dup, "utf8")).resolves.toBe("different audio");
  });

  it("still cleans a genuine downloaded duplicate found by the directory scan", async () => {
    const listed = await fixture();
    const dup = path.join(dir, "other.mp3");
    await fs.writeFile(dup, "audio");
    const library = fakeLibrary([listed, track({ id: "b", filePath: dup, fileSize: 5 })]);
    const r = await reconcileLibrary(library, new Map(), dir);
    expect(r.deletedFiles).toBe(1);
    expect(library.all()).toEqual([listed]);
    await expect(fs.readFile(dup)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(listed.filePath, "utf8")).resolves.toBe("audio");
  });

  it("never unlinks an alias of the retained file", async () => {
    const listed = await fixture();
    const dup = path.join(dir, "linked.mp3");
    await fs.link(listed.filePath, dup);
    const library = fakeLibrary([listed, track({ id: "b", filePath: dup, fileSize: 5 })]);
    const r = await reconcileLibrary(library, new Map(), dir);
    expect(r.deletedFiles).toBe(0);
    expect(library.getVersion()).toBe(0);
    await expect(fs.readFile(dup, "utf8")).resolves.toBe("audio");
  });

  it("never removes a duplicate path shared with another title", async () => {
    const listed = await fixture();
    const dup = path.join(dir, "other.mp3");
    await fs.writeFile(dup, "audio");
    const library = fakeLibrary([listed, track({ id: "b", filePath: dup }),
      track({ id: "c", title: "Other", filePath: dup })]);
    const r = await reconcileLibrary(library, new Map(), dir);
    expect(r.deletedFiles).toBe(0);
    expect(library.all()).toHaveLength(3);
    await expect(fs.readFile(dup, "utf8")).resolves.toBe("audio");
  });

  it("leaves a concurrent replacement alone when a stale path is missing", async () => {
    const listed = await fixture();
    const stale = { ...listed, filePath: path.join(dir, "old.mp3") };
    const library = fakeLibrary([stale]);
    vi.spyOn(fs, "access").mockImplementationOnce(async () => {
      await library.upsert(listed);
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    });
    await reconcileLibrary(library, new Map(), dir);
    expect(library.all()).toEqual([listed]);
    expect(library.getVersion()).toBe(1);
  });
});
