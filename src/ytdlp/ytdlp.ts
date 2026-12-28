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
} from "./args";
import { parseProgress, type DownloadProgress } from "./progress";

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

/** Download a single track with yt-dlp, streaming progress as it runs. */
export async function downloadTrack(
  params: DownloadParams,
  onProgress?: (p: DownloadProgress) => void,
): Promise<DownloadResult> {
  if (params.signal?.aborted) return { status: "canceled" };
  const { url, config, sourceLabel, fixedStem, playlistName, owner } = params;

  // Custom output template overrides the default folder structure.
  // If set, the file lands exactly where the user specified.
  const outTpl = config.outputTemplate
    ? config.outputTemplate
    : fixedStem
      ? outputTemplateFixed(
          config.libraryDir,
          sourceLabel,
          playlistName ?? "Singles",
          fixedStem,
        )
      : playlistName
        ? outputTemplateInFolder(config.libraryDir, sourceLabel, playlistName, owner)
        : outputTemplate(config.libraryDir, sourceLabel, owner);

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
  if (result.exitCode === 101 || rejectedLive) throw new Error(LIVE_DOWNLOAD_ERROR);
  if (result.exitCode !== 0) {
    const msg = errLines.slice(-5).join(" | ");
    if (isRateLimitError(msg)) return { status: "ratelimited", error: msg };
    throw new Error(`yt-dlp failed (exit ${result.exitCode}): ${msg}`);
  }
  if (meta) {
    // yt-dlp skips ExtractAudio whenever the source already shares the target
    // container, ignoring ExtractAudio+ffmpeg_o. When --reencode is set, force
    // one single ffmpeg encode here while preserving embedded tags & cover art.
    const fmt = config.audioFormat;
    if (config.reencodeAudio && skippedExtract && fmt && fmt !== "best" && meta.filepath) {
      const spec = ffmpegReencodeSpec(fmt, config.audioQuality);
      if (spec) {
        onProgress?.({ status: "started", percent: 100, postprocessor: "ExtractAudio" });
        const tmp = path.join(path.dirname(meta.filepath), `.${randomUUID()}.tmp`);
        try {
          const enc = await execa(
            ffmpegPath(),
            ["-y", "-i", meta.filepath, ...spec.args, "-f", spec.muxer, tmp],
            { env: toolEnv(), reject: false, cancelSignal: params.signal },
          );
          if (params.signal?.aborted) return { status: "canceled" };
          if (enc.exitCode !== 0) {
            throw new Error(`ffmpeg re-encode failed (exit ${enc.exitCode}): ${enc.stderr.slice(-200)}`);
          }
          await fs.rename(tmp, meta.filepath);
        } catch (error) {
          if (params.signal?.aborted) return { status: "canceled" };
          throw error;
        } finally {
          await fs.rm(tmp, { force: true }).catch(() => {});
        }
      }
    }
    onProgress?.({ status: "done", percent: 100 });
    return { status: "downloaded", meta };
  }
  if (metadataReceived) throw new Error("Invalid yt-dlp download metadata");
  return { status: "already" };
}
