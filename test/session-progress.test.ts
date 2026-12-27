import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Playback } from "../src/player/playback";
import { persistListeningSession, readSession, sessionFile } from "../src/player/session";
import { trackFromUrl } from "../src/player/url";

async function queue(name: string) {
  const file = sessionFile + name;
  const player = new Playback(null, () => {});
  player.enqueueMany(Array.from({ length: 256 }, (_, i) => trackFromUrl("https://example.org/" + i)));
  await player.restoreSession({ ...player.session(), index: 0, position: 5 }, () => undefined);
  const saver = persistListeningSession(player, file);
  saver.flush();
  return { file, progress: file + ".progress", player, saver };
}

describe("large listening session checkpoints", () => {
  it("coalesces position ticks, restores before quit and leaves one complete snapshot on close", async () => {
    const { file, progress, player, saver } = await queue("ticks");
    const full = vi.spyOn(player, "session");
    vi.useFakeTimers();
    try {
      for (const position of [30, 31, 32]) {
        player.getState().position = position;
        player.emit("state", player.getState());
      }
      vi.advanceTimersByTime(999);
      expect(existsSync(progress)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(full).not.toHaveBeenCalled();
      expect(statSync(progress).mode & 0o777).toBe(0o600);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(progress, "utf8"))).toEqual({ generation: expect.any(String), position: 32 });
      expect(readSession(file)).toEqual(player.session());
      player.getState().position = 33;
      saver.close();
      expect(existsSync(progress)).toBe(false);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(JSON.stringify(player.session())));
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores interrupted, invalid or superseded checkpoints and rebuilds a lost snapshot", async () => {
    const { file, progress, player, saver } = await queue("interrupt");
    player.getState().position = 57;
    saver.flush();
    const old = JSON.parse(readFileSync(progress, "utf8"));
    for (const value of [
      "{", JSON.stringify({ ...old, position: -1 }), JSON.stringify({ ...old, position: "7" }),
      JSON.stringify({ ...old, position: 999 }), JSON.stringify(old).padEnd(512),
    ]) {
      writeFileSync(progress, value);
      expect(readSession(file)?.position).toBe(5);
    }
    const target = progress + ".link-target";
    writeFileSync(target, JSON.stringify(old));
    rmSync(progress);
    symlinkSync(target, progress);
    expect(readSession(file)?.position).toBe(5);
    rmSync(progress);
    player.moveQueue(1, 1);
    player.getState().position = 10;
    saver.flush();
    writeFileSync(progress, JSON.stringify(old));
    expect(readSession(file)).toEqual(player.session());
    rmSync(file);
    expect(readSession(file)).toBeNull();
    saver.flush();
    expect(readSession(file)).toEqual(player.session());
    saver.close();
  });

  it("saves the full session if the checkpoint path cannot be written", async () => {
    const { file, progress, player, saver } = await queue("blocked");
    mkdirSync(progress);
    player.getState().position = 8;
    saver.flush();
    expect(saver.error).toBeNull();
    expect(readdirSync(dirname(file)).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(readSession(file)).toEqual(player.session());
    saver.close();
  });

  it("bounds fallback drift in both directions and replaces a damaged base", async () => {
    const { file, player, saver } = await queue("fallback");
    const legacyPosition = () => JSON.parse(readFileSync(file, "utf8")).position;
    for (const [position, expected] of [[64, 5], [65, 65], [130, 130], [71, 130], [70, 70]] as const) {
      player.getState().position = position;
      saver.flush();
      expect(legacyPosition()).toBe(expected);
      expect(readSession(file)).toEqual(player.session());
    }
    writeFileSync(file, "{");
    player.getState().position = 78;
    saver.flush();
    expect(legacyPosition()).toBe(78);
    saver.close();
  });

  it("restores paused after a writer is killed with a full snapshot and newer checkpoint", async () => {
    const file = sessionFile + "killed";
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { Playback } from "./src/player/playback.ts";
      import { persistListeningSession } from "./src/player/session.ts";
      import { trackFromUrl } from "./src/player/url.ts";
      const player = new Playback(null);
      player.enqueueMany(Array.from({ length: 10000 }, (_, i) => trackFromUrl("https://example.org/" + i)));
      await player.restoreSession({ ...player.session(), index: 222, position: 5 }, () => undefined);
      const saver = persistListeningSession(player, process.argv[1]);
      for (const position of [5, 65, 73]) {
        player.getState().position = position;
        saver.flush();
        if (saver.error) throw Error(saver.error);
      }
      process.kill(process.pid, "SIGKILL");
    `, file], { timeout: 10000 });
    expect(child.signal, child.stderr?.toString()).toBe("SIGKILL");
    expect(JSON.parse(readFileSync(file, "utf8")).position).toBe(65);
    const saved = readSession(file)!;
    expect(saved.ids).toHaveLength(10000);
    const player = new Playback(null, () => { throw Error("unexpected playback"); });
    await player.restoreSession(saved, () => undefined);
    expect(player.getState()).toMatchObject({ paused: true, index: 222, position: 73 });
  });

  it("refreshes the snapshot for settings, reshuffles, queue changes and back history", async () => {
    const { file, player, saver } = await queue("edits");
    const check = () => {
      saver.flush();
      expect(readSession(file)).toEqual(player.session());
    };
    await player.setVolume(30);
    check();
    player.cycleRepeat();
    check();
    player.toggleShuffle();
    check();
    player.toggleShuffle();
    player.toggleShuffle();
    check();
    player.enqueue(player.getState().list[0]!);
    check();
    await player.playQueueIndex(1);
    await player.playQueueIndex(0);
    expect(player.session().backStack.length).toBeGreaterThan(0);
    check();
    saver.close();
  });
});
