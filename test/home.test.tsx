import { describe, expect, it, vi } from "vitest";
import { press, renderReady } from "./ink-input";
import { StoreContext } from "../src/ui/store";
import { makeStore } from "../scripts/fake-data";
import { Home } from "../src/ui/sections/Home";
import { ASCII_COMPACT_JUKEBOX, ASCII_JUKEBOX, JukeboxMark } from "../src/ui/components/JukeboxMark";
// Ink trims trailing spaces. Check the actual painted bounds before restoring the margin.
async function renderedMark(compact = false) {
  const rows = (await renderReady(<JukeboxMark compact={compact} />)).lastFrame()!.split("\n");
  expect(rows.map(row => row.length)).toEqual(compact ? [14,16,17,17,17,17] : [18,21,22,23,23,23,23,23,23,23]);
  return rows.map(row => row.padEnd(compact ? 17 : 25)).join("\n");
}
describe("listening-first Home", () => {
  it("shows a protocol-independent jukebox on roomy first launch; no implicit download", async () => {
    const setConfig = vi.fn(), setSection = vi.fn(), setPendingSearch = vi.fn();
    const store = makeStore({ rows: 48, cols:120, listRows:40, contentWidth: 90, setConfig, setSection, setPendingSearch });
    const view = await renderReady(<StoreContext.Provider value={store}><Home firstRun /></StoreContext.Provider>);
    expect(view.lastFrame()).toContain("Welcome to JukeboxCli");
    expect(view.lastFrame()).toContain("╠═░▒▓▒░═╣");
    expect(setConfig).not.toHaveBeenCalled();
    await press(view, "\r");
    expect(setConfig).toHaveBeenCalledWith(expect.objectContaining({ firstRunComplete: true }));
    expect(setSection).toHaveBeenCalledWith("discover");
    expect(setPendingSearch).toHaveBeenCalledWith(true);
  });
  it("routes radio and skips onboarding without starting playback", async () => {
    const setSection = vi.fn(), setOpenUrlRequest = vi.fn();
    const store = makeStore({ setSection, setOpenUrlRequest });
    const view = await renderReady(<StoreContext.Provider value={store}><Home firstRun /></StoreContext.Provider>);
    await press(view, "\x1b[B"); await press(view, "\x1b[B"); await press(view, "\r");
    expect(setSection).toHaveBeenCalledWith("listen"); expect(setOpenUrlRequest).not.toHaveBeenCalled();
    await press(view, "\x1b");
    await vi.waitFor(() => expect(setSection).toHaveBeenCalledWith("home"));
  });
  it("keeps the choices in short terminals and leaves sidebar input alone", async () => {
    const setSection = vi.fn();
    const store = makeStore({ rows: 18, cols: 60, contentWidth: 35, region: "sidebar", setSection });
    const view = await renderReady(<StoreContext.Provider value={store}><Home /></StoreContext.Provider>);
    expect(view.lastFrame()).not.toContain("╠═░▒▓▒░═╣"); expect(view.lastFrame()).toContain("Search and play online");
    expect(view.lastFrame()!.split("\n").length).toBeLessThanOrEqual(store.listRows);
    await press(view, "\r"); expect(setSection).not.toHaveBeenCalled();
  });
  it("offers an ASCII-only alternative without any escape sequences", async () => {
    expect(ASCII_JUKEBOX).toMatch(/^[\x20-\x7e\n]+$/);
    expect(await renderedMark()).not.toContain("\x1b");
  });
  it("aligns both cabinet walls with the bottom corners in both marks", async () => {
    for (const mark of [await renderedMark(), ASCII_JUKEBOX]) {
      const lines = mark.split("\n");
      const bottom = lines.at(-1)!;
      const leftCorner = bottom.search(/\S/);
      const rightCorner = bottom.trimEnd().length - 1;
      for (const row of lines.slice(4, -1)) {
        expect(row.search(/\S/)).toBe(leftCorner);
        expect(row.trimEnd().length - 1).toBe(rightCorner);
      }
    }
  });
  it("centres the speaker grille under the selection buttons in both marks", async () => {
    for (const mark of [await renderedMark(), ASCII_JUKEBOX]) {
      const lines = mark.split("\n");
      const buttons = lines[6]!;
      const centre = (buttons.indexOf("[") + buttons.indexOf("]")) / 2;
      for (const row of lines.slice(7, 9)) {
        const innerLeft = row.indexOf(mark !== ASCII_JUKEBOX ? "┃ " : "| ") + 2;
        const innerRight = row.lastIndexOf(mark !== ASCII_JUKEBOX ? " ┃" : " |") - 1;
        expect((innerLeft + innerRight) / 2).toBe(centre);
      }
    }
  });
  it("centres the arch, CLI buttons and grille on the cabinet axis", async () => {
    for (const mark of [await renderedMark(), ASCII_JUKEBOX]) {
      const lines = mark.split("\n");
      expect(lines.every(row => row.length === 25)).toBe(true);
      for (const row of lines) {
        expect(row.search(/\S/) + row.trimEnd().length - 1).toBe(24);
      }
      expect(lines[1]!.indexOf("JUKEBOX") + 3).toBe(12);
      expect(lines[6]!.indexOf("[ C L I ]") + 4).toBe(12);
    }
  });
  it("centres the arched compact jukebox and restores the full mark on laptop heights", async () => {
    for (const mark of [await renderedMark(true), ASCII_COMPACT_JUKEBOX]) {
      const lines = mark.split("\n");
      expect(lines.length).toBe(6);
      expect(lines.every(row => row.length === 17)).toBe(true);
      for (const row of lines) {
        expect(row.search(/\S/) + row.trimEnd().length - 1).toBe(16);
      }
      expect(lines[1]!.indexOf("JUKEBOX") + 3).toBe(8);
      expect((lines[3]!.indexOf("[") + lines[3]!.indexOf("]")) / 2).toBe(8);
    }
    expect(ASCII_COMPACT_JUKEBOX).toMatch(/^[\x20-\x7e\n]+$/);
    const compactStore = makeStore({ rows: 34, cols: 120, listRows: 28, contentWidth: 92 });
    const compactView = await renderReady(<StoreContext.Provider value={compactStore}><Home /></StoreContext.Provider>);
    expect(compactView.lastFrame()).toContain("╭━━━━━━━━━╮");
    expect(compactView.lastFrame()).toContain("▅▇█▆█▅▄");
    const fullStore = makeStore({ rows: 40, cols: 120, listRows: 33, contentWidth: 92 });
    const fullView = await renderReady(<StoreContext.Provider value={fullStore}><Home /></StoreContext.Provider>);
    expect(fullView.lastFrame()).toContain("╠═░▒▓▒░═╣");
  });
});
