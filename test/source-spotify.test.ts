import { describe, expect, it, vi } from "vitest";
import { libId } from "../src/library/types";
import { getPartials } from "../src/sources/partials";
import { makeSpotify } from "../src/sources/spotify/adapter";
import { readFullPlaylist } from "../src/sources/spotify/full";
import { pickBest, ratio } from "../src/sources/spotify/match";
import { fetchResilient } from "../src/util/net";

vi.mock("../src/util/net", () => ({ fetchResilient: vi.fn() }));
vi.mock("../src/sources/spotify/token", () => ({
  getWebPlayerToken: async () => ({ accessToken: "fixture", clientId: "test" }),
}));

function embed(count: number): Response {
  const trackList = Array.from({ length: count }, (_, i) => ({ uri: `spotify:track:t${i}`, title: `Track ${i}` }));
  const data = JSON.stringify({ name: "Mix", trackList });
  return new Response(`<script id="__NEXT_DATA__" type="application/json">${data}</script>`);
}

describe("Spotify source consistency", () => {
  it("keeps usable embed tracks when the full response supplies only a length", async () => {
    vi.mocked(fetchResilient).mockResolvedValueOnce(embed(100)).mockResolvedValueOnce(Response.json({ length: 123 }));
    const playlist = await readFullPlaylist("partial");
    expect(playlist.tracks).toHaveLength(100);
    expect(playlist.tracks.at(-1)?.id).toBe("t99");
    expect(getPartials()).toEqual([{ source: "spotify", title: "Mix", got: 100, total: 123 }]);
  });

  it("keeps profile picks and downloads in the same existing library scope for equal playlist names", async () => {
    for (const handle of ["first", "second"]) {
      const profile = { public_playlists: [
        { uri: `spotify:playlist:${handle}`, name: "Mix", owner_uri: `spotify:user:${handle}` },
      ] };
      vi.mocked(fetchResilient).mockResolvedValueOnce(Response.json(profile)).mockResolvedValueOnce(embed(1));
      const adapter = makeSpotify(`spotify:user:${handle}`);
      const [playlist] = await adapter.listPlaylists();
      const [track] = await adapter.listTracks(playlist!);
      expect(playlist?.id).toBe(handle);
      expect(track?.playlistTitle).toBe("Mix");
      expect(adapter.owner).toBe(track?.owner);
      expect(libId(adapter.id, track!.id, track?.owner)).toBe("spotify:t0");
    }
  });

  it("requires matching text when ASCII folding erases the entire title and artist", () => {
    const target = { title: "星空", artist: "海風", durationSec: 180 };
    const different = { title: "雪山", uploader: "白鳥", durationSec: 180 };
    const same = { title: target.title, uploader: target.artist, durationSec: 180 };
    expect(ratio("", "")).toBe(100);
    expect(ratio(target.artist, different.uploader)).toBe(0);
    expect(pickBest(target, [different])).toBeNull();
    expect(pickBest(target, [different, same])).toBe(same);
  });
});
