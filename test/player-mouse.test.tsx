import { expect, it, vi } from "vitest";
import { renderReady, act, press } from "./ink-input";
import { StoreContext } from "../src/ui/store";
import { makeStore, makeFakePlayback } from "../scripts/fake-data";
import { NowPlaying } from "../src/ui/views/NowPlaying";
import { mouseEvents } from "../src/ui/mouse";
import { trackFromUrl } from "../src/player/url";
import { NowPlayingBar } from "../src/ui/components/NowPlayingBar";
vi.mock("../src/player/art", () => ({ loadCoverArt: async () => null, loadWaveform: async () => null }));

async function click(app: Awaited<ReturnType<typeof renderReady>>, label: string, offset = 1, button?: "right") {
  const rows = app.lastFrame()!.split("\n");
  const y = rows.findIndex(row => row.includes(label));
  expect(y, 'Missing mouse target ' + label).toBeGreaterThanOrEqual(0);
  const x = rows[y]!.indexOf(label) + offset;
  await act(async () => { mouseEvents.emit("press", { x, y, button }); });
}

it("clicks transport, volume and timeline; text capture blocks clicks and unmount removes listeners", async () => {
  const store = makeStore({ cols: 140, contentWidth: 138, listRows: 32, region: "content" });
  store.config.mouseMode = "click";
  const playback = store.playback;
  playback.prev = vi.fn(); playback.next = vi.fn(); playback.togglePause = vi.fn(); playback.changeVolume = vi.fn(); playback.seekTo = vi.fn();
  const before = mouseEvents.listenerCount("press");
  const node = () => <StoreContext.Provider value={store}><NowPlaying embedded /></StoreContext.Provider>;
  const app = await renderReady(node());
  await click(app, "[Prev]"); await click(app, "[Pause]"); await click(app, "[Next]"); await click(app, " + "); await click(app, " − ");
  expect(playback.prev).toHaveBeenCalledOnce(); expect(playback.togglePause).toHaveBeenCalledOnce(); expect(playback.next).toHaveBeenCalledOnce();
  expect(playback.changeVolume).toHaveBeenNthCalledWith(1, 5); expect(playback.changeVolume).toHaveBeenNthCalledWith(2, -5);
  await click(app, "─●", 3); expect(playback.seekTo).toHaveBeenCalledOnce();
  store.captureMode = "text"; await act(async () => { app.rerender(node()); });
  await click(app, "[Next]"); expect(playback.next).toHaveBeenCalledOnce();
  await act(async () => { app.unmount(); }); expect(mouseEvents.listenerCount("press")).toBe(before);
});
it("does not expose a seek target for live radio", async () => {
  const store = makeStore({ cols: 140, contentWidth: 138, listRows: 32, region: "content", playback: makeFakePlayback({ track: trackFromUrl("https://example.com/radio", true) }) });
  store.config.mouseMode = "click";
  store.playback.seekTo = vi.fn();
  store.playback.togglePause = vi.fn();
  const app = await renderReady(<StoreContext.Provider value={store}><NowPlaying embedded /></StoreContext.Provider>);
  expect(app.lastFrame()).toContain("LIVE · no seeking");
  await click(app, "[Pause]");
  expect(store.playback.togglePause).toHaveBeenCalledOnce();
  await click(app, "LIVE · no seeking");
  expect(store.playback.seekTo).not.toHaveBeenCalled();
});

it("opens player actions by right click, switches video by click and restores capture on close", async () => {
  const store = makeStore({ cols: 140, contentWidth: 138, listRows: 32, region: "content" });
  store.config.mouseMode = "click";
  store.setCaptureMode = vi.fn();
  store.playback.setPlaybackMode = vi.fn(async () => {});
  store.playback.togglePause = vi.fn(async () => {});
  const app = await renderReady(<StoreContext.Provider value={store}><NowPlaying embedded /></StoreContext.Provider>);
  await click(app, "[Pause]", 1, "right");
  expect(app.lastFrame()).toContain("Now Playing actions");
  expect(app.lastFrame()).toContain("NOW PLAYING");
  expect(app.lastFrame()).toContain("Playback queue");
  expect(store.setCaptureMode).toHaveBeenLastCalledWith("menu");
  expect(store.playback.togglePause).not.toHaveBeenCalled();
  await click(app, "Open video window");
  expect(store.playback.setPlaybackMode).toHaveBeenCalledWith("video");
  expect(store.setCaptureMode).toHaveBeenLastCalledWith("none");
  expect(app.lastFrame()).not.toContain("Now Playing actions");
});

it("dismisses the popup without activating the visible transport underneath", async () => {
  const store = makeStore({ cols: 140, contentWidth: 138, listRows: 32, region: "content" });
  store.config.mouseMode = "click";
  store.playback.next = vi.fn();
  const app = await renderReady(<StoreContext.Provider value={store}><NowPlaying embedded /></StoreContext.Provider>);
  await press(app, "c");
  await click(app, "[Next]");
  expect(app.lastFrame()).not.toContain("Now Playing actions");
  expect(store.playback.next).not.toHaveBeenCalled();
  expect(app.lastFrame()).toContain("Playback queue");
});

it("keeps the queue selection and player layout when navigating and closing popup actions", async () => {
  const store = makeStore({ cols: 140, contentWidth: 138, listRows: 32, region: "content" });
  const app = await renderReady(<StoreContext.Provider value={store}><NowPlaying embedded /></StoreContext.Provider>);
  const before = app.lastFrame();
  await press(app, "c"); await press(app, "\x1b[B"); await press(app, "\x1b[B");
  expect(app.lastFrame()).toContain("Now Playing actions");
  await press(app, "c"); expect(app.lastFrame()).toBe(before);
});

it("exposes explicit cookie recovery by player-menu keyboard and clickable error bar without saving config", async () => {
  const track=trackFromUrl("https://youtu.be/abcdefghijk");
  const store=makeStore({cols:140,contentWidth:138,listRows:32,region:"content",playback:makeFakePlayback({track,cookieRetryAvailable:true,error:"Could not read the selected browser cookies."})});
  store.config.mouseMode="click"; store.setConfig=vi.fn(); store.playback.retryWithoutCookies=vi.fn(async()=>{});
  const app=await renderReady(<StoreContext.Provider value={store}><NowPlaying embedded /></StoreContext.Provider>,140);
  expect(app.lastFrame()).toContain("Cookie access failed"); await press(app,"c");
  expect(app.lastFrame()).toContain("› Retry without cookies"); await press(app,"\r");
  expect(store.playback.retryWithoutCookies).toHaveBeenCalledOnce();
  await act(async()=>app.unmount());
  const bar=await renderReady(<StoreContext.Provider value={store}><NowPlayingBar /></StoreContext.Provider>,140);
  await click(bar, "[Retry without cookies]");
  expect(store.playback.retryWithoutCookies).toHaveBeenCalledTimes(2); expect(store.setConfig).not.toHaveBeenCalled();
});
