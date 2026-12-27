import { afterEach, expect, it, vi } from "vitest";
import { act, press, renderReady } from "./ink-input";
import { makeStore, makeFakePlayback, PLACEHOLDER_TRACKS } from "../scripts/fake-data";
import { StoreContext, type Store } from "../src/ui/store";
import { mouseEvents } from "../src/ui/mouse";
import { CommandPalette } from "../src/ui/components/CommandPalette";
import { ListeningTools } from "../src/ui/components/ListeningTools";
import { ThemeEditor } from "../src/ui/components/ThemeEditor";
import { NowPlayingBar } from "../src/ui/components/NowPlayingBar";
import { Sidebar } from "../src/ui/components/Sidebar";
import { PlayerSearch } from "../src/ui/components/PlayerSearch";
import { searchMusic } from "../src/sources/music";
import { TextField, deleteAt, deleteBefore } from "../src/ui/components/TextField";
import stringWidth from "string-width";

vi.mock("../src/sources/music", () => ({ searchMusic: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); });

async function runCommand(store: Store, query: string) {
  const close = vi.fn();
  const view = await renderReady(<StoreContext.Provider value={store}>
    <CommandPalette close={close} navigate={vi.fn()} mini={vi.fn()} sidebar={vi.fn()} playerAction={vi.fn()} />
  </StoreContext.Provider>);
  await press(view, query);
  await press(view, "\r");
  return { view, close };
}

it("starts idle shuffle with the library from the palette", async () => {
  const store = makeStore({ playback: makeFakePlayback({ track: null, list: [] }), playTrack: vi.fn() });
  await runCommand(store, "shuffle");
  expect(store.playTrack).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining(PLACEHOLDER_TRACKS));
});

it("leaves a nonseekable chapter disabled and the palette open", async () => {
  const playback = makeFakePlayback({ chapters: [{ title: "Overture", time: 0 }], seekable: false });
  playback.seekChapter = vi.fn();
  const { view, close } = await runCommand(makeStore({ playback }), "Overture");
  expect(view.lastFrame()).toContain("Overture (unavailable)");
  expect(close).not.toHaveBeenCalled();
  expect(playback.seekChapter).not.toHaveBeenCalled();
});

it.each(["palette", "tools"])("keeps a newer setting when a %s audio change completes", async source => {
  const store = makeStore();
  let current = store.config;
  store.setConfig = next => { current = typeof next === "function" ? next(current) : next; };
  let done!: () => void;
  store.playback.setSpeed = vi.fn(() => new Promise<void>(resolve => { done = resolve; }));
  if (source === "palette") {
    const { view } = await runCommand(store, "speed faster");
    await act(async () => view.unmount());
  } else {
    const view = await renderReady(<StoreContext.Provider value={store}><ListeningTools close={vi.fn()} /></StoreContext.Provider>);
    for (let i = 0; i < 15 && !view.lastFrame()?.includes("› Playback speed"); i++) await press(view, "\x1b[B");
    await press(view, "\x1b[C");
  }
  expect(store.playback.setSpeed).toHaveBeenCalledOnce();
  current = { ...current, lowPower: true };
  await act(async () => done());
  expect(current.lowPower).toBe(true);
  expect(current.playbackSpeed).toBeGreaterThan(1);
});

it("disarms the clear-progress prompt after leaving its row", async () => {
  const store = makeStore();
  store.history.clearProgress = vi.fn();
  store.playback.toggleSubtitles = vi.fn();
  const view = await renderReady(<StoreContext.Provider value={store}><ListeningTools close={vi.fn()} /></StoreContext.Provider>);
  for (let i = 0; i < 70 && !view.lastFrame()?.includes("› Clear resume"); i++) await press(view, "\x1b[B");
  await press(view, "\r");
  expect(view.lastFrame()).toContain("Confirm clear");
  for (const key of ["\x1b[A", "\r", "\x1b[B", "\r"]) await press(view, key);
  expect(store.history.clearProgress).not.toHaveBeenCalled();
  await press(view, "\r");
  expect(store.history.clearProgress).toHaveBeenCalledOnce();
});

it("requires Enter on the theme Save row", async () => {
  const store = makeStore({ setConfig: vi.fn() });
  const view = await renderReady(<StoreContext.Provider value={store}><ThemeEditor focused onBack={vi.fn()} /></StoreContext.Provider>);
  for (let i = 0; i < 6; i++) await press(view, "\x1b[B");
  for (const key of ["\x1b[D", "\x1b[C", "+", "-"]) await press(view, key);
  expect(store.setConfig).not.toHaveBeenCalled();
  await press(view, "\r");
  expect(store.setConfig).toHaveBeenCalledOnce();
});

it("keeps media errors and the retry action visible over notices", async () => {
  const playback = makeFakePlayback({ notice: "Skipped", error: "Media failed", cookieRetryAvailable: true });
  const view = await renderReady(<StoreContext.Provider value={makeStore({ playback })}><NowPlayingBar /></StoreContext.Provider>);
  expect(view.lastFrame()).toContain("Media failed");
  expect(view.lastFrame()).toContain("Retry without cookies");
});

it("tracks active downloads and rebound Home, allowing text clicks but locking navigation during moves", async () => {
  const store = makeStore({ setSection: vi.fn() });
  store.config.mouseMode = "click";
  store.config.keybindings = { home: "ctrl+g" };
  const count = vi.spyOn(store.queue, "activeCount", "get").mockReturnValue(2);
  const node = (captureMode: Store["captureMode"]) =>
    <StoreContext.Provider value={{ ...store, captureMode }}><Sidebar /></StoreContext.Provider>;
  const view = await renderReady(node("busy"));
  expect(view.lastFrame()).toContain("ctrl+g Home");
  expect(view.lastFrame()).toContain("Download (2)");
  count.mockReturnValue(0);
  await act(async () => { store.queue.emit("update"); });
  expect(view.lastFrame()).not.toContain("Download (2)");
  const click = () => act(async () => { mouseEvents.emit("press", { x: 3, y: 0 }); });
  await click();
  expect(store.setSection).not.toHaveBeenCalled();
  await act(async () => view.rerender(node("text")));
  await click();
  expect(store.setSection).toHaveBeenCalledWith("home");
});

it("plays the first appended search result after movement on an empty page", async () => {
  const store = makeStore();
  const track = PLACEHOLDER_TRACKS[0]!;
  const more = vi.fn().mockResolvedValue({ items: [{ track }] });
  vi.mocked(searchMusic).mockResolvedValue({ title: "Fixture", items: [], more });
  let fail!: () => void;
  store.playback.selectTrack = vi.fn(() => new Promise<void>((_, reject) => { fail = () => reject(Error()); }));
  const view = await renderReady(<StoreContext.Provider value={store}>
    <PlayerSearch width={60} height={12} active onClose={vi.fn()} onDownload={vi.fn()} />
  </StoreContext.Provider>);
  for (const key of ["s: fixture", "\r", "\x1b[B", "\x1b[6~", "L", "\r"]) await press(view, key);
  expect(store.playback.selectTrack).toHaveBeenCalledWith(track, [track], "audio");
  await press(view, "/");
  await act(async () => fail());
  expect(view.lastFrame()).not.toContain("Could not play");
});

it.each(["🎵", "e\u0301", "👩🏾‍💻"])("moves and deletes the complete %s grapheme", async glyph => {
  expect(deleteBefore(glyph, glyph.length)).toEqual({ value: "", cursor: 0 });
  expect(deleteAt(glyph, 0)).toEqual({ value: "", cursor: 0 });
  const change = vi.fn();
  const view = await renderReady(<TextField defaultValue={`a${glyph}b`} onChange={change} width={3} />);
  await press(view, "\x1b[D");
  await press(view, "\x1b[D");
  expect(stringWidth(view.lastFrame()!)).toBeLessThanOrEqual(3);
  await press(view, "\x1b[3~");
  expect(change).toHaveBeenCalledWith("ab");
});

it("clamps wide placeholder and masked values to terminal cells", async () => {
  const view = await renderReady(<TextField width={4} placeholder="東京駅" />);
  expect(view.lastFrame()).toBe("東京");
  await act(async () => view.rerender(<TextField key="secret" mask width={4} defaultValue="🔒🔒🔒🔒🔒" />));
  expect(view.lastFrame()).toBe("•••");
  await act(async () => view.rerender(<TextField key="secret" mask isDisabled width={4} />));
  expect(view.lastFrame()).toBe("••••");
});
