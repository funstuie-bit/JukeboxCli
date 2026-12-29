import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "../config/config";

export const STAGE_DIR_NAME_RE = /^\.jukebox-stage-[0-9a-f]{16}$/;

/** True when a value is a validated relative staging folder name (never a path). */
export function isValidStageName(value: unknown): value is string {
  return typeof value === "string" && STAGE_DIR_NAME_RE.test(value);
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

const stageLocks = new Map<string, Promise<void>>();
const heldLockTokens = new Set<string>();
let stageMoveSeq = 0;
const movedStageDirs = new Map<string, { to: string; seq: number }>();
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

/** Record a confirmed move of a staging directory by moveLibraryDir so
 *  cancellation cleans up the moved partial without touching skipped conflicts. */
export function recordStageMove(fromStageDir: string, toStageDir: string): void {
  const fromKey = stagePathKey(fromStageDir);
  const toResolved = path.resolve(toStageDir);
  if (fromKey === stagePathKey(toResolved)) return;
  if (movedStageDirs.size >= MAX_MOVED_STAGE_RECORDS) {
    const oldest = movedStageDirs.keys().next().value;
    if (oldest !== undefined) movedStageDirs.delete(oldest);
  }
  movedStageDirs.set(fromKey, { to: toResolved, seq: ++stageMoveSeq });
}

/** Follow any confirmed moveLibraryDir relocations recorded after `sinceSeq`. */
export function resolveMovedStageDir(stageDir: string, sinceSeq = 0): string {
  let current = path.resolve(stageDir);
  let cursorSeq = sinceSeq;
  const seen = new Set<string>();
  for (let hops = 0; hops < 16; hops++) {
    const key = stagePathKey(current);
    if (seen.has(key)) break;
    seen.add(key);
    const next = movedStageDirs.get(key);
    if (!next || next.seq <= cursorSeq) break;
    current = next.to;
    cursorSeq = next.seq;
  }
  return current;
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
