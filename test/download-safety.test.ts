import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig } from "../src/config/config";
import { queueFile } from "../src/config/paths";
import { DownloadQueue } from "../src/download/queue";
import { loadQueue, saveQueue, saveQueueSync } from "../src/download/persist";
import { Library } from "../src/library/library";
import { downloadTrack, enumerate } from "../src/ytdlp/ytdlp";
import { audioFormatArgs, sanitizeName } from "../src/ytdlp/args";

vi.mock("../src/ytdlp/ytdlp", () => ({
  downloadTrack: vi.fn(),
  enumerate: vi.fn(),
}));
vi.mock("../src/util/recover-path", () => ({ findDownloadedFile: async (path: string) => path }));

let root: string;
let library: Library;
let queue: DownloadQueue;

function job(id: string, title = id) {
  return { source: "youtube" as const, sourceLabel: "YouTube",
    track: { id, title, downloadUrl: "fixture", playlistTitle: "Set" } };
}

async function saved(id: string, title = id) {
  const filePath = join(root, `${id}.mp3`);
  await fs.writeFile(filePath, "audio");
  await library.upsert({ id: `youtube:${id}`, source: "youtube", sourceTrackId: id,
    title, filePath, addedAt: new Date().toISOString() });
  return filePath;
}

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "jukebox-queue-"));
  library = Library.empty();
  queue = new DownloadQueue({ ...defaultConfig, libraryDir: root }, library, 1);
});
afterEach(async () => {
  queue.suspend();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it("restores indexed copies and title repairs, dropping damaged and completed rows", async () => {
  await saved("copy");
  await saved("repair", "123");
  await saved("done");
  const paused = { ...job("copy"), status: "paused" };
  const repair = { ...job("repair"), status: "paused" };
  const done = { ...job("done"), status: "pending" };
  repair.track.playlistTitle = done.track.playlistTitle = "";
  await fs.mkdir(dirname(queueFile), { recursive: true });
  await fs.writeFile(queueFile, JSON.stringify({ version: 1, items: [
    null, {}, { ...paused, track: {} }, { ...paused, track: { ...paused.track, id: 1 } }, paused, repair, done,
  ] }));
  const rows = await loadQueue();
  expect(rows).toHaveLength(3);
  queue.restore(rows);
  expect(queue.getItems().map(i => i.track.id)).toEqual(["copy", "repair"]);
  expect(queue.stats().paused).toBe(2);
});

it("prevents delayed and queued background snapshots from overwriting a synchronous save", async () => {
  const original = fs.writeFile;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const writing = new Promise<void>(resolve => { started = resolve; });
  vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => {
    started();
    await blocked;
    await original(...args);
  });
  const row = (id: string) => ({ ...job(id), id, status: "paused" as const, percent: 0 });
  const first = saveQueue([row("first")]);
  await writing;
  const second = saveQueue([row("second")]);
  saveQueueSync([row("final")]);
  release();
  await Promise.all([first, second]);
  expect((await loadQueue()).map(i => i.track.id)).toEqual(["final"]);
});

it.each(["original", "audio"])("only indexes an existing playlist copy if bytes match (%s)", async data => {
  await saved("saved");
  const target = join(root, "YouTube", "Set", "saved.mp3");
  await fs.mkdir(dirname(target), { recursive: true });
  await fs.writeFile(target, data);
  queue.enqueue([job("saved")]);
  await vi.waitFor(() => expect(queue.activeCount).toBe(0));
  expect(library.all()).toHaveLength(data === "audio" ? 2 : 1);
  expect(queue.stats().failed).toBe(data === "audio" ? 0 : 1);
  expect(await fs.readFile(target, "utf8")).toBe(data);
});

it("cancels an in-flight playlist copy before publication", async () => {
  await saved("saved");
  const original = fs.copyFile;
  vi.spyOn(fs, "copyFile").mockImplementationOnce(async (...args) => {
    await original(...args);
    queue.cancelAll();
  });
  queue.enqueue([job("saved")]);
  await vi.waitFor(() => expect(queue.activeCount).toBe(0));
  expect(queue.stats().canceled).toBe(1);
  expect(await fs.readdir(join(root, "YouTube", "Set"))).toEqual([]);
  expect(library.all()).toHaveLength(1);
});

it.each(["cancelAll", "clearAll"] as const)("bounds and cancels indexed probes on %s", async action => {
  const jobs = ["1", "2", "3"].map(id => job(id));
  for (const { track } of jobs) await saved(track.id);
  const probe = vi.mocked(enumerate).mockImplementation(async (_, opts) =>
    new Promise((_, reject) => opts!.signal!.addEventListener("abort", () => reject(new Error("abort")))));
  queue.enqueue(jobs);
  expect(queue.stats()).toMatchObject({ downloading: 1, pending: 2 });
  const signal = probe.mock.calls[0]![1]!.signal!;
  queue[action]();
  expect(signal.aborted).toBe(true);
  await vi.waitFor(() => expect(queue.activeCount).toBe(0));
  expect(queue.stats().done).toBe(0);
  expect(library.all()).toHaveLength(3);
  expect(probe).toHaveBeenCalledTimes(1);
});

it("keeps the queued name when a probed title collides on disk", async () => {
  await saved("123");
  await fs.writeFile(join(root, "Other.mp3"), "other");
  vi.mocked(enumerate).mockResolvedValue({ entries: [{ id: "123", title: "Other" }] });
  const input = job("123");
  input.track.playlistTitle = "";
  queue.enqueue([input]);
  const row = queue.getItems()[0]!;
  await vi.waitFor(() => expect(queue.activeCount).toBe(0));
  expect(row.track.title).toBe("123");
  expect(library.get("youtube:123")!.title).toBe("123");
});

it("does not count cleared completions toward the ETA of a new run", async () => {
  vi.mocked(downloadTrack)
    .mockResolvedValueOnce({ status: "downloaded", meta: { id: "song", title: "song", filepath: join(root, "song.mp3") } })
    .mockRejectedValueOnce(new Error("404"))
    .mockImplementationOnce(() => new Promise(() => {}));
  queue.enqueue([job("song"), job("bad")]);
  await vi.waitFor(() => expect(queue.activeCount).toBe(0));
  expect(queue.stats()).toMatchObject({ done: 1, failed: 1 });
  queue.enqueue([job("fresh")]);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3000);
  expect(queue.stats().etaSeconds).toBeUndefined();
});

it("clearing the queue also resets the failure streak", async () => {
  vi.stubEnv("SOUNDCLI_FAILURE_STREAK", "2");
  vi.mocked(downloadTrack).mockRejectedValue(new Error("404"));
  queue.enqueue([job("one")]);
  await vi.waitFor(() => expect(queue.stats().failed).toBe(1));
  queue.clearAll();
  queue.enqueue([job("two")]);
  await vi.waitFor(() => expect(queue.stats().failed).toBe(1));
  expect(queue.stats().rateLimited).toBe(false);
});

it.each([["mp3", "libmp3lame"], ["m4a", "aac"], ["opus", "libopus"], ["flac", "flac"],
  ["vorbis", "libvorbis"], ["wav", "pcm_s16le"]])("selects the requested %s encoder", (audioFormat, codec) => {
  const args = audioFormatArgs({ audioFormat, reencodeAudio: true, audioQuality: "4" });
  expect(args).toContain(`ExtractAudio+ffmpeg_o:-c:a ${codec}`);
  expect(args).toContain("4");
});

it.each([".", " .. "])("prevents a reserved folder segment %s", name => {
  expect(sanitizeName(name)).toBe("track");
});
