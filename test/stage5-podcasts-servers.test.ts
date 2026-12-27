import { describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { episodeToTrack, parseItunesDuration, parsePodcastFeed, PodcastStore, searchApplePodcasts } from "../src/sources/podcasts";
import { detectAndAuthServer, MediaServerClient, MediaServerStore, parseRemoteTrackId, remoteItemToTrack, resolveServerMedia } from "../src/sources/media-server";
import { streamMetadata } from "../src/player/media";

describe("Stage 5: Podcasts & Navidrome/Jellyfin remote libraries", () => {
  it("parses RSS feeds, iTunes durations, Apple Podcasts search and persists subscriptions", async () => {
    expect(parseItunesDuration("1:02:03")).toBe(3723);
    expect(parseItunesDuration("45:10")).toBe(2710);
    expect(parseItunesDuration("900")).toBe(900);

    const xml = `<?xml version="1.0"?><rss><channel>
      <title><![CDATA[Tech &amp; Tunes]]></title>
      <itunes:author>Host Name</itunes:author>
      <itunes:image href="https://cdn.example/show.jpg"/>
      <item>
        <title>Episode 1</title>
        <guid>ep-1</guid>
        <enclosure url="https://cdn.example/ep1.mp3" type="audio/mpeg"/>
        <itunes:duration>32:15</itunes:duration>
      </item>
      <item>
        <title>Broken No Enclosure</title>
        <guid>ep-2</guid>
      </item>
    </channel></rss>`;
    const parsed = parsePodcastFeed(xml, "https://example.com/feed.xml");
    expect(parsed.show.title).toBe("Tech & Tunes");
    expect(parsed.show.author).toBe("Host Name");
    expect(parsed.episodes).toHaveLength(1);
    expect(parsed.episodes[0]?.durationSec).toBe(1935);

    const track = episodeToTrack(parsed.show, parsed.episodes[0]!);
    expect(track.id).toMatch(/^stream:podcast:[a-f0-9]{20}$/);
    expect(track.streamType).toBe("direct");
    expect(track.isLive).toBe(false);

    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      results: [{ collectionName: "Demo Cast", artistName: "Example Host", feedUrl: "https://example.com/rss.xml", artworkUrl600: "https://example.com/art.jpg" }],
    }), { status: 200 }));
    const found = await searchApplePodcasts("demo", undefined, fetcher as unknown as typeof fetch);
    expect(found).toHaveLength(1);
    expect(found[0]?.feedUrl).toBe("https://example.com/rss.xml");

    const dir = await mkdtemp(path.join(os.tmpdir(), "jukebox-podcasts-"));
    const store = await PodcastStore.load(path.join(dir, "podcasts.json"));
    store.subscribe(parsed.show);
    expect(store.isSubscribed(parsed.show.feedUrl)).toBe(true);
    await store.flush();
    const reloaded = await PodcastStore.load(path.join(dir, "podcasts.json"));
    expect(reloaded.all()).toHaveLength(1);
  });

  it("auto-detects Subsonic/Navidrome & Jellyfin, keeps credentials out of StreamTrack/session and resolves in memory", async () => {
    const subsonicFetch = vi.fn(async (url: string) => {
      if (url.includes("/System/Info/Public")) return new Response("not found", { status: 404 });
      if (url.includes("/rest/ping.view")) return new Response(JSON.stringify({ "subsonic-response": { status: "ok" } }), { status: 200 });
      if (url.includes("/rest/getAlbumList2.view")) return new Response(JSON.stringify({ "subsonic-response": { albumList2: { album: [{ id: "alb1", name: "Midnight", artist: "Synth", year: 2026 }] } } }), { status: 200 });
      if (url.includes("/rest/getAlbum.view")) return new Response(JSON.stringify({ "subsonic-response": { album: { song: [{ id: "trk9", title: "Neon", artist: "Synth", album: "Midnight", duration: 245 }] } } }), { status: 200 });
      return new Response("{}", { status: 404 });
    });

    const srv = await detectAndAuthServer(
      { name: "Example Navidrome", url: "http://192.0.2.50:4533/", username: "listener", passwordOrApiKey: "secret-pw" },
      undefined,
      subsonicFetch as unknown as typeof fetch,
    );
    expect(srv.kind).toBe("subsonic");
    expect(srv.salt).toBeTruthy();
    expect(srv.token).not.toBe("secret-pw");

    const client = new MediaServerClient(srv, subsonicFetch as unknown as typeof fetch);
    const albums = await client.listAlbums("newest");
    expect(albums).toHaveLength(1);
    const tracks = await client.getCollectionTracks(albums[0]!);
    expect(tracks).toHaveLength(1);

    // Crucial privacy boundary: zero credentials/tokens in persisted StreamTrack!
    const saved = streamMetadata(tracks[0]!);
    expect(JSON.stringify(saved)).not.toContain(srv.token);
    expect(JSON.stringify(saved)).not.toContain(srv.salt!);
    expect(JSON.stringify(saved)).not.toContain("secret-pw");

    const parsed = parseRemoteTrackId(saved.id);
    expect(parsed).toEqual({ serverId: srv.id, itemId: "trk9" });
    const resolved = resolveServerMedia(srv, parsed!.itemId);
    expect(resolved.url).toContain("/rest/stream.view?");
    expect(resolved.url).toContain(`t=${srv.token}`);

    const url = "https://jf.example.com";
    const authenticate = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ServerName: "Example Jellyfin" }))
      .mockResolvedValueOnce(Response.json({ AccessToken: "jf-access-token", User: { Id: "u1" } }));
    const jfServer = await detectAndAuthServer(
      { url, username: "listener", passwordOrApiKey: "fixture-password" }, undefined, authenticate,
    );
    expect(authenticate.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      `${url}/System/Info/Public`, `${url}/Users/AuthenticateByName`,
    ]);
    expect(authenticate.mock.calls[1]![1]?.method).toBe("POST");
    expect(jfServer).toMatchObject({ kind: "jellyfin", name: "Example Jellyfin", userId: "u1" });
    const jfTrack = remoteItemToTrack(jfServer, { id: "item42", title: "Track 42", artist: "Band", durationSec: 180 });
    expect(jfTrack.streamUrl).not.toContain("jf-access-token");
    expect(JSON.stringify(streamMetadata(jfTrack))).not.toMatch(/jf-access-token|fixture-password/);
    const jfMedia = resolveServerMedia(jfServer, "item42");
    expect(jfMedia.headers?.["X-Emby-Token"]).toBe("jf-access-token");

    const dir = await mkdtemp(path.join(os.tmpdir(), "jukebox-servers-"));
    const store = await MediaServerStore.load(path.join(dir, "media-servers.json"));
    store.upsert(srv);
    store.upsert(jfServer);
    await store.flush();
    expect((await MediaServerStore.load(path.join(dir, "media-servers.json"))).all()).toHaveLength(2);
  });

  it("supports Navidrome/Jellyfin albums-by-artist sorting, >200 artists, and Artist -> Albums drill-down", async () => {
    const subsonicUrls: string[] = [];
    const subsonicFetch = vi.fn(async (url: string) => {
      subsonicUrls.push(url);
      if (url.includes("/rest/getAlbumList2.view")) {
        return new Response(JSON.stringify({
          "subsonic-response": {
            albumList2: {
              album: [
                { id: "a1", name: "Selected Ambient Works", artist: "Aphex Twin", year: 1992 },
                { id: "a2", name: "Music Has the Right to Children", artist: "Boards of Canada", year: 1998 },
              ],
            },
          },
        }), { status: 200 });
      }
      if (url.includes("/rest/getArtists.view")) {
        const artists = Array.from({ length: 260 }, (_, i) => ({ id: `art${i}`, name: `Artist ${String(i).padStart(3, "0")}`, albumCount: 2 }));
        return new Response(JSON.stringify({ "subsonic-response": { artists: { index: [{ name: "A", artist: artists }] } } }), { status: 200 });
      }
      if (url.includes("/rest/getArtist.view")) {
        return new Response(JSON.stringify({
          "subsonic-response": {
            artist: {
              id: "art1",
              name: "Boards of Canada",
              album: [
                { id: "alb1", name: "Music Has the Right to Children", year: 1998, songCount: 18 },
                { id: "alb2", name: "Geogaddi", year: 2002, songCount: 23 },
              ],
            },
          },
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    const srv = { id: "srv_navi", name: "Navidrome", kind: "subsonic" as const, url: "http://192.0.2.50:4533", username: "listener", token: "tok", salt: "salt" };
    const client = new MediaServerClient(srv, subsonicFetch as unknown as typeof fetch);

    const byArtist = await client.listAlbums("byArtist");
    expect(subsonicUrls[0]).toContain("type=alphabeticalByArtist");
    expect(subsonicUrls[0]).toContain("size=500");
    expect(byArtist[0]).toMatchObject({ id: "a1", title: "Selected Ambient Works", artist: "Aphex Twin", year: 1992 });

    const artists = await client.listArtists();
    expect(artists).toHaveLength(260);

    const artistAlbums = await client.listArtistAlbums("art1");
    expect(artistAlbums).toHaveLength(2);
    expect(artistAlbums[0]).toMatchObject({ id: "alb1", kind: "album", title: "Music Has the Right to Children", artist: "Boards of Canada", subtitle: "1998 · 18 tracks" });

    // Jellyfin sort-by-artist and artist-album fallback
    const jfFetch = vi.fn(async (url: string) => {
      if (url.includes("SortBy=AlbumArtist")) {
        return new Response(JSON.stringify({ Items: [{ Id: "j1", Name: "Mezzanine", AlbumArtist: "Massive Attack", ProductionYear: 1998 }] }), { status: 200 });
      }
      if (url.includes("AlbumArtistIds=jfArt1")) return new Response(JSON.stringify({ Items: [] }), { status: 200 });
      if (url.includes("ArtistIds=jfArt1")) return new Response(JSON.stringify({ Items: [{ Id: "j2", Name: "Blue Lines", AlbumArtist: "Massive Attack", ProductionYear: 1991 }] }), { status: 200 });
      return new Response("{}", { status: 404 });
    });
    const jfClient = new MediaServerClient({ id: "srv_jf", name: "Jellyfin", kind: "jellyfin", url: "https://jf.example", username: "listener", token: "t", userId: "u1" }, jfFetch as unknown as typeof fetch);
    const jfByArtist = await jfClient.listAlbums("byArtist");
    expect(jfByArtist[0]).toMatchObject({ title: "Mezzanine", artist: "Massive Attack", year: 1998 });
    jfFetch.mockClear();
    const jfArtistAlbums = await jfClient.listArtistAlbums("jfArt1");
    expect(jfFetch.mock.calls.map(([url]) => {
      const params = new URL(url).searchParams;
      return [params.get("AlbumArtistIds"), params.get("ArtistIds")];
    })).toEqual([["jfArt1", null], [null, "jfArt1"]]);
    expect(jfArtistAlbums).toHaveLength(1);
    expect(jfArtistAlbums[0]?.title).toBe("Blue Lines");
  });
});
