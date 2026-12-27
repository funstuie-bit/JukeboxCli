import { describe, expect, it, vi } from "vitest";
import { youtubeFormatSelector } from "../src/player/resolve";
import { validMediaTracks } from "../src/player/audio-tools";
import { createSponsorBlockClient, parseSkipSegments, validSponsorBlock, youtubeVideoId } from "../src/player/sponsorblock";
import { playbackFixture } from "./playback-fixture";
import { trackFromUrl } from "../src/player/url";

describe("Stage 3: original audio selector, tracks/PiP and opt-in SponsorBlock", () => {
  it("prefers original creator audio or explicit language with safe fallbacks", () => {
    expect(youtubeFormatSelector("audio", false, true)).toBe("bestaudio[format_note*=original]/bestaudio/best");
    expect(youtubeFormatSelector("audio", false, false)).toBe("bestaudio/best");
    expect(youtubeFormatSelector("audio", false, true, "ja")).toBe("bestaudio[language^=ja]/bestaudio/best");
    expect(youtubeFormatSelector("video", true, true)).toContain("bestvideo+bestaudio[protocol^=m3u8][format_note*=original]");
    expect(youtubeFormatSelector("video", false, true)).toContain("bestvideo+bestaudio[format_note*=original]/bestvideo+bestaudio/best/bestvideo");
    // Rejects injection in language code
    expect(youtubeFormatSelector("audio", false, true, "en]bad")).toBe("bestaudio[format_note*=original]/bestaudio/best");
  });

  it("sanitises mpv track-list entries", () => {
    const tracks = validMediaTracks([
      { id: 1, type: "audio", lang: "en", title: "Original\x1b", selected: true },
      { id: 2, type: "sub", lang: "en", title: "English", selected: false },
      { id: -1, type: "audio", selected: false },
      { id: 3, type: "other", selected: false },
    ]);
    expect(tracks).toEqual([
      { id: 1, type: "audio", lang: "en", title: "Original", selected: true },
      { id: 2, type: "sub", lang: "en", title: "English", selected: false },
    ]);
  });

  it("validates SponsorBlock config, extracts only non-live YouTube IDs and caches read-only lookups", async () => {
    expect(validSponsorBlock(undefined)).toEqual({ enabled: false, categories: ["sponsor", "intro", "outro", "selfpromo"] });
    expect(youtubeVideoId(trackFromUrl("https://youtu.be/dQw4w9WgXcQ"))).toBe("dQw4w9WgXcQ");
    expect(youtubeVideoId({ ...trackFromUrl("https://youtu.be/dQw4w9WgXcQ"), isLive: true })).toBeNull();
    expect(youtubeVideoId(trackFromUrl("https://example.com/audio.mp3"))).toBeNull();

    const parsed = parseSkipSegments([
      { UUID: "u1", category: "sponsor", segment: [10, 25] },
      { UUID: "u2", category: "unknown", segment: [30, 40] },
      { UUID: "u3", category: "intro", segment: [5, 5.1] },
    ]);
    expect(parsed).toEqual([{ uuid: "u1", category: "sponsor", start: 10, end: 25 }]);

    const fetcher = vi.fn(async () => new Response(JSON.stringify([{ UUID: "s1", category: "sponsor", segment: [15, 30] }]), { status: 200 }));
    const lookup = createSponsorBlockClient(fetcher as unknown as typeof fetch);
    const ctrl = new AbortController();
    const a = await lookup("dQw4w9WgXcQ", ["sponsor"], ctrl.signal);
    const b = await lookup("dQw4w9WgXcQ", ["sponsor"], ctrl.signal);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("auto-skips matching SponsorBlock segments only when opted in and supports undo", async () => {
    const { p, mpv } = playbackFixture();
    const track = trackFromUrl("https://youtu.be/dQw4w9WgXcQ");
    const fetcher = vi.fn(async () => [{ uuid: "seg-1", category: "sponsor" as const, start: 20, end: 40 }]);
    p.setSponsorBlock({ enabled: false, categories: ["sponsor"] }, fetcher);
    await p.play({ ...track, durationSec: 200 });
    expect(p.getState()).toMatchObject({ paused: false, loading: false, error: undefined });
    (p as any).update({ seekable: true });
    await (p as any).checkSponsorSkip(22);
    expect(fetcher).not.toHaveBeenCalled();
    expect(mpv.seekAbsolute).not.toHaveBeenCalled();

    p.setSponsorBlock({ enabled: true, categories: ["sponsor"] }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await fetcher.mock.results[0]!.value;
    await (p as any).checkSponsorSkip(22);
    expect(mpv.seekAbsolute.mock.calls).toEqual([[40]]);
    expect(p.getState().lastSkippedSegment?.uuid).toBe("seg-1");
    expect(p.getState().notice).toContain("Skipped sponsor");

    await p.undoSponsorSkip();
    expect(mpv.seekAbsolute.mock.calls).toEqual([[40], [20]]);
    expect(p.getState().lastSkippedSegment).toBeUndefined();
    // Should not re-skip the same segment after undo
    await (p as any).checkSponsorSkip(23);
    expect(mpv.seekAbsolute.mock.calls).toEqual([[40], [20]]);
    p.quit();
  });
});
