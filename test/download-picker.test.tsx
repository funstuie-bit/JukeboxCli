import { afterEach, expect, it, vi } from "vitest";
import { act, press, renderReady } from "./ink-input";
import { asQueue, FakeQueue, makeStore } from "../scripts/fake-data";
import { defaultConfig } from "../src/config/config";
import { DownloadQueue, type QueueItem } from "../src/download/queue";
import { Library } from "../src/library/library";
import { tracksFromUrl } from "../src/sources/enqueue-url";
import { makeYoutube } from "../src/sources/youtube";
import type { SourceTrack } from "../src/sources/types";
import { StoreContext } from "../src/ui/store";
import { Download } from "../src/ui/sections/Download";

vi.mock("../src/sources/enqueue-url", () => ({ tracksFromUrl: vi.fn() }));
vi.mock("../src/sources/youtube", async importOriginal => ({
  ...await importOriginal<typeof import("../src/sources/youtube")>(), makeYoutube: vi.fn(),
}));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

const track = { id: "one", title: "Fixture", downloadUrl: "https://example.invalid/song" };
const playlists = ["Jazz", "Metal"].map(title => ({ id: title, title, url: title, count: 2 }));

async function picker(listTracks = vi.fn(async () => [] as SourceTrack[])) {
  vi.mocked(makeYoutube).mockReturnValue({
    id: "youtube", label: "YouTube", listPlaylists: async () => playlists, listTracks,
  });
  const library = Library.empty();
  const queue = new DownloadQueue(defaultConfig, library);
  const store = makeStore({ library, queue, setCaptureMode: vi.fn(), config: { ...defaultConfig, youtubeHandle: "fixture" } });
  const view = await renderReady(<StoreContext.Provider value={store}><Download /></StoreContext.Provider>);
  await press(view, "\r");
  expect(view.lastFrame()).toContain("Download all");
  return { view, queue, library, listTracks, store };
}

it("accepts bracketed links, hides handle retries for generic failures and rejects multi-song pastes", async () => {
  const store = makeStore();
  const enqueue = vi.fn();
  store.queue.enqueue = enqueue;
  const view = await renderReady(<StoreContext.Provider value={store}><Download /></StoreContext.Provider>);
  vi.mocked(tracksFromUrl).mockResolvedValueOnce([]).mockResolvedValueOnce([track, track]);
  await press(view, "\x1b[200~https://example.invalid/song\x1b[201~");
  expect(tracksFromUrl).toHaveBeenCalledWith("link", track.downloadUrl);
  expect(view.lastFrame()).toContain("Couldn't read that link");
  expect(view.lastFrame()).not.toContain("Try a different handle");
  await press(view, "\r");
  expect(view.lastFrame()).toContain("Your public playlists");
  await press(view, "https://on.soundcloud.com/fixture");
  expect(view.lastFrame()).toContain("multiple songs");
  expect(view.lastFrame()).toContain("Try a different handle");
  expect(enqueue).not.toHaveBeenCalled();
});

it("updates saved badges and submits only the picked lists from the action row", async () => {
  const { view, library, listTracks } = await picker();
  await act(async () => library.upsert({
    id: "one", source: "youtube", sourceTrackId: "one", playlist: "Jazz",
    title: "Fixture", filePath: "fixture.mp3", addedAt: "2026-01-01",
  }));
  expect(view.lastFrame()).toContain("1 of 2 saved");
  for (const key of ["\x1b[B", " ", "\x1b[A", "\r"]) await press(view, key);
  expect(listTracks).toHaveBeenCalledTimes(1);
  expect(listTracks).toHaveBeenCalledWith(playlists[0]);
});

it("keeps e and Escape inside search and toggles only visible picks", async () => {
  const { view, store } = await picker();
  for (const key of ["\x1b[B", " ", "\x1b[A", "/", "e", "\x1b"]) await press(view, key);
  await vi.waitFor(() => expect(store.setCaptureMode).toHaveBeenLastCalledWith("picker"));
  expect(view.lastFrame()).toContain("Download picked");
  expect(view.lastFrame()).toContain("Metal");
  expect(view.lastFrame()).not.toContain("Jazz");
  await press(view, " ");
  expect(view.lastFrame()).toContain("2 picked");
  await press(view, " ");
  expect(view.lastFrame()).toContain("1 picked");
});

it("keeps Cancel available across remounts while another playlist is still loading", async () => {
  let finish!: (tracks: SourceTrack[]) => void;
  const slow = new Promise<SourceTrack[]>(resolve => { finish = resolve; });
  const { view, queue, store } = await picker(vi.fn().mockResolvedValueOnce([track]).mockReturnValueOnce(slow));
  const enqueue = vi.spyOn(queue, "enqueue").mockImplementation(() => {
    const finished = { ...queue.stats(), done: 1, total: 1, finished: 1 };
    vi.spyOn(queue, "stats").mockReturnValue(finished);
    return { total: 1, added: 1, skipped: 0, alreadySaved: 0, newTracks: 1 };
  });
  const clear = vi.spyOn(queue, "clearFinished");
  await press(view, "\r");
  expect(queue.gathering).toBe(true);
  await act(async () => view.unmount());
  const resumed = await renderReady(<StoreContext.Provider value={store}><Download /></StoreContext.Provider>);
  expect(resumed.lastFrame()).toContain("Gathering playlists");
  expect(resumed.lastFrame()).toContain("Cancel");
  await press(resumed, "\r");
  expect(clear).not.toHaveBeenCalled();
  await press(resumed, "c");
  expect(queue.gathering).toBe(false);
  await act(async () => finish([track]));
  expect(enqueue).toHaveBeenCalledTimes(1);
});

it("distinguishes age restrictions from storage, webpage and message errors", async () => {
  const items: QueueItem[] = ["storage 403", "webpage network", "message", "age-restricted"].map(error => ({
    id: error, source: "youtube", sourceLabel: "YouTube", track, status: "error", percent: 0, error,
  }));
  const store = makeStore({ queue: asQueue(new FakeQueue(items)) });
  const view = await renderReady(<StoreContext.Provider value={store}><Download /></StoreContext.Provider>);
  expect(view.lastFrame()).toContain("blocked, retry later");
  expect(view.lastFrame()).toContain("network hiccup");
  expect(view.lastFrame()).toContain("couldn't save");
  expect(view.lastFrame()?.match(/needs sign-in/g)).toHaveLength(1);
});
