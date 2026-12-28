import { playbackActions } from "../components/PlaybackActions";
import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import { useStore, usePlayback } from "../store";
import { cleanText, formatDuration, trackDisplayTitle } from "../../util/format";
import { fitCells } from "../cells";
import { RULE } from "../theme";
import { isLive, isStream } from "../../player/media";
import { useArtworkPalette } from "../hooks/useArtworkPalette";
import { MouseRow } from "../components/MouseRow";
import { playerBackground, playerBorder } from "../appearance";
import { useShortcutInput } from "../hooks/useShortcutInput";
import { shortcutLabel } from "../shortcuts";
import { MAX_SESSION_TRACKS } from "../../player/session";

export function ListeningQueue({ height, width, active, embedded = false, visible = true, framed = false, controlsOutside = false, upcoming = false }: {
  height?: number; width?: number; active?: boolean; embedded?: boolean; visible?: boolean; framed?: boolean; controlsOutside?: boolean; upcoming?: boolean;
}) {
  const store = useStore();
  const state = usePlayback(store.playback);
  const COLOR = useArtworkPalette(store.config.playerTheme, store.config.artworkColours && visible && !store.uiObscured,
    state.track && isStream(state.track) ? state.track.thumbnailUrl : state.track?.filePath, store.config.appearance);
  const allEntries = store.playback.queueEntries();
  const first = upcoming ? allEntries.findIndex(e => e.index === state.index) + 1 : 0;
  const entries = first ? allEntries.slice(first) : allEntries;
  const [cursor, setCursor] = useState(() => Math.max(0, entries.findIndex(e => e.index === state.index)));
  const [error, setError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const cols = (width ?? store.contentWidth) - (framed ? 4 : 0);
  const dense = (height ?? store.listRows) < 10;
  const columns = cols >= 48 && !dense;
  const overSessionLimit = allEntries.length > MAX_SESSION_TRACKS;
  const rows = Math.max(1, (height ?? store.listRows) - (framed ? dense ? 3 : 5 : dense ? 1 : 3) - (columns ? 1 : 0) - (!dense && (state.continuationStatus || overSessionLimit) ? 1 : 0));
  const selected = Math.min(cursor, Math.max(0, entries.length - 1));
  const focused = active ?? store.region === "content";
  useEffect(() => {
    if (!focused || !confirmClear) return;
    store.setCaptureMode("esc");
    return () => store.setCaptureMode("none");
  }, [focused, confirmClear, store.setCaptureMode]);
  const run = (action: Promise<void>) => { void action.catch(e => setError(String(e))); };
  useShortcutInput((input, key) => {
    if (input === "C") { run(store.playback.retryContinuation()); return; }
    if (confirmClear) {
      if (input === "y") { setConfirmClear(false); run(store.playback.stop()); }
      else if (key.escape || input === "N") setConfirmClear(false);
      return;
    }
    if (input === "X") { setConfirmClear(true); return; }
    if (!embedded && input === "S" && store.savedPlaylists && allEntries.length) {
      try {
        const saved = store.savedPlaylists.saveQueue("", allEntries.map(e => e.track));
        setError(`Saved queue as "${saved.name}" (available in ^K)`);
      } catch (e) { setError(e instanceof Error ? e.message : "Could not save queue"); }
      return;
    }
    if (!entries.length) return;
    if (key.upArrow) setCursor(Math.max(0, selected - 1));
    else if (key.downArrow) setCursor(Math.min(entries.length - 1, selected + 1));
    else if (key.pageUp) setCursor(Math.max(0, selected - rows));
    else if (key.pageDown) setCursor(Math.min(entries.length - 1, selected + rows));
    else if (key.home) setCursor(0);
    else if (key.end) setCursor(entries.length - 1);
    else {
      const row = entries[selected]; if (!row) return;
      if (key.return) run(store.playback.playQueueIndex(row.index));
      else if (input === "x") run(store.playback.removeQueue(row.index));
      else if (input === "u" || input === "D") {
        const delta = input === "u" ? -1 : 1;
        store.playback.moveQueue(row.index, delta);
        setCursor(Math.max(0, Math.min(entries.length - 1, selected + delta)));
      }
    }
  }, "queue", focused);
  const start = Math.max(0, Math.min(selected - Math.floor(rows / 2), entries.length - rows));
  return <Box flexDirection="column" width={width ?? store.contentWidth} height={height} borderStyle={framed ? playerBorder(store.config.appearance) : undefined} borderColor={RULE} backgroundColor={playerBackground(store.config.appearance)} paddingX={framed ? 1 : 0}>
    <Text bold color={COLOR.alt} wrap="truncate-end">{upcoming ? "Up Next" : "Playback queue"} · {entries.length} tracks · {state.shuffle ? "shuffled" : "in order"}</Text>
    {confirmClear || error || !entries.length || (!controlsOutside && !dense) ? <Text color={COLOR.muted} wrap="truncate-end">{confirmClear ? "Clear queue and stop? y clear · esc cancel (files stay)" : error || (entries.length ? shortcutLabel("↑↓ select  enter play  u/D move  x remove  X clear", store.config.keybindings, "queue") : "Empty · select a song in Library, then A append or P play next")}</Text> : null}
    {columns ? <Text color={COLOR.muted}>{queueRow("ARTIST", "TITLE", "TIME", cols, "  ", "TYPE")}</Text> : null}
    {entries.slice(start, start + rows).map((row, offset) => {
      const here = start + offset === selected;
      const artist = row.track.artist ? cleanText(row.track.artist) : "—";
      const source = isLive(row.track) ? "LIVE" : isStream(row.track) ? "NET" : "FILE";
      const title = cleanText(trackDisplayTitle(row.track)).replace(/^Radio · /, "");
      const marker = `${here && focused ? "›" : " "}${row.index === state.index ? state.paused ? "Ⅱ" : "▶" : " "}`;
      // The engine knows the current recording's duration better than saved tags.
      // Keep the other rows' metadata and the library itself unchanged.
      const duration = row.index === state.index && state.duration > 0 ? state.duration : row.track.durationSec;
      return <MouseRow key={row.index} active={focused && !confirmClear} onClick={() => { setCursor(start + offset); run(store.playback.playQueueIndex(row.index)); }} menuTitle={title} menuActions={[
        ...playbackActions(row.track, mode => run(store.playback.playQueueIndex(row.index, mode))),
        { label: "Move up", disabled: first + start + offset === 0, run: () => store.playback.moveQueue(row.index, -1) },
        { label: "Move down", disabled: first + start + offset === allEntries.length - 1, run: () => store.playback.moveQueue(row.index, 1) },
        { label: "Remove from queue", run: () => run(store.playback.removeQueue(row.index)) },
      ]}><Text color={here && focused ? COLOR.selectedText : row.index === state.index ? COLOR.accent : COLOR.text} backgroundColor={here && focused ? COLOR.selection : undefined} wrap="truncate-end">
        {columns ? queueRow(artist, title, isLive(row.track) ? "LIVE" : formatDuration(duration), cols, marker, source) : fitRow(marker + source.padEnd(4) + " " + title + " · " + artist, cols)}
      </Text></MouseRow>;
    })}
    {!dense ? <><Box flexGrow={1} />
    {state.continuationStatus ? <Text color={COLOR.muted} wrap="truncate-end">{state.continuationStatus}</Text>
      : overSessionLimit ? <Text color={COLOR.muted} wrap="truncate-end">{`Only ${MAX_SESSION_TRACKS.toLocaleString("en-US")} queue entries will be restored next time`}</Text> : null}
    {!controlsOutside ? <Text color={COLOR.muted} wrap="truncate-end">{upcoming ? "6 full queue · selected rows remain editable" : entries.length ? `› selected · ▶ playing / Ⅱ paused · 8 saved stations` : "6 Queue · 7 Discover"}</Text> : null}</> : null}
  </Box>;
}

/** Pad/truncate by terminal cells, so emoji and CJK cannot displace duration. */
export function fitRow(text: string, width: number): string {
  return fitCells(text, width, { pad: true });
}
export function queueRow(artist: string, title: string, time: string, width: number, marker = "  ", source = ""): string {
  const sourceW = source ? 5 : 0;
  const artistW = Math.min(24, Math.floor(width * (source ? 0.26 : 0.3)));
  const timeW = 8;
  return marker + (source ? fitRow(source, 4) + " " : "") + fitRow(artist, artistW) + " " + fitRow(title, width - artistW - timeW - 4 - sourceW) + " " + fitRow(time.padStart(timeW), timeW);
}
