import { afterEach, expect, it, vi } from "vitest";
import { MpvPlayer } from "../src/player/mpv";
import { Playback } from "../src/player/playback";
import { trackFromUrl } from "../src/player/url";

const first = { ...trackFromUrl("https://youtu.be/aaaaaaaaaaa"), album: "One" };
const second = trackFromUrl("https://youtu.be/bbbbbbbbbbb");
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(live = false) {
  const proto = MpvPlayer.prototype;
  const stop = vi.spyOn(proto, "stop").mockResolvedValue();
  const speed = vi.spyOn(proto, "setSpeed").mockResolvedValue();
  const load = vi.spyOn(proto, "loadMedia").mockResolvedValue();
  const seek = vi.spyOn(proto, "seekAbsolute").mockResolvedValue();
  const command = vi.spyOn(proto, "command").mockResolvedValue(undefined);
  const clear = vi.spyOn(proto, "clearNext").mockResolvedValue();
  const append = vi.spyOn(proto, "preloadNext").mockResolvedValue();
  vi.spyOn(proto, "getVolume").mockResolvedValue(70);
  const player = new Playback("fixture", undefined, async t => ({
    url: t.streamUrl, expiresAt: Infinity, metadata: { title: t.title, isLive: live },
  }));
  const engine = () => stop.mock.contexts[0] as MpvPlayer;
  return { player, engine, speed, load, seek, command, clear, append };
}

afterEach(() => { vi.restoreAllMocks(); });

it("ignores a rejected autoplay request after a new queue starts", async () => {
  const { player, engine } = fixture();
  let reject!: (err: Error) => void;
  const radio = vi.fn(() => new Promise<never>((_, fail) => { reject = fail; }));
  player.setAutoplayEnabled(true, radio);
  await player.play(first);
  engine().emit("ended");
  await settle();
  expect(radio).toHaveBeenCalledOnce();
  await player.play(second);
  reject(Error("offline"));
  await settle();
  expect(player.getState().track?.id).toBe(second.id);
  expect(player.getState().list).toHaveLength(1);
});

it.each(["stop", "suspend", "replace"])("does not load stale media after %s during setSpeed", async action => {
  const { player, speed, load } = fixture();
  await player.play(first);
  load.mockClear();
  let release!: () => void;
  speed.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const work = player.play(second);
  await settle();
  if (action === "stop") await player.stop();
  if (action === "suspend") await player.suspendPlayback();
  if (action === "replace") await player.play(first);
  release();
  await work;
  expect(load.mock.calls.map(([media]) => media.url)).toEqual(action === "replace" ? [first.streamUrl] : []);
});

it("applies normal speed when extraction identifies a live track", async () => {
  const { player, speed } = fixture(true);
  await player.setSpeed(1.5);
  await player.play(first);
  expect(speed).toHaveBeenLastCalledWith(1);
  expect(player.getState().speed).toBe(1);
});

it("resumes a saved stream at load time and explicitly unpauses a paused restart", async () => {
  const { player, load, seek, command, engine } = fixture();
  player.enqueue(first);
  await player.restoreSession({ ...player.session(), index: 0, position: 87 }, () => undefined);
  expect(load).not.toHaveBeenCalled();
  await player.togglePause();
  expect(load).toHaveBeenCalledWith(expect.objectContaining({ startPosition: 87 }), false);
  expect(seek).not.toHaveBeenCalled();
  engine().emit("property", "pause", true);
  await player.restart();
  expect(seek).toHaveBeenCalledWith(0);
  expect(command).toHaveBeenCalledWith(["set_property", "pause", false]);
  expect(player.getState()).toMatchObject({ paused: false, position: 0 });
});

it.each(["track", "album"] as const)("removes an appended mpv entry when arming a %s timer", async mode => {
  const { player, append, clear } = fixture();
  await player.play(first, [first, second]);
  await settle();
  expect(append).toHaveBeenCalledOnce();
  expect(player.getState().nextReady).toBe(true);
  clear.mockClear();
  player.setSleepTimer(mode);
  expect(clear).toHaveBeenCalledOnce();
  expect(player.getState().nextReady).toBe(false);
});

it("only announces a single completed sponsor seek and permits retry after rejection", async () => {
  const { player, seek, engine } = fixture();
  player.setSponsorBlock({ enabled: true, categories: ["sponsor"] }, async () => [
    { uuid: "segment", category: "sponsor", start: 10, end: 30 },
  ]);
  await player.play(first);
  const property = (name: string, value: unknown) => engine().emit("property", name, value);
  property("seekable", false);
  property("time-pos", 11);
  expect(seek).not.toHaveBeenCalled();
  property("seekable", true);
  seek.mockRejectedValueOnce(Error("unavailable"));
  property("time-pos", 12);
  await settle();
  expect(player.getState().lastSkippedSegment).toBeUndefined();
  expect(player.getState().notice).toBeUndefined();
  property("time-pos", 13);
  property("time-pos", 14);
  expect(player.getState().lastSkippedSegment).toBeUndefined();
  await settle();
  expect(seek).toHaveBeenCalledTimes(2);
  expect(player.getState().lastSkippedSegment?.uuid).toBe("segment");
});

it("requests the next page when manual next reaches four remaining entries", async () => {
  const player = new Playback(null, () => {});
  const list = Array.from({ length: 5 }, (_, i) => ({
    id: String(i), title: String(i), source: "local" as const, sourceTrackId: String(i), filePath: "fixture", addedAt: "",
  }));
  await player.play(list[0]!, list);
  const more = vi.fn(async () => ({ tracks: [second] }));
  player.setContinuationEnabled(true);
  player.setContinuation(more);
  expect(more).not.toHaveBeenCalled();
  await player.next();
  await settle();
  expect(more).toHaveBeenCalledOnce();
  expect(player.getState().list.at(-1)?.id).toBe(second.id);
});
