import { createHash, randomBytes, randomUUID } from "node:crypto";
import { promises as fs, lstatSync, readdirSync } from "node:fs";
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
  /** Deterministic transfer key, also used for independently allocated folders. */
  transfer?: string;
  files?: MergedStageFile[];
  /** Older snapshots recorded only files in shared directories. */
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
  if (typeof r.dir !== "string" || !path.isAbsolute(r.dir) || path.resolve(r.dir) !== r.dir) return false;
  if (!isValidStageName(r.name) || path.basename(r.dir) !== r.name) return false;
  if (r.dev !== undefined && (typeof r.dev !== "number" || !Number.isFinite(r.dev))) return false;
  if (r.ino !== undefined && (typeof r.ino !== "number" || !Number.isFinite(r.ino))) return false;
  if (r.transfer !== undefined && !isValidStageName(r.transfer)) return false;
  for (const files of [r.files, r.mergedFiles]) {
    if (files === undefined) continue;
    if (!Array.isArray(files)) return false;
    for (const f of files) {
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

interface DirectoryMove {
  oldDev?: number;
  oldIno?: number;
  newDev?: number;
  newIno?: number;
}

interface StageMove extends DirectoryMove {
  to: string;
  seq: number;
  transfers?: ReadonlyMap<string, StageFileTransfer>;
}

const stageLocks = new Map<string, Promise<void>>();
const heldLockTokens = new Set<string>();
let stageMoveSeq = 0;
const moves = new Map<string, StageMove[]>();
const LOCK_POLL_MS = 40;
const LOCK_HEARTBEAT_MS = 10_000;
const LOCK_CREATE_GRACE_MS = 5_000;

export function currentStageMoveSeq(): number {
  return stageMoveSeq;
}

function recordMove(
  from: string, to: string, meta: DirectoryMove, copied?: readonly StageFileTransfer[],
): void {
  const source = path.resolve(from);
  const dest = path.resolve(to);
  if (source === dest) return;
  const history = moves.get(source) ?? [];
  const transfers = copied && new Map(copied
    .filter(f => isStrictlyInside(source, f.srcPath) && isStrictlyInside(dest, f.path))
    .map(f => [path.resolve(f.srcPath), f]));
  history.push({ ...meta, to: dest, seq: ++stageMoveSeq, transfers });
  moves.set(source, history);
}

export function recordStageMove(
  from: string, to: string,
  { copiedFiles, ...meta }: DirectoryMove & { copiedFiles?: readonly StageFileTransfer[] } = {},
): void {
  recordMove(from, to, meta, copiedFiles);
}

export function recordStageFileMerge(
  from: string, to: string, files: readonly StageFileTransfer[], meta: DirectoryMove,
): void {
  recordMove(from, to, meta, files);
}

function matchesFile(a: MergedStageFile, b: Pick<MergedStageFile, "dev" | "ino" | "size" | "mtimeMs">): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** Follow the verified transfer of each file independently. Conflicts that
 * stayed behind remain attached to the source, including across later moves. */
export function resolveMovedStages(record: StageRecord, sinceSeq: number): StageRecord[] {
  const pending = [{ record, seq: sinceSeq }];
  const resolved: StageRecord[] = [];
  while (pending.length) {
    const { record: owner, seq } = pending.pop()!;
    const next = moves.get(owner.dir)?.find(m => m.seq > seq &&
      m.oldDev !== undefined && m.oldIno !== undefined &&
      m.oldDev === owner.dev && m.oldIno === owner.ino);
    if (!next || !owner.files || next.newDev === undefined || next.newIno === undefined) {
      resolved.push(owner);
      continue;
    }
    const stayed: MergedStageFile[] = [];
    const moved: MergedStageFile[] = [];
    for (const f of owner.files) {
      if (!next.transfers) {
        moved.push({ ...f, path: path.join(next.to, path.relative(owner.dir, f.path)) });
        continue;
      }
      const t = next.transfers.get(f.path);
      if (t && t.srcDev === f.dev && t.srcIno === f.ino && t.srcSize === f.size && t.srcMtimeMs === f.mtimeMs) {
        moved.push({ path: t.path, dev: t.dev, ino: t.ino, size: t.size, mtimeMs: t.mtimeMs });
      } else {
        stayed.push(f);
      }
    }
    if (stayed.length) pending.push({ record: { ...owner, files: stayed }, seq: next.seq });
    if (moved.length) {
      pending.push({
        seq: next.seq,
        record: {
          ...owner, dir: next.to, name: path.basename(next.to), dev: next.newDev,
          ino: next.newIno, files: moved,
        },
      });
    }
  }
  return resolved;
}

/** Split transfers can return to the same directory. A checkpoint contains
 * all file claims for its transfer, including reunited source and destination. */
export function combineStageRecords(records: StageRecord[]): StageRecord[] {
  if (records.length < 2) return records;
  const groups = new Map<string, StageRecord>();
  const out: StageRecord[] = [];
  for (const record of records) {
    if (!record.files) {
      out.push(record);
      continue;
    }
    const key = JSON.stringify([record.dir, record.dev, record.ino, record.transfer]);
    const previous = groups.get(key);
    if (previous?.files) {
      previous.files.push(...record.files);
    } else {
      const group = { ...record, files: [...record.files] };
      groups.set(key, group);
      out.push(group);
    }
  }
  return out;
}

/** A queue may have been read before a library move and restored after it.
 * Replay transfers in increasing sequence order, checking identities at each hop. */
export function restoreStageRecords(records: readonly StageRecord[]): StageRecord[] {
  const claims: StageRecord[] = [];
  for (const record of records) {
    if (!isVerifiedStageRecord(record)) continue;
    let owner = record;
    if (record.mergedFiles?.length) {
      // Older shared-directory records carry file identities only. Bind the
      // surviving files to their current parent for cleanup, never for resume.
      try {
        const root = lstatSync(record.dir);
        if (!root.isDirectory()) continue;
        const files = record.mergedFiles.filter(f => {
          const st = lstatSync(f.path, { throwIfNoEntry: false });
          return st?.isFile() && matchesFile(f, st);
        });
        if (!files.length) continue;
        owner = { dir: record.dir, name: record.name, dev: root.dev, ino: root.ino, files };
      } catch {
        continue;
      }
    } else if (!record.files) {
      // Only a live handoff can provide a bare directory. loadQueue strips
      // these records from legacy on-disk snapshots before restore.
      const live = snapshotStage(record);
      if (!live) continue;
      owner = live;
    }
    claims.push(...resolveMovedStages(owner, 0));
  }
  return combineStageRecords(claims);
}

/** Snapshot a small, exclusively held job directory. Synchronous so the
 * shutdown handler can checkpoint a running transfer before saving the queue. */
export function snapshotStage(record: StageRecord, published = false): StageRecord | undefined {
  try {
    const root = lstatSync(record.dir);
    if (!root.isDirectory() || root.dev !== record.dev || root.ino !== record.ino) return;
    const files: MergedStageFile[] = [];
    const pending = [record.dir];
    while (pending.length) {
      const dir = pending.pop()!;
      for (const name of readdirSync(dir)) {
        const file = path.join(dir, name);
        const st = lstatSync(file);
        if (st.isDirectory()) pending.push(file);
        else if (st.isFile() && (published || st.nlink === 1)) {
          files.push({ path: file, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
        } else return;
      }
    }
    return { ...record, files };
  } catch {
    return;
  }
}

/** A writer must have the same transfer and an unchanged, exclusive workspace. */
export function canResumeStage(owner: StageRecord, transfer: string): boolean {
  if (owner.transfer !== transfer || !owner.files?.length) return false;
  const current = snapshotStage(owner)?.files;
  if (!current || current.length !== owner.files.length) return false;
  const byPath = new Map(current.map(f => [f.path, f]));
  return owner.files.every(file => {
    const found = byPath.get(file.path);
    return found && matchesFile(file, found);
  });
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

/** Explicit direct discard covers the files present at invocation. An
 * intervening writer must not lose files it created while we waited. */
export async function discardStageDir(stageDir: string): Promise<void> {
  const dir = path.resolve(stageDir);
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return;
  const claim = snapshotStage({ dir, name: path.basename(dir), dev: st.dev, ino: st.ino });
  if (claim) await withStageLock(dir, () => removeClaimedFiles(claim), undefined, { onlyIfExists: true });
}

/** Caller holds the stage lock. Never remove a directory recursively:
 * another job may have merged files here since the previous checkpoint. */
export async function removeClaimedFiles(record: StageRecord): Promise<void> {
  const root = await fs.lstat(record.dir).catch(() => undefined);
  if (!root?.isDirectory()) return;
  if (record.dev !== undefined && (record.dev !== root.dev || record.ino !== root.ino)) return;
  for (const file of record.files ?? record.mergedFiles ?? []) {
    if (!isStrictlyInside(record.dir, file.path)) continue;
    const parents: string[] = [];
    for (let parent = path.dirname(file.path); parent !== record.dir; parent = path.dirname(parent)) {
      parents.push(parent);
    }
    try {
      let safe = true;
      for (const dir of parents) {
        if (!(await fs.lstat(dir)).isDirectory()) { safe = false; break; }
      }
      if (!safe) continue;
      const st = await fs.lstat(file.path);
      if (!st.isFile() || !matchesFile(file, st)) continue;
      await fs.unlink(file.path);
      for (const dir of parents) await fs.rmdir(dir);
    } catch {
      // Missing, changed or inaccessible. Leave other entries untouched.
    }
  }
  if (record.dev !== undefined) await fs.rmdir(record.dir).catch(() => {});
}

export async function discardStageRecord(record: StageRecord, since = currentStageMoveSeq()): Promise<void> {
  if (!isVerifiedStageRecord(record)) return;
  // A move may have held the lock when cancellation started. Follow the
  // published transfers after it releases, acquiring each target separately.
  const pending = [{ record, seq: since }];
  while (pending.length) {
    const current = pending.pop()!;
    await withStageLock(current.record.dir, async () => {
      for (const owner of resolveMovedStages(current.record, current.seq)) {
        if (owner.dir === current.record.dir) await removeClaimedFiles(owner);
        else pending.push({ record: owner, seq: currentStageMoveSeq() });
      }
    }, undefined, { onlyIfExists: true });
  }
}
