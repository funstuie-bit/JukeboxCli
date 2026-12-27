import { expect, it, vi } from "vitest";
import { act, press, renderReady } from "./ink-input";
import { makeStore } from "../scripts/fake-data";
import { Library } from "../src/library/library";
import type { Track } from "../src/library/types";
import { deleteTracks } from "../src/library/delete";
import { Playlists } from "../src/ui/sections/Playlists";
import { StoreContext } from "../src/ui/store";

vi.mock("../src/library/delete", () => ({ deleteTracks: vi.fn() }));

const song: Track = {
  id: "one", title: "Song one", playlist: "Collection", source: "youtube",
  sourceTrackId: "one", filePath: "Collection/one.mp3", addedAt: "2026-01-01",
};

async function setup() {
  const library = Library.empty();
  await library.upsert(song);
  const store = makeStore({ library });
  const view = await renderReady(<StoreContext.Provider value={store}><Playlists /></StoreContext.Provider>);
  return { library, store, view };
}

it("deletes only the songs present at confirmation time", async () => {
  const { library, store, view } = await setup();
  await press(view, "d");
  expect(view.lastFrame()).toContain("1 song?");
  await act(async () => library.upsert({
    ...song, id: "two", sourceTrackId: "two", filePath: "Collection/two.mp3",
  }));
  expect(view.lastFrame()).toContain("2 songs");
  await press(view, "y");
  expect(deleteTracks).toHaveBeenCalledWith(library, [song], store.config.libraryDir);
});

it("treats slash as title text and Escape as cancel while renaming a song", async () => {
  const { view } = await setup();
  for (const key of ["\r", "t", "/", "z"]) await press(view, key);
  expect(view.lastFrame()).toContain("Song one/z");
  await press(view, "\x1b");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Export this playlist"));
  expect(view.lastFrame()).toContain("Song one");
  expect(view.lastFrame()).not.toContain("Song one/z");
});
