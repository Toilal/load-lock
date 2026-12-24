import { renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PRIVATE_FILE_MODE } from "./permissions.js";

/** Writes `content` as JSON, readable by the user only. Atomic on POSIX: readers never see a partial file. */
export function replaceFile(path: string, content: unknown): void {
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}`);
  try {
    writeFileSync(tmp, JSON.stringify(content, null, 2) + "\n", { mode: PRIVATE_FILE_MODE });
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
