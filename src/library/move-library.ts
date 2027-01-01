import { randomUUID } from "node:crypto";
import { entryAt } from "./file-safety";
import { constants, promises as fs, realpathSync, type Stats } from "node:fs";
import path from "node:path";
import type { Track } from "./types";
import { isValidStageName, withStageLock, recordStageFileMerge, recordStageMove, type StageFileTransfer } from "../ytdlp/stage";

export interface MoveProgress {
  movedFiles: number;
  totalFiles: number;
}

type FileIdentity = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs">;

function identity({ dev, ino, size, mtimeMs }: Stats): FileIdentity {
  return { dev, ino, size, mtimeMs };
}

function matches(current: Stats | undefined, expected: FileIdentity): boolean {
  return current?.dev === expected.dev && current.ino === expected.ino &&
    current.size === expected.size && current.mtimeMs === expected.mtimeMs;
}

export interface MoveResult {
  movedFiles: number;
  totalFiles: number;
  /** Successful regular-file transfers, keyed by normalized source path. */
  movedPaths: ReadonlyMap<string, string>;
  /** Identity of each published file at its destination, before the index update. */
  published?: ReadonlyMap<string, FileIdentity>;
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
async function countFiles(p: string, files: Map<string, FileIdentity>): Promise<number> {
  const stat = await fs.lstat(p);
  if (stat.isFile()) files.set(p, identity(stat));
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
  const published = new Map<string, FileIdentity>();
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
    entries = (await fs.readdir(oldRoot, { withFileTypes: true }))
      .filter(e => !(e.name.endsWith(".lock") && isValidStageName(e.name.slice(0, -5))));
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
  const trees = new Map<string, { count: number; files: Map<string, FileIdentity> }>();
  const pending = new Set(opts.indexedTracks?.filter(t => isWithin(oldRoot, t.filePath))
    .map(t => path.resolve(t.filePath)));
  for (const e of entries) {
    const files = new Map<string, FileIdentity>();
    const count = await countFiles(path.join(oldRoot, e.name), files).catch(() => 0);
    trees.set(e.name, { count, files });
    for (const file of files.keys()) pending.delete(path.resolve(file));
    result.totalFiles += count;
  }
  // Only accept a case variant if the volume itself resolves it to an
  // observed file. A case-sensitive Mac volume can hold both A.mp3 and a.mp3.
  const aliases = new Map<string, string>();
  if (foldsCase && pending.size) {
    const observed = new Set(Array.from(trees.values()).flatMap(tree => [...tree.files.keys()]));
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

  async function unchanged(file: string, expected: Stats): Promise<boolean> {
    const current = await entryAt(file);
    return matches(current, expected) && current?.isFile() === expected.isFile();
  }

  /** Copy+delete one file or dir, recursing; the slow but universal path. */
  async function moveTree(
    src: string, dst: string, originals: ReadonlyMap<string, FileIdentity>, transfers?: StageFileTransfer[],
  ): Promise<void> {
    let stat, existing;
    try {
      stat = await fs.lstat(src);
      const original = originals.get(src);
      if (original && (!stat.isFile() || !matches(stat, original))) {
        result.failures.push(src);
        return;
      }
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
        await moveTree(path.join(src, name), path.join(dst, name), originals, transfers);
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
      const copied = await fs.lstat(output);
      if (existing) {
        try {
          if (!await unchanged(src, stat) || !await unchanged(dst, existing)) {
            throw new Error("File changed during copy");
          }
          await fs.rename(output, dst);
        } catch (error) {
          if (await unchanged(output, copied)) await fs.unlink(output);
          throw error;
        }
      }
      result.movedFiles++;
      tick();
      if (!await unchanged(dst, copied) || !await unchanged(src, stat)) {
        result.failures.push(src);
        return;
      }
      await fs.unlink(src);
      if (stat.isFile()) {
        const srcPath = path.resolve(src);
        movedPaths.set(srcPath, dst);
        published.set(dst, identity(copied));
        transfers?.push({
          srcPath, srcDev: stat.dev, srcIno: stat.ino, srcSize: stat.size, srcMtimeMs: stat.mtimeMs,
          path: dst, dev: copied.dev, ino: copied.ino, size: copied.size, mtimeMs: copied.mtimeMs,
        });
      }
    } catch {
      result.failures.push(src);
    }
  }

  for (const e of entries) {
    const src = path.join(oldRoot, e.name);
    const dst = path.join(newRoot, e.name);
    const stage = e.isDirectory() && isValidStageName(e.name);
    const moveEntry = async () => {
      const before = stage ? await entryAt(src) : undefined;
      if (stage && !before?.isDirectory()) {
        // A writer may have completed while we waited for the lock.
        if (before) result.failures.push(src);
        return;
      }
      const existing = await entryAt(dst);
      if (e.isDirectory() && !existing) {
        // A successful whole-directory rename preserves every file identity.
        const renamed = await rename(src, dst).then(() => true, () => false);
        if (renamed) {
          if (before) {
            recordStageMove(src, dst, {
              oldDev: before.dev, oldIno: before.ino, newDev: before.dev, newIno: before.ino,
            });
          }
          const tree = trees.get(e.name)!;
          for (const [file, original] of tree.files) {
            const target = path.join(dst, path.relative(src, file));
            movedPaths.set(path.resolve(file), target);
            published.set(target, original);
          }
          result.movedFiles += tree.count;
          tick();
          return;
        }
      }
      const transfers: StageFileTransfer[] = [];
      await moveTree(src, dst, trees.get(e.name)!.files, stage ? transfers : undefined);
      if (!before || !transfers.length) return;
      const after = await fs.lstat(dst);
      const meta = { oldDev: before.dev, oldIno: before.ino, newDev: after.dev, newIno: after.ino };
      if (!existing && !(await entryAt(src))) {
        recordStageMove(src, dst, { ...meta, copiedFiles: transfers });
      } else {
        recordStageFileMerge(src, dst, transfers, meta);
      }
    };
    try {
      if (!stage) await moveEntry();
      else {
        // Acquire both locks in the same order for moves in either direction.
        const key = (dir: string) => path.resolve(dir).normalize().toLowerCase();
        const [first, second] = key(src) < key(dst) ? [src, dst] : [dst, src];
        if (key(first) === key(second)) result.failures.push(src);
        else await withStageLock(first, () => withStageLock(second, moveEntry));
      }
    } catch {
      result.failures.push(src);
    }
  }

  if (published.size) result.published = published;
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
    const expected = candidate && result.published?.get(candidate);
    if (!candidate || !expected) continue;
    try {
      if (await entryAt(t.filePath)) continue;
      const current = await entryAt(candidate);
      if (!current?.isFile() || !matches(current, expected)) continue;
    } catch {
      continue;
    }
    changed.push({ ...t, filePath: candidate });
  }
  return changed;
}
