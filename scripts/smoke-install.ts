// Isolated source-copy → packaged install → reinstall; no real profile/global bin.
import { cp, mkdtemp, readFile, realpath, rename, writeFile, mkdir, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execa } from "execa";
import { HELP_TEXT } from "../src/cli/args";
const root = path.resolve(import.meta.dirname, "..");
const temp = await mkdtemp(path.join(tmpdir(), "jukeboxcli-install-check-"));
const source = path.join(temp, "source checkout"), installHome = path.join(temp, "home"), prefix = path.join(installHome, ".local"), profile = path.join(temp, "profile");
const unusablePrefix = path.join(temp, "configured-prefix-is-a-file");
// Keep the app/user home isolated without discarding setup-node's verified npm
// download cache. npm ci still installs and checks the complete locked tree.
const npmCache = (await execa("npm", ["config", "get", "cache"])).stdout.trim();
await cp(root, source, { recursive: true, filter: file => !path.relative(root, file).split(path.sep).some(part => ["node_modules", ".git", "dist"].includes(part)) });
await mkdir(profile); await mkdir(installHome); await writeFile(unusablePrefix, "not a directory");
await writeFile(path.join(profile, "keep.json"), '{"fixture":"must survive"}');
const env = { ...process.env, HOME: installHome, npm_config_cache: npmCache, npm_config_prefer_offline: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_prefix: unusablePrefix, JUKEBOXCLI_HOME: profile, JUKEBOXCLI_SYSTEM_TOOLS: "1", JUKEBOXCLI_MEDIA_KEYS: "0" };
const initialInstall = await execa("sh", ["./install.sh", "--no-system-deps", "--no-visualizer"], { cwd: source, env, timeout: 180000, stdout: "pipe", stderr: "inherit" });
process.stdout.write(`${initialInstall.stdout}\n`);
assert.match(initialInstall.stdout, /Installing JukeboxCli under .*\.local instead\./);
const command = path.join(prefix, "bin", "jukeboxcli");
await assert.rejects(lstat(path.join(prefix, "bin", "soundcli")), { code: "ENOENT" });
assert.ok((await realpath(command)).startsWith(await realpath(prefix) + path.sep));
const locked = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
const installedInk = JSON.parse(await readFile(path.join(prefix, "lib/node_modules/jukeboxcli/node_modules/ink/package.json"), "utf8"));
assert.equal(installedInk.version, locked.packages["node_modules/ink"].version);
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
// Short-lived commands should have no dependency on the UI bundle.
const ui = path.join(prefix, "lib/node_modules/jukeboxcli/dist/application.js");
await rename(ui, ui + ".hidden");
try {
  // Exercise the installed binary with pipes, preserving newlines and separating
  // stdout (machine-readable responses) from stderr (diagnostics).
  const check = async (args: string[], code: number, out: string, err = "") => {
    const result = await execa(command, args, { env, stripFinalNewline: false, reject: false, timeout: 10000 });
    assert.equal(result.exitCode, code, args.join(" "));
    assert.equal(result.stdout, out);
    assert.equal(result.stderr, err);
  };
  await check(["--version"], 0, pkg.version + "\n");
  await check(["--format", "flac", "-v"], 0, pkg.version + "\n");
  await check(["--help"], 0, HELP_TEXT + "\n");
  await check(["-h"], 0, HELP_TEXT + "\n");
  await check(["--bar"], 0, "\n");
  await check(["--ctl", "status", "--json"], 1, '{"running":false,"state":"stopped"}\n');
  await check(["--ctl", "next"], 1, "", "JukeboxCli is not running.\n");
  await check(["--bad"], 1, "", `unknown argument: --bad\n\n${HELP_TEXT}\n`);
} finally {
  await rename(ui + ".hidden", ui);
}
await rename(source, path.join(temp, "moved source"));
assert.match((await execa(command, ["--help"], { env })).stdout, /--doctor/);
const doctor = await execa(command, ["--doctor"], { env, reject: false });
assert.equal(JSON.parse(doctor.stdout).toolsMode, "system-managed tools (no app downloads/updates)");
assert.equal(await readFile(path.join(profile, "keep.json"), "utf8"), '{"fixture":"must survive"}');
// Reinstall into the same prefix from the moved checkout to exercise replacement.
await execa("sh", ["./install.sh", "--no-system-deps", "--no-visualizer", "--prefix", prefix], { cwd: path.join(temp, "moved source"), env, timeout: 180000, stdout: "inherit", stderr: "inherit" });
assert.equal((await execa(command, ["--version"], { env })).stdout.trim(), pkg.version);
assert.equal(await readFile(path.join(profile, "keep.json"), "utf8"), '{"fixture":"must survive"}');
console.log(`PASS: user-prefix fallback, independent package, path spaces, source relocation, reinstall, profile preservation. Fixtures: ${temp}`);
