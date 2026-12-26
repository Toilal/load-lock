/** Reads a file that is not trusted: a regular one, within a size. */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/** What is wrong with a file, in fixed words and numbers: never what it holds. */
export class FileProblem extends Error {}

/** `path` is not a link: resolve it first. */
export function readRegularFile(path: string, maxBytes: number): string {
  // Without O_NONBLOCK, opening a named pipe waits for a writer.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new FileProblem("it is not a regular file");
    if (stat.size > maxBytes) throw new FileProblem(`it is larger than ${maxBytes / 1024} KiB`);
    const buffer = Buffer.alloc(stat.size);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length; length += read) read = readSync(fd, buffer, length, buffer.length - length, null);
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}
