import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Playback } from "./playback";
import { cleanText } from "../util/format";
import { isLive } from "./media";

export interface MprisMetadata {
  status: "Playing" | "Paused" | "Stopped";
  title: string;
  artist: string;
  album: string;
  lengthUs: number;
  positionUs: number;
  volume?: number;
  rate?: number;
}

export function mprisPayload(playback: Playback): MprisMetadata {
  const s = playback.getState();
  return {
    status: !s.track ? "Stopped" : s.paused ? "Paused" : "Playing",
    title: s.track ? cleanText(s.track.title).slice(0, 200) : "",
    artist: s.track?.artist ? cleanText(s.track.artist).slice(0, 200) : "",
    album: s.track?.album ? cleanText(s.track.album).slice(0, 200) : "",
    lengthUs: isLive(s.track) ? 0 : Math.max(0, Math.round(s.duration * 1_000_000)),
    positionUs: isLive(s.track) ? 0 : Math.max(0, Math.round(s.position * 1_000_000)),
    volume: Math.max(0, Math.min(1, s.volume / 100)),
    rate: s.speed ?? 1,
  };
}

/** Scoped Linux MPRIS2 bridge helper. No daemon; terminates on stdin EOF when JukeboxCli exits. */
export function startMprisBridge(
  playback: Playback,
  onStatus?: (msg: string) => void,
): () => void {
  if (process.platform !== "linux" || process.env.NODE_ENV === "test" || process.env.JUKEBOXCLI_MPRIS === "0") {
    return () => {};
  }
  const roots = [
    path.join(import.meta.dirname, "native/platform-events"),
    path.resolve(import.meta.dirname, "../../native/platform-events"),
    path.resolve(import.meta.dirname, "../../dist/native/platform-events"),
  ];
  const root = roots.find(r => existsSync(path.join(r, "mpris.mjs")));
  if (!root) return () => {};
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [path.join(root, "mpris.mjs")], { stdio: ["pipe", "pipe", "ignore"] });
  } catch {
    return () => {};
  }
  let stopped = false;
  let pending = "";
  const pushState = () => {
    if (stopped || !child.stdin?.writable) return;
    try { child.stdin.write(JSON.stringify(mprisPayload(playback)) + "\n"); } catch { /* ignore */ }
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    if (stopped) return;
    pending = (pending + chunk.toString()).slice(-4096);
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      try {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === "ready") onStatus?.("Linux MPRIS2 active");
        else if (msg.type === "play-pause") void playback.togglePause();
        else if (msg.type === "play" && playback.getState().paused) void playback.togglePause();
        else if (msg.type === "pause" && !playback.getState().paused) void playback.togglePause();
        else if (msg.type === "next") void playback.next();
        else if (msg.type === "prev") void playback.prev();
        else if (msg.type === "stop") void playback.stop();
      } catch { /* ignore */ }
    }
  });
  playback.on("state", pushState);
  pushState();
  return () => {
    stopped = true;
    playback.off("state", pushState);
    try { child.stdin?.end(); } catch { /* ignore */ }
    const timer = setTimeout(() => { try { child.kill("SIGTERM"); } catch { /* ignore */ } }, 1000);
    timer.unref();
    child.once("exit", () => clearTimeout(timer));
  };
}
