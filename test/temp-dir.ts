import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

/** Own the root even if further fixture setup fails or children are renamed. */
export async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jukeboxcli-fixture-"));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
