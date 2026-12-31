import { isLiveDownloadError } from "../ytdlp/live";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { logEvent, logDownloadFailure } from "../diagnostics/log";
import { basename, dirname, join, relative, resolve } from "node:path";
import { constants as fsConstants, promises as fs } from "node:fs";
import type { Config } from "../config/config";
import { setTimeout as sleep } from "node:timers/promises";
import { entryAt, PathClaimIndex, publishExclusive, sameContents } from "../library/file-safety";
import type { Library } from "../library/library";
import { libId, localTrackId, type SourceId, type Track } from "../library/types";
import type { SourceTrack } from "../sources/types";
import { fileSizeOf, playlistFromPath, trackSignature } from "../library/drift";
import { findDownloadedFile } from "../util/recover-path";
import {
  downloadTrack,
  enumerate,
  type DownloadParams,
  type DownloadResult,
} from "../ytdlp/ytdlp";
import {
  currentStageMoveSeq,
  discardDownloadStage,
  discardStageRecord,
  isValidStageName,
  isValidStageRecord,
  resolveMovedStage,
  splitOutputTemplate,
  stageLocationFor,
  type StageRecord,
  type StageTarget,
} from "../ytdlp/stage";
import { renameTrack } from "../library/rename";
import type { DownloadProgress } from "../ytdlp/progress";
import { resolveSpotifyDownloadUrl } from "../sources/spotify/resolve";
import { sanitizeName } from "../ytdlp/args";
import {
  restorableItems,
  saveQueue,
  saveQueueSync,
  type PersistedItem,
} from "./persist";

export type QueueStatus =
  | "pending"
  | "downloading"
  | "paused"
  | "done"
  | "skipped"
  | "error"
  | "canceled";

export interface QueueItem {
  id: string;
  source: SourceId;
  sourceLabel: string;
  track: Readonly<SourceTrack>;
  status: QueueStatus;
  percent: number;
  speed?: number; // bytes/sec
  eta?: number; // seconds
  error?: string;
  /**
   * Live sub-phase while downloading: "fetch" (bytes moving), or the
   * post-processor currently at work ("convert" | "tag"). Distinct from
   * `status` because these all render as one downloading row; this drives
   * the row's right-edge label so a fast download doesn't look frozen.
   */
  phase?: "fetch" | "convert" | "tag";
  /**
   * Spotify only: true when YouTube matching found no confident result and we
   * fell back to the blind ytsearch1 query, so the audio may be the wrong cut.
   * Shown as "saved, unverified" in the queue UI and exempt from auto-clear.
   */
  unverifiedMatch?: boolean;
  /** Validated relative `.jukebox-stage-<hex>` names touched by this item. */
  stageNames?: string[];
  /** Verified ownership records for stages touched by this item. */
  stageRecords?: StageRecord[];
}

export interface EnqueueInput {
  source: SourceId;
  sourceLabel: string;
  track: SourceTrack;
}

export interface QueueStats {
  total: number;
  /** Tracks considered in the current batch, including already-saved items. */
  inputTotal: number;
  /** Input tracks that were already represented in the library. */
  alreadySaved: number;
  /** Input tracks that require a real network download. */
  newTracks: number;
  done: number;
  skipped: number;
  failed: number;
  canceled: number;
  downloading: number;
  pending: number;
  paused: number;
  rateLimited: boolean;
  rateLimitReason: string;
  /** Source label whose downloads keep permanently failing, or null. */
  failingSource: string | null;
  overallPercent: number;
  /** Rough, self-correcting estimate of seconds left for the whole batch. */
  etaSeconds?: number;
}

let counter = 0;

/** Fixed number of simultaneous downloads (not user-configurable). */
const DEFAULT_CONCURRENCY = 3;

/**
 * A title that is missing or just a platform track id (a bare api-v2 stub that
 * never got real metadata). These render as "900000006" or blank in every
 * list, so indexing avoids them and a redownload attempt is allowed through as
 * a chance to heal the name.
 */
function needsTitleHeal(title: string): boolean {
  const t = title.trim();
  return !t || /^\d+$/.test(t);
}

/** First candidate that is a usable display title (present and not a bare id). */
function healthyTitle(
  ...candidates: Array<string | undefined>
): string | undefined {
  return candidates.find((t) => t !== undefined && !needsTitleHeal(t));
}

/**
 * Map a yt-dlp postprocessor name to the phase we surface on the row. The
 * started-event names the step at work ("ExtractAudio", "Metadata", ...);
 * finished events are ignored (the next started event tells the story).
 */
function phaseForPostprocessor(
  postprocessor: string,
  status: string,
): QueueItem["phase"] | undefined {
  if (status !== "started") return undefined;
  switch (postprocessor) {
    case "ExtractAudio":
    case "VideoRemuxer":
    case "FixupM4a":
    case "FixupM3u8":
      return "convert";
    default:
      return "tag";
  }
}

/**
 * Pause the whole queue after this many hard failures in a row. A cluster of
 * back-to-back failures almost always means the platform is throttling/blocking
 * us (not that the tracks are individually broken), so we stop and let the user
 * resume later instead of silently burning through the batch as "failed". Read
 * at runtime so tests can lower it.
 */
function failureStreakLimit(): number {
  return Number(process.env.SOUNDCLI_FAILURE_STREAK ?? 6);
}

/**
 * Permanent failures in a row from one source before we hint that the
 * downloader itself may be stale. Genuinely dead tracks arrive scattered
 * through a playlist; a broken extractor 404s everything at once.
 */
const PERMANENT_STREAK_NOTICE = 5;

/**
 * Newest error and unverified-match rows kept in the list. Both stay visible
 * until the user clears them, but a marathon session of failing batches must
 * not grow the queue without bound; evicted rows fold into the cleared
 * counters so the totals stay honest.
 */
const RETAINED_ROWS_CAP = 200;

/** rateLimitReason while the queue is parked waiting for the audio engine. */
export const WAITING_FOR_TOOLS = "waiting for tools";
/** rateLimitReason when the platform said so outright (429 / "too many"). */
export const RATE_LIMITED = "rate limited";
/** rateLimitReason when the queue parked on repeated generic failures. */
export const TOO_MANY_FAILURES = "too many failures";
/** rateLimitReason when the media host 403'd the bytes themselves. */
export const SOURCE_BLOCKING = "source blocking";
/** rateLimitReason when everything failing is individually dead. */
export const TRACKS_MISSING = "tracks missing";

/**
 * Whether a failure is the track's fault rather than the platform's mood:
 * removed, private, region-locked, copy-protected, or plain missing. These
 * still count toward automatic pausing but never trigger a retry.
 */
export function isPermanentTrackError(text: string): boolean {
  return /unavailable|private|removed|does not exist|404|not available in your country|geo.?restrict|drm/i.test(
    text,
  );
}

/**
 * A 403 on the media URL: the source handed over the metadata and then
 * refused the bytes. YouTube's throttle takes exactly this shape here —
 * never a 429 — and it clears on its own within minutes, so it gets its own
 * backoff instead of burning retries into the cooldown.
 */
export function isSourceBlockedError(text: string): boolean {
  return /HTTP Error 403|\bforbidden\b/i.test(text);
}

/**
 * Jittered waits after a source block, in ms, by attempt. A 403 cooldown
 * clears in minutes, so sub-second backoffs spend every attempt inside it
 * and fail tracks that would have worked shortly after.
 */
const BLOCKED_WAITS: readonly (readonly [number, number])[] = [
  [3_000, 8_000],
  [15_000, 30_000],
];

/**
 * How long to wait before trying a source-blocked track again. Randomized
 * inside the window because parallel workers get blocked together: an
 * identical backoff would send them all back at the same instant and rebuild
 * the burst that got them blocked.
 */
export function blockedBackoffMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const [lo, hi] = BLOCKED_WAITS[Math.min(attempt, BLOCKED_WAITS.length - 1)]!;
  return Math.round(lo + random() * (hi - lo));
}

/**
 * Which halt a failure streak earned, named after the failure that tripped
 * it. The banner says which one instead of blaming a rate limit for all of
 * them; "rate limited" is only ever set when the platform actually said so.
 */
function streakReason(error: string): string {
  if (isSourceBlockedError(error)) return SOURCE_BLOCKING;
  if (isPermanentTrackError(error)) return TRACKS_MISSING;
  return TOO_MANY_FAILURES;
}

/**
 * Concurrent download queue. Emits "update" on any change. Skips tracks already
 * in the library or already queued (no song downloads twice), records finished
 * downloads in the library, and supports instant cancel (kills yt-dlp).
 */
export class DownloadQueue extends EventEmitter {
  private items: QueueItem[] = [];
  private active = 0;
  private stopped = false;
  private clearedDone = 0;
  private clearedSkipped = 0;
  private clearedFailed = 0;
  private clearedCanceled = 0;
  private batchInputTotal = 0;
  private batchAlreadySaved = 0;
  private batchNewTracks = 0;
  private readonly controllers = new Map<string, AbortController>();
  /** A resume can arrive before an in-flight pause finishes aborting. */
  private readonly pausing = new Map<string, "paused" | "pending">();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Items that just finished ("done"/"skipped") and are flashing their final
   * state for a moment before being removed. Bounded at 24 rows so
   * a burst of completions can't hold rows beyond a few screens' worth.
   */
  private retained = new Set<QueueItem>();
  /** Set when the platform rate-limited us and we paused the queue. */
  private rateLimited = false;
  private rateLimitReason = "";
  /** Wall-clock start of the current run window (null while idle), for the ETA. */
  private runStartedAt: number | null = null;
  /** `done` count when the current run window began, so the ETA rate is per-run. */
  private runDoneBaseline = 0;
  /** Hard failures in a row; trips the auto-pause circuit breaker. */
  private consecutiveErrors = 0;
  /**
   * One download at a time until something succeeds. Set by a source block:
   * several workers crowding a host that is already refusing is what turns
   * a short cooldown into a batch of failures.
   */
  private blockedUntilSuccess = false;
  /** Consecutive permanent (dead-track) failures, per source label. */
  private permanentStreaks = new Map<string, number>();
  /**
   * Source label whose downloads keep permanently failing (a one-line UI
   * notice). Informational only: the queue never pauses for it, and retrying
   * with `f` keeps it up, since retrying on a stale tool fails identically.
   */
  private failingSource: string | null = null;
  private suspended = false;
  /**
   * Aborts the in-flight "gather" (the UI enumerating selected playlists and
   * streaming their tracks in via enqueue). Cancelling/clearing the queue trips
   * it so a still-running enumeration of a *canceled* batch can't keep feeding
   * (and reviving) the queue. A fresh Add starts a new, un-aborted session.
   */
  private gatherController: AbortController | null = null;
  /**
   * trackSignature of every library entry, for the cross-source "same song"
   * dedupe. A full library walk per enqueue call is quadratic on a
   * multi-playlist "download all" (one enqueue per gathered playlist), so the
   * set is rebuilt only when the library version has moved since the last
   * build. Per-call additions layer into a separate set, never into this one.
   */
  private librarySignatures: Set<string> | null = null;
  private librarySignaturesVersion = -1;

  // Each arriving playlist extends these sets. Discard them when a row leaves
  // the queue, changes identity or starts/stops blocking duplicates. Rebuilding
  // lazily also covers multiple rows with the same key after pause + re-add.
  private queuedKeys?: { blocked: Set<string>; signatures: Set<string> };

  constructor(
    private config: Config,
    private library: Library,
    private concurrency = DEFAULT_CONCURRENCY,
    /** Awaited before each download spawns (the ffmpeg gate); injectable. */
    private ensureTools: () => Promise<void> = async () => {},
  ) {
    super();
  }

  /** Persist the unfinished queue to disk, debounced (resume across restart). */
  private scheduleSave(): void {
    if (this.suspended || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.syncPersistedStages();
      void saveQueue(this.items).catch(() => {});
    }, 300);
  }

  updateConfig(config: Config): void {
    this.config = config;
  }

  /** Read-only live rows. Change membership and status through queue methods. */
  getItems(): readonly Readonly<QueueItem>[] {
    return this.items;
  }

  get activeCount(): number {
    return this.items.filter(
      (i) => i.status === "pending" || i.status === "downloading",
    ).length;
  }

  get doneCount(): number {
    return this.items.filter(
      (i) => i.status === "done" || i.status === "skipped",
    ).length + this.clearedDone + this.clearedSkipped;
  }

  stats(): QueueStats {
    let done = this.clearedDone;
    let skipped = this.clearedSkipped;
    let failed = this.clearedFailed;
    let canceled = this.clearedCanceled;
    let downloading = 0;
    let pending = 0;
    let paused = 0;
    for (const i of this.items) {
      if (i.status === "done") done++;
      else if (i.status === "skipped") skipped++;
      else if (i.status === "error") failed++;
      else if (i.status === "canceled") canceled++;
      else if (i.status === "downloading") downloading++;
      else if (i.status === "pending") pending++;
      else if (i.status === "paused") paused++;
    }
    const total =
      this.items.length +
      this.clearedDone +
      this.clearedSkipped +
      this.clearedFailed +
      this.clearedCanceled;
    const finished = done + skipped + failed + canceled;
    return {
      total,
      inputTotal: this.batchInputTotal || total,
      alreadySaved: this.batchAlreadySaved,
      newTracks: this.batchNewTracks || Math.max(0, total - this.batchAlreadySaved),
      done,
      skipped,
      failed,
      canceled,
      downloading,
      pending,
      paused,
      rateLimited: this.rateLimited,
      rateLimitReason: this.rateLimitReason,
      failingSource: this.failingSource,
      overallPercent: total ? Math.round((finished / total) * 100) : 0,
      etaSeconds: this.estimateEta(done, downloading, pending),
    };
  }

  /**
   * Whole-batch ETA. Pending tracks have unknown size, so we estimate from
   * throughput: how long completed downloads took per track times the work left
   * (counting in-flight items by their remaining fraction). This self-corrects
   * as the run proceeds and already bakes in the parallelism. Before the first
   * track finishes we fall back to the slowest in-flight yt-dlp eta when nothing
   * is still pending; otherwise it stays undefined ("estimating…").
   */
  private estimateEta(
    done: number,
    downloading: number,
    pending: number,
  ): number | undefined {
    const remaining = downloading + pending;
    if (remaining === 0) return undefined;

    if (this.runStartedAt !== null) {
      const completedThisRun = done - this.runDoneBaseline;
      const elapsedSec = (Date.now() - this.runStartedAt) / 1000;
      if (completedThisRun > 0 && elapsedSec > 0) {
        const perTrack = elapsedSec / completedThisRun;
        let remainingTracks = pending;
        for (const i of this.items) {
          if (i.status === "downloading")
            remainingTracks += (100 - i.percent) / 100;
        }
        return perTrack * remainingTracks;
      }
    }

    // No completed-track sample yet: only the in-flight batch is estimable.
    if (pending === 0 && downloading > 0) {
      const etas = this.items
        .filter((i) => i.status === "downloading" && i.eta !== undefined)
        .map((i) => i.eta as number);
      if (etas.length) return Math.max(...etas);
    }
    return undefined;
  }

  private clearIfFinished(item: QueueItem): void {
    this.queuedKeys = undefined;
    if (item.status === "skipped" || (item.status === "done" && !item.unverifiedMatch)) {
      const idx = this.items.indexOf(item);
      if (idx !== -1) {
        // Flash "saved" briefly before the row goes, so finishing is visible
        // instead of rows silently winking out mid-batch. If too many finish
        // at once, the overflow clears immediately rather than piling rows.
        const lingerMs = Number(process.env.SOUNDCLI_LINGER_MS ?? 1200);
        if (lingerMs > 0 && this.retained.size < 24) {
          this.retained.add(item);
          setTimeout(() => {
            this.retained.delete(item);
            // The row's flash is over: actually remove it now (its index may
            // have moved since, so look it up again) and keep the counters
            // in step with the non-lingering path.
            const i = this.items.indexOf(item);
            if (i !== -1) {
              this.items.splice(i, 1);
              this.forgetStage(item);
              this.queuedKeys = undefined;
              if (item.status === "done") this.clearedDone++;
              else this.clearedSkipped++;
            }
            this.compactRetained();
            this.scheduleSave();
            this.emit("update");
          }, lingerMs);
          this.compactRetained();
          return;
        }
        this.items.splice(idx, 1);
        this.forgetStage(item);
        if (item.status === "done") this.clearedDone++;
        else this.clearedSkipped++;
      }
    }
    this.compactRetained();
  }

  /**
   * Drop rows that no longer need a line of their own: canceled items (the
   * summary counters already tell that story) and the oldest error /
   * unverified-match rows beyond the retention cap. Every eviction lands in a
   * cleared counter, so stats() and doneCount read the same before and after.
   * Items are stored in enqueue order, so the front of the array is oldest.
   */
  private compactRetained(): void {
    let canceled = 0;
    let errors = 0;
    let unverified = 0;
    for (const i of this.items) {
      if (i.status === "canceled") canceled++;
      else if (i.status === "error") errors++;
      else if (i.status === "done" && i.unverifiedMatch) unverified++;
    }
    let dropErrors = Math.max(0, errors - RETAINED_ROWS_CAP);
    let dropUnverified = Math.max(0, unverified - RETAINED_ROWS_CAP);
    if (canceled === 0 && dropErrors === 0 && dropUnverified === 0) return;
    this.items = this.items.filter((i) => {
      if (i.status === "canceled") {
        this.forgetStage(i);
        this.clearedCanceled++;
        return false;
      }
      if (i.status === "error" && dropErrors > 0) {
        dropErrors--;
        this.forgetStage(i);
        this.clearedFailed++;
        return false;
      }
      if (i.status === "done" && i.unverifiedMatch && dropUnverified > 0) {
        dropUnverified--;
        this.forgetStage(i);
        this.clearedDone++;
        return false;
      }
      return true;
    });
  }

  clearFinished(): void {
    this.queuedKeys = undefined;
    const kept: QueueItem[] = [];
    for (const i of this.items) {
      if (i.status === "pending" || i.status === "downloading" || i.status === "paused") {
        kept.push(i);
      } else {
        this.forgetStage(i);
      }
    }
    this.items = kept;
    this.clearedDone = 0;
    this.clearedSkipped = 0;
    this.clearedFailed = 0;
    this.clearedCanceled = 0;
    this.batchInputTotal = 0;
    this.batchAlreadySaved = 0;
    this.batchNewTracks = 0;
    if (this.runStartedAt !== null) {
      this.runStartedAt = Date.now();
      this.runDoneBaseline = 0;
    }
    this.emit("update");
    this.scheduleSave();
  }

  /** Empty the entire queue: abort in-flight downloads and drop every item. */
  clearAll(): void {
    this.gatherController?.abort();
    const discarded = this.items;
    for (const c of this.controllers.values()) c.abort();
    this.controllers.clear();
    this.pausing.clear();
    this.items = [];
    this.discardStagesFor(discarded);
    this.itemStageDirs.clear();
    this.queuedKeys = undefined;
    this.clearedDone = 0;
    this.clearedSkipped = 0;
    this.clearedFailed = 0;
    this.clearedCanceled = 0;
    this.batchInputTotal = 0;
    this.batchAlreadySaved = 0;
    this.batchNewTracks = 0;
    this.rateLimited = false;
    this.rateLimitReason = "";
    this.consecutiveErrors = 0;
    this.permanentStreaks.clear();
    this.failingSource = null;
    this.stopped = false;
    this.blockedUntilSuccess = false;
    this.runStartedAt = null;
    this.emit("update");
    this.scheduleSave();
  }

  /** Pause one item (downloading → kill child but keep .part; pending → hold). */
  pause(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (item) this.pauseItems([item]);
  }

  pauseAll(): void {
    const bannerChanged = this.rateLimited;
    this.rateLimited = false;
    this.rateLimitReason = "";
    this.pauseItems(this.items, bannerChanged);
  }

  // Pending rows change together. Active jobs publish their own final
  // progress when the abort settles, keeping partial files resumable.
  private pauseItems(items: readonly QueueItem[], bannerChanged = false): void {
    let changed = bannerChanged;
    const aborts: AbortController[] = [];
    for (const item of items) {
      if (item.status === "downloading") {
        const controller = this.controllers.get(item.id);
        if (!controller || (controller.signal.aborted && !this.pausing.has(item.id))) continue;
        this.pausing.set(item.id, "paused");
        aborts.push(controller);
      } else if (item.status === "pending") {
        item.status = "paused";
        item.percent = 0;
        changed = true;
      }
    }
    // Abort listeners run synchronously and can enqueue more tracks. Finish
    // the batch and release duplicate keys before handing control back.
    if (changed) this.queuedKeys = undefined;
    for (const controller of aborts) controller.abort();
    if (!changed) return;
    this.emit("update");
    this.scheduleSave();
  }

  /** Resume one paused item. */
  resume(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (item) this.requeueItems([item], "paused");
  }

  resumeAll(): void {
    this.requeueItems(this.items, "paused");
  }

  /** Re-queue everything that failed (clears the error). */
  retryFailed(): void {
    this.requeueItems(this.items, "error");
  }

  // Make all eligible rows pending before notifying listeners or starting
  // workers. Both otherwise scan the queue once per resumed track.
  private requeueItems(items: readonly QueueItem[], from: "paused" | "error"): void {
    let any = false;
    for (const item of items) {
      if (from === "paused" && item.status === "downloading" && this.pausing.get(item.id) === "paused") {
        this.pausing.set(item.id, "pending");
        continue; // still occupies a slot until the abort settles
      }
      if (item.status !== from) continue;
      item.status = "pending";
      item.error = undefined;
      if (from === "error") item.percent = 0;
      any = true;
    }
    if (!any) return;
    this.queuedKeys = undefined;
    this.stopped = false;
    this.rateLimited = false;
    this.rateLimitReason = "";
    this.consecutiveErrors = 0;
    this.blockedUntilSuccess = false;
    this.emit("update");
    this.scheduleSave();
    this.pump();
  }

  /**
   * Platform throttled us: stop the whole queue and say so. Nothing resumes on
   * its own: hammering a throttling platform on a timer just digs the hole
   * deeper. Progress (including .part files) is kept; the user resumes with `]`
   * whenever they're ready.
   */
  private onRateLimited(reason: string): void {
    this.rateLimited = true;
    this.rateLimitReason = reason;
    this.stopped = true;
    this.consecutiveErrors = 0;
    this.pauseItems(this.items, true);
  }

  /**
   * A burst of "dead track" failures from one source smells like a stale
   * extractor, not N individually dead tracks, so raise the one-line notice.
   */
  private notePermanentFailure(label: string): void {
    const n = (this.permanentStreaks.get(label) ?? 0) + 1;
    this.permanentStreaks.set(label, n);
    if (n >= PERMANENT_STREAK_NOTICE) this.failingSource = label;
  }

  /** A real download from this source succeeded, so the tool works. */
  private noteSourceSuccess(label: string): void {
    this.permanentStreaks.delete(label);
    if (this.failingSource === label) this.failingSource = null;
    // Something got through, so the host is answering: full width again.
    this.blockedUntilSuccess = false;
  }

  /** Folder where this item should live when it came from a playlist/set. */
  private playlistFolder(item: EnqueueInput | QueueItem): string | undefined {
    const playlist = item.track.playlistTitle;
    if (!playlist) return undefined;
    return join(
      this.config.libraryDir,
      item.sourceLabel,
      ...(item.track.owner ? [sanitizeName(item.track.owner)] : []),
      sanitizeName(playlist),
    );
  }

  /** True when the existing library file already lives in this requested folder. */
  private isInRequestedFolder(existing: Track, item: EnqueueInput | QueueItem): boolean {
    const folder = this.playlistFolder(item);
    if (!folder) return true;
    return resolve(dirname(existing.filePath)) === resolve(folder);
  }

  private pathClaims?: PathClaimIndex;
  private pathClaimsVersion = -1;
  private readonly pathLocks = new Map<string, Promise<void>>();
  /** Exact owned staging records remembered per live item (resolved dir → { record, seq }). */
  private readonly itemStageDirs = new Map<string, Map<string, { record: StageRecord; seq: number }>>();

  private currentDestBase(config: Config = this.config): string {
    return config.outputTemplate
      ? splitOutputTemplate(config.outputTemplate).destBase
      : resolve(config.libraryDir);
  }

  /** Release remembered stage records once a row finishes or leaves the queue. */
  private forgetStage(item: QueueItem): void {
    this.itemStageDirs.delete(item.id);
    item.stageNames = undefined;
    item.stageRecords = undefined;
  }

  /** Build default stage parameters for an item using the supplied config. */
  private stageTargetFor(
    item: QueueItem,
    url = item.track.downloadUrl,
    config: Config = this.config,
  ): Omit<DownloadParams, "signal"> {
    const isSpotify = item.source === "spotify";
    return {
      url,
      config,
      sourceLabel: item.sourceLabel,
      fixedStem: isSpotify
        ? `${item.track.artist ?? "Unknown Artist"} - ${item.track.title}`
        : undefined,
      playlistName: isSpotify
        ? (item.track.playlistTitle ?? "Spotify")
        : item.track.playlistTitle,
      owner: item.track.owner,
    };
  }

  private syncItemStageFields(item: QueueItem): void {
    const resolved = this.ownedStageRecordsForItem(item);
    if (resolved.length === 0) {
      item.stageRecords = undefined;
      item.stageNames = undefined;
      return;
    }
    item.stageRecords = resolved;
    const names = new Set<string>();
    for (const r of resolved) {
      if (isValidStageName(r.name)) names.add(r.name);
    }
    item.stageNames = names.size > 0 ? [...names] : undefined;
  }

  private syncPersistedStages(): void {
    for (const item of this.items) {
      if (item.status === "pending" || item.status === "downloading" || item.status === "paused") {
        if (this.itemStageDirs.has(item.id)) {
          this.syncItemStageFields(item);
        }
      }
    }
  }

  private recordStageRecord(item: QueueItem, record: StageRecord): void {
    const resolvedDir = resolve(record.dir);
    let dirs = this.itemStageDirs.get(item.id);
    if (!dirs) {
      dirs = new Map();
      this.itemStageDirs.set(item.id, dirs);
    }
    const existing = dirs.get(resolvedDir);
    const normalized: StageRecord = {
      ...record,
      dir: resolvedDir,
      name: isValidStageName(record.name) ? record.name : basename(resolvedDir),
    };
    if (!existing) {
      dirs.set(resolvedDir, { record: normalized, seq: currentStageMoveSeq() });
    } else if (
      (normalized.dev !== undefined && normalized.ino !== undefined &&
        (existing.record.dev === undefined || existing.record.ino === undefined)) ||
      (normalized.mergedFiles?.length && !existing.record.mergedFiles?.length)
    ) {
      dirs.set(resolvedDir, { record: normalized, seq: existing.seq });
    }
    this.syncItemStageFields(item);
  }

  /** Record the exact staging directory owned by an item so later discard or
   *  format switch cleans it up without touching unowned conflict folders. */
  private rememberStage(item: QueueItem, params: StageTarget): void {
    const { stageDir, stageName } = stageLocationFor(params);
    this.recordStageRecord(item, { dir: stageDir, name: stageName });
  }

  /** Return all confirmed-owned staging records for an item, following only
   *  verified moveLibraryDir relocations or file merges recorded after this stage. */
  private ownedStageRecordsForItem(item: QueueItem): StageRecord[] {
    const recorded = this.itemStageDirs.get(item.id);
    if (!recorded || recorded.size === 0) return [];
    const out: StageRecord[] = [];
    for (const { record, seq } of recorded.values()) {
      out.push(resolveMovedStage(record, seq));
    }
    return out;
  }

  /** Collect all stage directories currently referenced by retained active/paused items. */
  private activeStageDirs(excludeItemId?: string): Set<string> {
    const keep = new Set<string>();
    for (const item of this.items) {
      if (item.id === excludeItemId) continue;
      if (item.status !== "pending" && item.status !== "downloading" && item.status !== "paused") continue;
      keep.add(stageLocationFor(this.stageTargetFor(item)).stageDir);
      for (const rec of this.ownedStageRecordsForItem(item)) keep.add(rec.dir);
    }
    return keep;
  }

  /** Delete owned stage records with bounded concurrency to keep large cancels lightweight. */
  private async discardStageRecordList(
    records: readonly StageRecord[],
    fallbackBase?: string,
  ): Promise<void> {
    if (records.length === 0) return;
    const limit = Math.min(8, records.length);
    let cursor = 0;
    const workers = Array.from({ length: limit }, async () => {
      while (cursor < records.length) {
        const rec = records[cursor++]!;
        await discardStageRecord(rec, fallbackBase);
      }
    });
    await Promise.all(workers);
  }

  /** Remove obsolete stages previously owned by a job that just finished in a
   *  different format/target (leaving only the completed output on disk). */
  private async discardObsoleteStages(item: QueueItem, completedStageDir?: string): Promise<void> {
    const owned = this.ownedStageRecordsForItem(item);
    if (owned.length === 0) return;
    const completedResolved = completedStageDir ? resolve(completedStageDir) : undefined;
    // Exclude the completed directory FIRST so ordinary completions return in
    // O(1) without scanning every remaining item in the queue.
    const candidates: StageRecord[] = [];
    const seen = new Set<string>();
    for (const rec of owned) {
      const resolved = resolve(rec.dir);
      if (!rec.mergedFiles?.length && completedResolved && resolved === completedResolved) continue;
      const key = rec.mergedFiles?.length ? `${resolved}\0${rec.mergedFiles.join("\0")}` : resolved;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ ...rec, dir: resolved });
    }
    if (candidates.length === 0) return;
    const keep = this.activeStageDirs(item.id);
    const obsolete = candidates.filter(rec =>
      rec.mergedFiles?.length ? true : !keep.has(rec.dir),
    );
    if (obsolete.length > 0) {
      await this.discardStageRecordList(obsolete, this.currentDestBase());
    }
  }

  /** Remove partial staging folders for explicitly discarded items unless another item shares them. */
  private discardStagesFor(discarded: readonly QueueItem[]): void {
    if (!discarded.length) return;
    const keep = this.activeStageDirs();
    const ownedToRemove: StageRecord[] = [];
    const seenOwned = new Set<string>();
    const unrecorded: QueueItem[] = [];
    for (const item of discarded) {
      const owned = this.ownedStageRecordsForItem(item);
      if (owned.length > 0) {
        for (const rec of owned) {
          if (!rec.mergedFiles?.length && keep.has(rec.dir)) continue;
          const key = rec.mergedFiles?.length ? `${rec.dir}\0${rec.mergedFiles.join("\0")}` : rec.dir;
          if (seenOwned.has(key)) continue;
          seenOwned.add(key);
          ownedToRemove.push(rec);
        }
      } else {
        unrecorded.push(item);
      }
      this.forgetStage(item);
    }
    const configSnapshot = this.config;
    const destBase = this.currentDestBase(configSnapshot);
    if (ownedToRemove.length === 0 && unrecorded.length === 0) return;
    void (async () => {
      const toRemove: StageRecord[] = [...ownedToRemove];
      const seenDir = new Set(toRemove.filter(r => !r.mergedFiles?.length).map(r => r.dir));
      if (unrecorded.length > 0) {
        // One directory listing skips all unrecorded items in O(1) when no
        // staging folders exist on disk (e.g. canceling 10,000 restored rows).
        const entries = await fs.readdir(destBase).catch(() => [] as string[]);
        const existingStages = new Set(entries.filter(isValidStageName));
        if (existingStages.size > 0) {
          for (const item of unrecorded) {
            const loc = stageLocationFor(this.stageTargetFor(item, item.track.downloadUrl, configSnapshot));
            if (existingStages.has(loc.stageName) && !keep.has(loc.stageDir) && !seenDir.has(loc.stageDir)) {
              seenDir.add(loc.stageDir);
              toRemove.push({ dir: loc.stageDir, name: loc.stageName });
            }
          }
        }
      }
      await this.discardStageRecordList(toRemove, destBase);
    })();
  }

  /** Cached per-library-version claim index for O(1) duplicate/shared path checks. */
  private claimIndex(): PathClaimIndex {
    const version = this.library.getVersion?.() ?? 0;
    if (!this.pathClaims || this.pathClaimsVersion !== version) {
      this.pathClaims = new PathClaimIndex(this.library.all());
      this.pathClaimsVersion = version;
    }
    return this.pathClaims;
  }

  /** Serialize concurrent local mutations targeting the same file path. */
  private async withPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const key = resolve(filePath).normalize().toLowerCase();
    const prev = this.pathLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>(r => { release = r; });
    const tail = prev.catch(() => {}).then(() => next);
    this.pathLocks.set(key, tail);
    void tail.finally(() => {
      if (this.pathLocks.get(key) === tail) this.pathLocks.delete(key);
    });
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private needsLocalWork(existing: Track, item: EnqueueInput): boolean {
    if (!this.isInRequestedFolder(existing, item)) return true;
    if (existing.preserveOriginal || !needsTitleHeal(existing.title)) return false;
    return !this.claimIndex().hasOtherClaimSync(existing).shared;
  }

  /**
   * If a track is already downloaded from another playlist (usually Liked Songs),
   * copy the local file into this playlist's folder instead of silently skipping
   * it. Playlist folders are part of the library's promise: selecting a set
   * should leave that set complete on disk even when some songs were saved before.
   */
  private async materializeExisting(item: QueueItem, signal: AbortSignal): Promise<boolean> {
    const existing = this.library.get(libId(item.source, item.track.id, item.track.owner));
    const folder = this.playlistFolder(item);
    if (!existing || !folder) return false;
    signal.throwIfAborted();
    if (this.isInRequestedFolder(existing, item)) {
      // Queued despite already living here (e.g. a title heal): still refresh
      // its feed position so the set keeps mirroring the platform's order.
      if (
        item.track.position !== undefined &&
        existing.playlistPos !== item.track.position
      ) {
        await this.library.upsert({
          ...existing,
          playlistPos: item.track.position,
        });
      }
      return true;
    }

    const source = existing.filePath;
    const target = join(folder, basename(source));
    return this.withPathLock(target, async () => {
      try {
        await fs.mkdir(folder, { recursive: true });
        signal.throwIfAborted();
        if (await entryAt(target)) {
          if (!(await sameContents(source, target, signal))) {
            throw new Error("A different file occupies the playlist destination");
          }
        } else {
          // copyFile itself is not abortable. Stage outside the audio index
          // so a cancellation during the copy never publishes a new song.
          const tmp = join(folder, `.${randomUUID()}.tmp`);
          signal.throwIfAborted();
          await fs.copyFile(source, tmp, fsConstants.COPYFILE_EXCL);
          try {
            signal.throwIfAborted();
            await publishExclusive(tmp, target);
          } finally {
            await fs.rm(tmp, { force: true });
          }
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw e;
      }
      // Once the copy is published on disk, always finish indexing it so disk
      // and library stay in sync even if cancellation landed mid-publish.
      // Index the copy right away, under the same path-derived id reconcile's
      // adoption would mint, so the set shows complete without waiting for a
      // rescan (which then upserts the same entry, a no-op). It stays a "local"
      // entry: the real (source, owner) id already names the original file, and
      // local tracks are exempt from dedupe, so the copy never gets cleaned up.
      const rel = relative(this.config.libraryDir, target);
      const stat = await fs.stat(target);
      const id = localTrackId(rel, key => {
        const current = this.library.get(key);
        return !!current && current.filePath !== target;
      });
      await this.library.upsert({
        id,
        source: "local",
        sourceTrackId: rel,
        // The copy is the same audio as the original entry, so it inherits that
        // entry's real metadata; feed stubs (slug/api-v2 names) only fill gaps.
        title: healthyTitle(existing.title, item.track.title) ?? existing.title,
        artist: existing.artist ?? item.track.artist,
        album: existing.album,
        durationSec: existing.durationSec,
        webpageUrl: existing.webpageUrl,
        filePath: target,
        fileSize: stat.size,
        playlist: playlistFromPath(target, this.config.libraryDir, item.track.owner),
        playlistPos: item.track.position,
        owner: item.track.owner,
        addedAt: new Date().toISOString(),
      });
      return true;
    });
  }

  /**
   * A saved track stuck with a missing or bare id title (an api-v2 stub that
   * never got real metadata) heals when the user re-attempts its download:
   * resolve the real name (from the incoming track, or one metadata probe) and
   * retitle the entry + file via renameTrack. Best effort and silent, like
   * reconcile: a failed probe changes nothing and never fails the item.
   */
  private async healMissingTitle(item: QueueItem, signal: AbortSignal): Promise<boolean> {
    try {
      const id = libId(item.source, item.track.id, item.track.owner);
      const existing = this.library.get(id);
      if (
        !existing ||
        existing.preserveOriginal ||
        !needsTitleHeal(existing.title) ||
        this.claimIndex().hasOtherClaimSync(existing).shared
      ) return false;
      let title = item.track.title;
      let artist = item.track.artist;
      if (needsTitleHeal(title) && item.track.downloadUrl) {
        const probed = await enumerate(item.track.downloadUrl, { flat: false, signal });
        const e = probed.entries[0];
        if (!e) return false;
        title = e.title;
        artist = artist ?? e.uploader;
      }
      if (signal.aborted || needsTitleHeal(title)) return false;

      // Verify live claims with fresh realpath resolution (catches symlinks
      // retargeted on disk between requests even when library.getVersion() is
      // unchanged) and retry if another worker mutates the index mid-check.
      let verified: Track | undefined;
      for (let attempt = 0; attempt < 5; attempt++) {
        const versionBefore = this.library.getVersion?.() ?? 0;
        const live = this.library.get(id);
        if (!live || live.preserveOriginal || !needsTitleHeal(live.title)) return false;
        const liveClaims = await new PathClaimIndex(this.library.all()).inspect(live, { checkAllRealpaths: true });
        if (liveClaims.protectedOrShared) {
          if (liveClaims.sharedWithLocal && !live.preserveOriginal) {
            const cur = this.library.get(id);
            if (cur === live) await this.library.upsert({ ...cur, preserveOriginal: true });
          }
          return false;
        }
        if ((this.library.getVersion?.() ?? 0) === versionBefore) {
          verified = live;
          break;
        }
      }
      if (!verified || signal.aborted) return false;

      const result = await this.withPathLock(verified.filePath, async () => {
        const live = this.library.get(id);
        if (!live || live.preserveOriginal || !needsTitleHeal(live.title)) return "noop" as const;
        const sync = this.claimIndex().hasOtherClaimSync(live);
        if (sync.shared) {
          if (sync.sharedWithLocal && !live.preserveOriginal) {
            await this.library.upsert({ ...live, preserveOriginal: true });
          }
          return "noop" as const;
        }
        return renameTrack(
          this.library,
          { ...live, artist: live.artist ?? artist },
          title,
          signal,
        );
      });
      if (result !== "renamed") return false;
      // Carry the healed name onto the item so a materialize copy that
      // follows indexes it too (and the queue row reads human).
      item.track = Object.freeze({ ...item.track, title, artist: item.track.artist ?? artist });
      this.queuedKeys = undefined;
      return true;
    } catch {
      // offline or unresolvable: keep the id title, heal on a later attempt
      return false;
    }
  }

  /** Restore a persisted queue from a previous session. */
  restore(persisted: PersistedItem[]): void {
    this.queuedKeys = undefined;
    for (const p of restorableItems(persisted, this.library, item => {
      const existing = this.library.get(libId(item.source, item.track.id, item.track.owner));
      return !!existing && this.needsLocalWork(existing, item);
    })) {
      const stageNames = p.stageNames?.filter(isValidStageName);
      const stageRecords = p.stageRecords?.filter(isValidStageRecord);
      const restored: QueueItem = {
        id: `q${++counter}`,
        source: p.source,
        sourceLabel: p.sourceLabel,
        track: Object.freeze({ ...p.track }),
        status: p.status,
        percent: 0,
        unverifiedMatch: p.unverifiedMatch,
        ...(stageNames?.length ? { stageNames } : {}),
        ...(stageRecords?.length ? { stageRecords } : {}),
      };
      if (stageRecords?.length) {
        const seq = currentStageMoveSeq();
        this.itemStageDirs.set(
          restored.id,
          new Map(stageRecords.map(rec => [resolve(rec.dir), { record: { ...rec, dir: resolve(rec.dir) }, seq }])),
        );
      } else if (stageNames?.length) {
        const base = this.currentDestBase();
        const seq = currentStageMoveSeq();
        this.itemStageDirs.set(
          restored.id,
          new Map(stageNames.map(name => {
            const dir = join(base, name);
            return [resolve(dir), { record: { dir: resolve(dir), name }, seq }];
          })),
        );
      }
      this.items.push(restored);
    }
    this.emit("update");
    this.pump();
  }

  /**
   * Stop for app quit: kill in-flight children and persist the unfinished queue
   * synchronously (downloading → pending) so it resumes from .part next launch.
   */
  suspend(): void {
    this.suspended = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.stopped = true;
    for (const c of this.controllers.values()) c.abort();
    this.syncPersistedStages();
    try {
      saveQueueSync(this.items);
    } catch {
      // best effort on exit
    }
  }

  /** Abort everything in flight and drop anything still pending. */
  cancelAll(): void {
    this.stopped = true;
    // Stop the UI's in-flight playlist enumeration from re-feeding the queue.
    this.gatherController?.abort();
    const discarded: QueueItem[] = [];
    for (const item of this.items) {
      if (item.status === "pending" || item.status === "paused") {
        item.status = "canceled";
        item.percent = 0;
        discarded.push(item);
      }
    }
    this.discardStagesFor(discarded);
    // A gather abort listener can synchronously enqueue a batch. Invalidate
    // after marking rows canceled so that listener cannot leave stale keys.
    this.queuedKeys = undefined;
    this.pausing.clear();
    for (const c of this.controllers.values()) c.abort();
    // Fold the freshly canceled rows into the counters right away: items that
    // never reached run() have no other path through clearIfFinished, and a
    // canceled batch left in place would grow the list across batches forever.
    this.compactRetained();
    this.emit("update");
    this.scheduleSave();
  }

  /** Cancel a single item (pending/paused → dropped, downloading → killed). */
  cancel(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    if (item.status === "pending" || item.status === "paused") {
      item.status = "canceled";
      this.discardStagesFor([item]);
      this.queuedKeys = undefined;
      this.emit("update");
      this.scheduleSave();
    } else {
      this.pausing.delete(id);
      this.controllers.get(id)?.abort();
    }
  }

  /**
   * Begin a new "gather session" and return its abort signal. The UI calls this
   * before enumerating the selected playlists, checks the signal before each
   * enqueue, and bails if it aborts. cancelAll/clearAll abort the current
   * session; a new Add gets a fresh, un-aborted one, so a genuine add still
   * starts downloads while a canceled batch's stragglers can't revive the queue.
   */
  beginGather(): AbortSignal {
    this.gatherController?.abort();
    const controller = new AbortController();
    this.gatherController = controller;
    this.emit("update");
    return controller.signal;
  }

  get gathering(): boolean {
    return this.gatherController !== null && !this.gatherController.signal.aborted;
  }

  endGather(signal: AbortSignal): void {
    if (this.gatherController?.signal !== signal) return;
    this.gatherController = null;
    this.emit("update");
  }

  /**
   * Signatures of every library entry, cached until the library changes.
   * Callers must treat the returned set as read-only: batch-local signatures
   * belong in their own layer, or the cache would leak this batch's state
   * into the next.
   */
  private ownedSignatureSet(): Set<string> {
    const version = this.library.getVersion?.() ?? 0;
    if (!this.librarySignatures || this.librarySignaturesVersion !== version) {
      const set = new Set<string>();
      for (const t of this.library.all()) set.add(trackSignature(t));
      this.librarySignatures = set;
      this.librarySignaturesVersion = version;
    }
    return this.librarySignatures;
  }

  private buildQueuedKeys() {
    const blocked = new Set<string>();
    const signatures = new Set<string>();
    for (const i of this.items) {
      if (
        i.status === "pending" ||
        i.status === "downloading" ||
        i.status === "paused" ||
        i.status === "done" ||
        i.status === "skipped"
      ) {
        blocked.add(libId(i.source, i.track.id, i.track.owner));
        signatures.add(trackSignature({ ...i.track, source: i.source }));
      }
    }
    return { blocked, signatures };
  }

  /**
   * Add tracks to the queue while de-duping against the library, current
   * queue, and same-title/artist matches from other sources. The return tells UI
   * how many were actually added vs skipped as duplicates, while separating
   * already-saved playlist materialization from genuinely new downloads.
   */
  enqueue(inputs: EnqueueInput[]): {
    total: number;
    added: number;
    skipped: number;
    alreadySaved: number;
    newTracks: number;
  } {
    if (this.items.length === 0) {
      this.clearedDone = 0;
      this.clearedSkipped = 0;
      this.clearedFailed = 0;
      this.clearedCanceled = 0;
      this.batchInputTotal = 0;
      this.batchAlreadySaved = 0;
      this.batchNewTracks = 0;
    }
    this.stopped = false;
    this.rateLimited = false;
    this.rateLimitReason = "";
    const ownedSignatures = this.ownedSignatureSet();
    const { blocked, signatures } = this.queuedKeys ??= this.buildQueuedKeys();

    let added = 0;
    let skipped = 0;
    let alreadySaved = 0;
    let newTracks = 0;
    // Feed positions to restamp onto already-saved tracks: "download all"
    // re-lists every playlist, so each pass self-heals stored order for free.
    const heals: Track[] = [];
    for (const inp of inputs) {
      // Adapters may reuse a track object. Key and store our own copy so a
      // later change to the caller's metadata cannot desynchronise the index.
      const track = { ...inp.track };
      const id = libId(inp.source, track.id, track.owner);
      const sig = trackSignature({ ...track, source: inp.source });
      const inLibrary = this.library.has(id);
      const existing = inLibrary ? this.library.get(id) : undefined;
      if (
        existing &&
        !blocked.has(id) &&
        this.needsLocalWork(existing, inp)
      ) {
        // Already downloaded elsewhere, but this playlist folder is incomplete
        // (queue a local copy operation rather than hiding the track as a
        // skip), or saved under a bare id title (let run() heal the name).
        alreadySaved++;
      } else if (
        inLibrary ||
        blocked.has(id) ||
        ownedSignatures.has(sig) ||
        signatures.has(sig)
      ) {
        if (inLibrary || ownedSignatures.has(sig)) alreadySaved++;
        if (
          existing &&
          inp.track.playlistTitle &&
          inp.track.position !== undefined &&
          existing.playlistPos !== inp.track.position &&
          this.isInRequestedFolder(existing, inp)
        ) {
          // Lives in this folder under a stale (or missing) feed position. A
          // track saved in another folder keeps that playlist's position; its
          // copy here gets stamped by materialize instead.
          heals.push({ ...existing, playlistPos: inp.track.position });
        }
        skipped++;
        continue;
      } else {
        newTracks++;
      }
      this.items.push({
        id: `q${++counter}`,
        source: inp.source,
        sourceLabel: inp.sourceLabel,
        track: Object.freeze(track),
        status: "pending",
        percent: 0,
      });
      blocked.add(id);
      signatures.add(sig);
      added++;
    }

    if (heals.length > 0) {
      // One notify + one atomic index write for the whole listing.
      void this.library.upsertMany(heals).catch(() => {});
    }

    this.batchInputTotal += inputs.length;
    this.batchAlreadySaved += alreadySaved;
    this.batchNewTracks += newTracks;

    this.emit("update");
    this.scheduleSave();
    this.pump();
    return { total: inputs.length, added, skipped, alreadySaved, newTracks };
  }

  private pump(): void {
    if (this.stopped) return;
    // Only gates new starts: whatever is already running is left alone.
    const limit = this.blockedUntilSuccess ? 1 : Math.max(1, this.concurrency);
    while (this.active < limit) {
      const next = this.items.find((i) => i.status === "pending");
      if (!next) break;
      void this.run(next);
    }
  }

  /**
   * Run a single download, retrying a bounded number of times on transient
   * errors (mirrors spotDL: yt-dlp already retries internally, and the outer
   * loop retries the whole attempt a couple of times before giving up). A
   * rate-limit comes back as a status (not a throw) and is returned as-is so the
   * whole-batch auto-pause still fires; aborts (cancel/pause) stop immediately.
   */
  private async downloadWithRetry(
    params: DownloadParams,
    signal: AbortSignal,
    onProgress: (p: DownloadProgress) => void,
    maxRetries = 2,
  ): Promise<DownloadResult> {
    // Backoff base, overridable via env so tests can run retries with no delay.
    const baseMs = Number(process.env.SOUNDCLI_RETRY_BASE_MS ?? 500);
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal.aborted) return { status: "canceled" };
      try {
        return await downloadTrack(params, onProgress);
      } catch (e) {
        if (signal.aborted) return { status: "canceled" };
        lastError = e;
        const message = e instanceof Error ? e.message : String(e);
        // Live recordings and permanently unavailable tracks cannot succeed
        // on retry; do not spend attempts or backoff time on them.
        if (isLiveDownloadError(message) || isPermanentTrackError(message)) break;
        if (isSourceBlockedError(message)) {
          // On the first refusal, not after this track has spent all three
          // attempts: waiting 20 to 40 seconds before narrowing would leave
          // the other workers crowding the host for that whole window, which
          // is the burst this is here to stop.
          this.blockedUntilSuccess = true;
        }
        if (attempt < maxRetries) {
          // A source block needs a wait that outlasts its cooldown; every
          // other transient error keeps the short, growing backoff. Both
          // abort early on cancel/pause. The scale exists only so tests
          // need not sit through a real cooldown.
          const blockedScale = Number(process.env.SOUNDCLI_BLOCKED_SCALE ?? 1);
          await this.abortableSleep(
            isSourceBlockedError(message)
              ? blockedBackoffMs(attempt) * blockedScale
              : baseMs * (attempt + 1),
            signal,
          );
          continue;
        }
        break;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * Append a raw failure line to the log so "what's failing?" is answerable
   * after the fact (the UI deliberately shows only short, calm reasons).
   * Fire-and-forget: logging must never slow or break the run.
   */
  private logFailure(item: QueueItem, detail: string): void {
    void logDownloadFailure(item.sourceLabel, detail);
  }

  private async abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    try {
      await sleep(ms, undefined, { signal });
    } catch (error) {
      if (!signal.aborted || !(error instanceof Error) || error.name !== "AbortError") throw error;
    }
  }

  private async run(item: QueueItem): Promise<void> {
    // Open a fresh ETA run window the moment work resumes from idle.
    if (this.runStartedAt === null) {
      this.runStartedAt = Date.now();
      this.runDoneBaseline = this.stats().done;
    }
    const controller = new AbortController();
    this.controllers.set(item.id, controller);
    this.active++;
    item.status = "downloading";
    this.emit("update");
    this.scheduleSave();

    const { signal } = controller;
    const downloadStarted = Date.now();
    try {
      // Copies and title probes share slots and cancellation with downloads,
      // but need no ffmpeg setup. A probe may still use the network.
      if (this.library.has(libId(item.source, item.track.id, item.track.owner))) {
        try {
          signal.throwIfAborted();
          const healed = await this.healMissingTitle(item, signal);
          const copied = await this.materializeExisting(item, signal);
          if (!copied && !healed) signal.throwIfAborted();
          item.status = copied ? "done" : "skipped";
          item.percent = 100;
        } catch (error) {
          if (signal.aborted) {
            item.status = this.pausing.get(item.id) ?? "canceled";
          } else {
            item.status = "error";
            item.error = error instanceof Error ? error.message : String(error);
            this.logFailure(item, item.error);
          }
        }
        return;
      }
      await this.runDownload(item, controller);
    } finally {
      void logEvent("download", `${item.source}: ${item.status}; elapsed ${Math.round((Date.now() - downloadStarted) / 1000)}s; last speed ${Math.round(item.speed ?? 0)} B/s; phase ${item.phase ?? "unknown"}; pacing ${this.config.sleepInterval ?? 1}–${this.config.maxSleepInterval ?? 3}s`);
      this.controllers.delete(item.id);
      this.pausing.delete(item.id);
      this.active--;
      item.speed = undefined;
      item.eta = undefined;
      item.phase = undefined;
      this.clearIfFinished(item);
      this.emit("update");
      this.scheduleSave();
      this.pump();
      // Close the ETA run window once nothing is in-flight or waiting.
      if (this.activeCount === 0) this.runStartedAt = null;
    }
  }

  private async runDownload(item: QueueItem, controller: AbortController): Promise<void> {
    // A failed tools install parks the queue. Resume retries setup.
    const { signal } = controller;
    let stopWaiting!: () => void;
    const stopped = new Promise<void>(resolve => { stopWaiting = resolve; });
    signal.addEventListener("abort", stopWaiting, { once: true });
    try {
      // Stop waiting for shared setup without cancelling it for other jobs.
      // An aborted signal falls through to the usual canceled result below.
      if (!signal.aborted) await Promise.race([this.ensureTools(), stopped]);
    } catch {
      if (!signal.aborted) {
        item.status = "paused";
        item.percent = 0;
        this.onRateLimited(WAITING_FOR_TOOLS);
        if (this.activeCount === 0) this.runStartedAt = null;
        return;
      }
    } finally {
      signal.removeEventListener("abort", stopWaiting);
    }

    const isSpotify = item.source === "spotify";
    let lastEmit = 0;

    // Resolve the exact YouTube URL for Spotify tracks lazily, at download time
    // (like spotDL's search_and_download). On no confident match we fall back to
    // the stored ytsearch1: query and tag the item as an unverified match.
    let url = item.track.downloadUrl;
    if (isSpotify && !controller.signal.aborted) {
      try {
        const resolved = await resolveSpotifyDownloadUrl(item.track);
        if (resolved) {
          url = resolved;
          item.unverifiedMatch = false;
        } else {
          item.unverifiedMatch = true;
        }
      } catch {
        // Resolution failed entirely: keep the ytsearch1: fallback so a
        // download still happens, flagged as unverified.
        item.unverifiedMatch = true;
      }
    }

    try {
      const ownedStages = this.ownedStageRecordsForItem(item);
      let claimedStageDir: string | undefined;
      const downloadParams: DownloadParams = {
        ...this.stageTargetFor(item, url),
        signal: controller.signal,
        ownedStages,
        onStageClaimed: (rec) => {
          claimedStageDir = rec.dir;
          this.recordStageRecord(item, rec);
        },
      };
      const res = await this.downloadWithRetry(
        downloadParams,
        controller.signal,
        (p) => {
          if (p.percent !== undefined) item.percent = p.percent;
          if (p.speed !== undefined) item.speed = p.speed;
          if (p.eta !== undefined) item.eta = p.eta;
          // Post-processor events: name the step so the row keeps moving
          // through the silent seconds after the bytes stop flowing. A phase
          // change always paints a frame immediately: the download phase is
          // often under a second, so waiting for the 250 ms throttle could
          // skip the only frame a fast track ever gets.
          const next = p.postprocessor
            ? phaseForPostprocessor(p.postprocessor, p.status)
            : p.status === "finished" || p.status === "downloading" ? "fetch" : undefined;
          if (next && item.phase !== next) {
            item.phase = next;
            lastEmit = 0;
          }
          const now = Date.now();
          if (now - lastEmit > 250) {
            lastEmit = now;
            this.emit("update");
          }
        },
      );

      if (res.status === "ratelimited") {
        // Don't fail it: keep it (with its .part) and pause the whole queue.
        if (!claimedStageDir) this.rememberStage(item, downloadParams);
        item.status = "paused";
        if (res.error) this.logFailure(item, res.error);
        this.onRateLimited(RATE_LIMITED);
      } else if (res.status === "canceled") {
        // Distinguish a pause/suspend (keep staged .part, resumable) from a real cancel.
        item.status = this.suspended ? "paused" : (this.pausing.get(item.id) ?? "canceled");
        if (item.status === "canceled") {
          item.percent = 0;
          if (!claimedStageDir) {
            const keep = this.activeStageDirs();
            const dir = stageLocationFor(downloadParams).stageDir;
            if (!keep.has(dir)) void discardDownloadStage(downloadParams);
          }
          this.discardStagesFor([item]);
        } else if (!claimedStageDir) {
          this.rememberStage(item, downloadParams);
        }
        item.phase = undefined;
      } else if (res.status === "downloaded" && res.meta) {
        const completedStageDir =
          claimedStageDir ??
          (this.itemStageDirs.has(item.id) ? stageLocationFor(downloadParams).stageDir : undefined);
        const m = res.meta;
        // Never index a song the player can't open: if the reported file isn't
        // actually on disk, surface it as a failure instead of a dead row. The
        // printed path can disagree with disk (a legacy-codepage pipe mangled
        // the name, or `-x` reported the source container's extension while the
        // kept file carries the extracted codec's), so resolve the real file
        // (exact → mangled-name → same-stem/any-audio-ext) before failing.
        // Yield so stdin/player keys can run before a heavy directory scan.
        await new Promise<void>((r) => setImmediate(r));
        const found = await findDownloadedFile(m.filepath, {
          title: m.track ?? m.title ?? item.track.title,
          artist: m.artist ?? m.uploader ?? item.track.artist,
        });
        if (!found) {
          this.forgetStage(item);
          item.status = "error";
          item.error = `finished but the file is missing on disk (${basename(m.filepath)})`;
          this.logFailure(item, `missing on disk; yt-dlp reported: ${m.filepath}`);
        } else {
          // Stamp addedAt at completion so the library (sorted newest-first)
          // always grows from the top: a finished song never lands mid-list.
          const sourceTrackId = isSpotify ? item.track.id : m.id;
          const track: Track = {
            id: libId(item.source, sourceTrackId, item.track.owner),
            source: item.source,
            sourceTrackId,
            title: isSpotify ? item.track.title :
              healthyTitle(m.track, m.title, item.track.title) ?? m.track ?? m.title,
            artist: isSpotify ? item.track.artist : m.artist ?? m.uploader ?? item.track.artist,
            album: isSpotify ? item.track.album : m.album,
            genre: m.genre,
            durationSec: isSpotify ? item.track.duration ?? m.duration : m.duration,
            filePath: found,
            fileSize: await fileSizeOf(found),
            // A filename recovered by heuristic is safe to play, but not to delete.
            ...(resolve(found) !== resolve(m.filepath) && { preserveOriginal: true }),
            webpageUrl: m.webpage_url,
            playlist: isSpotify ? item.track.playlistTitle : m.playlist_title ?? item.track.playlistTitle,
            playlistPos: item.track.position,
            owner: item.track.owner,
            addedAt: new Date().toISOString(),
          };
          await this.library.upsert(track);
          await this.discardObsoleteStages(item, completedStageDir);
          this.forgetStage(item);
          item.percent = 100;
          item.status = "done";
          this.consecutiveErrors = 0;
          this.noteSourceSuccess(item.sourceLabel);
        }
      } else {
        const completedStageDir =
          claimedStageDir ??
          (this.itemStageDirs.has(item.id) ? stageLocationFor(downloadParams).stageDir : undefined);
        await this.discardObsoleteStages(item, completedStageDir);
        this.forgetStage(item);
        item.percent = 100;
        item.status = "skipped";
        this.consecutiveErrors = 0;
        this.noteSourceSuccess(item.sourceLabel);
      }
    } catch (e) {
      item.status = "error";
      item.error = e instanceof Error ? e.message : String(e);
      this.logFailure(item, item.error);
      // A live-recording refusal is not throttling or a stale extractor.
      if (isLiveDownloadError(item.error)) return;
      // A run of failures of any kind means the rest of the batch is very
      // likely to fail the same way, so pause the whole queue (resumable)
      // rather than burn through hundreds of rows. The kind of failure picks
      // which banner shows rather than deciding whether to stop; a single
      // success resets the streak, so individually dead tracks scattered
      // through a playlist never park the queue.
      this.consecutiveErrors++;
      if (isSourceBlockedError(item.error)) {
        // Stop crowding a host that is refusing; one success reopens it.
        this.blockedUntilSuccess = true;
      }
      if (this.consecutiveErrors >= failureStreakLimit() && !this.rateLimited) {
        this.onRateLimited(streakReason(item.error));
      }
      if (
        isPermanentTrackError(item.error) &&
        !isSourceBlockedError(item.error) &&
        !/drm/i.test(item.error)
      ) {
        // DRM is the platform telling the truth about the track, not a sign
        // of a stale extractor, so it never feeds the out-of-date hint.
        this.notePermanentFailure(item.sourceLabel);
      }
    }
  }
}
