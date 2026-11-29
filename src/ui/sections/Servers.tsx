import { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { useActionInput as useInput } from "../hooks/useActionInput";
import { useStore } from "../store";
import { usePalette } from "../palette";
import { TextField } from "../components/TextField";
import { MouseRow } from "../components/MouseRow";
import { cleanText, formatDuration } from "../../util/format";
import { detectAndAuthServer, MediaServerClient, type MediaServerConfig, type RemoteCollection } from "../../sources/media-server";
import type { StreamTrack } from "../../player/media";

type ViewMode = "servers" | "browse" | "tracks" | "add-url" | "add-user" | "add-secret" | "search" | "loading";

export function Servers() {
  const C = usePalette();
  const { region, setCaptureMode, playback, mediaServers, listRows, contentWidth } = useStore();
  const focused = region === "content";
  const [servers, setServers] = useState<MediaServerConfig[]>(() => mediaServers?.all() ?? []);
  const [activeServer, setActiveServer] = useState<MediaServerConfig | null>(null);
  const [tab, setTab] = useState<"recent" | "artists" | "playlists">("recent");
  const [collections, setCollections] = useState<RemoteCollection[]>([]);
  const [tracks, setTracks] = useState<StreamTrack[]>([]);
  const [heading, setHeading] = useState("");
  const [mode, setMode] = useState<ViewMode>("servers");
  const [cursor, setCursor] = useState(0);
  const [draftUrl, setDraftUrl] = useState("");
  const [draftUser, setDraftUser] = useState("");
  const [notice, setNotice] = useState("");
  const ctrl = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!mediaServers) return;
    setServers(mediaServers.all());
    return mediaServers.onChange(() => setServers(mediaServers.all()));
  }, [mediaServers]);
  useEffect(() => () => ctrl.current?.abort(), []);
  useEffect(() => {
    setCaptureMode(focused && ["add-url", "add-user", "add-secret", "search"].includes(mode) ? "text" : focused && ["browse", "tracks", "loading"].includes(mode) ? "esc" : "none");
    return () => setCaptureMode("none");
  }, [focused, mode, setCaptureMode]);

  const rows = Math.max(1, listRows - 6);
  const items = mode === "servers" ? servers : mode === "browse" ? collections : tracks;
  const selected = Math.min(cursor, Math.max(0, items.length - 1));
  const start = Math.max(0, Math.min(selected - Math.floor(rows / 2), items.length - rows));

  const loadBrowse = async (srv: MediaServerConfig, nextTab: "recent" | "artists" | "playlists") => {
    ctrl.current?.abort();
    const ac = new AbortController(); ctrl.current = ac;
    setActiveServer(srv); setTab(nextTab); setMode("loading"); setNotice(`Loading ${nextTab} from ${srv.name}…`);
    try {
      const client = new MediaServerClient(srv);
      const list = nextTab === "recent" ? await client.listRecentAlbums(ac.signal)
        : nextTab === "artists" ? await client.listArtists(ac.signal)
          : await client.listPlaylists(ac.signal);
      if (ac.signal.aborted) return;
      setCollections(list); setCursor(0); setMode("browse");
      setNotice(`${list.length} items · [ ] switch view · / search · Enter opens`);
    } catch (e) {
      if (!ac.signal.aborted) { setMode("servers"); setNotice(e instanceof Error ? e.message : "Could not reach server."); }
    }
  };

  const openCollection = async (col: RemoteCollection) => {
    if (!activeServer) return;
    ctrl.current?.abort();
    const ac = new AbortController(); ctrl.current = ac;
    setMode("loading"); setNotice(`Loading ${col.title}…`);
    try {
      const client = new MediaServerClient(activeServer);
      const list = await client.getCollectionTracks(col, ac.signal);
      if (ac.signal.aborted) return;
      setTracks(list); setHeading(col.title); setCursor(0); setMode("tracks");
      setNotice(`${list.length} tracks · Enter plays · A/P queues`);
    } catch (e) {
      if (!ac.signal.aborted) { setMode("browse"); setNotice(e instanceof Error ? e.message : "Could not load tracks."); }
    }
  };

  const runSearch = async (query: string) => {
    if (!activeServer) return;
    ctrl.current?.abort();
    const ac = new AbortController(); ctrl.current = ac;
    setMode("loading"); setNotice(`Searching ${activeServer.name}…`);
    try {
      const client = new MediaServerClient(activeServer);
      const found = await client.searchTracks(query, ac.signal);
      if (ac.signal.aborted) return;
      setTracks(found); setHeading(`Search: ${query}`); setCursor(0); setMode("tracks");
      setNotice(`${found.length} matching tracks`);
    } catch (e) {
      if (!ac.signal.aborted) { setMode("browse"); setNotice(e instanceof Error ? e.message : "Search failed."); }
    }
  };

  const connectServer = async (secret: string) => {
    ctrl.current?.abort();
    const ac = new AbortController(); ctrl.current = ac;
    setMode("loading"); setNotice("Connecting and verifying token (read-only)…");
    try {
      const cfg = await detectAndAuthServer({ url: draftUrl, username: draftUser, passwordOrApiKey: secret }, ac.signal);
      if (ac.signal.aborted) return;
      mediaServers?.upsert(cfg);
      setDraftUrl(""); setDraftUser("");
      setMode("servers");
      setNotice(`Added ${cfg.name} (${cfg.kind}) · token stored mode 0600, password discarded`);
    } catch (e) {
      if (!ac.signal.aborted) { setMode("servers"); setNotice(e instanceof Error ? e.message : "Connection failed."); }
    }
  };

  useInput((input, key) => {
    if (["add-url", "add-user", "add-secret", "search"].includes(mode)) {
      if (key.escape) setMode(mode === "search" ? "browse" : "servers");
      return;
    }
    if (mode === "loading") { if (key.escape) { ctrl.current?.abort(); setMode(activeServer ? "browse" : "servers"); setNotice("Cancelled"); } return; }
    if (key.escape) {
      if (mode === "tracks") { setMode("browse"); setCursor(0); return; }
      if (mode === "browse") { setMode("servers"); setActiveServer(null); setCursor(0); return; }
    }
    if (mode === "servers" && input === "a") { setDraftUrl(""); setDraftUser(""); setMode("add-url"); setNotice(""); return; }
    if (mode === "browse" && input === "/") { setMode("search"); setNotice(""); return; }
    if (mode === "browse" && (input === "[" || input === "]") && activeServer) {
      const order: ("recent" | "artists" | "playlists")[] = ["recent", "artists", "playlists"];
      const next = order[(order.indexOf(tab) + (input === "]" ? 1 : 2)) % 3]!;
      void loadBrowse(activeServer, next);
      return;
    }
    if (key.upArrow) setCursor(Math.max(0, selected - 1));
    else if (key.downArrow) setCursor(Math.min(items.length - 1, selected + 1));
    else if (key.pageUp) setCursor(Math.max(0, selected - rows));
    else if (key.pageDown) setCursor(Math.min(items.length - 1, selected + rows));
    else if (mode === "servers") {
      const srv = servers[selected];
      if (!srv) return;
      if (key.return) void loadBrowse(srv, "recent");
      else if (input === "x" || input === "d") { mediaServers?.remove(srv.id); setNotice(`Removed ${srv.name}`); }
    } else if (mode === "browse") {
      const col = collections[selected];
      if (col && key.return) void openCollection(col);
    } else if (mode === "tracks") {
      const track = tracks[selected];
      if (!track) return;
      if (key.return) { void playback.selectTrack(track, tracks); setNotice(`Streaming from ${activeServer?.name ?? "server"} · m Player`); }
      else if (input === "A" || input === "P") { playback.enqueue(track, input === "P"); setNotice(input === "P" ? "Queued next" : "Added to queue"); }
    }
  }, { isActive: focused });

  return <Box flexDirection="column" width={contentWidth}>
    <Text bold color={C.alt}>Music Servers · {mode === "tracks" ? `${activeServer?.name} · ${cleanText(heading)}` : mode === "browse" && activeServer ? `${activeServer.name} (${activeServer.kind}) · [${tab}]` : "Navidrome · Jellyfin · Subsonic (read-only)"}</Text>
    <Text color={C.muted} wrap="truncate-end">{mode === "servers" ? "a add server · enter browse · x remove · credentials stay 0600, never in session/history" : mode === "browse" ? "[ ] recent / artists / playlists · / search · enter open · esc servers" : "enter play · A/P queue · esc back"}</Text>
    {mode === "add-url" ? <>
      <Text color={C.accent}>Server URL (e.g. http://192.168.1.50:4533 or https://music.tailnet.ts.net):</Text>
      {focused ? <TextField width={contentWidth - 1} placeholder="https://…" onSubmit={v => { setDraftUrl(v.trim()); setMode("add-user"); }} /> : null}
    </> : mode === "add-user" ? <>
      <Text color={C.accent}>Username for {draftUrl}:</Text>
      {focused ? <TextField width={contentWidth - 1} placeholder="username" onSubmit={v => { setDraftUser(v.trim()); setMode("add-secret"); }} /> : null}
    </> : mode === "add-secret" ? <>
      <Text color={C.accent}>Password or API key (exchanged for token, never stored in plaintext):</Text>
      {focused ? <TextField width={contentWidth - 1} placeholder="password or API key" onSubmit={v => void connectServer(v)} /> : null}
    </> : mode === "search" ? <>
      <Text color={C.accent}>Search {activeServer?.name}:</Text>
      {focused ? <TextField width={contentWidth - 1} placeholder="Song, artist or album…" onSubmit={v => void runSearch(v)} /> : null}
    </> : mode === "loading" ? <Text color={C.accent}>{notice}</Text>
      : mode === "servers" ? (servers.length ? servers.slice(start, start + rows).map((srv, i) => (
        <MouseRow key={srv.id} active={focused} width={contentWidth} onClick={() => { setCursor(start + i); void loadBrowse(srv, "recent"); }}>
          <Text wrap="truncate-end" color={selected === start + i ? C.selectedText : C.text} backgroundColor={selected === start + i ? C.selection : undefined}>
            {selected === start + i ? "› " : "  "}[{srv.kind}] {cleanText(srv.name)} · {srv.url}
          </Text>
        </MouseRow>
      )) : <Text color={C.muted}>No music servers configured. Press a to connect Navidrome, Jellyfin or Subsonic.</Text>)
      : mode === "browse" ? (collections.length ? collections.slice(start, start + rows).map((col, i) => (
        <MouseRow key={col.id} active={focused} width={contentWidth} onClick={() => { setCursor(start + i); void openCollection(col); }}>
          <Text wrap="truncate-end" color={selected === start + i ? C.selectedText : C.text} backgroundColor={selected === start + i ? C.selection : undefined}>
            {selected === start + i ? "› " : "  "}{cleanText(col.title)}{col.subtitle ? ` · ${cleanText(col.subtitle)}` : ""}
          </Text>
        </MouseRow>
      )) : <Text color={C.muted}>No items found on this view.</Text>)
      : (tracks.length ? tracks.slice(start, start + rows).map((t, i) => (
        <MouseRow key={t.id} active={focused} width={contentWidth} onClick={() => { setCursor(start + i); void playback.selectTrack(t, tracks); }}>
          <Text wrap="truncate-end" color={selected === start + i ? C.selectedText : C.text} backgroundColor={selected === start + i ? C.selection : undefined}>
            {selected === start + i ? "› " : "  "}{cleanText(t.title)}{t.artist ? ` · ${cleanText(t.artist)}` : ""}{t.durationSec ? ` · ${formatDuration(t.durationSec)}` : ""}
          </Text>
        </MouseRow>
      )) : <Text color={C.muted}>No tracks returned.</Text>)}
    <Text color={notice ? C.alt : C.muted} wrap="truncate-end">{notice || "Read-only remote browsing and streaming into your shared queue."}</Text>
  </Box>;
}
