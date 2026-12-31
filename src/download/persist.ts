import { promises as fs } from "node:fs";
import { SnapshotWriter } from "../util/snapshot";
import { queueFile } from "../config/paths";
import type { Library } from "../library/library";
import { libId, SOURCE_LABELS, type SourceId } from "../library/types";
import {
  isSoundcloudTombstone,
  SOUNDCLOUD_LIKED_TITLE,
} from "../sources/soundcloud";
import type { SourceTrack } from "../sources/types";
import { isValidStageName, isValidStageRecord, type StageRecord } from "../ytdlp/stage";
import type { QueueItem } from "./queue";

/** The unfinished part of a download we save to disk so it survives a restart. */
export interface PersistedItem {
  source: SourceId;
  sourceLabel: string;
  track: SourceTrack;
  status: "pending" | "paused";
  /** Spotify-only: carried so an unverified-match flag survives a restart. */
  unverifiedMatch?: boolean;
  /** Validated relative `.jukebox-stage-<hex>` names so explicit discard cleans
   *  up partials even after a restart or audio format / libraryDir change. */
  stageNames?: string[];
  /** Verified ownership records (exact dir, dev/ino, or merged files) so
   *  restore/cancel/resume never touch unowned conflict partials after a move. */
  stageRecords?: StageRecord[];
}

interface QueueSnapshot {
  version: 1;
  items: PersistedItem[];
}

/**
 * The unfinished items worth persisting. Downloading items become "pending"
 * (they resume from their .part next launch); done/skipped/error/canceled drop.
 */
export function snapshotItems(items: QueueItem[]): PersistedItem[] {
  const out: PersistedItem[] = [];
  for (const i of items) {
    if (i.status === "pending" || i.status === "downloading" || i.status === "paused") {
      const stageNames = i.stageNames?.filter(isValidStageName);
      const stageRecords = i.stageRecords?.filter(isValidStageRecord);
      out.push({
        source: i.source,
        sourceLabel: i.sourceLabel,
        track: i.track,
        status: i.status === "paused" ? "paused" : "pending",
        unverifiedMatch: i.unverifiedMatch,
        ...(stageNames?.length ? { stageNames } : {}),
        ...(stageRecords?.length ? { stageRecords } : {}),
      });
    }
  }
  return out;
}

/**
 * Drop anything that already landed in the library (finished before a crash),
 * plus SoundCloud liked-feed tombstones persisted before the enumeration
 * filter existed (deleted tracks that 404 forever; restoring them
 * re-manufactures failures). Scoped to the likes feed to mirror enumeration:
 * bare api-v2 URLs inside real sets are kept, since yt-dlp resolves those
 * during download.
 */
export function restorableItems(
  persisted: PersistedItem[],
  library: Library,
  needsWork: (item: PersistedItem) => boolean = () => false,
): PersistedItem[] {
  return persisted.filter(
    (p) =>
      validItem(p) &&
      (!library.has(libId(p.source, p.track.id, p.track.owner)) || needsWork(p)) &&
      !(
        p.source === "soundcloud" &&
        p.track.playlistTitle === SOUNDCLOUD_LIKED_TITLE &&
        isSoundcloudTombstone({
          url: p.track.downloadUrl,
          title: p.track.title,
        })
      ),
  );
}

const writer = new SnapshotWriter(queueFile);

function serialize(items: QueueItem[]): string {
  const snapshot: QueueSnapshot = { version: 1, items: snapshotItems(items) };
  return JSON.stringify(snapshot, null, 2);
}

export async function saveQueue(items: QueueItem[]): Promise<void> {
  await writer.save(serialize(items));
}

export function saveQueueSync(items: QueueItem[]): void {
  writer.saveSync(serialize(items));
}

function validItem(item: PersistedItem): boolean {
  const track = item?.track;
  return !!track && typeof item.source === "string" && Object.hasOwn(SOURCE_LABELS, item.source) &&
    typeof item.sourceLabel === "string" && !!item.sourceLabel &&
    !/[\\/]/.test(item.sourceLabel) && !/^\.{1,2}$/.test(item.sourceLabel) &&
    (item.status === "pending" || item.status === "paused") &&
    typeof track.id === "string" && !!track.id.trim() &&
    typeof track.title === "string" && typeof track.downloadUrl === "string" && !!track.downloadUrl &&
    [track.artist, track.album, track.owner, track.playlistTitle].every(
      value => value === undefined || typeof value === "string",
    ) &&
    [track.duration, track.position].every(value => value === undefined || Number.isFinite(value)) &&
    (item.unverifiedMatch === undefined || typeof item.unverifiedMatch === "boolean") &&
    (item.stageNames === undefined ||
      (Array.isArray(item.stageNames) && item.stageNames.every(isValidStageName))) &&
    (item.stageRecords === undefined ||
      (Array.isArray(item.stageRecords) && item.stageRecords.every(isValidStageRecord)));
}

export async function loadQueue(): Promise<PersistedItem[]> {
  try {
    const raw = await fs.readFile(queueFile, "utf8");
    const parsed = JSON.parse(raw) as QueueSnapshot;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.items)) {
      return parsed.items.filter(validItem);
    }
  } catch {
    // missing or invalid: nothing to restore
  }
  return [];
}
