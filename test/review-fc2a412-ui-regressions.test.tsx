import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "ink-testing-library";
import { ThemeProvider } from "@inkjs/ui";
import { act, press, renderReady } from "./ink-input";
import { App } from "../src/ui/App";
import { uiTheme } from "../src/ui/theme";
import { StoreContext } from "../src/ui/store";
import { NowPlayingBar } from "../src/ui/components/NowPlayingBar";
import { ListeningQueue } from "../src/ui/views/ListeningQueue";
import { makeFakeLibrary, makeStore } from "../scripts/fake-data";
import { convertTracks, type ConvertResult } from "../src/library/convert";
import { moveLibraryDir, type MoveResult } from "../src/library/move-library";
import { wipeDownloads } from "../src/library/wipe-downloads";
import { reconcileLibrary } from "../src/library/reconcile";
import { Playback } from "../src/player/playback";
import { MAX_SESSION_TRACKS } from "../src/player/session";
import type { Config } from "../src/config/config";
import type { Track } from "../src/library/types";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const state = vi.hoisted(() => ({
  tracks: [] as Track[],
  libraryDir: "",
  library: null as ReturnType<typeof makeFakeLibrary> | null,
}));

vi.mock("../src/ui/hooks/useMouseWheel", () => ({ useMouseWheel: () => {} }));
vi.mock("../src/bin/binaries", () => ({
  ensureBinaries: async () => ({ mpv: "fixture", ffmpeg: "", ffprobe: "", ytDlp: "" }),
}));
vi.mock("../src/config/config", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/config/config")>();
  return {
    ...actual,
    loadConfig: async () => ({
      ...actual.defaultConfig,
      libraryDir: state.libraryDir || actual.defaultConfig.libraryDir,
      firstRunComplete: true,
      ytdlpAutoUpdate: false,
    }),
    saveConfig: async (_cfg: Config) => {},
  };
});
vi.mock("../src/library/migrate", () => ({ migrateOwnerLayout: async () => ({ backfilled: 0, moved: 0 }) }));
vi.mock("../src/library/reconcile", () => ({
  reconcileLibrary: vi.fn(async () => ({
    prunedMissing: 0, mergedDuplicates: 0, deletedFiles: 0, relinked: 0, adopted: 0, healedOwners: 0,
  })),
}));
vi.mock("../src/library/library", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/library/library")>();
  return {
    Library: {
      load: async () => {
        const lib = actual.Library.empty();
        if (state.tracks.length) await lib.upsertMany(state.tracks);
        state.library = lib as never;
        return lib;
      },
    },
  };
});
vi.mock("../src/library/convert", async importOriginal => ({
  ...await importOriginal<typeof import("../src/library/convert")>(),
  convertTracks: vi.fn(),
}));
vi.mock("../src/library/move-library", async importOriginal => ({
  ...await importOriginal<typeof import("../src/library/move-library")>(),
  moveLibraryDir: vi.fn(),
}));
vi.mock("../src/library/wipe-downloads", async importOriginal => ({
  ...await importOriginal<typeof import("../src/library/wipe-downloads")>(),
  wipeDownloads: vi.fn(),
}));
vi.mock("../src/player/mpv", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    MpvPlayer: class extends EventEmitter {
      setInitialVolume() {}
      async setEqualizer() {}
      async setReplayGain() {}
      async setLoudnessNorm() {}
      async setSpeed() {}
      async loadMedia() {}
      async clearNext() {}
      async preloadNext() {}
      async playPrepared() { return false; }
      async command() {}
      async getVolume() { return 100; }
      async stop() {}
      quit() {}
    },
  };
});

function setColumns(view: Awaited<ReturnType<typeof renderReady>>, cols: number, rows = 30) {
  Object.defineProperty(view.stdout, "columns", { value: cols, configurable: true });
  Object.defineProperty(view.stdout, "rows", { value: rows, configurable: true });
  view.stdout.emit("resize");
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.tracks = [];
  state.library = null;
});

async function bootApp() {
  const view = await renderReady(<ThemeProvider theme={uiTheme}><App /></ThemeProvider>);
  setColumns(view, 100, 30);
  await vi.waitFor(() => {
    const frame = view.lastFrame() ?? "";
    expect(frame).not.toContain("Getting your music ready");
    expect(frame).toContain("START LISTENING");
  });
  return view;
}

async function openSettingsItem(view: Awaited<ReturnType<typeof renderReady>>, label: string) {
  await vi.waitFor(async () => {
    if (!view.lastFrame()?.includes("Audio format")) {
      await press(view, "9");
    }
    expect(view.lastFrame()).toContain("Audio format");
  });
  for (let i = 0; i < 20 && !view.lastFrame()?.includes("❯ " + label); i++) {
    await press(view, "\x1b[B");
  }
  expect(view.lastFrame()).toContain("❯ " + label);
  await press(view, "\r");
}

describe("Finding 3: terminal resize never bypasses library busy lock", () => {
  it("keeps conversion locked across 100->40->100 resize, blocks reconcile, and restores input on completion", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-lock-conv-"));
    try {
      state.libraryDir = dir;
      state.tracks = [{
        id: "youtube:a", source: "youtube", sourceTrackId: "a",
        title: "Song A", filePath: path.join(dir, "a.flac"), fileSize: 100, addedAt: "2026-01-01",
      }];
      let finish!: (res: ConvertResult) => void;
      vi.mocked(convertTracks).mockReturnValueOnce(new Promise<ConvertResult>(r => { finish = r; }));

      const view = await bootApp();
      await openSettingsItem(view, "Convert library");
      await press(view, "\r"); // start conversion
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Converting library"));
      const scansBefore = vi.mocked(reconcileLibrary).mock.calls.length;

      // Shrink to 40 cols (would trigger mini mode if not busy), press 1, restore 100 cols.
      await act(async () => setColumns(view, 40, 30));
      await press(view, "1");
      await act(async () => setColumns(view, 100, 30));

      expect(view.lastFrame()).toContain("Converting library");
      expect(vi.mocked(reconcileLibrary).mock.calls.length).toBe(scansBefore);

      // Complete conversion -> Esc leaves summary -> 1 opens Library again.
      await act(async () => finish({ converted: 1, failed: [], stopped: false, missingEncoder: false }));
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Converted 1 songs"));
      await press(view, "\x1b");
      await press(view, "1");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Library"));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps wipe locked across resize and restores input after failure", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-lock-wipe-"));
    try {
      state.libraryDir = dir;
      let failWipe!: (err: Error) => void;
      vi.mocked(wipeDownloads).mockReturnValueOnce(new Promise<Awaited<ReturnType<typeof wipeDownloads>>>((_r, rej) => { failWipe = rej; }));

      const view = await bootApp();
      await openSettingsItem(view, "Wipe all");
      await press(view, "\x1b[B");
      await press(view, "\r");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Deleting downloads"));
      const scansBefore = vi.mocked(reconcileLibrary).mock.calls.length;

      await act(async () => setColumns(view, 40, 30));
      await press(view, "1");
      await act(async () => setColumns(view, 100, 30));
      expect(view.lastFrame()).toContain("Deleting downloads");
      expect(vi.mocked(reconcileLibrary).mock.calls.length).toBe(scansBefore);

      await act(async () => failWipe(new Error("boom")));
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Library operation interrupted"));
      await press(view, "1");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Library"));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps folder move locked across resize and restores input on completion", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "ui-lock-move-"));
    const oldDir = path.join(base, "old");
    const newDir = path.join(base, "new");
    await fs.mkdir(oldDir, { recursive: true });
    try {
      state.libraryDir = oldDir;
      let finishMove!: (res: MoveResult) => void;
      vi.mocked(moveLibraryDir).mockReturnValueOnce(new Promise<MoveResult>(r => { finishMove = r; }));

      const view = await bootApp();
      await openSettingsItem(view, "Move music folder");
      await press(view, "\x15");
      await press(view, newDir);
      await press(view, "\r");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Move everything"));
      await press(view, "\x1b[B");
      await press(view, "\r");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Moving music folder"));
      const scansBefore = vi.mocked(reconcileLibrary).mock.calls.length;

      await act(async () => setColumns(view, 40, 30));
      await press(view, "1");
      await act(async () => setColumns(view, 100, 30));
      expect(view.lastFrame()).toContain("Moving music folder");
      expect(vi.mocked(reconcileLibrary).mock.calls.length).toBe(scansBefore);

      await act(async () => finishMove({
        totalFiles: 0, movedFiles: 0, failures: [], movedPaths: new Map(),
      }));
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Settings"));
      await press(view, "1");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Library"));
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("cancels and drains an in-progress startup scan before moving files so both IDs retain metadata", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "ui-scan-move-"));
    const oldDir = path.join(base, "old");
    const newDir = path.join(base, "new");
    await fs.mkdir(oldDir, { recursive: true });
    const f1 = path.join(oldDir, "one.mp3");
    const f2 = path.join(oldDir, "two.mp3");
    await fs.writeFile(f1, "111");
    await fs.writeFile(f2, "222");
    try {
      state.libraryDir = oldDir;
      state.tracks = [
        { id: "youtube:one", source: "youtube", sourceTrackId: "one", title: "One", artist: "Artist 1", filePath: f1, fileSize: 3, addedAt: "2026-01-01" },
        { id: "youtube:two", source: "youtube", sourceTrackId: "two", title: "Two", artist: "Artist 2", filePath: f2, fileSize: 3, addedAt: "2026-01-02" },
      ];

      // Startup reconcile stays pending until aborted by Settings' beginLibraryWrite().
      let scanAborted = false;
      let scanFinished = false;
      let moveSawScanFinished = false;
      vi.mocked(reconcileLibrary).mockImplementationOnce(async (_lib, _cache, _root, signal) => {
        await new Promise<void>(resolve => {
          if (signal?.aborted) { scanAborted = true; resolve(); return; }
          signal?.addEventListener("abort", () => { scanAborted = true; resolve(); }, { once: true });
        });
        scanFinished = true;
        return { prunedMissing: 0, mergedDuplicates: 0, deletedFiles: 0, relinked: 0, adopted: 0, healedOwners: 0 };
      });

      const realMove = (await vi.importActual<typeof import("../src/library/move-library")>("../src/library/move-library")).moveLibraryDir;
      vi.mocked(moveLibraryDir).mockImplementationOnce(async (from, to, opts) => {
        moveSawScanFinished = scanFinished;
        return realMove(from, to, opts);
      });

      const view = await bootApp();
      await openSettingsItem(view, "Move music folder");
      await press(view, "\x15");
      await press(view, newDir);
      await press(view, "\r");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("Move everything"));
      await press(view, "\x1b[B");
      await press(view, "\r");
      await vi.waitFor(() => {
        expect(state.library!.get("youtube:one")?.filePath).toBe(path.join(newDir, "one.mp3"));
        expect(state.library!.get("youtube:two")?.filePath).toBe(path.join(newDir, "two.mp3"));
      }, { timeout: 5000 });

      expect(scanAborted).toBe(true);
      expect(moveSawScanFinished).toBe(true);
      expect(state.library!.get("youtube:one")).toMatchObject({ title: "One", artist: "Artist 1", filePath: path.join(newDir, "one.mp3") });
      expect(state.library!.get("youtube:two")).toMatchObject({ title: "Two", artist: "Artist 2", filePath: path.join(newDir, "two.mp3") });
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("immediately replaces wipe confirmation with noninteractive progress while draining a slow scan", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-scan-cancel-wipe-"));
    let releaseScan!: () => void;
    const scanHold = new Promise<void>(r => { releaseScan = r; });
    try {
      state.libraryDir = dir;
      const file = path.join(dir, "a.mp3");
      await fs.writeFile(file, "abc");
      state.tracks = [{
        id: "youtube:a", source: "youtube", sourceTrackId: "a", title: "Song",
        filePath: file, fileSize: 3, addedAt: "2026-01-01",
      }];
      vi.mocked(reconcileLibrary).mockImplementationOnce(async () => {
        await scanHold;
        return { prunedMissing: 0, mergedDuplicates: 0, deletedFiles: 0, relinked: 0, adopted: 0, healedOwners: 0 };
      });
      const realWipe = await vi.importActual<typeof import("../src/library/wipe-downloads")>("../src/library/wipe-downloads");
      vi.mocked(wipeDownloads).mockImplementationOnce(realWipe.wipeDownloads);

      const view = await bootApp();
      await openSettingsItem(view, "Wipe all");
      await press(view, "\x1b[B");
      await press(view, "\r");
      // Confirmation must already be gone while waiting for the scan to drain.
      expect(view.lastFrame()).toContain("Deleting downloads");
      expect(view.lastFrame()).not.toContain("‹ Cancel");
      expect(wipeDownloads).not.toHaveBeenCalled();

      // Up + Enter must not act as Cancel or return to menu.
      await press(view, "\x1b[A");
      await press(view, "\r");
      expect(view.lastFrame()).toContain("Deleting downloads");

      await act(async () => releaseScan());
      await vi.waitFor(() => expect(wipeDownloads).toHaveBeenCalledOnce());
    } finally {
      releaseScan?.();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Finding 6: search on empty Playlists never traps keyboard input", () => {
  it("allows 2 -> / -> Escape -> 1 to open Library on an empty library", async () => {
    state.tracks = [];
    const view = await bootApp();
    await press(view, "2");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("No playlists yet."));

    await press(view, "/");
    await press(view, "\x1b");
    await press(view, "1");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Library"));
  });

  it("releases text capture if the last playlist disappears while filtering", async () => {
    state.tracks = [{
      id: "youtube:only", source: "youtube", sourceTrackId: "only",
      title: "Only Song", playlist: "Lonely Set", filePath: "/tmp/only.mp3", addedAt: "2026-01-01",
    }];
    const view = await bootApp();
    await press(view, "2");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Lonely Set"));

    await press(view, "/");
    await act(async () => {
      await state.library!.remove("youtube:only");
    });
    await vi.waitFor(() => expect(view.lastFrame()).toContain("No playlists yet."));

    // Capture must be released so 1 immediately navigates to Library.
    await press(view, "1");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Library"));
  });
});

describe("Finding 11 (UI): large queue keeps playback bar readable and shows cap in Queue", () => {
  it("renders track title in NowPlayingBar after next and shows 50,000 cap on Queue screen", async () => {
    const playback = new Playback(null, () => {});
    const list = Array.from({ length: MAX_SESSION_TRACKS + 1 }, (_, i) => ({
      id: `t${i}`, title: `Track ${i}`, artist: "Artist", source: "local" as const,
      sourceTrackId: `t${i}`, filePath: "fixture", addedAt: "",
    }));
    await playback.play(list[0]!, list, 0);
    await playback.next();

    const store = makeStore({ playback, contentWidth: 90, listRows: 15 });
    const bar = await renderReady(
      <StoreContext.Provider value={store}><NowPlayingBar /></StoreContext.Provider>,
    );
    expect(bar.lastFrame()).toContain("Track 1");
    expect(bar.lastFrame()).not.toContain("50,000");

    const queueView = await renderReady(
      <StoreContext.Provider value={store}><ListeningQueue height={15} width={90} active /></StoreContext.Provider>,
    );
    expect(queueView.lastFrame()).toContain("50,000");
  });
});
