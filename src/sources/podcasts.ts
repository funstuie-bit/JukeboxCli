import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { paths } from "../config/paths";
import { cleanText } from "../util/format";
import { isHttpUrl, type StreamTrack } from "../player/media";

const MAX_FEED_BYTES = 4 * 1024 * 1024;
const MAX_SUBSCRIPTIONS = 200;
const MAX_EPISODES = 250;

export const podcastsFile = path.join(paths.data, "podcasts.json");

export interface PodcastShow {
  feedUrl: string;
  title: string;
  author?: string;
  artworkUrl?: string;
  subscribedAt?: string;
}

export interface PodcastEpisode {
  guid: string;
  title: string;
  audioUrl: string;
  published?: string;
  durationSec?: number;
  summary?: string;
  artworkUrl?: string;
}

export interface ParsedPodcastFeed {
  show: PodcastShow;
  episodes: PodcastEpisode[];
}

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseItunesDuration(raw?: string): number | undefined {
  if (!raw) return undefined;
  const clean = raw.trim();
  if (/^\d+$/.test(clean)) {
    const n = Number(clean);
    return Number.isFinite(n) && n > 0 && n <= 86400 * 7 ? n : undefined;
  }
  const parts = clean.split(":").map(Number);
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
  if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  return undefined;
}

function tagText(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = block.match(re);
  return m ? decodeXml(m[1]!) : "";
}

function attrValue(tagStr: string, name: string): string | undefined {
  const re = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = tagStr.match(re);
  return m ? decodeXml(m[1] ?? m[2] ?? "") : undefined;
}

/** Bounded zero-dependency RSS / Atom podcast feed parser. */
export function parsePodcastFeed(xml: string, feedUrl: string): ParsedPodcastFeed {
  if (!isHttpUrl(feedUrl)) throw Error("Use an HTTP(S) podcast feed URL.");
  if (Buffer.byteLength(xml) > MAX_FEED_BYTES) throw Error("Podcast feed exceeds the 4 MiB safety limit.");
  const itemMatches = [...xml.matchAll(/<(?:item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/(?:item|entry)>/gi)];
  const header = itemMatches.length ? xml.slice(0, itemMatches[0]!.index) : xml;

  const title = cleanText(tagText(header, "title")).slice(0, 200) || new URL(feedUrl).hostname;
  const author = cleanText(tagText(header, "itunes:author") || tagText(header, "author") || tagText(header, "dc:creator")).slice(0, 160) || undefined;
  const itunesImg = header.match(/<itunes:image\b[^>]*>/i)?.[0];
  const imgUrl = (itunesImg ? attrValue(itunesImg, "href") : undefined) || tagText(header, "image").match(/https?:\/\/[^\s<"]+/)?.[0];
  const artworkUrl = isHttpUrl(imgUrl) ? imgUrl : undefined;

  const episodes: PodcastEpisode[] = [];
  const seen = new Set<string>();
  for (const match of itemMatches) {
    if (episodes.length >= MAX_EPISODES) break;
    const block = match[1] ?? "";
    const encTag = block.match(/<enclosure\b[^>]*>/i)?.[0]
      ?? block.match(/<link\b[^>]*rel\s*=\s*["']enclosure["'][^>]*>/i)?.[0]
      ?? block.match(/<media:content\b[^>]*>/i)?.[0];
    const audioUrl = encTag ? (attrValue(encTag, "url") ?? attrValue(encTag, "href")) : undefined;
    if (!audioUrl || !isHttpUrl(audioUrl)) continue;
    const epTitle = cleanText(tagText(block, "title")).slice(0, 220) || "Untitled episode";
    const guid = (tagText(block, "guid") || tagText(block, "id") || audioUrl).slice(0, 400);
    if (seen.has(guid)) continue;
    seen.add(guid);
    const pub = cleanText(tagText(block, "pubDate") || tagText(block, "published") || tagText(block, "updated")).slice(0, 60) || undefined;
    const durationSec = parseItunesDuration(tagText(block, "itunes:duration"));
    const summary = cleanText(tagText(block, "itunes:summary") || tagText(block, "description") || tagText(block, "summary")).slice(0, 300) || undefined;
    const epImgTag = block.match(/<itunes:image\b[^>]*>/i)?.[0];
    const epArt = epImgTag ? attrValue(epImgTag, "href") : undefined;
    episodes.push({
      guid,
      title: epTitle,
      audioUrl,
      ...(pub ? { published: pub } : {}),
      ...(durationSec ? { durationSec } : {}),
      ...(summary ? { summary } : {}),
      ...(isHttpUrl(epArt) ? { artworkUrl: epArt } : {}),
    });
  }
  return { show: { feedUrl, title, author, artworkUrl }, episodes };
}

/** Convert a podcast episode into a standard StreamTrack that reuses 1.9.0 resume/chapters/speed. */
export function episodeToTrack(show: PodcastShow, episode: PodcastEpisode): StreamTrack {
  const hash = createHash("sha256").update(`${show.feedUrl}\0${episode.guid}`).digest("hex").slice(0, 20);
  return {
    kind: "stream",
    id: `stream:podcast:${hash}`,
    source: "link",
    sourceTrackId: hash,
    title: episode.title,
    artist: show.title,
    album: show.author ?? show.title,
    durationSec: episode.durationSec,
    streamUrl: episode.audioUrl,
    thumbnailUrl: episode.artworkUrl ?? show.artworkUrl,
    streamType: "direct",
    isLive: false,
    addedAt: new Date().toISOString(),
  };
}

async function readBoundedText(res: Response, limit: number): Promise<string> {
  if (Number(res.headers.get("content-length")) > limit) {
    await res.body?.cancel();
    throw Error("Podcast response is too large.");
  }
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw Error("Podcast response is too large.");
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Search the public Apple Podcasts directory (free, no account required). */
export async function searchApplePodcasts(
  query: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<PodcastShow[]> {
  const term = query.trim().slice(0, 200);
  if (!term) return [];
  const url = new URL("https://itunes.apple.com/search");
  url.searchParams.set("media", "podcast");
  url.searchParams.set("limit", "20");
  url.searchParams.set("term", term);
  const res = await fetcher(url.href, {
    signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    credentials: "omit",
    headers: { Accept: "application/json", "User-Agent": "JukeboxCli (https://github.com/funstuie-bit/JukeboxCli)" },
  });
  if (!res.ok) throw Error("Apple Podcasts directory unavailable.");
  const data = JSON.parse(await readBoundedText(res, 1024 * 1024)) as { results?: unknown[] };
  if (!Array.isArray(data?.results)) return [];
  const out: PodcastShow[] = [];
  const seen = new Set<string>();
  for (const raw of data.results) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (!isHttpUrl(r.feedUrl) || seen.has(r.feedUrl)) continue;
    seen.add(r.feedUrl);
    const title = typeof r.collectionName === "string" ? cleanText(r.collectionName).slice(0, 200) : "";
    if (!title) continue;
    const author = typeof r.artistName === "string" ? cleanText(r.artistName).slice(0, 160) : undefined;
    const art = isHttpUrl(r.artworkUrl600) ? r.artworkUrl600 : isHttpUrl(r.artworkUrl100) ? r.artworkUrl100 : undefined;
    out.push({ feedUrl: r.feedUrl, title, author, artworkUrl: art });
  }
  return out;
}

export async function fetchPodcastFeed(
  feedUrl: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ParsedPodcastFeed> {
  if (!isHttpUrl(feedUrl)) throw Error("Use an HTTP(S) podcast feed URL.");
  const res = await fetcher(feedUrl, {
    signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    credentials: "omit",
    headers: { Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1", "User-Agent": "JukeboxCli (https://github.com/funstuie-bit/JukeboxCli)" },
  });
  if (!res.ok) throw Error(`Could not load feed (HTTP ${res.status}).`);
  const xml = await readBoundedText(res, MAX_FEED_BYTES);
  return parsePodcastFeed(xml, feedUrl);
}

export class PodcastStore {
  private shows: PodcastShow[] = [];
  private chain: Promise<void> = Promise.resolve();
  private version = 0;
  private listeners = new Set<() => void>();

  private constructor(shows: PodcastShow[], private file?: string) { this.shows = shows; }

  static empty(): PodcastStore { return new PodcastStore([]); }

  static async load(file = podcastsFile): Promise<PodcastStore> {
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"));
      if (parsed?.version === 1 && Array.isArray(parsed.shows)) {
        const shows: PodcastShow[] = parsed.shows.slice(0, MAX_SUBSCRIPTIONS).flatMap((raw: any) => {
          if (!raw || !isHttpUrl(raw.feedUrl) || typeof raw.title !== "string") return [];
          return [{
            feedUrl: raw.feedUrl,
            title: cleanText(raw.title).slice(0, 200),
            ...(typeof raw.author === "string" ? { author: cleanText(raw.author).slice(0, 160) } : {}),
            ...(isHttpUrl(raw.artworkUrl) ? { artworkUrl: raw.artworkUrl } : {}),
            ...(typeof raw.subscribedAt === "string" ? { subscribedAt: raw.subscribedAt } : {}),
          }];
        });
        return new PodcastStore(shows, file);
      }
    } catch { /* fresh */ }
    return new PodcastStore([], file);
  }

  getVersion(): number { return this.version; }
  onChange(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private notify(): void { this.version++; for (const fn of this.listeners) fn(); }

  all(): PodcastShow[] { return [...this.shows]; }
  isSubscribed(feedUrl: string): boolean { return this.shows.some(s => s.feedUrl === feedUrl); }

  subscribe(show: PodcastShow): void {
    if (!isHttpUrl(show.feedUrl)) throw Error("Invalid podcast feed URL.");
    const clean: PodcastShow = {
      feedUrl: show.feedUrl,
      title: cleanText(show.title).slice(0, 200) || show.feedUrl,
      ...(show.author ? { author: cleanText(show.author).slice(0, 160) } : {}),
      ...(isHttpUrl(show.artworkUrl) ? { artworkUrl: show.artworkUrl } : {}),
      subscribedAt: new Date().toISOString(),
    };
    this.shows = [clean, ...this.shows.filter(s => s.feedUrl !== clean.feedUrl)].slice(0, MAX_SUBSCRIPTIONS);
    this.notify();
    void this.persist();
  }

  unsubscribe(feedUrl: string): void {
    const next = this.shows.filter(s => s.feedUrl !== feedUrl);
    if (next.length === this.shows.length) return;
    this.shows = next;
    this.notify();
    void this.persist();
  }

  private persist(): Promise<void> {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    this.chain = this.chain.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ version: 1, shows: this.shows }, null, 2), { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, file);
    }).catch(() => {});
    return this.chain;
  }

  async flush(): Promise<void> { await this.chain; }
}
