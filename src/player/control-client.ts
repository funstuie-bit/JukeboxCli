import { createHash } from "node:crypto";
import net from "node:net";
import path from "node:path";
import { paths } from "../config/paths";
import { formatDuration } from "../util/duration";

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
    ? `\\\\.\\pipe\\jukeboxcli-ctl-${createHash("sha256").update(paths.data.toLowerCase()).digest("hex")}`
    : path.join(paths.temp, "control.sock");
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
    sock.on("end", () => {
      // Once the peer ends its stream there can be no more response bytes.
      if (buf.includes("\n")) return;
      clearTimeout(timer);
      reject(Error("Control socket closed before a complete response."));
    });
    sock.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") resolve(null);
      else reject(err);
    });
  });
}
