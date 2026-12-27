import { promises as fs } from "node:fs";
import path from "node:path";

// Keep the recovery copy outside staging so a failed rollback survives caller cleanup.
export async function replaceDirectory(ready: string, target: string) {
  const backup = await fs.mkdtemp(target + ".backup-");
  const previous = path.join(backup, "previous");
  let preserve = false;
  try {
    let moved = false;
    try {
      await fs.rename(target, previous);
      moved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      await fs.rename(ready, target);
    } catch (error) {
      if (moved) {
        try { await fs.rename(previous, target); }
        catch (restoreError) {
          preserve = true;
          throw new AggregateError([error, restoreError], "Could not restore the previous installation. Backup at " + previous);
        }
      }
      throw error;
    }
  } finally {
    if (!preserve) await fs.rm(backup, { recursive: true, force: true });
  }
}
