import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { COLOR, type PlayerPalette } from "./theme";

const HEX = /^#[0-9a-f]{6}$/i;

function luminance(hex: string): number {
  return [1, 3, 5]
    .map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
    .reduce((n, c, i) => n + c * [0.2126, 0.7152, 0.0722][i]!, 0);
}

function ratio(a: string, b: string): number {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function readableOn(bg: string): string {
  return luminance(bg) > 0.179 ? "#000000" : "#ffffff";
}

function safeRole(candidate: string | undefined, fallback: string, bg = "#10131b"): string {
  if (!candidate || !HEX.test(candidate)) return fallback;
  return ratio(candidate, bg) >= 4.5 ? candidate : fallback;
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
    selectedText: readableOn(accent),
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
