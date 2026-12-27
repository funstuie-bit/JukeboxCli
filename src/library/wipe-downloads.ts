import { promises as fs } from "node:fs";
import path from "node:path";
import { AUDIO_EXTS } from "./drift";
import type { Library } from "./library";
import { SOURCE_LABELS, type Track } from "./types";

/** Delete indexed downloads only. Never walk a folder or follow a link to a
 * different file. Keep skipped and failed entries visible for review. */
export async function wipeDownloads(
  library: Pick<Library, "get" | "removeMany">,
  tracks: readonly Track[],
  libraryDir: string,
) {
  const root = await fs.realpath(libraryDir);
  const protectedPaths = new Set(tracks
    .filter(t => t.source === "local" || t.preserveOriginal || t.fileSize === undefined)
    .map(t => path.resolve(t.filePath)));
  const removed: Track[] = [];
  let failed = 0;
  let skipped = 0;
  for (const track of tracks) {
    if (track.source === "local") continue;
    const file = track.filePath;
    const relative = path.relative(libraryDir, file);
    if (!Object.hasOwn(SOURCE_LABELS, track.source) || !path.isAbsolute(file) || !relative || path.isAbsolute(relative) ||
        relative === ".." || relative.startsWith(".." + path.sep) ||
        !AUDIO_EXTS.has(path.extname(file).toLowerCase()) || protectedPaths.has(path.resolve(file))) {
      skipped++;
      continue;
    }
    try {
      // Resolve the root separately to allow paths like macOS's /tmp alias.
      const target = path.join(root, relative);
      const stat = await fs.lstat(target);
      if (!stat.isFile() || track.fileSize !== stat.size ||
          await fs.realpath(target) !== target || library.get(track.id) !== track) {
        skipped++;
        continue;
      }
      await fs.unlink(target);
      removed.push(track);
    } catch {
      failed++;
    }
  }
  await library.removeMany(removed.filter(t => library.get(t.id) === t).map(t => t.id));
  return { removed: removed.length, failed, skipped };
}
