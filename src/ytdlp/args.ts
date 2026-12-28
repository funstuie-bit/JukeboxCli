import path from "node:path";
import type { Config } from "../config/config";

const audioCodecs = new Map([
  ["mp3", "libmp3lame"], ["flac", "flac"], ["wav", "pcm_s16le"],
  ["m4a", "aac"], ["aac", "aac"], ["opus", "libopus"], ["vorbis", "libvorbis"],
]);

const audioMuxers = new Map([
  ["mp3", "mp3"], ["flac", "flac"], ["wav", "wav"],
  ["m4a", "ipod"], ["aac", "adts"], ["opus", "opus"], ["vorbis", "ogg"],
]);

const aacVbrBitrates = ["256k", "224k", "192k", "160k", "144k", "128k", "112k", "96k", "80k", "64k", "48k"];
const opusVbrBitrates = ["192k", "160k", "144k", "128k", "112k", "96k", "80k", "64k", "56k", "48k", "32k"];

/**
 * Build single-pass ffmpeg re-encode arguments when yt-dlp skips ExtractAudio
 * because the downloaded stream already matches the requested container.
 */
export function ffmpegReencodeSpec(
  format: string,
  quality = "0",
): { codec: string; muxer: string; args: string[] } | undefined {
  const codec = audioCodecs.get(format);
  const muxer = audioMuxers.get(format);
  if (!codec || !muxer) return undefined;

  const q = quality.trim() || "0";
  const isBitrate = /^\d+[kKmM]$/.test(q);
  const level = Math.max(0, Math.min(10, Math.round(Number(q))));
  const qualityArgs: string[] = [];
  if (format === "mp3") {
    qualityArgs.push(...(isBitrate ? ["-b:a", q] : ["-q:a", String(Number.isFinite(Number(q)) ? level : 0)]));
  } else if (format === "vorbis") {
    qualityArgs.push(...(isBitrate ? ["-b:a", q] : ["-q:a", String(Number.isFinite(Number(q)) ? 10 - level : 10)]));
  } else if (format === "m4a" || format === "aac") {
    qualityArgs.push("-b:a", isBitrate ? q : aacVbrBitrates[Number.isFinite(Number(q)) ? level : 0]!);
  } else if (format === "opus") {
    qualityArgs.push("-b:a", isBitrate ? q : opusVbrBitrates[Number.isFinite(Number(q)) ? level : 0]!);
  }

  const keepCover = format === "mp3" || format === "m4a" || format === "flac";
  const args = [
    ...(keepCover ? ["-map", "0", "-c:v", "copy"] : ["-map", "0:a", "-vn"]),
    "-map_metadata", "0",
    "-c:a", codec,
    ...qualityArgs,
    ...(format === "mp3" ? ["-id3v2_version", "3"] : []),
  ];
  return { codec, muxer, args };
}

/** yt-dlp audio extraction args: configurable format + quality. */
export function audioFormatArgs(config?: Pick<Config, "audioFormat" | "audioQuality" | "formatString" | "reencodeAudio">): string[] {
  const args = ["-x"];
  if (config?.formatString) args.push("-f", config.formatString);
  const fmt = config?.audioFormat ?? "best";
  const quality = config?.audioQuality ?? "0";
  if (fmt && fmt !== "best") {
    args.push("--audio-format", fmt);
    // Force the requested encoder when yt-dlp would stream-copy audio.
    // Restrict it to audio extraction so later artwork and tagging steps
    // cannot accidentally re-encode the result a second time.
    const codec = audioCodecs.get(fmt);
    if (config?.reencodeAudio && codec) {
      args.push("--postprocessor-args", `ExtractAudio+ffmpeg_o:-c:a ${codec}`);
    }
  }
  if (quality && (quality !== "0" || config?.reencodeAudio)) {
    args.push("--audio-quality", quality);
  }
  return args;
}

/** Cookie args for yt-dlp, if cookies are configured.
 *  cookiesFromBrowser takes precedence over cookiesFile. */
export function cookieArgs(config?: Pick<Config, "cookiesFile" | "cookiesFromBrowser">): string[] {
  if (config?.cookiesFromBrowser) {
    return ["--cookies-from-browser", config.cookiesFromBrowser];
  }
  if (config?.cookiesFile) {
    return ["--cookies", config.cookiesFile];
  }
  return [];
}

/** Extra download args from config (sleep, retries, embeds). */
export function extraDownloadArgs(config?: Pick<Config, "sleepInterval" | "maxSleepInterval" | "retries" | "embedSubs" | "embedChapters">): string[] {
  const args: string[] = [];
  const sleepMin = config?.sleepInterval ?? 1;
  const sleepMax = config?.maxSleepInterval ?? 3;
  args.push("--sleep-interval", String(sleepMin));
  args.push("--max-sleep-interval", String(sleepMax));
  const retries = config?.retries ?? 5;
  args.push("--retries", String(retries));
  args.push("--retry-sleep", "5");
  if (config?.embedSubs) {
    args.push("--embed-subs");
  }
  if (config?.embedChapters) {
    args.push("--embed-chapters");
  }
  return args;
}

/**
 * Output filename template:
 *   <library>/<Source>/<owner?>/<Playlist or "Singles">/<Artist> - <Title>.<ext>
 * Uses yt-dlp field alternation (artist then uploader) with sensible defaults.
 * The owner segment (the normalized handle) keeps collections from different
 * handles apart on disk.
 */
export function outputTemplate(
  libraryDir: string,
  sourceLabel: string,
  owner?: string,
): string {
  return path.join(
    libraryDir,
    sourceLabel,
    ...(owner ? [sanitizeName(owner)] : []),
    "%(playlist_title|Singles)s",
    "%(artist,uploader|Unknown Artist)s - %(track,title)s.%(ext)s",
  );
}

/** Remove characters that are illegal in filenames across OSes. */
export function sanitizeName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return !cleaned || cleaned === "." || cleaned === ".." ? "track" : cleaned;
}

/**
 * Output template with a caller-supplied folder but yt-dlp's own filename.
 * Used by YouTube/SoundCloud so a single-track download (which has no
 * playlist_title of its own under --no-playlist) still lands in the playlist /
 * "Liked Songs" folder it came from, instead of falling back to "Singles".
 */
export function outputTemplateInFolder(
  libraryDir: string,
  sourceLabel: string,
  playlist: string,
  owner?: string,
): string {
  return path.join(
    libraryDir,
    sourceLabel,
    ...(owner ? [sanitizeName(owner)] : []),
    sanitizeName(playlist),
    "%(artist,uploader|Unknown Artist)s - %(track,title)s.%(ext)s",
  );
}

/**
 * Output template with caller-supplied playlist + filename (used by Spotify,
 * where names come from Spotify rather than the matched YouTube video).
 */
export function outputTemplateFixed(
  libraryDir: string,
  sourceLabel: string,
  playlist: string,
  stem: string,
): string {
  return path.join(
    libraryDir,
    sourceLabel,
    sanitizeName(playlist),
    `${sanitizeName(stem)}.%(ext)s`,
  );
}
