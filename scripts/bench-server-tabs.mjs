// Run from each checkout with NODE_ENV=production node --import tsx /path/to/bench-server-tabs.mjs 300
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { render, cleanup } from "ink-testing-library";

const delay = Number(process.argv[2] ?? 300);
const profile = process.env.JUKEBOXCLI_HOME = mkdtempSync(join(tmpdir(), "jukebox-tabs-"));
const { makeStore } = await import(join(process.cwd(), "scripts/fake-data.ts"));
const { StoreContext } = await import(join(process.cwd(), "src/ui/store.ts"));
const { Servers } = await import(join(process.cwd(), "src/ui/sections/Servers.tsx"));
const { MediaServerStore } = await import(join(process.cwd(), "src/sources/media-server.ts"));

const artist = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), name: "Test Artist " + i, albumCount: 10 }));
const album = Array.from({ length: 500 }, (_, i) => ({ id: String(i), name: "Test Album " + i, artist: "TestArtist" }));
const artists = JSON.stringify({ "subsonic-response": { status: "ok", artists: { index: [{ artist }] } } });
const albums = JSON.stringify({ "subsonic-response": { status: "ok", albumList2: { album } } });
let calls = 0, bytes = 0;
const app = createServer((req, res) => {
  calls++;
  const body = req.url.includes("getArtists") ? artists : albums;
  bytes += Buffer.byteLength(body);
  setTimeout(() => res.end(body), delay);
});

try {
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  const mediaServers = MediaServerStore.empty();
  mediaServers.upsert({
    id: "fixture", kind: "subsonic", username: "fixture", token: "fixture", salt: "fixture",
    name: "Test server", url: "http://127.0.0.1:" + app.address().port,
  });
  const store = makeStore({ region: "content", listRows: 24, contentWidth: 110, mediaServers });
  store.config = { ...store.config, serverBrowseTab: "artists" };
  const view = render(React.createElement(React.Fragment));
  Object.defineProperty(view.stdout, "columns", { value: 110 });
  view.rerender(React.createElement(StoreContext.Provider, { value: store }, React.createElement(Servers)));

  const times = [];
  await wait(60);
  for (let i = 0; i < 12; i++) {
    const t = performance.now();
    view.stdin.write(i === 0 ? "\r" : i % 2 ? "[" : "]");
    while (!view.lastFrame()?.includes(i % 2 ? "Test Album 0" : "Test Artist 0")) {
      if (performance.now() - t > 3000) throw Error(view.lastFrame());
      await wait(2);
    }
    times.push(+(performance.now() - t).toFixed(2));
    await wait(45);
  }
  const repeats = times.slice(2).sort((a, b) => a - b);
  console.log({ delay, calls, bytes, times, revisitMedianMs: (repeats[4] + repeats[5]) / 2 });
} finally {
  cleanup();
  app.closeAllConnections();
  app.close();
  rmSync(profile, { recursive: true, force: true });
}
