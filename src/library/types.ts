export type SourceId = "youtube" | "soundcloud" | "spotify" | "link" | "local";

/** Human label and top-level library folder name per source. */
export const SOURCE_LABELS: Record<SourceId, string> = {
  youtube: "YouTube",
  soundcloud: "SoundCloud",
  spotify: "Spotify",
  link: "Links",
  // Audio the user dropped into the library folder themselves; adopted by the
  // reconcile rescan rather than written by a download.
  local: "Local",
};

/**
 * The canonical library id for a track: owner-qualified when the track came
 * from someone's collection so the same song from two handles stays two
 * entries. Every writer (queue upsert, restore dedupe, migration) must build
 * ids through this so they agree.
 */
export function libId(
  source: SourceId,
  trackId: string,
  owner?: string,
): string {
  return owner ? `${source}:${owner}:${trackId}` : `${source}:${trackId}`;
}

/** Reusing a moved local file's old path must not replace its stable ID. */
export function localTrackId(relativePath: string, occupied: (id: string) => boolean): string {
  const base = libId("local", relativePath);
  let id = base;
  for (let n = 1; occupied(id); n++) id = `${base}#${n}`;
  return id;
}

export interface Track {
  /** Stable id, e.g. "youtube:dQw4w9WgXcQ". */
  id: string;
  source: SourceId;
  sourceTrackId: string;
  title: string;
  artist?: string;
  album?: string;
  /** Read from existing audio tags; never guessed from the artist. */
  genre?: string;
  durationSec?: number;
  /** Absolute path to the downloaded audio file. */
  filePath: string;
  /** Byte size of the audio file, recorded so a renamed file can be re-linked. */
  fileSize?: number;
  /** A scan inferred this path or found a local claim. Preserve the original audio. */
  preserveOriginal?: boolean;
  webpageUrl?: string;
  /** Playlist this track was downloaded under, if any. */
  playlist?: string;
  /**
   * 1-based position in that playlist's source feed. Restamped on every
   * "download all" pass, so the drill-in mirrors the platform's own order.
   */
  playlistPos?: number;
  /**
   * Normalized lowercase handle whose collection this came from (unset for
   * Spotify and for pre-owner downloads awaiting migration).
   */
  owner?: string;
  /** ISO timestamp of when it entered the library. */
  addedAt: string;
  /** Legacy layout migration awaiting an available destination. */
  pendingOwnerMove?: boolean;
}

export interface LibraryIndex {
  version: 1;
  tracks: Record<string, Track>;
}
