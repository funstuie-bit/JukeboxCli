// NODE_ENV=production node --import tsx scripts/bench-spectrum-ui.mjs queue 10000
// Use the same absolute script path from the base checkout. Also try lyrics,
// expanded or small. No mpv, network or actual audio required.
import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createElement, Fragment } from "react";
import { cleanup, render } from "ink-testing-library";

const [mode = "queue", count = "10000"] = process.argv.slice(2);
assert(["queue", "lyrics", "expanded", "small"].includes(mode));
const size = Number(count);
assert(Number.isInteger(size) && size > 0 && size <= 100_000);
const lyrics = mode === "lyrics" || mode === "expanded";
const home = mkdtempSync(join(tmpdir(), "jukeboxcli-spectrum-ui-"));
process.env.JUKEBOXCLI_HOME = home;
process.env.JUKEBOXCLI_ART = "simple";
process.env.JUKEBOXCLI_VISUALIZER = "1";

try {
  const { makeFakePlayback, makeStore } = await import(join(process.cwd(), "scripts/fake-data.ts"));
  const { NowPlaying } = await import(join(process.cwd(), "src/ui/views/NowPlaying.tsx"));
  const { StoreContext } = await import(join(process.cwd(), "src/ui/store.ts"));
  const list = Array.from({ length: size }, (_, i) => ({
    id: "local:" + i, source: "local", addedAt: "2025", durationSec: 600,
    title: "Échos du soir — Songs from the Island · Live at Sun Street Studios " + i,
    artist: "Music Band • 夕陽樂隊 " + i, filePath: join(home, "sample.flac"),
  }));
  if (lyrics) {
    const stamp = value => String(value).padStart(2, "0");
    writeFileSync(join(home, "sample.lrc"), Array.from({ length: 600 }, (_, i) =>
      `[${stamp(Math.floor(i / 60))}:${stamp(i % 60)}.00] Sample ${i} one two three four five six seven eight nine ten`,
    ).join("\n"));
  }
  const events = new EventEmitter();
  const playback = makeFakePlayback({ track: list[0], list, index: 0, duration: 600, position: 20 });
  playback.on = events.on.bind(events);
  playback.off = events.off.bind(events);
  let queueReads = 0;
  const entries = playback.queueEntries;
  playback.queueEntries = () => { queueReads++; return entries(); };
  const cols = mode === "small" ? 80 : 130;
  const store = makeStore({ playback, cols, listRows: mode === "small" ? 14 : 34,
    region: "content", section: "player", pendingPlayerAction: mode === "expanded" ? "fullscreenLyrics" : lyrics ? "lyrics" : undefined });
  store.config = { ...store.config, artworkColours: false, lyricsOnline: false };
  const view = render(createElement(Fragment));
  Object.defineProperty(view.stdout, "columns", { value: cols });
  view.rerender(createElement(StoreContext.Provider, { value: store }, createElement(NowPlaying)));
  await delay(150);
  if (lyrics) {
    for (let i = 0; i < 100 && !view.lastFrame().includes("Sample "); i++) await delay(50);
    assert.match(view.lastFrame(), /Sample /);
  }
  if (mode === "queue") assert.match(view.lastFrame(), /Playback queue/);
  const visible = view.lastFrame().includes("LIVE SPECTRUM");
  assert.equal(visible, mode === "queue" || mode === "lyrics");

  // Match the mpv event cadence and dB range. No simultaneous progress ticks.
  const ticks = Array.from({ length: 30 }, (_, i) =>
    Array.from({ length: 8 }, (_, j) => -15 - ((i * j + 3 * i) % 48)));
  const start = view.frames.length;
  queueReads = 0;
  const t = performance.now(), initial = process.cpuUsage();
  for (const levels of ticks) {
    events.emit("spectrum", levels);
    await delay(50);
  }
  await delay(100);
  const cpu = process.cpuUsage(initial), elapsed = performance.now() - t;
  const frames = view.frames.slice(start);
  const distinctFrames = new Set(frames).size;
  if (visible) {
    assert(distinctFrames > 1);
    assert(frames.some(frame => frame.includes("▀")));
  }
  console.log(JSON.stringify({ mode, size, events: ticks.length, queueReads, frames: frames.length,
    distinctFrames, elapsedMs: +elapsed.toFixed(2), cpuMs: (cpu.user + cpu.system) / 1000 }));
} finally {
  cleanup();
  rmSync(home, { recursive: true, force: true });
}
