// Central visual vocabulary for the TUI: one place for accent colors and the
// small glyph set we trust to render in a terminal. Keeping these here means
// every section speaks the same visual language instead of each picking its own.

import { defaultTheme, extendTheme } from "@inkjs/ui";
import { readOmarchyPalette } from "./omarchy-theme";

export const COLOR = {
  /** Soft lavender focus and progress, paired with clear blue secondary text. */
  accent: "#b8a5ed",
  /** Explicit foreground avoids inheriting low-contrast terminal theme colours. */
  text: "#e3e7f2",
  /** Secondary blue for artists, headers and key labels. */
  alt: "#8fb9ed",
  muted: "#9aa8c3",
  selection: "#b8a5ed",
  selectedText: "#171b2b",
  /** Now-playing / success: soft mint-green, kept clearly apart from the warm
   *  accent so the playing marker reads at a glance. */
  good: "#86d6a2",
  /** Warnings (rate limits, empty results): golden amber, nudged yellow so it
   *  reads as caution rather than melting into the orange accent. */
  warn: "#f0c560",
  /** Failures: rose, pushed pink/cool so errors never read as the accent. */
  bad: "#ee7d92",
  /** Sunlit amber: the bright end of the accent ramp, and the saves-to path
   *  on the Welcome screen. */
  amber: "#ffb163",
} as const;

/**
 * Glyphs known to render in Windows Terminal, macOS Terminal, and common Linux
 * emulators. Kept deliberately tiny.
 */
export const ICON = {
  play: "▶",
  pause: "⏸",
  done: "✓",
  error: "✗",
  canceled: "⊘",
  skipped: "•",
  pending: "·",
  pointer: "❯",
  dot: "·",
  warn: "⚠",
  shuffle: "⇄",
  repeat: "↻",
  /** Solid left edge used to mark the active nav row. */
  bar: "▌",
} as const;

/** Slate separators sit behind the brighter text and selection. */
export const RULE = "#52617c";

export type PlayerPalette = { [K in keyof typeof COLOR]: string };
export const PLAYER_THEMES = [
  "lavender", "calm", "ember", "ocean", "forest",
  "catppuccin", "tokyo-night", "rose-pine", "gruvbox", "nord", "dracula", "omarchy",
] as const;
export type PlayerTheme = typeof PLAYER_THEMES[number];
const THEME_LABELS: Record<PlayerTheme, string> = {
  lavender: "Lavender",
  calm: "Calm",
  ember: "Ember",
  ocean: "Ocean",
  forest: "Forest",
  catppuccin: "Catppuccin Mocha",
  "tokyo-night": "Tokyo Night",
  "rose-pine": "Rosé Pine",
  gruvbox: "Gruvbox Dark",
  nord: "Nord",
  dracula: "Dracula",
  omarchy: "Match Omarchy",
};
export function playerThemeLabel(theme?: string): string {
  return THEME_LABELS[theme as PlayerTheme] ?? "Lavender";
}
export function nextPlayerTheme(theme?: string): PlayerTheme {
  const at = PLAYER_THEMES.indexOf(theme as PlayerTheme);
  return PLAYER_THEMES[(at < 0 ? 0 : at + 1) % PLAYER_THEMES.length]!;
}
/** Player-local theme: no global mutable colours or cross-profile leakage. */
export function playerPalette(theme?: string): PlayerPalette {
  if (theme === "calm") return { ...COLOR, accent: "#bdcbd5", alt: "#acbdca", muted: "#aab4c6", selection: "#bdcbd5", good: "#b3d2c5" };
  if (theme === "ember") return { ...COLOR, accent: "#ff9b62", alt: "#f4bd72", muted: "#bba79a", selection: "#ff9b62", selectedText: "#23150f", good: "#9ed18b" };
  if (theme === "ocean") return { ...COLOR, accent: "#65c7d0", alt: "#82aef2", muted: "#9daec8", selection: "#65c7d0", selectedText: "#0d2028", good: "#83d6b1" };
  if (theme === "forest") return { ...COLOR, accent: "#8dcc85", alt: "#c0bd72", muted: "#a6b59f", selection: "#8dcc85", selectedText: "#122016", good: "#79d5aa" };
  if (theme === "catppuccin") return { ...COLOR, text: "#cdd6f4", accent: "#cba6f7", alt: "#89b4fa", muted: "#a6adc8", selection: "#cba6f7", selectedText: "#11111b", good: "#a6e3a1", warn: "#f9e2af", bad: "#f38ba8", amber: "#fab387" };
  if (theme === "tokyo-night") return { ...COLOR, text: "#c0caf5", accent: "#bb9af7", alt: "#7aa2f7", muted: "#9aa5ce", selection: "#7aa2f7", selectedText: "#15161e", good: "#9ece6a", warn: "#e0af68", bad: "#f7768e", amber: "#ff9e64" };
  if (theme === "rose-pine") return { ...COLOR, text: "#e0def4", accent: "#c4a7e7", alt: "#9ccfd8", muted: "#a4a0bd", selection: "#ebbcba", selectedText: "#191724", good: "#9ccfd8", warn: "#f6c177", bad: "#eb6f92", amber: "#f6c177" };
  if (theme === "gruvbox") return { ...COLOR, text: "#ebdbb2", accent: "#fabd2f", alt: "#83a598", muted: "#bdae93", selection: "#fabd2f", selectedText: "#1d2021", good: "#b8bb26", warn: "#fe8019", bad: "#fb4934", amber: "#fe8019" };
  if (theme === "nord") return { ...COLOR, text: "#eceff4", accent: "#88c0d0", alt: "#81a1c1", muted: "#aeb8cc", selection: "#88c0d0", selectedText: "#191f2a", good: "#a3be8c", warn: "#ebcb8b", bad: "#e07a85", amber: "#d08770" };
  if (theme === "dracula") return { ...COLOR, text: "#f8f8f2", accent: "#bd93f9", alt: "#8be9fd", muted: "#a6b0d6", selection: "#bd93f9", selectedText: "#191a24", good: "#50fa7b", warn: "#f1fa8c", bad: "#ff6e6e", amber: "#ffb86c" };
  if (theme === "omarchy") return readOmarchyPalette() ?? { ...COLOR, muted: "#aab4ce" };
  return { ...COLOR, muted: "#aab4ce" };
}

/** Parse "#rrggbb" into [r, g, b]. */
function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Linear-interpolate two "#rrggbb" colors; t in [0, 1]. */
export function lerpHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = rgb(a);
  const [br, bg, bb] = rgb(b);
  const c = (x: number, y: number) =>
    Math.round(x + (y - x) * t)
      .toString(16)
      .padStart(2, "0");
  return `#${c(ar, br)}${c(ag, bg)}${c(ab, bb)}`;
}

/**
 * Shared lavender-to-blue ramp for progress and the wordmark.
 */
export const ACCENT_RAMP: readonly [string, string] = [
  COLOR.accent,
  COLOR.alt,
];

/**
 * @inkjs/ui theme override so its Select and Spinner share our lavender accent
 * instead of their default green/blue. Without this the list cursor and
 * loading spinners would clash with the brand color.
 */
export const uiTheme = extendTheme(defaultTheme, {
  components: {
    Select: {
      styles: {
        focusIndicator: () => ({ color: COLOR.accent }),
        selectedIndicator: () => ({ color: COLOR.accent }),
        label: (props: { isFocused?: boolean; isSelected?: boolean } = {}) => ({
          color: props.isFocused || props.isSelected ? COLOR.accent : undefined,
        }),
      },
    },
    Spinner: {
      styles: {
        frame: () => ({ color: COLOR.accent }),
      },
    },
  },
});
