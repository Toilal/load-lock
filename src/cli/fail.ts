/** Ends the command with a message on stderr. The default code is that of a usage error. */
export function fail(msg: string, code = 64): never {
  process.stderr.write(`load-lock: ${msg}\n`);
  process.exit(code);
}
