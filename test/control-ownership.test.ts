import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sendControlCommand, startControlServer } from "../src/player/control-socket";
import { Playback } from "../src/player/playback";

const home = process.env.JUKEBOXCLI_HOME!;

it("derives the same Windows pipe across processes for just one profile", () => {
  const endpoint = (profile: string) => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { controlSocketPath } from "./src/player/control-client.ts";
    Object.defineProperty(process, "platform", { value: "win32" });
    console.log(controlSocketPath());
  `], { encoding: "utf8", env: { ...process.env, JUKEBOXCLI_HOME: profile } }).trim();
  const first = endpoint(home);
  expect(first).toContain("jukeboxcli-ctl-");
  expect(endpoint(home)).toBe(first);
  expect(endpoint(join(home, "other"))).not.toBe(first);
});

it.skipIf(process.platform === "win32")("preserves a live owner, including across repeated close calls", async () => {
  const file = join(home, "live.sock");
  const player = new Playback(null);
  await player.setVolume(42);
  const first = await startControlServer(player, file);
  try {
    await expect(startControlServer(new Playback(null), file)).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect((await sendControlCommand("status", file))?.volume).toBe(42);
  } finally { first.close(); }
  const next = await startControlServer(new Playback(null), file);
  try {
    first.close();
    expect((await sendControlCommand("status", file))?.volume).toBe(100);
  } finally { next.close(); }
});

it.skipIf(process.platform === "win32")("reclaims refused sockets and leaves regular files untouched", async () => {
  const file = join(home, "old.sock");
  const original = join(home, "tmp.sock");
  const abandoned = createServer().listen(original);
  await once(abandoned, "listening");
  renameSync(original, file);
  abandoned.close();
  await once(abandoned, "close");
  const owner = await startControlServer(new Playback(null), file);
  try { expect((await sendControlCommand("status", file))?.running).toBe(true); }
  finally { owner.close(); }
  writeFileSync(file, "keep");
  await expect(startControlServer(new Playback(null), file)).rejects.toMatchObject({ code: "EADDRINUSE" });
  expect(readFileSync(file, "utf8")).toBe("keep");
});
