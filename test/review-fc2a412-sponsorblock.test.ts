import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { Playback } from "../src/player/playback";
import { MAX_SESSION_TRACKS } from "../src/player/session";
import { trackFromUrl } from "../src/player/url";

const mpvHolder = vi.hoisted(() => ({
  current: null as null | (EventEmitter & {
    seekAbsolute: ReturnType<typeof vi.fn>;
    command: ReturnType<typeof vi.fn>;
    seekableValue: boolean;
  }),
}));

vi.mock("../src/player/mpv", async () => {
  const { EventEmitter: EE } = await import("node:events");
  return {
    MpvPlayer: class extends EE {
      seekableValue = true;
      seekAbsolute = vi.fn(async (_sec: number) => {});
      command = vi.fn(async (args: unknown[]) => {
        if (args[0] === "get_property" && args[1] === "seekable") return this.seekableValue;
        return undefined;
      });
      constructor() {
        super();
        mpvHolder.current = this as never;
      }
      setInitialVolume() {}
      async setEqualizer() {}
      async setReplayGain() {}
      async setLoudnessNorm() {}
      async setSpeed() {}
      async loadMedia() {}
      async clearNext() {}
      async preloadNext() {}
      async playPrepared() { return false; }
      async getVolume() { return 100; }
      async stop() {}
      quit() {}
    },
  };
});

describe("Finding 7: gapless playback continues skipping SponsorBlock segments", () => {
  it("skips on all 3 seekable tracks across gapless advances and never seeks on non-seekable or live media", async () => {
    const p = new Playback("fixture", undefined, async track => ({
      url: track.streamUrl,
      expiresAt: Infinity,
    }));
    const tracks = [
      { ...trackFromUrl("https://youtu.be/aaaaaaaaaaa"), durationSec: 120 },
      { ...trackFromUrl("https://youtu.be/bbbbbbbbbbb"), durationSec: 120 },
      { ...trackFromUrl("https://youtu.be/ccccccccccc"), durationSec: 120 },
    ];
    const fetcher = vi.fn(async (vid: string) => [
      { uuid: `seg-${vid}`, category: "sponsor" as const, start: 10, end: 25 },
    ]);
    p.setSponsorBlock({ enabled: true, categories: ["sponsor"] }, fetcher);

    // Track 1 via play()
    await p.play(tracks[0]!, tracks, 0);
    const mpv = mpvHolder.current!;
    mpv.emit("property", "seekable", true);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await fetcher.mock.results[0]!.value;
    mpv.emit("property", "time-pos", 12);
    await vi.waitFor(() => expect(mpv.seekAbsolute).toHaveBeenCalledTimes(1));

    // Track 2 & Track 3 via gapless advance (mpv does NOT re-emit unchanged seekable: true).
    for (let i = 1; i <= 2; i++) {
      await vi.waitFor(() => expect(p.getState().nextReady).toBe(true));
      const token = (p as any).prepared.token as number;
      mpv.emit("advanced", token);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(i + 1));
      await fetcher.mock.results[i]!.value;
      mpv.emit("property", "time-pos", 12);
      await vi.waitFor(() => expect(mpv.seekAbsolute).toHaveBeenCalledTimes(i + 1));
      expect(p.getState().seekable).toBe(true);
    }
    expect(mpv.seekAbsolute.mock.calls).toEqual([[25], [25], [25]]);

    // Explicitly non-seekable media: zero seek attempts.
    mpv.seekableValue = false;
    mpv.emit("property", "seekable", false);
    (p as any).skippedSegmentIds.clear();
    mpv.emit("property", "time-pos", 12);
    await new Promise(r => setTimeout(r, 20));
    expect(mpv.seekAbsolute).toHaveBeenCalledTimes(3);

    // Live track: zero seek attempts even if seekable wasn't reported false.
    const live = { ...trackFromUrl("https://youtu.be/ddddddddddd"), isLive: true };
    await p.play(live, [live], 0);
    mpv.emit("property", "time-pos", 12);
    await new Promise(r => setTimeout(r, 20));
    expect(mpv.seekAbsolute).toHaveBeenCalledTimes(3);

    p.quit();
  });

  it("clears the 50,000-track session notice on automatic gapless advance", async () => {
    const p = new Playback("fixture", undefined, async track => ({
      url: track.streamUrl,
      expiresAt: Infinity,
    }));
    const list = Array.from({ length: MAX_SESSION_TRACKS + 1 }, (_, i) => ({
      id: `local:${i}`,
      title: `Track ${i}`,
      source: "local" as const,
      sourceTrackId: String(i),
      filePath: `/tmp/t${i}.mp3`,
      addedAt: "",
    }));

    await p.play(list[0]!, list, 0);
    expect(p.getState().notice).toContain("50,000");

    const mpv = mpvHolder.current!;
    for (let i = 1; i <= 2; i++) {
      await vi.waitFor(() => expect(p.getState().nextReady).toBe(true));
      const token = (p as any).prepared.token as number;
      mpv.emit("advanced", token);
      expect(p.getState().track?.title).toBe(`Track ${i}`);
      expect(p.getState().notice).toBeUndefined();
    }
    p.quit();
  });
});
