import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the resilient fetch so the public reader hits an injected fake, never
// the network. We assert call counts to prove the TTL cache avoids re-fetching.
const fetchResilientMock = vi.fn();
vi.mock("../src/util/net", () => ({
  fetchResilient: (...args: unknown[]) => fetchResilientMock(...args),
}));

import { spotifySearchQuery, makeSpotify } from "../src/sources/spotify/adapter";
import { clearSpotifyTokenCache } from "../src/sources/spotify/token";
import {
  parseSpotifyInput,
  readPublicEntity,
  clearSpotifyCache,
} from "../src/sources/spotify/public";
import { sanitizeName } from "../src/ytdlp/args";
import { readFullPlaylist, readPlaylistTotal } from "../src/sources/spotify/full";
import { gidFromId } from "../src/sources/spotify/gid";
import { clearPartials, getPartials } from "../src/sources/partials";

/** Build an embed HTML page with the __NEXT_DATA__ trackList the reader parses. */
function embedHtml(
  name: string,
  tracks: Array<{ id: string; title: string; subtitle?: string; duration?: number }>,
): string {
  const next = {
    props: {
      pageProps: {
        state: {
          data: {
            entity: {
              name,
              title: name,
              trackList: tracks.map((t) => ({
                uri: `spotify:track:${t.id}`,
                title: t.title,
                subtitle: t.subtitle ?? "",
                duration: t.duration,
              })),
            },
          },
        },
      },
    },
  };
  return `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
    next,
  )}</script></body></html>`;
}

beforeEach(() => {
  fetchResilientMock.mockReset();
  clearSpotifyCache();
  clearSpotifyTokenCache();
  clearPartials();
});

/** A web-player token mint (secrets, server time, token) for spclient tests. */
function tokenResponse(url: string): Response | null {
  if (url.includes("secretDict.json")) {
    return Response.json({ "61": [62, 54, 109, 83, 107] });
  }
  if (url === "https://open.spotify.com/") {
    return new Response(null, { headers: { Date: new Date().toUTCString() } });
  }
  if (url.includes("/api/token")) {
    return Response.json({
      accessToken: "tok",
      clientId: "cid",
      accessTokenExpirationTimestampMs: Date.now() + 60_000,
    });
  }
  return null;
}

const embedIds = Array.from({ length: 100 }, (_, i) => `e${i}`);

/** Wire token + embed + (optionally) playlist/v2 + metadata/4 responses. */
function backend(opts: {
  embedTitle: string;
  embedTracks: string[];
  v2?: { length: number; uris: string[] } | "fail";
  resolvableOverflow?: string[];
}): void {
  const metaByGid = new Map<string, unknown>();
  for (const id of opts.resolvableOverflow ?? []) {
    metaByGid.set(gidFromId(id), {
      name: `Over ${id}`,
      artist: [{ name: `Art ${id}` }],
      duration: 123000,
    });
  }
  fetchResilientMock.mockImplementation(async (url: string) => {
    const tok = tokenResponse(url);
    if (tok) return tok;
    if (url.includes("/embed/playlist/")) {
      return new Response(
        embedHtml(
          opts.embedTitle,
          opts.embedTracks.map((id) => ({ id, title: `Embed ${id}` })),
        ),
      );
    }
    if (url.includes("/playlist/v2/playlist/")) {
      if (opts.v2 === "fail" || !opts.v2) {
        return Response.json({}, { status: 500 });
      }
      return Response.json({
        length: opts.v2.length,
        contents: { items: opts.v2.uris.map((uri) => ({ uri })) },
      });
    }
    const m = url.match(/metadata\/4\/track\/([0-9a-f]+)/);
    if (m) {
      const meta = metaByGid.get(m[1]!);
      return meta
        ? Response.json(meta)
        : Response.json({}, { status: 404 });
    }
    throw new Error(`unexpected url ${url}`);
  });
}

describe("parseSpotifyInput", () => {
  it("parses playlist URLs, URIs, and bare ids", () => {
    expect(
      parseSpotifyInput(
        "https://open.spotify.com/playlist/00000000000000000000AA?si=x",
      ),
    ).toEqual({ type: "playlist", id: "00000000000000000000AA" });
    expect(parseSpotifyInput("spotify:playlist:00000000000000000000AA")).toEqual(
      { type: "playlist", id: "00000000000000000000AA" },
    );
    expect(parseSpotifyInput("00000000000000000000AA")).toEqual({
      type: "playlist",
      id: "00000000000000000000AA",
    });
  });

  it("detects profile links", () => {
    expect(parseSpotifyInput("https://open.spotify.com/user/spotify")).toEqual({
      type: "user",
      id: "spotify",
    });
  });

  it("flags junk input", () => {
    expect(parseSpotifyInput("hello there").type).toBe("unknown");
  });
});

describe("spotifySearchQuery", () => {
  it("builds a ytsearch1 query from artist + title", () => {
    expect(spotifySearchQuery({ artist: "Circuit Fauna", title: "Velvet Signal" })).toBe(
      "ytsearch1:Circuit Fauna Velvet Signal",
    );
  });
});

describe("sanitizeName", () => {
  it("replaces illegal filename characters", () => {
    expect(sanitizeName('a/b:c*d?"e<f>g|h')).toBe("a_b_c_d__e_f_g_h");
  });
  it("falls back to a default for empty names", () => {
    expect(sanitizeName("   ")).toBe("track");
  });
});

describe("readPublicEntity (tokenless embed reader)", () => {
  it("reads a playlist's name and tracks via fetchResilient", async () => {
    fetchResilientMock.mockResolvedValueOnce(
      new Response(
        embedHtml("My Mix", [
          { id: "t1", title: "Song One", subtitle: "Artist A", duration: 200000 },
          { id: "t2", title: "Song Two", subtitle: "Artist B" },
        ]),
      ),
    );
    const pl = await readPublicEntity("playlist", "PL123");
    expect(pl.name).toBe("My Mix");
    expect(pl.tracks).toHaveLength(2);
    expect(pl.tracks[0]).toMatchObject({
      id: "t1",
      title: "Song One",
      artist: "Artist A",
      durationMs: 200000,
    });
    // The embed URL is the playlist embed.
    expect(fetchResilientMock.mock.calls[0]?.[0]).toBe(
      "https://open.spotify.com/embed/playlist/PL123",
    );
  });

  it("caches by type:id so the same entity is fetched only once", async () => {
    fetchResilientMock.mockResolvedValueOnce(
      new Response(embedHtml("Cached", [{ id: "t1", title: "One" }])),
    );
    await readPublicEntity("playlist", "SAME");
    await readPublicEntity("playlist", "SAME"); // should hit the in-memory cache
    expect(fetchResilientMock).toHaveBeenCalledTimes(1);
    fetchResilientMock.mockResolvedValueOnce(
      new Response(embedHtml("Distinct album", [{ id: "a1", title: "Another" }])),
    );
    const album = await readPublicEntity("album", "SAME");
    expect(fetchResilientMock).toHaveBeenCalledTimes(2);
    expect(album.name).toBe("Distinct album");
    expect(album.tracks[0]?.id).toBe("a1");
  });

  it("reads album and track embeds with the right URL", async () => {
    fetchResilientMock.mockResolvedValueOnce(
      new Response(embedHtml("An Album", [{ id: "a1", title: "Track" }])),
    );
    await readPublicEntity("album", "ALB1");
    expect(fetchResilientMock.mock.calls[0]?.[0]).toBe(
      "https://open.spotify.com/embed/album/ALB1",
    );

    fetchResilientMock.mockResolvedValueOnce(
      new Response(embedHtml("A Single", [{ id: "s1", title: "Hit" }])),
    );
    const tr = await readPublicEntity("track", "TRK1");
    expect(fetchResilientMock.mock.calls[1]?.[0]).toBe(
      "https://open.spotify.com/embed/track/TRK1",
    );
    expect(tr.tracks[0]?.title).toBe("Hit");
  });

  it("throws a typed error on a non-ok response", async () => {
    fetchResilientMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(readPublicEntity("playlist", "GONE")).rejects.toThrow(/404/);
  });
});

describe("makeSpotify adapter (user handle)", () => {
  it("lists public playlists owned by a profile handle", async () => {
    fetchResilientMock.mockImplementation(async (url: string) => {
      const token = tokenResponse(url);
      if (token) return token;
      if (url.includes("user-profile-view")) {
        return Response.json({
          name: "Artist",
          public_playlists: [
            { uri: "spotify:playlist:PL1", name: "My Mix", owner_uri: "spotify:user:artist" },
            { uri: "spotify:playlist:PL2", name: "Someone else's", owner_uri: "spotify:user:other" },
          ],
        });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const adapter = makeSpotify("artist");
    const lists = await adapter.listPlaylists();
    expect(lists).toEqual([
      {
        id: "PL1",
        title: "My Mix",
        url: "spotify:playlist:PL1",
        kind: "playlist",
      },
    ]);
  });
});

describe("makeSpotify adapter (album / track links + cache reuse)", () => {
  it("lists and reads an album link without a redundant fetch", async () => {
    fetchResilientMock.mockResolvedValueOnce(
      new Response(
        embedHtml("Nightform", [
          { id: "d1", title: "Solar Drift", subtitle: "Circuit Fauna", duration: 200000 },
        ]),
      ),
    );
    const adapter = makeSpotify("https://open.spotify.com/album/ALBUMID");
    const playlists = await adapter.listPlaylists();
    expect(playlists[0]).toMatchObject({
      title: "Nightform",
      kind: "album",
      url: "spotify:album:ALBUMID",
    });

    const tracks = await adapter.listTracks(playlists[0]!);
    expect(tracks[0]).toMatchObject({
      title: "Solar Drift",
      artist: "Circuit Fauna",
      downloadUrl: "ytsearch1:Circuit Fauna Solar Drift",
    });
    // listPlaylists + listTracks share the cache: only one fetch total.
    expect(fetchResilientMock).toHaveBeenCalledTimes(1);
  });

  it("handles a single-track link", async () => {
    fetchResilientMock.mockResolvedValueOnce(
      new Response(embedHtml("Solo", [{ id: "x1", title: "Solo Song", subtitle: "Artist" }])),
    );
    const adapter = makeSpotify("spotify:track:TRACKID");
    const playlists = await adapter.listPlaylists();
    expect(playlists[0]?.url).toBe("spotify:track:TRACKID");
    const tracks = await adapter.listTracks(playlists[0]!);
    expect(tracks[0]?.title).toBe("Solo Song");
  });

  it("reports a playlist's true length in the picker, not the capped 100", async () => {
    backend({ embedTitle: "Big Mix", embedTracks: embedIds, v2: { length: 445, uris: [] } });
    const adapter = makeSpotify("https://open.spotify.com/playlist/BIGID");
    const lists = await adapter.listPlaylists();
    expect(lists[0]).toMatchObject({
      title: "Big Mix",
      kind: "playlist",
      count: 445,
    });
  });
});

describe("readPlaylistTotal (cheap true count, no metadata)", () => {
  it("returns the embed count under the cap, with no token or spclient call", async () => {
    const n = await readPlaylistTotal("SMALL", 30);
    expect(n).toBe(30);
    expect(fetchResilientMock).not.toHaveBeenCalled();
  });

  it.each([
    { id: "BIG", v2: { length: 445, uris: [] }, expected: 445 },
    { id: "CAP", v2: "fail" as const, expected: 100 },
  ])("reads the capped playlist total for $id, falling back on failure", async ({ id, v2, expected }) => {
    backend({ embedTitle: "Big Mix", embedTracks: embedIds, v2 });
    expect(await readPlaylistTotal(id, 100)).toBe(expected);
    const urls = fetchResilientMock.mock.calls.map(([url]) => url as string);
    expect(urls.filter(url => url.includes("/playlist/v2/playlist/"))).toHaveLength(1);
    expect(urls.some(url => /\/(embed|metadata)\//.test(url))).toBe(false);
  });
});

describe("readFullPlaylist (spclient full read, embed fallback)", () => {
  const overflowIds = Array.from({ length: 20 }, (_, i) => `o${i}`);
  const allUris = [...embedIds, ...overflowIds].map((x) => `spotify:track:${x}`);

  it("reads past the 100-track embed cap via playlist/v2 + metadata/4", async () => {
    backend({
      embedTitle: "Big Mix",
      embedTracks: embedIds,
      v2: { length: 120, uris: allUris },
      resolvableOverflow: overflowIds,
    });
    const pl = await readFullPlaylist("BIG");
    expect(pl.name).toBe("Big Mix");
    expect(pl.tracks).toHaveLength(120);
    expect(pl.tracks[0]).toMatchObject({ id: "e0", title: "Embed e0" });
    expect(pl.tracks[119]).toMatchObject({ id: "o19", title: "Over o19", artist: "Art o19" });
    expect(getPartials()).toHaveLength(0);
  });

  it("records a cut-short notice when some overflow tracks can't be resolved", async () => {
    backend({
      embedTitle: "Partial Mix",
      embedTracks: embedIds,
      v2: { length: 120, uris: allUris },
      resolvableOverflow: overflowIds.slice(0, 18), // two 404
    });
    const pl = await readFullPlaylist("PART");
    expect(pl.tracks).toHaveLength(118);
    expect(getPartials()).toEqual([
      { source: "spotify", title: "Partial Mix", got: 118, total: 120 },
    ]);
  });

  it("falls back to the embed (<=100) when the spclient path fails", async () => {
    backend({ embedTitle: "Capped", embedTracks: embedIds, v2: "fail" });
    const pl = await readFullPlaylist("CAP");
    expect(pl.tracks).toHaveLength(100);
    expect(getPartials()).toHaveLength(0);
  });

  it("uses only the embed for a playlist under the cap (no token, no spclient)", async () => {
    const small = Array.from({ length: 30 }, (_, i) => `e${i}`);
    backend({ embedTitle: "Small", embedTracks: small });
    const pl = await readFullPlaylist("SMALL");
    expect(pl.tracks).toHaveLength(30);
    // Only the embed was fetched: no token mint, no spclient calls.
    expect(fetchResilientMock).toHaveBeenCalledTimes(1);
    expect(fetchResilientMock.mock.calls[0]?.[0]).toContain("/embed/playlist/");
  });
});
