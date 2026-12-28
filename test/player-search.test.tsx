import { afterEach, describe, expect, it, vi } from "vitest";
import { act, press, renderReady } from "./ink-input";
import stringWidth from "string-width";
import { PlayerSearch, playerQuery } from "../src/ui/components/PlayerSearch";
import { StoreContext } from "../src/ui/store";
import { makeStore } from "../scripts/fake-data";
import { searchMusic, type MusicPage } from "../src/sources/music";
vi.mock("../src/sources/music", async importOriginal => ({
  ...await importOriginal<typeof import("../src/sources/music")>(),
  searchMusic: vi.fn(),
}));
const page = (count = 1): MusicPage => ({ title: "fixture", items: Array.from({ length: count }, (_, i) => ({
  id: String(i), kind: "song", title: `Result ${i}`, track: { kind: "stream", id: String(i), source: "youtube", sourceTrackId: String(i),
    title: `Result ${i}`, streamUrl: `https://example.com/${i}`, addedAt: "2026-09-08" },
})) });
afterEach(() => { vi.resetAllMocks(); });
describe("player search", () => {
  it("parses explicit sources and defaults to local without a network request", () => {
    expect(playerQuery("/s: artist song")).toEqual({ mode: "s", query: "artist song" });
    expect(playerQuery("v: live")).toEqual({ mode: "v", query: "live" });
    expect(playerQuery("Artist")).toEqual({ mode: "l", query: "Artist" });
    expect(playerQuery("l: " + "x".repeat(500)).query).toHaveLength(200);
  });
  it("searches local files offline, queues next and refuses a redundant download", async () => {
    const store = makeStore(); store.playback.enqueue = vi.fn(); store.playback.selectTrack = vi.fn().mockResolvedValue(undefined);
    store.setPendingAdd = vi.fn();
    const view = await renderReady(<StoreContext.Provider value={store}><PlayerSearch width={65} height={14} active onClose={() => {}} onDownload={() => {}} /></StoreContext.Provider>);
    await press(view, "l: Song"); await press(view, "\r");
    expect(view.lastFrame()).toContain("Song Title"); expect(searchMusic).not.toHaveBeenCalled();
    await press(view, "P"); expect(store.playback.enqueue).toHaveBeenCalledWith(expect.objectContaining({ title: "Song Title" }), true);
    await press(view, "d"); expect(store.setPendingAdd).not.toHaveBeenCalled();
    expect(view.lastFrame()).toContain("Already saved locally");
    await press(view, "\r"); expect(store.playback.selectTrack).toHaveBeenCalledTimes(1);
  });
  it("aborts hidden searches and ignores responses even if a provider ignores cancellation", async () => {
    let resolve!: (p: MusicPage) => void;
    vi.mocked(searchMusic).mockImplementation(() => new Promise(r => { resolve = r; }));
    const store = makeStore(), close = vi.fn();
    const node = (active: boolean) => <StoreContext.Provider value={store}><PlayerSearch width={60} height={14} active={active} onClose={close} onDownload={() => {}} /></StoreContext.Provider>;
    const view = await renderReady(node(true)); await press(view, "s: slow"); await press(view, "\r");
    const signal = vi.mocked(searchMusic).mock.calls[0]![2]!;
    await act(async () => { view.rerender(node(false)); }); expect(signal.aborted).toBe(true);
    await act(async () => { resolve(page()); }); expect(view.lastFrame()).not.toContain("Result 0");
  });
  it("bounds and deduplicates pagination, handles failures and fits narrow terminals", async () => {
    const beyondCap = vi.fn().mockResolvedValue(page());
    const fill = vi.fn().mockResolvedValue({ ...page(300), more: beyondCap });
    const overlap = page(11);
    const more = vi.fn().mockResolvedValue({ ...overlap, items: overlap.items.slice(9), more: fill });
    vi.mocked(searchMusic).mockResolvedValue({ ...page(10), more });
    const store = makeStore();
    const node = (width: number) => <StoreContext.Provider value={store}><PlayerSearch width={width} height={8} active onClose={() => {}} onDownload={() => {}} /></StoreContext.Provider>;
    const view = await renderReady(node(45));
    await press(view, "s: fixture"); await press(view, "\r");
    expect(view.lastFrame()).toContain("10/200");
    await press(view, "L");
    expect(view.lastFrame()).toContain("11/200");
    await act(async () => { view.rerender(node(35)); });
    await press(view, "L");
    expect(view.lastFrame()).toContain("200/200");
    await press(view, "L"); expect(more).toHaveBeenCalledTimes(1);
    expect(fill).toHaveBeenCalledOnce(); expect(beyondCap).not.toHaveBeenCalled();
    const rows = view.lastFrame()!.split("\n"); expect(rows.length).toBeLessThanOrEqual(8);
    expect(Math.max(...rows.map(line => stringWidth(line)))).toBeLessThanOrEqual(35);
    vi.mocked(searchMusic).mockRejectedValue(Error("offline"));
    await press(view, "/"); await press(view, "\r"); expect(view.lastFrame()).toContain("Search failed");
  });
});
