import { render } from "ink";
import { ThemeProvider } from "@inkjs/ui";
import { App } from "./ui/App";
import { uiTheme } from "./ui/theme";
import type { CliCommand } from "./cli/args";

const ALT_ENTER = "\x1b[?1049h\x1b[H"; // enter alternate screen buffer, home cursor
const PASTE_ENTER = "\x1b[?2004h"; // keep a terminal paste together as one input event
const PASTE_LEAVE = "\x1b[?2004l";

// Terminal tab title: save the shell's title on the xterm title stack, set
// ours, and pop the old one back on exit. Terminals without the stack just
// ignore the push/pop and keep our title, which is still the right look.
const TITLE_PUSH = "\x1b[22;0t";
const TITLE_SET = "\x1b]0;♪ JukeboxCli\x07";
const TITLE_POP = "\x1b[23;0t";

type ApplicationCommand = Exclude<CliCommand, { kind: "ctl" | "bar" | "version" | "help" | "invalid" }>;

export async function runApplication(command: ApplicationCommand, altLeave: string): Promise<void> {
  if (command.kind === "install-linux-visualizer") {
    try {
      const { installLinuxVisualizer } = await import("./player/linux-visualizer-install");
      await installLinuxVisualizer(console.log);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  if (command.kind === "install-preset-pack" || command.kind === "preset-pack") {
    try {
      if (process.platform !== "linux") throw Error("These preset-pack commands currently support Linux only.");
      const { installPresetPack, preparePresetPack, presetPackLabel } = await import("./player/linux-preset-packs");
      const { loadConfig, saveConfig } = await import("./config/config");
      const pack = command.kind === "install-preset-pack" ? command.pack ?? "cream-of-the-crop" : command.pack;
      if (command.kind === "install-preset-pack") await installPresetPack(command.pack ?? "cream-of-the-crop", console.log);
      await preparePresetPack(pack);
      await saveConfig({ ...await loadConfig(), fullscreenPresetPack: pack });
      console.log(`${presetPackLabel(pack)} selected. Close any open fullscreen window, then press F in Now Playing.`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  if (command.kind === "install-visualizer") {
    const { installMacVisualizer } = await import("./player/macos-visualizer-install");
    await installMacVisualizer(console.log);
    return;
  }

  if (command.kind === "doctor") {
    const { installationReport } = await import("./cli/doctor");
    const report = await installationReport();
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  // Run the dashboard in the alternate screen so it updates in place like a
  // real TUI (no scrollback, no snapping to the bottom on each keystroke).
  const useAlt = Boolean(process.stdout.isTTY);
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    if (useAlt) {
      try {
        process.stdout.write(PASTE_LEAVE + altLeave + TITLE_POP);
      } catch {
        // ignore
      }
    }
  };

  if (useAlt) {
    // Readline disables bracketed paste before launching a command. Turn it
    // back on before the graphics probe: otherwise a large paste arrives in
    // arbitrary chunks, one of which can look like a standalone shortcut
    // (notably q) and return the rest of the paste to the shell after exit.
    process.stdout.write(TITLE_PUSH + TITLE_SET + ALT_ENTER + PASTE_ENTER);
    process.on("exit", restore);
  }

  const { startMemoryLogging } = await import("./diagnostics/memory");
  const stopMemoryLogging = startMemoryLogging();
  try {
    const { probeGraphics, enableGraphics } = await import("./player/graphics");
    if (await probeGraphics()) enableGraphics();
    const graphics = await import("./player/graphics");
    let flushStores: (() => Promise<void>) | undefined;
    let app: ReturnType<typeof render> | undefined;
    const renderer = graphics.createGraphicsRenderer(() => app?.waitUntilRenderFlush() ?? Promise.resolve(), () => graphics.graphicsPainter);
    try {
      app = render(
        <ThemeProvider theme={uiTheme}>
          <App registerFlush={flush => { flushStores = flush; }} initialAdd={command.initialAdd} initialPlay={command.initialPlay} initialOverrides={command.overrides} />
        </ThemeProvider>,
        {
          // Sixel images occupy terminal cells. Updating only changed text lines
          // keeps Foot from erasing and repainting the cover on every visualizer
          // frame, which previously made otherwise-sharp artwork flash.
          incrementalRendering: true,
          onRender: renderer.onRender,
        },
      );
      await app.waitUntilExit();
      // Ink can also exit directly (Ctrl+C). Drain pending writes before process.exit.
      await flushStores?.();
    } finally { renderer.dispose(); graphics.graphicsPainter?.clear(); }
  } finally {
    stopMemoryLogging();
    restore();
  }

  // Force-exit so dangling handles (timers, mpv, watcher) don't hang the terminal
  process.exit(0);
}
