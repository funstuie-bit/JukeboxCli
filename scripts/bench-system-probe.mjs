// From each checkout, run node /path/to/bench-system-probe.mjs with yt-dlp on PATH.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const profile = mkdtempSync(join(tmpdir(), "jukebox-probe-"));
try {
  const code = `
    import { ensureYtDlp } from "./src/bin/ytdlp-fetch.ts";
    const start = performance.now();
    await ensureYtDlp(undefined, "stable", "system");
    console.log(performance.now() - start);
  `;
  const times = Array.from({ length: 6 }, () =>
    Number(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code],
      { env: { ...process.env, JUKEBOXCLI_HOME: profile, HOME: profile } })));
  console.log({ coldMs: times[0], repeatMedianMs: times.slice(1).sort((a,b) => a-b)[2], times });
} finally {
  rmSync(profile, { recursive: true, force: true });
}
