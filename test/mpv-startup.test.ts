import { EventEmitter } from "node:events";
import net from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { MpvPlayer } from "../src/player/mpv";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  spawn.mockReset();
});

it("releases a timed-out child and ignores its exit during a subsequent connection", async () => {
  vi.useFakeTimers();
  const child = (pid: number) => Object.assign(new EventEmitter(), {
    pid, kill: vi.fn(), exitCode: null, stdio: [null, null, null, Object.assign(new EventEmitter(), { destroy: vi.fn() })],
  });
  const first = child(100);
  const second = child(101);
  spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
  const stalled = new net.Socket();
  const connected = new net.Socket();
  const connect = vi.spyOn(net, "connect").mockReturnValueOnce(stalled).mockReturnValueOnce(connected);
  const commands: unknown[][] = [];
  vi.spyOn(connected, "write").mockImplementation(line => {
    const { command, request_id } = JSON.parse(String(line));
    commands.push(command);
    queueMicrotask(() => connected.emit("data", JSON.stringify({ request_id, error: "success" }) + "\n"));
    return true;
  });
  const player = new MpvPlayer("fixture");
  const quit = vi.fn();
  player.on("quit", quit);
  try {
    const timeout = expect(player.command(["stop"])).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(5000);
    await timeout;
    expect(first.kill).toHaveBeenCalledOnce();
    expect(first.stdio[3]!.destroy).toHaveBeenCalledOnce();
    expect(stalled.destroyed).toBe(true);
    expect(player.processId).toBeUndefined();

    const retry = player.command(["stop"]);
    expect(connect.mock.calls[1]![0]).not.toEqual(connect.mock.calls[0]![0]);
    connected.emit("connect");
    first.emit("exit");
    await retry;
    expect(quit).not.toHaveBeenCalled();
    expect(player.processId).toBe(101);
    expect(commands.slice(0, 6)).toEqual(["time-pos", "duration", "pause", "volume", "seekable", "metadata"]
      .map((name, i) => ["observe_property", i + 1, name]));
    player.setInitialVolume(63);
    await player.setVolume(63);
    expect(commands.filter(command => command[1] === "volume" && command[2] === 63)).toHaveLength(1);
  } finally { player.quit(); }
  expect(second.kill).toHaveBeenCalledOnce();
});

it.each(["stop", "quit"] as const)("cancels before loadfile when %s interrupts replaygain IPC", async action => {
  const player = new MpvPlayer("fixture");
  let release!: () => void;
  const gain = new Promise<void>(resolve => { release = resolve; });
  const command = vi.spyOn(player, "command").mockImplementation(async args => {
    if (args[1] === "replaygain") await gain;
  });
  const work = player.loadFile("fixture");
  await vi.waitFor(() => expect(command).toHaveBeenCalledWith(["set_property", "replaygain", "no"]));
  await player[action]();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await expect(work).rejects.toThrow("cancelled");
  expect(command.mock.calls.some(([args]) => args[0] === "loadfile")).toBe(false);
  expect(player.listenerCount("load-cancelled")).toBe(0);
  expect(player.listenerCount("loaded")).toBe(0);
});
