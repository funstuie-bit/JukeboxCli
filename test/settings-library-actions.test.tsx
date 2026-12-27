import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { act, press, renderReady } from "./ink-input";
import { makeFakeLibrary, makeStore } from "../scripts/fake-data";
import { convertTracks, type ConvertResult } from "../src/library/convert";
import type { Track } from "../src/library/types";
import { wipeDownloads } from "../src/library/wipe-downloads";
import { StoreContext } from "../src/ui/store";
import { Settings } from "../src/ui/sections/Settings";

vi.mock("../src/library/convert", async importOriginal => ({
  ...await importOriginal<typeof import("../src/library/convert")>(),
  convertTracks: vi.fn(),
}));

afterEach(() => {
  vi.mocked(convertTracks).mockReset();
  vi.restoreAllMocks();
});

function download(filePath: string, id = path.basename(filePath)): Track {
  return { id, title: id, source: "youtube", sourceTrackId: id, filePath, addedAt: "2026-01-01" };
}

it("wipes only tracked downloads in the root and preserves failed entries", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "settings-wipe-"));
  try {
    const root = path.join(base, "music");
    const folder = path.join(root, "YouTube");
    const outside = path.join(base, "music-backup");
    await fs.mkdir(folder, { recursive: true });
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(root, "Links"), "junction");
    const song = { ...download(path.join(folder, "song.mp3")), fileSize: 7 };
    const unknown = download(path.join(folder, "unknown.mp3"));
    const inferred = { ...download(path.join(folder, "inferred.mp3")), fileSize: 7, preserveOriginal: true };
    const local = { ...download(path.join(folder, "local.mp3")), source: "local" as const };
    const other = { ...download(path.join(outside, "other.mp3")), fileSize: 7 };
    const escaped = { ...download(path.join(root, "Links", "other.mp3"), "escaped"), fileSize: 7 };
    const locked = { ...download(path.join(folder, "locked.mp3")), fileSize: 7 };
    const changed = { ...download(path.join(folder, "changed.mp3")), fileSize: 300 };
    const shared = { ...song, filePath: path.join(folder, "shared.mp3"), id: "shared" };
    const alias = { ...local, filePath: path.join(folder, "alias.mp3"), id: "alias" };
    await fs.symlink(shared.filePath, alias.filePath);
    const untracked = path.join(folder, "untracked.mp3");
    const paths = [song.filePath, local.filePath, other.filePath, locked.filePath, changed.filePath, inferred.filePath, unknown.filePath, shared.filePath, untracked];
    await Promise.all(paths.map(file => fs.writeFile(file, "fixture")));
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, "unlink").mockImplementation(async file => {
      if (String(file).endsWith("locked.mp3")) throw new Error("locked");
      return unlink(file);
    });
    const tracks = [song, local, other, escaped, locked, changed, inferred, unknown, shared, alias];
    const library = makeFakeLibrary(tracks);
    library.removeMany = vi.fn(async () => {});
    expect(await wipeDownloads(library, tracks, root)).toEqual({ removed: 1, skipped: 6, failed: 1 });
    expect(library.removeMany).toHaveBeenCalledWith([song.id]);
    await expect(fs.stat(song.filePath)).rejects.toMatchObject({ code: "ENOENT" });
    for (const file of paths.slice(1)) expect(await fs.readFile(file, "utf8")).toBe("fixture");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

async function openSetting(store: ReturnType<typeof makeStore>, label: string) {
  const view = await renderReady(<StoreContext.Provider value={store}><Settings /></StoreContext.Provider>);
  for (let i = 0; i < 18 && !view.lastFrame()?.includes("❯ " + label); i++) await press(view, "\x1b[B");
  expect(view.lastFrame()).toContain("❯ " + label);
  await press(view, "\r");
  return view;
}

it("keeps invalid pacing input editable and accepts zero", async () => {
  const store = makeStore({ setConfig: vi.fn() });
  const view = await openSetting(store, "Download pacing");
  for (const invalid of ["1x", "2.3", "-1", "9007199254740992"]) {
    await press(view, "\x15");
    await press(view, invalid);
    await press(view, "\r");
    expect(view.lastFrame()).toContain("whole number");
    expect(store.setConfig).not.toHaveBeenCalled();
  }
  await press(view, "\x15");
  await press(view, "0");
  await press(view, "\r");
  expect(store.setConfig).toHaveBeenCalledWith(expect.objectContaining({ sleepInterval: 0 }));
});

it("stops conversion on unmount and holds the lock until the current file finishes", async () => {
  const song = download("song.flac");
  const local = { ...download("local.flac"), source: "local" as const };
  const store = makeStore({ library: makeFakeLibrary([song, local]), setCaptureMode: vi.fn() });
  let finish!: (result: ConvertResult) => void;
  const run = new Promise<ConvertResult>(resolve => { finish = resolve; });
  const convert = vi.mocked(convertTracks).mockReturnValueOnce(run);
  const first = await openSetting(store, "Convert library");
  await press(first, "\r");
  expect(store.setCaptureMode).toHaveBeenLastCalledWith("busy");
  const [tracks, , options] = convert.mock.calls[0]!;
  expect(tracks).toEqual([song]);
  expect(options?.shouldStop?.()).toBe(false);
  await act(async () => first.unmount());
  expect(options?.shouldStop?.()).toBe(true);
  const second = await openSetting(store, "Convert library");
  await press(second, "\r");
  expect(second.lastFrame()).toContain("still finishing");
  expect(convert).toHaveBeenCalledTimes(1);
  await act(async () => finish({ converted: 1, failed: [], stopped: true, missingEncoder: false }));
  convert.mockRejectedValueOnce(new Error("fixture"));
  await press(second, "\r");
  await press(second, "\r");
  expect(convert).toHaveBeenCalledTimes(2);
  expect(second.lastFrame()).toContain("operation interrupted");
});

it("keeps conversion locked after Escape until the current file finishes", async () => {
  const store = makeStore({ library: makeFakeLibrary([download("song.flac")]), setCaptureMode: vi.fn() });
  let finish!: (result: ConvertResult) => void;
  const run = new Promise<ConvertResult>(resolve => { finish = resolve; });
  const convert = vi.mocked(convertTracks).mockReturnValueOnce(run);
  const view = await openSetting(store, "Convert library");
  await press(view, "\r");
  await press(view, "\x1b");
  await vi.waitFor(() => expect(convert.mock.calls[0]![2]?.shouldStop?.()).toBe(true));
  expect(store.setCaptureMode).toHaveBeenLastCalledWith("busy");
  await act(async () => finish({ converted: 1, failed: [], stopped: true, missingEncoder: false }));
  expect(store.setCaptureMode).toHaveBeenLastCalledWith("picker");
});

it("locks navigation during wipe and releases it on a playback failure", async () => {
  const store = makeStore({ library: makeFakeLibrary([]), setCaptureMode: vi.fn() });
  store.queue.clearAll = vi.fn();
  let fail!: (reason: Error) => void;
  const stopping = new Promise<void>((_, reject) => { fail = reject; });
  store.playback.stop = vi.fn(() => stopping);
  const view = await openSetting(store, "Wipe all");
  await press(view, "\x1b[B");
  await press(view, "\r");
  expect(store.playback.stop).toHaveBeenCalledOnce();
  expect(store.setCaptureMode).toHaveBeenLastCalledWith("busy");
  await act(async () => fail(new Error("fixture")));
  expect(store.setCaptureMode).toHaveBeenLastCalledWith("none");
  expect(view.lastFrame()).toContain("operation interrupted");
});
