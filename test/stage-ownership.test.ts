import { DownloadQueue } from "../src/download/queue";
import { Library } from "../src/library/library";
import { defaultConfig } from "../src/config/config";
import { loadQueue, saveQueueSync, snapshotItems } from "../src/download/persist";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { moveLibraryDir } from "../src/library/move-library";
import {
  canResumeStage, currentStageMoveSeq, discardStageRecord, resolveMovedStages,
  restoreStageRecords, snapshotStage, type StageRecord,
} from "../src/ytdlp/stage";

let root: string;
const name = ".jukebox-stage-0123456789abcdef";
const part = "track.mp3.part";

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "stage-ownership-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function claim(): Promise<StageRecord> {
  const dir = join(root, "library", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, part), "ours");
  const { dev, ino } = await lstat(dir);
  const owned = snapshotStage({ dir, name, dev, ino, transfer: name });
  if (!owned) throw new Error("Could not snapshot the fixture");
  return owned;
}

it("refuses a same-size replacement even when the stage directory is unchanged", async () => {
  const owner = await claim();
  expect(canResumeStage(owner, name)).toBe(true);
  expect(canResumeStage(owner, ".jukebox-stage-fedcba9876543210")).toBe(false);
  const file = join(owner.dir, part);
  await rename(file, join(root, "saved"));
  await writeFile(file, "them");
  expect(canResumeStage(owner, name)).toBe(false);
  await discardStageRecord(owner);
  expect(await readFile(file, "utf8")).toBe("them");
});

it("spares a partial merged into the receiving queue's stage", async () => {
  const owner = await claim();
  const incoming = join(root, "incoming", name);
  await mkdir(incoming, { recursive: true });
  await writeFile(join(incoming, "other.part"), "other");
  const result = await moveLibraryDir(join(root, "incoming"), join(root, "library"));
  expect(result.movedFiles).toBe(1);
  expect(canResumeStage(owner, name)).toBe(false);
  await discardStageRecord(owner);
  await expect(lstat(join(owner.dir, part))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(owner.dir, "other.part"), "utf8")).toBe("other");
});

it("tracks both halves of a partially successful move and a subsequent rename", async () => {
  const dir = join(root, "library", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "info.ytdl"), "metadata");
  const owner = await claim();
  const seq = currentStageMoveSeq();
  const incoming = join(root, "new", name);
  await mkdir(incoming, { recursive: true });
  await writeFile(join(incoming, part), "foreign");
  const first = await moveLibraryDir(join(root, "library"), join(root, "new"));
  expect(first.movedFiles).toBe(1);
  expect(first.failures).toEqual([join(dir, part)]);
  await moveLibraryDir(join(root, "new"), join(root, "third"));
  const records = resolveMovedStages(owner, seq);
  expect(records).toHaveLength(2);
  for (const record of records) await discardStageRecord(record);
  await expect(lstat(join(dir, part))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(join(root, "third", name, "info.ytdl"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(root, "third", name, part), "utf8")).toBe("foreign");
});

it("does not transfer a claim when the source stage was replaced before a merge", async () => {
  const owner = await claim();
  const seq = currentStageMoveSeq();
  await rename(owner.dir, join(root, "saved"));
  await mkdir(owner.dir);
  await writeFile(join(owner.dir, part), "other");
  await mkdir(join(root, "new", name), { recursive: true });
  const result = await moveLibraryDir(join(root, "library"), join(root, "new"));
  expect(result.movedFiles).toBe(1);
  for (const record of resolveMovedStages(owner, seq)) await discardStageRecord(record);
  expect(await readFile(join(root, "new", name, part), "utf8")).toBe("other");
});

it("follows a stage move already holding the lock when cleanup starts", async () => {
  const owner = await claim();
  let cleanup: Promise<void> | undefined;
  const result = await moveLibraryDir(join(root, "library"), join(root, "new"), {
    rename: async (from, to) => {
      cleanup = discardStageRecord(owner);
      await rename(from, to);
    },
  });
  expect(result.movedFiles).toBe(1);
  expect(cleanup).toBeDefined();
  await cleanup;
  await expect(lstat(join(root, "new", name, part))).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains both files when a split transfer returns to its original folder and is restored", async () => {
  const base = join(root, "library");
  const dir = join(base, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "info.ytdl"), "metadata");
  const owner = await claim();
  const config = { ...defaultConfig, libraryDir: base };
  const queue = new DownloadQueue(config, Library.empty(), 1);
  queue.restore([{
    source: "link", sourceLabel: "Links", status: "paused", stageRecords: [owner],
    track: { id: "1", title: "song", downloadUrl: "https://example.invalid/song" },
  }]);
  const other = join(root, "other");
  await mkdir(join(other, name), { recursive: true });
  await writeFile(join(other, name, part), "foreign");
  await moveLibraryDir(base, other);
  await moveLibraryDir(other, base);
  const restored = new DownloadQueue(config, Library.empty(), 1);
  queue.suspend();
  restored.restore(snapshotItems([...queue.getItems()]));
  restored.cancelAll();
  await vi.waitFor(async () => {
    await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });
  expect(await readFile(join(other, name, part), "utf8")).toBe("foreign");
  restored.suspend();
});

it("retains a legacy paused job without adopting files found after the last shutdown", async () => {
  const { files, transfer, ...directory } = await claim();
  expect(files).toHaveLength(1);
  expect(transfer).toBe(name);
  saveQueueSync([{
    id: "q1", source: "link", sourceLabel: "Links", status: "paused", percent: 0,
    stageRecords: [directory], track: { id: "1", title: "song", downloadUrl: "https://example.invalid/song" },
  }]);
  const saved = await loadQueue();
  expect(saved).toHaveLength(1);
  expect(saved[0]?.status).toBe("paused");
  expect(saved[0]?.stageRecords).toBeUndefined();
  expect(saved[0]?.stageNames).toBeUndefined();
});

it("restores the moved partial even when the queue snapshot predates the move", async () => {
  const owner = await claim();
  const destination = join(root, "new");
  await moveLibraryDir(join(root, "library"), destination);
  const restored = restoreStageRecords([owner]);
  expect(restored).toHaveLength(1);
  expect(restored[0]!.dir).toBe(join(destination, name));
  expect(canResumeStage(restored[0]!, name)).toBe(true);
});

it("follows a legacy file-only claim for cleanup without granting resume rights", async () => {
  const owner = await claim();
  const records = restoreStageRecords([{ dir: owner.dir, name, mergedFiles: owner.files }]);
  expect(records).toHaveLength(1);
  expect(canResumeStage(records[0]!, name)).toBe(false);
  const seq = currentStageMoveSeq();
  await writeFile(join(owner.dir, "another.part"), "foreign");
  await moveLibraryDir(join(root, "library"), join(root, "new"));
  await discardStageRecord(records[0]!, seq);
  const dir = join(root, "new", name);
  await expect(lstat(join(dir, part))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(dir, "another.part"), "utf8")).toBe("foreign");
});

it.each(["finish", "cancel", "pause", "suspend"])("handles %s when a paused track appeared in the library", async action => {
  const owner = await claim();
  const library = Library.empty();
  const libraryDir = join(root, "library");
  const queue = new DownloadQueue({ ...defaultConfig, libraryDir }, library, 1);
  queue.restore([{
    source: "youtube", sourceLabel: "YouTube", status: "paused", stageRecords: [owner],
    track: { id: "1", title: "song", downloadUrl: "https://example.invalid/song" },
  }]);
  const filePath = join(libraryDir, "song.mp3");
  await writeFile(filePath, "done");
  await library.upsert({
    id: "youtube:1", source: "youtube", sourceTrackId: "1", title: "song",
    filePath, fileSize: 4, addedAt: "2026-01-01",
  });
  queue.resumeAll();
  if (action === "cancel") queue.cancelAll();
  if (action === "pause") queue.pauseAll();
  if (action === "suspend") queue.suspend();
  await vi.waitFor(() => expect(queue.activeCount).toBe(0));
  const file = join(owner.dir, part);
  if (action === "pause" || action === "suspend") {
    expect(queue.stats().paused).toBe(1);
    expect(await readFile(file, "utf8")).toBe("ours");
  } else {
    expect(queue.stats()[action === "cancel" ? "canceled" : "skipped"]).toBe(1);
    await vi.waitFor(async () => {
      await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    });
  }
  expect(await readFile(filePath, "utf8")).toBe("done");
  queue.suspend();
});
