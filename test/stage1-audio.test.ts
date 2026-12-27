import { describe, expect, it, vi } from "vitest";
import { equalizerFilter, loudnessFilter, nextReplayGain, validEqualizer, validPlaybackSpeed, validReplayGain } from "../src/player/audio-tools";
import { Playback } from "../src/player/playback";
import { playbackFixture } from "./playback-fixture";
import { trackFromUrl } from "../src/player/url";

describe("Stage 1: loudness normalisation, playback speed and sleep-timer fade", () => {
  it("validates ReplayGain, playback speed and separate loudness filter", () => {
    expect(validReplayGain(undefined)).toBe("off");
    expect(validReplayGain("track")).toBe("track");
    expect(validReplayGain("album")).toBe("album");
    expect(validReplayGain("weird")).toBe("off");
    expect(nextReplayGain("off")).toBe("track");
    expect(nextReplayGain("track")).toBe("album");
    expect(nextReplayGain("album")).toBe("off");

    expect(validPlaybackSpeed(undefined)).toBe(1);
    expect(validPlaybackSpeed(0.1)).toBe(0.5);
    expect(validPlaybackSpeed(3.5)).toBe(2);
    expect(validPlaybackSpeed(1.26)).toBe(1.25);

    expect(loudnessFilter(false)).toBeNull();
    const norm = loudnessFilter(true)!;
    expect(norm).toMatch(/^@jukebox-norm:lavfi=\[dynaudnorm/);
    expect(norm).not.toContain("@jukebox-eq");
    expect(norm).not.toMatch(/spectrum|pipe:|asplit/);
    const eq = equalizerFilter(validEqualizer({ enabled: true, gains: [3, 0, 0, 0, 0, 0, 0, 0, 0, 0] }))!;
    expect(eq).toMatch(/^@jukebox-eq:/);
    expect(eq).not.toContain("@jukebox-norm");
  });

  it("keeps live radio speed at 1x while saving preferred speed for non-live tracks", async () => {
    const { p, mpv } = playbackFixture();
    await p.setSpeed(1.5);
    expect(p.getState().speed).toBe(1.5);
    const live = trackFromUrl("https://example.com/live", true);
    await p.play(live);
    expect(mpv.setSpeed).toHaveBeenLastCalledWith(1);
    await p.setSpeed(1.75);
    expect(p.getState().speed).toBe(1);
    expect(p.getState().notice).toMatch(/live radio/i);
    await p.play(trackFromUrl("https://example.com/audio.mp3"));
    expect(mpv.setSpeed).toHaveBeenLastCalledWith(1.75);
    expect(p.getState()).toMatchObject({ speed: 1.75, paused: false, error: undefined });
    p.quit();
  });

  it("fades volume gently in the final 10 seconds of a sleep timer and restores volume after pausing", async () => {
    vi.useFakeTimers();
    try {
      const p = new Playback("/usr/bin/mpv");
      const volumes: number[] = [];
      const commands: unknown[][] = [];
      (p as any).mpv = {
        processId: 12345,
        setVolume: vi.fn(async (v: number) => { volumes.push(v); }),
        setInitialVolume: vi.fn(),
        command: vi.fn(async (cmd: unknown[]) => { commands.push(cmd); }),
        stop: vi.fn(async () => {}),
        clearNext: vi.fn(async () => {}),
        quit: vi.fn(),
      };
      (p as any).state = { ...p.getState(), volume: 80, paused: false, track: trackFromUrl("https://youtu.be/abcdefghijk") };
      p.setSleepFade(true);
      p.setSleepTimer("minutes", 1); // 60 seconds
      // Advance to 52 seconds (8 seconds remaining -> inside 10s fade window)
      await vi.advanceTimersByTimeAsync(52_000);
      expect(volumes.length).toBeGreaterThan(0);
      expect(volumes.at(-1)!).toBeLessThan(80);
      expect(p.getState().volume).toBe(80); // user volume preserved!
      // Finish timer
      await vi.advanceTimersByTimeAsync(10_000);
      expect(p.getState().sleepTimer).toBeUndefined();
      expect(p.getState().paused).toBe(true);
      expect(volumes.at(-1)).toBe(80); // restored after pause
      expect(commands.some(c => c[0] === "set_property" && c[1] === "pause" && c[2] === true)).toBe(true);
      p.quit();
    } finally {
      vi.useRealTimers();
    }
  });
});
