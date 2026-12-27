import { randomUUID } from "node:crypto";
import { promises as fs, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Serialize snapshots. A synchronous exit flush supersedes all earlier writes. */
export class SnapshotWriter {
  private writes = Promise.resolve();
  private generation = 0;

  constructor(private readonly file: string) {}

  save(contents: string): Promise<void> {
    const generation = this.generation;
    const write = this.writes.then(async () => {
      if (generation !== this.generation) return;
      await fs.mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, contents, { flag: "wx", mode: 0o600 });
        // Don't yield between checking the generation and publishing.
        if (generation === this.generation) renameSync(tmp, this.file);
      } finally {
        await fs.rm(tmp, { force: true });
      }
    });
    this.writes = write.catch(() => {});
    return write;
  }

  saveSync(contents: string): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, contents, { flag: "wx", mode: 0o600 });
      renameSync(tmp, this.file);
      this.generation++;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}
