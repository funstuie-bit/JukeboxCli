import { describe, it, expect } from "vitest";
import { parseCliArgs, HELP_TEXT } from "../src/cli/args";

describe("parseCliArgs", () => {
  it("installs the Linux companion without opening the player", () => {
    expect(parseCliArgs(["--install-linux-visualizer"])).toEqual({ kind: "install-linux-visualizer" });
  });
  it("requires an explicit known pack for downloads or selection", () => {
    expect(parseCliArgs(["--install-preset-pack", "cream-of-the-crop"])).toEqual({ kind: "install-preset-pack" });
    expect(parseCliArgs(["--preset-pack", "classic"])).toEqual({ kind: "preset-pack", pack: "classic" });
    expect(parseCliArgs(["--preset-pack", "combined"])).toEqual({ kind: "preset-pack", pack: "combined" });
    for (const args of [["--install-preset-pack"], ["--install-preset-pack", "unknown"], ["--preset-pack", "../other"], ["--preset-pack", "classic", "extra"]]) {
      expect(parseCliArgs(args).kind).toBe("invalid");
    }
  });
  it("runs the dashboard with no args", () => {
    expect(parseCliArgs([])).toEqual({ kind: "run" });
  });

  it("recognizes version flags", () => {
    expect(parseCliArgs(["--version"])).toEqual({ kind: "version" });
    expect(parseCliArgs(["-v"])).toEqual({ kind: "version" });
  });

  it("recognizes help flags", () => {
    expect(parseCliArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["-h"])).toEqual({ kind: "help" });
  });

  it("treats a single positional as a link or handle to add", () => {
    expect(parseCliArgs(["https://soundcloud.com/somehandle"])).toEqual({
      kind: "run",
      initialAdd: "https://soundcloud.com/somehandle",
    });
    expect(parseCliArgs(["somehandle"])).toEqual({
      kind: "run",
      initialAdd: "somehandle",
    });
  });

  it("rejects unknown double-dash flags", () => {
    expect(parseCliArgs(["--unknown-flag"])).toEqual({ kind: "invalid", arg: "--unknown-flag" });
  });

  it.each([
    [["--format", "mp3"], { audioFormat: "mp3" }],
    [["--format=flac"], { audioFormat: "flac" }],
    [["--cookies", "~/cookies.txt"], { cookiesFile: "~/cookies.txt" }],
    [["--output-dir", "~/Music/MyLibrary"], { libraryDir: "~/Music/MyLibrary" }],
    [["--quality", "5"], { audioQuality: "5" }],
    [["--sleep", "2", "--max-sleep", "10"], { sleepInterval: 2, maxSleepInterval: 10 }],
    [["--output-template", "~/Music/%(title)s.%(ext)s"], { outputTemplate: "~/Music/%(title)s.%(ext)s" }],
  ] as const)("parses %j", (args, overrides) => {
    expect(parseCliArgs([...args])).toEqual({ kind: "run", initialAdd: undefined, overrides });
  });

  it("combines flags with a link argument", () => {
    expect(parseCliArgs(["--format", "mp3", "https://youtube.com/watch?v=abc"])).toEqual({
      kind: "run",
      initialAdd: "https://youtube.com/watch?v=abc",
      overrides: { audioFormat: "mp3" },
    });
  });

  it("help text mentions the link pass-through", () => {
    expect(HELP_TEXT).toContain("jukeboxcli <link>");
    expect(HELP_TEXT).not.toContain("soundcli <link>");
  });

  it("help text mentions new flags", () => {
    expect(HELP_TEXT).toContain("--format");
    expect(HELP_TEXT).toContain("--cookies");
    expect(HELP_TEXT).toContain("--output-dir");
  });
});
