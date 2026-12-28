import { contrastRatio, readableForeground } from "./contrast";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { COLOR, type PlayerPalette } from "./theme";

const HEX = /^#[0-9a-f]{6}$/i;

function safeRole(candidate: string | undefined, fallback: string, bg = "#10131b"): string {
  if (!candidate || !HEX.test(candidate)) return fallback;
  return contrastRatio(candidate, bg) >= 4.5 ? candidate : fallback;
}

/** Parse Omarchy active theme key=value / TOML colour definitions into a contrast-safe palette. */
export function parseOmarchyTheme(raw: string): PlayerPalette | null {
  const map: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/).slice(0, 200)) {
    const m = line.match(/^\s*([a-z0-9_.-]+)\s*=\s*["']?(#[0-9a-f]{6})["']?/i);
    if (m) map[m[1]!.toLowerCase()] = m[2]!;
  }
  const accent = safeRole(map.accent ?? map.color5 ?? map.color4, COLOR.accent);
  const alt = safeRole(map.color4 ?? map.color6 ?? map.secondary, COLOR.alt);
  const text = safeRole(map.foreground ?? map.text, COLOR.text);
  const muted = safeRole(map.muted ?? map.color7 ?? map.color8, COLOR.muted);
  const good = safeRole(map.color2 ?? map.green, COLOR.good);
  const warn = safeRole(map.color3 ?? map.yellow, COLOR.warn);
  const bad = safeRole(map.color1 ?? map.red, COLOR.bad);
  if (!Object.keys(map).length) return null;
  return {
    ...COLOR,
    text,
    accent,
    alt,
    muted,
    selection: accent,
    selectedText: readableForeground(accent),
    good,
    warn,
    bad,
  };
}

/** Read the active Omarchy theme on Linux when present; returns null elsewhere. */
export function readOmarchyPalette(homeDir = os.homedir(), platform: NodeJS.Platform = process.platform): PlayerPalette | null {
  if (platform !== "linux") return null;
  const candidates = [
    path.join(homeDir, ".config", "omarchy", "current", "theme", "colors.toml"),
    path.join(homeDir, ".config", "omarchy", "current", "theme", "alacritty.toml"),
    path.join(homeDir, ".config", "omarchy", "current", "theme", "ghostty.conf"),
  ];
  for (const file of candidates) {
    try {
      const palette = parseOmarchyTheme(readFileSync(file, "utf8"));
      if (palette) return palette;
    } catch { /* try next */ }
  }
  return null;
}
