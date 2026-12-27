import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execa } from "execa";

vi.mock("execa", () => ({ execa: vi.fn() }));
const native = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 1]);
let file: string;

async function boot() {
  vi.resetModules();
  const { ensureYtDlp } = await import("../src/bin/ytdlp-fetch");
  return ensureYtDlp(undefined, "stable", "system");
}

beforeEach(async () => {
  const home = await fs.mkdtemp(path.join(process.env.JUKEBOXCLI_HOME!, "probe-"));
  vi.stubEnv("JUKEBOXCLI_HOME", home);
  for (const key of Object.keys(process.env)) {
    if (/^(LD|DYLD)_/.test(key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("PATH", home);
  file = path.join(home, "yt-dlp");
  await fs.writeFile(file, native, { mode: 0o755 });
  vi.mocked(execa).mockResolvedValue({} as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it("reuses a successful probe for two minutes without extending the expiry", async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  expect(await boot()).toBe(file);
  clock.mockReturnValue(start + 119_999);
  expect(await boot()).toBe(file);
  expect(execa).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(start + 120_000);
  expect(await boot()).toBe(file);
  expect(execa).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(start);
  await boot();
  expect(execa).toHaveBeenCalledTimes(3);
  // Explicit detection in Settings still runs its own check.
  const { detectSystemYtDlp } = await import("../src/bin/ytdlp-fetch");
  expect(await detectSystemYtDlp()).toBe(file);
  expect(execa).toHaveBeenCalledTimes(4);
});

it("checks PATH and execute permissions on each launch, even for a cached tool", async () => {
  await boot();
  const dir = path.join(path.dirname(file), "next");
  await fs.mkdir(dir);
  const next = path.join(dir, "yt-dlp");
  await fs.link(file, next);
  vi.stubEnv("PATH", dir);
  expect(await boot()).toBe(next);
  expect(execa).toHaveBeenLastCalledWith(next, ["--version"], expect.anything());
  await fs.chmod(next, 0o644);
  await expect(boot()).rejects.toThrow("System yt-dlp is missing");
  await fs.rm(next);
  await expect(boot()).rejects.toThrow("System yt-dlp is missing");
});

it("rechecks a same-size replacement and never records a failed probe", async () => {
  await boot();
  await fs.writeFile(file + ".new", native, { mode: 0o755 });
  await fs.rename(file + ".new", file);
  vi.mocked(execa).mockRejectedValueOnce(new Error("broken"));
  await expect(boot()).rejects.toThrow("System yt-dlp is missing");
  expect(await boot()).toBe(file);
  expect(execa).toHaveBeenCalledTimes(3);
});

it("rechecks scripts and never shares a success between profiles", async () => {
  await boot();
  vi.stubEnv("JUKEBOXCLI_HOME", path.join(path.dirname(file), "second"));
  await boot();
  expect(execa).toHaveBeenCalledTimes(2);
  await fs.writeFile(file, "#!/bin/sh\nexit 0\n");
  await boot();
  await boot();
  expect(execa).toHaveBeenCalledTimes(4);
});

it("runs a live check with library loader overrides", async () => {
  await boot();
  vi.stubEnv("LD_LIBRARY_PATH", "/test");
  vi.mocked(execa).mockRejectedValueOnce(new Error("missing shared library"));
  await expect(boot()).rejects.toThrow("System yt-dlp is missing");
  await boot();
  expect(execa).toHaveBeenCalledTimes(3);
});

it("does not reuse malformed, future or failed cache entries", async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  await boot();
  const cache = path.join(path.dirname(file), "cache", "system-ytdlp-probe.json");
  const saved = JSON.parse(await fs.readFile(cache, "utf8"));
  await fs.writeFile(cache, JSON.stringify({ ...saved, checkedAt: String(start) }));
  await boot();
  expect(execa).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(start - 1);
  vi.mocked(execa).mockRejectedValueOnce(new Error("missing shared library"));
  await expect(boot()).rejects.toThrow("System yt-dlp is missing");
  clock.mockReturnValue(start + 1);
  await boot();
  expect(execa).toHaveBeenCalledTimes(4);
});

it("does not cache success if the file changes during the probe", async () => {
  vi.mocked(execa).mockImplementationOnce((async () => {
    await fs.writeFile(file, Buffer.concat([native, Buffer.of(2)]));
    return {};
  }) as typeof execa);
  await boot();
  await boot();
  expect(execa).toHaveBeenCalledTimes(2);
});
