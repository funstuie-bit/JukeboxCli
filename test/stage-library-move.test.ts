import { promises as fs, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { moveLibraryDir, retargetTracks } from "../src/library/move-library";
import { withStageLock } from "../src/ytdlp/stage";
import { tempDir } from "./temp-dir";

const stageName = ".jukebox-stage-0123456789abcdef";

describe("library move ownership", () => {
  it.each(["source", "destination"])("does not transfer a stage while its %s writer is active", async side => {
    const root = await tempDir();
    const source = join(root, "source");
    const destination = join(root, "destination");
    const oldStage = join(source, stageName);
    const newStage = join(destination, stageName);
    const held = side === "source" ? oldStage : newStage;
    const src = join(oldStage, "file.part");
    const dst = join(newStage, "file.part");
    await fs.mkdir(oldStage, { recursive: true });
    await fs.writeFile(src, "incoming");
    await fs.mkdir(newStage, { recursive: true });
    await fs.writeFile(dst, "receiving");
    let move!: ReturnType<typeof moveLibraryDir>;
    let during!: string[];
    await withStageLock(held, async () => {
      const ready = Promise.withResolvers<void>();
      move = moveLibraryDir(source, destination, { overwrite: true, onReady: ready.resolve });
      await ready.promise;
      // Allow the move to enter its copy phase while the lock stays held.
      await Promise.race([move, new Promise(resolve => setTimeout(resolve, 100))]);
      during = await Promise.all([src, dst, held + ".lock"].map(file =>
        fs.readFile(file, "utf8").catch(() => "missing")));
    });
    const result = await move;
    expect(during.slice(0, 2)).toEqual(["incoming", "receiving"]);
    expect(during[2]).toContain('"token"');
    expect(result).toMatchObject({ movedFiles: 1, totalFiles: 1, failures: [] });
    expect(await fs.readFile(dst, "utf8")).toBe("incoming");
    expect(await fs.readdir(destination)).toEqual([stageName]);
  });

  it("leaves a source replaced after preflight out of a merge", async () => {
    const root = await tempDir();
    const source = join(root, "source");
    const destination = join(root, "destination");
    const file = join(source, "album", "song.mp3");
    const replacement = join(root, "other.mp3");
    await fs.mkdir(join(source, "album"), { recursive: true });
    await fs.mkdir(join(destination, "album"), { recursive: true });
    await fs.writeFile(file, "ours");
    await fs.writeFile(replacement, "them");
    const result = await moveLibraryDir(source, destination, {
      onReady: () => renameSync(replacement, file),
    });
    expect(result.failures).toContain(file);
    expect(result.movedPaths.has(file)).toBe(false);
    expect(await fs.readFile(file, "utf8")).toBe("them");
  });

  it.each(["directory", "copy"])("cannot retarget a replacement after a %s move", async kind => {
    const root = await tempDir();
    const source = join(root, "source");
    const destination = join(root, "destination");
    const filePath = join(source, "album", "song.mp3");
    const target = join(destination, "album", "song.mp3");
    const replacement = join(root, "other.mp3");
    await fs.mkdir(join(source, "album"), { recursive: true });
    if (kind === "copy") await fs.mkdir(join(destination, "album"), { recursive: true });
    await fs.writeFile(filePath, "ours");
    await fs.writeFile(replacement, "them");
    const tracks = [{
      id: "link:1", source: "link" as const, sourceTrackId: "1", title: "Song",
      filePath, fileSize: 4, addedAt: "2026-01-01",
    }];
    const result = await moveLibraryDir(source, destination, { indexedTracks: tracks });
    expect(result.movedFiles).toBe(1);
    expect(await retargetTracks(tracks, result)).toEqual([{ ...tracks[0], filePath: target }]);
    await fs.rename(replacement, target);
    expect(await retargetTracks(tracks, result)).toEqual([]);
  });

  it.each(["source", "destination"])("retains both versions if a copy's %s changes before removal", async side => {
    const root = await tempDir();
    const source = join(root, "source");
    const destination = join(root, "destination");
    await fs.mkdir(source);
    const src = join(source, "track.mp3");
    const dst = join(destination, "track.mp3");
    const replacement = join(root, "replacement.mp3");
    await fs.writeFile(src, "one");
    await fs.writeFile(replacement, "two");
    let replaced = false;
    const result = await moveLibraryDir(source, destination, {
      onProgress({ movedFiles }) {
        if (movedFiles && !replaced) {
          replaced = true;
          renameSync(replacement, side === "source" ? src : dst);
        }
      },
    });
    expect(replaced).toBe(true);
    expect(result.movedPaths.has(src)).toBe(false);
    expect(result.failures).toContain(src);
    expect((await Promise.all([src, dst].map(file => fs.readFile(file, "utf8")))).sort()).toEqual(["one", "two"]);
  });
});
