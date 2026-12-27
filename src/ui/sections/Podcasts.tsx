import { replaceRequest } from "../replace-request";
import { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { useActionInput as useInput } from "../hooks/useActionInput";
import { useStore } from "../store";
import { usePalette } from "../palette";
import { TextField } from "../components/TextField";
import { MouseRow } from "../components/MouseRow";
import { cleanText, formatDuration } from "../../util/format";
import { episodeToTrack, fetchPodcastFeed, searchApplePodcasts, type PodcastEpisode, type PodcastShow } from "../../sources/podcasts";

export function Podcasts() {
  const C = usePalette();
  const { region, setCaptureMode, playback, history, podcasts, setPendingAdd, setSection, listRows, contentWidth } = useStore();
  const focused = region === "content";
  const [shows, setShows] = useState<PodcastShow[]>(() => podcasts?.all() ?? []);
  const [searchResults, setSearchResults] = useState<PodcastShow[]>([]);
  const [activeShow, setActiveShow] = useState<PodcastShow | null>(null);
  const [episodes, setEpisodes] = useState<PodcastEpisode[]>([]);
  const [mode, setMode] = useState<"shows" | "episodes" | "search" | "rss" | "loading">("shows");
  const [cursor, setCursor] = useState(0);
  const [notice, setNotice] = useState("");
  const ctrl = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!podcasts) return;
    setShows(podcasts.all());
    return podcasts.onChange(() => setShows(podcasts.all()));
  }, [podcasts]);
  useEffect(() => () => ctrl.current?.abort(), []);
  useEffect(() => {
    setCaptureMode(focused && (mode === "search" || mode === "rss") ? "text" : focused && (mode === "episodes" || mode === "loading") ? "esc" : "none");
    return () => setCaptureMode("none");
  }, [focused, mode, setCaptureMode]);

  const list = mode === "episodes" ? episodes : [...searchResults, ...shows];
  const selected = Math.min(cursor, Math.max(0, list.length - 1));
  const rows = Math.max(1, listRows - 6);
  const start = Math.max(0, Math.min(selected - Math.floor(rows / 2), list.length - rows));

  const parent = activeShow ? "episodes" : "shows";
  const openShow = async (show: PodcastShow) => {
    const ac = replaceRequest(ctrl);
    setMode("loading"); setNotice(`Loading ${show.title}… esc cancels`);
    try {
      const parsed = await fetchPodcastFeed(show.feedUrl, ac.signal);
      if (ac.signal.aborted) return;
      setActiveShow(parsed.show);
      setEpisodes(parsed.episodes);
      setCursor(0);
      setMode("episodes");
      setNotice(`${parsed.episodes.length} episodes · Enter plays · R resumes · d downloads`);
    } catch (e) {
      if (!ac.signal.aborted) { setMode(parent); setNotice(e instanceof Error ? e.message : "Could not load podcast feed."); }
    }
  };

  const runSearch = async (query: string) => {
    const ac = replaceRequest(ctrl);
    setMode("loading"); setNotice("Searching Apple Podcasts directory… esc cancels");
    try {
      const found = await searchApplePodcasts(query, ac.signal);
      if (ac.signal.aborted) return;
      const subUrls = new Set(shows.map(s => s.feedUrl));
      setSearchResults(found.filter(s => !subUrls.has(s.feedUrl)));
      setActiveShow(null); setCursor(0); setMode("shows");
      setNotice(found.length ? `Found ${found.length} podcasts · Enter opens · f subscribes` : "No podcasts found.");
    } catch (e) {
      if (!ac.signal.aborted) { setMode(parent); setNotice(e instanceof Error ? e.message : "Search failed."); }
    }
  };

  const confirmSubscription = (message: string) => {
    void podcasts?.flush().then(
      () => setNotice(message),
      () => setNotice("Could not save subscriptions. Changes apply to this session only."),
    );
  };

  const playEpisode = (show: PodcastShow, ep: PodcastEpisode) => {
    const track = episodeToTrack(show, ep);
    const prog = history.progress(track.id);
    if (prog && !prog.completed && prog.position >= 10) void playback.resumeTrack(track, prog.position);
    else void playback.selectTrack(track, [track]);
    setNotice(`Playing ${ep.title} · use ^E for playback speed`);
  };

  const subscribe = (show: PodcastShow) => {
    podcasts?.subscribe(show);
    setSearchResults(results => results.filter(item => item.feedUrl !== show.feedUrl));
  };

  useInput((input, key) => {
    if (mode === "search" || mode === "rss") { if (key.escape) setMode(parent); return; }
    if (mode === "loading") { if (key.escape) { ctrl.current?.abort(); setMode(parent); setNotice("Cancelled"); } return; }
    if (key.escape && mode === "episodes") { setMode("shows"); setActiveShow(null); setCursor(0); return; }
    if (input === "/") { setMode("search"); setNotice(""); return; }
    if (input === "o" || input === "R") {
      if (mode === "episodes" && input === "R" && activeShow && episodes[selected]) {
        const track = episodeToTrack(activeShow, episodes[selected]!);
        const pos = history.progress(track.id)?.position ?? 0;
        void playback.resumeTrack(track, pos).catch(() => setNotice("Could not resume episode."));
        return;
      }
      setMode("rss"); setNotice(""); return;
    }
    if (key.upArrow) setCursor(Math.max(0, selected - 1));
    else if (key.downArrow) setCursor(Math.min(list.length - 1, selected + 1));
    else if (key.pageUp) setCursor(Math.max(0, selected - rows));
    else if (key.pageDown) setCursor(Math.min(list.length - 1, selected + rows));
    else if (mode === "shows") {
      const show = (list as PodcastShow[])[selected];
      if (!show) return;
      if (key.return) void openShow(show);
      else if (input === "f" && podcasts) {
        if (podcasts.isSubscribed(show.feedUrl)) { podcasts.unsubscribe(show.feedUrl); confirmSubscription(`Unsubscribed from ${show.title}`); }
        else { subscribe(show); confirmSubscription(`Subscribed to ${show.title} (no auto-downloads)`); }
      } else if ((input === "x" || input === "d") && podcasts?.isSubscribed(show.feedUrl)) {
        podcasts.unsubscribe(show.feedUrl); confirmSubscription(`Removed ${show.title}`);
      }
    } else if (mode === "episodes" && activeShow) {
      const ep = episodes[selected];
      if (!ep) return;
      if (key.return) {
        playEpisode(activeShow, ep);
      } else if (input === "A" || input === "P") {
        playback.enqueue(episodeToTrack(activeShow, ep), input === "P");
        setNotice(input === "P" ? "Episode queued next" : "Episode added to queue");
      } else if (input === "d") {
        setPendingAdd(ep.audioUrl); setSection("download");
      } else if (input === "f" && podcasts) {
        if (podcasts.isSubscribed(activeShow.feedUrl)) { podcasts.unsubscribe(activeShow.feedUrl); confirmSubscription("Unsubscribed"); }
        else { subscribe(activeShow); confirmSubscription(`Subscribed to ${activeShow.title}`); }
      }
    }
  }, { isActive: focused });

  return <Box flexDirection="column" width={contentWidth}>
    <Text bold color={C.alt}>Podcasts · {mode === "episodes" && activeShow ? cleanText(activeShow.title) : "Subscriptions & Directory (no account needed)"}</Text>
    <Text color={C.muted} wrap="truncate-end">{mode === "episodes" ? "enter play/resume · R resume · A/P queue · d download · f subscribe · esc back" : "/ search Apple Podcasts · o paste RSS URL · enter episodes · f subscribe · x remove"}</Text>
    {mode === "search" ? <>
      <Text color={C.accent}>Search Apple Podcasts directory:</Text>
      {focused ? <TextField width={contentWidth - 1} placeholder="Podcast title or topic…" onSubmit={v => void runSearch(v)} /> : null}
    </> : mode === "rss" ? <>
      <Text color={C.accent}>Paste podcast RSS / Atom feed URL:</Text>
      {focused ? <TextField width={contentWidth - 1} placeholder="https://example.com/feed.xml" onSubmit={v => void openShow({ feedUrl: v.trim(), title: v.trim() })} /> : null}
    </> : mode === "loading" ? <Text color={C.accent}>{notice}</Text>
      : mode === "episodes" && activeShow ? (episodes.length ? episodes.slice(start, start + rows).map((ep, i) => {
        const track = episodeToTrack(activeShow, ep);
        const prog = history.progress(track.id);
        const badge = prog?.completed ? "[played] " : prog && prog.position >= 10 ? `[${formatDuration(prog.position)}] ` : "";
        return <MouseRow key={ep.guid} active={focused} width={contentWidth} onClick={() => { setCursor(start + i); playEpisode(activeShow, ep); }}>
          <Text wrap="truncate-end" color={selected === start + i ? C.selectedText : C.text} backgroundColor={selected === start + i ? C.selection : undefined}>
            {selected === start + i ? "› " : "  "}{badge}{cleanText(ep.title)}{ep.durationSec ? ` · ${formatDuration(ep.durationSec)}` : ""}
          </Text>
        </MouseRow>;
      }) : <Text color={C.muted}>No playable audio episodes found in this feed.</Text>)
      : (list.length ? (list as PodcastShow[]).slice(start, start + rows).map((show, i) => {
        const sub = podcasts?.isSubscribed(show.feedUrl);
        return <MouseRow key={show.feedUrl} active={focused} width={contentWidth} onClick={() => { setCursor(start + i); void openShow(show); }}>
          <Text wrap="truncate-end" color={selected === start + i ? C.selectedText : C.text} backgroundColor={selected === start + i ? C.selection : undefined}>
            {selected === start + i ? "› " : "  "}{sub ? "★ " : "[search] "}{cleanText(show.title)}{show.author ? ` · ${cleanText(show.author)}` : ""}
          </Text>
        </MouseRow>;
      }) : <Text color={C.muted}>No podcast subscriptions yet. Press / to search Apple Podcasts or o to paste an RSS feed.</Text>)}
    <Text color={notice ? C.alt : C.muted} wrap="truncate-end">{notice || "Episodes stream with seeking and remember your resume position."}</Text>
  </Box>;
}
