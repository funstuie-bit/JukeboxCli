import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { renderReady, press } from "./ink-input";
import { makeStore } from "../scripts/fake-data";
import { StoreContext } from "../src/ui/store";
import { Settings } from "../src/ui/sections/Settings";
import { defaultConfig, type Config } from "../src/config/config";
import { updateYtDlpNow } from "../src/bin/ytdlp-update";
import { detectSystemYtDlp } from "../src/bin/ytdlp-fetch";

vi.mock("../src/bin/ytdlp-update", () => ({ updateYtDlpNow: vi.fn() }));
vi.mock("../src/bin/ytdlp-fetch", async original => ({
  ...await original<typeof import("../src/bin/ytdlp-fetch")>(), detectSystemYtDlp: vi.fn(),
}));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });
async function open(initial: Partial<Config> = {}) {
  vi.stubEnv("JUKEBOXCLI_SYSTEM_TOOLS", "1");
  const save = vi.fn();
  function Fixture() {
    const [config, setConfig] = useState({ ...defaultConfig, ...initial });
    return <StoreContext.Provider value={makeStore({ config, region: "content", listRows: 20,
      binaries: { mpv: "mpv", ffmpeg: "ffmpeg", ffprobe: "ffprobe", ytDlp: "/fixture/system/yt-dlp" },
      setConfig: next => { save(next); setConfig(next); } })}><Settings /></StoreContext.Provider>;
  }
  const view = await renderReady(<Fixture />);
  for (let i = 0; i < 6; i++) await press(view, "\x1b[B");
  await press(view, "\r");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Active this launch: system"));
  return { view, save };
}

it("allows Homebrew users to stage nightly without claiming it is already active", async () => {
  vi.mocked(updateYtDlpNow).mockResolvedValue("2026.09.14.123");
  const { view, save } = await open();
  expect(view.lastFrame()).toContain("Next launch: system");
  await press(view, "\r");
  await vi.waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ ytdlpProvider: "managed", ytdlpChannel: "nightly" })));
  expect(updateYtDlpNow).toHaveBeenCalledWith("nightly");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Restart JukeboxCli to apply"));
  expect(view.lastFrame()).toContain("Active this launch: system");
  expect(view.lastFrame()).toContain("Next launch: app-managed nightly");
});

it("keeps preferences unchanged when an update fails", async () => {
  vi.mocked(updateYtDlpNow).mockRejectedValue(Error("Could not download update"));
  const { view, save } = await open();
  await press(view, "\r");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Could not download update"));
  expect(save).not.toHaveBeenCalled();
});

async function selectSystem(path: string | null) {
  vi.mocked(detectSystemYtDlp).mockResolvedValue(path);
  const { view, save } = await open({ ytdlpProvider: "managed" });
  await press(view, "\x1b[B");
  await press(view, "\x1b[B");
  await press(view, "\r");
  expect(detectSystemYtDlp).toHaveBeenCalledTimes(1);
  return { view, save };
}

it("switches back to system only after confirming a runnable system binary", async () => {
  const { save } = await selectSystem("/fixture/system/yt-dlp");
  await vi.waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ ytdlpProvider: "system" })));
  expect(updateYtDlpNow).not.toHaveBeenCalled();
});

it("keeps managed preferences if the system binary is missing", async () => {
  const { view, save } = await selectSystem(null);
  await vi.waitFor(() => expect(view.lastFrame()).toContain("System yt-dlp not found"));
  expect(save).not.toHaveBeenCalled();
  expect(updateYtDlpNow).not.toHaveBeenCalled();
});
