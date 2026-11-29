import { describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseSearchSuggestions, QUICK_MUSIC_MOODS, radioTracksFromPanel } from "../src/sources/music";
import { resolveSavedEntry, SavedPlaylistsStore, WatchLaterStore } from "../src/player/saved-lists";
import { Playback } from "../src/player/playback";
import { trackFromUrl } from "../src/player/url";

describe("Stage 4: moods, song radio, autoplay, search suggestions, Watch Later & Save Queue", () => {
  it("normalises Up Next panels into deduplicated Song Radio tracks excluding the seed", () => {
    const tracks = radioTracksFromPanel({
      contents: [
        { video_id: "aaaaaaaaaaa", title: "Seed Song", artists: [{ name: "Artist A" }] },
        { video_id: "bbbbbbbbbbb", title: "Similar 1", artists: [{ name: "Artist B" }], duration: { seconds: 210 } },
        { video_id: "bbbbbbbbbbb", title: "Duplicate", artists: [{ name: "Artist B" }] },
        { video_id: "bad-id", title: "Invalid" },
        { video_id: "ccccccccccc", title: "Similar 2", author: { name: "Artist C" } },
      ],
    }, "aaaaaaaaaaa");
    expect(tracks.map(t => t.sourceTrackId)).toEqual(["bbbbbbbbbbb", "ccccccccccc"]);
    expect(tracks[0]?.artist).toBe("Artist B");
    expect(tracks[0]?.durationSec).toBe(210);
    expect(QUICK_MUSIC_MOODS.length).toBeGreaterThanOrEqual(6);
  });

  it("parses and deduplicates search suggestions safely", () => {
    expect(parseSearchSuggestions(["lo-fi\x1b", "Lo-Fi", { contents: [{ suggestion: "jazz beats" }] }])).toEqual(["lo-fi", "jazz beats"]);
    expect(parseSearchSuggestions(null)).toEqual([]);
  });

  it("persists local Watch Later and Saved Queue playlists atomically without touching external accounts", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "jukebox-lists-"));
    const wlFile = path.join(dir, "watch-later.json");
    const plFile = path.join(dir, "saved-playlists.json");

    const wl = await WatchLaterStore.load(wlFile);
    const t1 = trackFromUrl("https://youtu.be/dQw4w9WgXcQ");
    const t2 = trackFromUrl("https://example.com/live", true);
    expect(wl.toggle(t1)).toBe(true);
    expect(wl.has(t1.id)).toBe(true);
    wl.add(t2);
    await wl.flush();

    const wlReload = await WatchLaterStore.load(wlFile);
    expect(wlReload.all()).toHaveLength(2);
    expect(wlReload.toggle(t1)).toBe(false);
    await wlReload.flush();
    expect((await WatchLaterStore.load(wlFile)).all()).toHaveLength(1);

    const pls = await SavedPlaylistsStore.load(plFile);
    const saved = pls.saveQueue("Late Night Mix", [t1, t2]);
    expect(saved.name).toBe("Late Night Mix");
    expect(saved.entries).toHaveLength(2);
    await pls.flush();

    const plsReload = await SavedPlaylistsStore.load(plFile);
    expect(plsReload.all()).toHaveLength(1);
    const resolved = plsReload.all()[0]!.entries.map(e => resolveSavedEntry(e, () => undefined));
    expect(resolved.every(Boolean)).toBe(true);
  });

  it("autoplays similar tracks at queue end only when opted in and repeat is off", async () => {
    const p = new Playback(null);
    const seed = trackFromUrl("https://youtu.be/aaaaaaaaaaa");
    const sim = trackFromUrl("https://youtu.be/bbbbbbbbbbb");
    const radio = vi.fn(async () => [sim]);
    p.setAutoplayEnabled(true, radio);
    (p as any).state = { ...p.getState(), track: seed, list: [seed], index: 0, repeat: "off" };
    (p as any).order = [0];

    await (p as any).onEnded();
    expect(radio).toHaveBeenCalledWith("aaaaaaaaaaa", expect.any(AbortSignal));
    expect(p.getState().list.map(t => t.id)).toContain(sim.id);
    expect(p.getState().track?.id).toBe(sim.id);
    p.quit();
  });
});
