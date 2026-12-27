import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, press, renderReady } from "./ink-input";
import { makeStore } from "../scripts/fake-data";
import { StoreContext } from "../src/ui/store";
import { Servers } from "../src/ui/sections/Servers";
import { MediaServerClient, MediaServerStore, type MediaServerConfig } from "../src/sources/media-server";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const server: MediaServerConfig = {
  id: "srv_navi",
  name: "Example Navidrome",
  kind: "subsonic",
  url: "http://192.0.2.50:4533",
  username: "listener",
  token: "tok",
  salt: "salt",
};

describe("Servers UI (Navidrome / Jellyfin artist browsing & remembered view)", () => {
  it("remembers view switches via [ ], formats albums by artist, and drills down Artist -> Albums -> Tracks", async () => {
    vi.spyOn(MediaServerClient.prototype, "listAlbums").mockImplementation(async sort =>
      sort === "byArtist"
        ? [{ id: "alb1", kind: "album", title: "Geogaddi", artist: "Boards of Canada", year: 2002, subtitle: "Boards of Canada · 2002" }]
        : [{ id: "alb0", kind: "album", title: "Latest Drop", artist: "New Artist", year: 2026, subtitle: "New Artist · 2026" }],
    );
    vi.spyOn(MediaServerClient.prototype, "listArtists").mockResolvedValue([
      { id: "art1", kind: "artist", title: "Aphex Twin", subtitle: "4 albums" },
      { id: "art2", kind: "artist", title: "Boards of Canada", subtitle: "3 albums" },
    ]);
    vi.spyOn(MediaServerClient.prototype, "listArtistAlbums").mockResolvedValue([
      { id: "alb1", kind: "album", title: "Geogaddi", artist: "Boards of Canada", year: 2002, subtitle: "2002 · 23 tracks" },
    ]);
    vi.spyOn(MediaServerClient.prototype, "getCollectionTracks").mockResolvedValue([
      {
        kind: "stream",
        id: "stream:server:srv_navi:t1",
        source: "link",
        title: "Music Is Math",
        artist: "Boards of Canada",
        album: "Geogaddi",
        durationSec: 321,
        streamUrl: "http://192.0.2.50:4533/jukebox-remote/srv_navi/t1",
        streamType: "extractor",
        isLive: false,
        addedAt: "2026-12-16T00:00:00.000Z",
      },
    ]);

    const mediaServers = MediaServerStore.empty();
    mediaServers.upsert(server);
    const configWrites = vi.fn();

    function Harness() {
      const [base] = useState(() => makeStore({ region: "content", contentWidth: 110, listRows: 24, mediaServers }));
      const [config, setConfigState] = useState(base.config);
      const setConfig = (next: typeof config) => { configWrites(next); setConfigState(next); };
      return <StoreContext.Provider value={{ ...base, config, setConfig }}><Servers /></StoreContext.Provider>;
    }

    const view = await renderReady(<Harness />, 110);
    expect(view.lastFrame()).toContain("Example Navidrome");

    // Open server -> defaults to recent
    await press(view, "\r");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Latest Drop"));
    expect(view.lastFrame()).toContain("[recent]");

    // Press ] -> albums by artist (persisted in config)
    await press(view, "]");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Boards of Canada — Geogaddi (2002)"));
    expect(view.lastFrame()).toContain("[albums by artist]");
    expect(configWrites).toHaveBeenLastCalledWith(expect.objectContaining({ serverBrowseTab: "by-artist" }));

    // Press ] -> artists (persisted in config)
    await press(view, "]");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Boards of Canada · 3 albums"));
    expect(view.lastFrame()).toContain("[artists]");
    expect(configWrites).toHaveBeenLastCalledWith(expect.objectContaining({ serverBrowseTab: "artists" }));

    // Select second artist -> Enter opens Artist -> Albums
    await press(view, "\x1b[B");
    await press(view, "\r");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Boards of Canada · albums"));
    expect(view.lastFrame()).toContain("Geogaddi · 2002 · 23 tracks");

    // Enter opens Album -> Tracks
    await press(view, "\r");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Music Is Math"));

    // Esc returns to Artist -> Albums, then Esc returns to Artists with cursor preserved on Boards of Canada
    await press(view, "\x1b");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Boards of Canada · albums"));
    await press(view, "\x1b");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("› Boards of Canada"));
  });

  it("opens directly into the saved serverBrowseTab on revisit", async () => {
    const listArtists = vi.spyOn(MediaServerClient.prototype, "listArtists").mockResolvedValue([
      { id: "art1", kind: "artist", title: "Massive Attack", subtitle: "5 albums" },
    ]);
    const mediaServers = MediaServerStore.empty();
    mediaServers.upsert(server);
    const store = makeStore({ region: "content", contentWidth: 110, listRows: 24, mediaServers });
    store.config = { ...store.config, serverBrowseTab: "artists" };

    const view = await renderReady(<StoreContext.Provider value={store}><Servers /></StoreContext.Provider>, 110);
    expect(view.lastFrame()).toContain("opens artists");
    await press(view, "\r");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Massive Attack · 5 albums"));
    expect(listArtists).toHaveBeenCalledTimes(1);
  });
});

describe("Music Server tab reuse", () => {
  async function open() {
    const mediaServers = MediaServerStore.empty();
    mediaServers.upsert(server);
    const store = makeStore({ region: "content", contentWidth: 110, listRows: 24, mediaServers });
    store.config = { ...store.config, serverBrowseTab: "artists" };
    const view = await renderReady(<StoreContext.Provider value={store}><Servers /></StoreContext.Provider>, 110);
    const see = (text: string) => vi.waitFor(() => expect(view.lastFrame()).toContain(text));
    await press(view, "\r");
    await see("First artist");
    return { view, mediaServers, see };
  }

  function mockTabs() {
    const artists = vi.spyOn(MediaServerClient.prototype, "listArtists")
      .mockResolvedValueOnce([{ id: "1", kind: "artist", title: "First artist" }])
      .mockResolvedValue([{ id: "2", kind: "artist", title: "Fresh artist" }]);
    const albums = vi.spyOn(MediaServerClient.prototype, "listAlbums")
      .mockResolvedValue([{ id: "a", kind: "album", title: "One album" }]);
    return { artists, albums };
  }

  it("reuses loaded tabs only within one visit, with no sliding expiry", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { artists, albums } = mockTabs();
    const { view, see } = await open();
    clock.mockReturnValue(now + 2_500);
    await press(view, "["); await see("One album");
    await press(view, "]"); await see("First artist");
    expect(artists).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 5_000);
    await press(view, "["); await see("One album");
    expect(albums).toHaveBeenCalledTimes(1);
    await press(view, "]"); await see("Fresh artist");
    expect(artists).toHaveBeenCalledTimes(2);
    await press(view, "\x1b"); await see("enter browse");
    await press(view, "\r"); await see("Fresh artist");
    expect(artists).toHaveBeenCalledTimes(3);
  });

  it("labels reused results and invalidates every tab on R", async () => {
    const { artists, albums } = mockTabs();
    const { view, see } = await open();
    await press(view, "["); await see("One album");
    await press(view, "]"); await see("Cached · R refresh");
    await press(view, "R"); await see("Fresh artist");
    expect(view.lastFrame()).not.toContain("Cached");
    expect(artists).toHaveBeenCalledTimes(2);
    await press(view, "["); await see("One album");
    expect(albums).toHaveBeenCalledTimes(2);
  });

  it("drops prior tabs if the connection breaks during a drill-down", async () => {
    const { artists } = mockTabs();
    vi.spyOn(MediaServerClient.prototype, "getCollectionTracks").mockRejectedValueOnce(Error("Disconnected"));
    const { view, see } = await open();
    await press(view, "["); await see("One album");
    await press(view, "\r"); await see("Disconnected");
    await press(view, "]"); await see("Fresh artist");
    expect(artists).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 200])("discards the visit on an access error (HTTP %i)", async status => {
    const { artists } = mockTabs();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      "subsonic-response": { status: "failed", error: { code: 40, message: "sensitive message" } },
    }, { status })));
    const { view, see } = await open();
    await press(view, "\r"); await see("enter browse");
    expect(view.lastFrame()).toContain(status === 200 ? "rejected the request" : "denied access");
    expect(view.lastFrame()).not.toContain("sensitive message");
    expect(view.lastFrame()).not.toContain("First artist");
    await press(view, "\r"); await see("Fresh artist");
    expect(artists).toHaveBeenCalledTimes(2);
  });

  it("retries after a dropped connection and ignores late replies on account change", async () => {
    const { artists, albums } = mockTabs();
    albums.mockRejectedValueOnce(Error("Connection dropped"));
    const { view, mediaServers, see } = await open();
    await press(view, "["); await see("Connection dropped");
    await press(view, "\r"); await see("Fresh artist");
    expect(artists).toHaveBeenCalledTimes(2);
    await press(view, "["); await see("One album");
    expect(albums).toHaveBeenCalledTimes(2);
    const pending = Promise.withResolvers<Awaited<ReturnType<MediaServerClient["listAlbums"]>>>();
    albums.mockReturnValueOnce(pending.promise);
    await press(view, "["); await see("Loading recent");
    const signal = albums.mock.calls.at(-1)![1];
    await act(async () => { mediaServers.upsert({ ...server, token: "replacement" }); });
    expect(signal?.aborted).toBe(true);
    await act(async () => { pending.resolve([{ id: "old", kind: "album", title: "Old account" }]); });
    await see("enter browse");
    await press(view, "\r"); await see("Fresh artist");
    expect(artists).toHaveBeenCalledTimes(3);
    await press(view, "["); await see("One album");
    expect(albums).toHaveBeenCalledTimes(4);
    await act(async () => { mediaServers.remove(server.id); });
    await see("enter browse");
    expect(view.lastFrame()).not.toContain("One album");
  });
});
