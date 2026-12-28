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

/** Deterministic per-job staging location so paused/retried downloads resume from .part. */
export function stageLocationFor(params: StageTarget): {
  destBase: string;
  stageDir: string;
  custom?: { destBase: string; relTpl: string };
} {
  const { url, config, sourceLabel, fixedStem, playlistName, owner } = params;
  const custom = config.outputTemplate ? splitOutputTemplate(config.outputTemplate) : undefined;
  const destBase = custom ? custom.destBase : path.resolve(config.libraryDir);
  const key = createHash("sha256")
    .update(JSON.stringify([
      url,
      destBase,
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

/** Remove any retained partial staging directory for an explicitly discarded download. */
export async function discardDownloadStage(params: StageTarget): Promise<void> {
  const { stageDir } = stageLocationFor(params);
  await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
}
