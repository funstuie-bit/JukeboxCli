import { createHash, randomBytes, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "../config/config";

export const STAGE_DIR_NAME_RE = /^\.jukebox-stage-[0-9a-f]{16}$/;

/** True when a value is a validated relative staging folder name (never a path). */
export function isValidStageName(value: unknown): value is string {
  return typeof value === "string" && STAGE_DIR_NAME_RE.test(value);
}

/** Verified file identity for an individual file merged into a pre-existing
 *  destination staging directory during moveLibraryDir. */
export interface MergedStageFile {
  path: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/** Verified ownership record for one job's staging directory (or specific files
 *  merged into a pre-existing destination stage directory during moveLibraryDir). */
export interface StageRecord {
  dir: string;
  name: string;
  dev?: number;
  ino?: number;
  mergedFiles?: MergedStageFile[];
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isValidMergedStageFile(dir: string, value: unknown): value is MergedStageFile {
  if (!value || typeof value !== "object") return false;
  const f = value as Record<string, unknown>;
  return (
    typeof f.path === "string" &&
    path.isAbsolute(f.path) &&
    isStrictlyInside(dir, f.path) &&
    typeof f.dev === "number" && Number.isFinite(f.dev) &&
    typeof f.ino === "number" && Number.isFinite(f.ino) &&
    typeof f.size === "number" && Number.isFinite(f.size) && f.size >= 0 &&
    typeof f.mtimeMs === "number" && Number.isFinite(f.mtimeMs)
  );
}

/** Validate a persisted StageRecord before trusting any path on disk. */
export function isValidStageRecord(value: unknown): value is StageRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  if (typeof r.dir !== "string" || !path.isAbsolute(r.dir)) return false;
  if (!isValidStageName(r.name) || path.basename(r.dir) !== r.name) return false;
  if (r.dev !== undefined && (typeof r.dev !== "number" || !Number.isFinite(r.dev))) return false;
  if (r.ino !== undefined && (typeof r.ino !== "number" || !Number.isFinite(r.ino))) return false;
  if (r.mergedFiles !== undefined) {
    if (!Array.isArray(r.mergedFiles)) return false;
    for (const f of r.mergedFiles) {
      if (!isValidMergedStageFile(r.dir, f)) return false;
    }
  }
  return true;
}

/** True when a StageRecord carries verified filesystem ownership (dir dev/ino
 *  or verified per-file merged identities) — never a bare path-only claim. */
export function isVerifiedStageRecord(value: unknown): value is StageRecord {
  if (!isValidStageRecord(value)) return false;
  return Boolean(
    (value.dev !== undefined && value.ino !== undefined) ||
    (value.mergedFiles && value.mergedFiles.length > 0),
  );
}

export interface StageTarget {
  url: string;
  config: Pick<Config, "libraryDir" | "outputTemplate" | "audioFormat" | "audioQuality" | "reencodeAudio">;
  sourceLabel: string;
  fixedStem?: string;
  playlistName?: string;
  owner?: string;
}

/** Expand a leading ~ or ~/ using runtime HOME (falling back to os.homedir()). */
export function expandHomePrefix(template: string): string {
  const home = process.env.HOME || os.homedir();
  if (template === "~") return home;
  if (template.startsWith("~/") || template.startsWith("~\\")) {
    return path.join(home, template.slice(2));
  }
  return template;
}

/** Split a custom outputTemplate into its static base directory and relative template. */
export function splitOutputTemplate(template: string): { destBase: string; relTpl: string } {
  const expanded = expandHomePrefix(template.trim());
  const tokenAt = expanded.indexOf("%(");
  if (tokenAt < 0) {
    return { destBase: path.dirname(path.resolve(expanded)), relTpl: path.basename(expanded) };
  }
  const prefix = expanded.slice(0, tokenAt);
  const sepIdx = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\"));
  if (sepIdx >= 0) {
    const baseRaw = prefix.slice(0, sepIdx + 1);
    const relTpl = expanded.slice(sepIdx + 1);
    if (relTpl) return { destBase: path.resolve(baseRaw), relTpl };
  }
  return { destBase: process.cwd(), relTpl: expanded };
}

/** Deterministic per-job staging location so paused/retried downloads resume from .part
 *  even after the music folder is moved to a new root. */
export function stageLocationFor(params: StageTarget): {
  destBase: string;
  stageDir: string;
  stageName: string;
  custom?: { destBase: string; relTpl: string };
} {
  const { url, config, sourceLabel, fixedStem, playlistName, owner } = params;
  const custom = config.outputTemplate ? splitOutputTemplate(config.outputTemplate) : undefined;
  const destBase = custom ? custom.destBase : path.resolve(config.libraryDir);
  // Intentionally omit destBase so moving libraryDir keeps the same stage folder name.
  const key = createHash("sha256")
    .update(JSON.stringify([
      url,
      sourceLabel,
      fixedStem ?? "",
      playlistName ?? "",
      owner ?? "",
      config.outputTemplate ?? "",
      config.audioFormat ?? "best",
      config.audioQuality ?? "0",
      Boolean(config.reencodeAudio),
    ]))
    .digest("hex")
    .slice(0, 16);
  const stageName = `.jukebox-stage-${key}`;
  return {
    destBase,
    stageDir: path.join(destBase, stageName),
    stageName,
    custom,
  };
}

export interface StageFileTransfer extends MergedStageFile {
  srcPath: string;
  srcDev?: number;
  srcIno?: number;
  srcSize?: number;
  srcMtimeMs?: number;
}

type StageMoveEntry =
  | {
      kind: "move";
      to: string;
      seq: number;
      oldDev?: number;
      oldIno?: number;
      newDev?: number;
      newIno?: number;
      /** Updated per-file identities when a cross-device fallback copied files. */
      copiedFiles?: ReadonlyMap<string, StageFileTransfer>;
    }
  | {
      kind: "merge";
      to: string;
      seq: number;
      mergedFiles: StageFileTransfer[];
    };

const stageLocks = new Map<string, Promise<void>>();
const heldLockTokens = new Set<string>();
let stageMoveSeq = 0;
const movedStageDirs = new Map<string, StageMoveEntry>();
const MAX_MOVED_STAGE_RECORDS = 1024;
const LOCK_POLL_MS = 40;
const LOCK_HEARTBEAT_MS = 10_000;
const LOCK_CREATE_GRACE_MS = 5_000;

function stagePathKey(p: string): string {
  return path.resolve(p).normalize().toLowerCase();
}

/** Monotonic sequence counter for stage move ordering so earlier moves never
 *  redirect a stage directory created or restored after that move. */
export function currentStageMoveSeq(): number {
  return stageMoveSeq;
}

/** Record a confirmed whole-directory move of a staging directory by moveLibraryDir
 *  into a brand-new destination (never a pre-existing directory). */
export function recordStageMove(
  fromStageDir: string,
  toStageDir: string,
  meta?: {
    oldDev?: number;
    oldIno?: number;
    newDev?: number;
    newIno?: number;
    copiedFiles?: readonly StageFileTransfer[];
  },
): void {
  const fromKey = stagePathKey(fromStageDir);
  const toResolved = path.resolve(toStageDir);
  if (fromKey === stagePathKey(toResolved)) return;
  if (movedStageDirs.size >= MAX_MOVED_STAGE_RECORDS) {
    const oldest = movedStageDirs.keys().next().value;
    if (oldest !== undefined) movedStageDirs.delete(oldest);
  }
  const copiedMap = meta?.copiedFiles?.length
    ? new Map(
        meta.copiedFiles
          .filter(f => isStrictlyInside(toResolved, f.path))
          .map(f => [
            stagePathKey(f.srcPath),
            {
              srcPath: path.resolve(f.srcPath),
              srcDev: f.srcDev,
              srcIno: f.srcIno,
              srcSize: f.srcSize,
              srcMtimeMs: f.srcMtimeMs,
              path: path.resolve(f.path),
              dev: f.dev,
              ino: f.ino,
              size: f.size,
              mtimeMs: f.mtimeMs,
            },
          ]),
      )
    : undefined;
  movedStageDirs.set(fromKey, {
    kind: "move",
    to: toResolved,
    seq: ++stageMoveSeq,
    oldDev: meta?.oldDev,
    oldIno: meta?.oldIno,
    newDev: meta?.newDev,
    newIno: meta?.newIno,
    ...(copiedMap?.size ? { copiedFiles: copiedMap } : {}),
  });
}

/** Record a partial/file-only merge into a pre-existing destination stage directory.
 *  Ownership is restricted to ONLY the exact moved files (with verified file
 *  identities) so unrelated or replaced partials in dst are never deleted. */
export function recordStageFileMerge(
  fromStageDir: string,
  toStageDir: string,
  mergedFiles: readonly StageFileTransfer[],
): void {
  if (mergedFiles.length === 0) return;
  const fromKey = stagePathKey(fromStageDir);
  const toResolved = path.resolve(toStageDir);
  const safeFiles = mergedFiles
    .map(f => ({
      srcPath: path.resolve(f.srcPath),
      srcDev: f.srcDev,
      srcIno: f.srcIno,
      srcSize: f.srcSize,
      srcMtimeMs: f.srcMtimeMs,
      path: path.resolve(f.path),
      dev: f.dev,
      ino: f.ino,
      size: f.size,
      mtimeMs: f.mtimeMs,
    }))
    .filter(f => isStrictlyInside(toResolved, f.path));
  if (safeFiles.length === 0) return;
  if (movedStageDirs.size >= MAX_MOVED_STAGE_RECORDS) {
    const oldest = movedStageDirs.keys().next().value;
    if (oldest !== undefined) movedStageDirs.delete(oldest);
  }
  movedStageDirs.set(fromKey, {
    kind: "merge",
    to: toResolved,
    seq: ++stageMoveSeq,
    mergedFiles: safeFiles,
  });
}

/** Follow any confirmed moveLibraryDir whole-directory relocations recorded after `sinceSeq`. */
export function resolveMovedStageDir(stageDir: string, sinceSeq = 0): string {
  const resolved = resolveMovedStage(
    { dir: path.resolve(stageDir), name: path.basename(stageDir) },
    sinceSeq,
  );
  return resolved.mergedFiles?.length ? path.resolve(stageDir) : resolved.dir;
}

/** Follow confirmed whole-directory moves and file-only merges recorded after `sinceSeq`,
 *  continuing across subsequent moves/merges of a merged destination directory. */
export function resolveMovedStage(record: StageRecord, sinceSeq = 0): StageRecord {
  let currentDir = path.resolve(record.dir);
  let currentName = record.name;
  let currentDev = record.dev;
  let currentIno = record.ino;
  let currentMerged: MergedStageFile[] | undefined = record.mergedFiles?.length
    ? record.mergedFiles.map(f => ({ ...f, path: path.resolve(f.path) }))
    : undefined;
  let cursorSeq = sinceSeq;
  const seen = new Set<string>();
  for (let hops = 0; hops < 16; hops++) {
    const key = stagePathKey(currentDir);
    if (seen.has(key)) break;
    seen.add(key);
    const next = movedStageDirs.get(key);
    if (!next || next.seq <= cursorSeq) break;

    if (currentMerged) {
      const sourceMatches = (mf: MergedStageFile, transfer: StageFileTransfer): boolean =>
        transfer.srcDev !== undefined &&
        transfer.srcIno !== undefined &&
        transfer.srcSize !== undefined &&
        transfer.srcMtimeMs !== undefined &&
        transfer.srcDev === mf.dev &&
        transfer.srcIno === mf.ino &&
        transfer.srcSize === mf.size &&
        transfer.srcMtimeMs === mf.mtimeMs;

      if (next.kind === "move") {
        // Whole-directory move of the merged folder (e.g. old -> new [merge] -> third [move]).
        const remapped: MergedStageFile[] = [];
        for (const mf of currentMerged) {
          if (next.copiedFiles) {
            const copied = next.copiedFiles.get(stagePathKey(mf.path));
            if (copied && sourceMatches(mf, copied)) {
              remapped.push({
                path: copied.path,
                dev: copied.dev,
                ino: copied.ino,
                size: copied.size,
                mtimeMs: copied.mtimeMs,
              });
            }
          } else {
            const rel = path.relative(currentDir, mf.path);
            remapped.push({ ...mf, path: path.join(next.to, rel) });
          }
        }
        currentMerged = remapped;
        currentDir = next.to;
        currentName = path.basename(next.to);
        cursorSeq = next.seq;
        if (currentMerged.length === 0) break;
        continue;
      }
      // Subsequent merge into another pre-existing folder: transfer ownership
      // ONLY when the moved source file matches our exact prior identity.
      const bySrc = new Map(next.mergedFiles.map(f => [stagePathKey(f.srcPath), f]));
      const remapped: MergedStageFile[] = [];
      for (const mf of currentMerged) {
        const hit = bySrc.get(stagePathKey(mf.path));
        if (hit && sourceMatches(mf, hit)) {
          remapped.push({ path: hit.path, dev: hit.dev, ino: hit.ino, size: hit.size, mtimeMs: hit.mtimeMs });
        }
      }
      currentMerged = remapped;
      currentDir = next.to;
      currentName = path.basename(next.to);
      cursorSeq = next.seq;
      if (currentMerged.length === 0) break;
      continue;
    }

    if (next.kind === "merge") {
      currentDir = next.to;
      currentName = path.basename(next.to);
      currentDev = undefined;
      currentIno = undefined;
      currentMerged = next.mergedFiles.map(f => ({
        path: f.path,
        dev: f.dev,
        ino: f.ino,
        size: f.size,
        mtimeMs: f.mtimeMs,
      }));
      cursorSeq = next.seq;
      continue;
    }

    if (
      currentDev !== undefined &&
      currentIno !== undefined &&
      next.oldDev !== undefined &&
      next.oldIno !== undefined &&
      (next.oldDev !== currentDev || next.oldIno !== currentIno)
    ) {
      break;
    }
    currentDir = next.to;
    currentName = path.basename(next.to);
    if (next.newDev !== undefined && next.newIno !== undefined) {
      currentDev = next.newDev;
      currentIno = next.newIno;
    }
    cursorSeq = next.seq;
  }
  return {
    dir: currentDir,
    name: currentName,
    ...(currentMerged?.length
      ? { mergedFiles: currentMerged }
      : currentDev !== undefined && currentIno !== undefined
        ? { dev: currentDev, ino: currentIno }
        : {}),
  };
}

/** Atomically create a brand-new exclusive staging directory under `destBase`. */
export async function allocateExclusiveStageDir(destBase: string): Promise<StageRecord> {
  const base = path.resolve(destBase);
  await fs.mkdir(base, { recursive: true });
  for (let attempt = 0; attempt < 32; attempt++) {
    const name = `.jukebox-stage-${randomBytes(8).toString("hex")}`;
    const dir = path.join(base, name);
    try {
      await fs.mkdir(dir);
      const stat = await fs.lstat(dir);
      return { dir, name, dev: stat.dev, ino: stat.ino };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error("Could not allocate an exclusive download staging directory");
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    return true;
  }
}

async function abortableWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function tryBreakStaleLock(lockPath: string): Promise<boolean> {
  let stat;
  try {
    stat = await fs.lstat(lockPath);
  } catch {
    return true;
  }
  const age = Date.now() - stat.mtimeMs;
  let raw: string;
  try {
    raw = await fs.readFile(lockPath, "utf8");
  } catch {
    return true;
  }
  let parsed: { pid?: unknown; token?: unknown } | undefined;
  try {
    parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
  } catch {
    if (age < LOCK_CREATE_GRACE_MS) return false;
  }
  const pid = typeof parsed?.pid === "number" ? parsed.pid : -1;
  const token = typeof parsed?.token === "string" ? parsed.token : "";
  // Never break a lock held by a verified live process, even if its heartbeat
  // was delayed (e.g. system sleep or event-loop stall).
  const stale =
    (pid > 0 && pid === process.pid && (!token || !heldLockTokens.has(token)) && age >= 100) ||
    (pid > 0 && pid !== process.pid && !isProcessAlive(pid)) ||
    (pid <= 0 && age >= LOCK_CREATE_GRACE_MS);
  if (!stale) return false;
  // Re-verify the lock inode wasn't already rotated before unlinking.
  try {
    const again = await fs.lstat(lockPath);
    if (again.dev !== stat.dev || again.ino !== stat.ino || again.mtimeMs !== stat.mtimeMs) return false;
    await fs.unlink(lockPath);
    return true;
  } catch {
    return true;
  }
}

async function isSameOwnedLock(
  lockPath: string,
  ownerDev: number,
  ownerIno: number,
  token: string,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(lockPath);
    if (stat.dev !== ownerDev || stat.ino !== ownerIno) return false;
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
    return parsed.pid === process.pid && parsed.token === token;
  } catch {
    return false;
  }
}

async function acquireFileLock(lockPath: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  const token = randomUUID();
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  while (true) {
    if (signal?.aborted) throw new Error("aborted");
    try {
      const handle = await fs.open(lockPath, "wx");
      heldLockTokens.add(token);
      let ownerDev = -1;
      let ownerIno = -1;
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), "utf8");
        const stat = await handle.stat();
        ownerDev = stat.dev;
        ownerIno = stat.ino;
      } finally {
        await handle.close().catch(() => {});
      }
      let released = false;
      const heartbeat = setInterval(() => {
        if (released) return;
        void (async () => {
          if (released) return;
          if (!(await isSameOwnedLock(lockPath, ownerDev, ownerIno, token))) {
            clearInterval(heartbeat);
            return;
          }
          const now = new Date();
          await fs.utimes(lockPath, now, now).catch(() => {});
        })();
      }, LOCK_HEARTBEAT_MS);
      heartbeat.unref?.();
      return async () => {
        released = true;
        clearInterval(heartbeat);
        heldLockTokens.delete(token);
        if (await isSameOwnedLock(lockPath, ownerDev, ownerIno, token)) {
          await fs.unlink(lockPath).catch(() => {});
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (await tryBreakStaleLock(lockPath)) continue;
      await abortableWait(LOCK_POLL_MS, signal);
    }
  }
}

/**
 * Enforce at most one writer per staging directory across download, re-encode,
 * exclusive publication, and explicit discard cleanup — both within this
 * process and across separate processes sharing a library directory.
 */
export async function withStageLock<T>(
  stageDir: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
  options: { onlyIfExists?: boolean } = {},
): Promise<T> {
  const resolved = path.resolve(stageDir);
  const key = resolved.normalize().toLowerCase();
  const prev = stageLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>(r => { release = r; });
  const tail = prev.catch(() => {}).then(() => next);
  stageLocks.set(key, tail);
  // Keep the lock registered until the entire promise chain settles so an
  // aborting waiter can never evict a still-active earlier writer.
  void tail.finally(() => {
    if (stageLocks.get(key) === tail) stageLocks.delete(key);
  });
  let releaseFile: (() => Promise<void>) | undefined;
  try {
    if (signal) {
      if (signal.aborted) throw new Error("aborted");
      let onAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([prev.catch(() => {}), aborted]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      if (signal.aborted) throw new Error("aborted");
    } else {
      await prev.catch(() => {});
    }
    const lockPath = `${resolved}.lock`;
    if (options.onlyIfExists) {
      if (!(await pathExists(resolved)) && !(await pathExists(lockPath))) {
        return await fn();
      }
    }
    releaseFile = await acquireFileLock(lockPath, signal);
    return await fn();
  } finally {
    if (releaseFile) await releaseFile();
    release();
  }
}

/** Remove any retained partial staging directory for an explicitly discarded download. */
export async function discardDownloadStage(params: StageTarget): Promise<void> {
  const { stageDir } = stageLocationFor(params);
  await discardStageDir(stageDir);
}

/** Remove a specific staging directory once no writer holds it. */
export async function discardStageDir(stageDir: string): Promise<void> {
  await withStageLock(stageDir, async () => {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }, undefined, { onlyIfExists: true });
}

/** Remove only files or staging directories proven to belong to this job.
 *  Never deletes an unowned conflict folder or unrelated files merged beside ours. */
export async function discardStageRecord(
  record: StageRecord,
  fallbackBase?: string,
): Promise<void> {
  const resolvedDir = path.resolve(record.dir);
  if (record.mergedFiles?.length) {
    await withStageLock(resolvedDir, async () => {
      for (const entry of record.mergedFiles!) {
        const resolvedFile = path.resolve(entry.path);
        if (!isStrictlyInside(resolvedDir, resolvedFile)) continue;
        // Verify exact file identity before unlinking so a different file that
        // replaced this path after the merge is never deleted.
        const st = await fs.lstat(resolvedFile).catch(() => undefined);
        if (
          !st ||
          !st.isFile() ||
          st.dev !== entry.dev ||
          st.ino !== entry.ino ||
          st.size !== entry.size ||
          st.mtimeMs !== entry.mtimeMs
        ) {
          continue;
        }
        await fs.unlink(resolvedFile).catch(() => {});
        let parent = path.dirname(resolvedFile);
        while (isStrictlyInside(resolvedDir, parent)) {
          try {
            await fs.rmdir(parent);
          } catch {
            break;
          }
          parent = path.dirname(parent);
        }
      }
      await fs.rmdir(resolvedDir).catch(() => {});
    }, undefined, { onlyIfExists: true });
    return;
  }

  if (record.dev !== undefined && record.ino !== undefined) {
    let removed = false;
    await withStageLock(resolvedDir, async () => {
      const stat = await fs.lstat(resolvedDir).catch(() => undefined);
      if (stat && stat.isDirectory() && stat.dev === record.dev && stat.ino === record.ino) {
        await fs.rm(resolvedDir, { recursive: true, force: true }).catch(() => {});
        removed = true;
      }
    }, undefined, { onlyIfExists: true });
    if (removed || !fallbackBase) return;
    const candidate = path.join(path.resolve(fallbackBase), record.name);
    if (stagePathKey(candidate) === stagePathKey(resolvedDir)) return;
    // Only follow an external same-filesystem move when the exact (dev, ino) matches.
    await withStageLock(candidate, async () => {
      const stat = await fs.lstat(candidate).catch(() => undefined);
      if (stat && stat.isDirectory() && stat.dev === record.dev && stat.ino === record.ino) {
        await fs.rm(candidate, { recursive: true, force: true }).catch(() => {});
      }
    }, undefined, { onlyIfExists: true });
    return;
  }

  // Never delete an unverified path-only record lacking dev/ino or mergedFiles.
}
