import { promises as fs } from "node:fs";
import path from "node:path";
import type { Track } from "./types";
import { entryAt, publishExclusive, sameContents } from "./file-safety";
import { sanitizeName } from "../ytdlp/args";

export type RenameResult = "renamed" | "collision" | "failed" | "noop";

/** The slice of Library that renames need; tests can fake it. */
export interface UpsertsTracks {
  upsert(track: Track): Promise<void>;
  upsertMany(tracks: Track[]): Promise<void>;
}

/** Allow case-only renames only when both names identify the same entry. */
async function collision(from: string, to: string): Promise<boolean> {
  const dest = await entryAt(to);
  if (!dest) return false;
  if (from.toLowerCase() !== to.toLowerCase()) return true;
  const src = await fs.lstat(from);
  return !src.ino || src.ino !== dest.ino || src.dev !== dest.dev;
}

/**
 * Retitle a track and move its file to match, keeping the download layout's
 * "Artist - Title.ext" shape so a later re-adoption parses it back. The index
 * only changes when the disk does: a failed move changes nothing, because a
 * metadata-only title is silently reverted by the next reconcile relink.
 */
export async function renameTrack(
  library: UpsertsTracks,
  track: Track,
  newTitle: string,
  signal?: AbortSignal,
): Promise<RenameResult> {
  const title = newTitle.trim();
  if (!title || title === track.title) return "noop";
  if (signal?.aborted) return "failed";

  const ext = path.extname(track.filePath);
  const stem = track.artist
    ? `${sanitizeName(track.artist)} - ${sanitizeName(title)}`
    : sanitizeName(title);
  const newPath = path.join(path.dirname(track.filePath), `${stem}${ext}`);

  // Sanitizing collapsed the change away: the file already has this name, so
  // only the display title moves (safe: reconcile never derives titles for
  // owned tracks from filenames).
  if (newPath === track.filePath) {
    if (signal?.aborted) return "failed";
    await library.upsert({ ...track, title });
    return "renamed";
  }

  // Never move onto an existing file: fs.rename silently overwrites on POSIX,
  // which would destroy the other track's audio. Publish exclusively with
  // hard-link/COPYFILE_EXCL so concurrent workers cannot race into an
  // overwrite; only verified same-inode case-only renames use fs.rename.
  // Verify file identity right before unlinking source or rolling back dest so
  // a concurrent writer's replacement is never deleted.
  try {
    const dest = await entryAt(newPath);
    if (dest) {
      if (track.filePath.toLowerCase() !== newPath.toLowerCase()) return "collision";
      const src = await fs.lstat(track.filePath);
      if (!src.ino || src.ino !== dest.ino || src.dev !== dest.dev) return "collision";
      signal?.throwIfAborted();
      await fs.rename(track.filePath, newPath);
    } else {
      const before = await fs.lstat(track.filePath, { bigint: true });
      if (!before.isFile()) return "failed";
      signal?.throwIfAborted();
      await publishExclusive(track.filePath, newPath);
      const published = await fs.lstat(newPath, { bigint: true });
      const current = await fs.lstat(track.filePath, { bigint: true });
      const linked = published.isFile() && published.dev === current.dev && published.ino === current.ino;
      const sameSource =
        current.isFile() &&
        current.dev === before.dev &&
        current.ino === before.ino &&
        current.size === before.size &&
        current.mtimeNs === before.mtimeNs &&
        (linked || (current.ctimeNs === before.ctimeNs && await sameContents(track.filePath, newPath)));
      if (!sameSource) {
        // Source was replaced or modified concurrently: leave both files intact for review.
        return "failed";
      }
      try {
        await fs.unlink(track.filePath);
      } catch {
        // Roll back destination only if it is still the exact file we published.
        const dstNow = await fs.lstat(newPath, { bigint: true }).catch(() => undefined);
        if (
          dstNow?.isFile() &&
          dstNow.dev === published.dev &&
          dstNow.ino === published.ino &&
          dstNow.size === published.size &&
          dstNow.mtimeNs === published.mtimeNs
        ) {
          await fs.unlink(newPath).catch(() => {});
        }
        return "failed";
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "collision";
    return "failed";
  }
  await library.upsert({ ...track, title, filePath: newPath });
  return "renamed";
}

/**
 * Rename a playlist by renaming its folder(s) on disk in one move each (no
 * per-file shuffling, no leftover empty folder), then re-point every track.
 * Folders are the organizing truth, so the next reconcile agrees with us.
 */
export async function renamePlaylist(
  library: UpsertsTracks,
  tracks: Track[],
  newName: string,
): Promise<RenameResult> {
  const name = newName.trim();
  if (!name || tracks.length === 0) return "noop";
  const folder = sanitizeName(name);

  // A set normally lives in one folder, but grouping tolerates strays; move
  // each distinct parent. Refuse the whole rename if any target already
  // exists: merging into another playlist's folder invites dedupe deletions.
  const dirs = [...new Set(tracks.map((t) => path.dirname(t.filePath)))];
  const moves: Array<{ from: string; to: string }> = [];
  for (const dir of dirs) {
    const to = path.join(path.dirname(dir), folder);
    if (to === dir) continue;
    try {
      if (await collision(dir, to)) return "collision";
    } catch {
      return "failed";
    }
    moves.push({ from: dir, to });
  }

  try {
    for (const m of moves) await fs.rename(m.from, m.to);
  } catch {
    // A partial move heals on the next reconcile: basenames are untouched, so
    // relink re-finds every file wherever it landed.
    return "failed";
  }

  const dest = new Map(moves.map((m) => [m.from, m.to]));
  await library.upsertMany(
    tracks.map((t) => {
      const dir = path.dirname(t.filePath);
      const moved = dest.get(dir);
      return {
        ...t,
        playlist: name,
        filePath: moved ? path.join(moved, path.basename(t.filePath)) : t.filePath,
      };
    }),
  );
  return moves.length > 0 || tracks.some((t) => t.playlist !== name)
    ? "renamed"
    : "noop";
}
