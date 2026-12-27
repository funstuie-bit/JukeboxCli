// Run from either built checkout with node scripts/bench-cli.mjs.
// Each sample starts a new Node process in a disposable profile.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

const home = await mkdtemp("/tmp/jb-cli-");
const run = promisify(execFile);
const options = { env: { ...process.env, JUKEBOXCLI_HOME: home }, timeout: 6000 };
const median = values => values.sort((a, b) => a - b)[values.length >> 1].toFixed(2);
let delay = 0;
let drop = false;
const server = createServer(socket => socket.once("data", request => {
  assert.equal(JSON.parse(request).action, "status");
  if (drop) return socket.end('{"ok"');
  const status = { running: true, state: "playing", title: "Fixture", position: 130,
    duration: 245, volume: 70, speed: 1, live: false, queueCount: 10000 };
  setTimeout(() => socket.end(JSON.stringify({ ok: true, status }) + "\n"), delay);
}));

async function measure(label, args, check, count = 7) {
  const times = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    const result = await run(process.execPath, ["dist/index.js", ...args], options)
      .catch(error => { if (drop && error.code === 1) return error; throw error; });
    times.push(performance.now() - start);
    check(result);
  }
  console.log(label, median(times), "ms median of", count);
}

try {
  await measure("version", ["--version"], r => assert.match(r.stdout, /^\d+\./));
  await measure("idle bar", ["--bar"], r => assert.equal(r.stdout, "\n"));
  const cpu = [], rss = [];
  const probe = "process.on('exit', () => console.log(JSON.stringify(process.resourceUsage())))";
  for (let i = 0; i < 5; i++) {
    const { stdout } = await run(process.execPath,
      ["--import", "data:text/javascript," + encodeURIComponent(probe), "dist/index.js", "--bar"], options);
    const usage = JSON.parse(stdout);
    cpu.push((usage.userCPUTime + usage.systemCPUTime) / 1000);
    rss.push(usage.maxRSS / 1024);
  }
  console.log("idle bar medians", median(cpu), "ms CPU,", median(rss), "MiB peak RSS");
  await mkdir(join(home, "temp"));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(join(home, "temp/control.sock"), resolve);
  });
  const check = r => assert.equal(JSON.parse(r.stdout).class, "playing");
  await measure("connected bar", ["--bar"], check);
  delay = 120;
  await measure("120 ms delay", ["--bar"], check);
  drop = true;
  await measure("truncated reply", ["--bar"], r => {
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Control socket/);
  }, 3);
} finally {
  server.close();
  await rm(home, { recursive: true, force: true });
}
