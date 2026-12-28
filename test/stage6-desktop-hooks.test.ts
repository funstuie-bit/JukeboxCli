import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseCliArgs } from "../src/cli/args";
import { formatBarJson, formatStatusLine, sendControlCommand, startControlServer } from "../src/player/control-socket";
import { createTrackNotifier, notificationCommand } from "../src/player/notify";
import { mprisPayload } from "../src/player/mpris";
import { parseOmarchyTheme, readOmarchyPalette } from "../src/ui/omarchy-theme";
import { contrastRatio } from "../src/ui/appearance";
import { Playback } from "../src/player/playback";
import { trackFromUrl } from "../src/player/url";

describe("Stage 6: remote CLI, desktop notifications, MPRIS & Omarchy live theme", () => {
  it("parses --ctl, --bar and --play CLI commands cleanly", () => {
    expect(parseCliArgs(["--bar"])).toEqual({ kind: "bar" });
    expect(parseCliArgs(["--ctl", "status", "--json"])).toEqual({ kind: "ctl", action: "status", json: true });
    expect(parseCliArgs(["--ctl", "next"])).toEqual({ kind: "ctl", action: "next" });
    expect(parseCliArgs(["--ctl", "bogus"]).kind).toBe("invalid");
    expect(parseCliArgs(["--play", "lo-fi beats"])).toEqual({ kind: "run", initialAdd: undefined, initialPlay: "lo-fi beats", overrides: undefined });
  });

  it("serves profile-scoped control socket commands and Waybar/Omarchy bar JSON", async ({ onTestFinished }) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "jukebox-ctl-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const sock = path.join(dir, "control.sock");
    const p = new Playback(null);
    const t = trackFromUrl("https://youtu.be/dQw4w9WgXcQ");
    (p as any).state = { ...p.getState(), track: { ...t, title: "Night Drive", artist: "Neon" }, list: [t], index: 0, paused: false, position: 65, duration: 240, volume: 75, speed: 1.25 };

    const srv = await startControlServer(p, sock);
    try {
      const status = await sendControlCommand("status", sock);
      expect(status?.running).toBe(true);
      expect(status?.state).toBe("playing");
      expect(status?.title).toBe("Night Drive");
      expect(formatStatusLine(status!)).toContain("▶ Night Drive — Neon");
      expect(formatStatusLine(status!)).toContain("1.25×");

      const bar = JSON.parse(formatBarJson(status));
      expect(bar.text).toContain("Night Drive — Neon");
      expect(bar.class).toBe("playing");
      expect(formatBarJson(null)).toBe("");

      const mpris = mprisPayload(p);
      expect(mpris.status).toBe("Playing");
      expect(mpris.lengthUs).toBe(240_000_000);
    } finally {
      srv.close();
      p.quit();
    }
    expect(await sendControlCommand("status", sock)).toBeNull();
  });

  it("rejects truncated control responses at EOF and allows delayed second chunks", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ctl-"));
    const sock = path.join(dir, "ctl.sock");
    let drop = true;
    const server = createServer(conn => conn.once("data", () => {
      conn.write('{"ok":true');
      if (drop) conn.end();
      else setTimeout(() => conn.end(',"status":{"running":true}}\n'), 50);
    }));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sock, resolve);
    });
    try {
      await expect(sendControlCommand("status", sock)).rejects.toThrow("closed before a complete response");
      drop = false;
      expect(await sendControlCommand("status", sock)).toEqual({ running: true });
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("debounces opt-in desktop notifications and builds argv-safe OS commands", async () => {
    vi.useFakeTimers();
    try {
      const mac = notificationCommand("Title\"$(rm -rf)", "Artist", "darwin");
      expect(mac?.cmd).toBe("osascript");
      expect(mac?.args.at(-2)).toBe("Title\"$(rm -rf)");
      const linux = notificationCommand("Title", "Artist", "linux");
      expect(linux?.cmd).toBe("notify-send");

      const calls: [string, string[]][] = [];
      const notifier = createTrackNotifier((cmd, args) => calls.push([cmd, args]), "darwin", 500);
      const t1 = { ...trackFromUrl("https://youtu.be/aaaaaaaaaaa"), title: "Skip 1" };
      const t2 = { ...trackFromUrl("https://youtu.be/bbbbbbbbbbb"), title: "Final Song", artist: "Band" };

      // Off by default -> nothing fires
      notifier.notify(t1, false, false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toHaveLength(0);

      // Rapid skip -> only final song fires
      notifier.notify(t1, true, false);
      notifier.notify(t2, true, false);
      await vi.advanceTimersByTimeAsync(600);
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toContain("Final Song");
      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("parses Omarchy theme colours with WCAG contrast fallbacks", () => {
    const palette = parseOmarchyTheme(`
      foreground = "#e6eef8"
      accent = "#88c0d0"
      color4 = "#81a1c1"
      color2 = "#a3be8c"
      color1 = "#111111"
    `)!;
    expect(palette).toBeTruthy();
    expect(palette.accent).toBe("#88c0d0");
    // Too-dark #111111 color1 must fall back to readable bad role
    expect(contrastRatio(palette.bad, "#10131b")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.selectedText, palette.selection)).toBeGreaterThanOrEqual(4.5);
  });

  it("loads an installed Omarchy theme only on Linux", async ({ onTestFinished }) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jukebox-theme-"));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const dir = path.join(home, ".config", "omarchy", "current", "theme");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "colors.toml"), 'accent = "#88c0d0"');
    expect(readOmarchyPalette(home, "linux")?.accent).toBe("#88c0d0");
    expect(readOmarchyPalette(home, "darwin")).toBeNull();
  });
});
