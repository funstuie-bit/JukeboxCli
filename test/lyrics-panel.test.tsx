import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, press, renderReady } from "./ink-input";
import stringWidth from "string-width";
import * as layout from "../src/ui/components/lyric-layout";
import { LyricsPanel } from "../src/ui/components/LyricsPanel";
import { StoreContext } from "../src/ui/store";
import { makeStore, makeFakePlayback } from "../scripts/fake-data";
import { trackFromUrl } from "../src/player/url";
import { loadLyrics, type LyricsResult } from "../src/player/lyrics";
vi.mock("../src/player/lyrics", async original => ({ ...await original<typeof import("../src/player/lyrics")>(), loadLyrics: vi.fn(), lyricsOffsets: { get: async () => 0 } }));
const fixture: LyricsResult = { message: "", lyrics: { source: "LRCLIB", lines: [{ at: 0, text: "Fixture line" }], plain: ["Fixture line"] } };
beforeEach(() => { vi.useFakeTimers(); });
async function flushDebounce() {
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.resetAllMocks(); });
describe("lyrics panel boundaries", () => {
  it("centres a small neighbourhood around the active line instead of showing the whole song", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => ({ at: i, text: `Fixture number ${i}` }));
    vi.mocked(loadLyrics).mockResolvedValue({ message: "", lyrics: { source: "LRCLIB", lines, plain: lines.map(l => l.text) } });
    const store = makeStore({ playback: makeFakePlayback({ position: 7 }) });
    const view = await renderReady(<StoreContext.Provider value={store}><LyricsPanel width={70} height={30} active /></StoreContext.Provider>);
    await flushDebounce();
    const frame = view.lastFrame()!;
    expect(frame).toContain("› Fixture number 7"); expect(frame).not.toContain("Fixture number 0"); expect(frame).not.toContain("Fixture number 19");
    const activeRow = frame.split("\n").findIndex(row => row.includes("› Fixture"));
    expect(activeRow).toBeGreaterThan(10); expect(activeRow).toBeLessThan(19);
    await press(view, "\u001b[A"); expect(view.lastFrame()).toContain("browsing");
    await press(view, "f"); expect(view.lastFrame()).toContain("following playback");
    expect(loadLyrics).toHaveBeenCalledTimes(1);
  });
  it("moves the highlight without rewrapping until width, sync mode or lyrics change", async () => {
    const lines = Array.from({ length: 100 }, (_, i) => ({ at: i, text: `Fixture ${i} 東京` }));
    vi.mocked(loadLyrics).mockResolvedValueOnce({ message: "", lyrics: { source: "Local LRC", lines, plain: ["Plain version"] } })
      .mockResolvedValueOnce(fixture);
    const wrap = vi.spyOn(layout, "wrapLyric");
    const playback = makeFakePlayback({ position: 7 });
    const store = makeStore({ playback });
    const node = (width = 70) => <StoreContext.Provider value={store}><LyricsPanel width={width} height={14} active /></StoreContext.Provider>;
    const view = await renderReady(node());
    await flushDebounce();
    expect(view.lastFrame()).toContain("› Fixture 7 東京");
    expect(wrap).toHaveBeenCalledTimes(lines.length);
    wrap.mockClear();
    for (const position of [8, 87, 4]) {
      playback.getState().position = position;
      await act(async () => { view.rerender(node()); });
      expect(view.lastFrame()).toContain(`› Fixture ${position} 東京`);
    }
    expect(wrap).not.toHaveBeenCalled();
    await act(async () => { view.rerender(node(35)); });
    expect(wrap).toHaveBeenCalledTimes(lines.length);
    expect(view.lastFrame()).toContain("› Fixture 4 東京");
    playback.getState().engine = "external";
    await act(async () => { view.rerender(node(35)); });
    expect(view.lastFrame()).toContain("Plain version");
    playback.getState().track = { ...playback.getState().track!, id: "replacement" };
    await act(async () => { view.rerender(node(35)); });
    await flushDebounce();
    expect(view.lastFrame()).toContain("Fixture line");
    expect(view.lastFrame()).not.toContain("Plain version");
  });
  it("wraps long active lines within a narrow panel and shows genuine word-sync status", async () => {
    const words = [{ at: 0, text: "First" }, { at: 1, text: "second" }, { at: 2, text: "東京🎵" }, { at: 3, text: "longlonglongword" }];
    const text = words.map(w => w.text).join(" ");
    vi.mocked(loadLyrics).mockResolvedValue({ message: "", lyrics: { source: "Local LRC", lines: [{ at: 0, text, words }], plain: [text] } });
    const store = makeStore({ playback: makeFakePlayback({ position: 2 }) });
    const view = await renderReady(<StoreContext.Provider value={store}><LyricsPanel width={35} height={14} active /></StoreContext.Provider>);
    await flushDebounce(); const rows = view.lastFrame()!.split("\n");
    expect(view.lastFrame()).toContain("Word-synced"); expect(view.lastFrame()).toContain("longlonglongword");
    expect(rows.length).toBeLessThanOrEqual(14); expect(Math.max(...rows.map(line => stringWidth(line)))).toBeLessThanOrEqual(35);
  });
  it("never invents radio sync even when timed lyrics are available", async () => {
    vi.mocked(loadLyrics).mockResolvedValue(fixture);
    const t = trackFromUrl("https://example.com/live", true);
    const store = makeStore({ playback: makeFakePlayback({ track: t, broadcastTitle: "Artist - Song" }) });
    const view = await renderReady(<StoreContext.Provider value={store}><LyricsPanel width={60} height={14} active /></StoreContext.Provider>);
    await flushDebounce(); expect(view.lastFrame()).toContain("song position unknown");
    expect(view.lastFrame()).toContain("Fixture line"); expect(view.lastFrame()).not.toContain("› Fixture line");
  });
  it("aborts old/hidden requests and ignores stale responses", async () => {
    let oldResolve!: (v: LyricsResult) => void;
    vi.mocked(loadLyrics).mockImplementationOnce(() => new Promise(resolve => { oldResolve = resolve; })).mockResolvedValue(fixture);
    const first = makeStore();
    const second = makeStore({ playback: makeFakePlayback({ track: { ...first.playback.getState().track!, id: "new", title: "New" } }) });
    const node = (store: typeof first, active = true) => <StoreContext.Provider value={store}><LyricsPanel width={60} height={14} active={active} /></StoreContext.Provider>;
    const view = await renderReady(node(first)); await flushDebounce();
    const oldSignal = vi.mocked(loadLyrics).mock.calls[0]![1].signal;
    await act(async () => { view.rerender(node(second)); }); await flushDebounce(); expect(oldSignal.aborted).toBe(true);
    expect(view.lastFrame()).toContain("Fixture line");
    await act(async () => { oldResolve({ message: "STALE RESPONSE" }); });
    expect(view.lastFrame()).toContain("Fixture line"); expect(view.lastFrame()).not.toContain("STALE RESPONSE");
    const currentSignal = vi.mocked(loadLyrics).mock.calls[1]![1].signal;
    await act(async () => { view.rerender(node(second, false)); }); await flushDebounce();
    expect(currentSignal.aborted).toBe(true); expect(loadLyrics).toHaveBeenCalledTimes(2);
  });
  it.each([[35, 5], [40, 8], [60, 14]])("bounds loading, unavailable and instrumental states at %i × %i", async (width, height) => {
    for (const [label, result] of [
      ["Unavailable", { message: "Unavailable ".repeat(100) }],
      ["Instrumental · no lyrics", { message: "", lyrics: { ...fixture.lyrics!, instrumental: true } }],
    ] as const) {
      let resolve!: (result: LyricsResult) => void;
      vi.mocked(loadLyrics).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
      const view = await renderReady(<StoreContext.Provider value={makeStore()}><LyricsPanel width={width} height={height} active /></StoreContext.Provider>);
      const check = (text: string) => {
        const frame = view.lastFrame()!;
        expect(frame).toContain(text);
        const rows = frame.split("\n");
        expect(rows.length).toBeLessThanOrEqual(height);
        expect(Math.max(...rows.map(line => stringWidth(line)))).toBeLessThanOrEqual(width);
      };
      await flushDebounce();
      check("Loading lyrics");
      await act(async () => { resolve(result); });
      check(label);
      await act(async () => { view.unmount(); });
    }
  });
});
