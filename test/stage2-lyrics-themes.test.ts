import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { clampLyricLead, clampLyricOffset, createLyricsOffsetStore, parseLrc, saveLocalLrc, serializeLrc } from "../src/player/lyrics";
import { trackFromUrl } from "../src/player/url";
import { PLAYER_THEMES, playerThemeLabel } from "../src/ui/theme";
import { appearancePalette, contrastRatio } from "../src/ui/appearance";

describe("Stage 2: lyrics sync offsets, local .lrc saving and expanded themes", () => {
  it("persists per-track lyrics sync offsets safely and clamps bounds", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "jukebox-offsets-"));
    const file = path.join(dir, "lyrics-offsets.json");
    const store = createLyricsOffsetStore(file);
    expect(await store.get("track-1")).toBe(0);
    expect(await store.set("track-1", 0.4)).toBe(0.4);
    expect(await store.set("track-2", 99)).toBe(30);
    expect(await store.set("track-3", -99)).toBe(-30);
    await store.flush();

    const reloaded = createLyricsOffsetStore(file);
    expect(await reloaded.get("track-1")).toBe(0.4);
    expect(await reloaded.get("track-2")).toBe(30);
    expect(await reloaded.set("track-1", 0)).toBe(0);
    await reloaded.flush();
    expect(await createLyricsOffsetStore(file).get("track-1")).toBe(0);
    expect(clampLyricOffset(NaN)).toBe(0);
    expect(clampLyricLead(0.3)).toBe(0.3);
    expect(clampLyricLead(5)).toBe(1);
  });

  it("serialises and explicitly saves local .lrc beside local library files only", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "jukebox-lrc-"));
    const audioPath = path.join(dir, "demo.flac");
    await writeFile(audioPath, "audio");
    const localTrack = {
      id: "local:1", source: "local" as const, sourceTrackId: "1",
      title: "Demo", artist: "Artist", filePath: audioPath, addedAt: new Date().toISOString(),
    };
    const lyrics = {
      ...parseLrc("[00:01.00]<00:01.00>Hello <00:01.50>world\n[00:05.00]Second line"),
      source: "LRCLIB" as const,
    };
    const saved = await saveLocalLrc(localTrack, lyrics, 0.5);
    expect(saved).toBe(path.join(dir, "demo.lrc"));
    const text = await readFile(saved, "utf8");
    expect(text).toContain("[offset:+500]");
    expect(text).toContain("[00:01.00]<00:01.00>Hello <00:01.50>world");
    expect(serializeLrc({ lines: [], plain: ["Plain line"], source: "lyrics.ovh" })).toBe("Plain line\n");

    const stream = trackFromUrl("https://youtu.be/abcdefghijk");
    await expect(saveLocalLrc(stream, lyrics)).rejects.toThrow(/local library/i);
  });

  it("ships all expanded themes with readable WCAG contrast on solid backgrounds", () => {
    for (const id of ["catppuccin", "tokyo-night", "rose-pine", "gruvbox", "nord", "dracula"] as const) {
      expect(PLAYER_THEMES).toContain(id);
      expect(playerThemeLabel(id)).not.toBe("Lavender");
      const p = appearancePalette(id, { background: "solid" });
      for (const role of ["text", "muted", "alt", "accent", "good", "warn", "bad"] as const) {
        expect(contrastRatio(p[role], "#10131b"), `${id}.${role}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrastRatio(p.selectedText, p.selection), `${id}.selection`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
