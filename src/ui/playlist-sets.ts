import { displaySource, setFolderKey } from "../library/drift";
import type { SourceId, Track } from "../library/types";

export interface SetInfo {
  key: string;
  source: SourceId;
  owner?: string;
  name: string;
  tracks: Track[];
}

// Bucket tracks into sets, preserving first-appearance (newest-first) order.
// A set is the folder its files sit in (like the Library tabs), so
// re-sorting on disk re-homes tracks here too, and metadata drift (an
// ownerless stray in an owned folder) can never split a folder into two
// look-alike playlists. Tracks outside the library group by metadata.
export function playlistSets(songs: Track[], libraryDir: string): SetInfo[] {
  const byKey = new Map<string, SetInfo>();
  const ordered: SetInfo[] = [];
  for (const t of songs) {
    const src = displaySource(t, libraryDir);
    const key =
      setFolderKey(t, libraryDir) ??
      `${src}|${t.owner ?? ""}|${t.playlist ?? "Other"}`;
    let s = byKey.get(key);
    if (!s) {
      s = {
        key,
        source: src,
        owner: t.owner,
        name: t.playlist ?? "Other",
        tracks: [],
      };
      byKey.set(key, s);
      ordered.push(s);
    }
    s.tracks.push(t);
  }
  // Inside a set, mirror the source feed's order (restamped by every
  // "download all"); tracks without a position (adopted strays, singles)
  // keep their newest-first order at the end since the sort is stable.
  for (const s of ordered) {
    s.tracks.sort(
      (a, b) =>
        (a.playlistPos ?? Number.MAX_SAFE_INTEGER) -
        (b.playlistPos ?? Number.MAX_SAFE_INTEGER),
    );
  }
  return ordered;
}
