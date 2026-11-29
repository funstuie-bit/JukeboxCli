import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../config/paths";
import { cleanText } from "../util/format";
import { isHttpUrl, isStream, streamMetadata, type PlayableTrack, type StreamTrack } from "./media";
import type { Track as LibraryTrack } from "../library/types";

const WATCH_LATER_CAP = 500;
const SAVED_PLAYLISTS_CAP = 100;
const SAVED_PLAYLIST_ITEMS_CAP = 1000;

export const watchLaterFile = path.join(paths.data, "watch-later.json");
export const savedPlaylistsFile = path.join(paths.data, "saved-playlists.json");

export interface SavedEntry {
  id: string;
  addedAt: string;
  stream?: StreamTrack;
  localTitle?: string;
}

export interface SavedQueuePlaylist {
  id: string;
  name: string;
  createdAt: string;
  entries: SavedEntry[];
}

function validStream(t: unknown): StreamTrack | undefined {
  if (!t || typeof t !== "object") return undefined;
  const s = t as StreamTrack;
  if (s.kind !== "stream" || typeof s.id !== "string" || !isHttpUrl(s.streamUrl) || typeof s.title !== "string" || typeof s.sourceTrackId !== "string") return undefined;
  if (!["youtube", "soundcloud", "spotify", "link", "local"].includes(s.source)) return undefined;
  return streamMetadata(s);
}

function toSavedEntry(track: PlayableTrack): SavedEntry {
  return {
    id: track.id,
    addedAt: new Date().toISOString(),
    ...(isStream(track) ? { stream: streamMetadata(track) } : { localTitle: cleanText(track.title).slice(0, 200) }),
  };
}

export function resolveSavedEntry(entry: SavedEntry, resolveLocal: (id: string) => LibraryTrack | undefined): PlayableTrack | undefined {
  return resolveLocal(entry.id) ?? entry.stream;
}

async function writeAtomicJson(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, file);
}

/** Strictly local Watch Later list — zero YouTube account writes. */
export class WatchLaterStore {
  private entries: SavedEntry[] = [];
  private chain: Promise<void> = Promise.resolve();
  private version = 0;
  private listeners = new Set<() => void>();

  private constructor(entries: SavedEntry[], private file?: string) {
    this.entries = entries;
  }

  static empty(): WatchLaterStore { return new WatchLaterStore([]); }

  static async load(file = watchLaterFile): Promise<WatchLaterStore> {
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"));
      if (parsed?.version === 1 && Array.isArray(parsed.entries)) {
        const entries: SavedEntry[] = parsed.entries.slice(0, WATCH_LATER_CAP).flatMap((raw: any) => {
          if (!raw || typeof raw.id !== "string" || typeof raw.addedAt !== "string") return [];
          const stream = validStream(raw.stream);
          return [{ id: raw.id, addedAt: raw.addedAt, ...(stream ? { stream } : {}), ...(typeof raw.localTitle === "string" ? { localTitle: raw.localTitle.slice(0, 200) } : {}) }];
        });
        return new WatchLaterStore(entries, file);
      }
    } catch { /* fresh */ }
    return new WatchLaterStore([], file);
  }

  getVersion(): number { return this.version; }
  onChange(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private notify(): void { this.version++; for (const fn of this.listeners) fn(); }

  all(): SavedEntry[] { return [...this.entries]; }
  has(id: string): boolean { return this.entries.some(e => e.id === id); }

  toggle(track: PlayableTrack): boolean {
    if (this.has(track.id)) {
      this.remove(track.id);
      return false;
    }
    this.add(track);
    return true;
  }

  add(track: PlayableTrack): void {
    const entry = toSavedEntry(track);
    this.entries = [entry, ...this.entries.filter(e => e.id !== track.id)].slice(0, WATCH_LATER_CAP);
    this.notify();
    void this.persist();
  }

  remove(id: string): void {
    const next = this.entries.filter(e => e.id !== id);
    if (next.length === this.entries.length) return;
    this.entries = next;
    this.notify();
    void this.persist();
  }

  clear(): void {
    if (!this.entries.length) return;
    this.entries = [];
    this.notify();
    void this.persist();
  }

  private persist(): Promise<void> {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    this.chain = this.chain.then(() => writeAtomicJson(file, { version: 1, entries: this.entries })).catch(() => {});
    return this.chain;
  }

  async flush(): Promise<void> { await this.chain; }
}

/** Local mixed-source playlists created from the active listening queue (no downloads triggered). */
export class SavedPlaylistsStore {
  private playlists: SavedQueuePlaylist[] = [];
  private chain: Promise<void> = Promise.resolve();
  private version = 0;
  private listeners = new Set<() => void>();

  private constructor(playlists: SavedQueuePlaylist[], private file?: string) {
    this.playlists = playlists;
  }

  static empty(): SavedPlaylistsStore { return new SavedPlaylistsStore([]); }

  static async load(file = savedPlaylistsFile): Promise<SavedPlaylistsStore> {
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"));
      if (parsed?.version === 1 && Array.isArray(parsed.playlists)) {
        const playlists: SavedQueuePlaylist[] = parsed.playlists.slice(0, SAVED_PLAYLISTS_CAP).flatMap((p: any) => {
          if (!p || typeof p.id !== "string" || typeof p.name !== "string" || !Array.isArray(p.entries)) return [];
          const entries: SavedEntry[] = p.entries.slice(0, SAVED_PLAYLIST_ITEMS_CAP).flatMap((raw: any) => {
            if (!raw || typeof raw.id !== "string") return [];
            const stream = validStream(raw.stream);
            return [{ id: raw.id, addedAt: typeof raw.addedAt === "string" ? raw.addedAt : new Date().toISOString(), ...(stream ? { stream } : {}) }];
          });
          return [{ id: p.id, name: cleanText(p.name).slice(0, 120) || "Saved Queue", createdAt: typeof p.createdAt === "string" ? p.createdAt : new Date().toISOString(), entries }];
        });
        return new SavedPlaylistsStore(playlists, file);
      }
    } catch { /* fresh */ }
    return new SavedPlaylistsStore([], file);
  }

  getVersion(): number { return this.version; }
  onChange(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private notify(): void { this.version++; for (const fn of this.listeners) fn(); }

  all(): SavedQueuePlaylist[] { return [...this.playlists]; }

  saveQueue(name: string, tracks: readonly PlayableTrack[]): SavedQueuePlaylist {
    if (!tracks.length) throw Error("Queue is empty — nothing to save.");
    const cleanName = cleanText(name).trim().slice(0, 120) || `Queue · ${new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`;
    const playlist: SavedQueuePlaylist = {
      id: `qpl:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
      name: cleanName,
      createdAt: new Date().toISOString(),
      entries: tracks.slice(0, SAVED_PLAYLIST_ITEMS_CAP).map(toSavedEntry),
    };
    this.playlists = [playlist, ...this.playlists].slice(0, SAVED_PLAYLISTS_CAP);
    this.notify();
    void this.persist();
    return playlist;
  }

  remove(id: string): void {
    const next = this.playlists.filter(p => p.id !== id);
    if (next.length === this.playlists.length) return;
    this.playlists = next;
    this.notify();
    void this.persist();
  }

  private persist(): Promise<void> {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    this.chain = this.chain.then(() => writeAtomicJson(file, { version: 1, playlists: this.playlists })).catch(() => {});
    return this.chain;
  }

  async flush(): Promise<void> { await this.chain; }
}
