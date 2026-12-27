import { memo, useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { audioDetailsLabel } from "../../player/audio-tools";
import type { Playback } from "../../player/playback";
import { usePlayback, useStore } from "../store";
import { loadWaveform, type Waveform } from "../../player/art";
import { cleanText, formatDuration, trackDisplayTitle } from "../../util/format";
import { RULE, nextPlayerTheme, playerThemeLabel, type PlayerPalette } from "../theme";
import { ListeningQueue } from "./ListeningQueue";
import { isLive, isStream } from "../../player/media";
import { ContextMenu, type ContextAction } from "../components/ContextMenu";
import { MouseRow } from "../components/MouseRow";
import { Cover } from "../components/Cover";
import { graphicsPainter, graphicsProtocol, simpleArtwork } from "../../player/graphics";
import { RadioFallback } from "../components/RadioFallback";
import { LyricsPanel } from "../components/LyricsPanel";
import { PlayerSearch } from "../components/PlayerSearch";
import { BANDS, SpectrumDynamics, nextSpectrumMode, spectrumModeLabel, spectrumRows, visualizerEnabled, type SpectrumMode } from "../../player/spectrum";
import { launchFullscreenVisualizer } from "../../player/fullscreen-visualizer";
import { useArtworkPalette } from "../hooks/useArtworkPalette";
import { playerBackground, playerBorder } from "../appearance";
import { useShortcutInput } from "../hooks/useShortcutInput";
import { shortcutLabel } from "../shortcuts";
import { youtubeVideoId } from "../../player/sponsorblock";

export function playerLayout(width: number, height: number, live = false, waveform = false) {
  const split = width >= 86 && height >= 16;
  const balanced = split && width >= 150 && height >= 32;
  const showcase = !split && width >= 40 && height >= 22;
  const left = split ? balanced ? Math.floor(width * 0.45)
    : Math.min(56, Math.max(40, Math.floor(width * 0.36))) : width;
  const waveRows = balanced ? height >= 46 ? 7 : height >= 38 ? 6 : 5
    : height >= 34 ? 5 : height >= 28 ? 4 : height >= 23 ? 3 : height >= 18 ? 2 : 1;
  // Borders (2), heading (4), transport/status (4), then optional rows.
  // Reserve these before artwork so the bottom border cannot run into the footer.
  const extraRows = (height >= 23 ? 2 : 0) + (live && height >= 26 ? 2 : 0)
    + (waveform ? 1 + waveRows : 0);
  const artCap = balanced ? height >= 46 ? 24 : height >= 38 ? 20 : 16
    : height >= 38 ? 18 : height >= 30 ? 15 : 12;
  const artRows = split ? Math.min(artCap, Math.max(0, height - 10 - extraRows))
    : showcase ? Math.min(12, Math.max(6, height - 11 - (waveform ? 1 + waveRows : 0))) : 0;
  return { split, balanced, showcase, left, right: width - left - 1, waveRows, artRows };
}

/** A whole-track loudness envelope, not a pretend live spectrum. */
const WaveformPanel = memo(function WaveformPanel({ samples, width, height, fraction, palette }: {
  samples?: number[]; width: number; height: number; fraction: number; palette: PlayerPalette;
}) {
  const glyphs = " ▁▂▃▄▅▆▇█";
  return <Box flexDirection="column">{Array.from({ length: height }, (_, row) => <Text key={row}>
    {Array.from({ length: width }, (_, i) => {
      const sample = samples?.[Math.min(samples.length - 1, Math.floor(i * samples.length / width))] ?? 0;
      const fill = Math.max(0, Math.min(8, Math.round((sample * height - (height - row - 1)) * 8)));
      return <Text key={i} color={i / width < fraction ? palette.accent : RULE}>{glyphs[fill]}</Text>;
    })}
  </Text>)}</Box>;
});

// Keep the 20 Hz meter local so each frame leaves the queue and lyrics alone.
const SpectrumPanel = memo(function SpectrumPanel({ playback, width, height, paused, palette, mode }: {
  playback?: Playback; width: number; height: number; paused: boolean; palette: PlayerPalette; mode: SpectrumMode;
}) {
  const [levels, setLevels] = useState<number[]>();
  useEffect(() => {
    if (!playback) return;
    playback.on("spectrum", setLevels);
    return () => { playback.off("spectrum", setLevels); };
  }, [playback]);
  const dynamics = useRef(new SpectrumDynamics());
  const frame = dynamics.current.update(levels ?? BANDS.map(() => -120), paused);
  const rows = spectrumRows(frame.body, width, height, frame.peaks, mode);
  return <Box flexDirection="column">{rows.map((row, i) =>
    <Text key={i} color={i < Math.ceil(height / 2) ? palette.alt : palette.accent}>{row}</Text>)}</Box>;
});

export function NowPlaying({ embedded = false, onDownload = () => {} }: { embedded?: boolean; onDownload?: () => void }) {
  const store = useStore();
  const st = usePlayback(store.playback);
  const width = Math.max(10, embedded ? store.contentWidth : store.cols - 2);
  const height = store.listRows + 2;
  const clean = store.config.playerLayout === "clean";
  const baseLayout = playerLayout(width, height);
  // The borderless Clean view can share medium laptop widths more evenly.
  const cleanLeft = clean && baseLayout.split ? Math.min(64, Math.max(38, Math.floor(width * .43))) : baseLayout.left;
  const layout = { ...baseLayout, left: cleanLeft, right: width - cleanLeft - 1 };
  const inner = layout.left - 4;
  const visible = !store.uiObscured && (!embedded || store.region !== "help");
  const source = st.track && isStream(st.track) ? st.track.thumbnailUrl : st.track?.filePath;
  const COLOR = useArtworkPalette(store.config.playerTheme, store.config.artworkColours && visible, source, store.config.appearance);
  const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number }>();
  const [menuOpen, setMenuOpen] = useState(false);
  const [artVisible, setArtVisible] = useState(true);
  const [lyricsVisible, setLyricsVisible] = useState(false);
  const [lyricsExpanded, setLyricsExpanded] = useState(false);
  const [searchVisible, setSearchVisible] = useState(false);
  const [fullscreenStatus, setFullscreenStatus] = useState("");
  const fullscreen = async () => {
    setFullscreenStatus("Opening fullscreen effects…");
    try {
      const result = await launchFullscreenVisualizer(store.playback.mpvProcessId);
      setFullscreenStatus(result.message);
    } catch {
      setFullscreenStatus("Could not launch fullscreen effects.");
    }
  };
  useEffect(() => {
    const action = store.pendingPlayerAction;
    if (!action || !(!embedded || store.region === "content")) return;
    if (action === "lyrics") { setLyricsVisible(v => !v); setLyricsExpanded(false); }
    if (action === "fullscreenLyrics") { setLyricsVisible(true); setLyricsExpanded(v => !v); }
    if (action === "artwork") setArtVisible(v => !v);
    if (action === "playerSearch") setSearchVisible(true);
    if (action === "video") void store.playback.setPlaybackMode(st.mode === "video" ? "audio" : "video");
    if (action === "theme") store.setConfig({ ...store.config, playerTheme: nextPlayerTheme(store.config.playerTheme) });
    if (action === "motion") store.setConfig({ ...store.config, reducedMotion: !(store.config.reducedMotion ?? true) });
    if (action === "visualizer") store.setConfig({ ...store.config, visualizerMode: nextSpectrumMode(store.config.visualizerMode ?? "classic") });
    if (action === "fullscreen") void fullscreen();
    store.setPendingPlayerAction?.(undefined);
  }, [store.pendingPlayerAction]);
  const [wave, setWave] = useState<{ file: string; data: Waveform | null }>();
  const visualizer = visualizerEnabled();
  const visualizerMode = store.config.visualizerMode ?? "classic";
  // App unmounts expanded player for help; hidden embedded views get region=help.
  const active = !store.uiObscured && (!embedded || store.region === "content");
  useEffect(() => {
    if (!menuOpen || !active) return;
    store.setCaptureMode("menu");
    return () => store.setCaptureMode("none");
  }, [menuOpen, active, store.setCaptureMode]);
  useShortcutInput(input => {
    if (menuOpen) return;
    if (input === "c" && !searchVisible && !lyricsVisible) { setMenuAnchor(undefined); setMenuOpen(true); return; }
    if (input === "S" || (input === "/" && !lyricsVisible)) { setSearchVisible(true); return; }
    if (input === "W") { void store.playback.setPlaybackMode(st.mode === "video" ? "audio" : "video"); return; }
    if (input === "b") setArtVisible(v => !v);
    if (input === "l") { setLyricsVisible(v => !v); setLyricsExpanded(false); }
    if (input === "T") store.setConfig({ ...store.config, playerTheme: nextPlayerTheme(store.config.playerTheme) });
    if (input === "V") store.setConfig({ ...store.config, reducedMotion: !(store.config.reducedMotion ?? true) });
    if (input === "v" && visualizer) store.setConfig({ ...store.config, visualizerMode: nextSpectrumMode(visualizerMode) });
    if (input === "F" && ["linux", "darwin"].includes(process.platform)) {
      void fullscreen();
    }
  }, "player", active);
  // FFmpeg decodes the entire file for a static waveform. The live spectrum
  // has its own data source, and compact layouts have no waveform panel.
  const file = visible && !visualizer && (layout.split || layout.showcase) && !isLive(st.track)
    ? st.track?.filePath : undefined;
  useEffect(() => {
    if (!file) return;
    let cancelled = false;
    void loadWaveform(file, inner).then(data => { if (!cancelled) setWave({ file, data }); });
    return () => { cancelled = true; };
  }, [file, inner]);
  const samples = wave?.file === file ? wave?.data?.samples : undefined;
  const canTrack = st.engine === "mpv" && !st.loading;
  const fraction = canTrack && st.duration > 0 ? Math.max(0, Math.min(1, st.position / st.duration)) : 0;
  const progressWidth = Math.max(6, inner - 2);
  const at = Math.min(progressWidth - 1, Math.floor(fraction * progressWidth));
  const t = st.track;
  const live = isLive(t);
  const infoRows = height >= 23 ? 2 : 0;
  const artRows = Math.max(0, (clean && layout.split ? Math.max(2, height - 11 - (visualizer || samples ? layout.waveRows : 0))
    : playerLayout(width, height, live, visualizer || !!samples).artRows) - infoRows);
  const heading = <Box flexDirection="column" width={inner}>
    <Text color={COLOR.accent} bold wrap="truncate-end">{t ? cleanText(trackDisplayTitle(t)) : "Nothing playing"}</Text>
    <Box height={layout.split && live && height >= 26 ? 3 : 1} overflow="hidden"><Text color={COLOR.alt} wrap={layout.split && live && height >= 26 ? "wrap" : "truncate-end"}>{live ? cleanText(st.broadcastTitle || "Waiting for station song information") : t?.artist ? cleanText(t.artist) : t ? "Online audio" : "Library · 7 Discover · o Play URL"}</Text></Box>
    {layout.split ? <Text color={COLOR.muted} wrap="truncate-end">{t?.album ? cleanText(t.album) : t?.playlist ? cleanText(t.playlist) : " "}</Text> : null}
  </Box>;
  const clickable = !menuOpen && store.captureMode === "none" && active && !searchVisible && !lyricsVisible && !st.loading;
  const details = <Box flexDirection="column" width={inner}>
    {(layout.split || layout.showcase) && (visualizer || (!live && samples)) ? <Box flexDirection="column">
      {!clean ? <Text color={COLOR.muted}>{visualizer ? `LIVE SPECTRUM · ${spectrumModeLabel(visualizerMode).toUpperCase()} · ${shortcutLabel("v", store.config.keybindings, "player")}` : "TRACK WAVEFORM"}</Text> : null}
      {visualizer ? <SpectrumPanel playback={active && !store.powerSaving ? store.playback : undefined} width={inner} height={layout.waveRows} paused={st.paused || Boolean(st.loading)} palette={COLOR} mode={visualizerMode} />
        : <WaveformPanel samples={samples} width={inner} height={layout.waveRows} fraction={fraction} palette={COLOR} />}
    </Box> : null}
    {live ? <Text color={COLOR.accent} wrap="truncate-end">LIVE · no seeking or restart</Text> : <MouseRow width={progressWidth} active={clickable && canTrack && st.seekable !== false && st.duration > 0} onClick={f => { void store.playback.seekTo(f * st.duration); }} onDrag={f => { void store.playback.seekTo(f * st.duration); }}><Text color={RULE}>{"─".repeat(at)}<Text color={COLOR.accent}>●</Text>{"─".repeat(progressWidth - at - 1)}</Text></MouseRow>}
    {infoRows ? <><Text color={COLOR.muted} wrap="truncate-end">{audioDetailsLabel(st.audioDetails)}</Text>
      <MouseRow active={clickable} onClick={() => store.openListeningTools?.()}><Text color={COLOR.alt} wrap="truncate-end">^E Tools{st.sleepTimer ? ` · Timer ${st.sleepTimer.mode}${st.sleepTimer.remaining === undefined ? "" : ` ${st.sleepTimer.remaining}s`}` : " · EQ / sleep timer"}{st.chapters?.length ? ` · ${st.chapters.length} chapters (^K)` : ""}</Text></MouseRow></> : null}
    <Box justifyContent="space-between">
      <Text color={COLOR.text} wrap="truncate-end">{live ? st.loading ? "Connecting…" : st.paused ? `Disconnected · ${shortcutLabel("space", store.config.keybindings)} reconnects` : `On air · ${shortcutLabel("space", store.config.keybindings)} disconnects` : st.engine === "mpv" ? `${formatDuration(st.position)} / ${st.duration > 0 ? formatDuration(st.duration) : "—"}` : "Progress needs mpv"}</Text>
      {store.config.mouseMode === "click" && canTrack ? <Box>
        <MouseRow active={clickable} onClick={() => { void store.playback.changeVolume(-5); }}><Text color={COLOR.alt}> − </Text></MouseRow>
        <MouseRow active={clickable} width={12} onClick={f => { void store.playback.setVolume(f * 100); }} onDrag={f => { void store.playback.setVolume(f * 100); }}><Text color={COLOR.alt}>{`${st.volume}%`.padStart(5)} ━━━━━━</Text></MouseRow>
        <MouseRow active={clickable} onClick={() => { void store.playback.changeVolume(5); }}><Text color={COLOR.alt}> + </Text></MouseRow>
      </Box> : <Text color={COLOR.alt}>{st.engine === "mpv" ? `${st.volume}%` : ""}</Text>}
    </Box>
    {store.config.mouseMode === "click" ? <Box>
      <MouseRow active={clickable && !!t} onClick={() => { void store.playback.prev(); }}><Text color={COLOR.alt}>[Prev] </Text></MouseRow>
      <MouseRow active={clickable && !!t} onClick={() => { void store.playback.togglePause(); }}><Text color={COLOR.alt}>[{st.paused ? "Play" : "Pause"}] </Text></MouseRow>
      <MouseRow active={clickable && !!t} onClick={() => { void store.playback.next(); }}><Text color={COLOR.alt}>[Next]</Text></MouseRow>
    </Box> : <Text color={COLOR.muted} wrap="truncate-end">{`${!t ? "Stopped" : st.loading ? "Loading" : st.paused ? "Paused" : "Playing"}${clean ? `${st.shuffle ? " · shuffled" : ""}${st.repeat !== "off" ? ` · repeat ${st.repeat}` : ""}` : ` · shuffle ${st.shuffle ? "on" : "off"} · repeat ${st.repeat}`}`}</Text>}
    <Text color={st.error ? COLOR.warn : COLOR.muted} wrap="truncate-end">{st.cookieRetryAvailable ? "Cookie access failed · c → Retry without cookies" : st.error || st.notice || fullscreenStatus || (st.loading ? "Loading…" : st.engine === "external" && t ? "Playing in your default app" : t ? `${isStream(t) ? "Streaming · not in Library" : "Saved locally"}${st.withoutCookies ? " · without cookies (this item)" : ""} · c actions · ${shortcutLabel("W", store.config.keybindings, "player")} ${st.mode === "video" ? "audio" : "video"}${st.preloading ? " · preparing next…" : st.nextReady ? " · next prepared" : ""}` : `${shortcutLabel("m", store.config.keybindings)} closes this screen`)}</Text>
  </Box>;
  const perform = (task: () => void | Promise<unknown>) => {
    setMenuOpen(false);
    void Promise.resolve().then(task).catch(() => setFullscreenStatus("Player action failed. Try again."));
  };
  const unavailable = !t || Boolean(st.loading) || st.engine !== "mpv";
  const actions: ContextAction[] = [
    ...(st.cookieRetryAvailable ? [{ label: "Retry without cookies", disabled: unavailable, run: () => perform(() => store.playback.retryWithoutCookies()) }] : []),
    { label: st.paused ? "Resume playback" : "Pause playback", disabled: unavailable, run: () => perform(() => store.playback.togglePause()) },
    { label: "Previous track", disabled: unavailable, run: () => perform(() => store.playback.prev()) },
    { label: "Next track", disabled: unavailable, run: () => perform(() => store.playback.next()) },
    { label: "Volume up", disabled: unavailable, run: () => perform(() => store.playback.changeVolume(5)) },
    { label: "Volume down", disabled: unavailable, run: () => perform(() => store.playback.changeVolume(-5)) },
    { label: st.mode === "video" ? "Switch to audio only" : "Open video window", disabled: unavailable, run: () => perform(() => store.playback.setPlaybackMode(st.mode === "video" ? "audio" : "video")) },
    ...(st.mode === "video" ? [{ label: st.onTop ? "Picture-in-Picture: off" : "Picture-in-Picture: on top", disabled: unavailable, run: () => perform(() => store.playback.setOnTop(!st.onTop)) }] : []),
    ...(youtubeVideoId(t) ? [{ label: "Start song radio (similar tracks)", disabled: unavailable, run: () => perform(() => store.playback.startSongRadio(t!)) }] : []),
    ...(t && store.watchLater ? [{ label: store.watchLater.has(t.id) ? "Remove from Watch Later" : "Save to Watch Later", run: () => perform(() => { store.watchLater?.toggle(t); }) }] : []),
    { label: "Fullscreen effects", disabled: unavailable || !["linux", "darwin"].includes(process.platform), run: () => perform(fullscreen) },
  ];
  if ((layout.showcase || lyricsExpanded) && (lyricsVisible || searchVisible)) return <Box width={width} height={height}>
    {searchVisible ? <PlayerSearch height={height} width={width} active={active} onClose={() => setSearchVisible(false)} onDownload={onDownload} />
      : <LyricsPanel height={height} width={width} active={active} expanded={lyricsExpanded} onToggleExpand={() => setLyricsExpanded(v => !v)} />}
  </Box>;
  return <MouseRow active={clickable} width={width} onClick={() => {}} onContextMenu={point => { setMenuAnchor(point); setMenuOpen(true); }}><Box position="relative" width={width} height={height} backgroundColor={playerBackground(store.config.appearance)} flexDirection={layout.split ? "row" : "column"}>
    <Box width={layout.left} height={layout.balanced ? height - 1 : layout.split ? undefined : layout.showcase ? height : 6} alignSelf="flex-start" borderStyle={layout.split && !clean ? playerBorder(store.config.appearance) : undefined} borderColor={RULE} flexDirection="column" paddingX={1} flexShrink={0}>
      {layout.split && !clean ? <Box justifyContent="space-between"><Text bold color={COLOR.alt}>NOW PLAYING</Text><Text color={COLOR.muted}>{st.index >= 0 ? `${store.playback.queueEntries().findIndex(e => e.index === st.index) + 1}/${st.list.length}` : ""}</Text></Box> : null}
      {heading}
      {layout.split || layout.showcase ? <Box alignItems="center" justifyContent="center" flexShrink={0}>
        <Cover source={source} cols={clean ? inner : Math.min(inner, layout.balanced ? 56 : layout.split ? 40 : 28)} rows={artRows} visible={visible && artVisible} suppressGraphics={menuOpen}
          toggleHint={shortcutLabel("b", store.config.keybindings, "player")}
          repaintKey={live ? `${Boolean(st.loading)}:${st.paused}:${st.broadcastTitle ?? ""}` : undefined}
          fallback={<RadioFallback live={live} rows={artRows} palette={COLOR} simple={simpleArtwork()}
            animate={active && !store.powerSaving && !st.paused && !st.loading && !!t && store.config.reducedMotion === false} />} />
      </Box> : null}
      {!clean && (layout.split || layout.showcase) && height >= 23 ? <Box height={1} /> : null}
      {details}
      {layout.balanced ? <Box flexGrow={1} /> : null}
      {!clean && (layout.split || layout.showcase) && height >= 23 ? <Text color={COLOR.muted} wrap="truncate-end">T {playerThemeLabel(store.config.playerTheme)}{visualizer ? ` · v ${visualizerMode}` : ""}{["linux", "darwin"].includes(process.platform) ? " · F fullscreen effects" : ""} · Art {simpleArtwork() ? "simple" : graphicsPainter ? graphicsProtocol === "iterm" ? "iTerm2" : graphicsProtocol === "sixel" ? "Sixel" : "Kitty" : "blocks"}</Text> : null}
    </Box>
    {!layout.showcase ? <Box flexDirection="column" marginLeft={layout.split ? 1 : 0} width={layout.split ? layout.right : width} height={layout.split ? height : Math.max(3, height - 6)}>
      <Box display={lyricsVisible || searchVisible ? "none" : "flex"}>
        <ListeningQueue embedded visible={visible && !lyricsVisible && !searchVisible} height={(layout.split ? height : Math.max(3, height - 6)) - 1} width={layout.split ? layout.right : width} active={active && !menuOpen && !lyricsVisible && !searchVisible} framed={!clean} upcoming={clean} controlsOutside={layout.balanced} />
      </Box>
      {lyricsVisible ? <Box display={searchVisible ? "none" : "flex"}><LyricsPanel height={(layout.split ? height : Math.max(3, height - 6)) - 1} width={layout.split ? layout.right : width} active={active && !searchVisible} expanded={lyricsExpanded} onToggleExpand={() => setLyricsExpanded(v => !v)} /></Box> : null}
      {!searchVisible && !layout.balanced ? <Text color={COLOR.alt} wrap="truncate-end">{shortcutLabel("S", store.config.keybindings, "player")} Search · l: local / s: songs / v: videos</Text> : null}
      {searchVisible ? <PlayerSearch height={layout.split ? height : Math.max(3, height - 6)} width={layout.split ? layout.right : width}
        active={active} onClose={() => setSearchVisible(false)} onDownload={onDownload} /> : null}
    </Box> : null}
    {menuOpen ? <ContextMenu actions={actions} width={width} height={height} active={active} anchor={menuAnchor} close={() => setMenuOpen(false)} /> : null}
  </Box></MouseRow>;
}
