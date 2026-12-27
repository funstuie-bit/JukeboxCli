import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { startMprisBridge } from "../src/player/mpris";
import type { Playback } from "../src/player/playback";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("../src/player/lifecycle", () => ({ platformHelper: () => "fixture" }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each(["error", "exit", "stdin"])("detaches playback when the bridge reports %s", event => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("JUKEBOXCLI_MPRIS", "1");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  vi.mocked(spawn).mockReturnValue(child as never);
  const player = Object.assign(new EventEmitter(), {
    getState: () => ({ track: null, paused: false, duration: 0, position: 0, volume: 100 }),
    togglePause: vi.fn(),
  });
  try {
    Object.defineProperty(process, "platform", { value: "linux" });
    const stop = startMprisBridge(player as unknown as Playback);
    expect(player.listenerCount("state")).toBe(1);
    child.stdout.write('{"type":"pause"}\n');
    expect(player.togglePause).not.toHaveBeenCalled();
    if (event === "stdin") child.stdin.emit("error", Error("broken pipe"));
    else child.emit(event, Error("helper unavailable"));
    expect(player.listenerCount("state")).toBe(0);
    child.emit("exit", 1);
    stop();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});
