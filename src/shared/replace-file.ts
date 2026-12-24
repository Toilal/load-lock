import { renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Writes `content` as JSON. Atomic on POSIX: readers never see a partial file. */
export function replaceFile(path: string, content: unknown): void {
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}`);
  try {
    writeFileSync(tmp, JSON.stringify(content, null, 2) + "\n", { mode: 0o644 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* the write error is the one to report */
    }
    throw err;
  }
}
