import { afterEach, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execa } from "execa";
import { loadWaveform } from "../src/player/art";
import { feedsFromPlaylist } from "../src/player/feeds";
import { createSponsorBlockClient } from "../src/player/sponsorblock";
import { SPECTRUM_MODES, spectrumRows } from "../src/player/spectrum";
import { replaceDirectory } from "../src/player/replace-directory";

vi.mock("execa", () => ({ execa: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

it("keeps silent frames in their original waveform buckets", async () => {
  const stdout = ["-12", "-inf", "-inf", "-6"].map(db => "lavfi.astats.Overall.RMS_level=" + db).join("\n");
  vi.mocked(execa).mockResolvedValueOnce({ stdout } as never);
  const samples = (await loadWaveform("fixture", 4))?.samples;
  expect(samples).toHaveLength(4);
  expect(samples![1]).toBeLessThan(0.1);
  expect(samples![2]).toBeLessThan(0.1);
  expect(samples![0]).toBeGreaterThan(0.5);
  expect(samples![3]).toBe(1);
});

it("evicts old entries even when later extractions all fail", async () => {
  const stdout = "lavfi.astats.Overall.RMS_level=-6\n".repeat(4);
  vi.mocked(execa).mockResolvedValueOnce({ stdout } as never).mockRejectedValue(Error("invalid"));
  expect(await loadWaveform("old", 4)).not.toBeNull();
  for (let i = 0; i < 401; i++) await loadWaveform("bad-" + i, 4);
  expect(await loadWaveform("old", 4)).toBeNull();
});

it("retains the verified HLS manifest rather than a media segment", () => {
  const url = "https://example.invalid/live.m3u";
  const tracks = feedsFromPlaylist("#EXTM3U\n#EXT-X-TARGETDURATION:6\nchunk.ts", url);
  expect(tracks).toMatchObject([{ streamUrl: url, isLive: true }]);
});

it("ignores unsolicited skip categories", async () => {
  const lookup = createSponsorBlockClient(async () => Response.json([
    { category: "intro", segment: [0, 8] }, { category: "sponsor", segment: [10, 20] },
  ]));
  expect(await lookup("abcdefghijk", ["intro"], new AbortController().signal)).toMatchObject([{ category: "intro" }]);
});

it.each(SPECTRUM_MODES)("keeps fixed row widths for a single %s band", mode => {
  for (let width = 1; width <= 32; width++) {
    expect(spectrumRows([-10], width, 3, [], mode).map(row => row.length)).toEqual([width, width, width]);
  }
});

it("preserves the only working installation when replacement and rollback both fail", async () => {
  const root = process.env.JUKEBOXCLI_HOME!;
  const target = path.join(root, "live");
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, "original"), "working");
  const rename = fs.rename.bind(fs);
  vi.spyOn(fs, "rename").mockImplementationOnce(rename).mockRejectedValue(Error("blocked"));
  await expect(replaceDirectory(path.join(root, "incoming"), target)).rejects.toThrow(/Backup at/);
  const backup = (await fs.readdir(root)).find(s => s.startsWith("live.backup-"));
  expect(await fs.readFile(path.join(root, backup!, "previous", "original"), "utf8")).toBe("working");
});
