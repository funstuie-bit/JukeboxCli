import { promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import type { Library } from "./library";
import { PathClaimIndex, sameContents } from "./file-safety";
import { localTrackId, type Track } from "./types";
import {
  fileExists,
  fileSizeOf,
  findDuplicates,
  indexAudioByBasename,
  ownerFolderOf,
  playlistFromPath,
  titleFromFilename,
} from "./drift";
import { sanitizeName } from "../ytdlp/args";

export interface ReconcileResult {
  /** Dead index entries removed (file was gone from disk). */
  prunedMissing: number;
  /** Duplicate entries removed (same song saved more than once). */
  mergedDuplicates: number;
  /** Redundant audio files deleted from disk. */
  deletedFiles: number;
  /** Entries whose moved/reorganized file was re-found and re-linked. */
  relinked: number;
  /** Hand-added audio files adopted into the library as "local" tracks. */
  adopted: number;
  /** Ownerless tracks that inherited the owner of the folder they sit in. */
  healedOwners: number;
}

// An unmounted volume may expose an empty, readable mount point. Never
// infer that the entire collection was removed from an empty listing. For
// a single loose file, remember a positive observation so we can recognise
// its deletion from the same directory later in this process.
const lastSingle = new WeakMap<Library, { file: string; root: BigIntStats }>();

async function confirmSingleDeletion(
  library: Library,
  dir: string,
  file: string,
): Promise<boolean> {
  const seen = lastSingle.get(library);
  if (!seen || seen.file !== file || path.dirname(file) !== path.resolve(dir)) return false;
  const root = await fs.stat(dir, { bigint: true });
  return root.dev === seen.root.dev && root.ino === seen.root.ino &&
    root.mtimeNs > seen.root.mtimeNs;
}

/**
 * Silent library hygiene: drop entries whose audio file is gone, collapse
 * duplicate songs down to a single copy (deleting the redundant files),
 * adopt audio the user added by hand, and heal owner drift so a folder never
 * splits into look-alike playlists. Mutates the library in place; never
 * touches the network.
 */
export async function reconcileLibrary(
  library: Library,
  existsCache = new Map<string, boolean>(),
  libraryDir?: string,
  signal?: AbortSignal,
): Promise<ReconcileResult> {
  let prunedMissing = 0;
  let mergedDuplicates = 0;
  let deletedFiles = 0;
  let relinked = 0;
  let adopted = 0;
  let healedOwners = 0;

  const result = (): ReconcileResult => ({
    prunedMissing, mergedDuplicates, deletedFiles, relinked, adopted, healedOwners,
  });

  if (signal?.aborted) return result();
  // A successful walk already proves the exact paths of regular audio files.
  // Never infer absence from the listing: symlinks, other extensions, case
  // differences and paths outside libraryDir still need an explicit check.
  const version = library.getVersion();
  let byBasename: Map<string, string[]> | undefined;
  if (libraryDir) {
    try {
      byBasename = await indexAudioByBasename(libraryDir, { requireComplete: true });
    } catch {
      return result(); // unavailable root or incomplete subtree, retry next scan
    }
    const tracks = library.all();
    const single = tracks.length === 1 ? tracks[0]!.filePath : undefined;
    if (byBasename.size > 0) {
      lastSingle.delete(library);
      if (single && path.dirname(single) === path.resolve(libraryDir) &&
          byBasename.get(path.basename(single))?.includes(single)) {
        const root = await fs.stat(libraryDir, { bigint: true }).catch(() => undefined);
        if (root) lastSingle.set(library, { file: single, root });
      }
    } else if (tracks.length && (!single ||
        !(await confirmSingleDeletion(library, libraryDir, single).catch(() => false)))) {
      return result();
    }
    for (const paths of byBasename.values()) {
      for (const p of paths) existsCache.set(p, true);
    }
  }

  // Ignore cached negatives: migration cannot tell a missing file from a
  // transient I/O error. Only a confirmed absence can trigger a move or prune.
  const missing: Track[] = [];
  for (const t of library.all()) {
    if (signal?.aborted) return result();
    if (existsCache.get(t.filePath)) continue;
    try {
      await fs.access(t.filePath);
      existsCache.set(t.filePath, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return result();
      missing.push(t);
    }
  }
  if (signal?.aborted) return result();
  // A disappearing mount can also return ENOENT for every path.
  if (missing.length && libraryDir && !(await fileExists(libraryDir))) return result();
  if (signal?.aborted) return result();
  // A download or library move may have changed the claims during the walk.
  if (library.getVersion() !== version) return result();
  if (missing.length > 0 && libraryDir && byBasename) {
    const missingIds = new Set(missing.map((t) => t.id));
    // Files a present track already points at are off-limits, and each found
    // file is claimed once so two drifted entries never grab the same path.
    const claimed = new Set(
      library
        .all()
        .filter((t) => !missingIds.has(t.id))
        .map((t) => t.filePath),
    );
    const relink = async (t: Track, next: string): Promise<void> => {
      // Merge onto the live entry so a concurrent download upsert isn't clobbered.
      const live = library.get(t.id);
      if (live !== t) return;
      // Folders are the organizing truth: a re-found file takes its new parent
      // folder as its playlist, so renaming a playlist folder or moving songs
      // between folders in a file manager is what re-sorts them in the app.
      await library.upsert({
        ...live,
        filePath: next,
        // A name or size can recover playback, never prove ownership.
        preserveOriginal: true,
        pendingOwnerMove: undefined,
        playlist: playlistFromPath(next, libraryDir, live.owner),
      });
      existsCache.set(t.filePath, false);
      existsCache.set(next, true);
      claimed.add(next);
      relinked++;
    };

    // A match must be unique in both directions. A single orphan for
    // two lost entries is just as ambiguous as two orphans for one entry.
    const uniqueMatches = async <K>(
      tracks: Track[], key: (t: Track) => K, files: Map<K, string[]>,
    ): Promise<Track[]> => {
      const counts = new Map<K, number>();
      for (const t of tracks) counts.set(key(t), (counts.get(key(t)) ?? 0) + 1);
      const unmatched: Track[] = [];
      for (const t of tracks) {
        const k = key(t);
        const candidates = counts.get(k) === 1 ? files.get(k)?.filter(p => !claimed.has(p)) : undefined;
        if (candidates?.length === 1) await relink(t, candidates[0]!);
        else unmatched.push(t);
      }
      return unmatched;
    };
    // A conflicting recorded size rules out a basename match. Keep the
    // track eligible for the rename pass if its actual file moved elsewhere.
    const compatible = new Map(byBasename);
    const beforeChecks = library.getVersion();
    for (const t of missing) {
      if (t.fileSize === undefined) continue;
      const name = path.basename(t.filePath);
      const candidates = compatible.get(name)?.filter(p => !claimed.has(p));
      if (candidates?.length !== 1) continue;
      const size = await fileSizeOf(candidates[0]!);
      if (size === undefined) return result();
      if (size !== t.fileSize) compatible.delete(name);
    }
    if (library.getVersion() !== beforeChecks) return result();
    const stillMissing = await uniqueMatches(missing, t => path.basename(t.filePath), compatible);

    // Pass 2 — same content size: a rename (possibly + move). Only the
    // unclaimed "orphan" files are stat'd, and only when an entry with a
    // recorded size is actually still missing, so the common case stays free.
    const renameable = stillMissing.filter(
      (t) => typeof t.fileSize === "number",
    );
    if (renameable.length > 0) {
      const beforeStats = library.getVersion();
      const bySize = new Map<number, string[]>();
      for (const p of [...byBasename.values()].flat()) {
        if (claimed.has(p)) continue;
        const size = await fileSizeOf(p);
        if (size === undefined) return result();
        const arr = bySize.get(size);
        if (arr) arr.push(p);
        else bySize.set(size, [p]);
      }
      if (library.getVersion() !== beforeStats) return result();
      await uniqueMatches(renameable, t => t.fileSize!, bySize);
    }
  }

  // 1) Prune entries whose file is still gone after the re-link pass.
  if (signal?.aborted) return result();
  for (const t of missing) {
    if (signal?.aborted) return result();
    if (library.get(t.id) === t) {
      await library.remove(t.id);
      prunedMissing++;
    }
  }
  if (signal?.aborted) return result();

  // 2) Collapse duplicate songs among the survivors (all still on disk).
  //    Hand-added files never take part: the app manages what it downloaded,
  //    but it must never delete a file the user put there themselves.
  // Retain local ownership evidence when removing a shadow row. Use one
  // snapshot for all lookups, including aliases of non-local, protected rows.
  let claimsVersion = library.getVersion();
  const rows = library.all();
  const claims = new PathClaimIndex(rows, { requirePresent: true });
  if (claims.hasLocalRows) {
    const shared: Track[] = [];
    for (const t of rows) {
      if (t.source === "local" || t.preserveOriginal) continue;
      const claim = await claims.inspect(t);
      if (signal?.aborted || library.getVersion() !== claimsVersion) return result();
      if (claim.sharedWithLocal) shared.push({ ...t, preserveOriginal: true });
    }
    if (shared.length) {
      await library.upsertMany(shared);
      claimsVersion++;
      if (library.getVersion() !== claimsVersion) return result();
    }
  }
  const groups = findDuplicates(library.all().filter(
    t => t.source !== "local" && !t.preserveOriginal && !t.pendingOwnerMove,
  ));
  const candidates: { kept: Track; dup: Track; sameAsKept: boolean }[] = [];
  for (const group of groups) {
    const sorted = [...group.tracks].sort((a, b) =>
      a.addedAt.localeCompare(b.addedAt),
    );
    const kept = sorted[0]!;
    const keptPath = kept.filePath;
    for (const dup of sorted.slice(1)) {
      // A cached directory listing can age. Recheck the survivor before
      // removing anything, and never overwrite a concurrent replacement.
      if (signal?.aborted || library.getVersion() !== claimsVersion) return result();
      if (!(await fileExists(keptPath)) || library.get(kept.id) !== kept) return result();
      if (library.get(dup.id) !== dup) continue;
      // Don't delete a file the kept copy also points to. Windows paths are
      // case-insensitive, so two case-variant strings can name that one file;
      // string equality alone would delete the song both entries share.
      const sameAsKept =
        process.platform === "win32"
          ? dup.filePath.toLowerCase() === keptPath.toLowerCase()
          : dup.filePath === keptPath;
      // Listing hits are only for discovery. Recheck both filesystem objects
      // before unlinking, including aliases on case-insensitive volumes.
      if (!sameAsKept) {
        const claim = await claims.inspect(dup, { checkAllRealpaths: true });
        if (claim.protectedOrShared) continue;
      }
      if (byBasename && !byBasename.get(path.basename(dup.filePath))?.includes(dup.filePath)) continue;
      try {
        const survivor = sameAsKept ? await fs.lstat(keptPath) : claims.initialDownload(kept);
        const candidate = sameAsKept ? survivor : claims.initialDownload(dup);
        if (signal?.aborted || library.getVersion() !== claimsVersion) return result();
        if (!survivor?.isFile() || !candidate?.isFile() || !survivor.size ||
            (kept.fileSize !== undefined && kept.fileSize !== survivor.size) ||
            (dup.fileSize !== undefined && dup.fileSize !== candidate.size) ||
            (!sameAsKept && survivor.dev === candidate.dev && survivor.ino === candidate.ino)) continue;
        if (!sameAsKept && !(await sameContents(keptPath, dup.filePath, signal))) continue;
        candidates.push({ kept, dup, sameAsKept });
      } catch {
        return result();
      }
    }
  }

  // Comparing large files can take time. Refresh aliases once for the batch,
  // then check both file identities immediately before each deletion.
  if (candidates.some(c => !c.sameAsKept) && await claims.refreshAllDynamic()) return result();
  for (const { kept, dup, sameAsKept } of candidates) {
    if (signal?.aborted || library.getVersion() !== claimsVersion) return result();
    if (!sameAsKept) {
      const claim = await claims.inspect(dup, { checkAllRealpaths: true });
      if (claim.protectedOrShared) continue;
      try {
        const current = await Promise.all([fs.lstat(kept.filePath), fs.lstat(dup.filePath)]);
        if (signal?.aborted || library.getVersion() !== claimsVersion) return result();
        // Equal bytes do not prove ownership of a replacement on later scans.
        const changed = [kept, dup].filter((t, i) => {
          const prior = claims.initialDownload(t);
          const now = current[i]!;
          return !prior || prior.dev !== now.dev || prior.ino !== now.ino ||
            prior.size !== now.size || prior.ctimeMs !== now.ctimeMs;
        });
        if (changed.length) {
          await library.upsertMany(changed.map(t => ({ ...t, preserveOriginal: true })));
          return result();
        }
        await fs.unlink(dup.filePath);
        existsCache.set(dup.filePath, false);
        deletedFiles++;
      } catch {
        return result(); // leave both entries intact on storage failure
      }
    }
    if (library.get(dup.id) !== dup) return result();
    await library.remove(dup.id);
    mergedDuplicates++;
    claimsVersion++;
    if (library.getVersion() !== claimsVersion) return result();
  }

  // 3) Adopt hand-added audio: any file in the library folder that no entry
  //    claims becomes a "local" track, titled from its filename and grouped by
  //    its folder, so music imported outside the downloader still renders.
  if (libraryDir && byBasename) {
    // A download that lands on a path an adopted track already holds (e.g. the
    // song was imported by hand first) wins: the richer entry keeps the file
    // and the local shadow goes, so the two never coexist.
    const downloadPaths = new Set(
      library
        .all()
        .filter((t) => t.source !== "local" && t.preserveOriginal)
        .map((t) => t.filePath),
    );
    for (const t of library.all()) {
      if (t.source === "local" && downloadPaths.has(t.filePath)) {
        await library.remove(t.id);
      }
    }

    const claimed = new Set(library.all().map((t) => t.filePath));
    const beforeAdoptions = library.getVersion();
    const adoptions: Track[] = [];
    const reserved = new Set<string>();
    for (const paths of byBasename.values()) {
      for (const p of paths) {
        if (claimed.has(p)) continue;
        // The stat doubles as the existence check: the walk predates this
        // run's prune/dedupe deletions, so a listed file may be gone by now.
        let stat;
        try {
          stat = await fs.stat(p);
        } catch {
          continue;
        }
        const rel = path.relative(libraryDir, p);
        const id = localTrackId(rel, key => reserved.has(key) || !!library.get(key));
        reserved.add(id);
        adoptions.push({
          id,
          source: "local",
          sourceTrackId: rel,
          ...titleFromFilename(path.basename(p)),
          filePath: p,
          fileSize: stat.size,
          playlist: playlistFromPath(p, libraryDir),
          addedAt: stat.mtime.toISOString(),
        });
        existsCache.set(p, true);
      }
    }
    if (signal?.aborted || library.getVersion() !== beforeAdoptions) return result();
    if (adoptions.length > 0) {
      await library.upsertMany(adoptions);
      adopted = adoptions.length;
    }
  }

  // 4) Heal owner drift: the download layout files every owned track under
  //    <Source>/<owner>/…, so a folder's rightful owner is the sibling owner
  //    whose handle names that very folder. Ownerless neighbors (adoptions,
  //    cross-source strays) inherit it; a track owned by someone else just
  //    visiting the folder neither heals nor blocks. Without this, dedupe
  //    scopes the strays globally and metadata grouping splits the folder
  //    into look-alike playlists. The playlist re-derives with the owner so
  //    the owner segment of the path stops reading as a playlist name.
  if (libraryDir) {
    const byDir = new Map<string, Track[]>();
    for (const t of library.all()) {
      // Case-folded: Windows paths are case-insensitive, and on other OSes a
      // false merge is harmless (an ambiguous group simply never heals).
      const dir = path.dirname(t.filePath).toLowerCase();
      const arr = byDir.get(dir);
      if (arr) arr.push(t);
      else byDir.set(dir, [t]);
    }
    const heals: Track[] = [];
    for (const members of byDir.values()) {
      if (members.every((t) => t.owner)) continue;
      const folder = ownerFolderOf(members[0]!.filePath, libraryDir);
      if (!folder) continue;
      const owners = new Set(
        members
          .map((t) => t.owner)
          .filter((o): o is string => Boolean(o))
          .filter((o) => sanitizeName(o).toLowerCase() === folder.toLowerCase()),
      );
      if (owners.size !== 1) continue;
      const [owner] = owners;
      for (const t of members) {
        if (t.owner) continue;
        heals.push({
          ...t,
          owner,
          playlist: playlistFromPath(t.filePath, libraryDir, owner),
        });
      }
    }
    if (heals.length > 0) {
      await library.upsertMany(heals);
      healedOwners = heals.length;
    }
  }

  // Record file sizes for present tracks so a future rename can be matched by
  // content, not name. Stat first (slow), then apply against the live entries in
  // one synchronous pass, so a download upserting the same track mid-stat is
  // never clobbered. One stat per not-yet-recorded track, then none.
  if (libraryDir) {
    const sizes = new Map<Track, number>();
    for (const t of library.all()) {
      if (typeof t.fileSize === "number") continue;
      const size = await fileSizeOf(t.filePath);
      if (size !== undefined) sizes.set(t, size);
    }
    const updates: Track[] = [];
    for (const [track, size] of sizes) {
      const live = library.get(track.id);
      if (live === track && typeof live.fileSize !== "number") {
        updates.push({ ...live, fileSize: size });
      }
    }
    if (updates.length > 0) await library.upsertMany(updates);
  }

  return result();
}
