import { promises as fs } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { parseCliArgs } from "../src/cli/args";
import { validateCookiesFile } from "../src/config/cookies";
import { importFromYtDlpConfig } from "../src/config/import";
import { binDir } from "../src/config/paths";
import { fetchResilient } from "../src/util/net";
import { findDownloadedFile } from "../src/util/recover-path";

vi.mock("../src/util/exec", async original => ({
  ...await original<typeof import("../src/util/exec")>(),
  findOnPath: async () => null,
}));

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["--typo", "https://example.org"], ["--typo=1"], ["--format", "--help"], ["--play", "-v"], ["--format="],
])("rejects incomplete or unsupported options %s", (...args) => {
  expect(parseCliArgs(args)).toEqual({ kind: "invalid", arg: args[0] });
});

it("accepts literal option-like values inline", () => {
  expect(parseCliArgs(["--play=--help"])).toMatchObject({ kind: "run", initialPlay: "--help" });
});

it("checks the cookie file header rather than arbitrary tokens", async () => {
  const file = path.join(process.env.JUKEBOXCLI_HOME!, "cookies");
  for (const header of ["# HTTP Cookie File", "# Netscape HTTP Cookie File"]) {
    await fs.writeFile(file, header + "\n");
    expect(await validateCookiesFile(file)).toBe(true);
  }
  await fs.writeFile(file, "not\tHttpOnly\tcookies");
  expect(await validateCookiesFile(file)).toBe(false);
});

it("rejects combined yt-dlp options while preserving quoted values", async () => {
  const file = path.join(process.env.JUKEBOXCLI_HOME!, "yt-dlp.conf");
  await fs.writeFile(file, "-f bestaudio --audio-format mp3");
  expect(await importFromYtDlpConfig(file)).toMatchObject({ success: false, imported: {} });
  await fs.writeFile(file, '-o "Song -- live"\n--audio-format mp3');
  expect(await importFromYtDlpConfig(file)).toMatchObject({
    success: true, imported: { outputTemplate: "Song -- live", audioFormat: "mp3" },
  });
});

it("does not match an unrelated title to an empty or short normalised stem", async () => {
  const dir = process.env.JUKEBOXCLI_HOME!;
  for (const name of ["!!!.flac", "g.flac"]) {
    const candidate = path.join(dir, name);
    await fs.writeFile(candidate, "fixture");
    expect(await findDownloadedFile(path.join(dir, "missing.flac"), { title: "An unrelated song" })).toBeUndefined();
    await fs.rm(candidate);
  }
});

it("aborts during Retry-After without waiting for the next attempt", async () => {
  const controller = new AbortController();
  const fetchImpl = vi.fn(async () => new Response(null, { status: 503, headers: { "Retry-After": "60" } }));
  const request = fetchResilient("https://example.invalid", { fetchImpl, signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await expect(request).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchImpl).toHaveBeenCalledOnce();
}, 2000);

it("repairs an unhealthy cached ffprobe and checks both downloads before stamping", async () => {
  vi.stubEnv("JUKEBOXCLI_SYSTEM_TOOLS", "0");
  const ff = await import("../src/bin/ffmpeg-fetch");
  await fs.mkdir(binDir, { recursive: true });
  const stamp = path.join(binDir, "ffmpeg-version.json");
  await fs.writeFile(stamp, JSON.stringify({ tag: ff.FFBIN_TAG }));
  for (const file of [ff.ffmpegBinPath(), ff.ffprobeBinPath()]) await fs.writeFile(file, "old");
  const fetcher = vi.fn(async () => new Response(gzipSync("new")));
  const probe = vi.fn(async (file: string) => {
    if (file === ff.ffprobeBinPath()) throw Error("broken ffprobe");
  });
  await expect(ff.ensureFfmpeg(undefined, fetcher, probe)).rejects.toThrow(/could not start/);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await expect(fs.stat(stamp)).rejects.toMatchObject({ code: "ENOENT" });
  const healthy = vi.fn(async (_file: string) => {});
  await ff.ensureFfmpeg(undefined, fetcher, healthy);
  expect(healthy.mock.calls.map(call => call[0])).toEqual([ff.ffmpegBinPath(), ff.ffprobeBinPath()]);
  expect(JSON.parse(await fs.readFile(stamp, "utf8")).tag).toBe(ff.FFBIN_TAG);
});
