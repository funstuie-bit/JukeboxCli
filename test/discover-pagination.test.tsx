import { rmSync } from "node:fs";
import { SearchHistory, searchHistoryFile } from "../src/sources/search-history";
import stringWidth from "string-width";
import { beforeEach, expect, it, vi } from "vitest";
import { press, renderReady, act } from "./ink-input";
import { StoreContext } from "../src/ui/store";
import { makeStore } from "../scripts/fake-data";
import { mouseEvents, MouseDecoder } from "../src/ui/mouse";
import { Discover } from "../src/ui/sections/Discover";
import { trackFromUrl } from "../src/player/url";
const fixture = vi.hoisted(() => ({ more: vi.fn(), browse: vi.fn(), videos: vi.fn(), suggest: vi.fn(async () => [] as string[]) }));
vi.mock("../src/sources/music", async importOriginal => ({
  ...await importOriginal<typeof import("../src/sources/music")>(),
  searchMusic: async () => ({ title: "Results", items: [{ id: "1", title: "First album", kind: "album" }], more: fixture.more }),
  browseMusic: fixture.browse,
  searchYouTubeVideos: fixture.videos,
  fetchSearchSuggestions: fixture.suggest,
}));
vi.mock("../src/player/art", () => ({ loadCoverArt: async () => null }));
beforeEach(() => { rmSync(searchHistoryFile, { force: true }); fixture.suggest.mockReset().mockResolvedValue([]); });
it("only auto-fetches with opt-in and stops at an empty continuation", async () => {
  fixture.more.mockResolvedValue({ title: "Results", items: [], more: fixture.more });
  const store = makeStore({ region: "content" }); store.config.autoLoadMore = true;
  store.playback.selectTrack = vi.fn(); store.playback.enqueue = vi.fn();
  const view = await renderReady(<StoreContext.Provider value={store}><Discover /></StoreContext.Provider>);
  await press(view, "/"); await press(view, "test"); await press(view, "\r");
  await vi.waitFor(() => expect(fixture.more).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(view.lastFrame()).not.toContain("L load more"));
  await press(view, "\x1b[B");
  expect(fixture.more).toHaveBeenCalledTimes(1);
  expect(store.playback.selectTrack).not.toHaveBeenCalled(); expect(store.playback.enqueue).not.toHaveBeenCalled();
});
it("retains manual L pagination by default", async () => {
  fixture.more.mockClear().mockResolvedValue({ title: "Results", items: [{ id: "2", title: "Second album", kind: "album" }] });
  const store = makeStore({ region: "content" });
  const view = await renderReady(<StoreContext.Provider value={store}><Discover /></StoreContext.Provider>);
  await press(view, "/"); await press(view, "test"); await press(view, "\r");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("First album"));
  expect(fixture.more).not.toHaveBeenCalled();
  await press(view, "L"); await vi.waitFor(() => expect(view.lastFrame()).toContain("Second album"));
  expect(fixture.more).toHaveBeenCalledTimes(1);
});
it("attaches continuation only on explicit play inside an opted-in collection", async () => {
  const song = trackFromUrl("https://example.com/song.mp3", false);
  fixture.browse.mockResolvedValue({ title: "Inside album", items: [{ id: "song", kind: "song", title: "Song", track: song }], more: fixture.more });
  for (const enabled of [false, true]) {
    const store = makeStore({ region: "content" }); store.config.queueContinuation = enabled; store.config.autoLoadMore = false;
    store.playback.selectTrack = vi.fn(async () => {}); store.playback.setContinuation = vi.fn(); store.playback.enqueue = vi.fn();
    const view = await renderReady(<StoreContext.Provider value={store}><Discover /></StoreContext.Provider>);
    await press(view, "/"); await press(view, "album"); await press(view, "\r");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("First album")); await press(view, "\r");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Inside album"));
    expect(store.playback.setContinuation).not.toHaveBeenCalled();
    await press(view, "A"); expect(store.playback.setContinuation).not.toHaveBeenCalled();
    await press(view, "\r"); expect(store.playback.selectTrack).toHaveBeenCalledWith(song, [song], "audio");
    expect(store.playback.setContinuation).toHaveBeenCalledWith(enabled ? expect.any(Function) : undefined);
    view.unmount();
  }
});

it("opens actions by right click or keyboard without losing results, and plays video explicitly", async () => {
  const song = trackFromUrl("https://example.com/video.mp4", false);
  fixture.browse.mockResolvedValue({ title: "Inside album", items: [{ id: "song", kind: "video", title: "Video song", track: song }] });
  const store = makeStore({ region: "content" }); store.config.mouseMode = "click";
  store.playback.selectTrack = vi.fn(async () => {});
  const view = await renderReady(<StoreContext.Provider value={store}><Discover /></StoreContext.Provider>);
  await press(view, "/"); await press(view, "album"); await press(view, "\r"); await press(view, "\r");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Video song"));
  const y = view.lastFrame()!.split("\n").findIndex(row => row.includes("Video song"));
  const [event] = new MouseDecoder().push(`\x1b[<2;3;${y + 1}M`);
  expect(event).toMatchObject({ kind: "press", button: "right" });
  await act(async () => { mouseEvents.emit("press", event); });
  expect(view.lastFrame()).toContain("Play video");
  expect(store.playback.selectTrack).not.toHaveBeenCalled();
  await press(view, "\x1b[B"); await press(view, "\r");
  expect(store.playback.selectTrack).toHaveBeenCalledWith(song, [song], "video");
  expect(view.lastFrame()).toContain("Video song");
  await press(view, "c"); expect(view.lastFrame()).toContain("Play audio");
  await press(view, "\x1b"); await vi.waitFor(() => expect(view.lastFrame()).not.toContain("Play video"));
  view.unmount();
});


it("video section searches on entry, plays video directly, offers audio and retains results/selection after leaving", async () => {
  const track = trackFromUrl("https://www.youtube.com/watch?v=abcdefghijk");
  const more = vi.fn(async () => ({ title: "Video results", items: [{ id: "second", title: "Second video", kind: "video", track }] }));
  fixture.videos.mockResolvedValue({ title: "Video results", items: [{ id: "first", title: "YouTube video fixture", kind: "video", track }], more });
  const store = makeStore({ region: "content", contentWidth: 100 });
  store.playback.selectTrack = vi.fn(async () => {}); store.playback.enqueue = vi.fn();
  const node = () => <StoreContext.Provider value={store}><Discover videos /></StoreContext.Provider>;
  const view = await renderReady(node());
  expect(view.lastFrame()).toContain("Search YouTube videos");
  await press(view, "cyberpunk radio"); await press(view, "\r");
  expect(fixture.videos).toHaveBeenCalledWith("cyberpunk radio", expect.any(AbortSignal));
  expect(view.lastFrame()).toContain("YouTube video fixture");
  expect(store.playback.selectTrack).not.toHaveBeenCalled();
  await press(view, "\r"); expect(store.playback.selectTrack).toHaveBeenLastCalledWith(track, [track], "video");
  await press(view, "a"); expect(store.playback.selectTrack).toHaveBeenLastCalledWith(track, [track], "audio");
  await press(view, "L"); await press(view, "\x1b[B"); expect(view.lastFrame()).toContain("2/2");
  await act(async () => { view.unmount(); });
  const music = await renderReady(<StoreContext.Provider value={store}><Discover /></StoreContext.Provider>);
  expect(music.lastFrame()).not.toContain("YouTube video fixture"); await act(async () => { music.unmount(); });
  const returned = await renderReady(node());
  expect(returned.lastFrame()).toContain("Search: cyberpunk radio");
  expect(returned.lastFrame()).toContain("Second video"); expect(returned.lastFrame()).toContain("2/2");
  returned.unmount();
});
it("cancels a hidden video search and ignores its late result", async () => {
  let resolve!: (value: any) => void;
  fixture.videos.mockImplementation(() => new Promise(r => { resolve = r; }));
  const store = makeStore({ region: "content", contentWidth: 100 });
  const node = () => <StoreContext.Provider value={store}><Discover videos /></StoreContext.Provider>;
  const view = await renderReady(node());
  await press(view, "slow"); await press(view, "\r");
  const signal = fixture.videos.mock.calls.at(-1)![1];
  await act(async () => { view.unmount(); }); expect(signal.aborted).toBe(true);
  await act(async () => { resolve({ title: "Stale", items: [{ id: "late", title: "Stale video", kind: "video" }] }); });
  const returned = await renderReady(node());
  expect(returned.lastFrame()).not.toContain("Stale video");
  expect(new SearchHistory().recent(true)).toEqual([]); returned.unmount();
});

it("fits compact video results and offers plain icon fallbacks", async () => {
  vi.stubEnv("JUKEBOXCLI_ICONS", "ascii");
  try {
    const track = { ...trackFromUrl("https://www.youtube.com/watch?v=abcdefghijk"), title: "Video title", artist: "Channel", isLive: true };
    fixture.videos.mockResolvedValue({ title: "Results", items: [{id:"live",title:"Video title",kind:"video",track}] });
    const store = makeStore({ region:"content",contentWidth:40,listRows:12 });
    const view = await renderReady(<StoreContext.Provider value={store}><Discover videos /></StoreContext.Provider>);
    await press(view,"live"); await press(view,"\r");
    const frame=view.lastFrame()!;
    expect(frame).toContain("LIVE"); expect(frame).not.toContain("▶"); expect(frame).toContain("*  Video title");
    expect(Math.max(...frame.split("\n").map(line => stringWidth(line)))).toBeLessThanOrEqual(40);
    expect(frame.split("\n").length).toBeLessThanOrEqual(12); view.unmount();
  } finally { vi.unstubAllEnvs(); }
});

it("explains live download refusal for keyboard and menu without leaving results", async () => {
  const track = { ...trackFromUrl("https://www.youtube.com/watch?v=abcdefghijk"), isLive: true };
  fixture.videos.mockResolvedValue({ title: "Live results", items: [{ id: "live", title: "Live station", kind: "video", track }] });
  const store = makeStore({ region: "content", contentWidth: 120 });
  store.setPendingAdd = vi.fn(); store.setSection = vi.fn();
  const view = await renderReady(<StoreContext.Provider value={store}><Discover videos /></StoreContext.Provider>);
  await press(view, "live"); await press(view, "\r"); await press(view, "d");
  expect(view.lastFrame()).toContain("Live streams cannot be downloaded");
  await press(view, "c"); expect(view.lastFrame()).toContain("Download: live stream (play only)");
  for (let i = 0; i < 4; i++) await press(view, "\x1b[B");
  await press(view, "\r");
  expect(view.lastFrame()).toContain("Live streams cannot be downloaded");
  expect(store.setPendingAdd).not.toHaveBeenCalled(); expect(store.setSection).not.toHaveBeenCalled();
});

it("restores saved video results with a new playback session, reopens recent searches and clears them", async () => {
  const track = { ...trackFromUrl("https://www.youtube.com/watch?v=abcdefghijk"), artist: "Test channel", durationSec: 123 };
  fixture.videos.mockImplementation(async (query: string) => ({ title: query, items: [
    { id: "one", kind: "video", title: `${query} first`, track },
    { id: "two", kind: "video", title: `${query} second`, track },
  ] }));
  let store = makeStore({ region: "content", contentWidth: 100, listRows: 20 });
  let view = await renderReady(<StoreContext.Provider value={store}><Discover videos /></StoreContext.Provider>);
  await press(view, "ambient"); await press(view, "\r"); await press(view, "\x1b[B");
  await act(async () => view.unmount());
  fixture.videos.mockClear();
  store = makeStore({ region: "content", contentWidth: 100, listRows: 20 });
  store.playback.selectTrack = vi.fn(async () => {});
  view = await renderReady(<StoreContext.Provider value={store}><Discover videos /></StoreContext.Provider>);
  expect(view.lastFrame()).toContain("Search: ambient"); expect(view.lastFrame()).toContain("2/2");
  expect(view.lastFrame()).toContain("saved results"); expect(fixture.videos).not.toHaveBeenCalled();
  await press(view, "h"); expect(view.lastFrame()).toContain("Recent searches");
  await press(view, "\r"); expect(fixture.videos).toHaveBeenCalledWith("ambient", expect.any(AbortSignal));
  expect(store.playback.selectTrack).not.toHaveBeenCalled();
  await press(view, "h"); await press(view, "\x1b[B"); await press(view, "\r");
  expect(view.lastFrame()).toContain("Saved search history cleared");
  expect(new SearchHistory().recent(true)).toEqual([]);
  await act(async () => view.unmount());
  expect(new SearchHistory().last(true)).toBeUndefined();
});

it("keeps a responsive preview beside results, follows selection and suspends it under menus", async () => {
  const track = trackFromUrl("https://www.youtube.com/watch?v=abcdefghijk");
  fixture.videos.mockResolvedValue({ title: "Preview search", items: [
    { id: "one", kind: "video", title: "First preview", track: { ...track, artist: "First channel", durationSec: 120 } },
    { id: "two", kind: "video", title: "Second preview", track: { ...track, artist: "Second channel", isLive: true } },
  ] });
  const store = makeStore({ region: "content", contentWidth: 120, listRows: 20 });
  store.playback.selectTrack = vi.fn(async () => {});
  const node = () => <StoreContext.Provider value={store}><Discover videos /></StoreContext.Provider>;
  const view = await renderReady(node());
  await press(view, "preview"); await press(view, "\r");
  expect(view.lastFrame()).toContain("Video preview"); expect(view.lastFrame()).toContain("2:00");
  expect(view.lastFrame()!.match(/First preview/g)?.length, view.lastFrame()).toBe(2);
  await press(view, "\x1b[B"); expect(view.lastFrame()).toContain("LIVE · play only");
  expect(store.playback.selectTrack).not.toHaveBeenCalled();
  await press(view, "c"); expect(view.lastFrame()).toContain("Play video");
  await press(view, "\x1b"); await vi.waitFor(() => expect(view.lastFrame()).not.toContain("Play video"));
  await press(view, "i"); expect(view.lastFrame()).not.toContain("Video preview");
  await press(view, "i"); expect(view.lastFrame()).toContain("Video preview");
  store.listRows = 60;
  await act(async () => view.rerender(node()));
  const bottom = view.lastFrame()!.split("\n").findIndex(line => line.includes("└"));
  expect(bottom).toBeGreaterThan(0);
  expect(bottom).toBeLessThan(30); // The preview card must not stretch to the terminal's bottom.
  store.contentWidth = 40; store.listRows = 12;
  await act(async () => view.rerender(node()));
  expect(view.lastFrame()).not.toContain("Video preview");
  expect(Math.max(...view.lastFrame()!.split("\n").map(line => stringWidth(line)))).toBeLessThanOrEqual(40);
  expect(view.lastFrame()!.split("\n").length).toBeLessThanOrEqual(12);
});

it("keeps header, search input, suggestions and status on separate rows when search suggestions load", async () => {
  const track = { ...trackFromUrl("https://www.youtube.com/watch?v=abcdefghijk"), artist: "The AI Daily Brief", durationSec: 1578 };
  fixture.videos.mockResolvedValue({
    title: "ai daily brief",
    items: Array.from({ length: 20 }, (_, i) => ({ id: `v${i}`, kind: "video", title: `Episode ${i}`, track })),
  });
  fixture.suggest.mockResolvedValue(["blade runner 2099", "blade runner", "blade runner 2099 review", "blade runner 2049"]);
  const store = makeStore({ region: "content", contentWidth: 100, listRows: 24 });
  const view = await renderReady(<StoreContext.Provider value={store}><Discover videos /></StoreContext.Provider>, 120);
  await press(view, "ai daily brief"); await press(view, "\r");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Episode 0"));
  await press(view, "/");
  // Clear existing query and type a new one to trigger suggestions
  await press(view, "\x15");
  await press(view, "blade runner");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Suggestions:"), { timeout: 2000 });
  const lines = view.lastFrame()!.split("\n");
  expect(lines.length).toBeLessThanOrEqual(24);
  expect(lines[0]).toContain("YouTube Videos · ai daily brief");
  expect(lines[0]).not.toContain("blade runner");
  expect(lines[1]).toContain("blade runner");
  expect(lines[2]).toContain("Enter searches");
  expect(lines[3]).toContain("Suggestions:");
  expect(lines[3]).toContain("[blade runner 2099]");
  expect(lines[4]).toContain("Editing search");
  expect(lines[4]).not.toContain("[blade runner");
  expect(Math.max(...lines.map(line => stringWidth(line)))).toBeLessThanOrEqual(100);
  view.unmount();
});

it("keeps the submitted query through a cancelled draft, then invalidates a pending page on Watch Later", async () => {
  const { WatchLaterStore } = await import("../src/player/saved-lists");
  const watchLater = await WatchLaterStore.load();
  const pending = Promise.withResolvers<import("../src/sources/music").MusicPage>();
  const more = vi.fn(() => pending.promise);
  fixture.more.mockResolvedValueOnce({ title: "Results", items: [{ id: "two", title: "Second album", kind: "album" }], more });
  const store = makeStore({ watchLater, contentWidth: 100 });
  store.config.autoLoadMore = false;
  const view = await renderReady(<StoreContext.Provider value={store}><Discover /></StoreContext.Provider>, 100);
  for (const key of ["/", "submitted", "\r", "/", " draft", "\x1b"]) await press(view, key);
  await vi.waitFor(() => expect(view.lastFrame()).not.toContain("Enter searches"));
  await press(view, "L");
  expect(view.lastFrame()).toContain("Second album");
  expect(new SearchHistory().last(false)?.query).toBe("submitted");
  await press(view, "L");
  expect(more).toHaveBeenCalledOnce();
  await press(view, "w");
  await act(async () => { pending.resolve({ title: "Late results", items: [] }); });
  expect(view.lastFrame()).toContain("Local Watch Later");
  expect(view.lastFrame()).not.toContain("Late results");
});

it("updates queued badges when playback changes outside the video view", async () => {
  const { Playback } = await import("../src/player/playback");
  const { browseIcon } = await import("../src/ui/icons");
  const track = trackFromUrl("https://www.youtube.com/watch?v=abcdefghijk");
  fixture.videos.mockResolvedValueOnce({ title: "Videos", items: [{ id: "video", kind: "video", title: "Badge fixture", track }] });
  const playback = new Playback(null);
  const store = makeStore({ playback, contentWidth: 74 });
  const view = await renderReady(<StoreContext.Provider value={store}><Discover videos /></StoreContext.Provider>);
  await press(view, "fixture");
  await press(view, "\r");
  const queued = browseIcon("queued") + " Badge fixture";
  expect(view.lastFrame()).not.toContain(queued);
  await act(async () => { playback.enqueue(track, false); });
  expect(view.lastFrame()).toContain(queued);
  await act(async () => { await playback.stop(); });
  expect(view.lastFrame()).not.toContain(queued);
  playback.quit();
});
