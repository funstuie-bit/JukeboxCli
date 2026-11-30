import { LIVE_DOWNLOAD_ERROR } from "../../ytdlp/live";
import { usePalette } from "../palette";
import stringWidth from "string-width";
import { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { useActionInput as useInput } from "../hooks/useActionInput";
import { browseMusic, fetchMusicQuickPicks, fetchSearchSuggestions, QUICK_MUSIC_MOODS, searchMusic, searchYouTubeVideos, queueLoader, type MusicFilter, type MusicPage } from "../../sources/music";
import { resolveSavedEntry } from "../../player/saved-lists";
import { cleanText, truncate, formatDuration } from "../../util/format";
import { useStore } from "../store";
import { TextField } from "../components/TextField";
import { ContextMenu } from "../components/ContextMenu";
import { MouseRow } from "../components/MouseRow";
import { browseIcon } from "../icons";
import { searchHistoryFor, type SavedSearch } from "../../sources/search-history";
import { VideoPreview } from "../components/VideoPreview";
import { createSizeEstimator, estimateLabel } from "../../ytdlp/estimate";
import { COLOR } from "../theme";

const filters: MusicFilter[] = ["song", "video", "album", "artist", "playlist"];
interface BrowseSnapshot {
  query: string; kind: MusicFilter; page: MusicPage;
  parents: { page: MusicPage; cursor: number }[]; cursor: number;
}
// Two bounded browsing snapshots per player session. No cross-profile/global history.
const sessions = new WeakMap<object, Map<boolean, BrowseSnapshot>>();
export function Discover({ videos: youtube = false }: { videos?: boolean } = {}) {
  const COLOR = usePalette();
  const { config, region, setCaptureMode, playback, history: playHistory, library, watchLater, setPendingAdd, setSection, listRows, contentWidth, pendingSearch, setPendingSearch } = useStore();
  const focused = region === "content";
  const [history] = useState(() => searchHistoryFor(playback));
  const persisted = history.last(youtube);
  const saved = sessions.get(playback)?.get(youtube) ?? (persisted ? { ...persisted, parents: [] } : undefined);
  const [cached, setCached] = useState(!sessions.get(playback)?.has(youtube) && !!persisted);
  const [recentOpen, setRecentOpen] = useState(false);
  const [moodsOpen, setMoodsOpen] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [preview, setPreview] = useState(true);
  const [query, setQuery] = useState(saved?.query ?? "");
  const [kind, setKind] = useState<MusicFilter>(saved?.kind ?? (youtube ? "video" : "song"));
  const [editing, setEditing] = useState(youtube && !saved?.query);
  const [page, setPage] = useState<MusicPage>(saved?.page ?? { title: youtube ? "Search videos, channels and topics" : "YouTube Music · no sign-in needed", items: [] });
  useEffect(() => { if (pendingSearch) { setMenu(null); setRecentOpen(false); setDetails(false); setEditing(true); setPendingSearch(false); } }, [pendingSearch, setPendingSearch]);
  const [parents, setParents] = useState<{ page: MusicPage; cursor: number }[]>(saved?.parents ?? []);
  const [cursor, setCursor] = useState(saved?.cursor ?? 0);
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState(false);
  const [menu, setMenu] = useState<number | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number }>();
  const actions = ["Play audio", "Play video", "Play next", "Add to queue", "Download", "Details", "Resume", "Start again", "Start song radio", "Save to Watch Later"];
  const [estimate, setEstimate] = useState("");
  const [estimateSize] = useState(() => createSizeEstimator());
  const [notice, setNotice] = useState("");
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const autoAttempt = useRef<MusicPage | null>(null);
  const snapshot = useRef<BrowseSnapshot>({ query, kind, page, parents, cursor });
  snapshot.current = { query, kind, page, parents, cursor };
  useEffect(() => () => {
    const cache = sessions.get(playback) ?? new Map<boolean, BrowseSnapshot>();
    cache.set(youtube, snapshot.current); sessions.set(playback, cache);
    const current = snapshot.current;
    if (!current.parents.length) history.rememberCursor(youtube, current.query, current.kind, current.cursor);
  }, [playback, youtube, history]);
  useEffect(() => () => { request.current++; controller.current?.abort(); }, []);
  useEffect(() => {
    setCaptureMode(focused && editing ? "text" : focused && (menu !== null || recentOpen || moodsOpen) ? "menu" : focused && details ? "picker" : focused && (parents.length > 0 || busy) ? "esc" : "none");
    return () => setCaptureMode("none");
  }, [focused, editing, menu, recentOpen, moodsOpen, details, parents.length, busy, setCaptureMode]);
  useEffect(() => {
    if (!focused || !editing || query.trim().length < 2) { setSuggestions([]); return; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      if (typeof fetchSearchSuggestions !== "function") return;
      void fetchSearchSuggestions(query, youtube, ctrl.signal).then(list => {
        if (!ctrl.signal.aborted) setSuggestions(list);
      });
    }, 300);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [focused, editing, query, youtube]);
  const load = async (task: (signal: AbortSignal) => Promise<MusicPage>, mode: "search" | "browse" | "more", searched?: SavedSearch) => {
    const token = ++request.current;
    controller.current?.abort();
    const pending = new AbortController(); controller.current = pending;
    setBusy(true); setNotice(""); setEditing(false);
    try {
      const next = await task(pending.signal);
      if (token !== request.current) return;
      if (mode === "browse") setParents(p => [...p, { page, cursor }].slice(-20));
      if (mode === "search") setParents([]);
      const items = (mode === "more" ? [...page.items, ...next.items] : next.items).slice(0, 10000);
      setPage({ ...next, items, more: items.length >= 10000 || !next.items.length ? undefined : next.more });
      if (mode !== "more") setCursor(0);
      setCached(false);
      if (searched) {
        history.record(youtube, searched.query, searched.kind, next);
        if (history.error) setNotice(history.error);
      } else if (mode === "more" && !parents.length) {
        history.record(youtube, query, kind, { ...next, items });
        if (history.error) setNotice(history.error);
      }
    } catch {
      if (token === request.current) setNotice("Could not load search results. Check your connection; / searches again.");
    } finally { if (token === request.current) setBusy(false); }
  };
  const search = (value: string, videos = youtube, filter = kind) => {
    value = value.trim().slice(0, 500); if (!value) { setEditing(true); return; }
    setQuery(value); setPage({ title: value, items: [] }); setParents([]); setCursor(0);
    void load(signal => videos ? searchYouTubeVideos(value, signal) : searchMusic(value, filter, signal), "search", { query: value, kind: filter });
  };
  const recent = history.recent(youtube);
  const openRecent = () => {
    request.current++; controller.current?.abort(); setBusy(false); setEditing(false); setDetails(false); setMenu(null); setRecentOpen(true);
  };
  const showPreview = youtube && preview && contentWidth >= 88 && listRows >= 15 && !details;
  const previewWidth = showPreview ? Math.min(38, Math.floor(contentWidth * .34)) : 0;
  const resultsWidth = contentWidth - previewWidth;
  const visibleSuggestions = (() => {
    if (!focused || !editing || !suggestions.length || contentWidth < 26) return [];
    const fitted: string[] = [];
    let used = "Suggestions:".length;
    for (const sug of suggestions.slice(0, 4)) {
      const w = stringWidth(`[${cleanText(sug)}]`) + 2;
      if (used + w > contentWidth) break;
      fitted.push(sug);
      used += w;
    }
    return fitted;
  })();
  const showSuggestions = visibleSuggestions.length > 0;
  const rows = Math.max(1, listRows - (youtube ? 5 : 4) - (focused && editing ? 1 : 0) - (showSuggestions ? 1 : 0) - (details ? 6 : 0));
  const selected = Math.min(cursor, Math.max(0, page.items.length - 1));
  const highlighted = page.items[selected]?.track;
  useEffect(() => {
    setEstimate("");
    if (!youtube || !showPreview || !config.downloadEstimates || !focused || editing || busy || menu !== null || recentOpen || !highlighted || highlighted.isLive) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setEstimate("Checking audio size…");
      void estimateSize(highlighted, config, controller.signal).then(value => { if (!controller.signal.aborted) setEstimate(estimateLabel(value)); })
        .catch(() => { if (!controller.signal.aborted) setEstimate("Audio size unknown"); });
    }, 600);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [highlighted, config, focused, editing, busy, menu, recentOpen, youtube, showPreview, estimateSize]);
  useEffect(() => {
    if (!config.autoLoadMore || !focused || menu !== null || recentOpen || details || editing || busy || !page.more || !page.items.length || page.items.length >= 10000 || selected < page.items.length - 3 || autoAttempt.current === page) return;
    autoAttempt.current = page;
    void load(page.more, "more");
  }, [config.autoLoadMore, focused, menu, recentOpen, details, editing, busy, page, selected]);
  const runAction = (choice: number, index = menu ?? selected) => {
    const item = page.items[index];
    setMenu(null);
    if (!item?.track) return;
    if (choice === 8) {
      setNotice("Loading song radio…");
      void playback.startSongRadio(item.track).then(n => setNotice(n ? `Song radio · queued ${n} similar tracks` : "No similar tracks returned"))
        .catch(e => setNotice(e instanceof Error ? e.message : "Could not start song radio"));
      return;
    }
    if (choice === 9) {
      const added = watchLater?.toggle(item.track);
      setNotice(added ? "Saved to local Watch Later" : "Removed from Watch Later");
      return;
    }
    if (choice === 6 || choice === 7) {
      const position = choice === 6 ? playHistory.progress(item.track.id)?.position ?? 0 : 0;
      void playback.resumeTrack(item.track, position, youtube ? "video" : "audio").catch(() => setNotice("Could not start playback. Try again in Queue."));
      return;
    }
    if (choice <= 1) {
      const tracks = parents.length ? page.items.flatMap(i => i.track ? [i.track] : []) : [item.track];
      void playback.selectTrack(item.track, tracks, choice === 1 ? "video" : "audio")
        .catch(() => setNotice("Could not start playback. Try again in Queue."));
      playback.setContinuationEnabled(config.queueContinuation === true);
      playback.setContinuation(config.queueContinuation && parents.length ? queueLoader(page) : undefined);
    } else if (choice <= 3) { playback.enqueue(item.track, choice === 2); setNotice(choice === 2 ? "Queued next" : "Added to queue"); }
    else if (choice === 4 && item.track.isLive) { setNotice(LIVE_DOWNLOAD_ERROR); }
    else if (choice === 4) { setPendingAdd(item.track.streamUrl); setSection("download"); }
    else setDetails(true);
  };
  useInput((input, key) => {
    if (details) { if (key.escape || key.return) setDetails(false); return; }
    if (menu !== null || recentOpen || moodsOpen) return;
    if (editing) { if (key.escape) setEditing(false); return; }
    if (input === "h") { openRecent(); return; }
    if (!youtube && input === "M") { setMoodsOpen(true); return; }
    if (input === "w" && watchLater) {
      const wlItems = watchLater.all().flatMap(e => {
        const t = resolveSavedEntry(e, id => library.get(id));
        if (!t || !("streamUrl" in t)) return [];
        return [{ id: t.id, kind: (youtube ? "video" : "song") as MusicFilter, title: t.title, subtitle: t.artist, track: t }];
      });
      setParents(p => [...p, { page, cursor }].slice(-20));
      setPage({ title: `Local Watch Later (${wlItems.length})`, items: wlItems });
      setCursor(0); setNotice(wlItems.length ? "Local Watch Later · never synced to YouTube" : "Watch Later is empty · press c on any item to save");
      return;
    }
    if (youtube && input === "i") { setPreview(v => !v); return; }
    if (key.escape) {
      request.current++; controller.current?.abort(); setBusy(false);
      const parent = parents.at(-1);
      if (parent) { setPage(parent.page); setCursor(parent.cursor); setParents(p => p.slice(0, -1)); }
      return;
    }
    if (input === "/") { request.current++; controller.current?.abort(); setBusy(false); setEditing(true); return; }
    if (!youtube && (input === "[" || input === "]")) {
      const next = filters[(filters.indexOf(kind) + (input === "]" ? 1 : filters.length - 1)) % filters.length]!;
      setKind(next); if (query.trim()) search(query, false, next); return;
    }
    if (busy) return;
    if (key.upArrow) setCursor(Math.max(0, selected - 1));
    else if (key.downArrow) setCursor(Math.min(page.items.length - 1, selected + 1));
    else if (key.pageDown) setCursor(Math.min(page.items.length - 1, selected + rows));
    else if (key.pageUp) setCursor(Math.max(0, selected - rows));
    else if (input === "L" && page.more) void load(page.more, "more");
    else {
      const item = page.items[selected]; if (!item) return;
      if (input === "c" && item.track) { setMenuAnchor(undefined); setMenu(selected); return; }
      if (youtube && item.track && input === "a") { runAction(0); return; }
      if (key.return) {
        if (youtube && item.track) { runAction(1); return; }
        if (item.track) {
          // Search is a one-off selection; a browsed collection supplies context.
          const tracks = parents.length ? page.items.flatMap(i => i.track ? [i.track] : []) : [item.track];
          void playback.selectTrack(item.track, tracks).catch(() => setNotice("Could not start playback. Try again in Queue."));
          playback.setContinuationEnabled(config.queueContinuation === true);
          playback.setContinuation(config.queueContinuation && parents.length ? queueLoader(page) : undefined);
        } else void load(() => browseMusic(item), "browse");
      } else if (item.track && (input === "A" || input === "P")) {
        const already = playback.getState().list.some(t => t.id === item.track!.id);
        playback.enqueue(item.track, input === "P"); setNotice(already ? "Already queued · added another occurrence · 6 Playback queue" : input === "P" ? "Queued next · 6 opens queue" : "Added to queue · 6 opens queue");
      } else if (item.track && input === "d") { runAction(4); }
    }
  }, { isActive: focused });
  useEffect(() => {
    if (busy || editing || parents.length) return;
    const timer = setTimeout(() => history.rememberCursor(youtube, query, kind, selected), 250);
    return () => clearTimeout(timer);
  }, [history, youtube, query, kind, selected, busy, editing, parents.length]);
  const start = Math.max(0, Math.min(selected - Math.floor(rows / 2), page.items.length - rows));
  return <Box position="relative" flexDirection="column" width={contentWidth} height={listRows}>
    <Box height={1} flexShrink={0}><Text bold color={COLOR.alt} wrap="truncate-end">{browseIcon(youtube ? "video" : "music")} {youtube ? "YouTube Videos" : "Music Discover"} · {cleanText(page.title)}</Text></Box>
    {!youtube ? <Box height={1} flexShrink={0}><Text color={COLOR.muted} wrap="truncate-end">{filters.map(f => f === kind ? `[${f}]` : f).join("  ")}</Text></Box> : null}
    <Box height={1} flexShrink={0}>{focused && editing ? <TextField defaultValue={query} width={contentWidth} placeholder={youtube ? "Search YouTube videos…" : "Search music…"} onChange={setQuery}
      onSubmit={value => { setQuery(value); search(value); }} />
      : youtube ? <MouseRow active={focused && menu === null && !recentOpen && !details} onClick={() => { setEditing(true); }} width={contentWidth}>
        <Text color={COLOR.muted} wrap="truncate-end">Search: {query || "type a video, channel or topic"} · / edit</Text>
      </MouseRow> : <Text color={COLOR.muted} wrap="truncate-end">{busy ? "Loading… esc cancels" : notice || `/ search${youtube ? "" : " · [ ] type"} · enter audio/open · c actions · A/P queue · d download`}</Text>}</Box>
    {focused && editing ? <Box width={contentWidth} height={1} flexShrink={0}>
      <MouseRow allowDuringText active={focused} width={Math.max(1, contentWidth - 18)} onClick={() => setEditing(false)}>
        <Text color={COLOR.alt} wrap="truncate-end">Enter searches · Esc / click here cancels</Text>
      </MouseRow>
      <MouseRow allowDuringText active={focused} width={18} onClick={openRecent}><Text color={COLOR.alt}>Recent searches</Text></MouseRow>
    </Box> : null}
    {showSuggestions ? <Box width={contentWidth} height={1} flexShrink={0} gap={2}>
      <Text color={COLOR.muted}>Suggestions:</Text>
      {visibleSuggestions.map(sug => <MouseRow key={sug} allowDuringText active={focused} onClick={() => { setQuery(sug); search(sug); }}><Text color={COLOR.alt}>[{cleanText(sug)}]</Text></MouseRow>)}
    </Box> : null}
    {youtube ? <Box height={1} flexShrink={0}>
      <Text color={COLOR.muted} wrap="truncate-end">{busy ? "Searching… esc cancels" : notice || (editing ? "Editing search" : `Enter ${browseIcon("video")} video · a audio only · c actions · A/P queue · d download`)}</Text>
    </Box> : null}
    <Box width={contentWidth} height={youtube ? rows + 1 : rows}>
    <Box flexDirection="column" width={resultsWidth}>
    {youtube ? <Text color={COLOR.alt} wrap="truncate-end">{resultsWidth >= 112 ? "  " + padColumn("Title", resultsWidth - 64) + padColumn("Channel", 22) + padColumn("Published", 20) + padColumn("Views", 12) + "Duration" : resultsWidth >= 65 ? "   Title".padEnd(Math.floor(resultsWidth * .58)) + "Channel".padEnd(Math.floor(resultsWidth * .26)) + "Duration" : "Video · Channel · Duration"}</Text> : null}
    {page.items.length === 0 && !busy ? <Text color={COLOR.muted}>Listen without downloading: / search · o Play URL · 8 radio</Text> : null}
    {page.items.slice(start, start + rows).map((item, i) => <MouseRow key={`${start + i}:${item.id}`} active={focused && !editing && !busy && menu === null && !recentOpen && !details} width={resultsWidth}
      onClick={() => { setCursor(start + i); if (item.track) runAction(0, start + i); else void load(() => browseMusic(item), "browse"); }} onContextMenu={point => { if (item.track) { setCursor(start + i); setMenuAnchor({ x: point.x, y: (youtube ? 4 : 3) + i + point.y }); setMenu(start + i); } }}>
      <Text
      color={focused && selected === start + i ? COLOR.accent : undefined} wrap="truncate-end">
      {selected === start + i ? "› " : "  "}{youtube ? videoRow(item, resultsWidth - 2, playback.getState().list.some(t => t.id === item.track?.id), playHistory.progress(item.track?.id ?? "")?.completed ? "watched" : playHistory.progress(item.track?.id ?? "") ? "resume" : "") : `${browseIcon("music")} ${truncate(cleanText(`${item.title}${item.subtitle ? ` · ${item.subtitle}` : ""} [${item.kind}]`), resultsWidth - 4)}`}
    </Text></MouseRow>)}
    </Box>
    {showPreview ? <VideoPreview item={page.items[selected]} width={previewWidth} height={rows + 1} visible={focused && !editing} overlay={menu !== null || recentOpen} estimate={estimate} /> : null}
    </Box>
    {details ? <Box flexDirection="column" borderStyle="round" borderColor={COLOR.accent}>
      <Text>{cleanText(page.items[selected]?.title ?? "")}</Text>
      <Text>{cleanText(page.items[selected]?.subtitle ?? "")}</Text>
      <Text wrap="truncate-end">{cleanText(page.items[selected]?.track?.streamUrl ?? "")}</Text>
      <Text dimColor>esc / enter closes details</Text>
    </Box> : null}
    <MouseRow active={focused && !editing && menu === null && !recentOpen && !details} width={contentWidth} onClick={openRecent}>
    <Text dimColor wrap="truncate-end">{page.items.length ? `${selected + 1}/${page.items.length} · ` : ""}{parents.length ? "esc back · " : ""}{page.more ? "L load more · " : ""}h searches{cached ? " · saved results; / refresh" : ""}{youtube ? ` · i preview ${preview ? showPreview ? "on" : "auto-hidden" : "off"}` : ""} · 7 Music · Y Videos · 6 Queue · m Player</Text></MouseRow>
    {recentOpen ? <ContextMenu title="Recent searches" width={contentWidth} height={listRows} active={focused} close={() => setRecentOpen(false)} actions={[
      ...recent.map(entry => ({ label: `${entry.query}${youtube ? "" : ` [${entry.kind}]`}`, run: () => {
        setRecentOpen(false); setKind(entry.kind); search(entry.query, youtube, entry.kind);
      } })),
      { label: recent.length ? "Clear saved searches" : "No saved searches yet", disabled: !recent.length, run: () => {
        history.clear(youtube); setRecentOpen(false); setCached(false); setNotice(history.error ?? "Saved search history cleared");
      } },
    ]} /> : null}
    {moodsOpen ? <ContextMenu title="Quick Picks & Moods (signed out)" width={contentWidth} height={listRows} active={focused} close={() => setMoodsOpen(false)} actions={[
      { label: "Quick Picks (YouTube Music Home)", run: () => { setMoodsOpen(false); void load(signal => fetchMusicQuickPicks(signal), "browse"); } },
      ...QUICK_MUSIC_MOODS.map(mood => ({ label: `Mood: ${mood}`, run: () => { setMoodsOpen(false); setKind("playlist"); search(mood, false, "playlist"); } })),
    ]} /> : null}
    {menu !== null ? <ContextMenu title={youtube ? "Video actions" : "Music actions"} actions={actions.map((label, i) => ({ label: i === 4 && page.items[menu]?.track?.isLive ? "Download: live stream (play only)" : i === 6 ? `Resume · ${formatDuration(playHistory.progress(page.items[menu]?.track?.id ?? "")?.position ?? 0)}` : i === 9 && watchLater?.has(page.items[menu]?.track?.id ?? "") ? "Remove from Watch Later" : label, disabled: i === 6 && (!playHistory.progress(page.items[menu]?.track?.id ?? "") || page.items[menu]?.track?.isLive), run: () => runAction(i) }))}
      width={contentWidth} height={listRows} active={focused} anchor={menuAnchor} close={() => setMenu(null)} /> : null}
  </Box>;
}

export function videoRow(item: import("../../sources/music").MusicResult, width: number, queued: boolean, progress = ""): string {
  const icon = browseIcon(item.track?.isLive ? "live" : "video");
  const title = `${icon}${queued ? browseIcon("queued") : " "} ${progress ? `[${progress}] ` : ""}${cleanText(item.title)}`;
  const channel = cleanText(item.track?.artist ?? "—");
  const duration = item.track?.isLive ? "LIVE" : item.track?.durationSec ? formatDuration(item.track.durationSec) : "—";
  if (width < 63) return clipCells(`${title} · ${channel} · ${duration}`, width);
  if (width >= 110) return padColumn(title, width - 62) + padColumn(channel, 22) + padColumn(cleanText(item.published ?? "—"), 20) + padColumn(cleanText(item.views ?? "—"), 12) + padColumn(duration, 8);
  const titleWidth = Math.floor((width + 2) * .58) - 2;
  const channelWidth = Math.floor((width + 2) * .26);
  return padColumn(title, titleWidth) + padColumn(channel, channelWidth) + clipCells(duration, width - titleWidth - channelWidth);
}

function clipCells(text: string, width: number): string {
  if (width <= 0) return "";
  if (stringWidth(text) <= width) return text;
  let value = "";
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (stringWidth(value + segment) > width - 1) break;
    value += segment;
  }
  return value + "…";
}
function padColumn(text: string, width: number): string {
  const value = clipCells(text, width - 1);
  return value + " ".repeat(Math.max(0, width - stringWidth(value)));
}
