import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { defaultConfig, loadConfig, saveConfig, consumeConfigNotice } from "../src/config/config";
import { configFile } from "../src/config/paths";
import { DownloadQueue } from "../src/download/queue";
import { restorableItems, snapshotItems } from "../src/download/persist";
import { Library } from "../src/library/library";
import { migrateOwnerLayout } from "../src/library/migrate";
import { moveLibraryDir } from "../src/library/move-library";
import { reconcileLibrary } from "../src/library/reconcile";
import { renameTrack } from "../src/library/rename";
import { libId, type Track } from "../src/library/types";
import { sanitizeBindings, validBindings } from "../src/ui/shortcuts";
import { detectInput, describePasteLink } from "../src/sources/detect";
import { ownerFromTrackUrl } from "../src/sources/enqueue-url";
import { normalizeHandle, ownerFromHandle } from "../src/sources/handle";
import { wipeDownloads } from "../src/library/wipe-downloads";
import { feedsFromPlaylist } from "../src/player/feeds";
import { readStations, saveStation, stationTrack } from "../src/player/stations";
import { trackFromUrl } from "../src/player/url";
import { MAX_SESSION_TRACKS } from "../src/player/session";
import { Playback } from "../src/player/playback";
import { ffmpegReencodeSpec } from "../src/ytdlp/args";
import { downloadTrack } from "../src/ytdlp/ytdlp";
import { discardStageDir, isValidStageName, stageLocationFor, withStageLock } from "../src/ytdlp/stage";
import * as binaries from "../src/bin/binaries";
import * as ytdlpFetch from "../src/bin/ytdlp-fetch";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "jukebox-review-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function hasRealTool(cmd: string, extraArgs?: string[]): boolean {
  try {
    execFileSync(cmd, extraArgs ?? [cmd.endsWith("ffmpeg") ? "-version" : "--version"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function hasModernYtDlp(): boolean {
  try {
    return execFileSync("yt-dlp", ["--help"], { encoding: "utf8", timeout: 15_000 }).includes("--js-runtimes");
  } catch {
    return false;
  }
}

const CAN_RUN_OFFLINE = hasRealTool("ffmpeg") && hasModernYtDlp();

describe("Finding 1: concurrent title repairs never overwrite distinct recordings", () => {
  async function runGatedRenameRace(mode: "restore" | "enqueue") {
    const library = Library.empty();
    const f1 = path.join(root, "111.mp3");
    const f2 = path.join(root, "222.mp3");
    await fs.writeFile(f1, "111");
    await fs.writeFile(f2, "222");
    const now = new Date().toISOString();
    await library.upsert({
      id: "youtube:111", source: "youtube", sourceTrackId: "111",
      title: "111", filePath: f1, addedAt: now,
    });
    await library.upsert({
      id: "youtube:222", source: "youtube", sourceTrackId: "222",
      title: "222", filePath: f2, addedAt: now,
    });

    // Deterministically align both workers at the destination existence check
    // (entryAt -> fs.lstat) before either publishes New title.mp3.
    const realLstat = fs.lstat.bind(fs);
    let arrived = 0;
    let releaseBoth!: () => void;
    const barrier = new Promise<void>(resolve => { releaseBoth = resolve; });
    vi.spyOn(fs, "lstat").mockImplementation((async (p: Parameters<typeof fs.lstat>[0], opts?: Parameters<typeof fs.lstat>[1]) => {
      if (String(p).endsWith("New title.mp3") && arrived < 2) {
        arrived++;
        if (arrived === 2) releaseBoth();
        else await barrier;
      }
      return realLstat(p, opts as never);
    }) as typeof fs.lstat);

    const queue = new DownloadQueue({ ...defaultConfig, libraryDir: root }, library, 2);
    const inputs = [
      { source: "youtube" as const, sourceLabel: "YouTube", track: { id: "111", title: "New title", downloadUrl: "fixture" } },
      { source: "youtube" as const, sourceLabel: "YouTube", track: { id: "222", title: "New title", downloadUrl: "fixture" } },
    ];
    if (mode === "restore") {
      queue.restore(inputs.map(i => ({ ...i, status: "pending" as const })));
    } else {
      queue.enqueue(inputs);
    }

    await vi.waitFor(() => expect(queue.activeCount).toBe(0), { timeout: 5000 });
    queue.suspend();

    expect(arrived).toBe(2);
    const files = (await fs.readdir(root)).sort();
    expect(files).toHaveLength(2);
    const contents = (await Promise.all(files.map(name => fs.readFile(path.join(root, name), "utf8")))).sort();
    expect(contents).toEqual(["111", "222"]);

    const indexed = library.all();
    expect(indexed).toHaveLength(2);
    const paths = new Set(indexed.map(t => t.filePath));
    expect(paths.size).toBe(2);
    for (const track of indexed) {
      expect(await fs.readFile(track.filePath, "utf8")).toBe(track.sourceTrackId);
    }
  }

  it("preserves both recordings under a gated two-worker race on restore", async () => {
    await runGatedRenameRace("restore");
  });

  it("preserves both recordings under a gated two-worker race on direct enqueue", async () => {
    await runGatedRenameRace("enqueue");
  });
});

describe("Finding 2: automatic jobs never move or rename preserveOriginal files", () => {
  it("keeps inferred match at original path across two restarts and pending title repair", async () => {
    const library = Library.empty();
    const cfg = { ...defaultConfig, libraryDir: root, youtubeHandle: "alice" };
    const oldDir = path.join(root, "YouTube", "Singles");
    const targetDir = path.join(root, "YouTube", "alice", "Singles");
    await fs.mkdir(oldDir, { recursive: true });
    await fs.mkdir(targetDir, { recursive: true });

    const originalSrc = path.join(oldDir, "12345.mp3");
    const conflict = path.join(targetDir, "12345.mp3");
    await fs.writeFile(originalSrc, "1234567890");
    await fs.writeFile(conflict, "existing-conflict");

    await library.upsert({
      id: "youtube:12345",
      source: "youtube",
      sourceTrackId: "12345",
      title: "12345",
      filePath: originalSrc,
      fileSize: 10,
      addedAt: new Date().toISOString(),
    });

    // Blocked migration sets pendingOwnerMove: true.
    await migrateOwnerLayout(library, cfg);
    expect(library.get("youtube:alice:12345")?.pendingOwnerMove).toBe(true);

    // Source and conflict disappear; an unrelated user file of the same size exists.
    await fs.unlink(originalSrc);
    await fs.unlink(conflict);
    const userFile = path.join(root, "user.mp3");
    await fs.writeFile(userFile, "USER-AUDIO"); // same 10-byte length
    await reconcileLibrary(library, new Map(), root);

    const relinked = library.get("youtube:alice:12345")!;
    expect(relinked.filePath).toBe(userFile);
    expect(relinked.preserveOriginal).toBe(true);
    expect(relinked.pendingOwnerMove).toBeUndefined();

    // Restart 1 + Restart 2 + restored pending title repair must leave user.mp3 untouched.
    for (let restart = 0; restart < 2; restart++) {
      await migrateOwnerLayout(library, cfg);
      await reconcileLibrary(library, new Map(), root);
      const queue = new DownloadQueue(cfg, library, 1);
      queue.restore([{
        source: "youtube",
        sourceLabel: "YouTube",
        track: { id: "12345", title: "Repaired Title", owner: "alice", downloadUrl: "fixture" },
        status: "pending",
      }]);
      await vi.waitFor(() => expect(queue.activeCount).toBe(0));
      queue.suspend();

      expect(await fs.readFile(userFile, "utf8")).toBe("USER-AUDIO");
      expect(library.get("youtube:alice:12345")?.filePath).toBe(userFile);
      expect(library.get("youtube:alice:12345")?.title).toBe("12345");
    }
  });
});

describe("Finding 4: cancellation keeps disk and library index synchronized", () => {
  it("honors abort before rename publication and finishes indexing if abort lands during publication", async () => {
    const library = Library.empty();
    const oldPath = path.join(root, "old.mp3");
    const newPath = path.join(root, "New title.mp3");
    await fs.writeFile(oldPath, "audio-bytes");
    const track: Track = {
      id: "youtube:old", source: "youtube", sourceTrackId: "old",
      title: "old", filePath: oldPath, addedAt: new Date().toISOString(),
    };
    await library.upsert(track);

    // Abort BEFORE publication: disk and index stay unchanged.
    const pre = new AbortController();
    pre.abort();
    expect(await renameTrack(library, track, "New title", pre.signal)).toBe("failed");
    expect(await fs.readFile(oldPath, "utf8")).toBe("audio-bytes");
    await expect(fs.stat(newPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(library.get(track.id)?.filePath).toBe(oldPath);

    // Abort DURING publication (right after fs.link succeeds): index MUST still update.
    const mid = new AbortController();
    const realLink = fs.link.bind(fs);
    vi.spyOn(fs, "link").mockImplementationOnce(async (src, dst) => {
      await realLink(src, dst);
      mid.abort();
    });
    expect(await renameTrack(library, track, "New title", mid.signal)).toBe("renamed");
    expect(await fs.readFile(newPath, "utf8")).toBe("audio-bytes");
    await expect(fs.stat(oldPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(library.get(track.id)?.filePath).toBe(newPath);
    expect(library.get(track.id)?.title).toBe("New title");
  });

  it("finishes indexing a playlist copy when cancellation lands after publication", async () => {
    const library = Library.empty();
    const src = path.join(root, "saved.mp3");
    await fs.writeFile(src, "copy-bytes");
    await library.upsert({
      id: "youtube:saved", source: "youtube", sourceTrackId: "saved",
      title: "Saved Song", filePath: src, addedAt: new Date().toISOString(),
    });
    const queue = new DownloadQueue({ ...defaultConfig, libraryDir: root }, library, 1);

    const realLink = fs.link.bind(fs);
    vi.spyOn(fs, "link").mockImplementationOnce(async (from, to) => {
      await realLink(from, to);
      queue.cancelAll();
    });

    queue.enqueue([{
      source: "youtube", sourceLabel: "YouTube",
      track: { id: "saved", title: "Saved Song", downloadUrl: "fixture", playlistTitle: "Set" },
    }]);
    await vi.waitFor(() => expect(queue.activeCount).toBe(0));
    queue.suspend();

    const target = path.join(root, "YouTube", "Set", "saved.mp3");
    expect(await fs.readFile(target, "utf8")).toBe("copy-bytes");
    expect(library.all().some(t => t.filePath === target)).toBe(true);
    expect(queue.stats().done).toBe(1);
    expect(queue.stats().canceled).toBe(0);
  });
});

describe("Finding 5: one reserved shortcut drops only that key and keeps valid ones", () => {
  it("preserves unrelated valid shortcuts, warns, and survives save/reload", async () => {
    const raw = { volumeUp: "w", next: "ctrl+t", repeat: "%" };
    const sanitized = sanitizeBindings(raw);
    expect(sanitized.bindings).toEqual({ next: "ctrl+t", repeat: "%" });
    expect(sanitized.dropped).toHaveLength(1);
    expect(sanitized.dropped[0]).toMatchObject({ id: "volumeUp", key: "w" });
    expect(validBindings(raw)).toEqual({ next: "ctrl+t", repeat: "%" });

    // Round-trip through config.json: load -> warn -> save unrelated setting -> reload.
    await fs.mkdir(path.dirname(configFile), { recursive: true });
    const prior = await fs.readFile(configFile, "utf8").catch(() => null);
    try {
      await fs.writeFile(configFile, JSON.stringify({ ...defaultConfig, keybindings: raw }, null, 2), "utf8");
      const loaded = await loadConfig();
      expect(loaded.keybindings).toEqual({ next: "ctrl+t", repeat: "%" });
      expect(consumeConfigNotice()).toContain("Volume up (w)");

      await saveConfig({ ...loaded, vimNavigation: !loaded.vimNavigation });
      const reloaded = await loadConfig();
      expect(reloaded.keybindings).toEqual({ next: "ctrl+t", repeat: "%" });
      expect(consumeConfigNotice()).toBe("");
    } finally {
      if (prior === null) await fs.rm(configFile, { force: true });
      else await fs.writeFile(configFile, prior, "utf8");
    }
  });
});

describe("Finding 8: Unicode profile links canonicalize consistently and reject unsafe escapes", () => {
  it("maps bare, literal Unicode, and percent-encoded URLs to one owner and track ID", () => {
    const bare = ownerFromHandle("café");
    const literalYt = detectInput("https://www.youtube.com/@café");
    const encodedYt = detectInput("https://www.youtube.com/@caf%C3%A9");
    const lowerEncodedYt = detectInput("https://www.youtube.com/@caf%c3%a9");
    const decomposedYt = detectInput("https://www.youtube.com/@cafe\u0301");

    expect(bare).toBe("café");
    for (const d of [literalYt, encodedYt, lowerEncodedYt, decomposedYt]) {
      expect(d).toEqual({ ok: true, source: "youtube", kind: "profile", value: "café" });
      expect(ownerFromHandle((d as { ok: true; value: string }).value)).toBe(bare);
      expect(libId("youtube", "xyz", ownerFromHandle((d as { ok: true; value: string }).value)))
        .toBe(libId("youtube", "xyz", bare));
    }

    expect(detectInput("https://soundcloud.com/café")).toEqual({ ok: true, source: "soundcloud", kind: "profile", value: "café" });
    expect(detectInput("https://soundcloud.com/caf%C3%A9")).toEqual({ ok: true, source: "soundcloud", kind: "profile", value: "café" });
    expect(normalizeHandle("https://www.youtube.com/@caf%C3%A9")).toBe("café");

    // Reject malformed escapes and decoded path separators / dot segments.
    for (const bad of [
      "https://www.youtube.com/@caf%ZZ",
      "https://www.youtube.com/@caf%E0%A4%A",
      "https://www.youtube.com/@foo%2Fbar",
      "https://www.youtube.com/@foo%5Cbar",
      "https://www.youtube.com/%2e%2e",
      "https://soundcloud.com/caf%ZZ",
      "https://soundcloud.com/foo%2Fbar",
    ]) {
      expect(detectInput(bad)).toMatchObject({ ok: false });
    }
  });
});

describe("Finding 9: forced re-encoding encodes even when source matches target container", () => {
  it("builds valid ffmpeg re-encode specs for all audio formats", () => {
    for (const [fmt, codec] of [
      ["mp3", "libmp3lame"], ["m4a", "aac"], ["aac", "aac"],
      ["opus", "libopus"], ["vorbis", "libvorbis"], ["flac", "flac"], ["wav", "pcm_s16le"],
    ] as const) {
      const spec = ffmpegReencodeSpec(fmt, "0");
      expect(spec?.codec).toBe(codec);
      expect(spec?.args).toContain(codec);
    }
  });

  it.skipIf(!CAN_RUN_OFFLINE)("re-encodes a 64 kb/s MP3 payload and leaves colliding destination files untouched", async () => {
    const ffmpegBin = execFileSync("which", ["ffmpeg"], { encoding: "utf8" }).trim();
    const ytdlpBin = execFileSync("which", ["yt-dlp"], { encoding: "utf8" }).trim();
    vi.spyOn(binaries, "ffmpegPath").mockReturnValue(ffmpegBin);
    vi.spyOn(ytdlpFetch, "resolvedYtDlpPath").mockReturnValue(ytdlpBin);
    const srcDir = path.join(root, "src");
    const outDir = path.join(root, "out");
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });

    const srcMp3 = path.join(srcDir, "tone.mp3");
    const otherMp3 = path.join(srcDir, "other.mp3");
    execFileSync(ffmpegBin, [
      "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-c:a", "libmp3lame", "-b:a", "64k", srcMp3,
    ], { stdio: "ignore" });
    execFileSync(ffmpegBin, [
      "-y", "-f", "lavfi", "-i", "sine=frequency=880:duration=2",
      "-c:a", "libmp3lame", "-b:a", "64k", otherMp3,
    ], { stdio: "ignore" });
    const streamMd5 = (file: string) =>
      execFileSync(ffmpegBin, ["-i", file, "-map", "0:a", "-c", "copy", "-f", "md5", "-"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    const originalAudioMd5 = streamMd5(srcMp3);
    const otherAudioMd5 = streamMd5(otherMp3);

    const server = http.createServer(async (_req, res) => {
      const data = await fs.readFile(srcMp3);
      res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": String(data.length) });
      res.end(data);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const dl = () => downloadTrack({
      url: `http://127.0.0.1:${port}/tone.mp3`,
      config: {
        ...defaultConfig,
        libraryDir: outDir,
        audioFormat: "mp3",
        audioQuality: "0",
        reencodeAudio: true,
        sleepInterval: 0,
        maxSleepInterval: 0,
        retries: 1,
      },
      sourceLabel: "Links",
    });
    try {
      const first = await dl();
      expect(first.status).toBe("downloaded");
      if (first.status !== "downloaded" || !first.meta) return;
      const dest = first.meta.filepath;
      expect(streamMd5(dest)).not.toBe(originalAudioMd5);

      // Replace destination with an unrelated 2s MP3; a second download must
      // never re-encode it or report it as the requested download.
      await fs.copyFile(otherMp3, dest);
      const second = await dl();
      expect(streamMd5(dest)).toBe(otherAudioMd5);
      expect(second.status !== "downloaded" || second.meta?.filepath !== dest).toBe(true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 30_000);
});

describe("Finding 10: verified HLS .m3u feeds survive save and reload while ordinary playlists stay rejected", () => {
  it("persists verifiedHls through saveStation and readStations", () => {
    const file = path.join(root, "stations.json");
    const hlsUrl = "https://radio.example.com/live.m3u";
    const hlsBody = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg0.ts\n";
    const discovered = feedsFromPlaylist(hlsBody, hlsUrl);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.verifiedHls).toBe(true);

    const saved = saveStation("Verified HLS", discovered[0]!.streamUrl, file, {
      verifiedHls: discovered[0]!.verifiedHls,
    });
    expect(saved).toHaveLength(1);
    expect(saved[0]!.verifiedHls).toBe(true);

    const reloaded = readStations(file);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]!.verifiedHls).toBe(true);
    expect(stationTrack(reloaded[0]!).streamUrl).toBe(hlsUrl);

    // Ordinary .m3u / .pls without HLS verification are still rejected.
    expect(() => saveStation("Plain M3U", "https://radio.example.com/list.m3u", file)).toThrow(/PLS\/M3U/i);
    expect(() => saveStation("Plain PLS", "https://radio.example.com/list.pls", file)).toThrow(/PLS\/M3U/i);
  });
});

describe("Finding 11: large queue warning is transient and never permanently hides playback bar", () => {
  it("returns normal playback state after next, pause, and selecting another track", async () => {
    const player = new Playback(null, () => {});
    const list = Array.from({ length: MAX_SESSION_TRACKS + 1 }, (_, i) => ({
      id: `t${i}`, title: `Track ${i}`, source: "local" as const,
      sourceTrackId: `t${i}`, filePath: "fixture", addedAt: "",
    }));

    await player.play(list[0]!, list, 0);
    expect(player.getState().notice).toContain("50,000");

    await player.next();
    expect(player.getState().notice).toBeUndefined();
    expect(player.getState().track?.title).toBe("Track 1");

    await player.togglePause();
    expect(player.getState().notice).toBeUndefined();

    await player.selectTrack(list[2]!, list);
    expect(player.getState().notice).toBeUndefined();
    expect(player.getState().track?.title).toBe("Track 2");
    expect(player.getState().list).toHaveLength(MAX_SESSION_TRACKS + 1);
  });
});

describe("Recheck blockers 1 & 3 + SoundCloud owner decoding", () => {
  it.each(["migration", "restore"] as const)("preserves unflagged local+download shared file across %s, reconcile, and wipe", async mode => {
    const dir = path.join(root, mode);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "user.mp3");
    await fs.writeFile(file, "abc");
    const lib = Library.empty();
    const baseTrack: Track = {
      id: "youtube:123", source: "youtube", title: "123", sourceTrackId: "123",
      addedAt: "2026-01-01", fileSize: 3, filePath: file,
    };
    await lib.upsert({ ...baseTrack, source: "local", sourceTrackId: "user.mp3", id: "local:user.mp3" });
    await lib.upsert(baseTrack);
    const cfg = { ...defaultConfig, libraryDir: dir, youtubeHandle: mode === "migration" ? "alice" : undefined };
    const cache = new Map<string, boolean>();

    await migrateOwnerLayout(lib, cfg, cache);
    const queue = new DownloadQueue(cfg, lib, 2, async () => { throw new Error("no network"); });
    try {
      if (mode === "restore") {
        queue.restore([{
          source: "youtube", sourceLabel: "YouTube", status: "pending",
          track: { id: "123", title: "New title", downloadUrl: "fixture" },
        }]);
      }
      await reconcileLibrary(lib, cache, dir);
      await vi.waitFor(() => expect(queue.activeCount).toBe(0));
    } finally {
      queue.suspend();
    }
    await reconcileLibrary(lib, new Map(), dir);
    const wipe = await wipeDownloads(lib, lib.all(), dir);
    expect(wipe.removed).toBe(0);
    expect(await fs.readFile(file, "utf8")).toBe("abc");
    expect(lib.all().every(t => t.filePath === file && t.preserveOriginal === true)).toBe(true);
  });

  it.each(["link", "copy"] as const)("leaves both files intact if source is replaced concurrently during rename (%s)", async mode => {
    const dir = path.join(root, `race-${mode}`);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "123.mp3");
    await fs.writeFile(file, "AAA");
    const lib = Library.empty();
    const row: Track = {
      id: "youtube:123", source: "youtube", title: "123", sourceTrackId: "123",
      addedAt: "2026-01-01", fileSize: 3, filePath: file,
    };
    await lib.upsert(row);

    const replace = async () => {
      const tmp = path.join(dir, "sync.tmp");
      await fs.writeFile(tmp, "BBB");
      await fs.rename(tmp, file);
    };
    const realLink = fs.link.bind(fs);
    const realCopy = fs.copyFile.bind(fs);
    if (mode === "link") {
      vi.spyOn(fs, "link").mockImplementationOnce(async (src, dst) => {
        await realLink(src, dst);
        await replace();
      });
    } else {
      vi.spyOn(fs, "link").mockRejectedValueOnce(Object.assign(new Error("no links"), { code: "EPERM" }));
      vi.spyOn(fs, "copyFile").mockImplementationOnce(async (src, dst, flags) => {
        await realCopy(src, dst, flags);
        await replace();
      });
    }

    expect(await renameTrack(lib, row, "New title")).toBe("failed");
    const contents = (await Promise.all((await fs.readdir(dir)).map(f => fs.readFile(path.join(dir, f), "utf8")))).sort();
    expect(contents).toEqual(["AAA", "BBB"]);
    expect(lib.get(row.id)?.filePath).toBe(file);
  });

  it("decodes percent-encoded SoundCloud track owners identically to preview and profile detection", () => {
    const url = "https://soundcloud.com/%61lice/track";
    expect(ownerFromTrackUrl("soundcloud", url)).toBe("alice");
    expect(describePasteLink(url)).toMatchObject({ tone: "download", text: "SoundCloud song · saves to SoundCloud/alice/Singles" });
    expect(detectInput("https://soundcloud.com/%61lice")).toEqual({ ok: true, source: "soundcloud", kind: "profile", value: "alice" });
    expect(ownerFromTrackUrl("soundcloud", "https://soundcloud.com/caf%C3%A9/track")).toBe("café");
    expect(ownerFromTrackUrl("soundcloud", "https://soundcloud.com/%ZZ/track")).toBeUndefined();
    expect(ownerFromTrackUrl("soundcloud", "https://soundcloud.com/a%2Fb/track")).toBeUndefined();
  });
});

describe("Recheck-7812fae regressions: claim race, O(N) migration/enqueue, resume staging, tilde templates", () => {
  it("protects a path when another worker adds a local playlist copy while title repair checks realpath", async () => {
    const libraryDir = path.join(root, "music");
    const setDir = path.join(libraryDir, "YouTube", "Set");
    const otherDir = path.join(libraryDir, "YouTube", "Another");
    await fs.mkdir(setDir, { recursive: true });
    await fs.mkdir(otherDir, { recursive: true });

    const filePath = path.join(setDir, "user.mp3");
    const otherPath = path.join(otherDir, "user.mp3");
    await fs.writeFile(filePath, "abc");
    await fs.writeFile(otherPath, "abc");

    const lib = Library.empty();
    await lib.upsert({
      id: "youtube:123", source: "youtube", sourceTrackId: "123",
      title: "123", addedAt: "2026-01-01", fileSize: 3, filePath,
    });
    await lib.upsert({
      id: "youtube:456", source: "youtube", sourceTrackId: "456",
      title: "Track 2", addedAt: "2026-01-01", fileSize: 3, filePath: otherPath,
    });

    const realRealpath = fs.realpath.bind(fs);
    let gateReached = false;
    vi.spyOn(fs, "realpath").mockImplementation((async (p: Parameters<typeof fs.realpath>[0], opts?: Parameters<typeof fs.realpath>[1]) => {
      if (!gateReached && String(p) === filePath) {
        gateReached = true;
        await vi.waitFor(() => expect(lib.all().some(t => t.source === "local")).toBe(true), { timeout: 2000 });
      }
      return realRealpath(p, opts as never);
    }) as typeof fs.realpath);

    const q = new DownloadQueue({ ...defaultConfig, libraryDir }, lib, 2, async () => { throw new Error("no network"); });
    try {
      q.restore([
        { source: "youtube", sourceLabel: "YouTube", track: { id: "123", title: "New title", downloadUrl: "fixture" }, status: "pending" },
        { source: "youtube", sourceLabel: "YouTube", track: { id: "456", title: "Track 2", playlistTitle: "Set", downloadUrl: "fixture" }, status: "pending" },
      ]);
      await vi.waitFor(() => expect(q.activeCount).toBe(0), { timeout: 5000 });
    } finally {
      q.suspend();
    }

    expect(gateReached).toBe(true);
    await reconcileLibrary(lib, new Map(), libraryDir);
    await wipeDownloads(lib, lib.all(), libraryDir);
    expect(await fs.readdir(setDir)).toContain("user.mp3");
    expect(await fs.readFile(filePath, "utf8")).toBe("abc");
  });

  it("performs zero realpath calls during migration of already-migrated tracks", async () => {
    const folder = path.join(root, "YouTube", "alice", "Singles");
    await fs.mkdir(folder, { recursive: true });
    const lib = Library.empty();
    const rows: Track[] = Array.from({ length: 100 }, (_, i) => ({
      source: "youtube", owner: "alice", id: `youtube:alice:${i}`, sourceTrackId: String(i),
      title: `Song ${i}`, artist: "Band", addedAt: "2026-01-01",
      filePath: path.join(folder, `Song ${i}.mp3`),
    }));
    await Promise.all(rows.map(r => fs.writeFile(r.filePath, "abc")));
    await lib.upsertMany(rows);

    const realpathSpy = vi.spyOn(fs, "realpath");
    const result = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir: root, youtubeHandle: "alice" }, new Map());
    expect(result).toEqual({ backfilled: 0, moved: 0 });
    expect(realpathSpy).not.toHaveBeenCalled();
  });

  it.skipIf(!CAN_RUN_OFFLINE)("expands ~/ in custom outputTemplate and resumes partial downloads with HTTP Range", async () => {
    const ffmpegBin = execFileSync("which", ["ffmpeg"], { encoding: "utf8" }).trim();
    const ytdlpBin = execFileSync("which", ["yt-dlp"], { encoding: "utf8" }).trim();
    vi.spyOn(binaries, "ffmpegPath").mockReturnValue(ffmpegBin);
    vi.spyOn(ytdlpFetch, "resolvedYtDlpPath").mockReturnValue(ytdlpBin);

    const homeDir = path.join(root, "fake-home");
    const workDir = path.join(root, "work");
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });

    const srcMp3 = path.join(root, "long.mp3");
    execFileSync(ffmpegBin, [
      "-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "120", "-b:a", "64k", srcMp3,
    ], { stdio: "ignore" });
    const data = await fs.readFile(srcMp3);

    const ranges: string[][] = [[], []];
    let attempt = 0;
    const server = http.createServer((req, res) => {
      const range = req.headers.range;
      ranges[attempt]!.push(range ?? "none");
      const start = Number(range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
      res.writeHead(range ? 206 : 200, {
        "Content-Length": String(data.length - start),
        "Content-Type": "audio/mpeg",
        "Accept-Ranges": "bytes",
        ...(range ? { "Content-Range": `bytes ${start}-${data.length - 1}/${data.length}` } : {}),
      });
      if (attempt === 1) { res.end(data.subarray(start)); return; }
      let pos = start;
      const timer = setInterval(() => {
        res.write(data.subarray(pos, pos + 16384));
        pos += 16384;
        if (pos >= data.length) { clearInterval(timer); res.end(); }
      }, 40);
      res.on("close", () => clearInterval(timer));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = homeDir;
      const params = {
        url: `http://127.0.0.1:${port}/track.mp3`,
        sourceLabel: "Links",
        config: {
          ...defaultConfig,
          libraryDir: workDir,
          outputTemplate: "~/Tunes/%(title)s.%(ext)s",
          audioFormat: "mp3",
          sleepInterval: 0,
          maxSleepInterval: 0,
          retries: 0,
        },
      };
      const ac = new AbortController();
      const first = await downloadTrack({ ...params, signal: ac.signal }, p => {
        if (p.status === "downloading" && (p.percent ?? 0) >= 20) ac.abort();
      });
      expect(first.status).toBe("canceled");
      attempt = 1;
      const second = await downloadTrack(params);
      expect(second.status).toBe("downloaded");
      if (second.status !== "downloaded" || !second.meta) return;
      expect(ranges[1]!.some(r => /^bytes=[1-9]/.test(r))).toBe(true);
      expect(await fs.realpath(second.meta.filepath)).toBe(path.join(await fs.realpath(homeDir), "Tunes", "track.mp3"));
    } finally {
      process.env.HOME = prevHome;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 30_000);
});

describe("Recheck-2ba8c30 regressions: stage locks, retargeted symlinks, lifecycle stages, move-safe keys, linear migration", () => {
  it("serializes concurrent writers per stage directory even after a waiter aborts", async () => {
    const dir = path.join(root, ".jukebox-stage-locktest");
    await fs.mkdir(dir, { recursive: true });
    const heldFile = path.join(dir, "held.part");
    let active = 0;
    let maxActive = 0;
    let secondStarted = false;
    let releaseFirst!: () => void;
    let firstHeld!: () => void;
    const gate = new Promise<void>(r => { releaseFirst = r; });
    const held = new Promise<void>(r => { firstHeld = r; });

    const first = withStageLock(dir, async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await fs.writeFile(heldFile, "in-use");
      firstHeld();
      await gate;
      active--;
      return "first";
    });
    await held;

    const aborted = new AbortController();
    const canceled = withStageLock(dir, async () => "never", aborted.signal);
    aborted.abort();
    await expect(canceled).rejects.toThrow("aborted");

    const second = withStageLock(dir, async () => {
      secondStarted = true;
      active++;
      maxActive = Math.max(maxActive, active);
      active--;
      return "second";
    });
    const cleanup = discardStageDir(dir);

    // Explicitly yield while first writer remains blocked: neither the next
    // writer nor discard cleanup may enter or delete the live partial.
    await new Promise(r => setImmediate(r));
    await new Promise(r => setTimeout(r, 40));
    expect(secondStarted).toBe(false);
    expect(active).toBe(1);
    expect(maxActive).toBe(1);
    expect(await fs.readFile(heldFile, "utf8")).toBe("in-use");

    releaseFirst();
    expect(await Promise.all([first, second])).toEqual(["first", "second"]);
    await cleanup;
    expect(maxActive).toBe(1);
    await expect(fs.readFile(heldFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("detects a local symlink retargeted between title-repair requests without a library mutation", async () => {
    const libraryDir = path.join(root, "alias-music");
    const dir = path.join(libraryDir, "YouTube", "Set");
    await fs.mkdir(dir, { recursive: true });
    const userFile = path.join(dir, "user.mp3");
    const bFile = path.join(dir, "B.mp3");
    const cFile = path.join(dir, "C.mp3");
    const colFile = path.join(dir, "Collision.mp3");
    const alias = path.join(dir, "local.mp3");
    await Promise.all([
      fs.writeFile(userFile, "xyz"),
      fs.writeFile(bFile, "abc"),
      fs.writeFile(cFile, "xyz"),
      fs.writeFile(colFile, "xyz"),
    ]);
    await fs.symlink(cFile, alias);

    const lib = Library.empty();
    const base = { source: "youtube" as const, addedAt: "2026-01-01", fileSize: 3 };
    await lib.upsert({ ...base, id: "youtube:123", sourceTrackId: "123", title: "123", filePath: userFile });
    await lib.upsert({ ...base, id: "youtube:456", sourceTrackId: "456", title: "456", filePath: bFile });
    await lib.upsert({ id: "local:mine", source: "local", sourceTrackId: "mine", title: "Mine", filePath: alias, addedAt: "2026-01-01", fileSize: 3 });

    const q = new DownloadQueue({ ...defaultConfig, libraryDir }, lib, 2, async () => { throw new Error("no network"); });
    const runOne = async (id: string, title: string) => {
      q.enqueue([{ source: "youtube", sourceLabel: "YouTube", track: { id, title, downloadUrl: "fixture" } }]);
      await vi.waitFor(() => expect(q.activeCount).toBe(0), { timeout: 5000 });
    };
    try {
      await runOne("123", "Collision");
      const versionAfterCollision = lib.getVersion();
      await fs.unlink(alias);
      await fs.symlink(bFile, alias);
      expect(lib.getVersion()).toBe(versionAfterCollision);

      await runOne("456", "New title");
    } finally {
      q.suspend();
    }

    await reconcileLibrary(lib, new Map(), libraryDir);
    await wipeDownloads(lib, lib.all(), libraryDir);
    expect(await fs.readFile(alias, "utf8")).toBe("abc");
  });

  it("keeps the same stage folder name when libraryDir moves and removes paused stages on discard", async () => {
    const oldRoot = path.join(root, "old-lib");
    const newRoot = path.join(root, "new-lib");
    const baseParams = {
      url: "https://example.invalid/track.mp3",
      sourceLabel: "Links",
    };
    const oldStage = stageLocationFor({ ...baseParams, config: { ...defaultConfig, libraryDir: oldRoot, audioFormat: "mp3" } }).stageDir;
    const newStage = stageLocationFor({ ...baseParams, config: { ...defaultConfig, libraryDir: newRoot, audioFormat: "mp3" } }).stageDir;
    expect(path.basename(oldStage)).toBe(path.basename(newStage));

    // Paused item with a verified stage claim discarded via cancel / cancelAll / clearAll cleans up its staged partial.
    for (const action of ["cancel", "cancelAll", "clearAll"] as const) {
      const libDir = path.join(root, `discard-${action}`);
      const cfg = { ...defaultConfig, libraryDir: libDir, audioFormat: "mp3" };
      const { stageDir, stageName } = stageLocationFor({ ...baseParams, config: cfg });
      await fs.mkdir(stageDir, { recursive: true });
      await fs.writeFile(path.join(stageDir, "partial.mp3.part"), "part");
      const st = await fs.lstat(stageDir);

      const q = new DownloadQueue(cfg, Library.empty(), 1, () => new Promise(() => {}));
      q.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "T", downloadUrl: baseParams.url } }]);
      const item = q.getItems()[0]!;
      Reflect.get(q, "recordStageRecord").call(q, item, { dir: stageDir, name: stageName, dev: st.dev, ino: st.ino });
      q.pause(item.id);
      if (action === "cancel") q.cancel(item.id);
      else if (action === "cancelAll") q.cancelAll();
      else q.clearAll();
      await vi.waitFor(async () => {
        await expect(fs.stat(stageDir)).rejects.toMatchObject({ code: "ENOENT" });
      }, { timeout: 3000 });
      q.suspend();
    }
  });

  it("scales linearly (1 realpath per file) during first-time owner migration", async () => {
    const libraryDir = path.join(root, "linear-migrate");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const lib = Library.empty();
    const n = 100;
    const tracks: Track[] = Array.from({ length: n }, (_, i) => ({
      id: `youtube:${i}`, source: "youtube", sourceTrackId: String(i),
      title: `Song ${i}`, addedAt: "2026-01-01", fileSize: 3,
      filePath: path.join(source, `Song ${i}.mp3`),
    }));
    await Promise.all(tracks.map(t => fs.writeFile(t.filePath, "abc")));
    await lib.upsertMany(tracks);

    const realpathSpy = vi.spyOn(fs, "realpath");
    const first = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(first).toEqual({ backfilled: n, moved: n });
    expect(realpathSpy.mock.calls.length).toBeLessThanOrEqual(n + 5);

    realpathSpy.mockClear();
    const second = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(second).toEqual({ backfilled: 0, moved: 0 });
    expect(realpathSpy).not.toHaveBeenCalled();
  });
});

describe("Recheck-68ce0ac regressions: cross-process lock, migration alias refresh, stage persistence, stage record release, rekey collision", () => {
  it("recovers stale dead-PID cross-process stage lock files and respects live ones", async () => {
    const dir = path.join(root, ".jukebox-stage-0123456789abcdef");
    const lockPath = `${dir}.lock`;
    // Write a lock file owned by a dead PID: withStageLock should recover it.
    await fs.writeFile(lockPath, JSON.stringify({ pid: 999_999_999, token: "dead", createdAt: 0 }));
    const res = await withStageLock(dir, async () => "acquired");
    expect(res).toBe("acquired");
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("protects local symlinks that become valid after creating an owner directory or get retargeted between moves", async () => {
    for (const mode of ["static", "retarget"] as const) {
      const libraryDir = path.join(root, `mig-alias-${mode}`);
      const source = path.join(libraryDir, "YouTube", "Singles");
      await fs.mkdir(source, { recursive: true });
      const A = path.join(source, "A.mp3");
      const B = path.join(source, "B.mp3");
      const C = path.join(source, "C.mp3");
      const alias = path.join(libraryDir, "mine.mp3");
      await Promise.all([fs.writeFile(A, "aaa"), fs.writeFile(B, "bbb"), fs.writeFile(C, "ccc")]);
      await fs.symlink(mode === "retarget" ? C : "YouTube/alice/../Singles/B.mp3", alias);

      const lib = Library.empty();
      const rows: Track[] = [A, B].map((filePath, i) => ({
        id: `youtube:${i}`, source: "youtube", sourceTrackId: String(i),
        title: `Song ${i}`, addedAt: String(2026 - i), fileSize: 3, filePath,
      }));
      await lib.upsertMany([...rows, { ...rows[1]!, id: "local:mine", source: "local", sourceTrackId: "mine", filePath: alias }]);

      if (mode === "retarget") {
        // Use synchronous retarget inside onChange to mirror the exact race window.
        const { unlinkSync, symlinkSync } = await import("node:fs");
        let syncSwitched = false;
        lib.onChange(() => {
          if (syncSwitched) return;
          syncSwitched = true;
          unlinkSync(alias);
          symlinkSync(B, alias);
        });
      }

      const res = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
      expect(res.moved).toBe(1);
      expect(await fs.readFile(alias, "utf8")).toBe("bbb");
      await reconcileLibrary(lib, new Map(), libraryDir);
      const wiped = await wipeDownloads(lib, lib.all(), libraryDir);
      expect(wiped.removed).toBe(1);
      expect(await fs.readFile(alias, "utf8")).toBe("bbb");
    }
  });

  it("retains validated relative stage names across library moves, format changes, and restarts", async () => {
    const oldLib = path.join(root, "move-old");
    const newLib = path.join(root, "move-new");
    const url = "https://example.invalid/stage-persist.mp3";
    const cfgMp3 = { ...defaultConfig, libraryDir: oldLib, audioFormat: "mp3" as const };
    const { stageName } = stageLocationFor({ url, sourceLabel: "Links", config: cfgMp3 });
    expect(isValidStageName(stageName)).toBe(true);
    expect(isValidStageName("../escape")).toBe(false);

    // 1. Move library via moveLibraryDir + change format in live queue, then cancelAll.
    const origStage = path.join(oldLib, stageName);
    const movedStage = path.join(newLib, stageName);
    await fs.mkdir(origStage, { recursive: true });
    await fs.writeFile(path.join(origStage, "file.part"), "partial");
    const origSt = await fs.lstat(origStage);

    const q = new DownloadQueue(cfgMp3, Library.empty(), 1, () => new Promise(() => {}));
    q.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "T", downloadUrl: url } }]);
    const item = q.getItems()[0]!;
    // Simulate verified stage claimed before pause, then confirmed move + format switch + cancelAll.
    Reflect.get(q, "recordStageRecord").call(q, item, { dir: origStage, name: stageName, dev: origSt.dev, ino: origSt.ino });
    q.pauseAll();
    const persisted = snapshotItems([...q.getItems()]);
    expect(persisted[0]?.stageNames).toEqual([stageName]);

    const moveRes = await moveLibraryDir(oldLib, newLib, { indexedTracks: [] });
    expect(moveRes.movedFiles).toBe(1);
    q.updateConfig({ ...cfgMp3, libraryDir: newLib, audioFormat: "flac" });
    q.cancelAll();
    await vi.waitFor(async () => {
      await expect(fs.stat(movedStage)).rejects.toMatchObject({ code: "ENOENT" });
    }, { timeout: 3000 });
    q.suspend();

    // 2. Restart with different format and cancelAll from persisted queue with verified identity.
    const restartStage = path.join(oldLib, stageName);
    await fs.mkdir(restartStage, { recursive: true });
    await fs.writeFile(path.join(restartStage, "file.part"), "partial");
    const restartSt = await fs.lstat(restartStage);
    const restartPersisted = [
      {
        ...persisted[0]!,
        stageRecords: [{ dir: restartStage, name: stageName, dev: restartSt.dev, ino: restartSt.ino }],
      },
    ];
    const valid = restorableItems([
      ...restartPersisted,
      { ...restartPersisted[0]!, track: { ...restartPersisted[0]!.track, id: "bad" }, stageNames: ["../evil"] },
    ], Library.empty());
    expect(valid.map(p => p.track.id)).toEqual(["1"]);

    const restored = new DownloadQueue({ ...cfgMp3, audioFormat: "flac" }, Library.empty(), 1, () => new Promise(() => {}));
    restored.restore(valid);
    restored.cancelAll();
    await vi.waitFor(async () => {
      await expect(fs.stat(restartStage)).rejects.toMatchObject({ code: "ENOENT" });
    }, { timeout: 3000 });
    restored.suspend();
  });

  it("clears displaced canonical path claims when legacy IDs rekey onto existing canonical IDs", async () => {
    const libraryDir = path.join(root, "rekey-lib");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const A = path.join(source, "A.mp3");
    const B = path.join(source, "B.mp3");
    await Promise.all([fs.writeFile(A, "aaa"), fs.writeFile(B, "bbb")]);

    const lib = Library.empty();
    const rows: Track[] = [A, B].map((filePath, i) => ({
      id: `youtube:${i}`, source: "youtube", sourceTrackId: String(i),
      title: `Song ${i}`, addedAt: String(2026 - i), fileSize: 3, filePath,
    }));
    await lib.upsertMany([...rows, { ...rows[0]!, id: "youtube:alice:0", owner: "alice", filePath: B, addedAt: "2024" }]);

    const res = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(res.moved).toBe(2);
    expect(lib.get("youtube:alice:0")?.filePath).toBe(path.join(libraryDir, "YouTube", "alice", "Singles", "A.mp3"));
    expect(lib.get("youtube:alice:1")?.filePath).toBe(path.join(libraryDir, "YouTube", "alice", "Singles", "B.mp3"));
  });
});

describe("Recheck-c2c8122 regressions: EIO protection, rekey preserveOriginal, linear mixed/missing migration, live lock heartbeat, skipped-move conflict, obsolete stage cleanup", () => {
  it("keeps last known local symlink protection on temporary EIO and defers destructive moves", async () => {
    const libraryDir = path.join(root, "io-alias-lib");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const A = path.join(source, "A.mp3");
    const B = path.join(source, "B.mp3");
    const alias = path.join(libraryDir, "mine.mp3");
    await Promise.all([fs.writeFile(A, "aaa"), fs.writeFile(B, "bbb")]);
    await fs.symlink(B, alias);

    const lib = Library.empty();
    await lib.upsertMany([
      { id: "youtube:0", source: "youtube", sourceTrackId: "0", title: "Song 0", addedAt: "2026", fileSize: 3, filePath: A },
      { id: "youtube:1", source: "youtube", sourceTrackId: "1", title: "Song 1", addedAt: "2025", fileSize: 3, filePath: B },
      { id: "local:mine", source: "local", sourceTrackId: "mine", title: "Mine", addedAt: "2025", fileSize: 3, filePath: alias },
    ]);

    const origRealpath = fs.realpath.bind(fs);
    let aliasCalls = 0;
    const spy = vi.spyOn(fs, "realpath").mockImplementation(async (p, opts) => {
      if (String(p) === alias && ++aliasCalls > 1) {
        throw Object.assign(new Error("temporary read error"), { code: "EIO" });
      }
      return origRealpath(p, opts as never);
    });
    try {
      const res = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
      // A may move or defer on EIO, but B (pointed to by alias) must NEVER move or lose protection.
      expect(res.moved).toBeLessThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(alias, "utf8")).toBe("bbb");
    await reconcileLibrary(lib, new Map(), libraryDir);
    await wipeDownloads(lib, lib.all(), libraryDir);
    expect(await fs.readFile(alias, "utf8")).toBe("bbb");
  });

  it("preserves preserveOriginal when a legacy ID rekeys onto an already-protected canonical row for the same file", async () => {
    const libraryDir = path.join(root, "rekey-protected");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const filePath = path.join(source, "A.mp3");
    await fs.writeFile(filePath, "abc");

    const lib = Library.empty();
    const row: Track = { id: "youtube:0", source: "youtube", sourceTrackId: "0", title: "Song 0", addedAt: "2025", fileSize: 3, filePath };
    await lib.upsertMany([row, { ...row, id: "youtube:alice:0", owner: "alice", addedAt: "2026", preserveOriginal: true }]);

    await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(lib.get("youtube:alice:0")?.preserveOriginal).toBe(true);
    await reconcileLibrary(lib, new Map(), libraryDir);
    const wiped = await wipeDownloads(lib, lib.all(), libraryDir);
    expect(wiped.removed).toBe(0);
    expect(await fs.readFile(filePath, "utf8")).toBe("abc");
  });

  it("stays linear on mixed local+download libraries and does zero realpaths for missing legacy files", async () => {
    const libraryDir = path.join(root, "mixed-linear");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const n = 60;
    const tracks: Track[] = [
      ...Array.from({ length: n }, (_, i) => ({
        id: `youtube:${i}`, source: "youtube" as const, sourceTrackId: String(i),
        title: `Song ${i}`, addedAt: "2026", fileSize: 3, filePath: path.join(source, `Song ${i}.mp3`),
      })),
      ...Array.from({ length: n }, (_, i) => ({
        id: `local:${i}`, source: "local" as const, sourceTrackId: String(i),
        title: `Local ${i}`, addedAt: "2025", fileSize: 3, filePath: path.join(libraryDir, `Local ${i}.mp3`),
      })),
    ];
    await Promise.all(tracks.map(t => fs.writeFile(t.filePath, "abc")));
    const lib = Library.empty();
    await lib.upsertMany(tracks);

    const spy = vi.spyOn(fs, "realpath");
    const first = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(first.moved).toBe(n);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(2 * n + 5);

    spy.mockClear();
    const second = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(second.moved).toBe(0);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(2 * n + 5);

    // Missing legacy files require 0 realpath lookups.
    spy.mockClear();
    const missingLib = Library.empty();
    const absentDir = path.join(root, "absent");
    await missingLib.upsertMany(Array.from({ length: n }, (_, i) => ({
      id: `youtube:${i}`, source: "youtube" as const, sourceTrackId: String(i),
      title: `Song ${i}`, addedAt: "2026", fileSize: 3, filePath: path.join(absentDir, "YouTube", "Singles", `${i}.mp3`),
    })));
    const absentRes = await migrateOwnerLayout(missingLib, { ...defaultConfig, libraryDir: absentDir, youtubeHandle: "alice" }, new Map());
    expect(absentRes).toEqual({ backfilled: n, moved: 0 });
    expect(spy).not.toHaveBeenCalled();
  });

  it("never breaks a stage lock held by a verified live PID even if its mtime is >60s old", async () => {
    const dir = path.join(root, ".jukebox-stage-abcdef0123456789");
    const lockPath = `${dir}.lock`;
    // Simulate a live sibling process (our own parent PID is guaranteed alive and !== process.pid).
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.ppid, token: "live-parent", createdAt: Date.now() - 120_000 }));
    const old = new Date(Date.now() - 90_000);
    await fs.utimes(lockPath, old, old);

    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 120);
    await expect(withStageLock(dir, async () => "should-not-enter", ctl.signal)).rejects.toThrow("aborted");
    // The live owner's lock file must still be intact.
    expect(JSON.parse(await fs.readFile(lockPath, "utf8")).token).toBe("live-parent");
  });

  it("does not delete a destination partial skipped by moveLibraryDir on cancelAll", async () => {
    const oldLib = path.join(root, "conflict-old");
    const newLib = path.join(root, "conflict-new");
    const url = "https://example.invalid/conflict-track.mp3";
    const cfg = { ...defaultConfig, libraryDir: oldLib, audioFormat: "mp3" as const };
    const { stageName } = stageLocationFor({ url, sourceLabel: "Links", config: cfg });
    const oldPart = path.join(oldLib, stageName, "file.part");
    const newPart = path.join(newLib, stageName, "file.part");
    await fs.mkdir(path.dirname(oldPart), { recursive: true });
    await fs.mkdir(path.dirname(newPart), { recursive: true });
    await fs.writeFile(oldPart, "my-partial");
    await fs.writeFile(newPart, "unrelated-profile-partial");
    const oldSt = await fs.lstat(path.dirname(oldPart));

    const q = new DownloadQueue(cfg, Library.empty(), 1, () => new Promise(() => {}));
    q.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "T", downloadUrl: url } }]);
    Reflect.get(q, "recordStageRecord").call(q, q.getItems()[0]!, {
      dir: path.dirname(oldPart),
      name: stageName,
      dev: oldSt.dev,
      ino: oldSt.ino,
    });
    q.pauseAll();

    const moveRes = await moveLibraryDir(oldLib, newLib, { indexedTracks: [], overwrite: false });
    expect(moveRes.movedFiles).toBe(0);

    q.updateConfig({ ...cfg, libraryDir: newLib, audioFormat: "flac" });
    q.cancelAll();
    await vi.waitFor(async () => {
      await expect(fs.stat(oldPart)).rejects.toMatchObject({ code: "ENOENT" });
    }, { timeout: 3000 });
    expect(await fs.readFile(newPart, "utf8")).toBe("unrelated-profile-partial");
    q.suspend();
  });
});

describe("Recheck-cfd2ee4 regressions: exclusive migration, stage ownership, uncertain aliases, linear scaling", () => {
  it("never overwrites a destination created concurrently during owner migration", async () => {
    const libraryDir = path.join(root, "mig-race");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const filePath = path.join(source, "A.mp3");
    await fs.writeFile(filePath, "source-track");
    const dest = path.join(libraryDir, "YouTube", "alice", "Singles", "A.mp3");

    const lib = Library.empty();
    await lib.upsert({
      id: "youtube:0",
      source: "youtube",
      sourceTrackId: "0",
      title: "Song 0",
      addedAt: "2025",
      fileSize: 12,
      filePath,
    });

    // Inject a concurrent writer creating `dest` right after entryAt(dest) sees ENOENT.
    const origLstat = fs.lstat;
    let injected = false;
    const spy = vi.spyOn(fs, "lstat").mockImplementation(async (p, ...rest) => {
      const res = origLstat(p, ...rest);
      if (!injected && String(p) === dest) {
        return res.catch(async err => {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            injected = true;
            await fs.writeFile(dest, "personal-soundtrack", { flag: "wx" });
          }
          throw err;
        });
      }
      return res;
    });
    try {
      const result = await migrateOwnerLayout(
        lib,
        { ...defaultConfig, libraryDir, youtubeHandle: "alice" },
        new Map(),
      );
      expect(result.moved).toBe(0);
      expect(await fs.readFile(dest, "utf8")).toBe("personal-soundtrack");
      expect(await fs.readFile(filePath, "utf8")).toBe("source-track");
      expect(lib.get("youtube:alice:0")?.pendingOwnerMove).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("preserves unrelated destination partials across move-merge and restart-after-conflict cancelAll", async () => {
    // 1. Directory merge: moveLibraryDir moves our partial into a pre-existing stage dir
    //    beside an unrelated sibling partial; cancelAll deletes ONLY our moved file.
    const mergeOld = path.join(root, "merge-old");
    const mergeNew = path.join(root, "merge-new");
    const url = "https://example.invalid/merge-track.mp3";
    const cfg = { ...defaultConfig, libraryDir: mergeOld, audioFormat: "mp3" as const };
    const { stageName, stageDir: oldStageDir } = stageLocationFor({ url, sourceLabel: "Links", config: cfg });
    const oldPart = path.join(oldStageDir, "Links", "Singles", "file.mp3.part");
    const siblingPart = path.join(mergeNew, stageName, "Links", "Singles", "earlier-title.mp3.part");
    const movedPart = path.join(mergeNew, stageName, "Links", "Singles", "file.mp3.part");
    await fs.mkdir(path.dirname(oldPart), { recursive: true });
    await fs.mkdir(path.dirname(siblingPart), { recursive: true });
    await fs.writeFile(oldPart, "my-partial");
    await fs.writeFile(siblingPart, "unrelated-sibling");

    const q = new DownloadQueue(cfg, Library.empty(), 1, () => new Promise(() => {}));
    q.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "T", downloadUrl: url } }]);
    const st = await fs.lstat(oldStageDir);
    Reflect.get(q, "recordStageRecord").call(q, q.getItems()[0]!, {
      dir: oldStageDir,
      name: stageName,
      dev: st.dev,
      ino: st.ino,
    });
    q.pauseAll();

    const mergeRes = await moveLibraryDir(mergeOld, mergeNew, { indexedTracks: [], overwrite: false });
    expect(mergeRes.movedFiles).toBe(1);
    q.updateConfig({ ...cfg, libraryDir: mergeNew });
    q.cancelAll();
    await vi.waitFor(async () => {
      await expect(fs.stat(movedPart)).rejects.toMatchObject({ code: "ENOENT" });
    }, { timeout: 3000 });
    expect(await fs.readFile(siblingPart, "utf8")).toBe("unrelated-sibling");
    q.suspend();

    // 2. Restart after skipped move conflict: restore + cancelAll deletes old owned stage
    //    and leaves the skipped destination conflict untouched.
    const restOld = path.join(root, "restart-old");
    const restNew = path.join(root, "restart-new");
    const cfg2 = { ...defaultConfig, libraryDir: restOld, audioFormat: "mp3" as const };
    const { stageName: name2, stageDir: oldDir2 } = stageLocationFor({ url, sourceLabel: "Links", config: cfg2 });
    const oldPart2 = path.join(oldDir2, "file.mp3.part");
    const conflictPart2 = path.join(restNew, name2, "file.mp3.part");
    await fs.mkdir(path.dirname(oldPart2), { recursive: true });
    await fs.mkdir(path.dirname(conflictPart2), { recursive: true });
    await fs.writeFile(oldPart2, "owned-old");
    await fs.writeFile(conflictPart2, "other-profile");

    const q2 = new DownloadQueue(cfg2, Library.empty(), 1, () => new Promise(() => {}));
    q2.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "T", downloadUrl: url } }]);
    const st2 = await fs.lstat(oldDir2);
    Reflect.get(q2, "recordStageRecord").call(q2, q2.getItems()[0]!, {
      dir: oldDir2,
      name: name2,
      dev: st2.dev,
      ino: st2.ino,
    });
    q2.pauseAll();
    const skipRes = await moveLibraryDir(restOld, restNew, { indexedTracks: [], overwrite: false });
    expect(skipRes.movedFiles).toBe(0);
    q2.updateConfig({ ...cfg2, libraryDir: restNew });
    const saved = snapshotItems([...q2.getItems()]);
    q2.suspend();

    const restored = new DownloadQueue({ ...cfg2, libraryDir: restNew }, Library.empty(), 1, () => new Promise(() => {}));
    restored.restore(saved);
    restored.cancelAll();
    await vi.waitFor(async () => {
      await expect(fs.stat(oldPart2)).rejects.toMatchObject({ code: "ENOENT" });
    }, { timeout: 3000 });
    expect(await fs.readFile(conflictPart2, "utf8")).toBe("other-profile");
    restored.suspend();
  });

  it("defers duplicate-ID merge when a protected alias realpath fails with EIO", async () => {
    const libraryDir = path.join(root, "rekey-io");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const filePath = path.join(source, "A.mp3");
    await fs.writeFile(filePath, "abc");
    const alias = path.join(libraryDir, "mine.mp3");
    await fs.symlink(filePath, alias);

    const row: Track = {
      id: "youtube:0",
      source: "youtube",
      sourceTrackId: "0",
      title: "Song 0",
      addedAt: "2025",
      fileSize: 3,
      filePath,
    };
    const lib = Library.empty();
    await lib.upsertMany([
      row,
      { ...row, id: "youtube:alice:0", owner: "alice", addedAt: "2026", filePath: alias, preserveOriginal: true },
    ]);

    const origRealpath = fs.realpath;
    let calls = 0;
    const spy = vi.spyOn(fs, "realpath").mockImplementation(async (p, ...rest) => {
      if (String(p) === alias && ++calls === 2) {
        throw Object.assign(new Error("temporary read error"), { code: "EIO" });
      }
      return origRealpath(p, ...rest);
    });
    try {
      await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    } finally {
      spy.mockRestore();
    }

    // Protected canonical row must still exist with preserveOriginal intact.
    expect(lib.get("youtube:alice:0")?.preserveOriginal).toBe(true);
    await reconcileLibrary(lib, new Map(), libraryDir);
    const wiped = await wipeDownloads(lib, lib.all(), libraryDir);
    expect(wiped.removed).toBe(0);
    expect(await fs.readFile(alias, "utf8")).toBe("abc");
  });

  it("defers wipe deletion when a protected local symlink lookup fails with EACCES/EIO", async () => {
    const libraryDir = path.join(root, "wipe-alias-io");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const filePath = path.join(source, "A.mp3");
    await fs.writeFile(filePath, "abc");
    const alias = path.join(libraryDir, "mine.mp3");
    await fs.symlink(filePath, alias);

    const dl: Track = {
      id: "youtube:alice:0",
      source: "youtube",
      sourceTrackId: "0",
      owner: "alice",
      title: "Song 0",
      addedAt: "2025",
      fileSize: 3,
      filePath,
    };
    const local: Track = {
      id: "local:mine",
      source: "local",
      sourceTrackId: "mine",
      title: "Mine",
      addedAt: "2025",
      fileSize: 3,
      filePath: alias,
    };
    const lib = Library.empty();
    await lib.upsertMany([dl, local]);

    const origRealpath = fs.realpath;
    const spy = vi.spyOn(fs, "realpath").mockImplementation(async (p, ...rest) => {
      if (String(p) === alias) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return origRealpath(p, ...rest);
    });
    try {
      const wiped = await wipeDownloads(lib, lib.all(), libraryDir);
      expect(wiped.removed).toBe(0);
      expect(wiped.skipped).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(alias, "utf8")).toBe("abc");
  });

  it("scales linearly in stat calls across many local album folders during first migration", async () => {
    const libraryDir = path.join(root, "album-folders");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const n = 60;
    const tracks: Track[] = [
      ...Array.from({ length: n }, (_, i) => ({
        id: `youtube:${i}`, source: "youtube" as const, sourceTrackId: String(i),
        title: `Song ${i}`, addedAt: "2026", fileSize: 3, filePath: path.join(source, `Song ${i}.mp3`),
      })),
      ...Array.from({ length: n }, (_, i) => ({
        id: `local:${i}`, source: "local" as const, sourceTrackId: String(i),
        title: `Local ${i}`, addedAt: "2025", fileSize: 3,
        filePath: path.join(libraryDir, `Album ${i}`, `Local ${i}.mp3`),
      })),
    ];
    for (const t of tracks) {
      await fs.mkdir(path.dirname(t.filePath), { recursive: true });
      await fs.writeFile(t.filePath, "abc");
    }
    const lib = Library.empty();
    await lib.upsertMany(tracks);

    const statSpy = vi.spyOn(fs, "stat");
    const first = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(first.moved).toBe(n);
    // Linear (at most ~2 sweeps = 2*n) instead of quadratic n*n (3,600).
    expect(statSpy.mock.calls.length).toBeLessThanOrEqual(2 * n + 10);

    statSpy.mockClear();
    const second = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(second.moved).toBe(0);
    expect(statSpy.mock.calls.length).toBe(0);
    statSpy.mockRestore();
  });
});

describe("Recheck-5b16d2a regressions: many-folder symlink swap, publish swap race, unstarted cancel & merge chains", () => {
  it("catches a regular local file replaced by a symlink mid-migration across >8 local folders", async () => {
    const { unlinkSync, symlinkSync } = await import("node:fs");
    const libraryDir = path.join(root, "nine-folders");
    const source = path.join(libraryDir, "YouTube", "Singles");
    await fs.mkdir(source, { recursive: true });
    const A = path.join(source, "A.mp3");
    const B = path.join(source, "B.mp3");
    const alias = path.join(libraryDir, "mine.mp3");
    await Promise.all([fs.writeFile(A, "aaa"), fs.writeFile(B, "bbb"), fs.writeFile(alias, "xxx")]);

    const rows: Track[] = [A, B].map((filePath, i) => ({
      id: `youtube:${i}`, source: "youtube" as const, sourceTrackId: String(i),
      title: `Song ${i}`, addedAt: String(2026 - i), fileSize: 3, filePath,
    }));
    const locals: Track[] = [{ ...rows[1]!, id: "local:mine", source: "local", sourceTrackId: "mine", filePath: alias }];
    for (let i = 1; i < 12; i++) {
      const dir = path.join(libraryDir, `album${i}`);
      await fs.mkdir(dir);
      const fp = path.join(dir, "song.mp3");
      await fs.writeFile(fp, "ddd");
      locals.push({ ...locals[0]!, id: `local:${i}`, sourceTrackId: String(i), filePath: fp });
    }
    const lib = Library.empty();
    await lib.upsertMany([...rows, ...locals]);

    let swapped = false;
    lib.onChange(() => {
      if (swapped) return;
      swapped = true;
      unlinkSync(alias);
      symlinkSync(B, alias);
    });

    const res = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(res.moved).toBe(1);
    expect(await fs.readFile(alias, "utf8")).toBe("bbb");
    await reconcileLibrary(lib, new Map(), libraryDir);
    const wiped = await wipeDownloads(lib, lib.all(), libraryDir);
    expect(wiped).toEqual({ removed: 1, failed: 0, skipped: 1 });
    expect(await fs.readFile(alias, "utf8")).toBe("bbb");
  });

  it("preserves both files when source or destination is replaced right after fs.link during migration", async () => {
    for (const mode of ["source", "dest"] as const) {
      const libraryDir = path.join(root, `swap-${mode}`);
      const source = path.join(libraryDir, "YouTube", "Singles");
      await fs.mkdir(source, { recursive: true });
      const filePath = path.join(source, "A.mp3");
      const replacement = path.join(root, `replacement-${mode}.mp3`);
      const dest = path.join(libraryDir, "YouTube", "alice", "Singles", "A.mp3");
      await Promise.all([fs.writeFile(filePath, "abc"), fs.writeFile(replacement, "sync replacement")]);

      const lib = Library.empty();
      await lib.upsert({
        id: "youtube:0", source: "youtube", sourceTrackId: "0",
        title: "Song 0", addedAt: "2025", fileSize: 3, filePath,
      });

      const origLink = fs.link;
      const spy = vi.spyOn(fs, "link").mockImplementation(async (src, dst) => {
        await origLink(src, dst);
        if (String(src) === filePath && String(dst) === dest) {
          await fs.rename(replacement, mode === "source" ? filePath : dest);
        }
      });
      try {
        const res = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
        expect(res.moved).toBe(0);
      } finally {
        spy.mockRestore();
      }
      const contents = await Promise.all([fs.readFile(filePath, "utf8"), fs.readFile(dest, "utf8")]);
      expect(contents.sort()).toEqual(["abc", "sync replacement"]);
    }
  });

  it("never deletes another queue's partial when canceling an unstarted pending row, preserves replaced merged files, and follows double moves", async () => {
    const url = "https://example.invalid/stage-safety.mp3";

    // 1. Unstarted pending row in a second queue must NOT delete first queue's paused stage.
    const sharedLib = path.join(root, "shared-unstarted");
    const cfgShared = { ...defaultConfig, libraryDir: sharedLib, audioFormat: "mp3" as const };
    const { stageDir: sharedStage, stageName: sharedName } = stageLocationFor({ url, sourceLabel: "Links", config: cfgShared });
    const sharedPart = path.join(sharedStage, "file.mp3.part");
    await fs.mkdir(sharedStage, { recursive: true });
    await fs.writeFile(sharedPart, "queue-1-partial");

    const contender = new DownloadQueue(cfgShared, Library.empty(), 1, () => new Promise(() => {}));
    contender.enqueue([
      { source: "link", sourceLabel: "Links", track: { id: "0", title: "Other", downloadUrl: url + "?other" } },
      { source: "link", sourceLabel: "Links", track: { id: "1", title: "Same", downloadUrl: url } },
    ]);
    expect(contender.getItems()[1]!.status).toBe("pending");
    contender.cancelAll();
    await new Promise(r => setTimeout(r, 100));
    expect(await fs.readFile(sharedPart, "utf8")).toBe("queue-1-partial");
    contender.suspend();
    expect(sharedName).toMatch(/^\.jukebox-stage-/);

    // 2. Replaced merged partial is NOT deleted by cancelAll.
    const repOld = path.join(root, "rep-old");
    const repNew = path.join(root, "rep-new");
    const cfgRep = { ...defaultConfig, libraryDir: repOld, audioFormat: "mp3" as const };
    const { stageDir: repStage, stageName: repName } = stageLocationFor({ url, sourceLabel: "Links", config: cfgRep });
    const repOrig = path.join(repStage, "Links", "Singles", "file.mp3.part");
    const repSibling = path.join(repNew, repName, "Links", "Singles", "earlier.mp3.part");
    const repMoved = path.join(repNew, repName, "Links", "Singles", "file.mp3.part");
    await fs.mkdir(path.dirname(repOrig), { recursive: true });
    await fs.mkdir(path.dirname(repSibling), { recursive: true });
    await fs.writeFile(repOrig, "ours");
    await fs.writeFile(repSibling, "unrelated");

    const qRep = new DownloadQueue(cfgRep, Library.empty(), 1, () => new Promise(() => {}));
    qRep.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "T", downloadUrl: url } }]);
    const repSt = await fs.lstat(repStage);
    Reflect.get(qRep, "recordStageRecord").call(qRep, qRep.getItems()[0]!, { dir: repStage, name: repName, dev: repSt.dev, ino: repSt.ino });
    qRep.pauseAll();
    await moveLibraryDir(repOld, repNew, { indexedTracks: [], overwrite: false });
    await fs.rename(repMoved, repMoved + ".backup");
    await fs.writeFile(repMoved, "replacement-file");
    qRep.updateConfig({ ...cfgRep, libraryDir: repNew });
    qRep.cancelAll();
    await new Promise(r => setTimeout(r, 150));
    expect(await fs.readFile(repMoved, "utf8")).toBe("replacement-file");
    expect(await fs.readFile(repSibling, "utf8")).toBe("unrelated");
    qRep.suspend();

    // 3. Double move (old -> new [merge] -> third [move]): cancelAll deletes only our moved file in third.
    const d1 = path.join(root, "double-1");
    const d2 = path.join(root, "double-2");
    const d3 = path.join(root, "double-3");
    const cfgD = { ...defaultConfig, libraryDir: d1, audioFormat: "mp3" as const };
    const { stageDir: dStage, stageName: dName } = stageLocationFor({ url, sourceLabel: "Links", config: cfgD });
    const dOrig = path.join(dStage, "Links", "Singles", "file.mp3.part");
    const dSibling2 = path.join(d2, dName, "Links", "Singles", "earlier.mp3.part");
    const dOurs3 = path.join(d3, dName, "Links", "Singles", "file.mp3.part");
    const dSibling3 = path.join(d3, dName, "Links", "Singles", "earlier.mp3.part");
    await fs.mkdir(path.dirname(dOrig), { recursive: true });
    await fs.mkdir(path.dirname(dSibling2), { recursive: true });
    await fs.writeFile(dOrig, "ours");
    await fs.writeFile(dSibling2, "unrelated");

    const qD = new DownloadQueue(cfgD, Library.empty(), 1, () => new Promise(() => {}));
    qD.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "T", downloadUrl: url } }]);
    const dSt = await fs.lstat(dStage);
    Reflect.get(qD, "recordStageRecord").call(qD, qD.getItems()[0]!, { dir: dStage, name: dName, dev: dSt.dev, ino: dSt.ino });
    qD.pauseAll();
    expect((await moveLibraryDir(d1, d2, { indexedTracks: [], overwrite: false })).movedFiles).toBe(1);
    await moveLibraryDir(d2, d3, { indexedTracks: [], overwrite: false });
    qD.updateConfig({ ...cfgD, libraryDir: d3 });
    qD.cancelAll();
    await vi.waitFor(async () => {
      await expect(fs.stat(dOurs3)).rejects.toMatchObject({ code: "ENOENT" });
    }, { timeout: 3000 });
    expect(await fs.readFile(dSibling3, "utf8")).toBe("unrelated");
    qD.suspend();
  });
});

describe("Deferred swap wipe protection, pause-during-setup isolation, second-merge identity, and legacy queue upgrade", () => {
  it("protects a same-size replacement from wipeDownloads after migration detects a concurrent swap", async () => {
    const { renameSync, existsSync } = await import("node:fs");
    const libraryDir = path.join(root, "swap-wipe-same");
    const source = path.join(libraryDir, "YouTube", "Singles");
    const dest = path.join(libraryDir, "YouTube", "alice", "Singles", "A.mp3");
    await fs.mkdir(source, { recursive: true });
    const filePath = path.join(source, "A.mp3");
    const replacement = path.join(root, "same-size-other.mp3");
    await fs.writeFile(filePath, "1111111111");
    await fs.writeFile(replacement, "2222222222");

    const lib = Library.empty();
    await lib.upsert({
      id: "youtube:0",
      source: "youtube",
      sourceTrackId: "0",
      title: "Song 0",
      addedAt: "2025",
      fileSize: 10,
      filePath,
    });

    let swapped = false;
    lib.onChange(() => {
      if (!swapped && existsSync(dest) && existsSync(filePath)) {
        renameSync(replacement, filePath);
        swapped = true;
      }
    });

    const res = await migrateOwnerLayout(lib, { ...defaultConfig, libraryDir, youtubeHandle: "alice" }, new Map());
    expect(swapped).toBe(true);
    expect(res.moved).toBe(0);
    expect(lib.get("youtube:alice:0")?.preserveOriginal).toBe(true);

    await reconcileLibrary(lib, new Map(), libraryDir);
    const wiped = await wipeDownloads(lib, lib.all(), libraryDir);
    expect(wiped.removed).toBe(0);
    expect(await fs.readFile(filePath, "utf8")).toBe("2222222222");
    expect(await fs.readFile(dest, "utf8")).toBe("1111111111");
  });

  it("never claims or deletes another queue's partial when paused during ensureTools setup", async () => {
    const sharedLib = path.join(root, "pause-setup-shared");
    const url = "https://example.invalid/pause-setup.mp3";
    const cfg = { ...defaultConfig, libraryDir: sharedLib, audioFormat: "mp3" as const };
    const { stageDir } = stageLocationFor({ url, sourceLabel: "Links", config: cfg });
    const otherPart = path.join(stageDir, "file.mp3.part");
    await fs.mkdir(stageDir, { recursive: true });
    await fs.writeFile(otherPart, "other-queue-partial");

    const q = new DownloadQueue(cfg, Library.empty(), 1, async () => {
      await new Promise(r => setTimeout(r, 1500));
    });
    q.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "T", downloadUrl: url } }]);
    await new Promise(r => setTimeout(r, 40));
    q.pauseAll();
    await vi.waitFor(() => expect(q.activeCount).toBe(0), { timeout: 3000 });
    expect(q.getItems()[0]?.status).toBe("paused");
    expect(q.getItems()[0]?.stageRecords).toBeUndefined();
    expect(q.getItems()[0]?.stageNames).toBeUndefined();

    q.cancelAll();
    await new Promise(r => setTimeout(r, 120));
    expect(await fs.readFile(otherPart, "utf8")).toBe("other-queue-partial");
    q.suspend();
  });

  it("drops merged file ownership when a replacement file is merged a second time", async () => {
    const url = "https://example.invalid/double-merge-replace.mp3";
    const d1 = path.join(root, "dmr-1");
    const d2 = path.join(root, "dmr-2");
    const d3 = path.join(root, "dmr-3");
    const cfg = { ...defaultConfig, libraryDir: d1, audioFormat: "mp3" as const };
    const { stageDir: stage1, stageName } = stageLocationFor({ url, sourceLabel: "Links", config: cfg });
    const orig1 = path.join(stage1, "Links", "Singles", "file.mp3.part");
    const sibling2 = path.join(d2, stageName, "Links", "Singles", "earlier.mp3.part");
    const merged2 = path.join(d2, stageName, "Links", "Singles", "file.mp3.part");
    const target3 = path.join(d3, stageName, "Links", "Singles", "file.mp3.part");
    await fs.mkdir(path.dirname(orig1), { recursive: true });
    await fs.mkdir(path.dirname(sibling2), { recursive: true });
    await fs.mkdir(path.dirname(target3), { recursive: true });
    await fs.writeFile(orig1, "ours");
    await fs.writeFile(sibling2, "unrelated");

    const q = new DownloadQueue(cfg, Library.empty(), 1, () => new Promise(() => {}));
    q.enqueue([{ source: "link", sourceLabel: "Links", track: { id: "1", title: "T", downloadUrl: url } }]);
    const st1 = await fs.lstat(stage1);
    Reflect.get(q, "recordStageRecord").call(q, q.getItems()[0]!, { dir: stage1, name: stageName, dev: st1.dev, ino: st1.ino });
    q.pauseAll();

    await moveLibraryDir(d1, d2, { indexedTracks: [], overwrite: false });
    await fs.rename(merged2, merged2 + ".backup");
    await fs.writeFile(merged2, "different-file-replaced");
    await moveLibraryDir(d2, d3, { indexedTracks: [], overwrite: false });

    q.updateConfig({ ...cfg, libraryDir: d3 });
    q.cancelAll();
    await new Promise(r => setTimeout(r, 150));
    expect(await fs.readFile(target3, "utf8")).toBe("different-file-replaced");
    q.suspend();
  });

  it("preserves paused jobs when upgrading legacy string mergedFiles while discarding unverified claims", async () => {
    const libDir = path.join(root, "upgrade-legacy");
    const stageName = ".jukebox-stage-1234567890abcdef";
    const stageDir = path.join(libDir, stageName);
    const part = path.join(stageDir, "file.mp3.part");
    await fs.mkdir(stageDir, { recursive: true });
    await fs.writeFile(part, "other-partial");

    // Simulate a legacy 5b16d2a persisted item with string[] mergedFiles.
    const legacyRow = {
      source: "link",
      sourceLabel: "Links",
      status: "paused",
      track: { id: "1", title: "Legacy", downloadUrl: "https://example.invalid/legacy.mp3" },
      stageNames: [stageName],
      stageRecords: [{ dir: stageDir, name: stageName, mergedFiles: [part] }],
    } as unknown as Parameters<typeof restorableItems>[0][number];

    const restoredRows = restorableItems([legacyRow], Library.empty());
    expect(restoredRows).toHaveLength(1);
    expect(restoredRows[0]?.track.id).toBe("1");
    expect(restoredRows[0]?.stageRecords).toBeUndefined();
    expect(restoredRows[0]?.stageNames).toBeUndefined();

    // Restoring and canceling must NOT delete the unverified partial by name.
    const q = new DownloadQueue({ ...defaultConfig, libraryDir: libDir }, Library.empty(), 1, () => new Promise(() => {}));
    q.restore(restoredRows);
    expect(q.getItems()).toHaveLength(1);
    q.cancelAll();
    await new Promise(r => setTimeout(r, 120));
    expect(await fs.readFile(part, "utf8")).toBe("other-partial");
    q.suspend();
  });
});
