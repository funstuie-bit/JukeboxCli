import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { act, press, renderReady } from "./ink-input";
import { PlayHistory } from "../src/player/history";
import { trackFromUrl } from "../src/player/url";
import { StoreContext } from "../src/ui/store";
import { History } from "../src/ui/sections/History";
import { Home } from "../src/ui/sections/Home";
import { makeStore, makeFakeLibrary, makeFakePlayback } from "../scripts/fake-data";
const stream = { ...trackFromUrl("https://example.com/song.mp3"), title: "Stream fixture", durationSec: 259 };

it("keeps legacy history, persists allowlisted streams privately and retains them when local files disappear", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "jukeboxcli-history-")), "history.json");
  await writeFile(file, JSON.stringify({ version: 1, entries: [{ id: "old-local", at: "2026-09-09" }] }));
  const history = await PlayHistory.load(file);
  history.record({ ...stream, headers: { Authorization: "secret" }, url: "https://signed.example/secret" } as typeof stream);
  await history.flush();
  expect(history.ids()).toEqual([stream.id, "old-local"]);
  const saved = await readFile(file, "utf8");
  expect(saved).not.toContain("secret");
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const restored = await PlayHistory.load(file);
  expect(restored.getStream(stream.id)?.durationSec).toBe(259);
  restored.retain(() => false);
  expect(restored.ids()).toEqual([stream.id]);
  restored.record(stream); expect(restored.ids()).toEqual([stream.id]);
  restored.remove(stream.id); await restored.flush();
  expect((await PlayHistory.load(file)).ids()).toEqual([]);
});

it("rejects unsafe persisted stream URLs", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "jukeboxcli-history-")), "history.json");
  await writeFile(file, JSON.stringify({ version: 1, entries: [{ id: stream.id, at: "today", stream: { ...stream, streamUrl: "file:///secret" } }] }));
  expect((await PlayHistory.load(file)).getStream(stream.id)).toBeUndefined();
});

it("shows and replays a stream from History and Home without adding a library file", async () => {
  const history = PlayHistory.empty(); history.record(stream);
  const playTrack = vi.fn();
  const store = makeStore({ history, playTrack, playback: makeFakePlayback({ track: stream }), library: makeFakeLibrary([]), region: "content", rows: 40, contentWidth: 90 });
  const view = await renderReady(<StoreContext.Provider value={store}><History /></StoreContext.Provider>);
  expect(view.lastFrame()).toContain("Stream fixture");
  expect(view.lastFrame()).toContain("4:19");
  await press(view, "\r"); expect(playTrack).toHaveBeenCalledWith(expect.objectContaining({ id: stream.id }), expect.any(Array));
  await act(async () => { view.unmount(); }); playTrack.mockClear();
  const home = await renderReady(<StoreContext.Provider value={store}><Home /></StoreContext.Provider>);
  expect(home.lastFrame()).toContain("Recent · Stream fixture");
  for (let i = 0; i < 6; i++) { await press(home, "\x1b[B"); }
  await press(home, "\r"); expect(playTrack).toHaveBeenCalledWith(expect.objectContaining({ id: stream.id }));
  expect(store.library.has(stream.id)).toBe(false);
  await act(async () => { home.unmount(); });
  const remove = await renderReady(<StoreContext.Provider value={store}><History /></StoreContext.Provider>);
  await press(remove, "d"); expect(remove.lastFrame()).toContain("Remove from history");
  await press(remove, "y"); expect(history.ids()).toEqual([]);
});
