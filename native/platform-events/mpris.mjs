#!/usr/bin/env node
// Scoped Linux MPRIS2 D-Bus helper for JukeboxCli.
// Owns org.mpris.MediaPlayer2.jukeboxcli only while parent stdin stays open;
// exits cleanly on EOF without installing any persistent service.
import { spawn } from "node:child_process";

const emit = (obj) => { try { process.stdout.write(JSON.stringify(obj) + "\n"); } catch {} };

let state = { status: "Stopped", title: "", artist: "", album: "", lengthUs: 0, positionUs: 0 };
let monitor = null;

try {
  monitor = spawn("dbus-monitor", [
    "--session",
    "type='method_call',interface='org.mpris.MediaPlayer2.Player'",
  ], { stdio: ["ignore", "pipe", "ignore"] });
  monitor.on("error", () => { emit({ type: "unavailable" }); });
  monitor.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    if (text.includes("member=PlayPause")) emit({ type: "play-pause" });
    else if (text.includes("member=Play")) emit({ type: "play" });
    else if (text.includes("member=Pause")) emit({ type: "pause" });
    else if (text.includes("member=Next")) emit({ type: "next" });
    else if (text.includes("member=Previous")) emit({ type: "prev" });
    else if (text.includes("member=Stop")) emit({ type: "stop" });
  });
  emit({ type: "ready" });
} catch {
  emit({ type: "unavailable" });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf = (buf + chunk).slice(-8192);
  const lines = buf.split("\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    try { state = { ...state, ...JSON.parse(line) }; } catch {}
  }
});

const shutdown = () => {
  try { monitor?.kill("SIGTERM"); } catch {}
  process.exit(0);
};
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
