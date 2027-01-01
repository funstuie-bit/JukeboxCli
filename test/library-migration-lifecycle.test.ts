import { promises as fs, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultConfig } from "../src/config/config";
import { Library } from "../src/library/library";
import { migrateOwnerLayout } from "../src/library/migrate";
import { reconcileLibrary } from "../src/library/reconcile";
import { wipeDownloads } from "../src/library/wipe-downloads";

let root: string;
let source: string;
let destination: string;
let replacement: string;
let library: Library;
const config = () => ({ ...defaultConfig, libraryDir: root, youtubeHandle: "artist" });
const id = "youtube:artist:1";

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "library-lifecycle-")));
  source = path.join(root, "song.mp3");
  destination = path.join(root, "YouTube", "artist", "Singles", "song.mp3");
  replacement = path.join(root, "incoming");
  await fs.writeFile(source, "audio");
  await fs.writeFile(replacement, "other");
  library = Library.empty();
  await library.upsert({
    id: "youtube:1", source: "youtube", sourceTrackId: "1", title: "Song",
    filePath: source, fileSize: 5, addedAt: "2026",
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function retryAndWipe() {
  vi.restoreAllMocks();
  await reconcileLibrary(library, new Map(), root);
  const restarted = Library.empty();
  await restarted.upsertMany(JSON.parse(JSON.stringify(library.all())));
  await migrateOwnerLayout(restarted, config());
  await reconcileLibrary(restarted, new Map(), root);
  return wipeDownloads(restarted, restarted.all(), root);
}

it("preserves a source replaced while creating the owner folder", async () => {
  const mkdir = fs.mkdir;
  vi.spyOn(fs, "mkdir").mockImplementation(async (dir, options) => {
    await fs.rename(replacement, source);
    return mkdir(dir, options);
  });
  expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
  expect((await retryAndWipe()).removed).toBe(0);
  expect(await fs.readFile(source, "utf8")).toBe("other");
});

it("does not mistake a replaced hard link with identical bytes for a successful copy", async () => {
  await fs.writeFile(replacement, "audio");
  const link = fs.link;
  vi.spyOn(fs, "link").mockImplementation(async (src, dst) => {
    await link(src, dst);
    await fs.rename(replacement, dst);
  });
  expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
  expect((await retryAndWipe()).removed).toBe(0);
  expect(await fs.readFile(source, "utf8")).toBe("audio");
  expect(await fs.readFile(destination, "utf8")).toBe("audio");
});

it("retains the published copy when a failed source removal reveals a replacement", async () => {
  vi.spyOn(fs, "link").mockRejectedValueOnce(Object.assign(new Error(), { code: "EXDEV" }));
  const unlink = fs.unlink;
  vi.spyOn(fs, "unlink").mockImplementation(async file => {
    if (file !== source) return unlink(file);
    await fs.rename(replacement, source);
    throw Object.assign(new Error(), { code: "EIO" });
  });
  expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
  expect((await retryAndWipe()).removed).toBe(0);
  expect(await fs.readFile(source, "utf8")).toBe("other");
  expect(await fs.readFile(destination, "utf8")).toBe("audio");
});

it.skipIf(process.platform === "win32")("checks missing local paths that become aliases during publication", async () => {
  const alias = path.join(root, "local.mp3");
  await library.upsert({
    id: "local:1", source: "local", sourceTrackId: "1", title: "Local",
    filePath: alias, fileSize: 5, addedAt: "2025",
  });
  const stop = library.onChange(() => {
    if (library.get(id)?.filePath !== destination) return;
    stop();
    symlinkSync(source, alias);
  });
  expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
  expect((await retryAndWipe()).removed).toBe(0);
  expect(await fs.readFile(alias, "utf8")).toBe("audio");
});

it("preserves a replacement observed between wipe validation steps across a retry", async () => {
  let replaced = false;
  const realpath = fs.realpath;
  vi.spyOn(fs, "realpath").mockImplementation(async (file, options) => {
    if (file === source && !replaced) {
      replaced = true;
      await fs.rename(replacement, source);
    }
    return realpath(file, options);
  });
  expect((await wipeDownloads(library, library.all(), root)).removed).toBe(0);
  expect((await retryAndWipe()).removed).toBe(0);
  expect(await fs.readFile(source, "utf8")).toBe("other");
});

it("rechecks the source after a publication error before authorizing a retry", async () => {
  vi.spyOn(fs, "link").mockImplementationOnce(async () => {
    await fs.rename(replacement, source);
    throw Object.assign(new Error(), { code: "EIO" });
  });
  expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
  expect((await retryAndWipe()).removed).toBe(0);
  expect(await fs.readFile(source, "utf8")).toBe("other");
});

it.skipIf(process.platform === "win32")("keeps a download referenced by a second indexed download alias", async () => {
  const alias = path.join(root, "alias.mp3");
  await fs.symlink(source, alias);
  await library.upsert({
    id: "youtube:2", source: "youtube", sourceTrackId: "2", title: "Alias",
    filePath: alias, fileSize: 5, addedAt: "2025",
  });
  expect((await wipeDownloads(library, library.all(), root)).removed).toBe(0);
  expect(await fs.readFile(alias, "utf8")).toBe("audio");
});

it("retries an unchanged source after an interrupted cross-device copy", async () => {
  vi.spyOn(fs, "link").mockRejectedValue(Object.assign(new Error(), { code: "EXDEV" }));
  vi.spyOn(fs, "unlink").mockRejectedValueOnce(Object.assign(new Error(), { code: "EBUSY" }));
  expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
  expect(await fs.readFile(source, "utf8")).toBe("audio");
  expect((await migrateOwnerLayout(library, config())).moved).toBe(1);
  expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
  expect(await fs.readFile(destination, "utf8")).toBe("audio");
  expect((await retryAndWipe()).removed).toBe(1);
});

it("protects the replacement even when creating the owner folder fails", async () => {
  vi.spyOn(fs, "mkdir").mockImplementationOnce(async () => {
    await fs.rename(replacement, source);
    throw Object.assign(new Error(), { code: "EIO" });
  });
  expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
  expect((await retryAndWipe()).removed).toBe(0);
  expect(await fs.readFile(source, "utf8")).toBe("other");
});

it("does not move a legacy file reached through an aliased subdirectory", async () => {
  const outside = path.join(root, "outside");
  const dir = path.join(root, "collection");
  await fs.mkdir(outside);
  await fs.mkdir(dir);
  await fs.rename(replacement, path.join(outside, "song.mp3"));
  await fs.symlink(outside, path.join(dir, "old"), "junction");
  root = dir;
  try {
    const filePath = path.join(dir, "old", "song.mp3");
    await library.upsert({ ...library.all()[0]!, filePath });
    expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
    expect((await retryAndWipe()).removed).toBe(0);
    expect(await fs.readFile(filePath, "utf8")).toBe("other");
  } finally {
    root = path.dirname(dir);
  }
});

it("blocks destination aliases before creating folders and retries once removed", async () => {
  const outside = path.join(root, "outside");
  const alias = path.join(root, "YouTube");
  await fs.mkdir(outside);
  await fs.symlink(outside, alias, "junction");
  expect((await migrateOwnerLayout(library, config())).moved).toBe(0);
  expect(await fs.readdir(outside)).toEqual([]);
  expect(await fs.readFile(source, "utf8")).toBe("audio");
  await fs.unlink(alias);
  expect((await migrateOwnerLayout(library, config())).moved).toBe(1);
  expect(await fs.readFile(destination, "utf8")).toBe("audio");
});

it("allows an alias of the configured library root", async () => {
  const dir = path.join(root, "collection");
  const alias = path.join(root, "alias");
  await fs.mkdir(dir);
  await fs.symlink(dir, alias, "junction");
  const filePath = path.join(alias, "song.mp3");
  await fs.rename(source, filePath);
  await library.upsert({ ...library.all()[0]!, filePath });
  expect((await migrateOwnerLayout(library, { ...config(), libraryDir: alias })).moved).toBe(1);
  expect(await fs.readFile(library.get(id)!.filePath, "utf8")).toBe("audio");
});
