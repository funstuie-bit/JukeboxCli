// Verifies the real mpv IPC player: load a file, read position/duration, pause.
//   npx tsx scripts/smoke-mpv.ts <audio file longer than three seconds>
import assert from "node:assert/strict";
import { polling } from "./smoke-wait";
import { detectMpv } from "../src/bin/binaries";
import { Playback } from "../src/player/playback";
import type { Track } from "../src/library/types";

const mpv = await detectMpv();
console.log("detected mpv:", mpv ?? "(none)");
if (!mpv) process.exit(1);

const file = process.argv[2];
assert(file, "Pass an audio file longer than three seconds.");

const track: Track = {
  id: "t",
  source: "youtube",
  sourceTrackId: "t",
  title: "Me at the zoo",
  artist: "jawed",
  filePath: file,
  addedAt: new Date().toISOString(),
};

const pb = new Playback(mpv, () => { throw Error("Unexpected external playback"); });
const wait = polling(8000, 50, () => pb.getState().error ?? "mpv did not advance or pause");
try {
  await pb.setVolume(0);
  await pb.play(track, [track]);
  await wait(() => pb.getState().position > 0 && pb.getState().duration > 0);
  assert.equal(pb.getState().engine, "mpv");
  await pb.togglePause();
  await wait(() => pb.getState().paused);
  assert(!pb.getState().error);
  console.log("mpv player OK");
} finally {
  pb.quit();
}
