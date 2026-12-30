/**
 * Splits a shell command line into its commands and their words, without
 * running nor expanding anything. What it does not know, such as a loop or a
 * here-document, makes the whole line unparsable.
 */

export interface Word {
  /** Without its quotes; an expansion is left as written. */
  text: string;
  /** The shell makes something else of it: a variable, a command, a pattern. */
  expands?: true;
  /** Some of it is quoted or escaped. */
  quoted?: true;
}

export interface SimpleCommand {
  words: Word[];
  /** Each as its operator then its target. */
  redirections: string[];
  /** What `( … )` or `{ …; }` runs, instead of words. */
  group?: { pipelines: Pipeline[]; subshell: boolean };
}

/** The commands of a pipeline, with the operator between it and the one before. */
export interface Pipeline {
  after?: "&&" | "||" | ";" | "&";
  commands: SimpleCommand[];
}

class Unparsable extends Error {}

const MAX_NESTING = 50;
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function", "coproc", "{", "}", "[[", "!"]);

/** Undefined for a line that cannot be parsed, or that runs nothing. A group cannot be, unless `groups` is given. */
export function parseShell(line: string, { groups = false } = {}): Pipeline[] | undefined {
  try {
    const pipelines = new Reader(line, groups).pipelines();
    return pipelines.length ? pipelines : undefined;
  } catch (err) {
    if (err instanceof Unparsable) return undefined;
    throw err;
  }
}

class Reader {
  private at = 0;

  /** What ends each of the groups that are open. */
  private readonly closers: (")" | "}")[] = [];

  constructor(private readonly line: string, private readonly groups: boolean) {}

  pipelines(): Pipeline[] {
    const all: Pipeline[] = [];
    let after: Pipeline["after"];
    while (this.skipBlanks(true) && !this.closes()) {
      const commands = [this.command()];
      while (this.takes("|&") || (!this.sees("||") && this.takes("|"))) {
        this.skipBlanks(true);
        commands.push(this.command());
      }
      all.push({ ...(all.length ? { after } : {}), commands });
      after = this.separator();
    }
    if (after === "&&" || after === "||") throw new Unparsable();
    return all;
  }

  private separator(): Pipeline["after"] {
    for (const op of ["&&", "||", "&", ";", "\n"] as const) {
      if (!this.takes(op)) continue;
      if (op === ";" && this.sees(";")) throw new Unparsable();
      return op === "\n" ? ";" : op;
    }
    if (this.at < this.line.length && !this.closes()) throw new Unparsable();
    return undefined;
  }

  private closes(): boolean {
    const closer = this.closers.at(-1);
    return closer === "}" ? /^\}(?:[\s;&|<>)]|$)/.test(this.line.slice(this.at, this.at + 2)) : closer === ")" && this.sees(closer);
  }

  private group(): SimpleCommand["group"] {
    const open = this.groups && /^(?:\((?!\()|\{(?=\s))/.exec(this.line.slice(this.at, this.at + 2))?.[0];
    if (!open) return undefined;
    if (this.closers.length >= MAX_NESTING) throw new Unparsable();
    this.closers.push(open === "(" ? ")" : "}");
    this.at++;
    const pipelines = this.pipelines();
    if (!pipelines.length || !this.closes()) throw new Unparsable();
    this.at++;
    this.closers.pop();
    return { pipelines, subshell: open === "(" };
  }

  private command(): SimpleCommand {
    this.skipBlanks(false);
    const group = this.group();
    const command: SimpleCommand = { words: [], redirections: [], ...(group && { group }) };
    while (this.skipBlanks(false)) {
      const redirection = /^(?:&>>?|\d*(?:>>|>&|>\||>|<&|<>|<))/.exec(this.line.slice(this.at, this.at + 12))?.[0];
      if (redirection) {
        this.at += redirection.length;
        // A here-document, or the output of a command taken as a file.
        if (this.sees("<") || this.sees("(")) throw new Unparsable();
        this.skipBlanks(false);
        command.redirections.push(redirection + this.word().text);
      } else if (/[|&;\n]/.test(this.line[this.at]) || this.endsSubshell()) {
        break;
      } else {
        if (group) throw new Unparsable();
        const word = this.word();
        if (!command.words.length && !word.quoted && RESERVED.has(word.text)) throw new Unparsable();
        command.words.push(word);
      }
    }
    if (!command.words.length && !group) throw new Unparsable();
    return command;
  }

  private endsSubshell(): boolean {
    return this.closers.at(-1) === ")" && this.sees(")");
  }

  private word(): Word {
    const { line } = this;
    const start = this.at;
    let text = "";
    let expands = false;
    let quoted = false;
    const copy = (end: number) => {
      text += line.slice(this.at, end);
      this.at = end;
    };
    for (; this.at < line.length && !/[\s|&;<>]/.test(line[this.at]) && !this.endsSubshell(); ) {
      const c = line[this.at];
      if (c === "(" || c === ")") throw new Unparsable();
      if (c === "\\") {
        quoted = true;
        if (line[this.at + 1] !== "\n") text += line[this.at + 1] ?? "";
        this.at += 2;
      } else if (c === "'") {
        quoted = true;
        const end = line.indexOf("'", this.at + 1);
        if (end === -1) throw new Unparsable();
        text += line.slice(this.at + 1, end);
        this.at = end + 1;
      } else if (c === '"') {
        quoted = true;
        const end = closing(line, this.at + 1, '"');
        for (this.at++; this.at < end - 1; ) {
          const expansion = expansionEnd(line, this.at);
          if (line[this.at] === "\\" && /[$`"\\\n]/.test(line[this.at + 1])) {
            if (line[this.at + 1] !== "\n") text += line[this.at + 1];
            this.at += 2;
          } else {
            expands ||= expansion !== undefined;
            copy(expansion ?? this.at + 1);
          }
        }
        this.at = end;
      } else {
        const expansion = expansionEnd(line, this.at);
        expands ||= expansion !== undefined || /[*?[{]/.test(c);
        copy(expansion ?? this.at + 1);
      }
    }
    if (this.at === start) throw new Unparsable();
    return { text, ...(expands ? { expands } : {}), ...(quoted ? { quoted } : {}) };
  }

  /** Whether something is left on the line, or in the text with `lines`. */
  private skipBlanks(lines: boolean): boolean {
    for (;;) {
      const blanks = (lines ? /(?:\s|\\\n)*/y : /(?:[^\S\n]|\\\n)*/y);
      blanks.lastIndex = this.at;
      this.at += blanks.exec(this.line)![0].length;
      if (!this.sees("#")) return this.at < this.line.length;
      const end = this.line.indexOf("\n", this.at);
      this.at = end === -1 ? this.line.length : end;
      if (!lines) return this.at < this.line.length;
    }
  }

  private sees(text: string): boolean {
    return this.line.startsWith(text, this.at);
  }

  private takes(text: string): boolean {
    const seen = this.sees(text);
    if (seen) this.at += text.length;
    return seen;
  }
}

/** Where the expansion that starts at `at` ends, if one does. */
function expansionEnd(line: string, at: number, depth = 0): number | undefined {
  if (line[at] === "`") return closing(line, at + 1, "`", depth);
  if (line[at] !== "$") return undefined;
  const next = line[at + 1];
  if (next === "(") return closing(line, at + 2, ")", depth);
  if (next === "{") return closing(line, at + 2, "}", depth);
  if (next === "'") return closing(line, at + 2, "'", depth);
  const name = /[A-Za-z_]\w*|[\d@*#?$!-]/y;
  name.lastIndex = at + 1;
  const found = name.exec(line);
  return found ? at + 1 + found[0].length : undefined;
}

/** The index that follows the `end` of what is open at `at`. */
function closing(line: string, at: number, end: string, depth = 0): number {
  if (depth > MAX_NESTING) throw new Unparsable();
  while (at < line.length) {
    const c = line[at];
    if (c === end) return at + 1;
    if (c === "\\") at += 2;
    else if (end === "'" || end === "`") at++;
    else if (c === "'" && end !== '"') {
      const quote = line.indexOf("'", at + 1);
      if (quote === -1) break;
      at = quote + 1;
    } else if (c === '"') at = closing(line, at + 1, '"', depth + 1);
    else if (c === "(" && end === ")") at = closing(line, at + 1, ")", depth + 1);
    else at = expansionEnd(line, at, depth + 1) ?? at + 1;
  }
  throw new Unparsable();
}
