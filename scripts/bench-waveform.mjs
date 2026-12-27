// macOS/Linux, system ffmpeg and ffprobe. Run from either checkout with
// NODE_ENV=production node --import tsx /path/to/scripts/bench-waveform.mjs
import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import React from "react";
import { render, cleanup } from "ink-testing-library";

const home = mkdtempSync(join(tmpdir(), "jukeboxcli-wave-"));
Object.assign(process.env, {
  JUKEBOXCLI_HOME: home, JUKEBOXCLI_ART: "simple", JUKEBOXCLI_SYSTEM_TOOLS: "1", LC_ALL: "C",
});
const from = file => import(join(process.cwd(), file));
const spawn = ChildProcess.prototype.spawn;
try {
  const { makeFakePlayback, makeStore } = await from("scripts/fake-data.ts");
  const { NowPlaying } = await from("src/ui/views/NowPlaying.tsx");
  const { StoreContext } = await from("src/ui/store.ts");
  const { ensureFfmpeg } = await from("src/bin/ffmpeg-fetch.ts");
  await ensureFfmpeg();
  const source = join(home, "noise.flac");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "anoisesrc=d=300:r=44100:a=0.01:s=1", "-ac", "2", "-c:a", "flac", source]);

  // Time only waveform children. Exclude fixture generation, art, Ink and playback.
  const jobs = [];
  ChildProcess.prototype.spawn = function (options) {
    if (!options.args.some(arg => arg.includes("astats=metadata"))) return spawn.call(this, options);
    const timer = "/usr/bin/time";
    const result = spawn.call(this, { ...options, file: timer, args: [timer, "-p", options.file, ...options.args.slice(1)] });
    let log = "";
    this.stderr.on("data", data => { log += data; });
    jobs.push(new Promise(resolve => this.once("close", code => resolve({ code, log }))));
    return result;
  };
  for (const [name, visualizer, count, cols] of [
    ["spectrum", "1", 1, 130], ["skips", "1", 5, 130],
    ["compact", "0", 1, 60], ["waveform", "0", 1, 130],
  ]) {
    process.env.JUKEBOXCLI_VISUALIZER = visualizer;
    const list = Array.from({ length: count }, (_, i) => {
      const filePath = join(home, name + i + ".flac");
      linkSync(source, filePath);
      return { id: "local:" + i, source: "local", title: "Track " + i, filePath, durationSec: 300 };
    });
    const playback = makeFakePlayback({ track: list[0], list, duration: 300 });
    const store = makeStore({ playback, cols, listRows: cols === 60 ? 10 : 34, section: "player" });
    store.config.artworkColours = false;
    const view = render(React.createElement(React.Fragment));
    Object.defineProperty(view.stdout, "columns", { value: cols });
    jobs.length = 0;
    for (const [index, track] of list.entries()) {
      Object.assign(playback.getState(), { track, index });
      view.rerender(React.createElement(StoreContext.Provider, { value: store }, React.createElement(NowPlaying)));
      await sleep(100);
    }
    const results = await Promise.all(jobs);
    let cpu = 0;
    const wall = [];
    for (const { code, log } of results) {
      assert.equal(code, 0, log);
      const seconds = key => Number(log.match(new RegExp(key + "\\s+([\\d.]+)"))?.[1]);
      cpu += seconds("user") + seconds("sys");
      wall.push(seconds("real"));
      assert.ok(Number.isFinite(cpu) && wall.at(-1) > 0, log);
    }
    await sleep(100);
    const frame = view.lastFrame();
    assert.ok(frame.includes("Track " + (count - 1)));
    assert.equal(frame.includes("TRACK WAVEFORM"), name === "waveform");
    assert.equal(frame.includes("LIVE SPECTRUM"), visualizer === "1");
    console.log({ name, jobs: jobs.length, cpuSeconds: +cpu.toFixed(2), wallSecondsPerJob: wall });
    view.unmount();
  }
} finally {
  cleanup();
  ChildProcess.prototype.spawn = spawn;
  rmSync(home, { recursive: true, force: true });
}
