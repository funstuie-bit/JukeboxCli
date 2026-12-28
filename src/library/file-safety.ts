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

/** Publish a finished file without ever replacing an occupied destination. */
export async function publishExclusive(tmp: string, target: string): Promise<void> {
  try {
    await fs.link(tmp, target);
  } catch (error) {
    // Removable media such as FAT may not allow hard links. Keep the
    // original until an exclusive copy has completed on those volumes.
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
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
