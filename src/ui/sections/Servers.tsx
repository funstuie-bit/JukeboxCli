import { replaceRequest } from "../replace-request";
import { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { useActionInput as useInput } from "../hooks/useActionInput";
import { useStore } from "../store";
import { usePalette } from "../palette";
import { TextField } from "../components/TextField";
import { MouseRow } from "../components/MouseRow";
import { cleanText, formatDuration } from "../../util/format";
import { detectAndAuthServer, MediaServerClient, ServerAccessError, type MediaServerConfig, type RemoteCollection } from "../../sources/media-server";
import { SERVER_BROWSE_TABS, type ServerBrowseTab } from "../../config/config";
import type { StreamTrack } from "../../player/media";

type ViewMode = "servers" | "browse" | "artist-albums" | "tracks" | "add-url" | "add-user" | "add-secret" | "search" | "loading";

const TAB_LIFETIME_MS = 5_000;
type TabPage = { list: RemoteCollection[]; loadedAt: number };

const TAB_LABELS: Record<ServerBrowseTab, string> = {
  recent: "recent",
  "by-artist": "albums by artist",
  artists: "artists",
  playlists: "playlists",
};

export function Servers() {
  const C = usePalette();
  const { config, setConfig, region, setCaptureMode, playback, mediaServers, listRows, contentWidth } = useStore();
  const focused = region === "content";
  const [servers, setServers] = useState<MediaServerConfig[]>(() => mediaServers?.all() ?? []);
  const [activeServer, setActiveServer] = useState<MediaServerConfig | null>(null);
  const [tab, setTab] = useState<ServerBrowseTab>(() => config.serverBrowseTab ?? "recent");
  const [collections, setCollections] = useState<RemoteCollection[]>([]);
  const [activeArtist, setActiveArtist] = useState<RemoteCollection | null>(null);
  const [artistAlbums, setArtistAlbums] = useState<RemoteCollection[]>([]);
  const [tracks, setTracks] = useState<StreamTrack[]>([]);
  const [tracksParent, setTracksParent] = useState<"browse" | "artist-albums">("browse");
  const [heading, setHeading] = useState("");
  const [mode, setMode] = useState<ViewMode>("servers");
  const [loadingReturn, setLoadingReturn] = useState<"servers" | "browse" | "artist-albums">("servers");
  const [cursor, setCursor] = useState(0);
  const [browseCursor, setBrowseCursor] = useState(0);
  const [artistCursor, setArtistCursor] = useState(0);
  const [draftUrl, setDraftUrl] = useState("");
  const [draftUser, setDraftUser] = useState("");
  const [notice, setNotice] = useState("");
  const ctrl = useRef<AbortController | null>(null);

  // At most one page per browse tab for this visit. No tokens, searches or
  // playback URLs. Reopening the server always starts a new visit.
  const pages = useRef(new Map<ServerBrowseTab, TabPage>());
  const leaveServer = () => {
    ctrl.current?.abort();
    pages.current.clear();
    setActiveServer(null); setCollections([]); setTracks([]);
    setActiveArtist(null); setArtistAlbums([]); setHeading("");
    setCursor(0); setMode("servers"); setNotice("");
  };

  const requestFailed = (error: unknown, back: "servers" | "browse" | "artist-albums") => {
    // A failed search or drill-down can be the first sign that the session
    // has expired. Never reuse another tab from before the failure.
    pages.current.clear();
    if (back === "servers" || error instanceof ServerAccessError) leaveServer();
    else setMode(back);
    setNotice(error instanceof Error ? error.message : "Could not reach server.");
  };

  useEffect(() => {
    const sync = () => {
      leaveServer(); // A server can be removed or reauthenticated under the same ID.
      setServers(mediaServers?.all() ?? []);
    };
    sync();
    return mediaServers?.onChange(sync);
  }, [mediaServers]);
  useEffect(() => () => ctrl.current?.abort(), []);
  useEffect(() => {
    setCaptureMode(focused && ["add-url", "add-user", "add-secret", "search"].includes(mode) ? "text" : focused && ["browse", "artist-albums", "tracks", "loading"].includes(mode) ? "esc" : "none");
    return () => setCaptureMode("none");
  }, [focused, mode, setCaptureMode]);

  const rows = Math.max(1, listRows - 6);
  const items = mode === "servers" ? servers : mode === "browse" ? collections : mode === "artist-albums" ? artistAlbums : tracks;
  const selected = Math.min(cursor, Math.max(0, items.length - 1));
  const start = Math.max(0, Math.min(selected - Math.floor(rows / 2), items.length - rows));

  const loadBrowse = async (srv: MediaServerConfig, nextTab: ServerBrowseTab, switching = false) => {
    const ac = replaceRequest(ctrl);
    setActiveServer(srv); setTab(nextTab); setActiveArtist(null); setArtistAlbums([]);
    if (switching && config.serverBrowseTab !== nextTab) setConfig({ ...config, serverBrowseTab: nextTab });
    const show = (list: RemoteCollection[], cached = false) => {
      setCollections(list); setCursor(0); setBrowseCursor(0); setMode("browse");
      setNotice(`${cached ? "Cached · R refresh · " : ""}${list.length} ${TAB_LABELS[nextTab]}`);
    };
    if (!switching || activeServer !== srv) pages.current.clear();
    const now = Date.now();
    for (const [key, page] of pages.current) {
      if (now < page.loadedAt || now - page.loadedAt >= TAB_LIFETIME_MS) pages.current.delete(key);
    }
    const page = pages.current.get(nextTab);
    if (page) return show(page.list, true);
    setLoadingReturn("servers");
    setMode("loading"); setNotice(`Loading ${TAB_LABELS[nextTab]} from ${srv.name}…`);
    try {
      const client = new MediaServerClient(srv);
      const list = nextTab === "recent" ? await client.listAlbums("newest", ac.signal)
        : nextTab === "by-artist" ? await client.listAlbums("byArtist", ac.signal)
          : nextTab === "artists" ? await client.listArtists(ac.signal)
            : await client.listPlaylists(ac.signal);
      if (ac.signal.aborted) return;
      if (list.length > 0 && list.length <= 10_000) {
        pages.current.set(nextTab, { list, loadedAt: Date.now() });
      }
      show(list);
    } catch (e) {
      if (!ac.signal.aborted) requestFailed(e, "servers");
    }
  };

  const openCollection = async (col: RemoteCollection, parent: "browse" | "artist-albums" = "browse", index = selected) => {
    if (!activeServer) return;
    const ac = replaceRequest(ctrl);
    if (parent === "browse") setBrowseCursor(index);
    else setArtistCursor(index);
    setLoadingReturn(parent);
    setMode("loading"); setNotice(`Loading ${col.title}…`);
    try {
      const client = new MediaServerClient(activeServer);
      const list = await client.getCollectionTracks(col, ac.signal);
      if (ac.signal.aborted) return;
      setTracks(list); setTracksParent(parent); setHeading(col.title); setCursor(0); setMode("tracks");
      setNotice(`${list.length} tracks · Enter plays · A/P queues`);
    } catch (e) {
      if (!ac.signal.aborted) requestFailed(e, parent);
    }
  };

  const openArtist = async (artist: RemoteCollection, index = selected) => {
    if (!activeServer) return;
    const ac = replaceRequest(ctrl);
    setBrowseCursor(index);
    setLoadingReturn("browse");
    setMode("loading"); setNotice(`Loading albums for ${artist.title}…`);
    try {
      const client = new MediaServerClient(activeServer);
      const albums = await client.listArtistAlbums(artist.id, ac.signal);
      if (ac.signal.aborted) return;
      if (albums.length === 0) {
        await openCollection(artist, "browse", index);
        return;
      }
      setActiveArtist(artist); setArtistAlbums(albums); setCursor(0); setArtistCursor(0); setMode("artist-albums");
      setNotice(`${albums.length} albums for ${artist.title} · Enter opens tracks · esc artists`);
    } catch (e) {
      if (!ac.signal.aborted) requestFailed(e, "browse");
    }
  };

  const searchParent = activeArtist ? "artist-albums" : "browse";
  const runSearch = async (query: string) => {
    if (!activeServer) return;
    const ac = replaceRequest(ctrl);
    setLoadingReturn(searchParent);
    setMode("loading"); setNotice(`Searching ${activeServer.name}…`);
    try {
      const client = new MediaServerClient(activeServer);
      const found = await client.searchTracks(query, ac.signal);
      if (ac.signal.aborted) return;
      setTracks(found); setTracksParent(searchParent); setHeading(`Search: ${query}`); setCursor(0); setMode("tracks");
      setNotice(`${found.length} matching tracks`);
    } catch (e) {
      if (!ac.signal.aborted) requestFailed(e, searchParent);
    }
  };

  const connectServer = async (secret: string) => {
    const ac = replaceRequest(ctrl);
    setLoadingReturn("servers");
    setMode("loading"); setNotice("Connecting and verifying token (read-only)…");
    try {
      const cfg = await detectAndAuthServer({ url: draftUrl, username: draftUser, passwordOrApiKey: secret }, ac.signal);
      if (ac.signal.aborted) return;
      if (!mediaServers) throw Error("Server storage is unavailable.");
      mediaServers.upsert(cfg);
      setDraftUrl(""); setDraftUser("");
      setMode("servers");
      try {
        await mediaServers.flush();
        setNotice(`Added ${cfg.name} (${cfg.kind}) · token or API key stored locally (0600)`);
      } catch {
        setNotice("Connected for this session. Could not save server credentials.");
      }
    } catch (e) {
      if (!ac.signal.aborted) { setMode("servers"); setNotice(e instanceof Error ? e.message : "Connection failed."); }
    }
  };

  useInput((input, key) => {
    if (["add-url", "add-user", "add-secret", "search"].includes(mode)) {
      if (key.escape) setMode(mode === "search" ? searchParent : "servers");
      return;
    }
    if (mode === "loading") {
      if (key.escape) {
        if (loadingReturn === "servers") leaveServer();
        else { ctrl.current?.abort(); setMode(loadingReturn); }
        setNotice("Cancelled");
      }
      return;
    }
    if (key.escape) {
      if (mode === "tracks") {
        if (tracksParent === "artist-albums" && activeArtist) { setMode("artist-albums"); setCursor(artistCursor); }
        else { setMode("browse"); setCursor(browseCursor); }
        return;
      }
      if (mode === "artist-albums") { setMode("browse"); setActiveArtist(null); setCursor(browseCursor); return; }
      if (mode === "browse") { leaveServer(); return; }
    }
    if (mode === "servers" && input === "a") { setDraftUrl(""); setDraftUser(""); setMode("add-url"); setNotice(""); return; }
    if ((mode === "browse" || mode === "artist-albums") && input === "/") {
      if (mode === "browse") setBrowseCursor(selected);
      else setArtistCursor(selected);
      setMode("search"); setNotice(""); return;
    }
    if (mode === "browse" && input === "R" && activeServer) {
      void loadBrowse(activeServer, tab);
      return;
    }
    if (mode === "browse" && (input === "[" || input === "]") && activeServer) {
      const idx = SERVER_BROWSE_TABS.indexOf(tab);
      const next = SERVER_BROWSE_TABS[(idx + (input === "]" ? 1 : SERVER_BROWSE_TABS.length - 1)) % SERVER_BROWSE_TABS.length]!;
      void loadBrowse(activeServer, next, true);
      return;
    }
    if (key.upArrow) setCursor(Math.max(0, selected - 1));
    else if (key.downArrow) setCursor(Math.min(items.length - 1, selected + 1));
    else if (key.pageUp) setCursor(Math.max(0, selected - rows));
    else if (key.pageDown) setCursor(Math.min(items.length - 1, selected + rows));
    else if (mode === "servers") {
      const srv = servers[selected];
      if (!srv) return;
      if (key.return) void loadBrowse(srv, config.serverBrowseTab ?? "recent", false);
      else if ((input === "x" || input === "d") && mediaServers) {
        mediaServers.remove(srv.id);
        void mediaServers.flush().then(
          () => setNotice(`Removed ${srv.name}`),
          () => setNotice("Could not save removal. Server credentials may still be on disk."),
        );
      }
    } else if (mode === "browse") {
      const col = collections[selected];
      if (!col || !key.return) return;
      if (col.kind === "artist") void openArtist(col);
      else void openCollection(col, "browse");
    } else if (mode === "artist-albums") {
      const album = artistAlbums[selected];
      if (album && key.return) void openCollection(album, "artist-albums");
    } else if (mode === "tracks") {
      const track = tracks[selected];
      if (!track) return;
      if (key.return) { void playback.selectTrack(track, tracks); setNotice(`Streaming from ${activeServer?.name ?? "server"} · m Player`); }
      else if (input === "A" || input === "P") { playback.enqueue(track, input === "P"); setNotice(input === "P" ? "Queued next" : "Added to queue"); }
    }
  }, { isActive: focused });

  const formatCollection = (col: RemoteCollection) => {
    if (mode === "browse" && tab === "by-artist" && col.artist) {
      return `${cleanText(col.artist)} — ${cleanText(col.title)}${col.year ? ` (${col.year})` : ""}`;
    }
    return `${cleanText(col.title)}${col.subtitle ? ` · ${cleanText(col.subtitle)}` : ""}`;
  };
  const tabBar = SERVER_BROWSE_TABS.map(t => t === tab ? `[${TAB_LABELS[t]}]` : TAB_LABELS[t]).join(" · ");
  const posTag = items.length ? `${selected + 1}/${items.length} · ` : "";

  return <Box flexDirection="column" width={contentWidth}>
    <Text bold color={C.alt} wrap="truncate-end">
      Music Servers · {mode === "tracks" ? `${activeServer?.name} · ${cleanText(heading)}` : mode === "artist-albums" && activeArtist ? `${activeServer?.name} · ${cleanText(activeArtist.title)} · albums` : mode === "browse" && activeServer ? `${activeServer.name} (${activeServer.kind}) · ${tabBar}` : "Navidrome · Jellyfin · Subsonic (read-only)"}
    </Text>
    <Text color={C.muted} wrap="truncate-end">
      {mode === "servers" ? `a add server · enter browse (opens ${TAB_LABELS[config.serverBrowseTab ?? "recent"]}) · x remove` : mode === "browse" ? "[ ] switch view (saved) · R refresh · / search · enter open · esc servers" : mode === "artist-albums" ? "enter open album tracks · / search · esc back to artists" : "enter play · A/P queue · esc back"}
    </Text>
    {mode === "add-url" ? <>
      <Text color={C.accent}>Server URL (e.g. http://192.168.1.50:4533 or https://music.tailnet.ts.net):</Text>
      {focused ? <TextField key={mode} width={contentWidth - 1} placeholder="https://…" onSubmit={v => { setDraftUrl(v.trim()); setMode("add-user"); }} /> : null}
    </> : mode === "add-user" ? <>
      <Text color={C.accent}>Username for {draftUrl}:</Text>
      {focused ? <TextField key={mode} width={contentWidth - 1} placeholder="username" onSubmit={v => { setDraftUser(v.trim()); setMode("add-secret"); }} /> : null}
    </> : mode === "add-secret" ? <>
      <Text color={C.accent}>Password or API key (tokens and API keys are saved locally in a 0600 file):</Text>
      {focused ? <TextField key={mode} width={contentWidth - 1} mask placeholder="password or API key" onSubmit={v => void connectServer(v)} /> : null}
    </> : mode === "search" ? <>
      <Text color={C.accent}>Search {activeServer?.name}:</Text>
      {focused ? <TextField key={mode} width={contentWidth - 1} placeholder="Song, artist or album…" onSubmit={v => void runSearch(v)} /> : null}
    </> : mode === "loading" ? <Text color={C.accent}>{notice}</Text>
      : mode === "servers" ? (servers.length ? servers.slice(start, start + rows).map((srv, i) => (
        <MouseRow key={srv.id} active={focused} width={contentWidth} onClick={() => { setCursor(start + i); void loadBrowse(srv, config.serverBrowseTab ?? "recent", false); }}>
          <Text wrap="truncate-end" color={selected === start + i ? C.selectedText : C.text} backgroundColor={selected === start + i ? C.selection : undefined}>
            {selected === start + i ? "› " : "  "}[{srv.kind}] {cleanText(srv.name)} · {srv.url}
          </Text>
        </MouseRow>
      )) : <Text color={C.muted}>No music servers configured. Press a to connect Navidrome, Jellyfin or Subsonic.</Text>)
      : mode === "browse" ? (collections.length ? collections.slice(start, start + rows).map((col, i) => (
        <MouseRow key={col.id} active={focused} width={contentWidth} onClick={() => { setCursor(start + i); if (col.kind === "artist") void openArtist(col, start + i); else void openCollection(col, "browse", start + i); }}>
          <Text wrap="truncate-end" color={selected === start + i ? C.selectedText : C.text} backgroundColor={selected === start + i ? C.selection : undefined}>
            {selected === start + i ? "› " : "  "}{formatCollection(col)}
          </Text>
        </MouseRow>
      )) : <Text color={C.muted}>No items found on this view.</Text>)
      : mode === "artist-albums" ? (artistAlbums.length ? artistAlbums.slice(start, start + rows).map((alb, i) => (
        <MouseRow key={alb.id} active={focused} width={contentWidth} onClick={() => { setCursor(start + i); void openCollection(alb, "artist-albums", start + i); }}>
          <Text wrap="truncate-end" color={selected === start + i ? C.selectedText : C.text} backgroundColor={selected === start + i ? C.selection : undefined}>
            {selected === start + i ? "› " : "  "}{cleanText(alb.title)}{alb.subtitle ? ` · ${cleanText(alb.subtitle)}` : ""}
          </Text>
        </MouseRow>
      )) : <Text color={C.muted}>No albums found for this artist.</Text>)
      : (tracks.length ? tracks.slice(start, start + rows).map((t, i) => (
        <MouseRow key={t.id} active={focused} width={contentWidth} onClick={() => { setCursor(start + i); void playback.selectTrack(t, tracks); }}>
          <Text wrap="truncate-end" color={selected === start + i ? C.selectedText : C.text} backgroundColor={selected === start + i ? C.selection : undefined}>
            {selected === start + i ? "› " : "  "}{cleanText(t.title)}{t.artist ? ` · ${cleanText(t.artist)}` : ""}{t.durationSec ? ` · ${formatDuration(t.durationSec)}` : ""}
          </Text>
        </MouseRow>
      )) : <Text color={C.muted}>No tracks returned.</Text>)}
    <Text color={notice ? C.alt : C.muted} wrap="truncate-end">{posTag}{notice || "Read-only remote browsing and streaming into your shared queue."}</Text>
  </Box>;
}
