#!/usr/bin/env node
// Scoped Linux MPRIS2 D-Bus helper for JukeboxCli.
// Connects directly to the session D-Bus socket and owns
// org.mpris.MediaPlayer2.jukeboxcli (or .instance<pid>) only while parent
// stdin stays open; exits cleanly on EOF without installing any daemon.
import net from "node:net";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

function machineId() {
  for (const file of ["/var/lib/dbus/machine-id", "/etc/machine-id"]) {
    try {
      const id = readFileSync(file, "utf8").trim();
      if (/^[0-9a-f]{32}$/.test(id)) return id;
    } catch { /* Try the other system location. */ }
  }
}

const BUS_PRIMARY = "org.mpris.MediaPlayer2.jukeboxcli";
const OBJECT_PATH = "/org/mpris/MediaPlayer2";
const IFACE_ROOT = "org.mpris.MediaPlayer2";
const IFACE_PLAYER = "org.mpris.MediaPlayer2.Player";
const IFACE_PROPS = "org.freedesktop.DBus.Properties";
const IFACE_INTROSPECT = "org.freedesktop.DBus.Introspectable";
const IFACE_PEER = "org.freedesktop.DBus.Peer";

const INTROSPECT_XML = `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node name="/org/mpris/MediaPlayer2">
  <interface name="org.freedesktop.DBus.Introspectable">
    <method name="Introspect"><arg name="xml_data" type="s" direction="out"/></method>
  </interface>
  <interface name="org.freedesktop.DBus.Peer">
    <method name="Ping"/>
    <method name="GetMachineId"><arg name="machine_uuid" type="s" direction="out"/></method>
  </interface>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="property_name" type="s" direction="in"/>
      <arg name="value" type="v" direction="out"/>
    </method>
    <method name="GetAll">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="properties" type="a{sv}" direction="out"/>
    </method>
    <method name="Set">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="property_name" type="s" direction="in"/>
      <arg name="value" type="v" direction="in"/>
    </method>
    <signal name="PropertiesChanged">
      <arg name="interface_name" type="s"/>
      <arg name="changed_properties" type="a{sv}"/>
      <arg name="invalidated_properties" type="as"/>
    </signal>
  </interface>
  <interface name="org.mpris.MediaPlayer2">
    <property name="CanQuit" type="b" access="read"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="HasTrackList" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
    <property name="SupportedUriSchemes" type="as" access="read"/>
    <property name="SupportedMimeTypes" type="as" access="read"/>
  </interface>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="Pause"/>
    <method name="PlayPause"/>
    <method name="Stop"/>
    <method name="Play"/>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Rate" type="d" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Volume" type="d" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="MinimumRate" type="d" access="read"/>
    <property name="MaximumRate" type="d" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
    <property name="CanControl" type="b" access="read"/>
  </interface>
</node>
`;

const emit = (obj) => {
  try { process.stdout.write(JSON.stringify(obj) + "\n"); } catch {}
};

// --- Minimal D-Bus little-endian wire writer ---
class Writer {
  constructor() { this.chunks = []; this.pos = 0; }
  pad(align) {
    const rem = this.pos % align;
    if (rem) {
      const n = align - rem;
      this.chunks.push(Buffer.alloc(n));
      this.pos += n;
    }
  }
  byte(v) { this.chunks.push(Buffer.from([v & 0xff])); this.pos += 1; }
  uint32(v) {
    this.pad(4);
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v >>> 0, 0);
    this.chunks.push(b);
    this.pos += 4;
  }
  bool(v) { this.uint32(v ? 1 : 0); }
  int64(v) {
    this.pad(8);
    const b = Buffer.alloc(8);
    b.writeBigInt64LE(BigInt(Math.trunc(Number.isFinite(v) ? v : 0)), 0);
    this.chunks.push(b);
    this.pos += 8;
  }
  double(v) {
    this.pad(8);
    const b = Buffer.alloc(8);
    b.writeDoubleLE(Number.isFinite(v) ? v : 0, 0);
    this.chunks.push(b);
    this.pos += 8;
  }
  string(s) {
    const utf8 = Buffer.from(String(s), "utf8");
    this.uint32(utf8.length);
    this.chunks.push(utf8, Buffer.from([0]));
    this.pos += utf8.length + 1;
  }
  signature(s) {
    const ascii = Buffer.from(String(s), "ascii");
    this.byte(ascii.length);
    this.chunks.push(ascii, Buffer.from([0]));
    this.pos += ascii.length + 1;
  }
  variant(sig, writeVal) {
    this.signature(sig);
    writeVal(this);
  }
  array(elemAlign, writeElems) {
    this.pad(4);
    const lenBuf = Buffer.alloc(4);
    this.chunks.push(lenBuf);
    this.pos += 4;
    this.pad(elemAlign);
    const start = this.pos;
    writeElems(this);
    lenBuf.writeUInt32LE(this.pos - start, 0);
  }
  stringArray(items) {
    this.array(4, () => { for (const s of items) this.string(s); });
  }
  dictEntry(key, sig, writeVal) {
    this.pad(8);
    this.string(key);
    this.variant(sig, writeVal);
  }
  toBuffer() { return Buffer.concat(this.chunks, this.pos); }
}

// --- Minimal D-Bus wire reader ---
class Reader {
  constructor(buf, le = true, offset = 0) { this.buf = buf; this.le = le; this.pos = offset; }
  pad(align) {
    const rem = this.pos % align;
    if (rem) this.pos += align - rem;
  }
  byte() { return this.buf[this.pos++]; }
  uint32() {
    this.pad(4);
    const v = this.le ? this.buf.readUInt32LE(this.pos) : this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  string() {
    const len = this.uint32();
    const s = this.buf.toString("utf8", this.pos, this.pos + len);
    this.pos += len + 1;
    return s;
  }
  signature() {
    const len = this.byte();
    const s = this.buf.toString("ascii", this.pos, this.pos + len);
    this.pos += len + 1;
    return s;
  }
  skipSimple(sig) {
    if (sig === "y") { this.pos += 1; }
    else if (sig === "n" || sig === "q") { this.pad(2); this.pos += 2; }
    else if (sig === "b" || sig === "i" || sig === "u" || sig === "h") { this.pad(4); this.pos += 4; }
    else if (sig === "x" || sig === "t" || sig === "d") { this.pad(8); this.pos += 8; }
    else if (sig === "s" || sig === "o") { this.string(); }
    else if (sig === "g") { this.signature(); }
  }
}

function buildMessage({ type, serial, flags = 0, fields, signature = "", body = Buffer.alloc(0) }) {
  const w = new Writer();
  w.byte(0x6c); // 'l' little-endian
  w.byte(type);
  w.byte(flags);
  w.byte(1); // protocol version
  w.uint32(body.length);
  w.uint32(serial);
  const allFields = signature ? [...fields, [8, "g", (wr) => wr.signature(signature)]] : fields;
  w.array(8, () => {
    for (const [code, sig, writeVal] of allFields) {
      w.pad(8);
      w.byte(code);
      w.variant(sig, writeVal);
    }
  });
  w.pad(8);
  const header = w.toBuffer();
  return body.length ? Buffer.concat([header, body]) : header;
}

function parseMessage(buf) {
  if (buf.length < 16) return null;
  const le = buf[0] === 0x6c;
  const type = buf[1];
  const flags = buf[2];
  const bodyLen = le ? buf.readUInt32LE(4) : buf.readUInt32BE(4);
  const serial = le ? buf.readUInt32LE(8) : buf.readUInt32BE(8);
  const fieldsLen = le ? buf.readUInt32LE(12) : buf.readUInt32BE(12);
  const headerEnd = 16 + fieldsLen;
  const paddedHeaderEnd = (headerEnd + 7) & ~7;
  const totalLen = paddedHeaderEnd + bodyLen;
  if (buf.length < totalLen) return null;

  const r = new Reader(buf, le, 16);
  const headers = {};
  while (r.pos < headerEnd) {
    r.pad(8);
    const code = r.byte();
    const sig = r.signature();
    if (sig === "s" || sig === "o") headers[code] = r.string();
    else if (sig === "g") headers[code] = r.signature();
    else if (sig === "u") headers[code] = r.uint32();
    else r.skipSimple(sig);
  }
  return {
    totalLen,
    le,
    type,
    flags,
    serial,
    path: headers[1],
    iface: headers[2],
    member: headers[3],
    replySerial: headers[5],
    sender: headers[7],
    signature: headers[8] ?? "",
    body: buf.subarray(paddedHeaderEnd, totalLen),
  };
}

function resolveSessionSocket() {
  const addr = process.env.DBUS_SESSION_BUS_ADDRESS;
  if (addr) {
    for (const entry of addr.split(";")) {
      if (!entry.startsWith("unix:")) continue;
      const params = entry.slice(5).split(",");
      for (const kv of params) {
        const eq = kv.indexOf("=");
        if (eq < 0) continue;
        const k = kv.slice(0, eq);
        const v = decodeURIComponent(kv.slice(eq + 1));
        if (k === "path" && v) return v;
        if (k === "abstract" && v) return `\0${v}`;
      }
    }
  }
  const runtime = process.env.XDG_RUNTIME_DIR || (process.getuid ? `/run/user/${process.getuid()}` : "");
  return runtime ? `${runtime}/bus` : null;
}

// --- MPRIS2 state & property marshalling ---
let state = {
  status: "Stopped",
  title: "",
  artist: "",
  album: "",
  lengthUs: 0,
  positionUs: 0,
  volume: 1,
  rate: 1,
};

function writeMetadata(w) {
  w.array(8, () => {
    // The internal ID may contain a local path. Expose only a D-Bus-safe identifier.
    const trackPath = state.status === "Stopped"
      ? "/org/mpris/MediaPlayer2/TrackList/NoTrack"
      : "/org/jukeboxcli/track/t" + createHash("sha256").update(state.trackId || state.title).digest("hex");
    w.dictEntry("mpris:trackid", "o", (wr) => wr.string(trackPath));
    if (state.lengthUs > 0) {
      w.dictEntry("mpris:length", "x", (wr) => wr.int64(state.lengthUs));
    }
    if (state.title) {
      w.dictEntry("xesam:title", "s", (wr) => wr.string(state.title));
    }
    if (state.artist) {
      w.dictEntry("xesam:artist", "as", (wr) => wr.stringArray([state.artist]));
    }
    if (state.album) {
      w.dictEntry("xesam:album", "s", (wr) => wr.string(state.album));
    }
  });
}

function rootProperty(name) {
  switch (name) {
    case "CanQuit": return ["b", (w) => w.bool(false)];
    case "CanRaise": return ["b", (w) => w.bool(false)];
    case "HasTrackList": return ["b", (w) => w.bool(false)];
    case "Identity": return ["s", (w) => w.string("JukeboxCli")];
    case "DesktopEntry": return ["s", (w) => w.string("jukeboxcli")];
    case "SupportedUriSchemes": return ["as", (w) => w.stringArray([])];
    case "SupportedMimeTypes": return ["as", (w) => w.stringArray([])];
    default: return null;
  }
}

function playerProperty(name) {
  switch (name) {
    case "PlaybackStatus": return ["s", (w) => w.string(state.status || "Stopped")];
    case "Rate": return ["d", (w) => w.double(state.rate > 0 ? state.rate : 1)];
    case "MinimumRate": return ["d", (w) => w.double(0.5)];
    case "MaximumRate": return ["d", (w) => w.double(2.0)];
    case "Metadata": return ["a{sv}", writeMetadata];
    case "Volume": return ["d", (w) => w.double(Math.max(0, Math.min(1, Number.isFinite(state.volume) ? state.volume : 1)))];
    case "Position": return ["x", (w) => w.int64(Math.max(0, state.positionUs || 0))];
    case "CanGoNext": return ["b", (w) => w.bool(true)];
    case "CanGoPrevious": return ["b", (w) => w.bool(true)];
    case "CanPlay": return ["b", (w) => w.bool(true)];
    case "CanPause": return ["b", (w) => w.bool(true)];
    case "CanSeek": return ["b", (w) => w.bool(false)];
    case "CanControl": return ["b", (w) => w.bool(true)];
    default: return null;
  }
}

const ROOT_KEYS = ["CanQuit", "CanRaise", "HasTrackList", "Identity", "DesktopEntry", "SupportedUriSchemes", "SupportedMimeTypes"];
const PLAYER_KEYS = ["PlaybackStatus", "Rate", "MinimumRate", "MaximumRate", "Metadata", "Volume", "Position", "CanGoNext", "CanGoPrevious", "CanPlay", "CanPause", "CanSeek", "CanControl"];

function propertyLookup(iface, prop) {
  if (iface === IFACE_ROOT) return rootProperty(prop);
  if (iface === IFACE_PLAYER) return playerProperty(prop);
  return null;
}

// --- Session D-Bus connection ---
let nextSerial = 1;
let socket = null;
let authenticated = false;
let busReady = false;
let ownedName = BUS_PRIMARY;
let helloSerial = 0;
let requestSerial = 0;
let fallbackSerial = 0;
let rxBuf = Buffer.alloc(0);

function send(msg) {
  if (socket && !socket.destroyed && socket.writable) {
    try { socket.write(msg); } catch {}
  }
}

function sendReply(req, signature = "", body = Buffer.alloc(0)) {
  if (req.flags & 1) return; // NO_REPLY_EXPECTED
  const fields = [[5, "u", (w) => w.uint32(req.serial)]];
  if (req.sender) fields.push([6, "s", (w) => w.string(req.sender)]);
  send(buildMessage({ type: 2, serial: nextSerial++, fields, signature, body }));
}

function sendError(req, errorName, message) {
  if (req.flags & 1) return;
  const w = new Writer();
  w.string(message);
  const fields = [
    [4, "s", (wr) => wr.string(errorName)],
    [5, "u", (wr) => wr.uint32(req.serial)],
  ];
  if (req.sender) fields.push([6, "s", (wr) => wr.string(req.sender)]);
  send(buildMessage({ type: 3, serial: nextSerial++, fields, signature: "s", body: w.toBuffer() }));
}

function callDbus(member, signature = "", body = Buffer.alloc(0)) {
  const serial = nextSerial++;
  send(buildMessage({
    type: 1,
    serial,
    fields: [
      [1, "o", (w) => w.string("/org/freedesktop/DBus")],
      [2, "s", (w) => w.string("org.freedesktop.DBus")],
      [3, "s", (w) => w.string(member)],
      [6, "s", (w) => w.string("org.freedesktop.DBus")],
    ],
    signature,
    body,
  }));
  return serial;
}

function requestBusName(name) {
  const w = new Writer();
  w.string(name);
  w.uint32(4); // DBUS_NAME_FLAG_DO_NOT_QUEUE
  return callDbus("RequestName", "su", w.toBuffer());
}

function emitPropertiesChanged() {
  if (!busReady) return;
  const w = new Writer();
  w.string(IFACE_PLAYER);
  w.array(8, () => {
    for (const key of ["PlaybackStatus", "Metadata", "Volume", "Rate"]) {
      const [sig, writeVal] = playerProperty(key);
      w.dictEntry(key, sig, writeVal);
    }
  });
  w.stringArray([]);
  send(buildMessage({
    type: 4,
    serial: nextSerial++,
    fields: [
      [1, "o", (wr) => wr.string(OBJECT_PATH)],
      [2, "s", (wr) => wr.string(IFACE_PROPS)],
      [3, "s", (wr) => wr.string("PropertiesChanged")],
    ],
    signature: "sa{sv}as",
    body: w.toBuffer(),
  }));
}

function handleMethodCall(msg) {
  if (msg.iface === IFACE_PEER) {
    if (msg.member === "Ping") { sendReply(msg); return; }
    if (msg.member === "GetMachineId") {
      const id = machineId();
      if (!id) return sendError(msg, "org.freedesktop.DBus.Error.Failed", "No machine ID available");
      const w = new Writer();
      w.string(id);
      sendReply(msg, "s", w.toBuffer());
      return;
    }
  }
  if (msg.iface === IFACE_INTROSPECT && msg.member === "Introspect") {
    const w = new Writer();
    w.string(INTROSPECT_XML);
    sendReply(msg, "s", w.toBuffer());
    return;
  }
  if (msg.path !== OBJECT_PATH) {
    sendError(msg, "org.freedesktop.DBus.Error.UnknownObject", `No such object: ${msg.path ?? ""}`);
    return;
  }
  if (msg.iface === IFACE_PROPS) {
    const r = new Reader(msg.body, msg.le, 0);
    if (msg.member === "Get" && msg.signature === "ss") {
      const iface = r.string();
      const prop = r.string();
      const entry = propertyLookup(iface, prop);
      if (!entry) {
        sendError(msg, "org.freedesktop.DBus.Error.UnknownProperty", `Unknown property ${iface}.${prop}`);
        return;
      }
      const w = new Writer();
      w.variant(entry[0], entry[1]);
      sendReply(msg, "v", w.toBuffer());
      return;
    }
    if (msg.member === "GetAll" && msg.signature === "s") {
      const iface = r.string();
      const keys = iface === IFACE_ROOT ? ROOT_KEYS : iface === IFACE_PLAYER ? PLAYER_KEYS : null;
      if (!keys) {
        sendError(msg, "org.freedesktop.DBus.Error.UnknownInterface", `Unknown interface ${iface}`);
        return;
      }
      const w = new Writer();
      w.array(8, () => {
        for (const key of keys) {
          const [sig, writeVal] = propertyLookup(iface, key);
          w.dictEntry(key, sig, writeVal);
        }
      });
      sendReply(msg, "a{sv}", w.toBuffer());
      return;
    }
    if (msg.member === "Set") {
      sendError(msg, "org.freedesktop.DBus.Error.PropertyReadOnly", "Property is read-only");
      return;
    }
  }
  if (msg.iface === IFACE_PLAYER) {
    const map = {
      PlayPause: "play-pause",
      Play: "play",
      Pause: "pause",
      Next: "next",
      Previous: "prev",
      Stop: "stop",
    };
    const action = map[msg.member];
    if (action) {
      emit({ type: action });
      sendReply(msg);
      return;
    }
  }
  sendError(msg, "org.freedesktop.DBus.Error.UnknownMethod", `Unknown method ${msg.iface ?? ""}.${msg.member ?? ""}`);
}

function handleMessage(msg) {
  if (msg.type === 1) {
    handleMethodCall(msg);
    return;
  }
  if (msg.type === 2) {
    if (msg.replySerial === helloSerial) {
      requestSerial = requestBusName(BUS_PRIMARY);
    } else if (msg.replySerial === requestSerial || msg.replySerial === fallbackSerial) {
      const code = msg.body.length >= 4 ? (msg.le ? msg.body.readUInt32LE(0) : msg.body.readUInt32BE(0)) : 0;
      if (code === 1 || code === 4) {
        busReady = true;
        emit({ type: "ready", name: ownedName });
      } else if (msg.replySerial === requestSerial) {
        ownedName = `${BUS_PRIMARY}.instance${process.pid}`;
        fallbackSerial = requestBusName(ownedName);
      } else {
        emit({ type: "unavailable" });
      }
    }
  } else if (msg.type === 3 && (msg.replySerial === helloSerial || msg.replySerial === requestSerial || msg.replySerial === fallbackSerial)) {
    emit({ type: "unavailable" });
  }
}

function processBusData(chunk) {
  rxBuf = Buffer.concat([rxBuf, chunk]);
  if (!authenticated) {
    const nl = rxBuf.indexOf("\r\n");
    if (nl < 0) return;
    const line = rxBuf.subarray(0, nl).toString("ascii");
    rxBuf = rxBuf.subarray(nl + 2);
    if (!line.startsWith("OK ")) {
      emit({ type: "unavailable" });
      socket?.destroy();
      return;
    }
    authenticated = true;
    send(Buffer.from("BEGIN\r\n", "ascii"));
    helloSerial = callDbus("Hello");
  }
  while (rxBuf.length >= 16) {
    const msg = parseMessage(rxBuf);
    if (!msg) break;
    rxBuf = rxBuf.subarray(msg.totalLen);
    handleMessage(msg);
  }
}

const socketPath = resolveSessionSocket();
if (!socketPath) {
  emit({ type: "unavailable" });
} else {
  try {
    socket = net.createConnection(socketPath);
    socket.on("connect", () => {
      const uid = process.getuid ? String(process.getuid()) : "1000";
      const hexUid = Buffer.from(uid, "ascii").toString("hex");
      send(Buffer.from(`\0AUTH EXTERNAL ${hexUid}\r\n`, "ascii"));
    });
    socket.on("data", processBusData);
    socket.on("error", () => {
      if (!busReady) emit({ type: "unavailable" });
    });
  } catch {
    emit({ type: "unavailable" });
  }
}

let inBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  inBuf = (inBuf + chunk).slice(-8192);
  const lines = inBuf.split("\n");
  inBuf = lines.pop() ?? "";
  for (const line of lines) {
    try {
      const next = JSON.parse(line);
      const changed =
        next.trackId !== state.trackId ||
        next.status !== state.status ||
        next.title !== state.title ||
        next.artist !== state.artist ||
        next.album !== state.album ||
        next.lengthUs !== state.lengthUs ||
        next.volume !== state.volume ||
        next.rate !== state.rate;
      state = { ...state, ...next };
      if (changed) emitPropertiesChanged();
    } catch {}
  }
});

const shutdown = () => {
  try { socket?.destroy(); } catch {}
  process.exit(0);
};
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.stdout.on("error", shutdown);
