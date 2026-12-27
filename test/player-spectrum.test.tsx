import { EventEmitter } from "node:events";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeFakePlayback, makeStore } from "../scripts/fake-data";
import { trackFromUrl } from "../src/player/url";
import { StoreContext, type Store } from "../src/ui/store";
import { NowPlaying } from "../src/ui/views/NowPlaying";

vi.mock("../src/player/art", () => ({ loadCoverArt: async () => null, loadWaveform: async () => null }));
beforeEach(() => { vi.stubEnv("JUKEBOXCLI_VISUALIZER", "1"); });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

function player() {
  const events = new EventEmitter();
  const track = trackFromUrl("https://example.invalid/sample.mp3");
  const playback = makeFakePlayback({ track, list: [track] });
  playback.on = (name, listener) => { events.on(name, listener); return playback; };
  playback.off = (name, listener) => { events.off(name, listener); return playback; };
  const queueReads = vi.spyOn(playback, "queueEntries");
  const store = makeStore({ playback, cols: 130, listRows: 34, region: "content" });
  const screen = (overrides: Partial<Store> = {}) => (
    <StoreContext.Provider value={{ ...store, ...overrides }}><NowPlaying /></StoreContext.Provider>
  );
  const listeners = (count: number) => vi.waitFor(() => expect(events.listenerCount("spectrum")).toBe(count));
  return { events, playback, queueReads, screen, listeners };
}

it("animates bars and peak caps without reading the queue until playback state changes", async () => {
  const { events, playback, queueReads, screen, listeners } = player();
  const view = render(screen());
  await listeners(1);
  expect(view.lastFrame()).toContain("Playback queue");
  queueReads.mockClear();
  events.emit("spectrum", Array(8).fill(-16));
  await vi.waitFor(() => expect(view.lastFrame()).toContain("██"));
  events.emit("spectrum", Array(8).fill(-120));
  await vi.waitFor(() => expect(view.lastFrame()).toContain("▀▀"));
  expect(queueReads).not.toHaveBeenCalled();
  events.emit("state", { ...playback.getState(), paused: true });
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Paused"));
  expect(view.lastFrame()).not.toContain("▀▀");
  expect(queueReads).toHaveBeenCalled();
});

it("listens only while visible and active, detaches on unmount and never doubles up", async () => {
  const { screen, listeners } = player();
  const view = render(screen());
  await listeners(1);
  for (const props of [{ cols: 80, listRows: 14 }, { powerSaving: true }, { uiObscured: true }]) {
    view.rerender(screen(props));
    await listeners(0);
    view.rerender(screen());
    await listeners(1);
  }
  view.rerender(screen({ pendingPlayerAction: "fullscreenLyrics" }));
  await listeners(0);
  expect(view.lastFrame()).not.toContain("LIVE SPECTRUM");
  view.stdin.write("e");
  await listeners(1);
  view.unmount();
  await listeners(0);
});
