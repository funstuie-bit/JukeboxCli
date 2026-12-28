import { expect, it, vi } from "vitest";
import * as diagnostics from "../src/diagnostics/log";
import { renderReady, press, act } from "./ink-input";
import { makeStore } from "../scripts/fake-data";
import { StoreContext } from "../src/ui/store";
import { Playlists } from "../src/ui/sections/Playlists";
import { Diagnostics } from "../src/ui/components/Diagnostics";
import { artworkAccent } from "../src/ui/hooks/useArtworkPalette";
import { MouseDecoder, mouseEvents } from "../src/ui/mouse";
import { Library } from "../src/library/library";
import { SongList } from "../src/ui/components/SongList";
import { PortablePlaylist } from "../src/ui/components/PortablePlaylist";
import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../src/config/paths";
import { writePlaylist } from "../src/library/portable-playlist";
import { trackFromUrl } from "../src/player/url";

it("opens portable import/export even with an empty library, without playback", async () => {
  const store = makeStore({ region: "content", library: Library.empty() });
  store.playback.enqueueMany = vi.fn(); store.playback.selectTrack = vi.fn();
  const view = await renderReady(<StoreContext.Provider value={store}><Playlists /></StoreContext.Provider>);
  expect(view.lastFrame()).toContain("I Import");
  await press(view, "I"); expect(view.lastFrame()).toContain("Import playlist");
  await press(view, "\x1b"); await vi.waitFor(() => expect(view.lastFrame()).toContain("No playlists yet"));
  await press(view, "E"); expect(view.lastFrame()).toContain("Export playlist");
  await press(view, "\x1b"); await vi.waitFor(() => expect(view.lastFrame()).toContain("No playlists yet"));
  expect(store.playback.enqueueMany).not.toHaveBeenCalled(); expect(store.playback.selectTrack).not.toHaveBeenCalled();
});
it("refreshes empty diagnostics and scrolls a full page", async ({ onTestFinished }) => {
  onTestFinished(() => { vi.restoreAllMocks(); });
  const store = makeStore({ region: "content", listRows: 25 });
  const view = await renderReady(<StoreContext.Provider value={store}><Diagnostics focused /></StoreContext.Provider>);
  await vi.waitFor(() => expect(view.lastFrame()).toContain("No entries yet"));
  vi.spyOn(diagnostics, "diagnosticReport").mockResolvedValueOnce(
    Array.from({ length: 45 }, (_, i) => `Diagnostic entry ${i + 1}`).join("\n"),
  );
  await press(view, "R");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Diagnostic entry 20"));
  expect(view.lastFrame()).toContain("1–20 / 45");
  await press(view, "\x1b[6~");
  expect(view.lastFrame()).toContain("21–40 / 45");
  expect(view.lastFrame()).toContain("Diagnostic entry 40");
  expect(view.lastFrame()).toContain("Export sanitised report");
});
it("lifts saturated artwork accents and falls back for monochrome art", () => {
  expect(artworkAccent({ cols: 1, rows: 1, brightness: 0.2, cells: [{ top: [180, 20, 20], bottom: [180, 20, 20] }] })).toBe("#e1a1a1");
  expect(artworkAccent({ cols: 1, rows: 1, brightness: 0.2, cells: [{ top: [0, 0, 0], bottom: [240, 240, 240] }] })).toBeUndefined();
});
it("decodes only left-button press coordinates, not release or wheel", () => {
  expect(new MouseDecoder().push("\x1b[<0;5;8M\x1b[<0;5;8m\x1b[<65;5;8M").filter(e => e.kind === "press")).toEqual([{ x: 4, y: 7, kind: "press", button: "left" }]);
});
it("mouse clicks play a visible song row and retain keyboard selection", async () => {
  const store = makeStore({ region: "content", listRows: 10 }); store.config.mouseMode = "click";
  const select = vi.fn();
  const view = await renderReady(<StoreContext.Provider value={store}><SongList focused
    groups={[{ items: [{ value: "a", title: "Alpha" }, { value: "b", title: "Beta" }] }]} onSelect={select} /></StoreContext.Provider>);
  await act(async () => { mouseEvents.emit("press", { x: 6, y: 1 }); });
  expect(select).toHaveBeenCalledExactlyOnceWith("b");
  await press(view, "\r"); expect(select).toHaveBeenCalledTimes(2); expect(select).toHaveBeenLastCalledWith("b");
});
it("previews an imported stream and only queues it after A, once", async () => {
  await fs.mkdir(paths.temp, { recursive: true });
  const file = path.join(paths.temp, "radio.json");
  await writePlaylist(file, [trackFromUrl("https://example.com/radio", true)], "/music");
  const store = makeStore({ region: "content", library: Library.empty() });
  store.playback.enqueueMany = vi.fn(); store.playback.selectTrack = vi.fn();
  const view = await renderReady(<StoreContext.Provider value={store}><PortablePlaylist mode="import" focused onBack={() => {}} /></StoreContext.Provider>);
  await press(view, file); await press(view, "\r");
  await vi.waitFor(() => expect(view.lastFrame()).toContain("1/1 available"));
  expect(store.playback.enqueueMany).not.toHaveBeenCalled();
  await press(view, "A"); await press(view, "A");
  expect(store.playback.enqueueMany).toHaveBeenCalledTimes(1);
  expect(view.lastFrame()).toContain("1 entries queued");
  expect(view.lastFrame()).not.toContain("A Append");
  expect(store.playback.selectTrack).not.toHaveBeenCalled();
});
