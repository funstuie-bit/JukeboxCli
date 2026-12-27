import { copyFile, mkdir, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execa } from "execa";
import { parseCliArgs } from "../src/cli/args";
describe("installation entry points", () => {
  it("parses doctor without opening the player", () => expect(parseCliArgs(["--doctor"])).toEqual({ kind: "doctor" }));
  it("rejects invalid options before running dependency installers", async () => {
    const dir = process.env.JUKEBOXCLI_HOME!;
    await copyFile("install.sh", path.join(dir, "install.sh"));
    await mkdir(path.join(dir, "scripts"), { recursive: true });
    for (const name of ["install-linux-deps.sh", "install-mpv.sh"]) {
      await writeFile(path.join(dir, "scripts", name), "touch started; exit 99\n");
    }
    for (const args of [["--bad"], ["--prefix"], ["--prefix", "relative"], ["--prefix", ""]]) {
      const result = await execa("sh", ["install.sh", ...args], { cwd: dir, reject: false });
      expect(result.exitCode).toBe(2);
      expect(await readdir(dir)).not.toContain("started");
    }
  });
});
