import { promises as fs } from "node:fs";
import path from "node:path";
import type { Config } from "../config/config";
import type { Library } from "./library";
import { SOURCE_LABELS, libId } from "./types";
import { entryAt, PathClaimIndex, publishExclusive } from "./file-safety";
import { fileExists } from "./drift";
import { ownerFromHandle } from "../sources/handle";
import { sanitizeName } from "../ytdlp/args";

export interface MigrateResult {
  /** Entries re-keyed to the canonical owner-qualified id (incl. backfills). */
  backfilled: number;
  /** Files relocated into their handle-scoped folder. */
  moved: number;
}

/**
 * One-time, idempotent layout migration: tracks downloaded before collections
 * were handle-scoped get their owner backfilled from the configured handle,
 * and their files moved into <lib>/<Source>/<owner>/<Set>/. Runs at boot only
 * (before mpv exists, so no file is ever locked by playback) and converges by
 * path comparison: once everything is canonical, every pass is a no-op. A file
 * that can't move (locked, gone, destination taken) keeps its old path and is
 * simply retried next boot.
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

  for (const t of library.all()) {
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
    // Canonical id: also re-keys entries saved before ids were owner-qualified.
    // Always upsert the new entry before removing the old one: a crash between
    // the two leaves a duplicate (reconcile collapses it next boot) instead of
    // dropping the track from the index with its file orphaned on disk.
    const newId = libId(t.source, t.sourceTrackId, owner);
    const idChanged = newId !== t.id;
    const resolveRealOutcome = async (
      file: string,
    ): Promise<{ status: "ok"; real: string } | { status: "missing" } | { status: "error" }> => {
      try {
        return { status: "ok", real: (await fs.realpath(file)).normalize().toLowerCase() };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
        return { status: "error" };
      }
    };
    const sameIndexedFile = async (a: string, b: string): Promise<"same" | "different" | "uncertain"> => {
      if (path.resolve(a).normalize().toLowerCase() === path.resolve(b).normalize().toLowerCase()) return "same";
      const [ra, rb] = await Promise.all([resolveRealOutcome(a), resolveRealOutcome(b)]);
      if (ra.status === "error" || rb.status === "error") return "uncertain";
      if (ra.status === "ok" && rb.status === "ok" && ra.real === rb.real) return "same";
      return "different";
    };
    const backfillOnly = async (pendingOwnerMove = false, preserveOriginal = t.preserveOriginal): Promise<void> => {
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
      await backfillOnly(false, preserve);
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
      await backfillOnly(false, preserve);
      continue;
    }
    if (!(await fileExists(t.filePath, existsCache))) {
      // Dead or unmounted entry; skip realpath scans and let reconcile handle it.
      await backfillOnly();
      continue;
    }

    // Inspect live shared/local claims before creating destination folders.
    const initialClaims = await currentClaims().inspect(t, { checkAllRealpaths: true });
    if (initialClaims.uncertain) {
      await backfillOnly(true, t.preserveOriginal);
      continue;
    }
    if (initialClaims.protectedOrShared) {
      await backfillOnly(false, Boolean(t.preserveOriginal || initialClaims.sharedWithLocal));
      continue;
    }
    try {
      await fs.mkdir(path.dirname(canonical), { recursive: true });
      if (await entryAt(canonical)) {
        await backfillOnly(true);
        continue;
      }
      // Recheck live claims immediately before relocating on disk, refreshing
      // symlink aliases and any changed local directories (catches links newly
      // activated by creating the owner folder or retargeted between moves).
      const liveNow = library.get(t.id);
      if (liveNow !== t) continue;
      const liveClaims = await currentClaims().inspect(liveNow, { checkAllRealpaths: true, refreshAliases: true });
      if (liveClaims.uncertain) {
        await backfillOnly(true, liveNow.preserveOriginal);
        continue;
      }
      if (liveClaims.protectedOrShared) {
        await backfillOnly(false, Boolean(liveNow.preserveOriginal || liveClaims.sharedWithLocal));
        continue;
      }
      // Publish exclusively without ever replacing a destination created by
      // another writer after the existence check, then unlink the source.
      const preDisplaced = idChanged ? library.get(newId) : undefined;
      if (preDisplaced?.preserveOriginal && !liveNow.preserveOriginal) {
        const identity = await sameIndexedFile(preDisplaced.filePath, liveNow.filePath);
        if (identity === "uncertain") {
          await backfillOnly(true, liveNow.preserveOriginal);
          continue;
        }
        if (identity === "same") {
          await backfillOnly(false, true);
          continue;
        }
      }
      await publishExclusive(t.filePath, canonical);
      try {
        await fs.unlink(t.filePath);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") {
          await fs.unlink(canonical).catch(() => {});
          throw unlinkErr;
        }
      }
      existsCache?.set(t.filePath, false);
      existsCache?.set(canonical, true);
      const displaced = idChanged ? library.get(newId) : undefined;
      let inheritedPreserve = Boolean(t.preserveOriginal);
      if (!inheritedPreserve && displaced?.preserveOriginal) {
        const identity = await sameIndexedFile(displaced.filePath, canonical);
        if (identity !== "different") inheritedPreserve = true;
      }
      const updated = {
        ...t,
        id: newId,
        owner,
        preserveOriginal: inheritedPreserve || undefined,
        pendingOwnerMove: undefined,
        filePath: canonical,
      };
      await library.upsert(updated);
      if (idChanged) {
        await library.remove(t.id);
        backfilled++;
      }
      if (displaced) {
        claimsVersion = -1;
      } else if (claimsVersion === library.getVersion() - (idChanged ? 2 : 1)) {
        claims.replaceTrack(t, updated);
        claimsVersion = library.getVersion();
      }
      moved++;
      // Best-effort tidy-up: a non-recursive rmdir only removes the old set
      // folder if this was its last file.
      await fs.rmdir(path.dirname(t.filePath)).catch(() => {});
    } catch {
      await backfillOnly(true);
    }
  }

  return { backfilled, moved };
}
