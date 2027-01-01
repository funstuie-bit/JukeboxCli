import { randomUUID } from "node:crypto";
import { entryAt } from "./file-safety";
import { constants, promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import type { Track } from "./types";
import { isValidStageName, recordStageFileMerge, recordStageMove, type StageFileTransfer } from "../ytdlp/stage";

export interface MoveProgress {
  movedFiles: number;
  totalFiles: number;
}

export interface MoveResult {
  movedFiles: number;
  totalFiles: number;
  /** Successful regular-file transfers, keyed by normalized source path. */
  movedPaths: ReadonlyMap<string, string>;
  /** Paths that could not be moved; they stay behind in the old folder. */
  failures: string[];
}

export interface MoveOptions {
  /** Explicit user consent to replace conflicting files. */
  overwrite?: boolean;
  /** Refuse to switch roots when indexed files are unavailable. */
  indexedTracks?: readonly Track[];
  /** Runs once after source checks, before moving the first entry. */
  onReady?: () => void;
  onProgress?: (p: MoveProgress) => void;
  /** Injectable so tests can force the cross-device (EXDEV) fallback. */
  rename?: (from: string, to: string) => Promise<void>;
}

// APFS defaults to case-insensitive like NTFS, but node's path.relative
// folds case only on win32, so darwin must fold here too. False-rejecting a
// rare case-sensitive mac volume is safer than letting a same-folder-in-
// another-case move recurse into its own destination.
const foldsCase =
  process.platform === "win32" || process.platform === "darwin";

function foldPath(p: string): string {
  return foldsCase ? p.toLowerCase() : p;
}

/** True when the two resolved paths name the same location. */
export function samePath(a: string, b: string): boolean {
  return path.relative(foldPath(a), foldPath(b)) === "";
}

/** True when `child` sits at or under `parent`. */
function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(foldPath(parent), foldPath(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// Resolve symlinked ancestors even before Settings creates the new folder.
function physicalPath(file: string): string {
  try {
    return realpathSync(file);
  } catch (error) {
    const parent = path.dirname(file);
    if (parent === file || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(physicalPath(parent), path.basename(file));
  }
}

/**
 * Sanity-check a folder move before any disk work. Both paths must already be
 * resolved absolute. Returns a user-facing error line, or null when the pair
 * is safe to move between.
 */
export function validateMoveRoots(
  oldRoot: string,
  newRoot: string,
): string | null {
  const invalid = checkRoots(oldRoot, newRoot);
  if (invalid) return invalid;
  try {
    return checkRoots(physicalPath(oldRoot), physicalPath(newRoot));
  } catch {
    return "Can't verify the music folders";
  }
}

function checkRoots(oldRoot: string, newRoot: string): string | null {
  if (samePath(oldRoot, newRoot)) {
    return "That's already the music folder";
  }
  if (isWithin(oldRoot, newRoot)) {
    return "The new folder can't be inside the current one";
  }
  if (isWithin(newRoot, oldRoot)) {
    return "The new folder can't contain the current one";
  }
  return null;
}

/** Count the files under `p` (a file counts as 1, dirs recurse). */
async function countFiles(p: string, files: string[]): Promise<number> {
  const stat = await fs.lstat(p);
  if (stat.isFile()) files.push(p);
  if (!stat.isDirectory()) return 1;
  const entries = await fs.readdir(p, { withFileTypes: true });
  let n = 0;
  for (const e of entries) n += await countFiles(path.join(p, e.name), files);
  return n;
}

/**
 * Move every entry of `oldRoot` into `newRoot`, then remove `oldRoot` if it
 * emptied. Each top-level entry first tries a plain rename (instant on the
 * same volume); any rename failure (EXDEV across drives, ENOTEMPTY/EPERM when
 * the target already exists) falls back to a per-file copy+delete so the move
 * still works across devices and merges into non-empty folders. Conflicts
 * stay in place unless replacement was explicitly selected. Per-file errors are
 * collected in `failures` and never abort the rest of the move.
 */
export async function moveLibraryDir(
  oldRoot: string,
  newRoot: string,
  opts: MoveOptions = {},
): Promise<MoveResult> {
  const rename = opts.rename ?? ((from: string, to: string) => fs.rename(from, to));
  const movedPaths = new Map<string, string>();
  const movedSourceStats = new Map<string, { dev: number; ino: number; size: number; mtimeMs: number }>();
  const result: MoveResult = { movedFiles: 0, totalFiles: 0, movedPaths, failures: [] };
  const tick = (): void =>
    opts.onProgress?.({
      movedFiles: result.movedFiles,
      totalFiles: result.totalFiles,
    });

  const invalid = validateMoveRoots(oldRoot, newRoot);
  if (invalid) throw new Error(invalid);
  await fs.mkdir(newRoot, { recursive: true });
  let entries;
  try {
    entries = await fs.readdir(oldRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !opts.indexedTracks?.length) {
      opts.onReady?.(); // First use, before any music has been saved.
    } else {
      result.failures.push(oldRoot);
    }
    return result;
  }

  // Snapshot actual regular files for whole-directory renames. Destination
  // existence alone cannot distinguish our moves from unrelated recordings.
  const trees = new Map<string, { count: number; files: string[] }>();
  const pending = new Set(opts.indexedTracks?.filter(t => isWithin(oldRoot, t.filePath))
    .map(t => path.resolve(t.filePath)));
  for (const e of entries) {
    const files: string[] = [];
    const count = await countFiles(path.join(oldRoot, e.name), files).catch(() => 0);
    trees.set(e.name, { count, files });
    for (const file of files) pending.delete(path.resolve(file));
    result.totalFiles += count;
  }
  // Only accept a case variant if the volume itself resolves it to an
  // observed file. A case-sensitive Mac volume can hold both A.mp3 and a.mp3.
  const aliases = new Map<string, string>();
  if (foldsCase && pending.size) {
    const observed = new Set(Array.from(trees.values()).flatMap(tree => tree.files));
    const root = await fs.realpath(oldRoot);
    for (const file of pending) {
      const resolved = await fs.realpath(file).catch(() => null);
      if (!resolved) break;
      const source = path.join(oldRoot, path.relative(root, resolved));
      if (!observed.has(source) || !samePath(file, source)) break;
      aliases.set(file, path.resolve(source));
      pending.delete(file);
    }
  }
  // Even an empty, readable mount point can mean the volume is offline.
  // Switching roots would let the next scan relink missing songs by name.
  if (pending.size) {
    result.failures.push(oldRoot);
    return result;
  }
  opts.onReady?.();
  tick();

  /** Copy+delete one file or dir, recursing; the slow but universal path. */
  async function moveTree(src: string, dst: string): Promise<void> {
    let stat, existing;
    try {
      stat = await fs.lstat(src);
      existing = await entryAt(dst);
      if (existing && (stat.isDirectory() ? !existing.isDirectory() :
          !opts.overwrite || !existing.isFile())) {
        result.failures.push(src);
        return;
      }
    } catch {
      result.failures.push(src);
      return;
    }
    if (stat.isDirectory()) {
      // Snapshot the source BEFORE creating the destination: if the two ever
      // alias (case-insensitive volumes), the snapshot must not contain the
      // fresh destination or the recursion would never bottom out.
      const kids = await fs.readdir(src).catch(() => null);
      if (kids === null) {
        result.failures.push(src);
        return;
      }
      try {
        await fs.mkdir(dst, { recursive: true });
      } catch {
        result.failures.push(src);
        return;
      }
      for (const name of kids) {
        await moveTree(path.join(src, name), path.join(dst, name));
      }
      await fs.rmdir(src).catch(() => {}); // only removes if emptied
      return;
    }
    try {
      // Stage replacements beside the target. Never copy through a link
      // or truncate the existing file on a failed cross-device copy.
      const output = existing ? `${dst}.${randomUUID()}.tmp` : dst;
      if (stat.isSymbolicLink()) await fs.symlink(await fs.readlink(src), output);
      else if (stat.isFile()) await fs.copyFile(src, output, constants.COPYFILE_EXCL);
      else throw new Error("Unsupported file type");
      if (existing) {
        try {
          await fs.rename(output, dst);
        } finally {
          await fs.rm(output, { force: true });
        }
      }
    } catch {
      result.failures.push(src);
      return;
    }
    result.movedFiles++;
    tick();
    // The copy landed; a stuck source file is a leftover, not a lost move.
    try {
      await fs.rm(src);
      if (stat.isFile()) {
        const resolvedSrc = path.resolve(src);
        movedPaths.set(resolvedSrc, dst);
        movedSourceStats.set(resolvedSrc, {
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    } catch {
      result.failures.push(src);
    }
  }

  for (const e of entries) {
    const src = path.join(oldRoot, e.name);
    const dst = path.join(newRoot, e.name);
    const isStageDir = e.isDirectory() && isValidStageName(e.name);
    const movedBefore = result.movedFiles;
    const srcStat = isStageDir ? await fs.lstat(src).catch(() => undefined) : undefined;
    const dstExisted = Boolean(await entryAt(dst));
    const collectStageTransfers = async (): Promise<StageFileTransfer[]> => {
      const transfers: StageFileTransfer[] = [];
      for (const [movedSrc, movedDst] of movedPaths) {
        if (!isWithin(src, movedSrc) || !isWithin(dst, movedDst)) continue;
        const st = await fs.lstat(movedDst).catch(() => undefined);
        const srcInfo = movedSourceStats.get(movedSrc);
        if (st?.isFile()) {
          transfers.push({
            srcPath: movedSrc,
            ...(srcInfo
              ? {
                  srcDev: srcInfo.dev,
                  srcIno: srcInfo.ino,
                  srcSize: srcInfo.size,
                  srcMtimeMs: srcInfo.mtimeMs,
                }
              : {}),
            path: movedDst,
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        }
      }
      return transfers;
    };
    const recordStageOutcome = async (): Promise<void> => {
      if (!isStageDir || result.movedFiles <= movedBefore) return;
      if (!dstExisted && !(await entryAt(src))) {
        const dstStat = await fs.lstat(dst).catch(() => undefined);
        const copiedFiles = await collectStageTransfers();
        recordStageMove(src, dst, {
          ...(srcStat ? { oldDev: srcStat.dev, oldIno: srcStat.ino } : {}),
          ...(dstStat ? { newDev: dstStat.dev, newIno: dstStat.ino } : {}),
          ...(copiedFiles.length ? { copiedFiles } : {}),
        });
        return;
      }
      // Destination stage directory already existed (or conflicts remained in src):
      // record ONLY the exact files moved by this operation (with verified file
      // identities) so unrelated or replaced partials in dst are never touched.
      const mergedDstFiles = await collectStageTransfers();
      if (mergedDstFiles.length > 0) {
        recordStageFileMerge(src, dst, mergedDstFiles);
      }
    };
    try {
      // Only rename a new directory wholesale. Individual files use
      // exclusive creation, even if another process races the move.
      if (!e.isDirectory() || dstExisted) {
        await moveTree(src, dst);
        await recordStageOutcome();
        continue;
      }
      await rename(src, dst);
      if (isStageDir) {
        const dstStat = await fs.lstat(dst).catch(() => undefined);
        recordStageMove(src, dst, {
          ...(srcStat ? { oldDev: srcStat.dev, oldIno: srcStat.ino } : {}),
          ...(dstStat ? { newDev: dstStat.dev, newIno: dstStat.ino } : {}),
        });
      }
      const tree = trees.get(e.name)!;
      for (const file of tree.files) {
        movedPaths.set(path.resolve(file), path.join(dst, path.relative(src, file)));
      }
      result.movedFiles += tree.count;
      tick();
    } catch {
      await moveTree(src, dst);
      await recordStageOutcome();
    }
  }

  for (const [alias, source] of aliases) {
    const moved = movedPaths.get(source);
    if (moved) movedPaths.set(alias, moved);
  }
  await fs.rmdir(oldRoot).catch(() => {}); // only removes if emptied
  return result;
}

/** Only retarget files confirmed by this move, never skipped collisions. */
export async function retargetTracks(
  tracks: readonly Track[],
  result: MoveResult,
): Promise<Track[]> {
  const changed: Track[] = [];
  for (const t of tracks) {
    const candidate = result.movedPaths.get(path.resolve(t.filePath));
    if (!candidate) continue;
    try {
      if (await entryAt(t.filePath) || !(await entryAt(candidate))?.isFile()) continue;
    } catch {
      continue;
    }
    changed.push({ ...t, filePath: candidate });
  }
  return changed;
}
