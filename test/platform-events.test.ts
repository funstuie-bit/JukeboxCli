import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import net from "node:net";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

it("Linux observer reports logind events and removes its owned monitor on parent EOF",async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),"jukebox-logind-")), pidFile=path.join(dir,"pid");
  await writeFile(path.join(dir,"dbus-monitor"),`#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(process.env.JUKEBOX_TEST_PID,String(process.pid));console.log('signal PrepareForSleep\\n   boolean true\\n   boolean false');setInterval(()=>{},1000);`,{mode:0o755});
  const child=spawn(process.execPath,[path.resolve("native/platform-events/linux.mjs")],{env:{...process.env,PATH:`${dir}:${process.env.PATH}`,JUKEBOX_TEST_PID:pidFile},stdio:["pipe","pipe","pipe"]});
  let output="", owned:number|undefined;
  child.stdout.on("data",d=>{output+=d;});
  const exited=new Promise<void>(resolve=>child.once("exit",()=>resolve()));
  const wait=async(predicate:()=>boolean)=>{const until=Date.now()+4000;while(!predicate()){if(Date.now()>until)throw Error("Platform helper timed out");await new Promise(r=>setTimeout(r,20));}};
  try {
    await wait(()=>output.includes('"wake"')); owned=Number(await readFile(pidFile,"utf8"));
    expect(output).toContain('"ready-linux"');expect(output).toContain('"sleep"');
    child.stdin.end(); await Promise.race([exited,new Promise((_,reject)=>setTimeout(()=>reject(Error("Helper did not exit")),4000).unref())]);
    await wait(()=>{try{process.kill(owned!,0);return false;}catch{return true;}});
    owned=undefined;
  } finally {child.kill("SIGTERM");if(owned)try{process.kill(owned,"SIGTERM");}catch{} await rm(dir,{recursive:true,force:true});}
});

it.each([false, true])("Linux MPRIS2 serves metadata and methods (name taken %s)", async taken => {
  if (process.platform === "win32") return;
  const dir = await mkdtemp(path.join(os.tmpdir(), "jukebox-mpris-"));
  const sockPath = path.join(dir, "bus");
  const buildMsg = (type: number, serial: number, fields: [number, string, Buffer][], sig = "", body = Buffer.alloc(0)) => {
    const pad = (len: number, align: number) => (align - (len % align)) % align;
    const chunks: Buffer[] = [];
    let pos = 0;
    const push = (b: Buffer) => { chunks.push(b); pos += b.length; };
    const align = (a: number) => { const n = pad(pos, a); if (n) push(Buffer.alloc(n)); };
    const u32 = (v: number) => { align(4); const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); push(b); };
    const sigBuf = (s: string) => { const a = Buffer.from(s, "ascii"); push(Buffer.from([a.length])); push(a); push(Buffer.from([0])); };
    push(Buffer.from([0x6c, type, 0, 1]));
    u32(body.length); u32(serial);
    const allFields = sig ? [...fields, [8, "g", Buffer.concat([Buffer.from([sig.length]), Buffer.from(sig, "ascii"), Buffer.from([0])])] as [number, string, Buffer]] : fields;
    align(4);
    const lenBuf = Buffer.alloc(4); push(lenBuf); align(8);
    const start = pos;
    for (const [code, fsig, fval] of allFields) { align(8); push(Buffer.from([code])); sigBuf(fsig); if (fsig === "u" || fsig === "s" || fsig === "o") align(4); push(fval); }
    lenBuf.writeUInt32LE(pos - start, 0);
    align(8);
    if (body.length) push(body);
    return Buffer.concat(chunks);
  };
  const dbusStr = (s: string) => { const u = Buffer.from(s, "utf8"); const b = Buffer.alloc(4 + u.length + 1); b.writeUInt32LE(u.length, 0); u.copy(b, 4); return b; };
  const dbusU32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); return b; };

  const seenBodies: string[] = [];
  const replies = new Set<number>();
  let serverSerial = 100;
  let clientConn: net.Socket | undefined;
  const server = net.createServer((conn) => {
    clientConn = conn;
    let buf = Buffer.alloc(0);
    let authed = false;
    conn.on("data", (chunk) => {
      buf = Buffer.concat([buf, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      if (!authed) {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        buf = buf.subarray(nl + 2);
        conn.write("OK 0123456789abcdef\r\n");
        authed = true;
        return;
      }
      if (buf.subarray(0, 7).toString("ascii") === "BEGIN\r\n") buf = buf.subarray(7);
      while (buf.length >= 16) {
        const bodyLen = buf.readUInt32LE(4), serial = buf.readUInt32LE(8), fieldsLen = buf.readUInt32LE(12);
        const total = ((16 + fieldsLen + 7) & ~7) + bodyLen;
        if (buf.length < total) break;
        const pkt = buf.subarray(0, total);
        buf = buf.subarray(total);
        const text = pkt.toString("utf8");
        seenBodies.push(text);
        // The helper puts the uint32 ReplySerial field first on successful replies.
        if (pkt[1] === 2 && pkt[16] === 5) replies.add(pkt.readUInt32LE(20));
        if (text.includes("Hello")) {
          conn.write(buildMsg(2, serverSerial++, [[5, "u", dbusU32(serial)]], "s", dbusStr(":1.99")));
        } else if (text.includes("RequestName")) {
          conn.write(buildMsg(2, serverSerial++, [[5, "u", dbusU32(serial)]], "u", dbusU32(taken && !text.includes(".instance") ? 3 : 1)));
        }
      }
    });
  });

  await new Promise<void>((res) => server.listen(sockPath, res));
  const child = spawn(process.execPath, [path.resolve("native/platform-events/mpris.mjs")], {
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${sockPath}` },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (d) => { stdout += d.toString(); });
  const exited = new Promise<number | null>((res) => child.once("exit", res));
  const wait = async (pred: () => boolean) => {
    const end = Date.now() + 4000;
    while (!pred()) { if (Date.now() > end) throw Error(`MPRIS test timed out; stdout=${stdout}`); await new Promise((r) => setTimeout(r, 20)); }
  };

  try {
    await wait(() => stdout.includes('"type":"ready"'));
    expect(stdout).toContain(taken ? ".instance" + child.pid : 'jukeboxcli"');
    expect(seenBodies.some((s) => s.includes("org.mpris.MediaPlayer2.jukeboxcli"))).toBe(true);

    const track = { status: "Playing", title: "Track One", artist: "Artist", album: "Album", lengthUs: 120_000_000, positionUs: 10_000_000 };
    const sendTrack = (trackId: string) => child.stdin.write(JSON.stringify({ ...track, trackId }) + "\n");
    sendTrack("local:/private/one");
    await wait(() => seenBodies.some((s) => s.includes("PropertiesChanged") && s.includes("Track One")));

    sendTrack("local:/private/two");
    const paths = () => seenBodies.filter(s => s.includes("Track One")).map(s => s.match(/\/org\/jukeboxcli\/track\/t[0-9a-f]+/)?.[0]);
    await wait(() => paths().length >= 2);
    expect(new Set(paths()).size).toBe(2);
    expect(seenBodies.join("")).not.toContain("local:/private");
    const playPause = serverSerial++;
    clientConn!.write(buildMsg(1, playPause, [
      [1, "o", dbusStr("/org/mpris/MediaPlayer2")],
      [2, "s", dbusStr("org.mpris.MediaPlayer2.Player")],
      [3, "s", dbusStr("PlayPause")],
      [7, "s", dbusStr(":1.1")],
    ]));
    await wait(() => stdout.includes('"type":"play-pause"') && replies.has(playPause));

    child.stdin.end();
    const code = await Promise.race([exited, new Promise<never>((_, rej) => setTimeout(() => rej(Error("MPRIS helper did not exit")), 4000))]);
    expect(code).toBe(0);
  } finally {
    child.kill("SIGTERM");
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
