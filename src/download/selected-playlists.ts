import type { SourcePlaylist } from "../sources/types";

/** Resolve picker IDs in selection order, including repeated IDs. */
export function selectedPlaylists(
  lists: readonly SourcePlaylist[],
  selectedIds: readonly string[],
): SourcePlaylist[] {
  // Avoid indexing an entire account for a single link or a few picks.
  if (selectedIds.length <= 16) {
    return selectedIds
      .map((id) => lists.find((l) => l.id === id))
      .filter((l): l is SourcePlaylist => Boolean(l));
  }

  // Download all can select thousands. Walk backwards so the first list
  // with a given ID wins, exactly as it does with find above.
  const byId = new Map<string, SourcePlaylist>();
  for (let i = lists.length - 1; i >= 0; i--) {
    const list = lists[i]!;
    byId.set(list.id, list);
  }
  return selectedIds
    .map((id) => byId.get(id))
    .filter((l): l is SourcePlaylist => Boolean(l));
}
