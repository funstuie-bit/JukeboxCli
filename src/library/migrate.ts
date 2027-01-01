import { promises as fs, type Stats } from "node:fs";
import path from "node:path";
import type { Config } from "../config/config";
import type { Library } from "./library";
import { SOURCE_LABELS, libId, type Track } from "./types";
import { entryAt, PathClaimIndex, publishExclusive, sameContents } from "./file-safety";
import { fileExists } from "./drift";
import { ownerFromHandle } from "../sources/handle";
import { sanitizeName } from "../ytdlp/args";

export interface MigrateResult {
  /** Entries re-keyed to the canonical owner-qualified id (incl. backfills). */
  backfilled: number;
  /** Files relocated into their handle-scoped folder. */
  moved: number;
}

type RealOutcome =
  | { status: "ok"; real: string }
  | { status: "missing" }
  | { status: "error" };

async function resolveRealOutcome(file: string): Promise<RealOutcome> {
  try {
    return { status: "ok", real: (await fs.realpath(file)).normalize().toLowerCase() };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    return { status: "error" };
  }
}

async function sameIndexedFile(a: string, b: string): Promise<"same" | "different" | "uncertain"> {
  if (path.resolve(a).normalize().toLowerCase() === path.resolve(b).normalize().toLowerCase()) return "same";
  const [ra, rb] = await Promise.all([resolveRealOutcome(a), resolveRealOutcome(b)]);
  if (ra.status === "error" || rb.status === "error") return "uncertain";
  if (ra.status === "ok" && rb.status === "ok" && ra.real === rb.real) return "same";
  return "different";
}

function sameRegularFile(a: Stats, b: Stats): boolean {
  return (
    a.isFile() &&
    b.isFile() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs
  );
}

/** Check only components below the configured root, which may itself be
 * an alias. Cache directories for one phase, then recheck after mutations. */
function directoryCheck(root: string) {
  const checked = new Set<string>();
  return async (file: string, allowMissing = false): Promise<boolean> => {
    const relative = path.relative(root, path.dirname(file));
    if (!relative) return true;
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return false;
    let dir = root;
    for (const part of relative.split(path.sep)) {
      dir = path.join(dir, part);
      if (checked.has(dir)) continue;
      const entry = await entryAt(dir);
      if (!entry) return allowMissing;
      // lstat reports links and junctions as non-directories.
      if (!entry.isDirectory()) return false;
      checked.add(dir);
    }
    return true;
  };
}

interface MoveCandidate {
  t: Track;
  owner: string;
  newId: string;
  idChanged: boolean;
  canonical: string;
  srcStatBefore: Stats;
}

interface PublishedMove extends MoveCandidate {
  dstStatAfter: Stats;
  wasHardlink: boolean;
  updated: Track;
  displaced?: Track;
}

/**
 * One-time, idempotent layout migration: tracks downloaded before collections
 * were handle-scoped get their owner backfilled from the configured handle,
 * and their files moved into <lib>/<Source>/<owner>/<Set>/. Runs at boot only
 * (before mpv exists, so no file is ever locked by playback) and converges by
 * path comparison: once everything is canonical, every pass is a no-op. A file
 * that can't move (locked, gone, destination taken, replaced concurrently, or
 * claimed by a local alias) keeps its old path and is retried next boot.
 *
 * Uses a two-phase publish-then-verify-then-unlink flow so:
 *  - Publishing never overwrites an existing destination (`publishExclusive`).
 *  - Every local folder is verified live before ANY source file is unlinked,
 *    in O(F) total directory stat calls instead of O(D × F).
 *  - Concurrent source or destination swaps preserve both files and defer.
 */
export async function migrateOwnerLayout(
  library: Library,
  config: Config,
  existsCache?: Map<string, boolean>,
): Promise<MigrateResult> {
  let backfilled = 0;
  let moved = 0;
  let claimsVersion = library.getVersion();
  let claims = new PathClaimIndex(library.all());
  const currentClaims = (): PathClaimIndex => {
    const version = library.getVersion();
    if (version !== claimsVersion) {
      claims = new PathClaimIndex(library.all());
      claimsVersion = version;
    }
    return claims;
  };

  const backfillOnly = async (
    t: Track,
    owner: string,
    newId: string,
    idChanged: boolean,
    pendingOwnerMove = false,
    preserveOriginal = t.preserveOriginal,
  ): Promise<void> => {
    const live = library.get(t.id);
    if (live !== t) return;
    const displaced = idChanged ? library.get(newId) : undefined;
    let inheritedPreserve = Boolean(preserveOriginal);
    if (!inheritedPreserve && displaced?.preserveOriginal) {
      const identity = await sameIndexedFile(displaced.filePath, t.filePath);
      if (identity === "uncertain") {
        // Cannot verify whether the protected canonical row aliases this file:
        // defer the ID merge so protection is never dropped on EACCES/EIO.
        if (Boolean(t.pendingOwnerMove) !== pendingOwnerMove) {
          const deferred = { ...t, pendingOwnerMove: pendingOwnerMove || undefined };
          await library.upsert(deferred);
          if (claimsVersion === library.getVersion() - 1) {
            claims.replaceTrack(t, deferred);
            claimsVersion = library.getVersion();
          }
        }
        return;
      }
      if (identity === "same") inheritedPreserve = true;
    }
    if (
      idChanged ||
      !t.owner ||
      Boolean(t.pendingOwnerMove) !== pendingOwnerMove ||
      Boolean(t.preserveOriginal) !== inheritedPreserve
    ) {
      const updated = {
        ...t,
        id: newId,
        owner,
        preserveOriginal: inheritedPreserve || undefined,
        pendingOwnerMove: pendingOwnerMove || undefined,
      };
      await library.upsert(updated);
      if (idChanged) {
        await library.remove(t.id);
        backfilled++;
      }
      // Keep the claim index in sync with our own mutation so later tracks
      // do not trigger O(N²) full rebuilds. Rebuild on a canonical ID
      // collision so the displaced row's path claim is never left behind.
      if (displaced) {
        claimsVersion = -1;
      } else if (claimsVersion === library.getVersion() - (idChanged ? 2 : 1)) {
        claims.replaceTrack(t, updated);
        claimsVersion = library.getVersion();
      }
    }
  };

  // Any failure after observing the source can coincide with a replacement,
  // including an unrelated mkdir or alias refresh failure.
  const deferMove = async (c: MoveCandidate): Promise<void> => {
    const current = await fs.lstat(c.t.filePath).catch(() => undefined);
    const changed = !current || !sameRegularFile(c.srcStatBefore, current) ||
      c.srcStatBefore.ctimeMs !== current.ctimeMs;
    await backfillOnly(c.t, c.owner, c.newId, c.idChanged, true, changed);
  };

  const runBatch = async (batchRows: readonly Track[]): Promise<void> => {
    // Phase 1: handle non-moving tracks immediately and collect eligible moves.
    const candidates: MoveCandidate[] = [];
    for (const t of batchRows) {
      // Spotify collections are pasted links, not handles: never owner-scoped.
      // Hand-added local files aren't ours to relocate at all.
      if (t.source === "spotify" || t.source === "local") continue;

      // Only legacy tracks and explicitly pending moves need relocating.
      const needsMove = !t.owner || t.pendingOwnerMove;

      let owner = t.owner;
      if (!owner) {
        const handle =
          t.source === "youtube" ? config.youtubeHandle : config.soundcloudHandle;
        // No handle to attribute the legacy track to, so leave it untouched.
        if (!handle) continue;
        owner = ownerFromHandle(handle);
      }
      const newId = libId(t.source, t.sourceTrackId, owner);
      const idChanged = newId !== t.id;

      // Don't drag an already-migrated track back to the canonical layout: respect
      // wherever the user has since moved it (reconcile re-links moves instead).
      // Reuse the shared claim snapshot for unchanged rows so mixed libraries stay O(N).
      if (!needsMove) {
        let preserve = Boolean(t.preserveOriginal);
        if (!preserve) {
          const idx = currentClaims();
          if (idx.hasLocalRows) {
            const info = await idx.inspect(t);
            if (info.sharedWithLocal) preserve = true;
          }
        }
        await backfillOnly(t, owner, newId, idChanged, false, preserve);
        continue;
      }

      // Only relocate files living inside the current music folder; anything
      // else (changed libraryDir, cross-drive leftovers) gets the owner stamp
      // but stays where it is.
      const rel = path.relative(config.libraryDir, t.filePath);
      const inside = rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);

      const canonical = path.join(
        config.libraryDir,
        SOURCE_LABELS[t.source],
        sanitizeName(owner),
        // "Singles" matches where %(playlist_title|Singles)s placed loose tracks.
        sanitizeName(t.playlist ?? "Singles"),
        path.basename(t.filePath),
      );

      if (!inside || canonical === t.filePath) {
        let preserve = Boolean(t.preserveOriginal);
        if (!preserve) {
          const idx = currentClaims();
          if (idx.hasLocalRows) {
            const info = await idx.inspect(t);
            if (info.sharedWithLocal) preserve = true;
          }
        }
        await backfillOnly(t, owner, newId, idChanged, false, preserve);
        continue;
      }
      if (!(await fileExists(t.filePath, existsCache))) {
        // Dead or unmounted entry; skip realpath scans and let reconcile handle it.
        await backfillOnly(t, owner, newId, idChanged);
        continue;
      }

      const index = currentClaims();
      const initialClaims = await index.inspect(t, { checkAllRealpaths: true });
      if (initialClaims.uncertain) {
        await backfillOnly(t, owner, newId, idChanged, true, t.preserveOriginal);
        continue;
      }
      if (initialClaims.protectedOrShared) {
        await backfillOnly(t, owner, newId, idChanged, false, Boolean(t.preserveOriginal || initialClaims.sharedWithLocal));
        continue;
      }
      const srcStatBefore = index.initialDownload(t);
      if (!srcStatBefore?.isFile()) {
        await backfillOnly(t, owner, newId, idChanged, true);
        continue;
      }
      if (t.fileSize !== undefined && srcStatBefore.size !== t.fileSize) {
        await backfillOnly(t, owner, newId, idChanged, true, true);
        continue;
      }
      candidates.push({ t, owner, newId, idChanged, canonical, srcStatBefore });
    }

    if (candidates.length === 0) return;

    // Phase 2: create unique destination folders once per directory.
    const beforeMkdir = directoryCheck(config.libraryDir);
    const createdDirs = new Set<string>();
    const ready: MoveCandidate[] = [];
    for (const c of candidates) {
      const dir = path.dirname(c.canonical);
      try {
        if (!(await beforeMkdir(c.t.filePath))) {
          await backfillOnly(c.t, c.owner, c.newId, c.idChanged, true, true);
          continue;
        }
        if (!createdDirs.has(dir)) {
          if (!(await beforeMkdir(c.canonical, true))) {
            await deferMove(c);
            continue;
          }
          await fs.mkdir(dir, { recursive: true });
          createdDirs.add(dir);
        }
        ready.push(c);
      } catch {
        await deferMove(c);
      }
    }

    if (ready.length === 0) return;

    // Phase 3: ONE live refresh of all symlinks, errored paths, and regular
    // local files after creating destination folders (catches links newly
    // activated by creating the owner folder).
    const postMkdirUncertain = await currentClaims().refreshAllDynamic();
    if (postMkdirUncertain) {
      for (const c of ready) {
        await deferMove(c);
      }
      return;
    }

    // Phase 4: exclusively publish each verified candidate WITHOUT unlinking any
    // source file yet. Verify source and destination identity immediately after
    // publish so concurrent swaps preserve both files and defer cleanly.
    const beforePublishDirs = directoryCheck(config.libraryDir);
    const published: PublishedMove[] = [];
    for (const c of ready) {
      const liveNow = library.get(c.t.id);
      if (liveNow !== c.t) continue;
      const liveClaims = await currentClaims().inspect(liveNow, { checkAllRealpaths: true });
      if (liveClaims.uncertain) {
        await deferMove(c);
        continue;
      }
      if (liveClaims.protectedOrShared) {
        await backfillOnly(liveNow, c.owner, c.newId, c.idChanged, false, Boolean(liveNow.preserveOriginal || liveClaims.sharedWithLocal));
        continue;
      }
      const preDisplaced = c.idChanged ? library.get(c.newId) : undefined;
      if (preDisplaced?.preserveOriginal && !liveNow.preserveOriginal) {
        const identity = await sameIndexedFile(preDisplaced.filePath, liveNow.filePath);
        if (identity === "uncertain") {
          await deferMove(c);
          continue;
        }
        if (identity === "same") {
          await backfillOnly(liveNow, c.owner, c.newId, c.idChanged, false, true);
          continue;
        }
      }
      try {
        if (!(await beforePublishDirs(c.t.filePath))) {
          await backfillOnly(c.t, c.owner, c.newId, c.idChanged, true, true);
          continue;
        }
        if (!(await beforePublishDirs(c.canonical))) {
          await deferMove(c);
          continue;
        }
        const occupied = await entryAt(c.canonical);
        const { srcStatBefore } = c;
        const beforePublish = await fs.lstat(c.t.filePath);
        if (!sameRegularFile(srcStatBefore, beforePublish) || srcStatBefore.ctimeMs !== beforePublish.ctimeMs) {
          await backfillOnly(c.t, c.owner, c.newId, c.idChanged, true, true);
          continue;
        }
        if (occupied) {
          await backfillOnly(c.t, c.owner, c.newId, c.idChanged, true);
          continue;
        }
        const wasHardlink = (await publishExclusive(c.t.filePath, c.canonical)) === "link";
        const [srcStatAfter, dstStatAfter] = await Promise.all([
          fs.lstat(c.t.filePath).catch(() => undefined),
          fs.lstat(c.canonical).catch(() => undefined),
        ]);
        const intact = Boolean(
          srcStatAfter &&
          dstStatAfter &&
          sameRegularFile(srcStatBefore, srcStatAfter) &&
          (wasHardlink
            ? sameRegularFile(srcStatBefore, dstStatAfter) && srcStatAfter.nlink >= 2
            : dstStatAfter.isFile() &&
              dstStatAfter.size === srcStatBefore.size &&
              (await sameContents(c.t.filePath, c.canonical).catch(() => false))),
        );
        if (!intact || !dstStatAfter) {
          // Either source or destination changed concurrently right after
          // publishExclusive: preserve BOTH files untouched on disk, mark the
          // deferred row protected so a same-size replacement is never wiped,
          // and defer.
          await backfillOnly(c.t, c.owner, c.newId, c.idChanged, true, true);
          continue;
        }

        const displaced = c.idChanged ? library.get(c.newId) : undefined;
        let inheritedPreserve = Boolean(c.t.preserveOriginal);
        if (!inheritedPreserve && displaced?.preserveOriginal) {
          const identity = await sameIndexedFile(displaced.filePath, c.canonical);
          if (identity !== "different") inheritedPreserve = true;
        }
        const updated: Track = {
          ...c.t,
          id: c.newId,
          owner: c.owner,
          preserveOriginal: inheritedPreserve || undefined,
          pendingOwnerMove: undefined,
          filePath: c.canonical,
        };
        published.push({
          ...c,
          dstStatAfter,
          wasHardlink,
          updated,
          displaced,
        });
      } catch {
        await deferMove(c);
      }
    }

    if (published.length === 0) return;

    // Phase 5: commit the updated rows to the library index while EVERY source
    // file is still present on disk (so any library.onChange observer that
    // inspects or symlinks an existing source path still sees it intact).
    const expectedUpserts: Track[] = [];
    const expectedRemoves: string[] = [];
    for (const p of published) {
      expectedUpserts.push(p.updated);
      if (p.idChanged) expectedRemoves.push(p.t.id);
    }
    const versionBeforeCommit = library.getVersion();
    await library.upsertMany(expectedUpserts);
    if (expectedRemoves.length > 0) {
      await library.removeMany(expectedRemoves);
      backfilled += expectedRemoves.length;
    }
    const expectedVersionAfterCommit = versionBeforeCommit + 1 + (expectedRemoves.length > 0 ? 1 : 0);
    const externalLibraryMutation = library.getVersion() !== expectedVersionAfterCommit;

    // Phase 6: ONE final live verification sweep across ALL symlinks, errored
    // paths, and regular local files BEFORE unlinking ANY source file.
    // Keep cached source realpaths intact during this check (avoiding a second
    // realpath per moved file) and update claims right after.
    let postIndex: PathClaimIndex;
    let finalRefreshUncertain = false;
    const rebuiltPostIndex = externalLibraryMutation || published.some(p => p.displaced);
    if (rebuiltPostIndex) {
      postIndex = new PathClaimIndex(library.all());
      finalRefreshUncertain = await postIndex.refreshAllDynamic();
    } else {
      postIndex = claims;
      finalRefreshUncertain = await postIndex.refreshAllDynamic();
    }

    // A failed unlink may coincide with a source replacement. In copy mode
    // the destination may then be the only surviving copy of the original.
    const rollbackCanonicalIfUnchanged = async (p: PublishedMove): Promise<boolean> => {
      const srcNow = await fs.lstat(p.t.filePath).catch(() => undefined);
      const dstNow = await fs.lstat(p.canonical).catch(() => undefined);
      if (!srcNow || !dstNow || !sameRegularFile(p.srcStatBefore, srcNow) ||
          !sameRegularFile(p.dstStatAfter, dstNow) || (p.wasHardlink && dstNow.nlink < 2)) return false;
      await fs.unlink(p.canonical).catch(() => {});
      return true;
    };

    const beforeUnlink = directoryCheck(config.libraryDir);
    const restoreRows: Track[] = [];
    const tidyDirs = new Set<string>();

    for (const p of published) {
      const checkTrack: Track = rebuiltPostIndex ? { ...p.t, id: p.newId } : p.t;
      const postClaims = finalRefreshUncertain
        ? { protectedOrShared: true, sharedWithLocal: false, uncertain: true }
        : await postIndex.inspect(checkTrack, { checkAllRealpaths: true });

      const [srcNow, dstNow] = await Promise.all([
        fs.lstat(p.t.filePath).catch(() => undefined),
        fs.lstat(p.canonical).catch(() => undefined),
      ]);
      const stillIntact = Boolean(
        await beforeUnlink(p.t.filePath).catch(() => false) &&
        await beforeUnlink(p.canonical).catch(() => false) &&
        srcNow &&
        dstNow &&
        sameRegularFile(p.srcStatBefore, srcNow) &&
        sameRegularFile(p.dstStatAfter, dstNow) &&
        (!p.wasHardlink || (srcNow.dev === dstNow.dev && srcNow.ino === dstNow.ino && srcNow.nlink >= 2)),
      );

      if (!stillIntact) {
        // Source or destination changed before unlink: preserve BOTH files
        // untouched on disk, mark protected so a same-size replacement is
        // never treated as a deletable download by wipe, and defer the move.
        if (library.get(p.newId) === p.updated) {
          restoreRows.push({
            ...p.updated,
            filePath: p.t.filePath,
            preserveOriginal: true,
            pendingOwnerMove: true,
          });
        }
        continue;
      }

      if (postClaims.uncertain || postClaims.protectedOrShared) {
        // A local alias or claim appeared before unlink: roll back our published
        // destination link (if still ours) and preserve the original source path.
        const unchanged = await rollbackCanonicalIfUnchanged(p);
        if (library.get(p.newId) === p.updated) {
          restoreRows.push({
            ...p.updated,
            filePath: p.t.filePath,
            preserveOriginal: Boolean(!unchanged || p.updated.preserveOriginal || postClaims.sharedWithLocal) || undefined,
            pendingOwnerMove: postClaims.uncertain ? true : undefined,
          });
        }
        continue;
      }

      try {
        await fs.unlink(p.t.filePath);
        existsCache?.set(p.t.filePath, false);
        existsCache?.set(p.canonical, true);
        moved++;
        tidyDirs.add(path.dirname(p.t.filePath));
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code === "ENOENT") {
          existsCache?.set(p.t.filePath, false);
          existsCache?.set(p.canonical, true);
          moved++;
          tidyDirs.add(path.dirname(p.t.filePath));
        } else {
          const unchanged = await rollbackCanonicalIfUnchanged(p);
          if (library.get(p.newId) === p.updated) {
            restoreRows.push({
              ...p.updated,
              filePath: p.t.filePath,
              preserveOriginal: unchanged ? p.updated.preserveOriginal : true,
              pendingOwnerMove: true,
            });
          }
        }
      }
    }

    if (restoreRows.length > 0) {
      await library.upsertMany(restoreRows);
      claimsVersion = -1;
    } else if (rebuiltPostIndex) {
      claimsVersion = -1;
    } else {
      for (const p of published) {
        claims.replaceTrack(p.t, p.updated);
      }
      claimsVersion = library.getVersion();
    }

    // Best-effort tidy-up: non-recursive rmdir removes an old set folder only if emptied.
    for (const dir of tidyDirs) {
      await fs.rmdir(dir).catch(() => {});
    }
  };

  // Run any legacy tracks colliding with an existing canonical ID in a first
  // micro-batch so displaced path claims clear before sibling legacy tracks
  // are inspected.
  const allRows = library.all();
  const collisionRows: Track[] = [];
  const regularRows: Track[] = [];
  for (const t of allRows) {
    if (t.source !== "spotify" && t.source !== "local" && (!t.owner || t.pendingOwnerMove)) {
      const owner = t.owner ?? (
        t.source === "youtube"
          ? (config.youtubeHandle ? ownerFromHandle(config.youtubeHandle) : undefined)
          : (config.soundcloudHandle ? ownerFromHandle(config.soundcloudHandle) : undefined)
      );
      if (owner) {
        const newId = libId(t.source, t.sourceTrackId, owner);
        if (newId !== t.id && library.has(newId)) {
          collisionRows.push(t);
          continue;
        }
      }
    }
    regularRows.push(t);
  }
  if (collisionRows.length > 0) {
    await runBatch(collisionRows);
  }
  await runBatch(regularRows);

  return { backfilled, moved };
}
