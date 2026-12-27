import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { paths } from "../config/paths";
import { cleanText } from "../util/format";
import { isHttpUrl, type ResolvedMedia, type StreamTrack } from "../player/media";

const MAX_SERVERS = 20;
export const mediaServersFile = path.join(paths.config, "media-servers.json");

export type MediaServerKind = "subsonic" | "jellyfin";

export interface MediaServerConfig {
  id: string;
  name: string;
  kind: MediaServerKind;
  /** Base HTTP(S) URL without trailing slash, no embedded userinfo. */
  url: string;
  username: string;
  /** Subsonic salted MD5 token OR Jellyfin access token / API key. Stored 0600, never plaintext password. */
  token: string;
  /** Subsonic token salt (unused for Jellyfin). */
  salt?: string;
  /** Jellyfin userId (unused for Subsonic). */
  userId?: string;
}

export type ServerAlbumSort = "newest" | "byArtist" | "byName";

export interface RemoteCollection {
  id: string;
  kind: "artist" | "album" | "playlist";
  title: string;
  artist?: string;
  year?: number;
  subtitle?: string;
}

export function normaliseServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!isHttpUrl(trimmed)) throw Error("Use a valid http:// or https:// server URL (without username/password in URL).");
  return trimmed;
}

export function subsonicAuthParams(server: MediaServerConfig): URLSearchParams {
  const p = new URLSearchParams();
  p.set("u", server.username);
  if (server.salt) {
    p.set("t", server.token);
    p.set("s", server.salt);
  } else {
    p.set("t", server.token);
  }
  p.set("v", "1.16.1");
  p.set("c", "JukeboxCli");
  p.set("f", "json");
  return p;
}

export function jellyfinHeaders(server: MediaServerConfig): Record<string, string> {
  return {
    Accept: "application/json",
    "X-Emby-Token": server.token,
    "X-Emby-Authorization": `MediaBrowser Client="JukeboxCli", Device="Terminal", DeviceId="jukeboxcli-${server.id}", Version="2.0"`,
  };
}

/**
 * Build a credential-free StreamTrack for a remote server item.
 * Auth tokens NEVER enter streamUrl, session.json or history.json.
 */
export function remoteItemToTrack(
  server: MediaServerConfig,
  item: { id: string; title: string; artist?: string; album?: string; durationSec?: number },
): StreamTrack {
  const safeId = encodeURIComponent(item.id);
  const safeServer = encodeURIComponent(server.id);
  return {
    kind: "stream",
    id: `stream:server:${safeServer}:${safeId}`,
    source: "link",
    sourceTrackId: `${safeServer}:${safeId}`,
    title: cleanText(item.title).slice(0, 220) || "Untitled",
    artist: item.artist ? cleanText(item.artist).slice(0, 160) : server.name,
    album: item.album ? cleanText(item.album).slice(0, 160) : undefined,
    durationSec: typeof item.durationSec === "number" && Number.isFinite(item.durationSec) && item.durationSec > 0 ? Math.round(item.durationSec) : undefined,
    streamUrl: `${server.url}/jukebox-remote/${safeServer}/${safeId}`,
    streamType: "extractor",
    isLive: false,
    addedAt: new Date().toISOString(),
  };
}

export function parseRemoteTrackId(trackId: string): { serverId: string; itemId: string } | null {
  if (!trackId.startsWith("stream:server:")) return null;
  const rest = trackId.slice("stream:server:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  try {
    return { serverId: decodeURIComponent(rest.slice(0, sep)), itemId: decodeURIComponent(rest.slice(sep + 1)) };
  } catch {
    return null;
  }
}

/** Build ephemeral authenticated media parameters strictly in memory for mpv. */
export function resolveServerMedia(server: MediaServerConfig, itemId: string): ResolvedMedia {
  if (server.kind === "subsonic") {
    const params = subsonicAuthParams(server);
    params.set("id", itemId);
    return {
      url: `${server.url}/rest/stream.view?${params.toString()}`,
      expiresAt: Date.now() + 10 * 60_000,
    };
  }
  const params = new URLSearchParams({ static: "true", audioCodec: "copy" });
  return {
    url: `${server.url}/Audio/${encodeURIComponent(itemId)}/stream?${params.toString()}`,
    headers: { "X-Emby-Token": server.token },
    expiresAt: Date.now() + 10 * 60_000,
  };
}

/** Auto-detect Navidrome/Subsonic or Jellyfin and exchange password into a non-plaintext token. */
export async function detectAndAuthServer(
  input: { name?: string; url: string; username: string; passwordOrApiKey: string; kind?: MediaServerKind },
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<MediaServerConfig> {
  const baseUrl = normaliseServerUrl(input.url);
  const id = `srv_${createHash("sha256").update(`${baseUrl}|${input.username}`).digest("hex").slice(0, 12)}`;
  const timeout = () => AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);

  // 1. Try Jellyfin if explicit or /System/Info/Public responds with ProductName/ServerName
  if (input.kind !== "subsonic") {
    try {
      const pub = await fetcher(`${baseUrl}/System/Info/Public`, { signal: timeout(), credentials: "omit", headers: { Accept: "application/json" } });
      if (pub.ok) {
        const info = await pub.json() as Record<string, unknown>;
        if (typeof info.ServerName === "string" || typeof info.ProductName === "string") {
          const auth = await fetcher(`${baseUrl}/Users/AuthenticateByName`, {
            method: "POST",
            signal: timeout(),
            credentials: "omit",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              "X-Emby-Authorization": `MediaBrowser Client="JukeboxCli", Device="Terminal", DeviceId="jukeboxcli-${id}", Version="2.0"`,
            },
            body: JSON.stringify({ Username: input.username, Pw: input.passwordOrApiKey }),
          });
          if (auth.ok) {
            const body = await auth.json() as { AccessToken?: string; User?: { Id?: string } };
            if (typeof body.AccessToken === "string" && body.AccessToken) {
              return {
                id,
                name: cleanText(input.name || String(info.ServerName ?? "Jellyfin")).slice(0, 80),
                kind: "jellyfin",
                url: baseUrl,
                username: input.username.trim(),
                token: body.AccessToken,
                ...(body.User?.Id ? { userId: body.User.Id } : {}),
              };
            }
          }
          // Fall back to treating secret as a Jellyfin API key
          const verify = await fetcher(`${baseUrl}/Users`, {
            signal: timeout(),
            credentials: "omit",
            headers: { Accept: "application/json", "X-Emby-Token": input.passwordOrApiKey },
          });
          if (verify.ok) {
            const users = await verify.json() as { Id?: string; Name?: string }[];
            const match = Array.isArray(users) ? users.find(u => u.Name?.toLowerCase() === input.username.trim().toLowerCase()) ?? users[0] : undefined;
            return {
              id,
              name: cleanText(input.name || String(info.ServerName ?? "Jellyfin")).slice(0, 80),
              kind: "jellyfin",
              url: baseUrl,
              username: input.username.trim(),
              token: input.passwordOrApiKey,
              ...(match?.Id ? { userId: match.Id } : {}),
            };
          }
          if (input.kind === "jellyfin") throw Error("Jellyfin authentication failed. Check username and password or API key.");
        }
      }
    } catch (e) {
      if (input.kind === "jellyfin") throw e;
    }
  }

  // 2. Try Subsonic / Navidrome / Gonic / Airsonic with salted MD5 token
  const salt = randomBytes(8).toString("hex");
  const token = createHash("md5").update(input.passwordOrApiKey + salt).digest("hex");
  const candidate: MediaServerConfig = {
    id,
    name: cleanText(input.name || new URL(baseUrl).hostname).slice(0, 80),
    kind: "subsonic",
    url: baseUrl,
    username: input.username.trim(),
    token,
    salt,
  };
  const ping = await fetcher(`${baseUrl}/rest/ping.view?${subsonicAuthParams(candidate).toString()}`, {
    signal: timeout(),
    credentials: "omit",
    headers: { Accept: "application/json" },
  });
  if (!ping.ok) throw Error(`Could not connect to server (HTTP ${ping.status}).`);
  const data = await ping.json() as { "subsonic-response"?: { status?: string; error?: { message?: string } } };
  if (data["subsonic-response"]?.status !== "ok") {
    throw Error(data["subsonic-response"]?.error?.message || "Subsonic/Navidrome authentication failed.");
  }
  return candidate;
}

export class ServerAccessError extends Error {}

export class MediaServerClient {
  constructor(private readonly server: MediaServerConfig, private readonly fetcher: typeof fetch = fetch) {}

  private async getJson(url: string, signal?: AbortSignal, headers?: Record<string, string>): Promise<any> {
    const res = await this.fetcher(url, {
      signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(signal ? [signal] : [])]),
      credentials: "omit",
      headers: { Accept: "application/json", ...headers },
    });
    if (res.status === 401 || res.status === 403) {
      throw new ServerAccessError(`Server denied access (HTTP ${res.status}).`);
    }
    if (!res.ok) throw Error(`Server request failed (HTTP ${res.status}).`);
    const data = await res.json() as { "subsonic-response"?: { status?: string; error?: unknown } };
    // Navidrome/Subsonic can return an error in a successful HTTP response.
    // Do not cache these pages or display the server's raw error message.
    const reply = data?.["subsonic-response"];
    if (this.server.kind === "subsonic" && (reply?.status === "failed" || reply?.error)) {
      throw new ServerAccessError("Subsonic server rejected the request.");
    }
    return data;
  }

  private subsonicUrl(endpoint: string, extra: Record<string, string> = {}): string {
    const params = subsonicAuthParams(this.server);
    for (const [k, v] of Object.entries(extra)) params.set(k, v);
    return `${this.server.url}/rest/${endpoint}.view?${params.toString()}`;
  }

  async listAlbums(sort: ServerAlbumSort = "newest", signal?: AbortSignal): Promise<RemoteCollection[]> {
    if (this.server.kind === "subsonic") {
      const type = sort === "byArtist" ? "alphabeticalByArtist" : sort === "byName" ? "alphabeticalByName" : "newest";
      const size = sort === "newest" ? "100" : "500";
      const data = await this.getJson(this.subsonicUrl("getAlbumList2", { type, size }), signal);
      const list = data?.["subsonic-response"]?.albumList2?.album ?? [];
      return (Array.isArray(list) ? list : []).map((a: any) => {
        const artist = a.artist ? cleanText(String(a.artist)) : undefined;
        const year = Number(a.year) > 0 ? Number(a.year) : undefined;
        return {
          id: String(a.id),
          kind: "album" as const,
          title: cleanText(String(a.name ?? a.title ?? "Album")),
          ...(artist ? { artist } : {}),
          ...(year ? { year } : {}),
          subtitle: [artist, year].filter(Boolean).join(" · "),
        };
      });
    }
    const uid = this.server.userId ? `/Users/${encodeURIComponent(this.server.userId)}` : "";
    const qs = sort === "byArtist"
      ? "IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=AlbumArtist,SortName&SortOrder=Ascending&Limit=500"
      : sort === "byName"
        ? "IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=SortName&SortOrder=Ascending&Limit=500"
        : "IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=DateCreated&SortOrder=Descending&Limit=100";
    const data = await this.getJson(`${this.server.url}${uid}/Items?${qs}`, signal, jellyfinHeaders(this.server));
    const items = Array.isArray(data?.Items) ? data.Items : [];
    return items.map((a: any) => {
      const artist = a.AlbumArtist ? cleanText(String(a.AlbumArtist)) : undefined;
      const year = Number(a.ProductionYear) > 0 ? Number(a.ProductionYear) : undefined;
      return {
        id: String(a.Id),
        kind: "album" as const,
        title: cleanText(String(a.Name ?? "Album")),
        ...(artist ? { artist } : {}),
        ...(year ? { year } : {}),
        subtitle: [artist, year].filter(Boolean).join(" · "),
      };
    });
  }

  async listRecentAlbums(signal?: AbortSignal): Promise<RemoteCollection[]> {
    return this.listAlbums("newest", signal);
  }

  async listArtists(signal?: AbortSignal): Promise<RemoteCollection[]> {
    if (this.server.kind === "subsonic") {
      const data = await this.getJson(this.subsonicUrl("getArtists"), signal);
      const indexes = data?.["subsonic-response"]?.artists?.index ?? [];
      const out: RemoteCollection[] = [];
      for (const group of Array.isArray(indexes) ? indexes : []) {
        for (const a of Array.isArray(group?.artist) ? group.artist : []) {
          out.push({ id: String(a.id), kind: "artist", title: cleanText(String(a.name ?? "Artist")), subtitle: a.albumCount ? `${a.albumCount} albums` : undefined });
        }
      }
      return out.slice(0, 10_000);
    }
    const data = await this.getJson(`${this.server.url}/Artists/AlbumArtists?Limit=2000&SortBy=SortName`, signal, jellyfinHeaders(this.server));
    const items = Array.isArray(data?.Items) ? data.Items : [];
    return items.map((a: any) => ({ id: String(a.Id), kind: "artist" as const, title: cleanText(String(a.Name ?? "Artist")) }));
  }

  async listArtistAlbums(artistId: string, signal?: AbortSignal): Promise<RemoteCollection[]> {
    if (this.server.kind === "subsonic") {
      const data = await this.getJson(this.subsonicUrl("getArtist", { id: artistId }), signal);
      const artistName = data?.["subsonic-response"]?.artist?.name ? cleanText(String(data["subsonic-response"].artist.name)) : undefined;
      const albums = data?.["subsonic-response"]?.artist?.album ?? [];
      return (Array.isArray(albums) ? albums : []).map((a: any) => {
        const year = Number(a.year) > 0 ? Number(a.year) : undefined;
        const songs = Number(a.songCount) > 0 ? `${Number(a.songCount)} tracks` : undefined;
        return {
          id: String(a.id),
          kind: "album" as const,
          title: cleanText(String(a.name ?? a.title ?? "Album")),
          ...(artistName ? { artist: artistName } : {}),
          ...(year ? { year } : {}),
          subtitle: [year, songs].filter(Boolean).join(" · ") || undefined,
        };
      });
    }
    const uid = this.server.userId ? `/Users/${encodeURIComponent(this.server.userId)}` : "";
    const fetchBy = async (param: "AlbumArtistIds" | "ArtistIds") => {
      const data = await this.getJson(`${this.server.url}${uid}/Items?${param}=${encodeURIComponent(artistId)}&IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=ProductionYear,SortName&SortOrder=Ascending&Limit=200`, signal, jellyfinHeaders(this.server));
      return Array.isArray(data?.Items) ? data.Items : [];
    };
    let items = await fetchBy("AlbumArtistIds");
    if (!items.length) items = await fetchBy("ArtistIds");
    return items.map((a: any) => {
      const artist = a.AlbumArtist ? cleanText(String(a.AlbumArtist)) : undefined;
      const year = Number(a.ProductionYear) > 0 ? Number(a.ProductionYear) : undefined;
      return {
        id: String(a.Id),
        kind: "album" as const,
        title: cleanText(String(a.Name ?? "Album")),
        ...(artist ? { artist } : {}),
        ...(year ? { year } : {}),
        subtitle: [year, artist].filter(Boolean).join(" · ") || undefined,
      };
    });
  }

  async listPlaylists(signal?: AbortSignal): Promise<RemoteCollection[]> {
    if (this.server.kind === "subsonic") {
      const data = await this.getJson(this.subsonicUrl("getPlaylists"), signal);
      const list = data?.["subsonic-response"]?.playlists?.playlist ?? [];
      return (Array.isArray(list) ? list : []).map((p: any) => ({
        id: String(p.id), kind: "playlist" as const, title: cleanText(String(p.name ?? "Playlist")),
        subtitle: p.songCount ? `${p.songCount} tracks` : undefined,
      }));
    }
    const uid = this.server.userId ? `/Users/${encodeURIComponent(this.server.userId)}` : "";
    const data = await this.getJson(`${this.server.url}${uid}/Items?IncludeItemTypes=Playlist&Recursive=true&Limit=100`, signal, jellyfinHeaders(this.server));
    const items = Array.isArray(data?.Items) ? data.Items : [];
    return items.map((p: any) => ({ id: String(p.Id), kind: "playlist" as const, title: cleanText(String(p.Name ?? "Playlist")) }));
  }

  async getCollectionTracks(col: RemoteCollection, signal?: AbortSignal): Promise<StreamTrack[]> {
    if (this.server.kind === "subsonic") {
      if (col.kind === "album") {
        const data = await this.getJson(this.subsonicUrl("getAlbum", { id: col.id }), signal);
        const songs = data?.["subsonic-response"]?.album?.song ?? [];
        return (Array.isArray(songs) ? songs : []).map((s: any) => remoteItemToTrack(this.server, { id: String(s.id), title: String(s.title), artist: s.artist, album: s.album, durationSec: Number(s.duration) || undefined }));
      }
      if (col.kind === "playlist") {
        const data = await this.getJson(this.subsonicUrl("getPlaylist", { id: col.id }), signal);
        const songs = data?.["subsonic-response"]?.playlist?.entry ?? [];
        return (Array.isArray(songs) ? songs : []).map((s: any) => remoteItemToTrack(this.server, { id: String(s.id), title: String(s.title), artist: s.artist, album: s.album, durationSec: Number(s.duration) || undefined }));
      }
      const data = await this.getJson(this.subsonicUrl("getArtist", { id: col.id }), signal);
      const albums = data?.["subsonic-response"]?.artist?.album ?? [];
      const tracks: StreamTrack[] = [];
      for (const a of (Array.isArray(albums) ? albums : []).slice(0, 6)) {
        const sub = await this.getCollectionTracks({ id: String(a.id), kind: "album", title: String(a.name ?? "") }, signal);
        tracks.push(...sub);
      }
      return tracks;
    }
    const uid = this.server.userId ? `/Users/${encodeURIComponent(this.server.userId)}` : "";
    const qs = col.kind === "album"
      ? `ParentId=${encodeURIComponent(col.id)}&IncludeItemTypes=Audio&SortBy=ParentIndexNumber,IndexNumber`
      : col.kind === "playlist"
        ? `ParentId=${encodeURIComponent(col.id)}&IncludeItemTypes=Audio`
        : `ArtistIds=${encodeURIComponent(col.id)}&IncludeItemTypes=Audio&Recursive=true&Limit=100`;
    const data = await this.getJson(`${this.server.url}${uid}/Items?${qs}`, signal, jellyfinHeaders(this.server));
    const items = Array.isArray(data?.Items) ? data.Items : [];
    return items.map((s: any) => remoteItemToTrack(this.server, {
      id: String(s.Id),
      title: String(s.Name ?? "Untitled"),
      artist: Array.isArray(s.Artists) ? s.Artists.join(", ") : s.AlbumArtist,
      album: s.Album,
      durationSec: typeof s.RunTimeTicks === "number" ? Math.round(s.RunTimeTicks / 10_000_000) : undefined,
    }));
  }

  async searchTracks(query: string, signal?: AbortSignal): Promise<StreamTrack[]> {
    const q = query.trim();
    if (!q) return [];
    if (this.server.kind === "subsonic") {
      const data = await this.getJson(this.subsonicUrl("search3", { query: q, songCount: "40", albumCount: "0", artistCount: "0" }), signal);
      const songs = data?.["subsonic-response"]?.searchResult3?.song ?? [];
      return (Array.isArray(songs) ? songs : []).map((s: any) => remoteItemToTrack(this.server, { id: String(s.id), title: String(s.title), artist: s.artist, album: s.album, durationSec: Number(s.duration) || undefined }));
    }
    const uid = this.server.userId ? `/Users/${encodeURIComponent(this.server.userId)}` : "";
    const data = await this.getJson(`${this.server.url}${uid}/Items?SearchTerm=${encodeURIComponent(q)}&IncludeItemTypes=Audio&Recursive=true&Limit=40`, signal, jellyfinHeaders(this.server));
    const items = Array.isArray(data?.Items) ? data.Items : [];
    return items.map((s: any) => remoteItemToTrack(this.server, {
      id: String(s.Id),
      title: String(s.Name ?? "Untitled"),
      artist: Array.isArray(s.Artists) ? s.Artists.join(", ") : s.AlbumArtist,
      album: s.Album,
      durationSec: typeof s.RunTimeTicks === "number" ? Math.round(s.RunTimeTicks / 10_000_000) : undefined,
    }));
  }
}

export class MediaServerStore {
  private servers: MediaServerConfig[] = [];
  private chain: Promise<void> = Promise.resolve();
  private version = 0;
  private listeners = new Set<() => void>();

  private constructor(servers: MediaServerConfig[], private file?: string) { this.servers = servers; }

  static empty(): MediaServerStore { return new MediaServerStore([]); }

  static async load(file = mediaServersFile): Promise<MediaServerStore> {
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"));
      if (parsed?.version === 1 && Array.isArray(parsed.servers)) {
        const servers: MediaServerConfig[] = parsed.servers.slice(0, MAX_SERVERS).flatMap((raw: any) => {
          if (!raw || typeof raw.id !== "string" || !isHttpUrl(raw.url) || typeof raw.token !== "string" || !raw.token) return [];
          const kind: MediaServerKind = raw.kind === "jellyfin" ? "jellyfin" : "subsonic";
          return [{
            id: raw.id,
            name: cleanText(String(raw.name ?? "Server")).slice(0, 80),
            kind,
            url: raw.url.replace(/\/+$/, ""),
            username: typeof raw.username === "string" ? raw.username : "",
            token: raw.token,
            ...(typeof raw.salt === "string" ? { salt: raw.salt } : {}),
            ...(typeof raw.userId === "string" ? { userId: raw.userId } : {}),
          }];
        });
        return new MediaServerStore(servers, file);
      }
    } catch { /* fresh */ }
    return new MediaServerStore([], file);
  }

  getVersion(): number { return this.version; }
  onChange(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private notify(): void { this.version++; for (const fn of this.listeners) fn(); }

  all(): MediaServerConfig[] { return [...this.servers]; }
  get(id: string): MediaServerConfig | undefined { return this.servers.find(s => s.id === id); }

  upsert(server: MediaServerConfig): void {
    this.servers = [server, ...this.servers.filter(s => s.id !== server.id)].slice(0, MAX_SERVERS);
    this.notify();
    void this.persist();
  }

  remove(id: string): void {
    const next = this.servers.filter(s => s.id !== id);
    if (next.length === this.servers.length) return;
    this.servers = next;
    this.notify();
    void this.persist();
  }

  private persist(): Promise<void> {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    this.chain = this.chain.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ version: 1, servers: this.servers }, null, 2), { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, file);
    }).catch(() => {});
    return this.chain;
  }

  async flush(): Promise<void> { await this.chain; }
}
