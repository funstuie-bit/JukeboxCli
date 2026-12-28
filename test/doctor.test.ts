import { afterEach, expect, it, vi } from "vitest";
import { installationReport } from "../src/cli/doctor";
import { promises as fs } from "node:fs";
import path from "node:path";
import { configFile } from "../src/config/paths";
import { ytDlpPath } from "../src/bin/ytdlp-fetch";
vi.mock("../src/util/exec", () => ({ findOnPath: vi.fn(async (name: string) => "/fixture/" + name) }));
const execa = vi.hoisted(() => vi.fn<(
  file: string, args: string[], options: { timeout: number },
) => Promise<{ stdout: string }>>());
vi.mock("execa", () => ({ execa }));
afterEach(async () => { vi.resetAllMocks(); vi.unstubAllEnvs(); await fs.rm(configFile, { force: true }); });

it("allows bounded cold yt-dlp startup while keeping other probes short", async () => {
  vi.stubEnv("JUKEBOXCLI_SYSTEM_TOOLS", "1");
  execa.mockResolvedValue({ stdout: "fixture version" });
  const report = await installationReport();
  expect(report.ok).toBe(true);
  expect(report.toolsMode).toBe("system-managed tools (no app downloads/updates)");
  expect(execa).toHaveBeenCalledWith("/fixture/yt-dlp", ["--version"], { timeout: 15000 });
  expect(execa).toHaveBeenCalledWith("/fixture/ffmpeg", ["-version"], { timeout: 5000 });
});

it.each([
  [{ timedOut: true }, "Timed out after 15 seconds"],
  [{ exitCode: 1 }, "Exited with code 1"],
  [{ code: "ENOENT" }, "Could not start executable"],
])("reports the actual probe failure without exposing process output", async (failure, message) => {
  execa.mockRejectedValue({ ...failure, stderr: "private diagnostic data" });
  const report = await installationReport();
  expect(report.ok).toBe(false);
  expect(report.tools.find(tool => tool.name === "yt-dlp")?.error).toBe(message);
  expect(JSON.stringify(report)).not.toContain("private diagnostic data");
});

it("reports an app-managed override separately from Homebrew's other tools", async () => {
  vi.stubEnv("JUKEBOXCLI_SYSTEM_TOOLS", "1");
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  await fs.writeFile(configFile, JSON.stringify({ ytdlpProvider: "managed", ytdlpChannel: "nightly" }));
  execa.mockResolvedValue({ stdout: "fixture version" });
  const report = await installationReport();
  expect(report.ytDlpProvider).toBe("managed");
  expect(report.toolsMode).toContain("system-managed mpv/ffmpeg");
  expect(report.managedYtDlp).toMatchObject({ path: ytDlpPath(), requestedChannel: "nightly", version: "fixture version" });
});

it("does not treat a cached copy as active when system ownership is selected", async () => {
  vi.stubEnv("JUKEBOXCLI_SYSTEM_TOOLS", "1");
  execa.mockImplementation(async file => {
    if (file === "/fixture/yt-dlp") throw Error("missing");
    return { stdout: "fixture version" };
  });
  const report = await installationReport();
  expect(report.ok).toBe(false);
  expect(report.ytDlpProvider).toBe("system");
  expect(report.managedYtDlp).toBeUndefined();
  expect(execa).not.toHaveBeenCalledWith(ytDlpPath(), expect.anything(), expect.anything());
});

it("accepts a working bundled pair only in automatic mode", async () => {
  execa.mockImplementation(async (file) => {
    if (String(file).startsWith("/fixture/ff")) throw Error("broken system tool");
    return { stdout: "working" };
  });
  vi.stubEnv("JUKEBOXCLI_SYSTEM_TOOLS", "0");
  expect((await installationReport()).ok).toBe(true);
  vi.stubEnv("JUKEBOXCLI_SYSTEM_TOOLS", "1");
  expect((await installationReport()).ok).toBe(false);
});
