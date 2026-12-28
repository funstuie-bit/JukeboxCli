import { useState } from "react";
import { Box, Text, useInput } from "ink";
import { ACTIONS, shortcutLabel } from "../shortcuts";
import { handlePlayerMode } from "../player-keys";
import { NAV } from "../navigation";
import { nextReplayGain, validPlaybackSpeed, validReplayGain } from "../../player/audio-tools";
import { youtubeVideoId } from "../../player/sponsorblock";
import { resolveSavedEntry } from "../../player/saved-lists";
import { useStore, usePlayback, type Section } from "../store";
import { usePalette } from "../palette";
import { TextField } from "./TextField";
import { MouseRow } from "./MouseRow";
export interface PaletteAction { id: string; label: string; key?: string; disabled?: boolean; run: () => void | Promise<unknown> }
export function filterCommands(actions: PaletteAction[], query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return actions.filter(a => terms.every(t => `${a.label} ${a.key ?? ""}`.toLowerCase().includes(t)));
}
export function CommandPalette({ close, navigate, mini, sidebar, playerAction, reportError }: {
  close: () => void; navigate: (s: Section) => void; mini: () => void; sidebar: () => void; playerAction: (id: string) => void; reportError?: (message: string) => void;
}) {
  const s = useStore(), C = usePalette(), st = usePlayback(s.playback);
  const [query, setQuery] = useState(""), [selected, setSelected] = useState(0);
  const global: Record<string, () => void | Promise<unknown>> = {
    pause: () => s.playback.togglePause(), next: () => s.playback.next(), previous: () => s.playback.prev(),
    volumeUp: () => s.playback.changeVolume(5), volumeDown: () => s.playback.changeVolume(-5),
    restart: () => s.playback.restart(), shuffle: () => { handlePlayerMode(s.playback, "s", s.playTrack, s.library.all()); }, repeat: () => s.playback.cycleRepeat(),
    home: () => navigate("home"), player: () => navigate("player"), help: () => playerAction("help"),
  };
  const controls: PaletteAction[] = ACTIONS.filter(a => a.id !== "quit" && (global[a.id] || a.scope === "player")).map(a => ({
    id: a.id, label: a.label, key: shortcutLabel(a.key, s.config.keybindings, a.scope),
    disabled: ["next", "previous", "restart", "video"].includes(a.id) && !st.track,
    run: () => global[a.id] ? global[a.id]!() : playerAction(a.id),
  }));
  const queue: Record<string,()=>void|Promise<unknown>> = {
    queueRemove:()=>s.playback.removeQueue(st.index),queueUp:()=>s.playback.moveQueue(st.index,-1),queueDown:()=>s.playback.moveQueue(st.index,1),
  };
  const actions = filterCommands([...controls,
    ...ACTIONS.filter(a=>a.scope==="queue").map(a=>({id:a.id,label:`${a.label} (playing entry)`,key:shortcutLabel(a.key,s.config.keybindings,"queue"),disabled:!st.track||st.index<0,run:queue[a.id]!})),
    ...NAV.map(n => ({ id: `section:${n.key}`, label: `Open ${n.label}`, key: shortcutLabel(n.shortcut, s.config.keybindings, "global"), run: () => navigate(n.key) })),
    { id: "tools", label: "Listening tools: equaliser, sleep timer, speed, loudness and audio format", key: "Ctrl+E", run: () => s.openListeningTools?.() },
    { id: "speed-up", label: `Playback speed faster (${validPlaybackSpeed((s.config.playbackSpeed ?? 1) + 0.25)}×)`, disabled: !st.track, run: async () => { const next = validPlaybackSpeed((s.config.playbackSpeed ?? 1) + 0.25); await s.playback.setSpeed(next); s.setConfig(current => ({ ...current, playbackSpeed: next })); } },
    { id: "speed-down", label: `Playback speed slower (${validPlaybackSpeed((s.config.playbackSpeed ?? 1) - 0.25)}×)`, disabled: !st.track, run: async () => { const next = validPlaybackSpeed((s.config.playbackSpeed ?? 1) - 0.25); await s.playback.setSpeed(next); s.setConfig(current => ({ ...current, playbackSpeed: next })); } },
    { id: "speed-reset", label: "Reset playback speed to 1×", disabled: (s.config.playbackSpeed ?? 1) === 1, run: async () => { await s.playback.setSpeed(1); s.setConfig(current => ({ ...current, playbackSpeed: 1 })); } },
    { id: "loudness-toggle", label: `Toggle loudness normalisation (${s.config.loudnessNorm ? "ON" : "bypassed"})`, run: async () => { const next = !s.config.loudnessNorm; await s.playback.setLoudnessNorm(next); s.setConfig(current => ({ ...current, loudnessNorm: next })); } },
    { id: "replaygain-cycle", label: `Cycle ReplayGain (${validReplayGain(s.config.replayGain)} → ${nextReplayGain(s.config.replayGain)})`, run: async () => { const next = nextReplayGain(s.config.replayGain); await s.playback.setReplayGain(next); s.setConfig(current => ({ ...current, replayGain: next })); } },
    { id: "fullscreen-lyrics", label: "Toggle full-screen lyrics", run: () => playerAction("fullscreenLyrics") },
    { id: "pip-ontop", label: `Toggle video Picture-in-Picture (on top: ${st.onTop ? "ON" : "off"})`, disabled: st.mode !== "video", run: () => s.playback.setOnTop(!st.onTop) },
    { id: "sub-toggle", label: `Toggle subtitles (${st.subVisible === false ? "hidden" : "visible"})`, disabled: !(st.mediaTracks ?? []).some(t => t.type === "sub"), run: () => s.playback.toggleSubtitles() },
    { id: "sub-off", label: "Subtitles: Off", disabled: !(st.mediaTracks ?? []).some(t => t.type === "sub"), run: () => s.playback.setSubtitleTrack("no") },
    ...(st.mediaTracks ?? []).filter(t => t.type === "audio").map(t => ({
      id: `audio-track:${t.id}`,
      label: `Audio track #${t.id}: ${[t.title, t.lang].filter(Boolean).join(" · ") || "Audio"}${t.selected ? " ✓" : ""}`,
      run: () => s.playback.setAudioTrack(t.id),
    })),
    ...(st.mediaTracks ?? []).filter(t => t.type === "sub").map(t => ({
      id: `sub-track:${t.id}`,
      label: `Subtitle #${t.id}: ${[t.title, t.lang].filter(Boolean).join(" · ") || "Subtitles"}${t.selected ? " ✓" : ""}`,
      run: () => s.playback.setSubtitleTrack(t.id),
    })),
    ...(st.lastSkippedSegment ? [{ id: "sponsor-undo", label: `Undo SponsorBlock skip (${st.lastSkippedSegment.category})`, run: () => s.playback.undoSponsorSkip() }] : []),
    { id: "song-radio", label: "Start song radio from playing track", disabled: !youtubeVideoId(st.track), run: () => st.track ? s.playback.startSongRadio(st.track) : undefined },
    { id: "autoplay-toggle", label: `Toggle Autoplay similar tracks (${s.config.autoplaySimilar ? "ON" : "off"})`, run: () => { const next = !s.config.autoplaySimilar; s.playback.setAutoplayEnabled(next); s.setConfig({ ...s.config, autoplaySimilar: next }); } },
    { id: "save-queue", label: `Save current queue as playlist (${st.list.length} tracks)`, disabled: !st.list.length || !s.savedPlaylists, run: () => { s.savedPlaylists?.saveQueue("", st.list); } },
    { id: "watch-later-add", label: st.track && s.watchLater?.has(st.track.id) ? "Remove playing track from Watch Later" : "Save playing track to Watch Later", disabled: !st.track || !s.watchLater, run: () => { if (st.track) s.watchLater?.toggle(st.track); } },
    ...(s.watchLater?.all().slice(0, 12).map(entry => {
      const resolved = resolveSavedEntry(entry, id => s.library.get(id));
      return { id: `wl:${entry.id}`, label: `Watch Later: ${resolved?.title ?? entry.localTitle ?? entry.id}`, disabled: !resolved, run: () => { if (resolved) s.playTrack(resolved, undefined, resolved.source === "youtube" ? "video" : "audio"); } };
    }) ?? []),
    ...(s.savedPlaylists?.all().slice(0, 10).map(pl => ({
      id: `qpl:${pl.id}`,
      label: `Play saved queue: ${pl.name} (${pl.entries.length})`,
      run: () => {
        const tracks = pl.entries.map(e => resolveSavedEntry(e, id => s.library.get(id))).filter((t): t is NonNullable<typeof t> => !!t);
        if (tracks.length) s.playTrack(tracks[0]!, tracks);
      },
    })) ?? []),
    { id: "mini", label: "Toggle mini-player", key: "Z", run: mini },
    { id: "sidebar", label: "Show / hide sidebar", key: "Ctrl+B", run: sidebar },
    { id: "chapter-prev", label: "Previous chapter", disabled: !st.chapters?.length || st.seekable === false, run: () => s.playback.seekChapter(Math.max(0, (st.chapters ?? []).findLastIndex(c => c.time < st.position - 3))) },
    { id: "chapter-next", label: "Next chapter", disabled: !st.chapters?.some(c => c.time > st.position) || st.seekable === false, run: () => s.playback.seekChapter((st.chapters ?? []).findIndex(c => c.time > st.position)) },
    ...(st.chapters ?? []).map((c, i) => ({ id: `chapter:${i}`, label: `Chapter: ${c.title}`, disabled: st.seekable === false, run: () => s.playback.seekChapter(i) })),
  ], query);
  const cursor = Math.min(selected, Math.max(0, actions.length - 1));
  const run = (i: number) => { const a = actions[i]; if (!a || a.disabled) return; close(); void Promise.resolve().then(a.run).catch(() => reportError?.("Command failed; try the section directly.")); };
  useInput((_input, key) => {
    if (key.escape) close();
    else if (key.upArrow || key.downArrow) setSelected(i => Math.max(0, Math.min(actions.length - 1, i + (key.upArrow ? -1 : 1))));
  });
  const slots = Math.max(1, s.rows - 9), start = Math.max(0, cursor - slots + 1);
  return <Box flexDirection="column" width={Math.max(15, s.cols - 4)}>
    <Text color={C.accent} bold>Commands · type to find an action</Text>
    <TextField width={Math.max(10, s.cols - 6)} placeholder="Search commands, settings or chapters" onChange={v => { setQuery(v); setSelected(0); }} onSubmit={() => run(cursor)} />
    {actions.slice(start, start + slots).map((a, i) => <MouseRow key={a.id} active allowDuringMenu allowDuringText onClick={() => run(start + i)}><Text dimColor={a.disabled} color={cursor === start + i ? C.accent : C.text} wrap="truncate-end">{cursor === start + i ? "› " : "  "}{a.label}{a.key ? ` · ${a.key}` : ""}{a.disabled ? " (unavailable)" : ""}</Text></MouseRow>)}
    {!actions.length ? <Text color={C.muted}>No matching commands</Text> : null}
    <Text color={C.muted} wrap="truncate-end">↑↓ choose · Enter run · Esc cancel · text editing shortcuts stay local</Text>
  </Box>;
}
