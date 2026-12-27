import net from "node:net";
import path from "node:path";
import { promises as fs, chmodSync, lstatSync, unlinkSync } from "node:fs";
import { cleanText } from "../util/format";
import { isLive } from "./media";
import type { Playback } from "./playback";
import { CTL_ACTIONS, type CtlAction, type ControlStatus, controlSocketPath } from "./control-client";
export * from "./control-client";

export function snapshotStatus(playback: Playback): ControlStatus {
  const s = playback.getState();
  const state: ControlStatus["state"] = !s.track ? "stopped" : s.paused ? "paused" : "playing";
  return {
    running: true,
    state,
    ...(s.track?.title ? { title: cleanText(s.track.title) } : {}),
    ...(s.track?.artist ? { artist: cleanText(s.track.artist) } : {}),
    ...(s.track?.album ? { album: cleanText(s.track.album) } : {}),
    position: s.position,
    duration: s.duration,
    volume: s.volume,
    speed: s.speed ?? 1,
    live: isLive(s.track),
    queueCount: s.list.length,
  };
}

async function removeStaleSocket(file: string): Promise<void> {
  const before = lstatSync(file, { throwIfNoEntry: false });
  if (!before?.isSocket()) return;
  const refused = await new Promise<boolean>(resolve => {
    const probe = net.connect(file);
    const finish = (stale: boolean) => { probe.destroy(); resolve(stale); };
    probe.once("connect", () => finish(false));
    probe.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
    probe.setTimeout(1000, () => finish(false));
  });
  if (!refused) return;
  // Another launch may have replaced the stale endpoint during the probe.
  const current = lstatSync(file, { throwIfNoEntry: false });
  if (current?.isSocket() && current.dev === before.dev && current.ino === before.ino) unlinkSync(file);
}

/** Start a profile-scoped, mode-0600 Unix control socket for CLI remote commands. */
export async function startControlServer(
  playback: Playback,
  socketPath = controlSocketPath(),
): Promise<{ close: () => void }> {
  if (process.platform !== "win32") {
    await fs.mkdir(path.dirname(socketPath), { recursive: true });
    await removeStaleSocket(socketPath);
  }
  const server = net.createServer(conn => {
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", chunk => {
      buf = (buf + chunk).slice(0, 4096);
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl).trim();
      buf = "";
      void (async () => {
        try {
          const req = JSON.parse(line) as { action?: string };
          const action = req?.action as CtlAction;
          if (!CTL_ACTIONS.includes(action)) {
            conn.end(JSON.stringify({ ok: false, error: "unknown action" }) + "\n");
            return;
          }
          if (action === "play" && playback.getState().paused) await playback.togglePause();
          else if (action === "pause" && !playback.getState().paused && playback.getState().track) await playback.togglePause();
          else if (action === "toggle") await playback.togglePause();
          else if (action === "next") await playback.next();
          else if (action === "prev") await playback.prev();
          else if (action === "stop") await playback.stop();
          conn.end(JSON.stringify({ ok: true, status: snapshotStatus(playback) }) + "\n");
        } catch (e) {
          conn.end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : "command failed" }) + "\n");
        }
      })();
    });
    conn.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      if (process.platform !== "win32") {
        try { chmodSync(socketPath, 0o600); } catch { /* ignore */ }
      }
      resolve();
    });
  });
  return {
    close() {
      // Node removes its bound Unix socket on close. A later close must
      // never unlink a new server's endpoint.
      if (server.listening) server.close();
    },
  };
}
