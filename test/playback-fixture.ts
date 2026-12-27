import { vi } from "vitest";
import type { MpvPlayer } from "../src/player/mpv";
import { Playback } from "../src/player/playback";

/** Exercise Playback.play through the load boundary without opening mpv or resolving a URL. */
export function playbackFixture() {
  const mpv = {
    processId: 123,
    stop: async () => {},
    clearNext: async () => {},
    getVolume: async () => 80,
    setSpeed: vi.fn(async (_speed: number) => {}),
    loadMedia: vi.fn(async () => {}),
    seekAbsolute: vi.fn(async (_seconds: number) => {}),
    quit: vi.fn(),
  } satisfies Partial<MpvPlayer>;
  const p = new Playback("fixture", undefined, async track => ({ url: track.streamUrl, expiresAt: Infinity }));
  Object.assign(p, { mpv });
  return { p, mpv };
}
