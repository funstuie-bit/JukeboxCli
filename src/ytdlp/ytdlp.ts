import { DOWNLOAD_RUNNER } from "./runner";
import { LIVE_DOWNLOAD_ERROR } from "./live";
import { isYouTubeLookup, ytDlpLookupError } from "./errors";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { execa } from "execa";
import { ffmpegPath, jsRuntimeArgs, toolEnv } from "../bin/binaries";
import { resolvedYtDlpPath } from "../bin/ytdlp-fetch";
import type { Config } from "../config/config";
import {
  audioFormatArgs,
  cookieArgs,
  extraDownloadArgs,
  ffmpegReencodeSpec,
  outputTemplate,
  outputTemplateFixed,
  outputTemplateInFolder,
  sanitizeName,
} from "./args";
import { publishExclusive, sameContents } from "../library/file-safety";
import { parseProgress, type DownloadProgress } from "./progress";
import { allocateExclusiveStageDir, stageLocationFor, withStageLock, type StageRecord } from "./stage";
export { discardDownloadStage } from "./stage";

const META_FIELDS = [
  "id",
  "title",
  "track",
  "artist",
  "album",
  "duration",
  "uploader",
  "webpage_url",
  "playlist_title",
  "filepath",
  "genre",
] as const;

export interface TrackMeta {
  id: string;
  title: string;
  track?: string;
  artist?: string;
  album?: string;
  genre?: string;
  duration?: number;
  uploader?: string;
  webpage_url?: string;
  playlist_title?: string;
  filepath: string;
}

function parseMeta(line: string): TrackMeta | undefined {
  let fields: Record<string, unknown>;
  try {
    fields = JSON.parse(line.slice("SCMETA\t".length));
  } catch {
    return undefined;
  }
  const map: Partial<Record<(typeof META_FIELDS)[number], string>> = {};
  for (const field of META_FIELDS) {
    const value = fields?.[field];
    if (typeof value === "string" || typeof value === "number") map[field] = String(value);
  }
  if (!map.filepath || !map.id) return undefined;
  return {
    id: map.id,
    title: map.title ?? map.track ?? "Unknown",
    track: map.track,
    artist: map.artist,
    album: map.album,
    genre: map.genre,
    duration: map.duration ? Number(map.duration) : undefined,
    uploader: map.uploader,
    webpage_url: map.webpage_url,
    playlist_title: map.playlist_title,
    filepath: map.filepath,
  };
}

// ---------------------------------------------------------------------------
// Enumeration (listing playlists / tracks without downloading)
// ---------------------------------------------------------------------------

export interface YtEntry {
  id: string;
  title: string;
  url?: string;
  uploader?: string;
  duration?: number;
}

export interface YtCollection {
  id?: string;
  title?: string;
  uploader?: string;
  entries: YtEntry[];
}

function toEntry(e: Record<string, unknown>): YtEntry {
  return {
    id: String(e.id ?? ""),
    title: String(e.title ?? e.id ?? "Untitled"),
    url: (e.url as string) ?? (e.webpage_url as string) ?? undefined,
    uploader:
      (e.uploader as string) ?? (e.uploader_id as string) ?? undefined,
    duration: typeof e.duration === "number" ? e.duration : undefined,
  };
}

export interface EnumerateOptions {
  /** Flat listing (don't resolve each entry fully), fast. Default true. */
  flat?: boolean;
  signal?: AbortSignal;
}

/** List a collection (playlist / channel / likes feed) or a single item. */
export async function enumerate(
  url: string,
  opts: EnumerateOptions = {},
): Promise<YtCollection> {
  const args = ["-J", "--ignore-config", "--no-warnings", "--encoding", "utf-8", ...jsRuntimeArgs()];
  if (opts.flat ?? true) args.push("--flat-playlist");
  args.push(url);

  let stdout: string;
  try {
    ({ stdout } = await execa(resolvedYtDlpPath(), args, { env: toolEnv(), cancelSignal: opts.signal }));
  } catch (e) {
    // Enumeration is deliberately anonymous; never present yt-dlp's generic
    // cookies advice as a missing JukeboxCli configuration requirement.
    if (isYouTubeLookup(url)) throw ytDlpLookupError(e, false);
    // Surface yt-dlp's own "ERROR: ..." line instead of the raw execa dump.
    const err = e as { stderr?: string };
    const match = err.stderr?.match(/ERROR:\s*(.+)/);
    if (match) throw new Error(match[1]?.trim());
    throw e;
  }
  const data = JSON.parse(stdout) as Record<string, unknown>;
  const entries = data.entries;
  const id = data.id as string | undefined;
  const title = data.title as string | undefined;
  if (Array.isArray(entries)) {
    return {
      id, title,
      uploader: (data.uploader as string) ?? (data.uploader_id as string),
      entries: entries
        .filter((e): e is Record<string, unknown> => Boolean(e))
        .map(toEntry),
    };
  }
  return {
    id, title,
    entries: [toEntry(data)],
  };
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

export interface DownloadParams {
  url: string;
  config: Config;
  /** Top-level folder name, e.g. "YouTube" | "SoundCloud" | "Spotify". */
  sourceLabel: string;
  /** Force the output filename stem (e.g. "Artist - Title"). For Spotify. */
  fixedStem?: string;
  /** Force the playlist folder name. For Spotify. */
  playlistName?: string;
  /** Normalized handle owning this collection (its folder segment). */
  owner?: string;
  /** Abort the download (stops its owned yt-dlp/ffmpeg process group). */
  signal?: AbortSignal;
  /** Verified staging directories already owned by this job (from DownloadQueue). */
  ownedStages?: readonly StageRecord[];
  /** Invoked as soon as this attempt claims or creates its exclusive stage dir. */
  onStageClaimed?: (record: StageRecord) => void;
}

export interface DownloadResult {
  status: "downloaded" | "already" | "canceled" | "ratelimited";
  meta?: TrackMeta;
  /** Sanitised yt-dlp tail retained for diagnostics when a rate limit pauses the queue. */
  error?: string;
}

/** Whether an error looks like the platform rate-limiting / bot-gating us. */
export function isRateLimitError(text: string): boolean {
  return /HTTP Error 429|Too Many Requests|rate.?limit|sign in to confirm|not a bot|temporarily blocked/i.test(
    text,
  );
}

/**
 * Publish a staged download exclusively to its destination. If an existing file
 * occupies the destination, leave it completely untouched: identical bytes yield
 * "already", while a distinct recording lands at a unique sibling filename.
 */
async function publishStagedDownload(
  stagedFile: string,
  finalPath: string,
  trackId: string,
  signal?: AbortSignal,
): Promise<{ status: "published"; filepath: string } | { status: "already" }> {
  await fs.mkdir(path.dirname(finalPath), { recursive: true });
  if (signal?.aborted) throw new Error("aborted");
  try {
    await publishExclusive(stagedFile, finalPath);
    return { status: "published", filepath: finalPath };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (await sameContents(stagedFile, finalPath, signal).catch(() => false)) {
    return { status: "already" };
  }
  const dir = path.dirname(finalPath);
  const ext = path.extname(finalPath);
  const stem = path.basename(finalPath, ext);
  const candidates: string[] = [];
  if (trackId) {
    const tagged = `${stem} [${sanitizeName(trackId)}]${ext}`;
    if (tagged !== path.basename(finalPath)) candidates.push(path.join(dir, tagged));
  }
  for (let n = 2; n <= 100; n++) {
    candidates.push(path.join(dir, `${stem} (${n})${ext}`));
  }
  for (const candidate of candidates) {
    if (signal?.aborted) throw new Error("aborted");
    try {
      await publishExclusive(stagedFile, candidate);
      return { status: "published", filepath: candidate };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("A different file already exists at the download destination");
}

async function resolveDownloadStageDir(
  params: DownloadParams,
  destBase: string,
  defaultStageDir: string,
  defaultStageName: string,
): Promise<string> {
  const ownedStages = params.ownedStages;
  if (!ownedStages) {
    await fs.mkdir(defaultStageDir, { recursive: true });
    const st = await fs.lstat(defaultStageDir).catch(() => undefined);
    if (st?.isDirectory()) {
      params.onStageClaimed?.({ dir: defaultStageDir, name: defaultStageName, dev: st.dev, ino: st.ino });
    }
    return defaultStageDir;
  }

  const resolvedBase = path.resolve(destBase);
  const resolvedDefault = path.resolve(defaultStageDir);

  // 1. Reuse an exclusively owned stage directory already living in destBase
  //    (including a fallback exclusive dir allocated after a prior move conflict).
  for (const rec of ownedStages) {
    if (rec.mergedFiles?.length || rec.dev === undefined || rec.ino === undefined) continue;
    if (path.resolve(path.dirname(rec.dir)) !== resolvedBase) continue;
    const st = await fs.lstat(rec.dir).catch(() => undefined);
    if (st?.isDirectory() && st.dev === rec.dev && st.ino === rec.ino) {
      params.onStageClaimed?.({ dir: rec.dir, name: rec.name, dev: st.dev, ino: st.ino });
      return rec.dir;
    }
  }

  // 2. Try to create the deterministic stage directory exclusively.
  await fs.mkdir(resolvedBase, { recursive: true });
  try {
    await fs.mkdir(resolvedDefault);
    const st = await fs.lstat(resolvedDefault);
    params.onStageClaimed?.({ dir: resolvedDefault, name: defaultStageName, dev: st.dev, ino: st.ino });
    return resolvedDefault;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }

  // 3. Deterministic stage already exists: reuse ONLY if proven exclusively
  //    owned by this job (matching verified dev/ino, or legacy record at same dir).
  const existing = await fs.lstat(resolvedDefault).catch(() => undefined);
  if (existing?.isDirectory()) {
    const proven = ownedStages.some(rec => {
      if (rec.mergedFiles?.length) return false;
      if (rec.dev !== undefined && rec.ino !== undefined) {
        return existing.dev === rec.dev && existing.ino === rec.ino;
      }
      return path.resolve(rec.dir) === resolvedDefault;
    });
    if (proven) {
      params.onStageClaimed?.({ dir: resolvedDefault, name: defaultStageName, dev: existing.dev, ino: existing.ino });
      return resolvedDefault;
    }
  }

  // 4. Occupied by an unowned or merged stage directory (e.g. another profile's
  //    partial after a skipped move conflict): allocate a fresh exclusive stage
  //    directory so this job downloads cleanly from byte 0 without touching it.
  const fresh = await allocateExclusiveStageDir(resolvedBase);
  params.onStageClaimed?.(fresh);
  return fresh.dir;
}

/** Download a single track with yt-dlp, streaming progress as it runs. */
export async function downloadTrack(
  params: DownloadParams,
  onProgress?: (p: DownloadProgress) => void,
): Promise<DownloadResult> {
  if (params.signal?.aborted) return { status: "canceled" };

  // Stage every download and post-process inside an exclusively job-owned
  // directory protected by a per-stage lock so concurrent jobs or skipped move
  // conflicts can never append to an unrelated .part file.
  const { destBase, stageDir: defaultStageDir, stageName: defaultStageName, custom } = stageLocationFor(params);
  let outcome: DownloadResult;
  try {
    const stageDir = await resolveDownloadStageDir(params, destBase, defaultStageDir, defaultStageName);
    outcome = await withStageLock(stageDir, async () => {
      if (params.signal?.aborted) {
        await fs.rmdir(stageDir).catch(() => {});
        return { status: "canceled" } as DownloadResult;
      }
      await fs.mkdir(stageDir, { recursive: true });
      let cleanupStage = false;
      try {
        return await runStagedDownload(params, destBase, stageDir, custom, onProgress, () => {
          cleanupStage = true;
        });
      } finally {
        if (cleanupStage) {
          await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    }, params.signal);
  } catch (error) {
    if (params.signal?.aborted) return { status: "canceled" };
    throw error;
  }
  return outcome;
}

async function runStagedDownload(
  params: DownloadParams,
  destBase: string,
  stageDir: string,
  custom: { destBase: string; relTpl: string } | undefined,
  onProgress: ((p: DownloadProgress) => void) | undefined,
  markCleanup: () => void,
): Promise<DownloadResult> {
  const { url, config, sourceLabel, fixedStem, playlistName, owner } = params;
  {
    const outTpl = custom
      ? path.join(stageDir, custom.relTpl)
      : fixedStem
        ? outputTemplateFixed(
            stageDir,
            sourceLabel,
            playlistName ?? "Singles",
            fixedStem,
          )
        : playlistName
          ? outputTemplateInFolder(stageDir, sourceLabel, playlistName, owner)
          : outputTemplate(stageDir, sourceLabel, owner);

    const progTpl =
      "download:SCPROG\t%(progress.status)s\t%(progress.downloaded_bytes)s\t%(progress.total_bytes)s\t%(progress.total_bytes_estimate)s\t%(progress.speed)s\t%(progress.eta)s";
    // The download phase of a typical track is over in under a second; the
    // post-processors (extract, tag, embed cover, move) then run for several
    // seconds in total silence. This template makes each step report, so rows
    // show live "converting / tagging" instead of freezing at "starting…".
    const postTpl = "postprocess:SCPOST\t%(progress.status)s\t%(progress.postprocessor)s";
    // A single JSON object escapes tabs and line breaks inside all fields.
    const metaTpl = `after_move:SCMETA\t%(.{${META_FIELDS.join(",")}})j`;

    const args: string[] = [
      ...jsRuntimeArgs(),
      ...cookieArgs(config),
      "--ffmpeg-location",
      ffmpegPath(),
      "--encoding",
      "utf-8",
      "--no-colors",
      "--newline",
      // yt-dlp prints progress only on a TTY; spawned through a pipe (as here)
      // it stays silent without this, and every row sits at "starting…".
      "--progress",
      "--no-playlist",
      // Filter rejection must be distinct from an already-saved exit (0).
      "--break-match-filters",
      "!is_live",
      "--no-simulate",
      ...(config.reencodeAudio && config.audioFormat && config.audioFormat !== "best" ? ["--no-quiet"] : []),
      "--ignore-config",
      "--continue",
      // Gentle pacing so big batches are far less likely to get rate-limited.
      ...extraDownloadArgs(config),
      "--embed-metadata",
      "--embed-thumbnail",
      ...audioFormatArgs(config),
      "-o",
      outTpl,
      "--progress-template",
      progTpl,
      "--progress-template",
      postTpl,
      "--print",
      metaTpl,
      url,
    ];

    const subprocess = execa(process.execPath, ["-e", DOWNLOAD_RUNNER, resolvedYtDlpPath(), ...args], {
      env: toolEnv(),
      buffer: false,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      reject: false,
      cancelSignal: params.signal,
    });

    let meta: TrackMeta | undefined;
    let rejectedLive = false;
    let metadataReceived = false;
    let skippedExtract = false;
    // Non-progress output, kept only for the failure message tail: a rolling
    // window suffices (the last lines name the error), and a warning-spewing
    // download must not grow the buffer for its whole runtime.
    const errLines: string[] = [];
    const handle = (line: string): void => {
      if (line.includes("does not pass filter (!is_live)")) rejectedLive = true;
      if (line.includes("[ExtractAudio] Not converting audio")) skippedExtract = true;
      if (line.startsWith("SCPROG\t") || line.startsWith("SCPOST\t")) {
        const p = parseProgress(line);
        if (p && onProgress) onProgress(p);
      } else if (line.startsWith("SCMETA\t")) {
        metadataReceived = true;
        meta = parseMeta(line);
      } else if (line.trim()) {
        errLines.push(line);
        if (errLines.length > 50) errLines.shift();
      }
    };

    const readers = [subprocess.stdout!, subprocess.stderr!].map(input =>
      readline.createInterface({ input, crlfDelay: Infinity }).on("line", handle),
    );
    let result;
    try {
      result = await subprocess;
    } catch (e) {
      if (params.signal?.aborted) return { status: "canceled" };
      throw e;
    } finally {
      for (const reader of readers) reader.close();
    }

    if (params.signal?.aborted) {
      return { status: "canceled" };
    }
    // yt-dlp uses 101 for a break-match-filter rejection, even in quiet mode.
    if (result.exitCode === 101 || rejectedLive) {
      markCleanup();
      throw new Error(LIVE_DOWNLOAD_ERROR);
    }
    if (result.exitCode !== 0) {
      const msg = errLines.slice(-5).join(" | ");
      if (isRateLimitError(msg)) return { status: "ratelimited", error: msg };
      throw new Error(`yt-dlp failed (exit ${result.exitCode}): ${msg}`);
    }
    if (meta) {
      const stageReal = await fs.realpath(stageDir);
      const stagedReal = meta.filepath ? await fs.realpath(meta.filepath).catch(() => undefined) : undefined;
      const rel = stagedReal ? path.relative(stageReal, stagedReal) : "";
      const ownedInStage = Boolean(
        stagedReal && rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel),
      );
      if (ownedInStage && stagedReal) {
        // yt-dlp skips ExtractAudio whenever the source already shares the target
        // container, ignoring ExtractAudio+ffmpeg_o. Because the file lives inside
        // our job-owned staging directory, forcing one ffmpeg encode here can never
        // touch an existing destination file.
        const fmt = config.audioFormat;
        if (config.reencodeAudio && skippedExtract && fmt && fmt !== "best") {
          const spec = ffmpegReencodeSpec(fmt, config.audioQuality);
          if (spec) {
            onProgress?.({ status: "started", percent: 100, postprocessor: "ExtractAudio" });
            const tmp = path.join(path.dirname(stagedReal), `.${randomUUID()}.tmp`);
            try {
              const enc = await execa(
                ffmpegPath(),
                ["-y", "-i", stagedReal, ...spec.args, "-f", spec.muxer, tmp],
                { env: toolEnv(), reject: false, cancelSignal: params.signal },
              );
              if (params.signal?.aborted) return { status: "canceled" };
              if (enc.exitCode !== 0) {
                throw new Error(`ffmpeg re-encode failed (exit ${enc.exitCode}): ${enc.stderr.slice(-200)}`);
              }
              await fs.rename(tmp, stagedReal);
            } catch (error) {
              if (params.signal?.aborted) return { status: "canceled" };
              throw error;
            } finally {
              await fs.rm(tmp, { force: true }).catch(() => {});
            }
          }
        }
        const finalPath = path.join(destBase, rel);
        try {
          const pub = await publishStagedDownload(stagedReal, finalPath, meta.id, params.signal);
          markCleanup();
          if (pub.status === "already") {
            onProgress?.({ status: "done", percent: 100 });
            return { status: "already" };
          }
          meta = { ...meta, filepath: pub.filepath };
        } catch (error) {
          if (params.signal?.aborted) return { status: "canceled" };
          throw error;
        }
      } else {
        markCleanup();
      }
      onProgress?.({ status: "done", percent: 100 });
      return { status: "downloaded", meta };
    }
    if (metadataReceived) throw new Error("Invalid yt-dlp download metadata");
    markCleanup();
    return { status: "already" };
  }
}
