import { promises as fs } from "node:fs";
import path from "node:path";
import { exclusiveDownloads } from "./file-safety";
import { AUDIO_EXTS } from "./drift";
import type { Library } from "./library";
import { SOURCE_LABELS, type Track } from "./types";

/** Delete indexed downloads only. Never walk a folder or follow a link to a
 * different file. Keep skipped and failed entries visible for review. */
export async function wipeDownloads(
  library: Pick<Library, "get" | "removeMany" | "getVersion" | "all">,
  tracks: readonly Track[],
  libraryDir: string,
) {
  const root = await fs.realpath(libraryDir);
  const version = library.getVersion();
  const exclusive = await exclusiveDownloads(library.all());
  const removed: Track[] = [];
  let failed = 0;
  let skipped = 0;
  for (const track of tracks) {
    if (track.source === "local") continue;
    const file = track.filePath;
    const relative = path.relative(libraryDir, file);
    if (!Object.hasOwn(SOURCE_LABELS, track.source) || !path.isAbsolute(file) || !relative || path.isAbsolute(relative) ||
        relative === ".." || relative.startsWith(".." + path.sep) ||
        !AUDIO_EXTS.has(path.extname(file).toLowerCase())) {
      skipped++;
      continue;
    }
    try {
      // Resolve the root separately to allow paths like macOS's /tmp alias.
      const target = path.join(root, relative);
      const stat = await fs.lstat(target);
      if (!exclusive(track, target) || !stat.isFile() || stat.nlink !== 1 || track.fileSize !== stat.size ||
          await fs.realpath(target) !== target || library.getVersion() !== version || library.get(track.id) !== track) {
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
