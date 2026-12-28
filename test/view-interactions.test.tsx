import { afterEach, expect, it, vi } from "vitest";
import { makeFakeLibrary, makeFakePlayback, makeStore, PLACEHOLDER_TRACKS } from "../scripts/fake-data";
import { SavedPlaylistsStore } from "../src/player/saved-lists";
import * as server from "../src/sources/media-server";
import * as podcast from "../src/sources/podcasts";
import { StoreContext } from "../src/ui/store";
import { mouseEvents } from "../src/ui/mouse";
import { bindingError } from "../src/ui/shortcuts";
import { Home } from "../src/ui/sections/Home";
import { History } from "../src/ui/sections/History";
import { Library } from "../src/ui/sections/Library";
import { Podcasts } from "../src/ui/sections/Podcasts";
import { Servers } from "../src/ui/sections/Servers";
import { NowPlaying } from "../src/ui/views/NowPlaying";
import { ListeningQueue } from "../src/ui/views/ListeningQueue";
import { RowMenuOverlay, RowMenuProvider } from "../src/ui/components/RowActions";
import { loadCoverArt, loadWaveform } from "../src/player/art";
import { act, press, renderReady } from "./ink-input";

vi.mock("../src/player/art", () => ({
  loadWaveform: vi.fn(async () => ({ samples: [0.75, 0.25] })),
  loadCoverArt: vi.fn(async () => null),
}));
vi.mock("../src/player/fullscreen-visualizer", () => ({
  launchFullscreenVisualizer: async () => ({ message: "Fixture needs installation" }),
}));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllEnvs(); });

async function click(view: Awaited<ReturnType<typeof renderReady>>, label: string, button = "left") {
  const lines = view.lastFrame()!.split("\n");
  const y = lines.findIndex(line => line.includes(label));
  expect(y).toBeGreaterThanOrEqual(0);
  await act(async () => { mouseEvents.emit("press", { x: lines[y]!.indexOf(label), y, button }); });
}

it("isolates each server wizard field and masks the secret even with the cursor in it", async () => {
  const auth = vi.spyOn(server, "detectAndAuthServer").mockRejectedValue(Error("fixture"));
  const store = makeStore({ mediaServers: server.MediaServerStore.empty(), contentWidth: 110 });
  const view = await renderReady(<StoreContext.Provider value={store}><Servers /></StoreContext.Provider>, 110);
  for (const key of ["a", "https://example.test", "\r", "fixtureUser", "\r", "sampleSecret", "\x1b[D"]) await press(view, key);
  expect(view.lastFrame()).toContain("API keys are saved");
  expect(view.lastFrame()).toContain("••••");
  expect(view.lastFrame()).not.toContain("sampleSecret");
  await press(view, "\r");
  expect(auth).toHaveBeenCalledWith({ url: "https://example.test", username: "fixtureUser", passwordOrApiKey: "sampleSecret" }, expect.any(AbortSignal));
});

it("keeps clicked artists and albums selected through search cancellation and back navigation", async () => {
  const mediaServers = server.MediaServerStore.empty();
  mediaServers.upsert({ id: "1", url: "https://example.test", name: "Fixture", kind: "jellyfin", username: "user", token: "fixture" });
  vi.spyOn(server.MediaServerClient.prototype, "listArtists").mockResolvedValue([
    { kind: "artist", id: "1", title: "Artist One" }, { kind: "artist", id: "2", title: "Artist Two" },
  ]);
  vi.spyOn(server.MediaServerClient.prototype, "listArtistAlbums").mockResolvedValue([
    { kind: "album", id: "3", title: "Album One" }, { kind: "album", id: "4", title: "Album Two" },
  ]);
  vi.spyOn(server.MediaServerClient.prototype, "getCollectionTracks").mockResolvedValue([]);
  const store = makeStore({ mediaServers, contentWidth: 110 });
  store.config.mouseMode = "click";
  store.config.serverBrowseTab = "artists";
  const view = await renderReady(<StoreContext.Provider value={store}><Servers /></StoreContext.Provider>, 110);
  await press(view, "\r");
  await click(view, "Artist Two");
  await click(view, "Album Two");
  await press(view, "\x1b");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("› Album Two"));
  await press(view, "/");
  expect(view.lastFrame()).toContain("Search Fixture");
  await press(view, "\x1b");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("› Album Two"));
  await press(view, "\x1b");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("› Artist Two"));
});

it("preserves episode selection, resumes on click and avoids duplicating the subscribed show", async () => {
  const show = { title: "Fixture Show", feedUrl: "https://example.test/feed" };
  const episodes = ["First episode", "Later episode"].map((title, i) =>
    ({ guid: String(i), title, audioUrl: "https://example.test/" + i + ".mp3" }));
  vi.spyOn(podcast, "searchApplePodcasts").mockResolvedValue([show]);
  vi.spyOn(podcast, "fetchPodcastFeed").mockResolvedValue({ show, episodes });
  const store = makeStore({ podcasts: podcast.PodcastStore.empty(), contentWidth: 110 });
  store.config.mouseMode = "click";
  const track = podcast.episodeToTrack(show, episodes[1]!);
  store.history.record(track);
  store.history.recordProgress(track.id, 18, 200);
  const resume = vi.spyOn(store.playback, "resumeTrack");
  const view = await renderReady(<StoreContext.Provider value={store}><Podcasts /></StoreContext.Provider>, 110);
  for (const key of ["/", "fixture", "\r", "\r", "\x1b[B", "/", "\x1b"]) await press(view, key);
  await vi.waitFor(() => expect(view.lastFrame()).toContain("› [0:18] Later episode"));
  await click(view, "Later episode");
  await press(view, "\r");
  expect(resume).toHaveBeenCalledTimes(2);
  expect(resume).toHaveBeenCalledWith(expect.objectContaining({ id: track.id }), 18);
  await press(view, "f");
  await press(view, "\x1b");
  await vi.waitFor(() => expect(view.lastFrame()!.split("\n").filter(row => row.includes("★ Fixture Show"))).toHaveLength(1));
});

it.each([Library, History])("leaves empty pickers in navigation mode", async Section => {
  const setCaptureMode = vi.fn();
  const store = makeStore({ setCaptureMode, library: makeFakeLibrary([]), pendingSearch: true });
  const view = await renderReady(<StoreContext.Provider value={store}><Section /></StoreContext.Provider>);
  await press(view, "/");
  expect(setCaptureMode).not.toHaveBeenCalledWith("text");
});

it("hides artwork with details and ignores a pending slash during deletion", async () => {
  const store = makeStore({ contentWidth: 110, listRows: 22, setCaptureMode: vi.fn() });
  store.config.browseArtwork = true;
  const node = () => <StoreContext.Provider value={{ ...store }}><Library /></StoreContext.Provider>;
  const view = await renderReady(node(), 110);
  await press(view, "\x1b[B");
  expect(view.lastFrame()).toContain("No artwork");
  await press(view, "i");
  expect(view.lastFrame()).not.toContain("No artwork");
  await press(view, "d");
  expect(view.lastFrame()).toContain("esc Keep");
  store.pendingSearch = true;
  await act(async () => { view.rerender(node()); });
  expect(store.setCaptureMode).not.toHaveBeenCalledWith("text");
});

it("opens the advertised first-run music card with its shortcut", async () => {
  const store = makeStore({ cols: 120, listRows: 42, setConfig: vi.fn(), setSection: vi.fn() });
  const view = await renderReady(<StoreContext.Provider value={store}><Home firstRun /></StoreContext.Provider>, 120);
  await press(view, "7");
  expect(store.setSection).toHaveBeenCalledWith("discover");
  expect(store.setConfig).toHaveBeenCalledWith(expect.objectContaining({ firstRunComplete: true }));
});

it("keeps identically named playlists separate and plays in playlist order", async () => {
  const tracks = PLACEHOLDER_TRACKS.slice(0, 3).map((track, i) => ({
    ...track, owner: i === 2 ? "other" : "one", playlist: "Shared title", playlistPos: 3 - i,
  }));
  const store = makeStore({ library: makeFakeLibrary(tracks), cols: 180, contentWidth: 165, listRows: 54, playTrack: vi.fn() });
  store.config.mouseMode = "click";
  const view = await renderReady(<StoreContext.Provider value={store}><Home /></StoreContext.Provider>, 180);
  await click(view, "Shared title");
  expect(store.playTrack).toHaveBeenCalledWith(tracks[1], [tracks[1], tracks[0]]);
});

it("avoids decoding a hidden player and renders elapsed time with a clean waveform on sidebar focus", async () => {
  vi.stubEnv("JUKEBOXCLI_VISUALIZER", "0");
  const store = makeStore({ contentWidth: 130, cols: 150, listRows: 32, region: "help" });
  store.config.playerLayout = "clean";
  store.config.artworkColours = true;
  const node = () => <StoreContext.Provider value={{ ...store }}><NowPlaying embedded /></StoreContext.Provider>;
  const view = await renderReady(node(), 150);
  expect(loadCoverArt).not.toHaveBeenCalled();
  expect(loadWaveform).not.toHaveBeenCalled();
  store.region = "sidebar";
  await act(async () => { view.rerender(node()); });
  expect(loadCoverArt).toHaveBeenCalled();
  expect(loadWaveform).toHaveBeenCalled();
  expect(view.lastFrame()).toContain("1:23 / 3:35");
});

it("reports fullscreen setup from commands and scopes S to player search", async () => {
  const store = makeStore({ listRows: 24, cols: 130, pendingPlayerAction: "fullscreen", savedPlaylists: await SavedPlaylistsStore.load() });
  const save = vi.spyOn(store.savedPlaylists!, "saveQueue");
  const view = await renderReady(<StoreContext.Provider value={store}><NowPlaying /></StoreContext.Provider>, 130);
  expect(view.lastFrame()).toContain("Fixture needs installation");
  await press(view, "S");
  expect(view.lastFrame()).toContain("SEARCH");
  expect(save).not.toHaveBeenCalled();
});

it("keeps a usable cursor across an empty queue, and owns Escape during clear", async () => {
  const store = makeStore({ playback: makeFakePlayback({ list: [], track: null, index: -1 }), setCaptureMode: vi.fn() });
  const play = vi.spyOn(store.playback, "playQueueIndex");
  const node = () => <StoreContext.Provider value={{ ...store }}><ListeningQueue /></StoreContext.Provider>;
  const view = await renderReady(node());
  for (const key of ["\x1b[B", "\x1b[6~", "\x1b[F"]) await press(view, key);
  store.playback.getState().list.push(PLACEHOLDER_TRACKS[0]!);
  await act(async () => { view.rerender(node()); });
  await press(view, "\r");
  expect(play).toHaveBeenCalledWith(0);
  await press(view, "X");
  expect(store.setCaptureMode).toHaveBeenLastCalledWith("esc");
  await press(view, "\x1b");
  await vi.waitFor(() => expect(store.setCaptureMode).toHaveBeenLastCalledWith("none"));
});

it("uses shuffled play order for queue menu limits", async () => {
  const store = makeStore({ playback: makeFakePlayback({ list: PLACEHOLDER_TRACKS.slice(0, 2) }), contentWidth: 100, cols: 110 });
  store.config.mouseMode = "click";
  const entries = store.playback.queueEntries().reverse();
  store.playback.queueEntries = () => entries;
  const view = await renderReady(<StoreContext.Provider value={store}><RowMenuProvider>
    <ListeningQueue height={22} /><RowMenuOverlay />
  </RowMenuProvider></StoreContext.Provider>, 110);
  await click(view, "Another Song", "right");
  expect(view.lastFrame()).toContain("Move up (unavailable)");
  expect(view.lastFrame()).toContain("Move down");
  expect(view.lastFrame()).not.toContain("Move down (unavailable)");
});

it.each(["w", "h", "g", "i", "M", "G", "e", "#", "{", "}"])("reserves section shortcut %s", key => {
  expect(bindingError({ next: key })).toContain("reserved");
});
