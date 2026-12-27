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
  const result = await convertTracks([track(source)], "mp3", {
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
