import net from "node:net";
import path from "node:path";
import { promises as fs, chmodSync, rmSync } from "node:fs";
import { paths } from "../config/paths";
import { cleanText, formatDuration } from "../util/format";
import { isLive } from "./media";
import type { Playback } from "./playback";

export const CTL_ACTIONS = ["play", "pause", "toggle", "next", "prev", "stop", "status"] as const;
export type CtlAction = typeof CTL_ACTIONS[number];

export interface ControlStatus {
  running: boolean;
  state: "playing" | "paused" | "stopped";
  title?: string;
  artist?: string;
  album?: string;
  position: number;
  duration: number;
  volume: number;
  speed: number;
  live: boolean;
  queueCount: number;
}

export function controlSocketPath(): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\jukeboxcli-ctl-${process.pid}`
    : path.join(paths.temp, "control.sock");
}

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

export function formatStatusLine(status: ControlStatus): string {
  if (!status.running || status.state === "stopped" || !status.title) return "Stopped";
  const icon = status.state === "paused" ? "⏸" : "▶";
  const who = status.artist ? `${status.title} — ${status.artist}` : status.title;
  const time = status.live ? "LIVE" : `${formatDuration(status.position)} / ${status.duration > 0 ? formatDuration(status.duration) : "—"}`;
  const speed = status.speed !== 1 ? `, ${status.speed}×` : "";
  return `${icon} ${who}  ${time}  (vol ${status.volume}%${speed})`;
}

/** Waybar / Omarchy single-line JSON output; empty string when idle so the module hides. */
export function formatBarJson(status: ControlStatus | null): string {
  if (!status || !status.running || status.state === "stopped" || !status.title) return "";
  const icon = status.state === "paused" ? "⏸" : "♪";
  const label = status.artist ? `${status.title} — ${status.artist}` : status.title;
  return JSON.stringify({
    text: `${icon} ${label}`.slice(0, 80),
    tooltip: formatStatusLine(status),
    class: status.state,
    alt: status.state,
  });
}

/** Start a profile-scoped, mode-0600 Unix control socket for CLI remote commands. */
export async function startControlServer(
  playback: Playback,
  socketPath = controlSocketPath(),
): Promise<{ close: () => void }> {
  if (process.platform !== "win32") {
    await fs.mkdir(path.dirname(socketPath), { recursive: true });
    try { rmSync(socketPath, { force: true }); } catch { /* ignore */ }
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
      try { server.close(); } catch { /* ignore */ }
      if (process.platform !== "win32") {
        try { rmSync(socketPath, { force: true }); } catch { /* ignore */ }
      }
    },
  };
}

export function sendControlCommand(
  action: CtlAction,
  socketPath = controlSocketPath(),
  timeoutMs = 2500,
): Promise<ControlStatus | null> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(Error("Control socket timed out.")); }, timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      sock.write(JSON.stringify({ action }) + "\n");
    });
    sock.on("data", chunk => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(timer);
      sock.end();
      try {
        const res = JSON.parse(buf.slice(0, nl)) as { ok?: boolean; status?: ControlStatus; error?: string };
        if (res.ok && res.status) resolve(res.status);
        else reject(Error(res.error || "Control command failed."));
      } catch {
        reject(Error("Invalid response from running JukeboxCli."));
      }
    });
    sock.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") resolve(null);
      else reject(err);
    });
  });
}
