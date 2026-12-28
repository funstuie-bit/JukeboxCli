import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "../config/config";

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
  return {
    destBase,
    stageDir: path.join(destBase, `.jukebox-stage-${key}`),
    custom,
  };
}

const stageLocks = new Map<string, Promise<void>>();

/**
 * Enforce at most one writer per staging directory across download, re-encode,
 * exclusive publication, and explicit discard cleanup.
 */
export async function withStageLock<T>(
  stageDir: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const key = path.resolve(stageDir).normalize().toLowerCase();
  const prev = stageLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>(r => { release = r; });
  const tail = prev.catch(() => {}).then(() => next);
  stageLocks.set(key, tail);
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
    return await fn();
  } finally {
    release();
    if (stageLocks.get(key) === tail) stageLocks.delete(key);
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
  });
}
