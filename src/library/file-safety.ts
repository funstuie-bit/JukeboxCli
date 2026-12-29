import { constants, promises as fs, type Stats } from "node:fs";
import path from "node:path";
import type { Track } from "./types";

/** Both wipe and conversion replace indexed paths. A local alias, an inferred
 * match, or a second claim makes the original unsafe to remove. */
export async function exclusiveDownloads(rows: readonly Track[]) {
  const key = (file: string) => path.resolve(file).normalize().toLowerCase();
  const owners = new Map<string, Track | null>();
  for (const row of rows) {
    const file = key(row.filePath);
    const protectedFile = row.source === "local" || row.preserveOriginal || !row.fileSize;
    owners.set(file, protectedFile || owners.has(file) ? null : row);
    if (protectedFile) {
      const real = await fs.realpath(row.filePath).catch(() => undefined);
      if (real) owners.set(key(real), null);
    }
  }
  return (track: Track, canonical: string) => {
    const owner = owners.get(key(canonical));
    return owners.get(key(track.filePath)) === track && (owner === undefined || owner === track);
  };
}

/** Include dangling links as occupied. Only a missing path means vacant. */
export async function entryAt(file: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const pathKey = (file: string) => path.resolve(file).normalize().toLowerCase();

/**
 * Reusable O(1) lookup index of path claims across a library snapshot.
 * Resolves symlinks lazily and caches realpath calls so startup migration
 * and large queue enqueues stay O(N) instead of O(N²).
 */
export class PathClaimIndex {
  private readonly byKey = new Map<string, { localCount: number; ids: Set<string> }>();
  private readonly localTracks: Track[] = [];
  private readonly unresolvedTracks = new Map<string, Track>();
  private readonly trackRealKey = new Map<string, string>();
  private realpathsLocalPromise?: Promise<Map<string, { localCount: number; ids: Set<string> }>>;
  private realpathsAllPromise?: Promise<Map<string, { localCount: number; ids: Set<string> }>>;
  private readonly realCache = new Map<string, Promise<string | undefined>>();

  constructor(private readonly rows: readonly Track[]) {
    for (const row of rows) {
      const k = pathKey(row.filePath);
      let entry = this.byKey.get(k);
      if (!entry) {
        entry = { localCount: 0, ids: new Set() };
        this.byKey.set(k, entry);
      }
      if (!entry.ids.has(row.id)) {
        entry.ids.add(row.id);
        if (row.source === "local") {
          entry.localCount++;
          this.localTracks.push(row);
        }
      }
    }
  }

  /** True when the library contains at least one local track. */
  get hasLocalRows(): boolean {
    return this.localTracks.length > 0;
  }

  /** Fast O(1) synchronous check by normalized path string. */
  hasOtherClaimSync(track: Track): { shared: boolean; sharedWithLocal: boolean } {
    const entry = this.byKey.get(pathKey(track.filePath));
    if (!entry) return { shared: false, sharedWithLocal: false };
    const selfCount = entry.ids.has(track.id) ? 1 : 0;
    const otherCount = entry.ids.size - selfCount;
    const otherLocal = entry.localCount - (selfCount && track.source === "local" ? 1 : 0);
    return { shared: otherCount > 0, sharedWithLocal: otherLocal > 0 };
  }

  private cachedRealKey(file: string): Promise<string | undefined> {
    let pending = this.realCache.get(file);
    if (!pending) {
      pending = fs.realpath(file).then(real => pathKey(real), () => undefined);
      this.realCache.set(file, pending);
    }
    return pending;
  }

  private static removeFrom(
    map: Map<string, { localCount: number; ids: Set<string> }>,
    key: string,
    t: Track,
  ): void {
    const entry = map.get(key);
    if (!entry || !entry.ids.delete(t.id)) return;
    if (t.source === "local") entry.localCount = Math.max(0, entry.localCount - 1);
    if (entry.ids.size === 0) map.delete(key);
  }

  private static addTo(
    map: Map<string, { localCount: number; ids: Set<string> }>,
    key: string,
    t: Track,
  ): void {
    let entry = map.get(key);
    if (!entry) {
      entry = { localCount: 0, ids: new Set() };
      map.set(key, entry);
    }
    if (!entry.ids.has(t.id)) {
      entry.ids.add(t.id);
      if (t.source === "local") entry.localCount++;
    }
  }

  private ensureRealpaths(mode: "local" | "all"): Promise<Map<string, { localCount: number; ids: Set<string> }>> {
    if (this.realpathsAllPromise) return this.realpathsAllPromise;
    if (mode === "local" && this.realpathsLocalPromise) return this.realpathsLocalPromise;
    const list = mode === "all" ? this.rows : this.localTracks;
    const built = (async () => {
      const map = new Map<string, { localCount: number; ids: Set<string> }>();
      for (const row of list) {
        const rk = await this.cachedRealKey(row.filePath);
        if (!rk) {
          this.unresolvedTracks.set(row.id, row);
          this.trackRealKey.delete(row.id);
          continue;
        }
        this.unresolvedTracks.delete(row.id);
        this.trackRealKey.set(row.id, rk);
        PathClaimIndex.addTo(map, rk, row);
      }
      return map;
    })();
    if (mode === "all") this.realpathsAllPromise = built;
    else this.realpathsLocalPromise = built;
    return built;
  }

  /**
   * Re-resolve local tracks and any previously unresolved paths so symlinks
   * retargeted externally or newly activated by creating an owner directory
   * are detected before relocating a file. Libraries with no local rows and no
   * failed resolutions take the zero-lookup fast path.
   */
  private async refreshDynamicRealpaths(
    byRealKey: Map<string, { localCount: number; ids: Set<string> }>,
  ): Promise<void> {
    if (this.localTracks.length === 0 && this.unresolvedTracks.size === 0) return;
    const candidates = new Map<string, Track>();
    for (const t of this.localTracks) candidates.set(t.id, t);
    for (const [id, t] of this.unresolvedTracks) candidates.set(id, t);
    for (const row of candidates.values()) {
      const freshRk = await fs.realpath(row.filePath).then(real => pathKey(real), () => undefined);
      this.realCache.set(row.filePath, Promise.resolve(freshRk));
      const oldRk = this.trackRealKey.get(row.id);
      if (oldRk && oldRk !== freshRk) {
        PathClaimIndex.removeFrom(byRealKey, oldRk, row);
        this.trackRealKey.delete(row.id);
      }
      if (freshRk) {
        this.unresolvedTracks.delete(row.id);
        this.trackRealKey.set(row.id, freshRk);
        PathClaimIndex.addTo(byRealKey, freshRk, row);
      } else {
        this.unresolvedTracks.set(row.id, row);
      }
    }
  }

  /**
   * Incrementally update this index after the caller itself updates or moves a
   * track, avoiding O(N²) full rebuilds during multi-file migrations.
   */
  replaceTrack(oldTrack: Track, newTrack: Track): void {
    const oldKey = pathKey(oldTrack.filePath);
    const newKey = pathKey(newTrack.filePath);
    PathClaimIndex.removeFrom(this.byKey, oldKey, oldTrack);
    PathClaimIndex.addTo(this.byKey, newKey, newTrack);
    this.unresolvedTracks.delete(oldTrack.id);

    const moved = oldTrack.filePath !== newTrack.filePath;
    if (moved) {
      const oldRealPending = this.realCache.get(oldTrack.filePath);
      this.realCache.delete(oldTrack.filePath);
      this.realCache.delete(newTrack.filePath);
      const chainMove = (promise?: Promise<Map<string, { localCount: number; ids: Set<string> }>>) => {
        if (!promise) return undefined;
        return promise.then(async map => {
          const oldRk = this.trackRealKey.get(oldTrack.id) ?? (oldRealPending ? await oldRealPending : oldKey);
          if (oldRk) PathClaimIndex.removeFrom(map, oldRk, oldTrack);
          this.trackRealKey.delete(oldTrack.id);
          PathClaimIndex.addTo(map, newKey, newTrack);
          this.trackRealKey.set(newTrack.id, newKey);
          return map;
        });
      };
      this.realpathsAllPromise = chainMove(this.realpathsAllPromise);
      this.realpathsLocalPromise = chainMove(this.realpathsLocalPromise);
    } else if (oldTrack.id !== newTrack.id) {
      const cached = this.realCache.get(oldTrack.filePath);
      const chainId = (promise?: Promise<Map<string, { localCount: number; ids: Set<string> }>>) => {
        if (!promise) return undefined;
        return promise.then(async map => {
          const rk = this.trackRealKey.get(oldTrack.id) ?? (cached ? await cached : oldKey);
          if (!rk) return map;
          PathClaimIndex.removeFrom(map, rk, oldTrack);
          this.trackRealKey.delete(oldTrack.id);
          PathClaimIndex.addTo(map, rk, newTrack);
          this.trackRealKey.set(newTrack.id, rk);
          return map;
        });
      };
      this.realpathsAllPromise = chainId(this.realpathsAllPromise);
      this.realpathsLocalPromise = chainId(this.realpathsLocalPromise);
    }
  }

  /**
   * Inspect live claims for one track, resolving symlinks only when needed
   * (local tracks exist or the caller is about to move/rename the file).
   */
  async inspect(
    track: Track,
    options: { checkAllRealpaths?: boolean; refreshAliases?: boolean } = {},
  ): Promise<{ protectedOrShared: boolean; sharedWithLocal: boolean }> {
    if (track.source === "local") return { protectedOrShared: true, sharedWithLocal: true };
    const sync = this.hasOtherClaimSync(track);
    if (sync.sharedWithLocal) {
      return { protectedOrShared: true, sharedWithLocal: true };
    }
    let shared = sync.shared;
    if (this.localTracks.length > 0 || options.checkAllRealpaths) {
      const byRealKey = await this.ensureRealpaths(options.checkAllRealpaths ? "all" : "local");
      if (options.refreshAliases) {
        await this.refreshDynamicRealpaths(byRealKey);
      }
      const targetKey = pathKey(track.filePath);
      const targetRealKey = await this.cachedRealKey(track.filePath);
      const keys = targetRealKey && targetRealKey !== targetKey ? [targetKey, targetRealKey] : [targetKey];
      for (const k of keys) {
        const direct = this.byKey.get(k);
        if (direct) {
          const self = direct.ids.has(track.id) ? 1 : 0;
          if (direct.localCount > 0) {
            return { protectedOrShared: true, sharedWithLocal: true };
          }
          if (direct.ids.size - self > 0) shared = true;
        }
        const real = byRealKey.get(k);
        if (real) {
          const self = real.ids.has(track.id) ? 1 : 0;
          if (real.localCount > 0) {
            return { protectedOrShared: true, sharedWithLocal: true };
          }
          if (real.ids.size - self > 0) shared = true;
        }
      }
    }
    return {
      protectedOrShared: Boolean(track.preserveOriginal) || shared,
      sharedWithLocal: false,
    };
  }
}

/**
 * Inspect live index claims for a track before automatic relocation or rename.
 * Convenience wrapper around {@link PathClaimIndex} for single-track callers.
 */
export async function inspectPathClaims(
  rows: readonly Track[],
  track: Track,
): Promise<{ protectedOrShared: boolean; sharedWithLocal: boolean }> {
  return new PathClaimIndex(rows).inspect(track, { checkAllRealpaths: true });
}

/** Publish a finished file without ever replacing an occupied destination. */
export async function publishExclusive(tmp: string, target: string): Promise<void> {
  try {
    await fs.link(tmp, target);
  } catch (error) {
    // Removable media such as FAT (or cross-device staging) may not allow hard
    // links. Keep the original until an exclusive copy has completed.
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    await fs.copyFile(tmp, target, constants.COPYFILE_EXCL);
  }
}

/** Compare regular files in bounded chunks. Reject files changed during the read. */
export async function sameContents(a: string, b: string, signal?: AbortSignal): Promise<boolean> {
  const initial = await Promise.all([fs.lstat(a), fs.lstat(b)]);
  const [left, right] = initial;
  if (!left.isFile() || !right.isFile() || left.size !== right.size) return false;
  const first = await fs.open(a, "r");
  try {
    const second = await fs.open(b, "r");
    try {
      const x = Buffer.allocUnsafe(64 * 1024);
      const y = Buffer.allocUnsafe(x.length);
      for (let offset = 0; offset < left.size; offset += x.length) {
        signal?.throwIfAborted();
        const n = Math.min(x.length, left.size - offset);
        const [u, v] = await Promise.all([first.read(x, 0, n), second.read(y, 0, n)]);
        if (u.bytesRead !== n || v.bytesRead !== n || !x.subarray(0, n).equals(y.subarray(0, n))) return false;
      }
      const final = await Promise.all([fs.lstat(a), fs.lstat(b)]);
      return final.every((stat, i) => {
        const prior = initial[i]!;
        return stat.dev === prior.dev && stat.ino === prior.ino &&
          stat.size === prior.size && stat.ctimeMs === prior.ctimeMs;
      });
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
}
