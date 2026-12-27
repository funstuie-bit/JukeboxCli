import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Playback } from "../src/player/playback";
import { sessionFiles } from "../src/player/session-files";
import type { Track } from "../src/library/types";

const track = (id: string, filePath = id): Track => ({
  id, title: id, source: "local", sourceTrackId: id, filePath, addedAt: "2026-01-01",
});

describe("session file checks", () => {
  it("follows live links and drops absent, broken and malformed paths", async () => {
    const home = mkdtempSync(join(tmpdir(), "jukebox-restore-"));
    try {
      writeFileSync(join(home, "audio"), "");
      symlinkSync("audio", join(home, "link"));
      symlinkSync("missing", join(home, "broken"));
      const ids = ["audio", "missing", "link", "broken", "bad\0path"];
      const library = { get: (id: string) => track(id, join(home, id)) };
      const result = await sessionFiles(ids, library);
      expect([...result.keys()].sort()).toEqual(["audio", "link"]);
      rmSync(join(home, "audio"));
      expect((await sessionFiles(ids, library)).size).toBe(0);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("keeps repeated plays, queue order, history and silent stream fallback", async () => {
    const ids = ["a", "stream:s", "gone", "a", "unindexed"];
    const check = vi.fn(async (id: string) => id === "a");
    const local = await sessionFiles(ids, { get: id => id === "unindexed" ? undefined : track(id) }, check);
    expect(check).toHaveBeenCalledTimes(3);
    const p = new Playback(null, () => { throw Error("Unexpected external player"); });
    const stream = { ...track("stream:s"), filePath: undefined, kind: "stream" as const,
      streamUrl: "https://example.invalid/sample" };
    await p.restoreSession({ ...p.session(), ids, streams: { "stream:s": stream },
      index: 3, order: [3, 2, 0, 1, 4], backStack: [1, 2, 0], position: 45 }, id => local.get(id));
    expect(p.session()).toMatchObject({ ids: ["a", "stream:s", "a"], order: [2, 0, 1],
      backStack: [1, 0], index: 2, position: 45 });
    expect(p.getState().paused).toBe(true);
    expect(p.getState().list[1]).toEqual(stream);
  });

  it("bounds outstanding filesystem requests even when a volume drops", async () => {
    const ids = Array.from({ length: 10000 }, (_, i) => String(i));
    let active = 0, peak = 0;
    const found = await sessionFiles(ids, { get: track }, async id => {
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      return Number(id) < 5000;
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(64);
    expect(found.size).toBe(5000);
    expect(found.has("4999")).toBe(true);
    expect(found.has("5000")).toBe(false);
  });
});
