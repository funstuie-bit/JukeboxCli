import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/** Serialize source snapshots. Each flush observes the latest queued write,
 * and a failed write leaves the queue usable for the next snapshot. */
export class SourceStoreFile {
  private pending: Promise<Error | undefined> = Promise.resolve(undefined);

  constructor(private readonly file?: string) {}

  save(snapshot: object): void {
    const file = this.file;
    if (!file) return;
    this.pending = this.pending.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600, flag: "wx" });
        await fs.rename(tmp, file);
      } catch (error) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
      return undefined;
    }).catch((error: Error) => error);
  }

  async flush(): Promise<void> {
    const error = await this.pending;
    if (error) throw error;
  }
}
