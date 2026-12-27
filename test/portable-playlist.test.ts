import { expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../src/config/paths";
import { decodePlaylist, encodePlaylist, writePlaylist, readPlaylist } from "../src/library/portable-playlist";
import { trackFromUrl } from "../src/player/url";
import type { Track } from "../src/library/types";
const track = (root: string): Track => ({ id: "a", title: "Song", artist: "Artist", source: "local", sourceTrackId: "a", filePath: `${root}/Album/a.mp3`, addedAt: "2026-01-01" });
it.each(["json", "m3u"] as const)("round-trips ordered mixed queues across music roots (%s)", format => {
  const radio = { ...trackFromUrl("https://example.com/radio", true), title: "Station" };
  const youtube = trackFromUrl("https://youtube.com/watch?v=dQw4w9WgXcQ");
  const { content } = encodePlaylist([track("/old/music"), radio, youtube, radio], "/old/music", format);
  expect(content).not.toContain("/old/music");
  const result = decodePlaylist(content, [track("/new/music")], "/new/music");
  expect(result).toMatchObject({ missing: 0, invalid: 0, total: 4 });
  expect(result.tracks.map(t => t.title)).toEqual(["Song", "Station", youtube.title, "Station"]);
  expect(result.tracks[1]).toMatchObject({ streamType: "radio", isLive: true });
  expect(result.tracks[2]).toMatchObject({ streamType: "extractor", source: "youtube" });
});
it("reports missing files and rejects traversal, credentials and command schemes", () => {
  const content = JSON.stringify({ format: "jukeboxcli-playlist", version: 1, entries: [
    { kind: "local", path: "missing.mp3" }, { kind: "local", path: "../secret" },
    { kind: "local", path: "/etc/passwd" }, { kind: "local", path: "C:\\secret" },
    { kind: "stream", url: "file:///etc/passwd" }, { kind: "stream", url: "https://user:pass@example.com" },
    { kind: "stream", url: "https://example.com/stream", type: "shell" }, null,
  ] });
  expect(decodePlaylist(content, [], "/music")).toEqual({ tracks: [], missing: 1, invalid: 7, total: 8 });
});
it("does not leak outside-library paths and strips line injection", () => {
  const { content, omitted } = encodePlaylist([track("/private"), { ...track("/music"), title: "Song\n#EXTINF:bad" }], "/music", "m3u");
  expect(omitted).toBe(1); expect(content).not.toContain("/private"); expect(content).not.toContain("\n#EXTINF:bad");
});
it("rejects oversized and unsupported documents", () => {
  expect(() => decodePlaylist("a".repeat(2097153), [], "/music")).toThrow("2 MB");
  expect(() => decodePlaylist('{"version":2}', [], "/music")).toThrow("Unsupported");
  expect(() => decodePlaylist("https://example.com", [], "/music")).toThrow("extended M3U");
});
it("writes private files exclusively and reads the result", async () => {
  await fs.mkdir(paths.temp, { recursive: true });
  const file = path.join(paths.temp, "playlist.json");
  await writePlaylist(file, [track("/music")], "/music");
  await expect(writePlaylist(file, [], "/music")).rejects.toThrow();
  expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  expect((await readPlaylist(file, [], "/music")).missing).toBe(1);
});

it("doesn't inspect local paths when previewing streams", async () => {
  await fs.mkdir(paths.temp, { recursive: true });
  const file = path.join(paths.temp, "streams.m3u");
  const stream = trackFromUrl("https://example.invalid/channel", true);
  await writePlaylist(file, [stream, stream], paths.temp);
  const local = { ...track(paths.temp), get filePath(): string { throw new Error("unexpected local lookup"); } };
  const preview = await readPlaylist(file, [local], paths.temp);
  expect(preview.tracks.map(t => t.id)).toEqual([stream.id, stream.id]);
  expect(preview).toMatchObject({ missing: 0, invalid: 0, total: 2 });
});

it("bounds file checks and preserves mixed order and duplicates across a failed read", async () => {
  const root = paths.temp;
  await fs.mkdir(root, { recursive: true });
  const file = path.join(root, "mixed.json");
  const local = Array.from({ length: 32 }, (_, i) => ({
    ...track(root), id: String(i), filePath: path.join(root, i + ".flac"),
  }));
  const stream = trackFromUrl("https://example.invalid/channel", true);
  await writePlaylist(file, [local[0]!, stream, ...local, local[1]!], root);
  const regular = await fs.stat(file), directory = await fs.stat(root);
  const stat = vi.spyOn(fs, "stat");
  let active = 0, peak = 0;
  stat.mockImplementation(async pathName => {
    peak = Math.max(peak, ++active);
    try {
      const base = path.basename(String(pathName));
      // Let every active worker start, and finish the first song last.
      await new Promise(resolve => setTimeout(resolve, base === "0.flac" ? 10 : 0));
      if (base === "2.flac") throw Object.assign(new Error("offline"), { code: "EIO" });
      return base === "3.flac" ? directory : regular;
    } finally {
      active--;
    }
  });
  try {
    // Simulate a separate library miss for the last track.
    const preview = await readPlaylist(file, local.slice(0, -1), root);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(16);
    expect(active).toBe(0);
    expect(stat).toHaveBeenCalledTimes(33);
    expect(preview).toMatchObject({ missing: 3, invalid: 0, total: 35 });
    expect(preview.tracks.map(t => t.id)).toEqual([
      "0", stream.id, "0", "1", ...local.slice(4, -1).map(t => t.id), "1",
    ]);
  } finally {
    stat.mockRestore();
  }
});

it("checks the playlist file before inspecting any local tracks", async () => {
  await fs.mkdir(paths.temp, { recursive: true });
  const file = path.join(paths.temp, "original.m3u");
  const link = path.join(paths.temp, "linked.m3u");
  const local = track(paths.temp);
  await writePlaylist(file, [local], paths.temp);
  await fs.symlink(file, link);
  const inspect = vi.fn(() => local.filePath);
  const library = [{ ...local, get filePath() { return inspect(); } }];
  await expect(readPlaylist(link, library, paths.temp)).rejects.toThrow();
  expect(inspect).not.toHaveBeenCalled();
  await expect(readPlaylist(paths.temp, library, paths.temp)).rejects.toThrow();
  expect(inspect).not.toHaveBeenCalled();
});
