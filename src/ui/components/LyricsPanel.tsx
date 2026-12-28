import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import { useActionInput as useInput } from "../hooks/useActionInput";
import stringWidth from "string-width";
import { usePlayback, useStore } from "../store";
import { playerPalette, RULE } from "../theme";
import { loadLyrics, lyricIndex, lyricTitle, lyricsOffsets, safeLyricMatch, saveLocalLrc, lyricsSignature, clampLyricOffset, clampLyricLead, type LyricsOptions, type LyricsResult } from "../../player/lyrics";
import { isLive, isStream } from "../../player/media";
import { cleanText, formatDuration, trackDisplayTitle } from "../../util/format";
import { TextField } from "./TextField";
import { wrapLyric } from "./lyric-layout";

export function LyricsPanel({ width, height, active, expanded = false, onToggleExpand }: {
  width: number; height: number; active: boolean; expanded?: boolean; onToggleExpand?: () => void;
}) {
  const store = useStore(), state = usePlayback(store.playback), palette = playerPalette(store.config.playerTheme);
  const [result, setResult] = useState<LyricsResult>({ message: "Loading lyrics…" });
  const [resolvedKey, setResolvedKey] = useState("");
  const [manual, setManual] = useState<number | null>(null);
  const [selection, setSelection] = useState(0);
  const [loading, setLoading] = useState(false);
  const [offsetSec, setOffsetSec] = useState(0);
  const offset = useRef(0);
  const [saveNotice, setSaveNotice] = useState("");
  const [edit, setEdit] = useState<{ key: string; provider: "LRCLIB" | "lyrics.ovh" } | null>(null);
  const [action, setAction] = useState<{ key: string; options: Partial<LyricsOptions> } | null>(null);
  const track = state.track, live = isLive(track), online = store.config.lyricsOnline === true;
  const leadSec = clampLyricLead(store.config.lyricsLeadSec);
  const requestKey = JSON.stringify([track?.id, track?.filePath, track?.title, track?.artist, track?.album, track?.durationSec, live, live ? state.broadcastTitle : ""]);
  const editing = edit?.key === requestKey ? edit : null;
  const candidates = resolvedKey === requestKey ? result.candidates : undefined;
  const searching = loading && action?.key === requestKey && (action.options.query !== undefined || !!action.options.alternate);
  const captures = !!editing || !!candidates?.length || searching;
  useEffect(() => {
    if (!active) return;
    store.setCaptureMode(captures ? "text" : "lyrics");
    return () => store.setCaptureMode("none");
  }, [active, captures, store.setCaptureMode]);
  useEffect(() => {
    setManual(null); setSelection(0); setSaveNotice("");
  }, [requestKey, action]);
  useEffect(() => {
    offset.current = 0;
    setOffsetSec(0);
    if (!track) return;
    let cancelled = false;
    void lyricsOffsets.get(track.id).then(value => {
      if (!cancelled) { offset.current = value; setOffsetSec(value); }
    });
    return () => { cancelled = true; };
  }, [track?.id]);
  useEffect(() => {
    if (!active || editing) return;
    setLoading(!!track);
    setResult({ message: track ? "Loading lyrics…" : "Play a song to see lyrics." });
    if (!track) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void loadLyrics(track, { ...(action?.key === requestKey ? action.options : {}), signal: controller.signal, online, broadcast: state.broadcastTitle }).then(value => {
        if (!controller.signal.aborted) { setResolvedKey(requestKey); setResult(value); setLoading(false); }
      }).catch(() => { if (!controller.signal.aborted) { setResult({ message: "Lyrics unavailable." }); setLoading(false); } });
    }, 400);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [requestKey, active, online, action, editing]);
  const lyrics = resolvedKey === requestKey ? result.lyrics : undefined;
  const synced = !!lyrics?.lines.length && !lyrics.plainOnly && !live && state.engine === "mpv";
  const effectivePos = Math.max(0, state.position + offsetSec + leadSec);
  const current = synced ? lyricIndex(lyrics.lines, effectivePos) : -1;
  const currentWords = synced && current >= 0 ? lyrics.lines[current]?.words : undefined;
  const currentWord = currentWords ? lyricIndex(currentWords, effectivePos) : -1;
  const dense = height < 9;
  const showTrack = expanded && track && height >= 5;
  const showOnlineHint = height >= (showTrack ? 6 : 5);
  const reserved = 3 + (showTrack ? 1 : 0) + (showOnlineHint ? 1 : 0) + (dense ? 0 : 2);
  const rows = Math.max(0, height - reserved);
  const inner = Math.max(2, width - 4);
  // Timing and scrolling select rows from the same cell-width layout.
  const allRows = useMemo(() => {
    const lines = synced ? lyrics.lines : (lyrics?.plain ?? []).map(text => ({ at: 0, text }));
    return lines.flatMap((line, i) => wrapLyric(line, i, inner - 2));
  }, [lyrics, synced, inner]);
  const maxStart = Math.max(0, allRows.length - rows);
  const focusWindow = expanded ? 5 : 2;
  const focusRows = allRows.filter(row => row.line >= Math.max(0, current - focusWindow) && row.line <= Math.max(0, current) + focusWindow);
  const focusAt = Math.max(0, focusRows.findIndex(row => row.line === current && (!currentWords || row.parts.some(p => p.word === currentWord))));
  const focusStart = Math.max(0, focusAt - Math.floor(rows / 2));
  const browseStart = Math.min(maxStart, Math.max(0, manual ?? 0));
  const visible = synced && manual === null ? focusRows.slice(focusStart, focusStart + rows) : allRows.slice(browseStart, browseStart + rows);
  const perform = (options: Partial<LyricsOptions>) => { setEdit(null); setAction({ key: requestKey, options }); };
  const openSearch = (provider: "LRCLIB" | "lyrics.ovh") => {
    if (!track) { setResult({ message: "Play a song before searching for lyrics." }); return; }
    if (!online) { setResult({ message: "Online lyrics disabled — Shift+L to enable before searching." }); return; }
    setEdit({ key: requestKey, provider });
  };
  const nudgeOffset = (delta: number) => {
    if (!track || (delta !== 0 && !synced)) return;
    // Multiple input events can arrive in one render. Disk writes are serialized
    // by the store and must never update a later track's UI.
    const next = delta === 0 ? 0 : clampLyricOffset(offset.current + delta);
    offset.current = next;
    setOffsetSec(next);
    setSaveNotice(delta === 0 ? "Lyrics offset reset to 0.0s" :
      `Lyrics offset: ${next >= 0 ? "+" : ""}${next.toFixed(1)}s`);
    void lyricsOffsets.set(track.id, next);
  };
  useInput((input, key) => {
    if (editing) {
      if (key.escape) setEdit(null);
      return;
    }
    if (searching && key.escape) { setAction(null); return; }
    if (input === "L") { setAction(null); store.setConfig({ ...store.config, lyricsOnline: !online }); return; }
    if (input === "/") { openSearch("LRCLIB"); return; }
    if (input === "O") { openSearch("lyrics.ovh"); return; }
    if (input === "R") { perform({ retry: true }); return; }
    if (candidates?.length) {
      if (key.escape) { setResult({ message: "Selection cancelled. / search · R retry · l queue" }); return; }
      if (key.upArrow) setSelection(i => Math.max(0, i - 1));
      if (key.downArrow) setSelection(i => Math.min(candidates.length - 1, i + 1));
      if (key.pageUp) setSelection(i => Math.max(0, i - Math.max(1, rows)));
      if (key.pageDown) setSelection(i => Math.min(candidates.length - 1, i + Math.max(1, rows)));
      if (key.return && candidates[selection]) perform({ candidate: candidates[selection] });
      return;
    }
    if (expanded && key.escape && onToggleExpand) { onToggleExpand(); return; }
    if (input === "e" && onToggleExpand) { onToggleExpand(); return; }
    if (input === "[") { nudgeOffset(-0.1); return; }
    if (input === "]") { nudgeOffset(0.1); return; }
    if (input === "{") { nudgeOffset(-0.5); return; }
    if (input === "}") { nudgeOffset(0.5); return; }
    if (input === "\\" && track && offset.current !== 0) {
      nudgeOffset(0);
      return;
    }
    if (input === "s" && track && lyrics) {
      if (isStream(track)) { setSaveNotice("Save .lrc is for local library files only."); return; }
      void saveLocalLrc(track, lyrics).then(() => setSaveNotice("Saved .lrc beside local track"))
        .catch(e => setSaveNotice(e instanceof Error ? e.message : "Could not save .lrc"));
      return;
    }
    if (input === "f") setManual(null);
    const currentStart = manual ?? Math.max(0, allRows.findIndex(row => row.line === Math.max(0, current)) - Math.floor(rows / 2));
    if (key.upArrow) setManual(Math.max(0, currentStart - 1));
    if (key.downArrow) setManual(Math.min(maxStart, currentStart + 1));
    if (key.pageUp) setManual(Math.max(0, currentStart - rows));
    if (key.pageDown) setManual(Math.min(maxStart, currentStart + rows));
  }, { isActive: active });
  const signature = track ? lyricsSignature(track, state.broadcastTitle) : null;
  const artist = signature?.artist ?? track?.artist ?? "", title = lyricTitle(signature?.title ?? track?.title ?? "");
  const defaultSearch = editing?.provider === "lyrics.ovh" ? artist + " - " + title : (title + " " + artist).trim();
  const status = saveNotice || (editing ? "Enter sends your search to " + editing.provider + " · Esc cancels" : !lyrics ? candidates?.length ? result.message :
    online ? "Online lookup enabled · / search · O other provider" : "Online lyrics disabled — Shift+L to enable" :
    result.message || (lyrics.instrumental ? "Instrumental recording" : synced ? (currentWords ? "Word" : "Line") + "-synced · " + (manual === null ? "following playback" : "browsing") :
      live ? "Radio · plain lyrics (song position unknown)" : lyrics.plainOnly ? "Selected lyrics · plain (recording timing unverified)" : "Plain lyrics · no timed highlighting"));
  const choicesStart = Math.max(0, selection - Math.max(0, rows - 1));
  return <Box width={width} height={height} borderStyle="round" borderColor={RULE} paddingX={1} flexDirection="column">
    <Text color={palette.alt} bold wrap="truncate-end">LYRICS{expanded ? " · FULL" : ""} · {editing?.provider ?? lyrics?.source ?? "local / cached / online"}{!editing && lyrics?.match ? " · " + lyrics.match : ""}{offsetSec !== 0 ? ` · offset ${offsetSec > 0 ? "+" : ""}${offsetSec.toFixed(1)}s` : ""}</Text>
    {showTrack ? <Text color={palette.accent} wrap="truncate-end">{cleanText(trackDisplayTitle(track))}{track.artist ? ` — ${cleanText(track.artist)}` : ""} · {live ? "LIVE" : `${formatDuration(state.position)} / ${state.duration > 0 ? formatDuration(state.duration) : "—"}`}</Text> : null}
    {!dense ? <Text color={palette.muted} wrap="truncate-end">{status}</Text> : null}
    <Box height={rows} overflow="hidden" flexDirection="column" justifyContent={editing || candidates?.length ? "flex-start" : "center"}>
      {editing ? <>
        <Text color={palette.alt} wrap="truncate-end">{editing.provider === "lyrics.ovh" ? "lyrics.ovh · plain only · Artist - Song" : "Search LRCLIB · song / artist"}</Text>
        <Box width={inner} overflow="hidden"><TextField key={editing.key + ":" + editing.provider} defaultValue={defaultSearch} width={inner - 1} isDisabled={!active}
          onSubmit={value => {
            if (editing.provider === "LRCLIB") perform({ query: value.slice(0, 200) });
            else {
              const parts = value.split(/\s+[-–—]\s+/);
              if (parts.length !== 2 || !parts.every(s => s.trim())) { setResult({ message: "Use Artist - Song (one spaced separator)." }); return; }
              perform({ alternate: { artist: parts[0]!, title: parts[1]! } });
            }
          }} /></Box>
        <Text color={palette.muted} wrap="truncate-end">{result.message.startsWith("Use Artist") ? result.message : "Enter search · Esc cancel"}</Text>
      </> : candidates?.length ? candidates.slice(choicesStart, choicesStart + rows).map((c, i) =>
        <Text key={c.id} wrap="truncate-end" color={choicesStart + i === selection ? palette.accent : palette.muted} bold={choicesStart + i === selection}>
          {choicesStart + i === selection ? "› " : "  "}{c.artist} — {c.title} · {formatDuration(Math.round(c.duration))} · {c.album} · {c.instrumental ? "instrumental" : c.syncedLyrics && signature && safeLyricMatch(signature, c) ? "timed" : "plain"}
        </Text>) : lyrics?.instrumental ? <Text color={palette.accent}>Instrumental · no lyrics</Text> : visible.length ? visible.map((row, i) => {
        const highlighted = synced && row.line === current;
        const content = row.parts.map(p => p.text).join("");
        const pad = " ".repeat(Math.max(0, Math.floor((inner - 2 - stringWidth(content)) / 2)));
        return <Text key={row.line + ":" + i} wrap="truncate-end" color={highlighted ? palette.accent : palette.muted} dimColor={!highlighted} bold={highlighted}>
          {pad}{highlighted ? "› " : "  "}{row.parts.map((p, j) => <Text key={j} underline={highlighted && p.word !== undefined && p.word === currentWord}>{p.text}</Text>)}
        </Text>;
      }) : <Text color={palette.muted}>{result.message}</Text>}
    </Box>
    {!dense ? <Text color={palette.muted} wrap="truncate-end">{captures ? "↑↓ choose · Enter select · Esc cancel" : `↑↓/Pg scroll · f follow · [/] sync${onToggleExpand ? " · e full" : ""}${track && !isStream(track) && lyrics ? " · s save .lrc" : ""} · / search · R retry · l queue`}</Text> : null}
    {showOnlineHint ? <Text color={palette.alt} wrap="truncate-end">Shift+L Online {online ? "on" : "off"} · O lyrics.ovh (plain)</Text> : null}
  </Box>;
}
