import { promises as fs } from "node:fs";
import path from "node:path";
import { PathClaimIndex } from "./file-safety";
import { AUDIO_EXTS } from "./drift";
import type { Library } from "./library";
import { SOURCE_LABELS, type Track } from "./types";

/** Delete indexed downloads only. Never walk a folder or follow a link to a
 * different file. Keep skipped and failed entries visible for review. */
export async function wipeDownloads(
  library: Pick<Library, "get" | "removeMany" | "upsertMany" | "getVersion" | "all">,
  tracks: readonly Track[],
  libraryDir: string,
) {
  const root = await fs.realpath(libraryDir);
  const version = library.getVersion();
  const claims = new PathClaimIndex(library.all());
  const removed: Track[] = [];
  const replacements: Track[] = [];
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
      const claim = await claims.inspect(track, { checkAllRealpaths: true });
      if (claim.protectedOrShared || !track.fileSize) {
        skipped++;
        continue;
      }
      const stat = claims.initialDownload(track);
      if (!stat) {
        failed++;
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1 || track.fileSize !== stat.size ||
          await fs.realpath(target) !== target) {
        skipped++;
        continue;
      }
      const now = await fs.lstat(target);
      if (now.dev !== stat.dev || now.ino !== stat.ino || now.ctimeMs !== stat.ctimeMs ||
          now.size !== stat.size || now.mtimeMs !== stat.mtimeMs || !now.isFile() || now.nlink !== 1) {
        // Make the observed change durable so another wipe cannot claim it by size.
        replacements.push(track);
        skipped++;
        continue;
      }
      if (library.getVersion() !== version || library.get(track.id) !== track) {
        skipped++;
        continue;
      }
      await fs.unlink(target);
      removed.push(track);
    } catch {
      failed++;
    }
  }
  if (replacements.length) {
    await library.upsertMany(replacements.filter(t => library.get(t.id) === t)
      .map(t => ({ ...t, preserveOriginal: true })));
  }
  await library.removeMany(removed.filter(t => library.get(t.id) === t).map(t => t.id));
  return { removed: removed.length, failed, skipped };
}
