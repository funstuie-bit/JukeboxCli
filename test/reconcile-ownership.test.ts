import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Library } from "../src/library/library";
import { reconcileLibrary } from "../src/library/reconcile";
import { track } from "./library-track";
import { tempDir } from "./temp-dir";

afterEach(() => { vi.restoreAllMocks(); });

async function duplicates() {
  const dir = await tempDir();
  const library = Library.empty();
  const first = track({ filePath: join(dir, "first.mp3"), fileSize: 5 });
  const second = track({
    id: "youtube:y", sourceTrackId: "y", addedAt: "2024-03-01",
    filePath: join(dir, "second.mp3"), fileSize: 5,
  });
  for (const row of [first, second]) await fs.writeFile(row.filePath, "audio");
  await library.upsertMany([first, second]);
  return { dir, library, second };
}

it.each([
  ["local", "EIO"], ["local", "ENOENT"], ["inferred", ""], ["pending", ""],
])("protects %s aliases during duplicate cleanup (%s)", async (kind, code) => {
  const { dir, library, second } = await duplicates();
  const alias = join(dir, "alias.mp3");
  await fs.symlink(second.filePath, alias);
  await library.upsert(track({
    id: "alias", title: "Other", filePath: alias, fileSize: 5,
    source: kind === "local" ? "local" : "youtube",
    preserveOriginal: kind === "inferred", pendingOwnerMove: kind === "pending",
  }));
  if (kind === "local") {
    const resolve = fs.realpath;
    vi.spyOn(fs, "realpath").mockImplementation(async (...args) => {
      if (args[0] === alias) throw Object.assign(new Error("unavailable"), { code });
      return resolve(...args);
    });
  }
  expect(await reconcileLibrary(library, undefined, dir)).toMatchObject({
    deletedFiles: 0, mergedDuplicates: 0,
  });
  await expect(fs.readFile(alias, "utf8")).resolves.toBe("audio");
  expect(library.get(second.id)).toBeDefined();
  if (kind === "local") {
    vi.restoreAllMocks();
    await reconcileLibrary(library, undefined, dir);
    expect(library.get(second.id)?.preserveOriginal).toBe(true);
  }
});

it("retains a duplicate awaiting owner migration", async () => {
  const { dir, library, second } = await duplicates();
  await library.upsert({ ...second, pendingOwnerMove: true });
  await reconcileLibrary(library, undefined, dir);
  expect(library.get(second.id)?.pendingOwnerMove).toBe(true);
  await expect(fs.readFile(second.filePath, "utf8")).resolves.toBe("audio");
});

it("keeps a concurrent update while resolving local aliases", async () => {
  const { dir, library, second } = await duplicates();
  const alias = join(dir, "local.mp3");
  await fs.symlink(second.filePath, alias);
  await library.upsert(track({ id: "local", source: "local", filePath: alias }));
  const updated = { ...second, title: "New title" };
  const resolve = fs.realpath;
  vi.spyOn(fs, "realpath").mockImplementation(async (...args) => {
    if (args[0] === second.filePath) await library.upsert(updated);
    return resolve(...args);
  });
  await reconcileLibrary(library, undefined, dir);
  expect(library.get(second.id)?.title).toBe(updated.title);
});

it("retains a same-size replacement observed while comparing duplicate files", async () => {
  const { dir, library, second } = await duplicates();
  const replacement = join(dir, "new.tmp");
  await fs.writeFile(replacement, "audio");
  const stat = fs.lstat;
  let changed = false;
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    const result = await stat(...args);
    if (!changed && args[0] === second.filePath) {
      changed = true;
      await fs.rename(replacement, second.filePath);
    }
    return result;
  });
  await reconcileLibrary(library, undefined, dir);
  expect(changed).toBe(true);
  await expect(fs.readFile(second.filePath, "utf8")).resolves.toBe("audio");
  expect(library.get(second.id)?.preserveOriginal).toBe(true);
});

it("rechecks aliases retargeted after the initial ownership scan", async () => {
  const { dir, library, second } = await duplicates();
  const alias = join(dir, "local.mp3");
  const original = join(dir, "unrelated.bin");
  await fs.writeFile(original, "other");
  await fs.symlink(original, alias);
  await library.upsert(track({ id: "local", source: "local", filePath: alias }));
  const resolve = fs.realpath;
  let changed = false;
  vi.spyOn(fs, "realpath").mockImplementation(async (...args) => {
    const result = await resolve(...args);
    if (!changed && args[0] === alias) {
      changed = true;
      await fs.unlink(alias);
      await fs.symlink(second.filePath, alias);
    }
    return result;
  });
  await reconcileLibrary(library, undefined, dir);
  expect(changed).toBe(true);
  await expect(fs.readFile(alias, "utf8")).resolves.toBe("audio");
});
