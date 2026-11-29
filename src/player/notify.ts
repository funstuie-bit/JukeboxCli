import { execFile } from "node:child_process";
import { cleanText } from "../util/format";
import type { PlayableTrack } from "./media";

export type NotificationRunner = (cmd: string, args: string[]) => void;

function defaultRunner(cmd: string, args: string[]): void {
  try {
    const child = execFile(cmd, args, { timeout: 3000 }, () => {});
    child.unref?.();
  } catch { /* best effort only */ }
}

/** Build argv-safe notification command for macOS or Linux (zero shell interpolation). */
export function notificationCommand(
  title: string,
  body: string,
  platform: NodeJS.Platform = process.platform,
): { cmd: string; args: string[] } | null {
  const safeTitle = cleanText(title).slice(0, 120);
  const safeBody = cleanText(body).slice(0, 200);
  if (!safeTitle) return null;
  if (platform === "darwin") {
    return {
      cmd: "osascript",
      args: [
        "-e", "on run argv",
        "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
        "-e", "end run",
        "--", safeTitle, safeBody || "JukeboxCli",
      ],
    };
  }
  if (platform === "linux") {
    return {
      cmd: "notify-send",
      args: ["--app-name=JukeboxCli", "--transient", "--", safeTitle, safeBody || "JukeboxCli"],
    };
  }
  return null;
}

/** Debounced opt-in track-change desktop notifier. Off by default; never fires on rapid skips. */
export function createTrackNotifier(
  runner: NotificationRunner = defaultRunner,
  platform: NodeJS.Platform = process.platform,
  debounceMs = 750,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastNotifiedId: string | undefined;

  return {
    notify(track: PlayableTrack | null, enabled: boolean, powerSaving = false): void {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!enabled || powerSaving || !track || track.id === lastNotifiedId) return;
      if (runner === defaultRunner && process.env.NODE_ENV === "test") return;
      timer = setTimeout(() => {
        timer = null;
        lastNotifiedId = track.id;
        const spec = notificationCommand(track.title, track.artist ? `${track.artist}${track.album ? ` · ${track.album}` : ""}` : "JukeboxCli", platform);
        if (spec) runner(spec.cmd, spec.args);
      }, debounceMs);
      timer.unref?.();
    },
    dispose(): void {
      if (timer) { clearTimeout(timer); timer = null; }
    },
  };
}
