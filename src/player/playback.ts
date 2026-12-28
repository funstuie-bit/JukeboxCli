import { videoSource } from "./video-source";
import { validChapters, validEqualizer, validMediaTracks, validPlaybackSpeed, validReplayGain, type AudioDetails, type Chapter, type Equalizer, type MediaTrack, type ReplayGainMode } from "./audio-tools";
import { fetchSponsorSegments, validSponsorBlock, youtubeVideoId, type SkipSegment, type SponsorBlockConfig } from "./sponsorblock";
import type { fetchSongRadio as FetchSongRadio } from "../sources/music";
import { EventEmitter } from "node:events";
import { logEvent } from "../diagnostics/log";
import { existsSync } from "node:fs";
import type { Track as LibraryTrack } from "../library/types";
import { isLive, isStream, isHttpUrl, streamMetadata, StreamResolutionError, type StreamTrack, type PlayableTrack as Track, type MediaResolver, type ResolvedMedia, type PlaybackMode } from "./media";
import { MpvPlayer } from "./mpv";
import { dispatchMediaAction } from "./media-keys";
import { onEndedDecision, shuffledOrder, stepIndex } from "./order";
import { openPath } from "../util/open-path";
import { MAX_SESSION_TRACKS, type ListeningSession } from "./session";
import { QueueContinuation, type QueueLoader } from "./continuation";

const SESSION_LIMIT_NOTICE = `Only ${MAX_SESSION_TRACKS.toLocaleString("en-US")} queue entries will be restored next time`;

export type Engine = "mpv" | "external";
/**
 * Repeat: "all" loops the whole list when it reaches the end; "one" locks the
 * current track so it replays every time it ends.
 */
export type RepeatMode = "off" | "all" | "one";

export interface PlaybackState {
  audioDetails?: AudioDetails;
  chapters?: Chapter[];
  mediaTracks?: MediaTrack[];
  subVisible?: boolean;
  onTop?: boolean;
  lastSkippedSegment?: SkipSegment;
  sleepTimer?: { mode: "minutes" | "track" | "album"; remaining?: number };
  speed?: number;
  replayGain?: ReplayGainMode;
  notice?: string;
  mode?: PlaybackMode;
  continuationStatus?: string;
  track: Track | null;
  list: Track[];
  index: number;
  paused: boolean;
  position: number; // seconds (integer)
  duration: number; // seconds (integer)
  volume: number; // 0..100
  engine: Engine;
  mpvAvailable: boolean;
  repeat: RepeatMode;
  shuffle?: boolean;
  /** True while a file is loading (mpv engine only). */
  loading?: boolean;
  /** True when transport controls actually work (engine === 'mpv'). */
  canControl?: boolean;
  error?: string;
  /** Ephemeral consent/action; never persisted in a listening session. */
  cookieRetryAvailable?: boolean;
  withoutCookies?: boolean;
  preloading?: boolean;
  nextReady?: boolean;
  seekable?: boolean;
  /** Ephemeral ICY/stream metadata, never replaces a saved station's name. */
  broadcastTitle?: string;
}

export type Opener = (file: string) => void;

function clampVolume(v: number): number {
  if (Number.isNaN(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v)));
}

/** First package manager found wins; apt stays the fallback for everything else. */
const LINUX_PM_HINTS: ReadonlyArray<readonly [string, string]> = [
  ["/usr/bin/apt", "sudo apt install mpv"],
  ["/usr/bin/dnf", "sudo dnf install mpv"],
  ["/usr/bin/pacman", "sudo pacman -S mpv"],
  ["/usr/bin/zypper", "sudo zypper install mpv"],
];

/**
 * The linux hint names the distro's own package manager (we only ever print
 * it, sudo is the user's call to run). Injectable detection for tests.
 */
export function linuxMpvHint(
  exists: (p: string) => boolean = existsSync,
): string {
  for (const [bin, hint] of LINUX_PM_HINTS) {
    if (exists(bin)) return hint;
  }
  return "sudo apt install mpv";
}

let cachedLinuxHint: string | null = null;

/** Per-OS one-liner to install mpv for the rich in-app player. */
export function mpvInstallHint(): string {
  if (process.platform === "win32") return "winget install mpv";
  if (process.platform === "darwin") return "brew install mpv";
  // The existsSync sweep runs once per process; the answer can't change
  // underneath a running app in any way we care about.
  cachedLinuxHint ??= linuxMpvHint();
  return cachedLinuxHint;
}

/**
 * High-level playback controller. Prefers mpv (full transport controls via
 * IPC); falls back to opening the file in the OS default audio app.
 */
export class Playback extends EventEmitter {
  private sleepTimeout: ReturnType<typeof setTimeout> | undefined;
  private sleepDeadline = 0;
  private sleepFade = true;
  private preFadeVolume: number | null = null;
  private autoAdvanceBlocked = false;
  private eq: Equalizer = validEqualizer(undefined);
  private replayGain: ReplayGainMode = "off";
  private loudnessNorm = false;
  private preferredSpeed = 1;
  private sponsorBlock: SponsorBlockConfig = validSponsorBlock(undefined);
  private sponsorFetcher: typeof fetchSponsorSegments = fetchSponsorSegments;
  private sponsorAbort: AbortController | null = null;
  private activeSegments: SkipSegment[] = [];
  private skippedSegmentIds = new Set<string>();
  private resolvedChapters: Chapter[] = [];
  setSponsorBlock(cfg: SponsorBlockConfig, fetcher?: typeof fetchSponsorSegments): void {
    this.sponsorBlock = validSponsorBlock(cfg);
    if (fetcher) this.sponsorFetcher = fetcher;
    this.loadSponsorSegments(this.state.track);
    if (!this.sponsorBlock.enabled) this.update({ lastSkippedSegment: undefined });
  }
  private loadSponsorSegments(track: Track | null): void {
    this.sponsorAbort?.abort();
    this.activeSegments = [];
    this.pendingSkip = undefined;
    this.skippedSegmentIds.clear();
    if (!this.sponsorBlock.enabled || !track) return;
    const vid = youtubeVideoId(track);
    if (!vid) return;
    const ctrl = new AbortController();
    this.sponsorAbort = ctrl;
    const trackId = track.id;
    void this.sponsorFetcher(vid, this.sponsorBlock.categories, ctrl.signal).then(segments => {
      if (ctrl.signal.aborted || this.state.track?.id !== trackId) return;
      this.activeSegments = segments;
    }).catch(() => {});
  }
  private pendingSkip?: SkipSegment;
  private sessionLimitWarned = false;
  private sessionNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  private checkSponsorSkip(posSec: number): void | Promise<void> {
    if (!this.sponsorBlock.enabled || !this.activeSegments.length || this.pendingSkip || !this.mpv ||
        this.state.seekable === false || !this.state.track || isLive(this.state.track) || this.state.paused || this.state.loading) return;
    const hit = this.activeSegments.find(s => !this.skippedSegmentIds.has(s.uuid) && posSec >= s.start && posSec < s.end - 0.5);
    if (hit) return this.skipSegment(hit);
  }
  private async skipSegment(hit: SkipSegment): Promise<void> {
    const request = this.playRequest;
    this.pendingSkip = hit;
    try {
      await this.seekTo(hit.end);
      if (request !== this.playRequest || !this.activeSegments.includes(hit)) return;
      this.skippedSegmentIds.add(hit.uuid);
      this.update({ lastSkippedSegment: hit, notice: `Skipped ${hit.category} (undo in ^K)` });
    } catch {
      // A rejected seek leaves the segment eligible for a later position update.
    } finally {
      if (this.pendingSkip === hit) this.pendingSkip = undefined;
    }
  }
  async undoSponsorSkip(): Promise<void> {
    const seg = this.state.lastSkippedSegment;
    if (!seg) return;
    this.skippedSegmentIds.add(seg.uuid);
    this.update({ lastSkippedSegment: undefined, notice: `Returned to ${seg.category}` });
    await this.seekTo(seg.start);
  }
  async setAudioTrack(id: number): Promise<void> {
    await this.mpv?.setAudioTrack?.(id);
  }
  async setSubtitleTrack(id: number | "no"): Promise<void> {
    await this.mpv?.setSubtitleTrack?.(id);
  }
  async toggleSubtitles(): Promise<void> {
    const next = !(this.state.subVisible ?? true);
    await this.mpv?.setSubVisibility?.(next);
    this.update({ subVisible: next });
  }
  async setOnTop(enabled: boolean): Promise<void> {
    await this.mpv?.setOnTop?.(enabled);
    this.update({ onTop: enabled });
  }
  async setEqualizer(value: Equalizer): Promise<void> {
    const eq = validEqualizer(value);
    await this.mpv?.setEqualizer(eq);
    this.eq = eq;
  }
  async setReplayGain(mode: ReplayGainMode): Promise<void> {
    const next = validReplayGain(mode);
    this.replayGain = next;
    await this.mpv?.setReplayGain?.(next);
    this.update({ replayGain: next });
  }
  async setLoudnessNorm(enabled: boolean): Promise<void> {
    const next = enabled === true;
    await this.mpv?.setLoudnessNorm?.(next);
    this.loudnessNorm = next;
  }
  async setSpeed(value: number): Promise<void> {
    const next = validPlaybackSpeed(value);
    if (isLive(this.state.track)) {
      this.preferredSpeed = next;
      this.update({ speed: 1, notice: "Playback speed applies to non-live tracks; live radio stays at 1×" });
      return;
    }
    this.preferredSpeed = next;
    await this.mpv?.setSpeed?.(next);
    this.update({ speed: next });
  }
  setSleepFade(enabled: boolean): void {
    this.sleepFade = enabled !== false;
    if (!this.sleepFade) void this.restoreFadeVolume();
  }
  private async restoreFadeVolume(): Promise<void> {
    if (this.preFadeVolume === null) return;
    const target = this.preFadeVolume;
    this.preFadeVolume = null;
    this.mpv?.setInitialVolume(target);
    if (this.mpv?.processId) await this.mpv.setVolume(target).catch(() => {});
  }
  setSleepTimer(mode: "minutes" | "track" | "album" | "off", minutes = 30): void {
    if (mode !== "off" && !this.mpvPath) throw Error("Sleep timers need mpv; an external player must be paused in its own app.");
    if (mode === "minutes" && (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440)) throw Error("Choose 1–1440 minutes.");
    if (mode === "album" && !this.state.track?.album) throw Error("This item has no known album boundary.");
    if (mode !== "off" && mode !== "minutes" && (!this.state.track || isLive(this.state.track))) throw Error("Use a minute timer for live radio.");
    clearTimeout(this.sleepTimeout);
    void this.restoreFadeVolume();
    this.update({ sleepTimer: mode === "off" ? undefined : { mode, ...(mode === "minutes" ? { remaining: minutes * 60 } : {}) } });
    if (mode === "track" || mode === "album") {
      this.cancelPrefetch();
      // An already appended entry survives aborting the resolver.
      void this.mpv?.clearNext().catch(() => {
        if (this.state.sleepTimer?.mode === mode) this.update({ notice: "Could not clear the next track in mpv" });
      });
    }
    if (mode !== "minutes") return;
    this.sleepDeadline = Date.now() + minutes * 60_000;
    const FADE_SEC = 10;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((this.sleepDeadline - Date.now()) / 1000));
      if (!remaining) {
        void this.suspendPlayback("Sleep timer finished").finally(() => void this.restoreFadeVolume());
        this.update({ sleepTimer: undefined });
        return;
      }
      if (this.sleepFade && remaining <= FADE_SEC && this.mpv?.processId && !this.state.paused) {
        if (this.preFadeVolume === null) this.preFadeVolume = this.state.volume;
        const faded = Math.max(0, Math.round((this.preFadeVolume * remaining) / (FADE_SEC + 1)));
        void this.mpv.setVolume(faded).catch(() => {});
      }
      this.update({ sleepTimer: { mode: "minutes", remaining } });
      this.sleepTimeout = setTimeout(tick, 1000); this.sleepTimeout.unref?.();
    };
    tick();
  }
  /** Retain queue/position, cancel in-flight loads and never resume implicitly. */
  async suspendPlayback(notice = "Paused for system sleep"): Promise<void> {
    if (this.state.engine === "external" && this.state.track) { this.update({notice:"Pause playback in your external player"}); return; }
    this.autoAdvanceBlocked = true;
    this.playRequest++; this.resolving?.abort(); this.cancelPrefetch();
    this.update({ paused: true, loading: false, notice });
    if (this.mpv?.processId) {
      if (isLive(this.state.track)) await this.mpv.stop().catch(() => {});
      else await this.mpv.command(["set_property", "pause", true]).catch(() => {});
    }
  }
  async seekChapter(index: number): Promise<void> {
    const chapter = this.state.chapters?.[index];
    if (chapter && !isLive(this.state.track) && this.state.seekable !== false) await this.seekTo(chapter.time);
  }
  async seekTo(seconds: number): Promise<void> {
    if (!this.mpv || !Number.isFinite(seconds) || !this.state.track || isLive(this.state.track) || this.state.seekable === false || this.state.loading) return;
    const position = Math.max(0, Math.min(this.state.duration || seconds, seconds));
    const request = this.playRequest;
    await this.mpv?.seekAbsolute(position);
    if (request === this.playRequest) this.update({ position });
  }
  async resumeTrack(track: Track, position: number, mode: PlaybackMode = "audio"): Promise<void> {
    // Only the selected occurrence is changed; existing queue and order survive.
    if (!this.mpvPath || isLive(track) || !Number.isFinite(position)) return this.selectTrack(track, [track], mode);
    const at = this.state.index >= 0 ? this.state.index + 1 : this.state.list.length;
    this.enqueue(track, true);
    await this.play(track, this.state.list, at, false, false, mode, Math.max(0, Math.min(position, track.durationSec && track.durationSec > 0 ? track.durationSec : position)));
  }
  private continuation?: QueueContinuation;
  private continuationEnabled = false;
  private autoplayEnabled = false;
  private radioProvider?: typeof FetchSongRadio;
  setAutoplayEnabled(enabled: boolean, provider?: typeof FetchSongRadio): void {
    this.autoplayEnabled = enabled === true;
    if (provider) this.radioProvider = provider;
  }
  private async getRadio(vid: string, signal: AbortSignal): Promise<StreamTrack[]> {
    if (this.radioProvider) return this.radioProvider(vid, signal);
    const { fetchSongRadio } = await import("../sources/music");
    return fetchSongRadio(vid, signal);
  }
  async startSongRadio(seed: Track): Promise<number> {
    const vid = youtubeVideoId(seed);
    if (!vid) throw Error("Song radio requires a non-live YouTube track.");
    const ctrl = new AbortController();
    const radioTracks = await this.getRadio(vid, ctrl.signal);
    const existing = new Set(this.state.list.map(t => t.id));
    const fresh = radioTracks.filter(t => !existing.has(t.id));
    if (!fresh.length) {
      this.update({ notice: "No additional song radio tracks returned" });
      return 0;
    }
    this.enqueueMany(fresh, false);
    this.update({ notice: `Song radio · added ${fresh.length} similar tracks` });
    return fresh.length;
  }
  setContinuationEnabled(enabled: boolean): void {
    this.continuationEnabled = enabled;
    if (!enabled) this.clearContinuation();
  }
  clearContinuation(): void {
    this.continuation?.cancel(); this.continuation = undefined;
    if (this.state.continuationStatus) this.update({ continuationStatus: undefined });
  }
  /** Called only after explicitly starting a browsed online collection. */
  setContinuation(loader: QueueLoader | undefined): void {
    this.clearContinuation();
    if (!this.continuationEnabled || !loader) return;
    this.continuation = new QueueContinuation(loader, this.state.list,
      tracks => this.enqueueMany(tracks), message => this.update({ continuationStatus: message }));
    this.update({ continuationStatus: "Playlist continuation ready" });
    this.maybeContinue();
  }
  retryContinuation(): Promise<void> { return this.continuation?.load(true) ?? Promise.resolve(); }
  private maybeContinue(): void {
    if (this.continuation?.available && this.state.repeat !== "one" && !isLive(this.state.track) &&
      this.state.index >= 0 && this.order.length - this.order.indexOf(this.state.index) <= 4) void this.continuation.load();
  }
  private mpvPath: string | null;
  private readonly opener: Opener;
  private mpv: MpvPlayer | null = null;
  private state: PlaybackState;
  /**
   * Play order: a permutation of list indices. Linear ([0,1,2,...]) normally,
   * a shuffled permutation while shuffle is on. next()/prev() walk this.
   */
  private order: number[] = [];
  /**
   * Indices actually played within the current list, oldest first. Shuffle's
   * prev() walks this instead of the order: it survives reshuffles and works
   * from the head of a cycle, where the order has no "before".
   */
  private backStack: number[] = [];
  /** True while prev() replays a popped entry, so it isn't pushed back. */
  private popping = false;
  private playRequest = 0;
  /** Identifies a playback request across state ticks, stops and shutdown. */
  get requestVersion(): number { return this.playRequest; }
  private resolving: AbortController | null = null;
  private prefetchAbort: AbortController | null = null;
  private prefetchWork: Promise<void> = Promise.resolve();
  private prefetchToken = 0;
  private prepared: { token: number; index: number; track: Track; media: ResolvedMedia; withoutCookies: boolean } | null = null;

  constructor(mpvPath: string | null, opener: Opener = openPath, private readonly resolver?: MediaResolver) {
    super();
    this.mpvPath = mpvPath;
    this.opener = opener;
    const engine: Engine = mpvPath ? "mpv" : "external";
    this.state = {
      track: null,
      list: [],
      index: -1,
      paused: false,
      position: 0,
      duration: 0,
      volume: 100,
      engine,
      mpvAvailable: Boolean(mpvPath),
      repeat: "off",
      shuffle: false,
      loading: false,
      canControl: engine === "mpv",
      speed: 1,
      replayGain: "off",
    };
  }

  get mpvProcessId(): number | undefined { return this.mpv?.processId; }

  getState(): PlaybackState {
    return this.state;
  }

  /** Queue rows in actual play order; index identifies a particular occurrence. */
  queueEntries(): { index: number; track: Track }[] {
    return this.order.map((index) => ({ index, track: this.state.list[index]! }));
  }

  session(): ListeningSession {
    let { list, index } = this.state;
    let { order, backStack } = this;
    if (order.length > MAX_SESSION_TRACKS) {
      // Keep the next entries in play order, filling spare room with previous
      // entries. Preserve underlying list order when shuffle is turned off.
      const start = Math.max(0, Math.min(order.indexOf(index), order.length - MAX_SESSION_TRACKS));
      const window = order.slice(start, start + MAX_SESSION_TRACKS);
      const kept = [...window].sort((a, b) => a - b);
      const remap = new Map(kept.map((original, i) => [original, i]));
      list = kept.map(i => list[i]!);
      index = remap.get(index) ?? -1;
      order = window.map(i => remap.get(i)!);
      backStack = backStack.filter(i => remap.has(i)).map(i => remap.get(i)!);
    }
    const streams = Object.fromEntries(list.filter(isStream).map(t => [t.id, streamMetadata(t)]));
    return { version: 2, streams, ids: list.map(t => t.id), index,
      order: [...order], backStack: [...backStack], position: isLive(this.state.track) ? 0 : this.state.position,
      volume: this.state.volume, shuffle: Boolean(this.state.shuffle), repeat: this.state.repeat };
  }

  /**
   * Read progress only while the rest of a saved session still matches.
   * Queue edits and reshuffles replace list or order. History also changes
   * in place, so compare its bounded contents, including repeated tracks.
   */
  sessionPositionReader(): () => number | undefined {
    const { list, index, volume, shuffle, repeat } = this.state;
    const order = this.order;
    const history = [...this.backStack];
    return () => {
      const s = this.state;
      if (list !== s.list || order !== this.order || index !== s.index ||
          volume !== s.volume || shuffle !== s.shuffle || repeat !== s.repeat ||
          history.length !== this.backStack.length ||
          history.some((entry, i) => entry !== this.backStack[i])) return;
      return isLive(s.track) ? 0 : s.position;
    };
  }

  async restoreSession(s: ListeningSession, resolve: (id: string) => LibraryTrack | undefined): Promise<void> {
    const list: Track[] = [];
    const map = new Map<number, number>();
    const streams = s.version === 2 ? s.streams : undefined;
    s.ids.forEach((id, i) => {
      const t = resolve(id) ?? (streams && Object.hasOwn(streams, id) ? streams[id] : undefined);
      if (t) { map.set(i, list.length); list.push(t); }
    });
    const remap = (xs: number[]) => xs.flatMap(i => map.has(i) ? [map.get(i)!] : []);
    this.order = remap(s.order);
    this.backStack = remap(s.backStack);
    const index = map.get(s.index) ?? -1;
    this.update({ list, index, track: list[index] ?? null, position: index < 0 || isLive(list[index]!) ? 0 : s.position,
      volume: s.volume, shuffle: s.shuffle, repeat: s.repeat, paused: true });
    // Restore never opens an external application or starts audible playback.
    // Remote restoration is lazy: offline launch remains usable and silent.
    if (index >= 0 && this.mpvPath && !isStream(list[index]!)) {
      await this.play(list[index]!, list, index, true, false, "audio", s.position);
    }
  }

  /** Enqueue is non-interrupting, including when the player is idle. */
  enqueue(track: Track, next = false): void {
    this.enqueueMany([track], next);
  }

  /** Insert a selection in display order, notifying/persisting only once. */
  enqueueMany(tracks: readonly Track[], next = false): void {
    if (tracks.length === 0) return;
    const at = next && this.state.index >= 0 ? this.state.index + 1 : this.state.list.length;
    const list = [...this.state.list];
    list.splice(at, 0, ...tracks);
    const shift = (i: number) => i >= at ? i + tracks.length : i;
    this.order = this.order.map(shift);
    this.backStack = this.backStack.map(shift);
    const index = this.state.index >= 0 ? shift(this.state.index) : -1;
    const pos = next && index >= 0 ? this.order.indexOf(index) + 1 : this.order.length;
    this.order.splice(pos, 0, ...tracks.map((_, i) => at + i));
    this.update({ list, index });
  }

  async playQueueIndex(index: number, mode: PlaybackMode = "audio"): Promise<void> {
    const t = this.state.list[index];
    if (t) await this.play(t, this.state.list, index, false, false, mode);
  }

  /** Refresh trusted station metadata without reconnecting or replacing names. */
  refreshStationArtwork(track: StreamTrack): void {
    if (track.streamType !== "radio") return;
    const enrich = (t: Track): Track => isStream(t) && t.streamType === "radio" && t.streamUrl === track.streamUrl
      ? { ...t, ...(isHttpUrl(track.thumbnailUrl) ? { thumbnailUrl: track.thumbnailUrl } : {}),
        ...(isHttpUrl(track.stationWebsite) ? { stationWebsite: track.stationWebsite } : {}) } : t;
    this.update({ list: this.state.list.map(enrich), track: this.state.track ? enrich(this.state.track) : null });
  }

  /** Rename matching radio entries in place, never reload audio or add duplicates. */
  renameStation(url: string, title: string): void {
    const rename = (t: Track): Track => isStream(t) && t.streamType === "radio" && t.streamUrl === url ? { ...t, title } : t;
    this.state = { ...this.state, list: this.state.list.map(rename), track: this.state.track ? rename(this.state.track) : null };
    this.update({});
  }

  /** Keep queued extras when choosing a song already in the current context. */
  async selectTrack(track: Track, context: Track[], mode: PlaybackMode = "audio"): Promise<void> {
    const index = this.state.list.findIndex(t => t.id === track.id);
    const queuedIds = new Set(this.state.list.map(t => t.id));
    const sameContext = context.length > 1 && context.every(t => queuedIds.has(t.id));
    if (index >= 0 && sameContext) return this.playQueueIndex(index, mode);
    if (context.length === 1 && this.state.list.length) {
      const at = this.state.index >= 0 ? this.state.index + 1 : this.state.list.length;
      this.enqueue(track, true);
      return this.playQueueIndex(at, mode);
    }
    return this.play(track, context, -1, false, false, mode);
  }

  /** Move in actual play order, and retain that edit when shuffle is disabled. */
  moveQueue(index: number, delta: -1 | 1): void {
    const pos = this.order.indexOf(index);
    const other = this.order[pos + delta];
    if (pos < 0 || other === undefined) return;
    const oldIndices = this.state.list.map((_, i) => i);
    oldIndices.splice(index, 1);
    oldIndices.splice(other, 0, index);
    const map = new Map(oldIndices.map((old, i) => [old, i]));
    [this.order[pos], this.order[pos + delta]] = [other, index];
    this.order = this.order.map(i => map.get(i)!);
    this.backStack = this.backStack.map(i => map.get(i)!);
    this.update({ list: oldIndices.map(i => this.state.list[i]!), index: map.get(this.state.index) ?? -1 });
  }

  async removeQueue(index: number): Promise<void> {
    if (!this.state.list[index]) return;
    if (index === this.state.index) {
      const pos = this.order.indexOf(index);
      const replacement = this.order[pos + 1] ?? this.order[pos - 1];
      if (replacement === undefined) { await this.stop(); return; }
      await this.playQueueIndex(replacement);
    }
    const shift = (i: number) => i > index ? i - 1 : i;
    this.order = this.order.filter(i => i !== index).map(shift);
    this.backStack = this.backStack.filter(i => i !== index).map(shift);
    this.update({ list: this.state.list.filter((_, i) => i !== index), index: shift(this.state.index) });
  }

  /** Enable mpv after construction (e.g. once it finishes auto-installing). */
  enableMpv(mpvPath: string): void {
    this.mpvPath = mpvPath;
    const engine: Engine = this.state.track ? this.state.engine : "mpv";
    this.update({
      mpvAvailable: true,
      engine,
      canControl: engine === "mpv",
    });
  }

  private update(patch: Partial<PlaybackState>): void {
    if (patch.error && patch.error !== this.state.error) void logEvent("player", patch.error);
    this.state = { ...this.state, ...patch };
    // Raise the session-cap notice once when a queue crosses the limit so it
    // stays transient and normal playback details return after transport keys.
    const overLimit = this.state.list.length > MAX_SESSION_TRACKS;
    if (overLimit && !this.sessionLimitWarned) {
      this.sessionLimitWarned = true;
      if (this.state.notice === undefined) {
        this.state.notice = SESSION_LIMIT_NOTICE;
        clearTimeout(this.sessionNoticeTimer);
        this.sessionNoticeTimer = setTimeout(() => {
          this.sessionNoticeTimer = undefined;
          if (this.state.notice === SESSION_LIMIT_NOTICE) this.update({ notice: undefined });
        }, 5_000);
        this.sessionNoticeTimer.unref?.();
      }
    } else if (!overLimit) {
      this.sessionLimitWarned = false;
      clearTimeout(this.sessionNoticeTimer);
      this.sessionNoticeTimer = undefined;
      if (this.state.notice === SESSION_LIMIT_NOTICE) this.state.notice = undefined;
    } else if (this.state.notice !== SESSION_LIMIT_NOTICE && this.sessionNoticeTimer) {
      clearTimeout(this.sessionNoticeTimer);
      this.sessionNoticeTimer = undefined;
    }
    if (patch.track !== undefined || patch.broadcastTitle !== undefined || patch.loading === false) {
      const track = this.state.track;
      this.mpv?.setMediaTitle?.(track ? [track.artist, track.title, this.state.broadcastTitle].filter(Boolean).join(" · ") : "JukeboxCli");
    }
    this.emit("state", this.state);
    if (patch.index !== undefined || patch.track !== undefined) this.maybeContinue();
    if (patch.list || patch.repeat !== undefined) this.schedulePrefetch();
  }

  private cancelPrefetch(): void {
    this.prefetchAbort?.abort(); this.prefetchAbort = null;
    this.prefetchToken++; this.prepared = null;
    this.update({ preloading: false, nextReady: false });
  }

  private async media(track: Track, signal: AbortSignal, fresh = false, mode: PlaybackMode = "audio", withoutCookies = false): Promise<ResolvedMedia> {
    if (mode === "video") track = videoSource(track) ?? track;
    if (!isStream(track)) return { url: track.filePath, expiresAt: Infinity };
    if (!this.resolver) throw new Error("Streaming is not available in this player.");
    return withoutCookies ? this.resolver(track, signal, fresh, mode, { withoutCookies: true }) : this.resolver(track, signal, fresh, mode);
  }

  private applyMetadata(index: number, media: ResolvedMedia): Track {
    const track = this.state.list[index]!;
    if (!isStream(track) || !media.metadata) return track;
    const enriched = { ...track, ...media.metadata,
      durationSec: Number.isFinite(media.metadata.durationSec) && media.metadata.durationSec! > 0
        ? media.metadata.durationSec : track.durationSec };
    const list = this.state.list.map((t, i) => i === index ? enriched : t);
    // Metadata is not a queue edit: don't invalidate the preload in progress.
    this.state = { ...this.state, list, ...(index === this.state.index ? { track: enriched, duration: isLive(enriched) ? 0 : enriched.durationSec ?? 0 } : {}) };
    this.update({});
    return enriched;
  }

  private schedulePrefetch(): void {
    this.cancelPrefetch();
    const m = this.mpv;
    if (!m || this.state.loading || !this.state.track || this.autoAdvanceBlocked || this.state.sleepTimer?.mode === "track" || this.state.sleepTimer?.mode === "album") return;
    const signal = (this.prefetchAbort = new AbortController()).signal;
    const token = this.prefetchToken;
    const index = onEndedDecision(this.order, this.state.index, this.state.repeat);
    const track = index === "stop" ? undefined : this.state.list[index];
    const withoutCookies = index === this.state.index && this.state.withoutCookies === true;
    this.prefetchWork = (async () => {
      await m.clearNext();
      if (signal.aborted) return;
      // Live sources have no planned EOF. Never open a station speculatively,
      // or prepare another entry while listening to one indefinitely.
      if (!track || index === "stop" || isLive(track) || isLive(this.state.track)) { this.update({ preloading: false, nextReady: false }); return; }
      this.update({ preloading: true, nextReady: false });
      const media = await this.media(track, signal, false, "audio", withoutCookies);
      if (signal.aborted) return;
      const enriched = this.applyMetadata(index, media);
      if (isLive(enriched)) { this.update({ preloading: false, nextReady: false }); return; }
      this.prepared = { token, track: enriched, index, media, withoutCookies };
      await m.preloadNext(media, token, signal);
      if (!signal.aborted) this.update({ preloading: false, nextReady: true });
    })().catch(() => {
      if (!signal.aborted) { this.prepared = null; this.update({ preloading: false, nextReady: false }); }
    });
  }

  private ensureMpv(): MpvPlayer | null {
    if (!this.mpvPath) return null;
    if (this.mpv) return this.mpv;
    const m = new MpvPlayer(this.mpvPath);
    void m.setEqualizer?.(this.eq);
    void m.setReplayGain?.(this.replayGain);
    void m.setLoudnessNorm?.(this.loudnessNorm);
    void m.setSpeed?.(isLive(this.state.track) ? 1 : this.preferredSpeed);
    m.setInitialVolume(this.state.volume);
    m.on("audio-tool-warning", (notice: string) => this.update({ notice }));
    m.on("media-key", (action: string) => {
      void dispatchMediaAction(this, action).catch(() => this.update({ error: "Media control failed; use the player keys to retry." }));
    });
    m.on("property", (name: string, data: unknown) => {
      if (name === "chapter-list") { const chapters = validChapters(data); this.update({ chapters: chapters.length ? chapters : this.resolvedChapters }); return; }
      if (name === "track-list") { this.update({ mediaTracks: validMediaTracks(data) }); return; }
      if (name === "sub-visibility" && typeof data === "boolean") { this.update({ subVisible: data }); return; }
      if (name === "ontop" && typeof data === "boolean") { this.update({ onTop: data }); return; }
      if (name === "audio-codec-name" || name === "audio-params" || name === "audio-out-params" || name === "audio-bitrate") {
        const details = { ...this.state.audioDetails };
        const p = data && typeof data === "object" ? data as Record<string, unknown> : {};
        const rate = typeof p.samplerate === "number" && Number.isFinite(p.samplerate) && p.samplerate > 0 ? p.samplerate : undefined;
        if (name === "audio-codec-name") details.codec = typeof data === "string" ? data.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 60) : undefined;
        if (name === "audio-bitrate") details.bitrate = typeof data === "number" && Number.isFinite(data) && data > 0 ? data : undefined;
        if (name === "audio-params") { details.decodedRate = rate; details.channels = typeof p["hr-channels"] === "string" ? String(p["hr-channels"]).replace(/[\x00-\x1f\x7f]/g, "").slice(0, 40) : undefined; }
        if (name === "audio-out-params") details.outputRate = rate;
        this.update({ audioDetails: details }); return;
      }
      if (name === "time-pos" && typeof data === "number") {
        void this.checkSponsorSkip(data);
        const pos = Math.floor(data);
        if (pos !== this.state.position) this.update({ position: pos });
      } else if (name === "duration" && typeof data === "number" && Number.isFinite(data) && data > 0 && !isLive(this.state.track)) {
        this.update({ duration: Math.floor(data) });
      } else if (name === "seekable" && typeof data === "boolean") {
        this.update({ seekable: data });
      } else if (name === "metadata" && isLive(this.state.track)) {
        const tags = data && typeof data === "object" ? Object.entries(data) : [];
        const title = tags.find(([key, value]) => /^(icy-title|title)$/i.test(key) && typeof value === "string")?.[1];
        this.update({ broadcastTitle: typeof title === "string" ? title.slice(0, 500) : undefined });
      } else if (name === "pause" && typeof data === "boolean") {
        this.update({ paused: data });
      } else if (name === "volume" && typeof data === "number") {
        if (this.preFadeVolume !== null) return;
        const vol = clampVolume(data);
        if (vol !== this.state.volume) this.update({ volume: vol });
      }
    });
    m.on("spectrum", (levels: number[]) => this.emit("spectrum", levels));
    m.on("ended", () => void this.onEnded().catch(() => this.update({ error: "Could not advance playback. Select a queue entry to retry." })));
    m.on("advanced", (token: number) => {
      if (this.autoAdvanceBlocked) { void this.suspendPlayback(this.state.notice); return; }
      const next = this.prepared;
      if (!next || next.token !== token) return;
      this.playRequest++;
      const request = this.playRequest;
      if (this.state.index >= 0 && next.index !== this.state.index) this.backStack.push(this.state.index);
      this.backStack = this.backStack.slice(-500);
      this.prepared = null;
      this.resolvedChapters = next.media.chapters ?? [];
      this.update({ track: next.track, index: next.index, position: 0,
        chapters: this.resolvedChapters, mediaTracks: [], lastSkippedSegment: undefined, notice: undefined,
        mode: "audio", duration: next.track.durationSec ?? 0, loading: false, engine: "mpv", canControl: true, error: undefined, cookieRetryAvailable: false, withoutCookies: next.withoutCookies,
        broadcastTitle: undefined, seekable: undefined });
      this.loadSponsorSegments(next.track);
      this.schedulePrefetch();
      // mpv does not re-emit unchanged true properties on gapless advance;
      // refresh seekable explicitly so SponsorBlock and seek guards stay accurate.
      void m.command?.(["get_property", "seekable"])?.then(val => {
        if (request === this.playRequest && typeof val === "boolean") this.update({ seekable: val });
      })?.catch(() => {});
    });
    m.on("media-error", (token: number | null) => {
      if (this.state.loading) return; // foreground load handles its own retry
      const next = this.prepared;
      if (next && next.token === token) {
        void this.play(next.track, this.state.list, next.index, this.state.paused, true, "audio", 0, next.withoutCookies);
      } else {
        this.update({ error: "Playback interrupted. Press enter on the track in Queue to retry, or n to skip.", loading: false, paused: true });
      }
    });
    // If mpv dies unexpectedly mid-session, drop our handle so the next play()
    // spins up a fresh process (MpvPlayer also resets its own socket state).
    m.on("quit", () => {
      if (this.mpv === m) {
        this.mpv = null;
        this.playRequest++; this.resolving?.abort(); this.cancelPrefetch(); this.clearContinuation();
        this.update({ track: null, paused: true, loading: false, position: 0, mode: "audio", error: undefined, cookieRetryAvailable: false, withoutCookies: false });
      }
    });
    this.mpv = m;
    return m;
  }

  private rebuildOrder(): void {
    const len = this.state.list.length;
    if (this.state.shuffle) {
      this.order = shuffledOrder(len, this.state.index);
    } else {
      this.order = Array.from({ length: len }, (_, i) => i);
    }
  }

  /** A track finished on its own: honor repeat/shuffle via the pure decision. */
  private async onEnded(): Promise<void> {
    if (this.autoAdvanceBlocked) return;
    const timer = this.state.sleepTimer;
    const next = this.upNext(1)[0];
    if (timer?.mode === "track" || (timer?.mode === "album" && (!next || !next.album || next.album !== this.state.track?.album || next.artist !== this.state.track?.artist))) {
      this.setSleepTimer("off"); await this.suspendPlayback("Sleep timer finished"); return;
    }
    if (isLive(this.state.track)) {
      this.cancelPrefetch();
      this.update({ paused: true, loading: false, error: "Live broadcast ended or disconnected. Space reconnects · n skips." });
      return;
    }
    const request = this.playRequest;
    if (this.state.repeat !== "one" && this.upNext(1).length === 0) await this.continuation?.load();
    if (request !== this.playRequest) return;
    await this.prefetchWork;
    if (request !== this.playRequest) return;
    if (this.prepared && this.prepared.media.expiresAt > Date.now() && await this.mpv?.playPrepared(this.prepared.token)) return;
    const decision = onEndedDecision(
      this.order,
      this.state.index,
      this.state.repeat,
    );
    if (decision === "stop") {
      if (this.continuation?.available) { this.update({ paused: true, loading: false }); return; }
      if (this.autoplayEnabled && this.state.repeat === "off" && !this.autoAdvanceBlocked && this.state.track) {
        const vid = youtubeVideoId(this.state.track);
        if (vid) {
          try {
            const ctrl = new AbortController();
            const radio = await this.getRadio(vid, ctrl.signal);
            if (request !== this.playRequest) return;
            const existing = new Set(this.state.list.map(t => t.id));
            const fresh = radio.filter(t => !existing.has(t.id));
            if (fresh.length) {
              const firstIndex = this.state.list.length;
              this.enqueueMany(fresh, false);
              this.update({ notice: `Autoplay · added ${fresh.length} similar tracks` });
              await this.play(this.state.list[firstIndex]!, this.state.list, firstIndex);
              return;
            }
          } catch {
            if (request !== this.playRequest) return;
          }
        }
      }
      // Nothing left to play. Clear cleanly so the now-playing bar returns to
      // its idle "pick a song" state. Without this, mpv idles at EOF (it stays
      // up with --idle=yes), the bar freezes at 100%, and every transport key
      // silently no-ops because mpv reports the file as unloaded, which reads
      // as a softlock, especially with a single-song list.
      await this.stop();
      return;
    }
    await this.play(this.state.list[decision]!, this.state.list, decision, false, false, "audio", 0,
      decision === this.state.index && this.state.withoutCookies === true);
  }

  cycleRepeat(): void {
    const next: RepeatMode =
      this.state.repeat === "off"
        ? "all"
        : this.state.repeat === "all"
          ? "one"
          : "off";
    this.update({ repeat: next });
  }

  /**
   * Toggle shuffle. Turning it on reshuffles the list while keeping the current
   * track current; turning it off resumes linear order from the current track.
   * The underlying list is never mutated.
   */
  toggleShuffle(): void {
    const shuffle = !this.state.shuffle;
    this.state = { ...this.state, shuffle };
    this.rebuildOrder();
    this.update({});
    this.schedulePrefetch();
  }

  /**
   * Swap in a bigger list around the track that is already playing, without
   * touching the audio: only next/prev gain somewhere to go. Used when a
   * resumed single-track session turns shuffle on over the whole library.
   */
  adoptList(list: Track[], index: number): void {
    const cur = this.state.track;
    if (!cur || index < 0 || index >= list.length) return;
    if (list[index]!.id !== cur.id) return;
    this.clearContinuation();
    this.backStack = [];
    this.state = { ...this.state, list, index };
    this.rebuildOrder();
    this.update({});
    this.schedulePrefetch();
  }

  async play(track: Track, list: Track[] = [track], index = -1, startPaused = false, fresh = false, mode: PlaybackMode = "audio", startPosition = 0, withoutCookies = false): Promise<void> {
    this.autoAdvanceBlocked = false;
    this.resolvedChapters = [];
    this.update({ notice: undefined, audioDetails: undefined, chapters: [], mediaTracks: [], lastSkippedSegment: undefined });
    this.loadSponsorSegments(track);
    const request = ++this.playRequest;
    this.resolving?.abort();
    const signal = (this.resolving = new AbortController()).signal;
    this.cancelPrefetch();
    const idx = index >= 0 ? index : list.findIndex((t) => t.id === track.id);
    const safeIdx = idx < 0 ? 0 : idx;
    // A continuation of the same list (e.g. from next()/prev()) keeps the
    // existing order so an in-progress shuffle cycle is preserved; a new list
    // (or a stale order length) rebuilds it for the current shuffle setting.
    const newList = list !== this.state.list || this.order.length !== list.length;
    const fromIndex = this.state.index;
    if (newList) {
      this.clearContinuation();
      this.backStack = [];
    } else if (!this.popping && fromIndex >= 0 && safeIdx !== fromIndex) {
      this.backStack.push(fromIndex);
      if (this.backStack.length > 500) this.backStack.shift();
    }
    this.state = { ...this.state,
      mode,
      list,
      index: safeIdx,
      position: startPosition,
      duration: isLive(track) ? 0 : track.durationSec ?? 0,
      paused: startPaused,
      loading: Boolean(this.mpvPath),
      error: undefined, cookieRetryAvailable: false, withoutCookies, nextReady: false, preloading: false,
      seekable: undefined, broadcastTitle: undefined,
    };
    if (newList) this.rebuildOrder();
    this.update({ track });

    const m = this.ensureMpv();
    if (m) {
      try {
        // Cancel any old audible/preloaded entry before a slow URL lookup.
        await m.stop();
        if (request !== this.playRequest) return;
        const media = await this.media(track, signal, fresh, mode, withoutCookies);
        if (request !== this.playRequest) return;
        this.applyMetadata(this.state.index, media);
        const load = async (resolved: ResolvedMedia) => {
          this.resolvedChapters = resolved.chapters ?? [];
          const effectiveSpeed = isLive(this.state.track) ? 1 : this.preferredSpeed;
          await m.setSpeed?.(effectiveSpeed)?.catch(() => {});
          if (request !== this.playRequest) return;
          this.update({ chapters: this.resolvedChapters, speed: effectiveSpeed });
          if (request !== this.playRequest) return;
          await m.loadMedia({ ...resolved, mode, startPosition }, startPaused);
          if (request !== this.playRequest) return;
          if (mode === "video" && !(await m.command(["get_property", "vid"]))) throw new StreamResolutionError("no-video");
          if (mode === "video" && resolved.audioUrl && !(await m.command(["get_property", "aid"]))) throw new StreamResolutionError("no-audio");
        };
        try { await load(media); }
        catch (error) {
          if ((!isStream(track) && !(mode === "video" && isStream(videoSource(track) ?? track))) || fresh || signal.aborted) throw error;
          await m.stop();
          const renewed = await this.media(track, signal, true, mode, withoutCookies);
          if (request !== this.playRequest) return;
          this.applyMetadata(this.state.index, renewed);
          await load(renewed);
        }
        if (request !== this.playRequest) return;
        const volume = clampVolume(await m.getVolume());
        if (request !== this.playRequest) return;
        this.update({
          engine: "mpv",
          canControl: true,
          loading: false,
          volume,
        });
        this.schedulePrefetch();
        return;
      } catch (error) {
        if (request !== this.playRequest) return;
        if (isStream(track) || mode === "video") {
          await m.stop().catch(() => {});
          if (request !== this.playRequest) return;
          const reason = error instanceof StreamResolutionError ? error.message : undefined;
          this.update({ engine: "mpv", canControl: true, loading: false, paused: true,
            cookieRetryAvailable: !withoutCookies && error instanceof StreamResolutionError && error.reason === "cookies",
            error: mode === "video" ? `${reason ?? "Could not start video playback in mpv."} Press W in Player to try audio.`
              : reason ?? "Could not play this stream. Select it in Queue to retry, or n to skip." });
          return;
        }
        // mpv failed to start or load: fall through to the external opener.
        // The failed instance may still own a live process, its IPC socket,
        // and our listeners; quit() tears all of that down (it is safe on an
        // already-dead process) so nothing lingers orphaned when the next
        // play() spawns a fresh mpv. Drop our handle first so the "quit"
        // event this fires finds it already cleared.
        if (this.mpv === m) this.mpv = null;
        m.quit();
      }
    }
    this.update({ engine: "external", canControl: false, loading: false });
    if (isStream(track) || mode === "video") {
      this.update({ error: "Streaming needs mpv. Install mpv, then restart JukeboxCli.", paused: true });
    } else if (!startPaused) this.opener(track.filePath);
  }

  async setPlaybackMode(mode: PlaybackMode): Promise<void> {
    const s = this.state;
    if (!s.track || s.loading || (s.mode ?? "audio") === mode && !s.error) return;
    await this.play(s.track, s.list, s.index, s.paused, false, mode,
      isLive(s.track) || s.seekable === false ? 0 : s.position, s.withoutCookies);
  }

  /** User-selected recovery only: never automatically discard browser cookies. */
  async retryWithoutCookies(): Promise<void> {
    const s = this.state;
    if (!s.cookieRetryAvailable || !s.track || s.loading) return;
    await this.play(s.track, s.list, s.index, false, true, s.mode,
      isLive(s.track) || s.seekable === false ? 0 : s.position, true);
  }

  async togglePause(): Promise<void> {
    const suspended = this.autoAdvanceBlocked;
    this.autoAdvanceBlocked = false;
    this.update({ notice: undefined });
    if (suspended && this.state.track) {
      const s = this.state;
      const position = isLive(s.track) || s.duration > 0 && s.position >= s.duration - 1 ? 0 : s.position;
      await this.play(s.track!, s.list, s.index, false, true, s.mode, position, s.withoutCookies);
      return;
    }
    if (this.state.error && this.state.track) {
      await this.play(this.state.track, this.state.list, this.state.index, false, true, this.state.mode, this.state.position, this.state.withoutCookies); return;
    }
    if (!this.state.track) {
      const first = this.order[0];
      if (first !== undefined) await this.playQueueIndex(first);
      return;
    }
    if (isLive(this.state.track)) {
      if (this.state.paused) await this.play(this.state.track, this.state.list, this.state.index, false, true, this.state.mode, 0, this.state.withoutCookies);
      else {
        const request = ++this.playRequest;
        this.resolving?.abort(); this.cancelPrefetch();
        await this.mpv?.stop().catch(() => {});
        if (request === this.playRequest) this.update({ paused: true, loading: false, position: 0 });
      }
      return;
    }
    if (!this.mpv) {
      const index = this.state.index >= 0 ? this.state.index : this.order[0];
      if (index !== undefined) {
        await this.play(this.state.track, this.state.list, index, false, false, this.state.mode, this.state.position, this.state.withoutCookies);
      }
      return;
    }
    const was = this.state.paused;
    this.update({ paused: !was });
    try {
      await this.mpv.togglePause();
    } catch {
      this.update({ paused: was });
    }
  }

  /** Relative seek by `seconds` (mpv engine only). */
  async seek(seconds: number): Promise<void> {
    if (!this.mpv || this.state.loading || isLive(this.state.track) || this.state.seekable === false) return;
    const prev = this.state.position;
    const dur = this.state.duration;
    let next = Math.max(0, prev + seconds);
    if (dur > 0) next = Math.min(next, dur);
    this.update({ position: next });
    try {
      await this.mpv.seekRelative(seconds);
    } catch {
      this.update({ position: prev });
    }
  }

  async restart(): Promise<void> {
    const { track, list, index } = this.state;
    if (!track || this.state.loading || isLive(track) || this.state.seekable === false) return;
    const request = this.playRequest;
    if (this.mpv && !this.autoAdvanceBlocked) {
      try {
        await this.mpv.seekAbsolute(0);
        if (request !== this.playRequest) return;
        if (this.state.paused) await this.mpv.command(["set_property", "pause", false]);
        if (request === this.playRequest) this.update({ position: 0, paused: false });
        return;
      } catch {
        if (request !== this.playRequest) return;
        // Fall through to reload if mpv cannot seek or resume.
      }
    }
    if (list.length && index >= 0) {
      await this.play(track, list, index);
    }
  }

  /** Nudge the volume by `delta`, clamped to 0..100. */
  async changeVolume(delta: number): Promise<void> {
    await this.setVolume(this.state.volume + delta);
  }

  /** Set the absolute volume, clamped to 0..100. */
  async setVolume(v: number): Promise<void> {
    this.preFadeVolume = null;
    const vol = clampVolume(v);
    this.update({ volume: vol });
    this.mpv?.setInitialVolume(vol);
    if (this.mpv) {
      try {
        await this.mpv.setVolume(vol);
        this.update({ volume: clampVolume(await this.mpv.getVolume()) });
      } catch {
        // keep the optimistic value if mpv is momentarily unavailable
      }
    }
  }

  /**
   * Stop playback and clear the current track. The engine stays selectable so a
   * later play() resumes normally; for mpv this unloads the file too.
   */
  async stop(): Promise<void> {
    this.clearContinuation();
    this.resolving?.abort(); this.cancelPrefetch();
    const request = ++this.playRequest;
    if (this.mpv) {
      try {
        await this.mpv.stop();
      } catch {
        // ignore, we still clear our own state below
      }
    }
    if (request !== this.playRequest) return;
    this.order = [];
    this.backStack = [];
    this.update({
      track: null,
      list: [],
      index: -1,
      position: 0,
      duration: 0,
      paused: false,
      loading: false,
      error: undefined, cookieRetryAvailable: false, withoutCookies: false, preloading: false, nextReady: false,
      seekable: undefined, broadcastTitle: undefined,
    });
  }

  async next(): Promise<void> {
    if (!this.state.list.length) return;
    const request = this.playRequest;
    if (this.upNext(1).length === 0) await this.continuation?.load();
    if (request !== this.playRequest) return;
    const ni = stepIndex(this.order, this.state.index, this.state.repeat, 1);
    if (ni === null) return; // end of the list
    const prepared = this.prepared;
    if (prepared?.index === ni && prepared.media.expiresAt > Date.now()) {
      await this.mpv?.command(["set_property", "pause", false]);
      if (await this.mpv?.playPrepared(prepared.token)) { this.update({ paused: false }); return; }
    }
    await this.play(this.state.list[ni]!, this.state.list, ni);
  }

  /**
   * The next `count` tracks after the current one, in actual play order
   * (shuffle-aware). Previewed with repeat off, so it shows what remains in
   * this cycle rather than looping or locking on repeat-one.
   */
  upNext(count: number): Track[] {
    const out: Track[] = [];
    let idx = this.state.index;
    for (let i = 0; i < count; i++) {
      const ni = stepIndex(this.order, idx, "off", 1);
      if (ni === null) break;
      const t = this.state.list[ni];
      if (!t) break;
      out.push(t);
      idx = ni;
    }
    return out;
  }

  async prev(): Promise<void> {
    if (!this.state.list.length) return;
    if (this.state.shuffle) {
      let back: number | undefined;
      while ((back = this.backStack.pop()) !== undefined) {
        if (
          back >= 0 &&
          back < this.state.list.length &&
          back !== this.state.index
        ) {
          break;
        }
      }
      if (back !== undefined) {
        this.popping = true;
        try {
          await this.play(this.state.list[back]!, this.state.list, back);
        } finally {
          this.popping = false;
        }
        return;
      }
      // Nothing heard before in this list; the order walk below still lets
      // repeat 'all' wrap to the end of the cycle.
    }
    const pi = stepIndex(this.order, this.state.index, this.state.repeat, -1);
    if (pi === null) return; // start of the list
    await this.play(this.state.list[pi]!, this.state.list, pi);
  }

  quit(): void {
    clearTimeout(this.sleepTimeout);
    clearTimeout(this.sessionNoticeTimer);
    this.sessionNoticeTimer = undefined;
    this.sponsorAbort?.abort();
    this.clearContinuation();
    this.resolving?.abort(); this.cancelPrefetch();
    this.playRequest++;
    const m = this.mpv;
    this.mpv = null;
    m?.quit();
  }
}
