import { execa } from "execa";
import { resolvedYtDlpPath } from "../bin/ytdlp-fetch";
import { jsRuntimeArgs, toolEnv } from "../bin/binaries";
import { cookieArgs } from "../ytdlp/args";
import { ytDlpLookupError } from "../ytdlp/errors";
import { validChapters } from "./audio-tools";
import { logEvent } from "../diagnostics/log";
import type { Config } from "../config/config";
import { isHttpUrl, StreamResolutionError, type MediaResolver, type ResolvedMedia, type PlaybackMode } from "./media";
import { parseRemoteTrackId, resolveServerMedia, type MediaServerConfig } from "../sources/media-server";

function safeHeaders(value: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (value && typeof value === "object") {
    for (const [name, content] of Object.entries(value)) {
      if (/^(user-agent|referer|origin|accept|accept-language)$/i.test(name) && typeof content === "string" && !/[\r\n]/.test(content)) headers[name] = content;
    }
  }
  return headers;
}

function streamExpiry(url: string, now: number): number {
  const expiry = Number(new URL(url).searchParams.get("expire")) * 1000;
  return expiry > 0 && Number.isFinite(expiry) ? expiry - 30_000 : now + 5 * 60_000;
}

/** Sanitise extractor output: signed URLs stay in memory and never in errors. */
export function resolvedMedia(info: Record<string, unknown>, now = Date.now(), mode: PlaybackMode = "audio"): ResolvedMedia {
  const formats = Array.isArray(info.requested_formats)
    ? info.requested_formats.filter((f): f is Record<string, unknown> => !!f && typeof f === "object") : [];
  const video = mode === "video" ? formats.find(f => typeof f.vcodec === "string" && f.vcodec !== "none") : undefined;
  // HLS audio selections can omit acodec until demuxing. vcodec=none still
  // identifies the selected audio-only member; don't silently discard it.
  const audio = video ? formats.find(f => f.vcodec === "none" && (f.acodec === undefined || (typeof f.acodec === "string" && f.acodec !== "none"))) : undefined;
  const selected = video ?? info;
  if (mode === "video" && selected.vcodec === "none") throw new StreamResolutionError("no-video");
  if (!isHttpUrl(selected.url)) throw new StreamResolutionError(selected.url ? "invalid-url" : "no-stream");
  if (audio && !isHttpUrl(audio.url)) throw new StreamResolutionError("invalid-url");
  const headers = safeHeaders(info.http_headers);
  for (const [name, value] of Object.entries(safeHeaders(selected.http_headers))) {
    const key = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase()) ?? name;
    headers[key] = value;
  }
  // mpv's loadfile options apply to both streams. Refuse conflicting headers
  // rather than quietly sending one stream the other's credentials/settings.
  for (const [name, value] of Object.entries(safeHeaders(audio?.http_headers))) {
    const key = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase()) ?? name;
    if (headers[key] !== undefined && headers[key] !== value) throw new StreamResolutionError("incompatible-headers");
    headers[key] = value;
  }
  const audioUrl = audio?.url as string | undefined;
  const expiresAt = Math.min(now + 5 * 60_000, streamExpiry(selected.url, now), audioUrl ? streamExpiry(audioUrl, now) : Infinity);
  return { url: selected.url, ...(audioUrl ? { audioUrl } : {}), headers, expiresAt };
}

/** Build a yt-dlp format selector that prefers creator original audio (avoiding AI auto-dubs) when enabled. */
export function youtubeFormatSelector(
  mode: PlaybackMode,
  preferHlsAudio: boolean,
  preferOriginalAudio = true,
  preferredLang?: string,
): string {
  const safeLang = preferredLang && /^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,4})?$/.test(preferredLang) ? preferredLang : undefined;
  const audioPref = safeLang
    ? `[language^=${safeLang}]`
    : preferOriginalAudio
      ? "[format_note*=original]"
      : "";
  if (mode === "video") {
    const parts: string[] = [];
    if (preferHlsAudio) {
      if (audioPref) parts.push(`bestvideo[protocol^=m3u8]+bestaudio[protocol^=m3u8]${audioPref}`);
      parts.push("bestvideo[protocol^=m3u8]+bestaudio[protocol^=m3u8]");
      parts.push("best[protocol^=m3u8]");
      if (audioPref) parts.push(`bestvideo+bestaudio[protocol^=m3u8]${audioPref}`);
      parts.push("bestvideo+bestaudio[protocol^=m3u8]");
    }
    if (audioPref) parts.push(`bestvideo+bestaudio${audioPref}`);
    parts.push("bestvideo+bestaudio", "best", "bestvideo");
    return parts.join("/");
  }
  const parts: string[] = [];
  if (preferHlsAudio) {
    if (audioPref) parts.push(`bestaudio[protocol^=m3u8]${audioPref}`);
    parts.push("bestaudio[protocol^=m3u8]");
  }
  if (audioPref) parts.push(`bestaudio${audioPref}`);
  parts.push("bestaudio", "best");
  return parts.join("/");
}

export function createStreamResolver(
  config: () => Promise<Config>,
  getServer?: (id: string) => MediaServerConfig | undefined,
): MediaResolver {
  const cache = new Map<string, ResolvedMedia>();
  let cookieSelection: string | undefined;
  return async (track, signal, fresh = false, mode = "audio", options) => {
    if (!isHttpUrl(track.streamUrl)) throw new Error("Only HTTP(S) stream links are supported.");
    signal.throwIfAborted();
    const remote = parseRemoteTrackId(track.id);
    if (remote) {
      const server = getServer?.(remote.serverId);
      if (!server) throw new StreamResolutionError("authentication");
      return resolveServerMedia(server, remote.itemId);
    }
    if (track.streamType === "direct" || track.streamType === "radio") {
      return { url: track.streamUrl, expiresAt: Infinity };
    }
    const cfg = await config();
    signal.throwIfAborted();
    const audioKey = `${cfg.preferOriginalAudio !== false ? "orig" : "any"}:${cfg.preferredAudioLang ?? ""}`;
    const cacheKey = `${options?.withoutCookies ? "anonymous" : "configured"}:${mode}:${audioKey}:${track.streamUrl}`;
    const cookies = options?.withoutCookies ? [] : cookieArgs(cfg);
    const selectedCookies = JSON.stringify(cookieArgs(cfg));
    if (selectedCookies !== cookieSelection) { cache.clear(); cookieSelection = selectedCookies; }
    const cached = cache.get(cacheKey);
    if (!fresh && cached && cached.expiresAt > Date.now()) return cached;
    signal.throwIfAborted();
    try {
      // Some YouTube direct HTTPS video or audio links resolve successfully but
      // return HTTP 403 when mpv opens them. The single fresh retry switches to
      // HLS (m3u8) video + audio first without dropping configured cookies.
      const preferHlsAudio = fresh && track.source === "youtube";
      const format = track.source === "youtube"
        ? youtubeFormatSelector(mode, preferHlsAudio, cfg.preferOriginalAudio !== false, cfg.preferredAudioLang)
        : mode === "video" ? "bestvideo+bestaudio/best/bestvideo" : "bestaudio/best";
      const { stdout } = await execa(resolvedYtDlpPath(), [
        "--ignore-config", "--no-warnings", "--no-playlist", "--skip-download", "--dump-single-json",
        "--format", format, "--socket-timeout", "15", "--retries", "1",
        ...jsRuntimeArgs(), ...cookies, "--", track.streamUrl,
      ], { env: toolEnv(), cancelSignal: signal, timeout: 45_000, maxBuffer: 64 * 1024 * 1024 });
      signal.throwIfAborted();
      const info = JSON.parse(stdout);
      const media = resolvedMedia(info, Date.now(), mode);
      media.chapters = validChapters(Array.isArray(info.chapters) ? info.chapters.map((c: any) => ({ time: c?.start_time, title: c?.title })) : []);
      media.metadata = {
        title: typeof info.title === "string" ? info.title : track.title,
        artist: typeof info.artist === "string" ? info.artist : typeof info.uploader === "string" ? info.uploader : track.artist,
        durationSec: typeof info.duration === "number" && Number.isFinite(info.duration) && info.duration >= 0 ? info.duration : undefined,
        thumbnailUrl: isHttpUrl(info.thumbnail) ? info.thumbnail : track.thumbnailUrl,
        isLive: info.is_live === true || info.live_status === "is_live",
      };
      if (cookieSelection === selectedCookies) {
        if (cache.size >= 100) cache.delete(cache.keys().next().value!);
        cache.set(cacheKey, media);
      }
      return media;
    } catch (error) {
      signal.throwIfAborted();
      const e = error as { code?: unknown; shortMessage?: unknown; stderr?: unknown } | null;
      const errLine = typeof e?.stderr === "string"
        ? e.stderr.split(/\r?\n/).find(l => /\bERROR:/i.test(l)) ?? e.stderr.split(/\r?\n/)[0] ?? ""
        : "";
      const summary = [typeof e?.code === "string" ? e.code : "", errLine || (typeof e?.shortMessage === "string" ? e.shortMessage : "")].filter(Boolean).join(" · ");
      if (summary) void logEvent("player", `Stream lookup failed (${mode}): ${summary.slice(0, 300)}`);
      throw ytDlpLookupError(error, cookies.length > 0);
    }
  };
}
