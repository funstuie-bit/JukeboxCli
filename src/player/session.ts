import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import path from "node:path";
import { paths } from "../config/paths";
import type { Playback } from "./playback";
import { isHttpUrl, streamMetadata, type StreamTrack } from "./media";

export interface ListeningSession {
  version: 1 | 2;
  streams?: Record<string, StreamTrack>;
  ids: string[];
  index: number;
  order: number[];
  backStack: number[];
  position: number;
  volume: number;
  shuffle: boolean;
  repeat: "off" | "all" | "one";
}
export const sessionFile = path.join(paths.data, "listening-session.json");

// Bound the position difference for older players and damaged checkpoints.
// Large seeks also refresh the complete v2 snapshot on the next save.
const MAX_PROGRESS_SECONDS = 60;

function readProgress(file: string, generation: string, position: number): number {
  try {
    const stat = lstatSync(file);
    // A checkpoint contains only a UUID and a number. Skip links, pipes and
    // oversized files before attempting a synchronous read during startup.
    if (!stat.isFile() || stat.size > 256) return position;
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved.generation === generation && Number.isFinite(saved.position) && saved.position >= 0 &&
        Math.abs(saved.position - position) < MAX_PROGRESS_SECONDS) return saved.position;
  } catch { /* No usable checkpoint. */ }
  return position;
}

export function readSession(file = sessionFile): ListeningSession | null {
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    if (![1, 2].includes(s.version) || (s.version === 2 && (!s.streams || typeof s.streams !== "object")) || !Array.isArray(s.ids) || s.ids.length > 10000 ||
        !s.ids.every((id: unknown) => typeof id === "string") ||
        !Number.isInteger(s.index) || s.index < -1 || s.index >= s.ids.length ||
        !Array.isArray(s.order) || s.order.length !== s.ids.length ||
        new Set(s.order).size !== s.ids.length ||
        !s.order.every((i: unknown) => Number.isInteger(i) && Number(i) >= 0 && Number(i) < s.ids.length) ||
        !Array.isArray(s.backStack) || s.backStack.length > 500 ||
        !s.backStack.every((i: unknown) => Number.isInteger(i) && Number(i) >= 0 && Number(i) < s.ids.length) ||
        !Number.isFinite(s.position) || s.position < 0 ||
        !Number.isFinite(s.volume) || s.volume < 0 || s.volume > 100 ||
        typeof s.shuffle !== "boolean" || !["off", "all", "one"].includes(s.repeat)) return null;
    if (s.version === 2) {
      if (Array.isArray(s.streams) || Object.keys(s.streams).length > 10000) return null;
      const streams: Record<string, StreamTrack> = {};
      for (const [id, value] of Object.entries(s.streams)) {
        const t = value as StreamTrack;
        if (!t || t.kind !== "stream" || t.id !== id || !id.startsWith("stream:") ||
            typeof t.title !== "string" || typeof t.sourceTrackId !== "string" ||
            !["youtube", "soundcloud", "link"].includes(t.source) || !isHttpUrl(t.streamUrl) ||
            [t.artist, t.album, t.playlist, t.addedAt].some(v => v !== undefined && typeof v !== "string") ||
            (t.thumbnailUrl !== undefined && !isHttpUrl(t.thumbnailUrl)) ||
            (t.stationWebsite !== undefined && !isHttpUrl(t.stationWebsite)) ||
            (t.streamType !== undefined && !["extractor", "direct", "radio"].includes(t.streamType)) ||
            (t.isLive !== undefined && typeof t.isLive !== "boolean") ||
            (t.durationSec !== undefined && (!Number.isFinite(t.durationSec) || t.durationSec < 0))) return null;
        streams[id] = streamMetadata(t);
      }
      s.streams = streams;
      // Only a matching, fully written checkpoint can override the position.
      // A missing, damaged or older file leaves the snapshot usable on its own.
      if (typeof s.generation === "string") {
        s.position = readProgress(`${file}.progress`, s.generation, s.position);
        delete s.generation;
      }
    }
    return s as ListeningSession;
  } catch { return null; }
}

function writeAtomic(file: string, value: unknown) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      try { unlinkSync(tmp); } catch { /* Preserve the original error. */ }
    }
    throw error;
  }
}

/** Atomic, bounded-frequency saves. Caller flushes before quitting mpv. */
export function persistListeningSession(playback: Playback, file = sessionFile) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastError: string | null = null;
  const progressFile = `${file}.progress`;
  let base: { generation: string; stat: Stats; saved: number; position: () => number | undefined } | undefined;
  const save = (closing: boolean) => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    try {
      const position = closing ? undefined : base?.position();
      if (base && position !== undefined && Math.abs(position - base.saved) < MAX_PROGRESS_SECONDS) {
        try {
          const stat = lstatSync(file);
          if (stat.ino === base.stat.ino && stat.ctimeMs === base.stat.ctimeMs && stat.size === base.stat.size) {
            writeAtomic(progressFile, { generation: base.generation, position });
            lastError = null;
            return;
          }
        } catch { /* Snapshot unavailable or checkpoint path blocked. Try a complete save. */ }
      }
      mkdirSync(path.dirname(file), { recursive: true });
      const snapshot = playback.session();
      // Keep small sessions and clean shutdowns self-contained. Large queues
      // can otherwise rewrite several megabytes on every one-second tick.
      if (!closing && snapshot.ids.length >= 256) {
        const generation = randomUUID();
        writeAtomic(file, { ...snapshot, generation });
        base = { generation, stat: lstatSync(file), saved: snapshot.position, position: playback.sessionPositionReader() };
      } else {
        writeAtomic(file, snapshot);
        if (base) {
          try { unlinkSync(progressFile); } catch { /* Already invalidated by the snapshot. */ }
          base = undefined;
        }
      }
      lastError = null;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  };
  const flush = () => save(false);
  const onState = () => {
    if (!timer) { timer = setTimeout(flush, 1000); timer.unref(); }
  };
  playback.on("state", onState);
  return {
    flush,
    get error() { return lastError; },
    close() { playback.off("state", onState); save(true); },
  };
}
