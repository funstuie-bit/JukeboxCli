import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { convertTracks } from "../src/library/convert";
import { Library } from "../src/library/library";
import { migrateOwnerLayout } from "../src/library/migrate";
import { moveLibraryDir, retargetTracks, validateMoveRoots } from "../src/library/move-library";
import { decodePlaylist } from "../src/library/portable-playlist";
import { reconcileLibrary } from "../src/library/reconcile";
import { renameTrack } from "../src/library/rename";
import type { Track } from "../src/library/types";
import { defaultConfig } from "../src/config/config";

let root: string;
let library: Library;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "jukebox-safety-"));
  library = Library.empty();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function file(name: string, data: string): Promise<string> {
  const path = join(root, name);
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, data);
  return path;
}

function track(filePath: string, id = "a"): Track {
  return { id: `youtube:${id}`, source: "youtube", sourceTrackId: id, title: "Song",
    filePath, addedAt: new Date().toISOString() };
}

it("keeps both recordings when a conversion destination exists", async () => {
  const source = await file("song.flac", "original");
  const target = await file("song.mp3", "other");
  const result = await convertTracks([{ ...track(source), fileSize: 8 }], "mp3", {
    libraryDir: root,
    exec: async (_, args) => {
      await fs.writeFile(args.at(-1)!, "new");
      return { ok: true, errText: "" };
    },
  });
  expect(result.failed).toEqual([source]);
  expect(await fs.readFile(source, "utf8")).toBe("original");
  expect(await fs.readFile(target, "utf8")).toBe("other");
  expect((await fs.readdir(root)).sort()).toEqual(["song.flac", "song.mp3"]);
});

it("retries owner migration once a collision is removed", async () => {
  const source = await file("old/song.mp3", "original");
  const target = await file("YouTube/artist/Singles/song.mp3", "other");
  const config = { ...defaultConfig, libraryDir: root, youtubeHandle: "artist" };
  await library.upsert(track(source));
  expect(await migrateOwnerLayout(library, config)).toEqual({ moved: 0, backfilled: 1 });
  expect(await fs.readFile(target, "utf8")).toBe("other");
  await fs.unlink(target);
  expect(await migrateOwnerLayout(library, config)).toEqual({ moved: 1, backfilled: 0 });
  expect(library.all()[0]!.filePath).toBe(target);
  expect(await fs.readFile(target, "utf8")).toBe("original");
});

it("rejects dotted descendants, even through symlinked parents", async () => {
  const old = join(root, "old");
  await fs.mkdir(old);
  expect(validateMoveRoots(old, join(old, "..archive"))).toMatch(/inside/);
  const alias = join(root, "alias");
  await fs.symlink(old, alias, "junction");
  expect(validateMoveRoots(old, join(alias, "child"))).toMatch(/inside/);
  await expect(moveLibraryDir(old, alias)).rejects.toThrow(/already/);
});

it("reports an unreadable source", async () => {
  const old = join(root, "old");
  await fs.mkdir(old);
  vi.spyOn(fs, "readdir").mockRejectedValueOnce(Object.assign(new Error(), { code: "EACCES" }));
  expect((await moveLibraryDir(old, join(root, "new"))).failures).toEqual([old]);
});

it("skips conflicting files and keeps the original index paths", async () => {
  const source = await file("old/set/song.mp3", "original");
  const target = await file("new/set/song.mp3", "other");
  const old = join(root, "old"), dest = join(root, "new");
  const result = await moveLibraryDir(old, dest);
  expect(result.failures).toEqual([source]);
  expect(await fs.readFile(source, "utf8")).toBe("original");
  expect(await fs.readFile(target, "utf8")).toBe("other");
  expect(await retargetTracks([track(source)], result)).toEqual([]);
});

it("does not copy through linked destination folders", async () => {
  await file("old/set/song.mp3", "original");
  const other = await file("outside/song.mp3", "other");
  await fs.mkdir(join(root, "new"));
  await fs.symlink(dirname(other), join(root, "new/set"), "junction");
  const result = await moveLibraryDir(join(root, "old"), join(root, "new"), { overwrite: true });
  expect(result.failures).toHaveLength(1);
  expect(await fs.readFile(other, "utf8")).toBe("other");
});

it("rejects non-string playlist stream types", () => {
  const raw = JSON.stringify({ format: "jukeboxcli-playlist", version: 1,
    entries: [{ kind: "stream", url: "https://example.invalid", type: ["radio"] }] });
  expect(decodePlaylist(raw, [], root)).toMatchObject({ invalid: 1, tracks: [] });
});

it.each(["song.mp3", "renamed.mp3"])("leaves ambiguous matches as locals for %s", async name => {
  await library.upsert({ ...track(join(root, "song.mp3")), fileSize: 5 });
  await file(`one/${name}`, "first");
  await file(`two/${name}`, "other");
  const result = await reconcileLibrary(library, new Map(), root);
  expect(result).toMatchObject({ relinked: 0, adopted: 2 });
});

it("keeps recordings with identical metadata and length but different bytes", async () => {
  const first = await file("one.mp3", "first");
  const second = await file("two.mp3", "other");
  await library.upsertMany([track(first), track(second, "b")]);
  const result = await reconcileLibrary(library, new Map(), root);
  expect(result).toMatchObject({ mergedDuplicates: 0, deletedFiles: 0 });
  expect(library.all()).toHaveLength(2);
});

it("reserves a distinct local ID each time a path is reused", async () => {
  for (const label of ["a", "b", "c"]) {
    const path = await file("song.mp3", label);
    await reconcileLibrary(library, new Map(), root);
    await fs.rename(path, join(root, `${label}.mp3`));
    await reconcileLibrary(library, new Map(), root);
  }
  expect(library.all()).toHaveLength(3);
});

it("distinguishes case-only collisions from a case-insensitive self-rename", async () => {
  const from = await file("Song.mp3", "original");
  const to = join(root, "song.mp3");
  const foldsCase = await fs.stat(to).then(() => true, () => false);
  if (!foldsCase) await fs.writeFile(to, "other");
  const result = await renameTrack(library, track(from), "song");
  expect(result).toBe(foldsCase ? "renamed" : "collision");
  expect(await fs.readFile(to, "utf8")).toBe(foldsCase ? "original" : "other");
});

it("does not claim a same-name file with a conflicting size", async () => {
  await library.upsert({ ...track(join(root, "old/song.opus")), fileSize: 5 });
  const other = await file("new/song.opus", "unrelated");
  expect(await reconcileLibrary(library, undefined, root)).toMatchObject({ relinked: 0, adopted: 1 });
  expect(library.all()).toMatchObject([{ filePath: other, source: "local" }]);
});

it.each(["song.opus", "renamed.opus"])("keeps inferred matches playable without deleting %s", async name => {
  const moved = await file("new/" + name, "audio");
  await library.upsert({ ...track(join(root, "old/song.opus")), fileSize: 5 });
  expect(await reconcileLibrary(library, undefined, root)).toMatchObject({ relinked: 1 });
  const recovered = library.all()[0]!;
  expect(recovered).toMatchObject({ filePath: moved, preserveOriginal: true });
  const earlier = await file("older.opus", "audio");
  await library.upsert({ ...track(earlier, "b"), addedAt: "2020-01-01" });
  expect(await reconcileLibrary(library, undefined, root)).toMatchObject({ deletedFiles: 0 });
  const exec = vi.fn();
  await convertTracks([recovered], "mp3", { exec, libraryDir: root, library });
  expect(exec).not.toHaveBeenCalled();
  expect(await fs.readFile(moved, "utf8")).toBe("audio");
});

it.each(["size", "unsized", "shared", "linked parent", "linked file", "outside"])(
  "refuses unsafe conversion before encoding (%s)", async reason => {
    const source = await file("outside/song.opus", "audio");
    const dir = join(root, "music");
    await fs.mkdir(dir);
    const song = { ...track(source), fileSize: 5 } as Track;
    if (reason === "size") song.fileSize = 3;
    if (reason === "unsized") delete song.fileSize;
    if (reason === "linked parent") {
      await fs.symlink(dirname(source), join(dir, "alias"), "junction");
      song.filePath = join(dir, "alias/song.opus");
    }
    if (reason === "linked file") {
      song.filePath = join(dir, "song.opus");
      await fs.symlink(source, song.filePath);
    }
    await library.upsert(song);
    if (reason === "shared") await library.upsert({ ...song, id: "local:song", source: "local" });
    const exec = vi.fn();
    const libraryDir = reason === "outside" || reason.startsWith("linked") ? dir : root;
    const result = await convertTracks([song], "mp3", { exec, libraryDir, library });
    expect(result.failed).toEqual([song.filePath]);
    expect(exec).not.toHaveBeenCalled();
    expect(await fs.readFile(source, "utf8")).toBe("audio");
    if (reason === "shared") {
      await reconcileLibrary(library, undefined, root);
      expect(library.get(song.id)?.preserveOriginal).toBe(true);
    }
  },
);

it.each(["replacement", "edit", "new local claim"])("preserves the source on a mid-conversion %s", async change => {
  const source = await file("song.opus", "audio");
  const song = { ...track(source), fileSize: 5 };
  await library.upsert(song);
  const onConverted = vi.fn();
  const result = await convertTracks([song], "mp3", {
    library, libraryDir: root, onConverted,
    exec: async (_, args) => {
      await fs.writeFile(args.at(-1)!, "encoded");
      if (change === "new local claim") await library.upsert({ ...song, id: "local:song", source: "local" });
      if (change === "replacement") await fs.rename(await file("other.opus", "other"), source);
      if (change === "edit") {
        await fs.writeFile(source, "other");
        await fs.utimes(source, 1, 1);
      }
      return { ok: true, errText: "" };
    },
  });
  expect(result.failed).toEqual([source]);
  expect(onConverted).not.toHaveBeenCalled();
  expect(await fs.readFile(source, "utf8")).toBe(change === "new local claim" ? "audio" : "other");
  expect(await fs.readdir(root)).toEqual(["song.opus"]);
});

it("checks new claims on later files between conversions", async () => {
  const songs = [
    { ...track(await file("first.opus", "first")), fileSize: 5 },
    { ...track(await file("second.opus", "other"), "b"), fileSize: 5 },
  ];
  await library.upsertMany(songs);
  const result = await convertTracks(songs, "mp3", {
    library, libraryDir: root,
    exec: async (_, args) => {
      await fs.writeFile(args.at(-1)!, "encoded");
      return { ok: true, errText: "" };
    },
    onConverted: async (t, filePath, fileSize) => {
      await library.upsert({ ...t, filePath, fileSize });
      await library.upsert({ ...songs[1]!, id: "local:second", source: "local" });
    },
  });
  expect(result).toMatchObject({ converted: 1, failed: [songs[1]!.filePath] });
  expect(library.get(songs[0]!.id)?.fileSize).toBe(7);
  expect(await fs.readFile(songs[1]!.filePath, "utf8")).toBe("other");
});
