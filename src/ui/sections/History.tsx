import type { PlaybackMode } from "../../player/media";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text } from "ink";
import { useActionInput as useInput } from "../hooks/useActionInput";
import { Select } from "../components/Select";
import {
  useStore,
  useHistory,
  useLibrary,
  usePlaybackSelector,
} from "../store";
import { Header } from "../components/Header";
import { SourceTabs } from "../components/SourceTabs";
import { SongList } from "../components/SongList";
import { ICON } from "../theme";
import { cleanText, formatDuration } from "../../util/format";
import { fuzzyFilter } from "../../util/fuzzy";
import { deleteLocalTrack } from "../delete-local-track";
import { useSourceTabs } from "../hooks/useSourceTabs";
import { SearchRow } from "../components/SearchRow";
import { displaySource } from "../../library/drift";
import { type SourceId } from "../../library/types";
import { isStream, isLive, type PlayableTrack as Track } from "../../player/media";

/**
 * Recently played, newest first. Replays float a track back to the top
 * rather than stacking duplicates; missing local files are skipped, while
 * streams retain replayable metadata. Playing here uses the history list.
 * Source tabs + text search mirror the Library, but the list stays flat so
 * play-recency order is never reshuffled by grouping.
 */
import { usePalette } from "../palette";
export function History() {
  const COLOR = usePalette();
  const store = useStore();
  const {
    library,
    config,
    history,
    playback,
    playTrack,
    region,
    setSection,
    setCaptureMode,
    compact,
  } = store;
  const histVersion = useHistory(history);
  const libVersion = useLibrary(library);
  const playingId = usePlaybackSelector(playback, (s) => s.track?.id);
  const focused = region === "content";

  // Text search + a source tab filter, same controls as the Library.
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState(false);
  const searching = q.trim().length > 0;
  // Pending one-song delete, shown as a y/esc confirm in the search row.
  const [confirm, setConfirm] = useState<{ id: string; title: string } | null>(
    null,
  );

  const tracks = useMemo(
    () => {
      const out: Track[] = [];
      for (const id of history.ids()) {
        const t = library.get(id) ?? history.getStream(id);
        if (t) out.push(t);
      }
      return out;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [history, histVersion, library, libVersion],
  );

  // Tabs group by where each file sits on disk, matching the Library.
  const srcOf = useMemo(() => {
    const m = new Map<string, SourceId>();
    for (const t of tracks) m.set(t.id, isStream(t) ? t.source : displaySource(t, config.libraryDir));
    return (t: Track): SourceId => m.get(t.id) ?? t.source;
  }, [tracks, config.libraryDir]);

  const { filter, tabs, tabCount, inSource, stepSourceTab } = useSourceTabs(tracks, srcOf);
  useEffect(() => {
    if (!tracks.length) setEditing(false);
  }, [tracks.length]);

  // Memoized: fuzzy search must run on query/tab/data changes only, never on
  // playback-tick or cursor re-renders.
  const visible = useMemo(
    () =>
      searching
        ? fuzzyFilter(q, inSource, (t) => [t.title, t.artist])
        : inSource,
    [searching, q, inSource],
  );

  // Memoized: the flat item array must rebuild on data/tab/query changes only,
  // never on playback-tick or cursor re-renders.
  const groups = useMemo(
    () => [
      {
        items: visible.map((t) => ({
          value: t.id,
          title: t.title,
          artist: t.artist,
          meta: isLive(t) ? "LIVE" : `${isStream(t) ? "NET · " : ""}${formatDuration(t.durationSec)}`,
        })),
      },
    ],
    [visible],
  );

  // Take over the keyboard only while typing in the search box; a pending
  // delete confirm owns esc so the global one doesn't bounce to the sidebar.
  useEffect(() => {
    setCaptureMode(
      focused && editing ? "text" : focused && confirm ? "esc" : "none",
    );
    return () => setCaptureMode("none");
  }, [focused, editing, confirm, setCaptureMode]);

  // "/" opens search; "[" / "]" step the source tabs.
  useInput(
    (input) => {
      if (input === "/" && tracks.length) {
        setEditing(true);
        return;
      }
      if (input === "[" || input === "]") {
        stepSourceTab(input === "]" ? 1 : -1);
      }
    },
    { isActive: focused && !editing && !confirm },
  );

  // y commits the pending delete, esc keeps the song. Playback stops first
  // when it's the one playing: the player holds the file handle open and
  // Windows refuses to unlink it.
  useInput(
    (input, key) => {
      if (key.escape) setConfirm(null);
      else if (input === "y" && confirm) {
        const t = library.get(confirm.id) ?? history.getStream(confirm.id);
        setConfirm(null);
        if (!t) return;
        if (isStream(t)) { history.remove(t.id); return; }
        void deleteLocalTrack(store, t);
      }
    },
    { isActive: focused && confirm !== null },
  );

  // Stable handler identities, so a memoized SongList can skip re-renders
  // that only touch this section's local state.
  const handleDelete = useCallback(
    (value: string) => {
      const t = library.get(value) ?? history.getStream(value);
      if (t) setConfirm({ id: t.id, title: t.title });
    },
    [library, history],
  );
  const handleSelect = useCallback(
    (value: string, mode?: PlaybackMode) => {
      const t = library.get(value) ?? history.getStream(value);
      if (t) { if (mode) playTrack(t, visible, mode); else playTrack(t, visible); }
    },
    [library, history, playTrack, visible],
  );

  if (tracks.length === 0) {
    return (
      <Box flexDirection="column">
        <Header title="Recently played" focused={focused} />
        <Text color={COLOR.muted}>Nothing played yet.</Text>
        <Box marginTop={1}>
          <Select
            isDisabled={!focused}
            options={[{ label: "Library ›", value: "library" }]}
            onChange={() => setSection("library")}
          />
        </Box>
      </Box>
    );
  }

  const subtitle = `${visible.length} song${visible.length === 1 ? "" : "s"}`;
  // The search/hint row carries content only while typing, confirming a
  // delete, or showing an active query; when compact and idle, drop it.
  const showSearchRow = !compact || editing || confirm !== null || searching;
  // Rows above the list beyond the header: tabs (1) + the search row when shown
  // (2 normally, 1 compact since its margin goes too).
  const reserveRows = 1 + (showSearchRow ? (compact ? 1 : 2) : 0);

  return (
    <Box flexDirection="column">
      <Header title="Recently played" subtitle={subtitle} focused={focused} />
      <SourceTabs tabs={tabs} active={filter} count={tabCount} />
      {/* The search row doubles as the delete confirm: same single row, so
          the list's height budget never moves. Hidden when compact + idle. */}
      {showSearchRow ? (
        <Box marginBottom={compact ? 0 : 1}>
          {confirm ? (
            <Text color={COLOR.warn} wrap="truncate-end">
              {`${library.has(confirm.id) ? "Delete" : "Remove from history"} '${cleanText(confirm.title)}'?  y Confirm  ${ICON.dot}  esc Keep`}
            </Text>
          ) : (
            <SearchRow editing={focused && editing} query={q} placeholder="Search by name…"
              hint="Press / to search…" onChange={setQ} onClose={() => setEditing(false)} />
          )}
        </Box>
      ) : null}
      {searching && visible.length === 0 ? (
        <Text dimColor>No matches.</Text>
      ) : (
        <SongList
          groups={groups}
          playingId={playingId}
          focused={focused && !editing && !confirm}
          reserveRows={reserveRows}
          deleteTargetsPlaying
          onDelete={handleDelete}
          onSelect={handleSelect}
          onQueue={(id, next) => { const t = library.get(id) ?? history.getStream(id); if (t) playback.enqueue(t, next); }}
        />
      )}
    </Box>
  );
}
