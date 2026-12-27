// NODE_ENV=production node --import tsx scripts/bench-lyrics-panel.mjs
// From the checkout to measure, use this script's absolute path. No network or audio.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { cleanup, render } from "ink-testing-library";

const home = mkdtempSync(join(tmpdir(), "jukeboxcli-lyrics-panel-"));
process.env.JUKEBOXCLI_HOME = home;
try {
  const { makeStore, makeFakePlayback } = await import(join(process.cwd(), "scripts/fake-data.ts"));
  const { StoreContext } = await import(join(process.cwd(), "src/ui/store.ts"));
  const { LyricsPanel } = await import(join(process.cwd(), "src/ui/components/LyricsPanel.tsx"));
  const stamp = n => String(n).padStart(2, "0");
  for (const [size, text] of [[120, "one two three four five six seven eight nine ten"],
    [600, "one two three four five six seven eight nine ten"],
    [600, "東京 🎵 café 窓 駅 大阪 朝 昼 夜 海 風 空 森"]]) {
    const raw = Array.from({ length: size }, (_, i) =>
      `[${stamp(Math.floor(i / 60))}:${stamp(i % 60)}.00] Sample ${i} ${text}`).join("\n");
    const bytes = Buffer.byteLength(raw);
    assert(bytes <= 64 * 1024);
    writeFileSync(join(home, "sample.lrc"), raw);
    const track = { id: "local:sample", title: "Sample", source: "local", durationSec: size,
      addedAt: "2025", filePath: join(home, "sample.flac") };
    const playback = makeFakePlayback({ track, list: [track], index: 0, duration: size, position: 0 });
    const store = makeStore({ playback, region: "content", section: "player" });
    store.config.lyricsOnline = false;
    const panel = () => createElement(StoreContext.Provider, { value: store },
      createElement(LyricsPanel, { width: 80, height: 24, active: true }));
    const view = render(panel());
    const start = performance.now();
    while (!view.lastFrame()?.includes("› Sample 0 ") && performance.now() - start < 5000) await delay(20);
    assert(view.lastFrame()?.includes("› Sample 0 "));
    const times = [];
    for (let position = 1; position <= 25; position++) {
      playback.getState().position = position;
      const t = performance.now();
      view.rerender(panel());
      if (position > 4) times.push(performance.now() - t);
      assert(view.lastFrame()?.includes(`› Sample ${position} ${text}`));
    }
    console.log({ size, bytes, medianMs: +times.sort((a, b) => a - b)[10].toFixed(3) });
    cleanup();
  }
} finally {
  cleanup();
  rmSync(home, { recursive: true, force: true });
}
