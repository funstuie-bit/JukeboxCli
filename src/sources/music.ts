import { isHttpUrl, type StreamTrack } from "../player/media";
import { AsyncLocalStorage } from "node:async_hooks";
import type { QueueLoader } from "../player/continuation";

// Per-request cancellation without a shared mutable signal across UI consumers.
const requestSignal = new AsyncLocalStorage<AbortSignal>();
function cancellable<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  return signal ? requestSignal.run(signal, task) : task();
}

export type MusicFilter = "song" | "video" | "album" | "artist" | "playlist";
export interface MusicResult {
  id: string;
  kind: MusicFilter;
  title: string;
  subtitle?: string;
  published?: string;
  views?: string;
  track?: StreamTrack;
}
export interface MusicPage {
  title: string;
  items: MusicResult[];
  more?: (signal?: AbortSignal) => Promise<MusicPage>;
}
export function queueLoader(page: MusicPage): QueueLoader | undefined {
  const more = page.more;
  return more ? async signal => {
    const next = await more(signal);
    return { tracks: next.items.flatMap(item => item.track ? [item.track] : []), more: queueLoader(next) };
  } : undefined;
}
/** Share one provider continuation result between browsing and queue consumers. */
function sharedMore(task: () => Promise<MusicPage>): MusicPage["more"] {
  let cached: Promise<MusicPage> | undefined;
  return signal => {
    signal?.throwIfAborted();
    cached ??= task().catch(error => { cached = undefined; throw error; });
    return cached;
  };
}

/** Thin data boundary, independent of YouTube.js parser classes in UI/tests. */
export function musicResult(raw: any, fallback: MusicFilter = "song"): MusicResult | null {
  if (!raw || typeof raw !== "object") return null;
  const kind = raw.item_type ?? fallback;
  if (!["song", "video", "album", "artist", "playlist"].includes(kind)) return null;
  const id = raw.id ?? raw.endpoint?.payload?.browseId ?? raw.endpoint?.payload?.videoId;
  const title = raw.title?.toString() ?? raw.name;
  if (typeof id !== "string" || !title || title === "[object Object]") return null;
  const artist = raw.artists?.map((a: any) => a.name).join(", ") ?? raw.author?.name;
  const result: MusicResult = { id, kind, title, subtitle: artist ?? raw.subtitle?.toString() };
  if (kind === "song" || kind === "video") {
    const candidates = raw.thumbnails ?? raw.thumbnail?.contents ?? [];
    const thumbnail = [...candidates].filter((t: any) => isHttpUrl(t.url))
      .sort((a: any, b: any) => (b.width ?? 0) * (b.height ?? 1) - (a.width ?? 0) * (a.height ?? 1))[0]?.url;
    result.track = { kind: "stream", id: `stream:youtube:${id}`, source: "youtube", sourceTrackId: id,
      title, artist, album: raw.album?.name, durationSec: raw.duration?.seconds,
      streamUrl: `https://music.youtube.com/watch?v=${encodeURIComponent(id)}`,
      thumbnailUrl: isHttpUrl(thumbnail) ? thumbnail : undefined, addedAt: new Date().toISOString() };
  }
  return result;
}

let client: Promise<import("youtubei.js").Innertube> | undefined;
async function youtubeClient() {
  client ??= (async () => {
    const { Innertube, Log } = await import("youtubei.js");
    Log.setLevel(Log.Level.ERROR);
    return Innertube.create({ retrieve_player: false, lang: "en", location: "US",
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.any([
        AbortSignal.timeout(20_000), ...(init?.signal ? [init.signal] : []),
        ...(requestSignal.getStore() ? [requestSignal.getStore()!] : []),
      ]) }) });
  })().catch(e => { client = undefined; throw e; });
  return await client;
}
async function musicClient() { return (await youtubeClient()).music; }
function rows(items: readonly unknown[] | undefined, kind: MusicFilter): MusicResult[] {
  return (items ?? []).map(item => musicResult(item, kind)).filter((x): x is MusicResult => x !== null);
}
export function searchPage(page: any, kind: MusicFilter, title: string): MusicPage {
  // First page is a shelf array; continuations wrap a single shelf.
  const contents = Array.isArray(page.contents) ? page.contents : page.contents ? [page.contents] : [];
  const items = contents.flatMap((shelf: any) => shelf.contents ?? [shelf]);
  return { title, items: rows(items, kind),
    more: page.has_continuation ? signal => cancellable(signal, async () => searchPage(await page.getContinuation(), kind, title)) : undefined };
}
export async function searchMusic(query: string, kind: MusicFilter, signal?: AbortSignal): Promise<MusicPage> {
  const clean = query.trim();
  if (!clean) return { title: "Search YouTube Music", items: [] };
  // Shared client setup is bounded independently; cancelling one search must
  // not cancel another consumer's client initialisation.
  const music = await musicClient();
  return cancellable(signal, async () => searchPage(await music.search(clean, { type: kind }), kind, clean));
}
function playlistPage(page: any, title: string): MusicPage {
  return { title, items: rows(page.items ?? page.contents, "song"),
    more: page.has_continuation ? sharedMore(async () => playlistPage(await page.getContinuation(), title)) : undefined };
}
export async function browseMusic(item: MusicResult): Promise<MusicPage> {
  const music = await musicClient();
  if (item.kind === "album") return playlistPage(await music.getAlbum(item.id), item.title);
  if (item.kind === "playlist") return playlistPage(await music.getPlaylist(item.id), item.title);
  if (item.kind === "artist") {
    const artist = await music.getArtist(item.id);
    return { title: item.title, items: rows(artist.sections.flatMap(s => s.contents), "song") };
  }
  return { title: item.title, items: [item] };
}

/** Ordinary YouTube video search, distinct from the YouTube Music catalogue. */
export function youtubeVideoResult(raw: any): MusicResult | null {
  if (!raw || typeof raw !== "object" || (raw.type && raw.type !== "Video")) return null;
  const id = raw.video_id ?? raw.id;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{11}$/.test(id)) return null;
  const item = musicResult({ ...raw, id, duration: raw.duration, item_type: "video" }, "video");
  if (!item?.track) return null;
  item.track.streamUrl = `https://www.youtube.com/watch?v=${id}`;
  item.track.isLive = raw.is_live === true;
  const published = raw.published?.toString();
  const views = raw.short_view_count?.toString() ?? raw.view_count?.toString();
  item.published = typeof published === "string" && published !== "[object Object]" ? published.slice(0, 80) : undefined;
  item.views = typeof views === "string" && views !== "[object Object]" ? views.slice(0, 80) : undefined;
  item.subtitle = [item.track.artist, item.track.isLive ? "LIVE" : raw.duration?.text, published, views]
    .filter(value => typeof value === "string" && value && value !== "[object Object]").join(" · ");
  return item;
}
export function youtubeVideoPage(page: any, title: string): MusicPage {
  return { title, items: (page.videos ?? []).map(youtubeVideoResult).filter((item: MusicResult | null): item is MusicResult => item !== null),
    more: page.has_continuation ? signal => cancellable(signal, async () => youtubeVideoPage(await page.getContinuation(), title)) : undefined };
}
export async function searchYouTubeVideos(query: string, signal?: AbortSignal): Promise<MusicPage> {
  const clean = query.trim();
  if (!clean) return { title: "Search YouTube Videos", items: [] };
  signal?.throwIfAborted();
  const youtube = await youtubeClient();
  return cancellable(signal, async () => youtubeVideoPage(await youtube.search(clean, { type: "video" }), clean));
}

export const QUICK_MUSIC_MOODS = [
  "Relax",
  "Focus",
  "Workout",
  "Energise",
  "Commute",
  "Feel Good",
  "Chill",
  "Sleep",
] as const;

/** Normalise a youtubei.js getUpNext playlist panel into StreamTracks for Song Radio / Autoplay. */
export function radioTracksFromPanel(panel: any, seedVideoId?: string): StreamTrack[] {
  const rawItems: unknown[] = Array.isArray(panel?.contents) ? panel.contents : Array.isArray(panel?.items) ? panel.items : [];
  const seen = new Set<string>(seedVideoId ? [seedVideoId] : []);
  const out: StreamTrack[] = [];
  for (const raw of rawItems) {
    if (out.length >= 25) break;
    if (!raw || typeof raw !== "object") continue;
    const r = raw as any;
    const id = r.video_id ?? r.id ?? r.endpoint?.payload?.videoId;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
    const title = r.title?.toString?.() ?? r.name;
    if (typeof title !== "string" || !title || title === "[object Object]") continue;
    seen.add(id);
    const artist = r.artists?.map((a: any) => a.name).join(", ") ?? r.author?.name ?? r.byline?.toString?.();
    const candidates = r.thumbnail ?? r.thumbnails ?? r.thumbnail?.contents ?? [];
    const thumbs = Array.isArray(candidates) ? candidates : [];
    const thumb = [...thumbs].filter((t: any) => isHttpUrl(t?.url))
      .sort((a: any, b: any) => (b.width ?? 0) * (b.height ?? 1) - (a.width ?? 0) * (a.height ?? 1))[0]?.url;
    out.push({
      kind: "stream",
      id: `stream:youtube:${id}`,
      source: "youtube",
      sourceTrackId: id,
      title,
      artist: typeof artist === "string" && artist !== "[object Object]" ? artist : undefined,
      durationSec: typeof r.duration?.seconds === "number" ? r.duration.seconds : undefined,
      streamUrl: `https://music.youtube.com/watch?v=${encodeURIComponent(id)}`,
      thumbnailUrl: isHttpUrl(thumb) ? thumb : undefined,
      addedAt: new Date().toISOString(),
    });
  }
  return out;
}

/** Signed-out YouTube Music song radio via Up Next automix. */
export async function fetchSongRadio(videoId: string, signal?: AbortSignal): Promise<StreamTrack[]> {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return [];
  const music = await musicClient();
  return cancellable(signal, async () => radioTracksFromPanel(await music.getUpNext(videoId, true), videoId));
}

/** Signed-out YouTube Music Quick Picks / Home feed (never called on startup). */
export async function fetchMusicQuickPicks(signal?: AbortSignal): Promise<MusicPage> {
  const music = await musicClient();
  return cancellable(signal, async () => {
    const feed = await music.getHomeFeed();
    const sections: any[] = Array.isArray((feed as any)?.sections) ? (feed as any).sections : [];
    const items: MusicResult[] = [];
    const seen = new Set<string>();
    for (const section of sections.slice(0, 6)) {
      const contents: unknown[] = Array.isArray(section?.contents) ? section.contents : [];
      for (const raw of contents) {
        const res = musicResult(raw, "song");
        if (res && !seen.has(res.id)) {
          seen.add(res.id);
          items.push(res);
          if (items.length >= 40) break;
        }
      }
      if (items.length >= 40) break;
    }
    return { title: "Quick Picks · signed out", items };
  });
}

/** Normalise search suggestion lists from YouTube or YouTube Music. */
export function parseSearchSuggestions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    const clean = value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 120);
    if (clean && !seen.has(clean.toLowerCase()) && out.length < 6) {
      seen.add(clean.toLowerCase());
      out.push(clean);
    }
  };
  for (const item of raw) {
    if (typeof item === "string") push(item);
    else if (item && typeof item === "object") {
      const r = item as any;
      if (Array.isArray(r.contents)) {
        for (const sub of r.contents) push(sub?.suggestion?.toString?.() ?? sub?.title?.toString?.() ?? sub?.query);
      } else {
        push(r.suggestion?.toString?.() ?? r.title?.toString?.() ?? r.query);
      }
    }
  }
  return out;
}

/** Debounced live search autocomplete; returns empty array on offline/error. */
export async function fetchSearchSuggestions(query: string, videos: boolean, signal?: AbortSignal): Promise<string[]> {
  const clean = query.trim();
  if (clean.length < 2) return [];
  try {
    const yt = await youtubeClient();
    return await cancellable(signal, async () => {
      const raw = videos
        ? await yt.getSearchSuggestions(clean)
        : await yt.music.getSearchSuggestions(clean);
      return parseSearchSuggestions(raw);
    });
  } catch {
    return [];
  }
}
