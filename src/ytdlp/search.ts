// YouTube candidate search, the first half of spotDL's audio provider flow
// (spotify-downloader/spotdl/providers/audio/base.py -> get_results/search).
// spotDL asks yt-dlp for several candidates, then scores them; here we just
// gather the candidates (scoring lives in spotify/match.ts).

import { youtubeVideoUrl } from "../sources/youtube";
import { enumerate } from "./ytdlp";

/** A YouTube search hit we can score and download. */
export interface YouTubeCandidate {
  id: string;
  title: string;
  uploader?: string;
  /** Duration in seconds, if yt-dlp reported it in the flat listing. */
  duration?: number;
  /** Canonical YouTube video URL for the downloader. */
  url: string;
}

/** Flat search for up to n candidates. */
export async function searchYouTube(
  query: string,
  n = 5,
): Promise<YouTubeCandidate[]> {
  const clean = query.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const count = Math.max(1, Math.floor(n));
  const col = await enumerate(`ytsearch${count}:${clean}`, { flat: true });
  return col.entries
    .filter((e) => e.id)
    .map((e) => ({
      id: e.id,
      title: e.title,
      uploader: e.uploader,
      duration: e.duration,
      url: youtubeVideoUrl(e.url ?? e.id),
    }));
}
