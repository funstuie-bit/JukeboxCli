import { promises as fs } from "node:fs";
import path from "node:path";
import { execa } from "execa";
import { ffmpegPath, toolEnv } from "../bin/binaries";
import { randomUUID } from "node:crypto";
import { publishExclusive } from "./file-safety";
import { logDownloadFailure } from "../diagnostics/log";
import { SOURCE_LABELS, type Track } from "./types";
import type { Library } from "./library";
import { AUDIO_EXTS } from "./drift";

/**
 * In-place library conversion: re-encode every song into one container,
 * replacing each file where it lives. Keep originals until the output is
 * complete. Re-runs skip whatever is already in the target format.
 */

/** Formats the converter can produce (the lossy + lossless download choices). */
export type ConvertFormat = "m4a" | "mp3" | "opus" | "flac" | "wav";

/**
 * Encoder settings per target container. Bitrates sit where another
 * generation of lossy re-encoding stops being audible against sources that
 * hand us 128–256k in the first place; opus reaches the same place lower.
 * FLAC and WAV are lossless, so no bitrate applies.
 */
const ENCODER: Record<ConvertFormat, string[]> = {
  m4a: ["-c:a", "aac", "-b:a", "192k"],
  mp3: ["-c:a", "libmp3lame", "-b:a", "192k", "-id3v2_version", "3"],
  opus: ["-c:a", "libopus", "-b:a", "128k"],
  flac: ["-c:a", "flac"],
  wav: ["-c:a", "pcm_s16le"],
};

/**
 * Cover art rides along for m4a and mp3, which carry an embedded picture
 * stream. The other containers can't take one from ffmpeg, so those
 * conversions drop the video stream rather than fail on it.
 */
const ART: Record<ConvertFormat, string[]> = {
  m4a: ["-c:v", "copy"],
  mp3: ["-c:v", "copy"],
  opus: ["-vn"],
  flac: ["-vn"],
  wav: ["-vn"],
};

/** Same folder, same name, new extension: the library's layout never moves. */
export function targetPath(filePath: string, format: ConvertFormat): string {
  const dir = path.dirname(filePath);
  const stem = path.basename(filePath, path.extname(filePath));
  return path.join(dir, `${stem}.${format}`);
}

/** True when this track is not already in the target format. */
export function needsConversion(
  track: Pick<Track, "filePath">,
  format: ConvertFormat,
): boolean {
  return path.extname(track.filePath).toLowerCase() !== `.${format}`;
}

/** ffmpeg's own words for a codec this build was not compiled with. */
export function isMissingEncoder(detail: string): boolean {
  return /unknown encoder|encoder not found|could not find encoder/i.test(
    detail,
  );
}

export interface ConvertProgress {
  /** Songs actually re-encoded so far. Never counts a failure as a success. */
  converted: number;
  /** Songs ffmpeg could not convert so far. */
  failed: number;
  /** Songs that need re-encoding; already-correct ones are excluded. */
  total: number;
}

export interface ConvertResult {
  /** Files re-encoded and swapped into place. */
  converted: number;
  /** Paths ffmpeg could not convert; their originals are still there. */
  failed: string[];
  /** True when a stop was requested before the batch finished. */
  stopped: boolean;
  /**
   * This ffmpeg cannot make this format at all. ffmpeg-static packages a
   * different upstream build per OS, so rather than assume every one ships
   * libmp3lame and libopus, the first "unknown encoder" ends the run: one
   * clear answer beats the same failure repeated for every song.
   */
  missingEncoder: boolean;
}

/** Minimal spawn shape, so tests can fake ffmpeg without a real process. */
export type ConvertExec = (
  file: string,
  args: string[],
) => Promise<{ ok: boolean; errText: string }>;

async function defaultExec(
  file: string,
  args: string[],
): Promise<{ ok: boolean; errText: string }> {
  try {
    await execa(file, args, { env: toolEnv() });
    return { ok: true, errText: "" };
  } catch (e) {
    const err = e as { message?: string; stderr?: string };
    return { ok: false, errText: `${err.message ?? ""}\n${err.stderr ?? ""}` };
  }
}

/**
 * Re-encode a library into one format, in place.
 *
 * `onConverted` fires after a file is swapped so the caller can update the
 * library index. The live index guards against stale and shared entries.
 */
export async function convertTracks(
  tracks: Track[],
  format: ConvertFormat,
  opts: {
    onProgress?: (p: ConvertProgress) => void;
    libraryDir: string;
    /** Live index includes local tracks omitted from the conversion list. */
    library?: Pick<Library, "all" | "get" | "getVersion">;
    onConverted?: (track: Track, newPath: string, size: number) => void | Promise<void>;
    shouldStop?: () => boolean;
    /** Injectable spawn so tests never need a real ffmpeg. */
    exec?: ConvertExec;
  },
): Promise<ConvertResult> {
  const { onProgress, onConverted, shouldStop, exec = defaultExec } = opts;
  const pending = tracks.filter(t => t.source !== "local" && needsConversion(t, format));
  const root = await fs.realpath(opts.libraryDir);
  // Fold case conservatively on volumes where multiple spellings may alias.
  const key = (file: string) => path.resolve(file).normalize().toLowerCase();
  let version = opts.library?.getVersion();
  const claims = new Map<string, number>();
  const localFiles = new Set<string>();
  for (const row of opts.library?.all() ?? tracks) {
    const file = key(row.filePath);
    claims.set(file, (claims.get(file) ?? 0) + 1);
    if (row.source === "local") {
      const real = await fs.realpath(row.filePath).catch(() => undefined);
      if (real) localFiles.add(key(real));
    }
  }
  const progress: ConvertProgress = {
    converted: 0,
    failed: 0,
    total: pending.length,
  };
  const failed: string[] = [];
  const report = () => onProgress?.({ ...progress });
  const result = (stopped = false, missingEncoder = false): ConvertResult => ({
    converted: progress.converted, failed, stopped, missingEncoder,
  });
  report();

  for (const t of pending) {
    if (shouldStop?.()) {
      report();
      return result(true);
    }
    const relative = path.relative(opts.libraryDir, t.filePath);
    const source = path.join(root, relative);
    const target = targetPath(source, format);
    const tmp = `${target}.${randomUUID()}.tmp`;
    let started = false;
    let size: number;
    try {
      if (!path.isAbsolute(t.filePath) || !relative || path.isAbsolute(relative) ||
          relative === ".." || relative.startsWith(".." + path.sep) ||
          !Object.hasOwn(SOURCE_LABELS, t.source) || !AUDIO_EXTS.has(path.extname(source).toLowerCase()) ||
          t.preserveOriginal || claims.get(key(t.filePath)) !== 1 || localFiles.has(key(source))) {
        throw new Error("Cannot safely replace a shared or unverified original");
      }
      const before = await fs.lstat(source, { bigint: true });
      const checkSource = async () => {
        const real = await fs.realpath(source);
        const now = await fs.lstat(source, { bigint: true });
        if (real !== source || !now.isFile() || now.nlink !== 1n ||
            !t.fileSize || Number(now.size) !== t.fileSize ||
            before.dev !== now.dev || before.ino !== now.ino || before.ctimeNs !== now.ctimeNs ||
            before.mtimeNs !== now.mtimeNs || before.size !== now.size ||
            (opts.library && (opts.library.getVersion() !== version || opts.library.get(t.id) !== t))) {
          throw new Error("Conversion input changed or cannot be verified");
        }
      };
      await checkSource();
      started = true;
      const res = await exec(ffmpegPath(), [
        "-n", "-i", source,
        ...ENCODER[format],
        ...ART[format],
        // The temporary file has no audio extension to infer a muxer from.
        "-f", format === "m4a" ? "ipod" : format,
        tmp,
      ]);
      if (!res.ok) throw new Error(res.errText.trim() || "ffmpeg failed");
      const output = await fs.lstat(tmp);
      if (!output.isFile() || !output.size) throw new Error("Missing conversion output");
      await checkSource();
      await publishExclusive(tmp, target);
      const published = await fs.lstat(target);
      if (!published.isFile() || published.size !== output.size) throw new Error("Conversion output changed");
      size = published.size;
      await checkSource();
      await fs.unlink(source);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      progress.failed++;
      failed.push(t.filePath);
      await logDownloadFailure("convert", detail);
      report();
      if (isMissingEncoder(detail)) return result(false, true);
      continue;
    } finally {
      if (started && await fs.realpath(tmp).catch(() => undefined) === tmp) {
        await fs.unlink(tmp).catch(() => {});
      }
    }
    progress.converted++;
    const newPath = targetPath(t.filePath, format);
    await onConverted?.(t, newPath, size);
    // Only our own single index update can safely advance the snapshot.
    // Other changes may have added a local claim on a later file.
    if (version !== undefined && opts.library?.get(t.id)?.filePath === newPath) version++;
    report();
  }
  return result();
}
