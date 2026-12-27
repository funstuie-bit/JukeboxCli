import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Resolve paths only after selecting a fresh profile, including a disposable music folder.
export async function downloadFixture() {
  const profile = mkdtempSync(join(tmpdir(), "jukebox-download-"));
  process.env.JUKEBOXCLI_HOME = profile;
  process.once("exit", () => rmSync(profile, { force: true, recursive: true }));
  const { loadConfig } = await import("../src/config/config");
  const { ensureFfmpeg } = await import("../src/bin/ffmpeg-fetch");
  const { ensureYtDlp } = await import("../src/bin/ytdlp-fetch");
  const config = await loadConfig();
  await ensureYtDlp(console.log, config.ytdlpChannel, config.ytdlpProvider);
  await ensureFfmpeg(console.log);
  return config;
}
