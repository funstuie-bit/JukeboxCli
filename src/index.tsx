import { parseCliArgs, HELP_TEXT } from "./cli/args";

const ALT_LEAVE = "\x1b[?1049l"; // restore the normal screen

// A music TUI must never die from a stray background async error (e.g. an mpv
// IPC command that rejected after the file unloaded). Swallow unhandled
// rejections and keep playing; writing to stderr would corrupt the Ink render.
process.on("unhandledRejection", () => {});

// A truly-uncaught sync error is fatal, but at least leave the terminal usable
// (restore the normal screen) instead of a garbled alternate buffer.
process.on("uncaughtException", (err) => {
  try {
    if (process.stdout.isTTY) process.stdout.write(ALT_LEAVE);
  } catch {
    // ignore
  }
  console.error(err);
  process.exit(1);
});

async function main(): Promise<void> {
  const command = parseCliArgs(process.argv.slice(2));

  if (command.kind === "ctl" || command.kind === "bar") {
    try {
      const { sendControlCommand, formatStatusLine, formatBarJson } = await import("./player/control-client");
      const status = await sendControlCommand(command.kind === "bar" ? "status" : command.action);
      if (command.kind === "bar") {
        console.log(formatBarJson(status));
        return;
      }
      if (!status) {
        if (command.json) console.log(JSON.stringify({ running: false, state: "stopped" }));
        else console.error("JukeboxCli is not running.");
        process.exitCode = 1;
        return;
      }
      console.log(command.json ? JSON.stringify(status, null, 2) : formatStatusLine(status));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }

  if (command.kind === "version") {
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const pkg = require("../package.json") as { version: string };
    console.log(pkg.version);
    return;
  }

  if (command.kind === "help") {
    console.log(HELP_TEXT);
    return;
  }

  if (command.kind === "invalid") {
    console.error(`unknown argument: ${command.arg}\n`);
    console.error(HELP_TEXT);
    process.exitCode = 1;
    return;
  }

  // Keep the UI and installers out of short-lived status and control commands.
  const { runApplication } = await import("./application.js");
  await runApplication(command, ALT_LEAVE);
}

main().catch((err: unknown) => {
  try {
    if (process.stdout.isTTY) process.stdout.write(ALT_LEAVE);
  } catch {
    // ignore
  }
  console.error(err);
  process.exit(1);
});
