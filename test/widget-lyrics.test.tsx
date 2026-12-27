import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, press, renderReady } from "./ink-input";
import { makeStore, makeFakePlayback, PLACEHOLDER_TRACKS } from "../scripts/fake-data";
import { StoreContext } from "../src/ui/store";
import { LyricsPanel } from "../src/ui/components/LyricsPanel";
import { loadLyrics, lyricsOffsets, saveLocalLrc } from "../src/player/lyrics";

vi.mock("../src/player/lyrics", async original => ({
  ...await original<typeof import("../src/player/lyrics")>(),
  loadLyrics: vi.fn(), saveLocalLrc: vi.fn(), lyricsOffsets: { get: vi.fn(), set: vi.fn() },
}));
const lyrics = { source: "Local LRC" as const, lines: [{ at: 10, text: "Marker" }], plain: ["Marker"] };
const load = () => act(async () => { await vi.advanceTimersByTimeAsync(450); });
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(loadLyrics).mockResolvedValue({ message: "", lyrics });
  vi.mocked(lyricsOffsets.get).mockResolvedValue(0);
});
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it("accumulates nudges immediately, saves unshifted timestamps, and ignores late writes from a previous track", async () => {
  const store = makeStore({ playback: makeFakePlayback({ position: 9.8 }) });
  store.config.lyricsLeadSec = 0;
  const pending: (() => void)[] = [];
  vi.mocked(lyricsOffsets.set).mockImplementation((_, value) => new Promise(resolve => pending.push(() => resolve(value))));
  vi.mocked(saveLocalLrc).mockResolvedValue("fixture.lrc");
  const node = () => <StoreContext.Provider value={store}><LyricsPanel height={12} width={70} active /></StoreContext.Provider>;
  const view = await renderReady(node());
  await load();
  expect(view.lastFrame()).not.toContain("› Marker");
  await press(view, "]");
  await press(view, "]");
  expect(lyricsOffsets.set).toHaveBeenLastCalledWith(PLACEHOLDER_TRACKS[0]!.id, 0.2);
  expect(view.lastFrame()).toContain("› Marker");
  await press(view, "s");
  expect(saveLocalLrc).toHaveBeenCalledWith(PLACEHOLDER_TRACKS[0], lyrics);
  vi.mocked(lyricsOffsets.get).mockResolvedValue(-0.4);
  store.playback.getState().track = PLACEHOLDER_TRACKS[1]!;
  await act(async () => view.rerender(node()));
  await load();
  await act(async () => { for (const finish of pending) finish(); });
  expect(view.lastFrame()).toContain("offset -0.4s");
  expect(view.lastFrame()).not.toContain("› Marker");
});

it("reserves distinct heading and track rows in short expanded panels", async () => {
  const store = makeStore();
  const node = (height: number) => <StoreContext.Provider value={store}><LyricsPanel height={height} width={70} active expanded /></StoreContext.Provider>;
  const view = await renderReady(node(5));
  await load();
  for (const height of [5, 7, 8, 9]) {
    await act(async () => view.rerender(node(height)));
    const lines = view.lastFrame()!.split("\n");
    expect(lines).toHaveLength(height);
    expect(lines[1]).toContain("LYRICS · FULL");
    expect(lines[2]).toContain("Song Title");
    expect(view.lastFrame()).toContain("Marker");
  }
});

it("rounds candidate duration once across the minute boundary", async () => {
  vi.mocked(loadLyrics).mockResolvedValue({ message: "", candidates: [{
    id: 1, artist: "Fixture", title: "Candidate", duration: 119.8, album: "", instrumental: false, plainLyrics: "Marker", syncedLyrics: "",
  }] });
  const view = await renderReady(<StoreContext.Provider value={makeStore()}><LyricsPanel height={12} width={70} active /></StoreContext.Provider>);
  await load();
  expect(view.lastFrame()).toContain("Candidate · 2:00");
});
