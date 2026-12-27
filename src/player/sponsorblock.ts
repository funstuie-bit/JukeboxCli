import { isLive, isStream, type PlayableTrack } from "./media";

export const SPONSORBLOCK_CATEGORIES = ["sponsor", "intro", "outro", "selfpromo", "interaction"] as const;
export type SponsorBlockCategory = typeof SPONSORBLOCK_CATEGORIES[number];

export interface SponsorBlockConfig {
  enabled: boolean;
  categories: SponsorBlockCategory[];
}

export interface SkipSegment {
  uuid: string;
  category: SponsorBlockCategory;
  start: number;
  end: number;
}

export const DEFAULT_SPONSORBLOCK_CATEGORIES: SponsorBlockCategory[] = ["sponsor", "intro", "outro", "selfpromo"];

export function validSponsorBlock(value: unknown): SponsorBlockConfig {
  const v = value && typeof value === "object" ? value as Partial<SponsorBlockConfig> : {};
  const rawCats = Array.isArray(v.categories)
    ? v.categories.filter((c): c is SponsorBlockCategory => SPONSORBLOCK_CATEGORIES.includes(c as SponsorBlockCategory))
    : DEFAULT_SPONSORBLOCK_CATEGORIES;
  const categories = [...new Set(rawCats)];
  return {
    enabled: v.enabled === true,
    categories: categories.length ? categories : [...DEFAULT_SPONSORBLOCK_CATEGORIES],
  };
}

/** Extract an 11-character YouTube video ID strictly for non-live YouTube items. */
export function youtubeVideoId(track: PlayableTrack | null): string | null {
  if (!track || !isStream(track) || isLive(track)) return null;
  if (track.source === "youtube" && /^[a-zA-Z0-9_-]{11}$/.test(track.sourceTrackId)) {
    return track.sourceTrackId;
  }
  try {
    const u = new URL(track.streamUrl);
    if (/^(www\.|m\.|music\.)?youtube\.com$/i.test(u.hostname)) {
      const v = u.searchParams.get("v");
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
    } else if (/^youtu\.be$/i.test(u.hostname)) {
      const v = u.pathname.replace(/^\/+/, "").split("/")[0];
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
    }
  } catch { /* ignore */ }
  return null;
}

export function parseSkipSegments(raw: unknown): SkipSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: SkipSegment[] = [];
  for (const item of raw.slice(0, 64)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const seg = Array.isArray(r.segment) ? r.segment : null;
    const start = seg && typeof seg[0] === "number" ? seg[0] : NaN;
    const end = seg && typeof seg[1] === "number" ? seg[1] : NaN;
    const cat = r.category as SponsorBlockCategory;
    if (!SPONSORBLOCK_CATEGORIES.includes(cat)) continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start + 0.5) continue;
    const uuid = typeof r.UUID === "string" && r.UUID ? r.UUID.slice(0, 80) : `${cat}:${start}:${end}`;
    out.push({ uuid, category: cat, start, end });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Read-only public SponsorBlock lookup. Sends only public video ID + categories, never cookies. */
export function createSponsorBlockClient(fetcher: typeof fetch = fetch, now = Date.now) {
  const cache = new Map<string, { expiresAt: number; segments: SkipSegment[] }>();
  const TTL = 30 * 60_000;
  return async (videoId: string, categories: readonly SponsorBlockCategory[], signal: AbortSignal): Promise<SkipSegment[]> => {
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId) || !categories.length) return [];
    const key = `${videoId}:${[...categories].sort().join(",")}`;
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) return hit.segments;
    signal.throwIfAborted();
    try {
      const url = new URL("https://sponsor.ajay.app/api/skipSegments");
      url.searchParams.set("videoID", videoId);
      url.searchParams.set("categories", JSON.stringify(categories));
      const res = await fetcher(url.href, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        credentials: "omit",
        headers: { Accept: "application/json", "User-Agent": "JukeboxCli (https://github.com/funstuie-bit/JukeboxCli)" },
      });
      if (res.status === 404) {
        if (cache.size >= 100) cache.delete(cache.keys().next().value!);
        cache.set(key, { expiresAt: now() + TTL, segments: [] });
        return [];
      }
      if (!res.ok) return [];
      const data = await res.json();
      const segments = parseSkipSegments(data).filter(segment => categories.includes(segment.category));
      if (cache.size >= 100) cache.delete(cache.keys().next().value!);
      cache.set(key, { expiresAt: now() + TTL, segments });
      return segments;
    } catch {
      return [];
    }
  };
}

export const fetchSponsorSegments = createSponsorBlockClient();
