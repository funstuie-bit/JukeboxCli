import { SIDEBAR_WIDTH } from "./navigation";
import type { PlaybackMode } from "../player/media";
import { RowMenuProvider, RowMenuOverlay } from "./components/RowActions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, usePaste, useStdout, useStdin } from "ink";
import { Spinner } from "@inkjs/ui";
import { ensureBinaries, type Binaries } from "../bin/binaries";
import { ensureFfmpeg } from "../bin/ffmpeg-fetch";
import { ensureMpvInstalled } from "../bin/mpv-install";
import { maybeUpdateYtDlp } from "../bin/ytdlp-update";
import { ytDlpProvider } from "../bin/ytdlp-policy";
import { loadConfig, type Config } from "../config/config";
import { ConfigSession } from "../config/session";
import { promises as fs } from "node:fs";
import { DownloadQueue } from "../download/queue";
import { loadQueue } from "../download/persist";
import { Library as LibraryStore } from "../library/library";
import { migrateOwnerLayout } from "../library/migrate";
import { reconcileLibrary } from "../library/reconcile";
import { legacyArchiveFile } from "../config/paths";
import type { Track } from "../library/types";
import { isLive, isStream, type PlayableTrack } from "../player/media";
import { PaletteProvider } from "./palette";
import { appearancePalette } from "./appearance";
import { MiniPlayer } from "./components/MiniPlayer";
import { CommandPalette } from "./components/CommandPalette";
import { ListeningTools } from "./components/ListeningTools";
import { MouseRow } from "./components/MouseRow";
import { watchLifecycle } from "../player/lifecycle";
import { startControlServer } from "../player/control-socket";
import { createTrackNotifier } from "../player/notify";
import { startMprisBridge } from "../player/mpris";
import { searchMusic } from "../sources/music";
import { fuzzyFilter } from "../util/fuzzy";
import { Playback, type PlaybackState } from "../player/playback";
import { closeFullscreenVisualizer } from "../player/fullscreen-visualizer";
import { createStreamResolver } from "../player/resolve";
import { Discover } from "./sections/Discover";
import { Listen } from "./sections/Listen";
import { readSession, persistListeningSession } from "../player/session";
import { sessionFiles } from "../player/session-files";
import { PlayHistory } from "../player/history";
import { SavedPlaylistsStore, WatchLaterStore } from "../player/saved-lists";
import { PodcastStore } from "../sources/podcasts";
import { MediaServerStore } from "../sources/media-server";
import { Podcasts } from "./sections/Podcasts";
import { Servers } from "./sections/Servers";
import {
  StoreContext,
  type CaptureMode,
  type PlaylistsDepth,
  type Region,
  type Section,
  type Store,
} from "./store";
import { Sidebar } from "./components/Sidebar";
import { NowPlayingBar } from "./components/NowPlayingBar";
import { Rule } from "./components/Rule";
import { Footer, SplitFooter } from "./components/Footer";
import { HelpOverlay } from "./components/HelpOverlay";
import { Logo } from "./components/Logo";
import { LOGO_LINES } from "./logo";
import { footerHints, sectionForDigit, PLAYER_HINTS, WIDE_PLAYER_HINTS, WIDE_QUEUE_HINTS } from "./keymap";
import {
  handlePlayerMode,
  handlePlayerTransport,
  playerCanControl,
  shouldBlockPlayerSpace,
} from "./player-keys";
import { COLOR, ICON, RULE, playerPalette } from "./theme";
import { Library as LibrarySection } from "./sections/Library";
import { Playlists } from "./sections/Playlists";
import { History } from "./sections/History";
import { Download } from "./sections/Download";
import { Settings } from "./sections/Settings";
import { NowPlaying as NowPlayingView, playerLayout } from "./views/NowPlaying";
import { ListeningQueue } from "./views/ListeningQueue";
import { Home } from "./sections/Home";
import { useMouseWheel } from "./hooks/useMouseWheel";
import { logEvent } from "../diagnostics/log";
import { shortcutInput, shortcutLabel } from "./shortcuts";

interface Boot {
  library: LibraryStore;
  binaries: Binaries;
  queue: DownloadQueue;
  playback: Playback;
  history: PlayHistory;
  watchLater: WatchLaterStore;
  savedPlaylists: SavedPlaylistsStore;
  podcasts: PodcastStore;
  mediaServers: MediaServerStore;
  session?: ReturnType<typeof persistListeningSession>;
}

function Content({ section }: { section: Section }) {
  switch (section) {
    case "home": return <Home />;
    case "listen":
      return <Listen />;
    case "discover":
      return <Discover key="music" />;
    case "videos":
      return <Discover key="videos" videos />;
    case "podcasts":
      return <Podcasts />;
    case "servers":
      return <Servers />;
    case "player":
      return <NowPlayingView embedded />;
    case "queue":
      return <ListeningQueue />;
    case "library":
      return <LibrarySection />;
    case "playlists":
      return <Playlists />;
    case "history":
      return <History />;
    case "download":
      return <Download />;
    case "settings":
      return <Settings />;
  }
}

export function App({ initialAdd, initialPlay, initialOverrides }: { initialAdd?: string; initialPlay?: string; initialOverrides?: Partial<Config> } = {}) {
  // Own bracketed paste for the whole session. Specific text fields subscribe
  // separately; elsewhere a paste must never be interpreted as app shortcuts.
  usePaste(() => {});
  const { exit } = useApp();
  const { isRawModeSupported, stdin } = useStdin();
  const { stdout } = useStdout();
  const [size, setSize] = useState({
    rows: stdout?.rows ?? 24,
    cols: stdout?.columns ?? 80,
  });
  useEffect(() => {
    if (!stdout) return;
    let last = { rows: stdout.rows ?? 24, cols: stdout.columns ?? 80 };
    const onResize = (): void => {
      const next = { rows: stdout.rows ?? 24, cols: stdout.columns ?? 80 };
      if (next.rows === last.rows && next.cols === last.cols) return;
      // Shrinking strands rows outside the new viewport that Ink can no
      // longer erase (Ink only self-clears when the width drops, and ConPTY
      // reflow leaves similar junk), and they linger as mangled lines.
      // Hard-clear so the repaint that follows starts from a blank screen.
      if (next.rows < last.rows || next.cols < last.cols) {
        stdout.write("\x1b[2J\x1b[H");
      }
      last = next;
      setSize(next);
    };
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);
  const rows = size.rows;
  const cols = size.cols;

  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("Getting your music ready…");
  const [mpvStatus, setMpvStatus] = useState<string | null>(null);
  const [boot, setBoot] = useState<Boot | null>(null);
  const [config, setConfigState] = useState<Config | null>(null);
  const configSession = useRef<ConfigSession | null>(null);
  // Bumped by `r` on the setup-failed screen to re-run the whole bootstrap.
  const [bootAttempt, setBootAttempt] = useState(0);
  // Guards the bootstrap effect against overlapping runs across retries.
  const booting = useRef(false);
  // Clears the transient "couldn't set up the player" line; cleaned on unmount.
  const mpvStatusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (mpvStatusTimer.current) clearTimeout(mpvStatusTimer.current);
    },
    [],
  );

  // Fit the whole layout inside the terminal so content never gets clipped.
  // Below ~20 rows we go "compact": shed the footer hint bar (the `?`
  // cheatsheet still has every key) and the body's top margin, and sections
  // drop their idle search hint, so every freed row goes to the song list. The
  // now-playing divider holds until even shorter terminals force it out.
  const compact = rows < 20;
  const [mini, setMini] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [commands, setCommands] = useState(false);
  const [listeningTools, setListeningTools] = useState(false);
  const [previewConfig, setPreviewConfig] = useState<Config | null>(null);
  const [pendingPlayerAction, setPendingPlayerAction] = useState<string>();
  const [lifecycleStatus, setLifecycleStatus] = useState("Platform events not active");
  const [systemLowPower, setSystemLowPower] = useState(false);
  useEffect(() => {
    if (!boot || process.env.NODE_ENV === "test") return;
    let closeCtl: (() => void) | undefined;
    let disposed = false;
    void startControlServer(boot.playback).then(s => {
      if (disposed) s.close();
      else closeCtl = s.close;
    }).catch(() => {});
    const stopMpris = startMprisBridge(boot.playback);
    return () => {
      disposed = true;
      closeCtl?.();
      stopMpris();
    };
  }, [boot]);
  useEffect(() => {
    if (!boot) return;
    const notifier = createTrackNotifier();
    const onState = (s: PlaybackState) => {
      if (!s.loading && !s.error && !s.paused && s.track) {
        notifier.notify(s.track, config?.desktopNotifications === true, config?.lowPower === true || systemLowPower);
      }
    };
    boot.playback.on("state", onState);
    return () => {
      boot.playback.off("state", onState);
      notifier.dispose();
    };
  }, [boot, config?.desktopNotifications, config?.lowPower, systemLowPower]);
  useEffect(() => {
    if (!boot || config?.lifecycle === false) { setLifecycleStatus("Platform events off"); setSystemLowPower(false); return; }
    return watchLifecycle(event => {
      if (event === "sleep" || event === "output-disconnected") void boot.playback.suspendPlayback(event === "sleep" ? "Paused for system sleep" : "Audio output disconnected · resume explicitly");
      if (event === "wake") setLifecycleStatus("Awake · playback stays paused until you resume");
      if (event === "low-power" || event === "normal-power") setSystemLowPower(event === "low-power");
    }, setLifecycleStatus);
  }, [boot, config?.lifecycle]);
  const sidebarVisible = !sidebarCollapsed && cols >= 70;
  const miniVisible = mini || rows < 12 || cols < 45;
  const openCommands = useCallback(() => setCommands(true), []);
  const openListeningTools = useCallback(() => setListeningTools(true), []);
  // The block wordmark stays in every height, compact included, so the app
  // never reads as bare chrome; it's width-gated only. Below 34 cols there is
  // no logo (no text fallback), reserving a row only for the transient mpv
  // line, and the thin top rule alone marks the header.
  const showLogo = cols >= 34;
  const showTopRule = compact || showLogo;
  const showDivider = rows >= 12;
  const showFooter = !compact;
  const brandHeight = showLogo ? LOGO_LINES.length : mpvStatus ? 1 : 0;
  const chrome =
    brandHeight +
    (showTopRule ? 1 : 0) +
    (compact ? 0 : 1) + // body's marginTop
    (showDivider ? 1 : 0) +
    1 + // now-playing bar
    (showFooter ? 1 : 0);
  const bodyH = Math.max(6, rows - 1 - chrome);
  // Let the list fill the body: it's a fixed-height box and SongList already
  // windows its rows, so the only bound we need is the body height itself
  // (minus the standard header + a slack row). No fixed cap, which used to
  // strand dead space below the list on tall terminals.
  const listRows = Math.max(3, bodyH - 2);
  // Root padding (2) + shared sidebar width + its margin (1) + the content rail (1)
  // + its padding (2), with 2 columns of slack.
  const contentWidth = Math.max(20, cols - (sidebarVisible ? SIDEBAR_WIDTH : 0) - 8);

  const [section, setSection] = useState<Section>("home");
  // Home's listening choices own the arrows/Enter on launch; Tab opens the map.
  const [region, setRegion] = useState<Region>("content");
  useEffect(() => { if (!sidebarVisible && region === "sidebar") setRegion("content"); }, [sidebarVisible,region]);
  const [captureMode, setCaptureMode] = useState<CaptureMode>("none");
  // Overlays own input without destroying the underlying section's text mode.
  const uiCaptureMode = commands || listeningTools ? "menu" : miniVisible || captureMode === "lyrics" ? "none" : captureMode;
  useMouseWheel(uiCaptureMode === "text" && config?.mouseMode !== "click" ? "off" : config?.mouseMode ?? "off", uiCaptureMode === "text");
  const [showHelp, setShowHelp] = useState(false);
  // Full-screen Now Playing view, toggled with `m` from any section. The
  // body stays mounted (display none) behind it so section state survives.
  const [nowPlayingView, setNowPlayingView] = useState(false);
  const [pendingSearch, setPendingSearch] = useState(false);
  const [pendingAdd, setPendingAdd] = useState<string | null>(null);
  const [openUrlRequest, setOpenUrlRequest] = useState(0);
  const [pendingSettings, setPendingSettings] = useState<Store["pendingSettings"]>(null);
  const [playlistsDepth, setPlaylistsDepth] =
    useState<PlaylistsDepth>("sets");

  useEffect(() => {
    if (booting.current) return;
    booting.current = true;
    void (async () => {
      const sessionConfig = new ConfigSession(await loadConfig(), initialOverrides);
      configSession.current = sessionConfig;
      const cfg = sessionConfig.get();
      // A link passed on the command line means the user has self-onboarded:
      // skip the welcome tour and drop straight into downloading it (the
      // sessionConfig below persists only the flag, not CLI overrides).
      if (initialAdd) cfg.firstRunComplete = true;
      const library = await LibraryStore.load();
      // One-time layout migration (pre-owner files move into their handle
      // folder) must finish before anything reads the library; the existence
      // cache it fills feeds the deferred reconcile below so each file is
      // still stat'd only once per boot.
      const exists = new Map<string, boolean>();
      await migrateOwnerLayout(library, cfg, exists);
      // Library is now the source of truth, so drop the legacy yt-dlp archive.
      void fs.rm(legacyArchiveFile, { force: true }).catch(() => {});
      const binaries = await ensureBinaries(setStatus, cfg.ytdlpChannel ?? "nightly", cfg.ytdlpProvider);
      const mediaServers = await MediaServerStore.load();
      const podcasts = await PodcastStore.load();
      const playback = new Playback(binaries.mpv, undefined, createStreamResolver(async () => sessionConfig.get(), id => mediaServers.get(id)));
      await playback.setEqualizer(cfg.equalizer ?? { enabled: false, gains: [] });
      await playback.setReplayGain(cfg.replayGain ?? "off").catch(() => {});
      await playback.setLoudnessNorm(cfg.loudnessNorm === true).catch(() => {});
      await playback.setSpeed(cfg.playbackSpeed ?? 1).catch(() => {});
      playback.setSleepFade(cfg.sleepFade !== false);
      playback.setSponsorBlock(cfg.sponsorBlock ?? { enabled: false, categories: ["sponsor", "intro", "outro", "selfpromo"] });
      playback.setAutoplayEnabled(cfg.autoplaySimilar === true);

      // Recently played: record every track the player actually starts,
      // including auto-advance and next/prev, not just explicit picks.
      const history = await PlayHistory.load();
      const watchLater = await WatchLaterStore.load();
      const savedPlaylists = await SavedPlaylistsStore.load();
      let lastPlayedId: string | undefined;

      const session = readSession();
      if (session) {
        const found = await sessionFiles(session.ids, library);
        await playback.restoreSession(session, id => found.get(id));
      }
      const lastId = session ? undefined : history.ids()[0];
      if (lastId) {
        const lastTrack = library.all().find((t) => t.id === lastId);
        if (lastTrack) {
          // Reconcile now runs behind the first paint, so a file deleted
          // while the app was closed hasn't been pruned yet; one stat keeps
          // the resume from loading a dead row (and feeds the exists cache
          // so the deferred reconcile doesn't stat it again).
          let present = exists.get(lastTrack.filePath);
          if (present === undefined) {
            present = await fs
              .access(lastTrack.filePath)
              .then(() => true)
              .catch(() => false);
            exists.set(lastTrack.filePath, present);
          }
          if (present) {
            lastPlayedId = lastTrack.id;
            void playback
              .play(lastTrack, [lastTrack], 0, true)
              .catch(() => {});
          }
        }
      }

      playback.on("state", (s: PlaybackState) => {
        const id = s.track?.id;
        if (id && s.track && !s.loading && !s.error && !s.paused &&
            (!isStream(s.track) || (s.engine === "mpv" && s.canControl)) && id !== lastPlayedId) {
          lastPlayedId = id;
          history.record(s.track);
        }
        if (id && s.track && !s.loading && !s.error && !isLive(s.track) && s.duration > 0 && (s.paused || s.position % 5 === 0)) {
          const previous = history.progress(id);
          if (!previous || Math.abs(previous.position - s.position) >= 1) history.recordProgress(id, s.position, s.duration);
        }
      });

      // Backfill durations the player discovers: adopted files never carry
      // one (adoption can't know it without probing audio), so their rows
      // render no time. mpv reports the real duration on load; teach the
      // library once per track and the row shows a time forever.
      let lastHealedId: string | undefined;
      playback.on("state", (s: PlaybackState) => {
        const id = s.track?.id;
        if (!id || s.duration <= 0 || id === lastHealedId) return;
        const entry = library.get(id);
        if (!entry || entry.durationSec !== undefined) return;
        lastHealedId = id;
        void library
          .upsert({ ...entry, durationSec: s.duration })
          .catch(() => {});
      });

      // macOS dependencies are installed visibly by install.sh, not behind the TUI.
      // Retried on every launch while it's missing: a one-time flag here once
      // left playback silently broken forever after a single failed attempt.
      if (!binaries.mpv && process.platform !== "darwin" && process.env.JUKEBOXCLI_SYSTEM_TOOLS !== "1") {
        const failed = (): void => {
          // One calm line, then quiet again: the NowPlayingBar hint stays the
          // durable nudge while songs keep opening in the OS default app.
          setMpvStatus(
            "Couldn't set up the player, songs open in your default app",
          );
          if (mpvStatusTimer.current) clearTimeout(mpvStatusTimer.current);
          mpvStatusTimer.current = setTimeout(() => setMpvStatus(null), 8000);
        };
        void ensureMpvInstalled(setMpvStatus)
          .then((p) => {
            if (p) {
              setMpvStatus(null);
              playback.enableMpv(p);
            } else if (process.platform === "linux") {
              // Linux never auto-installs (needs sudo); the install hint is
              // the durable surface there, so saying "couldn't set up" about
              // an attempt we never made would just be noise.
              setMpvStatus(null);
            } else {
              failed();
            }
          })
          .catch(failed);
      }

      // Downloads hard-gate on the audio engine (fetched in the background by
      // ensureBinaries); undefined keeps the default concurrency.
      const queue = new DownloadQueue(cfg, library, undefined, () =>
        ensureFfmpeg(),
      );
      // Bring back last session's queue; pending items resume from their .part.
      queue.restore(await loadQueue());

      // Check for a newer yt-dlp on every boot (a stale extractor turns every
      // download from a source into "failed"). Async and silent: a newer
      // binary is staged for next launch, never replaced during an active
      // download or stream lookup.
      // Offline stays completely normal.
      if (cfg.ytdlpAutoUpdate !== false && ytDlpProvider(cfg.ytdlpProvider) === "managed") {
        void maybeUpdateYtDlp(undefined, cfg.ytdlpChannel ?? "nightly")
          .catch(() => {});
      }
      await sessionConfig.save(cfg);
      setConfigState(cfg);
      setBoot({ library, binaries, queue, playback, history, watchLater, savedPlaylists, podcasts, mediaServers, session: persistListeningSession(playback) });
      void logEvent("app", "Session ready");
      // Silent drift hygiene (drop dead entries + dupes) runs behind the
      // first paint: a full music-dir walk on a big library kept the user on
      // the boot spinner, and every heal bumps the library version so the UI
      // catches up on its own. It holds the same in-flight flag runReconcile
      // checks, so a focus-triggered run can't overlap it. A failure stays
      // silent: the app is fully usable with a stale index, the next
      // section-focus reconcile retries anyway, and throwing the setup-error
      // screen over a working session (with the r retry gated off once boot
      // is set) would be worse than the drift.
      if (!reconciling.current) {
        reconciling.current = true;
        void reconcileLibrary(library, exists, cfg.libraryDir)
          .then((r) => {
            if (r.prunedMissing > 0) history.retain((id) => library.has(id));
          })
          .catch(() => {})
          .finally(() => {
            lastReconcile.current = Date.now();
            reconciling.current = false;
          });
      }
      if (initialAdd) {
        setSection("download");
        setRegion("content");
        setPendingAdd(initialAdd);
      } else if (initialPlay) {
        setSection("player");
        setRegion("content");
        const localMatch = fuzzyFilter(initialPlay, library.all(), t => [t.title, t.artist, t.album])[0];
        if (localMatch) {
          void playback.selectTrack(localMatch, [localMatch]).catch(() => {});
        } else {
          void searchMusic(initialPlay, "song").then(res => {
            const first = res.items.find(i => i.track)?.track;
            if (first) void playback.selectTrack(first, [first]).catch(() => {});
          }).catch(() => {});
        }
      }
    })()
      .catch((e: unknown) =>
        setError(e instanceof Error ? e.message : String(e)),
      )
      .finally(() => {
        booting.current = false;
      });
    // Boot once per attempt (r on the setup-failed screen bumps bootAttempt);
    // initialAdd is fixed for the process lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootAttempt]);

  useEffect(
    () => () => {
      boot?.queue.suspend();
      // Library writes are debounced; flush synchronously so a mutation made
      // in the last half second still lands before the process goes away.
      boot?.library.flushSync();
      boot?.session?.close();
      boot?.playback.quit();
      closeFullscreenVisualizer();
    },
    [boot],
  );

  // Keep the library in step with disk without a restart: re-link files the
  // user moved or reorganized inside the library folder, adopt hand-added
  // audio, prune real deletions, and dedupe. Runs when landing on a
  // library-backed section, guarded so runs never stack and coalesced so rapid
  // tab-hops don't restat. The folder rescan is readdir-only, so a run that
  // finds no drift stays cheap.
  const reconciling = useRef(false);
  const lastReconcile = useRef(0);
  const runReconcile = useCallback(() => {
    const library = boot?.library;
    if (!library || reconciling.current) return;
    if (Date.now() - lastReconcile.current < 5_000) return;
    reconciling.current = true;
    // A fresh cache per run so the missing-check and prune passes share stats
    // (one access per track, not two), while each run still sees current disk.
    void reconcileLibrary(library, new Map<string, boolean>(), config?.libraryDir)
      .then((r) => {
        // Only touch recently-played when a prune actually removed tracks, so a
        // reconcile that changed nothing writes nothing.
        if (r.prunedMissing > 0) boot.history.retain((id) => library.has(id));
      })
      .finally(() => {
        lastReconcile.current = Date.now();
        reconciling.current = false;
      });
  }, [boot, config]);

  useEffect(() => {
    if (
      section === "library" ||
      section === "playlists" ||
      section === "history"
    ) {
      runReconcile();
    }
  }, [section, runReconcile]);

  const quitAll = useCallback(() => {
    boot?.session?.flush();
    boot?.queue.suspend();
    boot?.library.flushSync();
    boot?.playback.quit();
    closeFullscreenVisualizer();
    exit();
  }, [boot, exit]);

  const welcome = config ? !config.firstRunComplete : true;

  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") {
        quitAll();
        return;
      }
      // A TextField owns the whole keyboard while the user is typing.
      if (uiCaptureMode === "text" || uiCaptureMode === "menu" || uiCaptureMode === "busy") return;
      // Claim only the physical lyrics save key. Rebound shuffle still works.
      if (captureMode === "lyrics" && input === "s" && !key.ctrl && !key.meta) return;
      const userBindings = Object.values(config?.keybindings ?? {});
      if (key.ctrl && input === "k" && !userBindings.includes("ctrl+k")) { setCommands(true); return; }
      if (key.ctrl && input === "e" && !userBindings.includes("ctrl+e")) { setListeningTools(true); return; }
      if (key.ctrl && input === "b" && !userBindings.includes("ctrl+b")) { setSidebarCollapsed(v => !v); setRegion("content"); return; }
      if (input === "Z" && !key.ctrl && !key.meta && !userBindings.includes("Z")) { setMini(v => !v); return; }
      if (miniVisible && key.escape) { setMini(false); return; }
      const translated = shortcutInput(input, key, config?.keybindings, "global");
      if (!translated) return;
      [input, key] = translated;
      if (key.ctrl || key.meta) return;
      // Optional Vim-style vertical navigation applies to all arrow-driven
      // widgets, including third-party pickers. Space still pauses; j/k no
      // longer seek/pause in this mode. Text fields retain literal letters.
      if (config?.vimNavigation && !key.ctrl && !key.meta && (input === "j" || input === "k")) {
        const arrow = Buffer.from(input === "j" ? "\x1b[B" : "\x1b[A");
        if (typeof stdin.unshift === "function") stdin.unshift(arrow);
        else (stdin as NodeJS.ReadStream & { write?: (data: string) => void }).write?.(arrow.toString());
        return;
      }
      // Help owns its page/scroll keys; other keys dismiss without playing underneath.
      if (showHelp) {
        if (input === "[" || input === "]" || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || key.pageUp || key.pageDown) return;
        setShowHelp(false);
        return;
      }
      if (input === "?") {
        setShowHelp(true);
        return;
      }
      if (input === "H" && uiCaptureMode === "none") {
        setNowPlayingView(false); setSection("home"); setRegion("content"); return;
      }
      if (input === "Y") {
        setNowPlayingView(false); setSection("videos"); setRegion("content"); return;
      }
      if (input === "K" && uiCaptureMode === "none") {
        setNowPlayingView(false); setSection("podcasts"); setRegion("content"); return;
      }
      if (input === "J" && uiCaptureMode === "none") {
        setNowPlayingView(false); setSection("servers"); setRegion("content"); return;
      }
      if (input === "o" && !(section === "podcasts" && region === "content")) {
        setNowPlayingView(false); setSection("listen"); setRegion("content");
        setOpenUrlRequest(n => n + 1);
        return;
      }
      // `m` toggles the full-screen Now Playing view from any section (text
      // capture already returned above). Handled here, before pane/section
      // keys, so it works everywhere; transport keys stay live inside it.
      if (input === "m") {
        setNowPlayingView((v) => !v);
        return;
      }
      if (nowPlayingView && key.escape) {
        setNowPlayingView(false);
        return;
      }
      if (nowPlayingView && sectionForDigit(input)) {
        setNowPlayingView(false);
        setSection(sectionForDigit(input)!);
        setRegion("content");
        return;
      }
      // Keep navigation within the visible player; do not focus hidden forms.
      if (nowPlayingView && (key.tab || input === "/")) return;
      // The visible player owns l for lyrics, not the legacy seek alias.
      if (["l", "/", "O", "R", "S"].includes(input) && (nowPlayingView || (section === "player" && region === "content"))) return;
      const pb = boot?.playback;
      // Player transport runs before pane/section keys so downloads never
      // steal space/k, j/l, n/p, etc. (text capture already returned above).
      if (pb) {
        // k pauses everywhere space does, including pickers (where space is
        // busy toggling rows): that's the point of having two pause keys.
        const transport =
          input === " " || input === "k"
            ? input === "k" || !shouldBlockPlayerSpace(uiCaptureMode)
            : playerCanControl(pb) &&
              (input === "n" ||
                input === "p" ||
                input === "0" ||
                input === "," ||
                input === "." ||
                input === "+" ||
                input === "=" ||
                input === "-" ||
                input === "_" ||
                input === "j" ||
                input === "l" ||
                key.leftArrow ||
                key.rightArrow);
        if (transport) {
          if (input === " " || input === "k") void pb.togglePause();
          else handlePlayerTransport(pb, input, key);
          return;
        }
        if (
          handlePlayerMode(
            pb,
            input,
            playTrack,
            boot?.library.all() ?? [],
          )
        ) {
          return;
        }
      }
      if (key.tab) {
        setRegion(!sidebarVisible || region === "sidebar" ? "content" : "sidebar");
        return;
      }
      if (key.escape) {
        // Pickers and drill-down views run their own esc (back one step), so
        // the global one stays out.
        if (uiCaptureMode === "picker" || uiCaptureMode === "esc") return;
        if (nowPlayingView) {
          setNowPlayingView(false);
          return;
        }
        if (region === "content") setRegion("sidebar");
        return;
      }
      // q quits from anywhere (typing is excluded by the text-capture return
      // above): no picker or drill-down uses the letter, and quitting is
      // always safe since the queue suspends and persists.
      if (input === "q") {
        quitAll();
        return;
      }
      if (uiCaptureMode === "none" || uiCaptureMode === "esc") {
        // Digits jump straight to a section, no sidebar round-trip.
        const jump = sectionForDigit(input);
        if (jump) {
          setSection(jump);
          setRegion("content");
          return;
        }
        // Search is one key away from anywhere: land in the Library with the
        // search box already open. Sections with their own search (playlists,
        // history) or paste (download) keep "/" local via this guard.
        if (input === "/") {
          if (
            section === "playlists" ||
            section === "download" ||
            section === "history" || section === "videos" || section === "discover" || section === "listen" || section === "podcasts" || section === "servers"
          )
            return;
          setSection(section === "home" ? "discover" : "library");
          setRegion("content");
          setPendingSearch(true);
          return;
        }
      }
    },
    { isActive: isRawModeSupported && !welcome && !!boot },
  );

  // First-run setup can fail before anything exists (no network yet): r
  // retries the whole bootstrap, q quits. Only live on that error screen, so
  // it never overlaps the main handler above.
  useInput(
    (input) => {
      if (input === "r") {
        setError(null);
        setStatus("Getting your music ready…");
        setBootAttempt((n) => n + 1);
      } else if (input === "q") {
        exit();
      }
    },
    { isActive: isRawModeSupported && error !== null && !boot },
  );

  const setConfig = useCallback(
    (next: Config | ((current: Config) => Config)) => {
      // ConfigSession updates its effective snapshot synchronously before queuing disk writes.
      const session = configSession.current;
      if (!session) return;
      const c = typeof next === "function" ? next(session.get()) : next;
      setConfigState(c);
      boot?.queue.updateConfig(c);
      boot?.playback.setContinuationEnabled(c.queueContinuation === true);
      void session.save(c).catch(() => setMpvStatus("Could not save settings; changes apply to this launch only."));
    },
    [boot],
  );

  const playTrack = useCallback(
    (t: PlayableTrack, list?: PlayableTrack[], mode: PlaybackMode = "audio") => {
      void boot?.playback.selectTrack(t, list ?? [t], mode);
    },
    [boot],
  );

  const store: Store | null = useMemo(() => {
    if (!boot || !config) return null;
    return {
      config: previewConfig ?? config,
      previewConfig: setPreviewConfig,
      lifecycleStatus, powerSaving: config.lowPower === true || systemLowPower,
      uiObscured: commands || listeningTools || miniVisible,
      openListeningTools, openCommands, pendingPlayerAction, setPendingPlayerAction,
      setConfig,
      library: boot.library,
      binaries: boot.binaries,
      queue: boot.queue,
      playback: boot.playback,
      history: boot.history,
      watchLater: boot.watchLater,
      savedPlaylists: boot.savedPlaylists,
      podcasts: boot.podcasts,
      mediaServers: boot.mediaServers,
      section,
      setSection,
      // While the cheatsheet or the Now Playing view is up, no pane owns the
      // keyboard: every handler gated on "content"/"sidebar" goes inactive
      // without per-component edits.
      region: showHelp || nowPlayingView || commands || listeningTools || miniVisible ? "help" : region,
      setRegion,
      captureMode: uiCaptureMode,
      setCaptureMode,
      playlistsDepth,
      setPlaylistsDepth,
      pendingSearch,
      setPendingSearch,
      pendingAdd,
      openUrlRequest,
      setOpenUrlRequest,
      pendingSettings,
      setPendingSettings,
      setPendingAdd,
      mpvStatus,
      listRows,
      compact,
      contentWidth,
      cols,
      rows,
      playTrack,
    };
  }, [
    boot,
    config,
    section,
    region,
    showHelp,
    nowPlayingView,
    uiCaptureMode,
    playlistsDepth,
    pendingSearch,
    pendingAdd,
    openUrlRequest,
    pendingSettings,
    mpvStatus,
    listRows,
    compact,
    contentWidth,
    cols,
    rows,
    setConfig,
    playTrack,
    previewConfig, commands, listeningTools, miniVisible, openCommands, openListeningTools, pendingPlayerAction,
    lifecycleStatus, systemLowPower,
  ]);

  if (error) {
    // Almost always a first run with no network: stay calm, offer a retry.
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <Text color={COLOR.warn}>
          Couldn&apos;t set up the audio tools. Check your connection, or
          install yt-dlp and ffmpeg with your package manager.
        </Text>
        <Box marginTop={1}>
          <Text wrap="truncate-end">
            <Text color={COLOR.alt}>r</Text>
            <Text dimColor> Try again</Text>
            <Text dimColor>{`  ${ICON.dot}  `}</Text>
            <Text color={COLOR.alt}>q</Text>
            <Text dimColor> Quit</Text>
          </Text>
        </Box>
      </Box>
    );
  }

  if (!store) {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        {showLogo ? <Logo /> : null}
        <Box marginTop={1}>
          <Spinner label={status} />
        </Box>
      </Box>
    );
  }

  const ruleWidth = Math.max(10, cols - 2);
  const expandedPlayerLayout = playerLayout(ruleWidth, listRows + 2);

  return (
    <StoreContext.Provider value={store}><PaletteProvider config={store.config}><RowMenuProvider>
      {!welcome && !commands && !listeningTools && miniVisible ? <MiniPlayer close={() => setMini(false)} /> : null}
      {commands ? <CommandPalette close={() => setCommands(false)} navigate={section => { setSection(section); setNowPlayingView(false); setMini(false); setRegion("content"); }}
        reportError={setMpvStatus}
        mini={() => setMini(v => !v)} sidebar={() => { setSidebarCollapsed(v => !v); setRegion("content"); }}
        playerAction={id => { if (id === "help") setShowHelp(true); else { setNowPlayingView(true); setPendingPlayerAction(id); } }} /> : null}
      {listeningTools && !commands ? <ListeningTools close={() => setListeningTools(false)} /> : null}
      <Box flexDirection="column" paddingX={1} display={!welcome && (commands || listeningTools || miniVisible) ? "none" : "flex"}>
        <Box justifyContent="space-between">
          {showLogo ? <Logo /> : null}
          {!welcome ? <MouseRow active onClick={openCommands}><Text color={appearancePalette(store.config.playerTheme,store.config.appearance).muted}>{shortcutLabel("H", config?.keybindings)} Home · {shortcutLabel("m", config?.keybindings)} Player · ^K Commands · ^E Tools</Text></MouseRow> : null}
          {mpvStatus ? <Text dimColor>{mpvStatus}</Text> : null}
        </Box>
        {showTopRule ? <Rule width={ruleWidth} /> : null}

        {welcome ? (
          <Box marginTop={1}>
            <Home firstRun />
          </Box>
        ) : (
          <>
            {showHelp ? (
              // A self-sizing modal: rendered outside the fixed-height body so
              // it is never vertically compressed. The body below stays mounted
              // (display none) so in-progress state (fetched playlists, a
              // half-made selection) survives opening the cheatsheet.
              <Box marginTop={1}>
                <HelpOverlay />
              </Box>
            ) : null}
            {nowPlayingView && !showHelp ? (
              // Same modal treatment as the cheatsheet: full width, never
              // vertically compressed, and the body stays mounted (display
              // none) so the section you left is exactly what returns.
              <Box marginTop={1}>
                <NowPlayingView onDownload={() => setNowPlayingView(false)} />
              </Box>
            ) : null}
            <Box
              height={bodyH}
              marginTop={compact ? 0 : 1}
              display={showHelp || nowPlayingView ? "none" : "flex"}
            >
              {sidebarVisible ? <Sidebar /> : null}
              <Box
                flexGrow={1}
                flexDirection="column"
                borderStyle={region === "content" ? "bold" : "single"}
                borderColor={region === "content" ? appearancePalette(store.config.playerTheme,store.config.appearance).accent : RULE}
                borderTop={false}
                borderRight={false}
                borderBottom={false}
                paddingLeft={2}
              >
                <Content section={section} />
              </Box>
            </Box>
            <Box
              flexDirection="column"
              display={showHelp ? "none" : "flex"}
            >
            {showDivider ? <Rule width={ruleWidth} /> : null}
            {!nowPlayingView && section !== "player" ? <NowPlayingBar /> : null}
            {showFooter && nowPlayingView && expandedPlayerLayout.balanced && config?.playerLayout !== "clean" ? (
              <SplitFooter left={expandedPlayerLayout.left} right={expandedPlayerLayout.right}
                leftHints={WIDE_PLAYER_HINTS} rightHints={WIDE_QUEUE_HINTS} />
            ) : showFooter ? (
              <Footer
                hints={
                  nowPlayingView
                    ? config?.playerLayout === "clean" ? PLAYER_HINTS.filter(h => ["Back", "Pause", "Lyrics", "Queue", "Keys"].includes(h.label)) : PLAYER_HINTS
                    : footerHints(region, section, playlistsDepth)
                }
              />
            ) : null}
            </Box>
          </>
        )}
        <RowMenuOverlay />
      </Box>
    </RowMenuProvider></PaletteProvider></StoreContext.Provider>
  );
}
