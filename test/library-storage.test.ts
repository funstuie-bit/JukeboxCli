import { afterEach, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { Library } from "../src/library/library";
import { libraryIndexFile } from "../src/config/paths";

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(libraryIndexFile, { force: true });
});

const track = (id: string) => ({ id, title: id, source: "local" as const,
  sourceTrackId: id, filePath: `${id}.mp3`, addedAt: new Date().toISOString() });

it("never writes the disk-backed index from Library.empty", async () => {
  const real = await Library.load();
  await real.upsert(track("original"));
  real.flushSync();
  const memory = Library.empty();
  await memory.upsert(track("fixture"));
  memory.flushSync();
  expect((await Library.load()).all().map(t => t.id)).toEqual(["original"]);
});

it.each([false, true])("recovers after a failed index write (exit flush = %s)", async flush => {
  const db = await Library.load();
  const write = vi.spyOn(fs, "writeFile").mockRejectedValueOnce(new Error("disk full"));
  await db.upsert(track("first"));
  await vi.waitFor(() => expect(write).toHaveBeenCalled(), { timeout: 2000 });
  if (flush) db.flushSync();
  else await db.upsert(track("second"));
  await vi.waitFor(async () => {
    const saved = await Library.load();
    expect(saved.has("first")).toBe(true);
    expect(saved.has("second")).toBe(!flush);
  }, { timeout: 2000 });
});
