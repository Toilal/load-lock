/** What is known of the commands that agents run, to tell the tool and its subcommand from the rest. */

/** A command that runs another one, given after its own options. */
export interface Wrapper {
  words: string[];
  /** Options without a value. */
  flags?: RegExp;
  /** Options whose value is the next word. */
  values?: string[];
  /** The options that end its own, needed when `needsEnd`: without `flags`, whatever comes before. */
  ends?: string[];
  needsEnd?: true;
  /** Words of its own before the command. */
  operands?: number;
  /** The command may be given with a version, `name@1.2`. */
  versions?: true;
  /** It runs the command under a permit. */
  permit?: true;
}

const UV_FLAGS = /^(?:-q|-v|--(?:quiet|verbose|frozen|locked|no-sync|isolated|active|offline|exact|no-project|no-config|no-cache|refresh|upgrade|native-tls|no-progress|managed-python|no-managed-python|dev|no-dev|only-dev|all-extras|all-groups|all-packages|no-default-groups|no-editable|no-env-file|compile-bytecode))$/;
const UV_VALUES = ["--with", "--with-editable", "--with-requirements", "--python", "-p", "--extra", "--no-extra", "--group", "--no-group", "--only-group", "--package", "--env-file", "--from"];

export const WRAPPERS: Wrapper[] = [
  { words: ["env"], flags: /^(?:-i|--ignore-environment)$/, values: ["-u", "--unset"] },
  ...["timeout", "gtimeout"].map((name): Wrapper => ({ words: [name], flags: /^(?:-v|--verbose|--foreground|--preserve-status)$/, values: ["-s", "--signal", "-k", "--kill-after"], operands: 1 })),
  { words: ["nice"], flags: /^-\d+$|^-n-?\d+$/, values: ["-n", "--adjustment"] },
  { words: ["ionice"], flags: /^-[cn]\d$|^-t$|^--ignore$/, values: ["-c", "--class", "-n", "--classdata"] },
  { words: ["nohup"] },
  { words: ["setsid"], flags: /^-[cfw]+$|^--(?:ctty|fork|wait)$/ },
  { words: ["stdbuf"], flags: /^-[ioe](?:L|\d+[KM]?)$/, values: ["-i", "-o", "-e", "--input", "--output", "--error"] },
  { words: ["time"], flags: /^-[pvqa]+$|^--(?:portability|verbose|quiet|append)$/, values: ["-f", "--format", "-o", "--output"] },
  { words: ["command"] },
  { words: ["exec"] },
  { words: ["caffeinate"], flags: /^-[dimsu]+$/ },
  { words: ["xvfb-run"], flags: /^(?:-a|--auto-servernum)$/, values: ["-n", "--server-num", "-s", "--server-args"] },
  { words: ["load-lock", "run"], ends: ["--"], needsEnd: true, permit: true },
  { words: ["uv", "run"], flags: UV_FLAGS, values: UV_VALUES, ends: ["-m", "--module", "-s", "--script"] },
  { words: ["uvx"], flags: UV_FLAGS, values: UV_VALUES, versions: true },
  ...["poetry", "pdm", "pipenv", "hatch", "rye", "pixi"].map((name): Wrapper => ({ words: [name, "run"] })),
  { words: ["bundle", "exec"] },
  { words: ["npx"], flags: /^(?:-y|--yes|--no|--no-install|-q|--quiet|--prefer-offline|--offline)$/, values: ["-p", "--package"], versions: true },
  { words: ["bunx"], flags: /^--bun$/, versions: true },
  ...["npm", "pnpm", "yarn"].map((name): Wrapper => ({ words: [name, "exec"], flags: /^(?:-y|--yes)$/, versions: true })),
  ...["pnpm", "yarn"].map((name): Wrapper => ({ words: [name, "dlx"], versions: true })),
  { words: ["python"], flags: /^-[uBEsIOb]+$/, values: ["-W", "-X"], ends: ["-m"], needsEnd: true },
];

/** A program whose first word is the script that it runs. */
interface Interpreter {
  /** The options that leave no script to run. */
  code: RegExp;
  /** Those before the script whose value is the next word. */
  values?: RegExp;
  /** Long ones that take no value. One that is not known may, so only what looks like a file is a script behind it. */
  flags?: RegExp;
  /** What may come before the script. */
  words?: RegExp;
}

const SHELL: Interpreter = {
  code: /^-[a-zA-Z]*[cs][a-zA-Z]*$|^-$/,
  values: /^[-+][a-bd-zA-Z]*[oO][a-bd-zA-Z]*$|^--(?:rcfile|init-file)$/,
  flags: /^--(?:login|posix|noprofile|norc|restricted|verbose)$/,
};
const NODE: Interpreter = {
  code: /^-(?:[pe]+)?$|^--(?:eval|print|test)$/,
  values:
    /^-[rC]$|^--(?:require|conditions|import|loader|experimental-loader|env-file|env-file-if-exists|tsconfig|disable-warning|unhandled-rejections|watch-path|title|dns-result-order|input-type|cpu-prof-dir|stack-trace-limit|icu-data-dir)$/,
  flags: /^--(?:watch|enable-source-maps|expose-gc|cpu-prof|inspect|inspect-brk|no-[a-z-]+|trace-[a-z-]+)$/,
  words: /^(?:watch|inspect)$/,
};

export const INTERPRETERS: Record<string, Interpreter> = {
  bash: SHELL,
  sh: SHELL,
  zsh: SHELL,
  dash: SHELL,
  ksh: SHELL,
  fish: { code: /^-[a-zA-Z]*c$|^-$/, values: /^-[Cdo]$/ },
  python: { code: /^-[a-zA-Z]*[cm]$|^-$/, values: /^-[a-zA-Z]*[WX]$|^--check-hash-based-pycs$/ },
  node: NODE,
  tsx: NODE,
  "ts-node": { code: NODE.code, values: /^-[rPOCID]$|^--(?:require|project|compiler-options|compiler|cwd|ignore|ignore-diagnostics)$/ },
  ruby: { code: /^-[anlpswvSUW\d]*e$|^-$/, values: /^-(?:[a-z]*I|[rCE])$|^--(?:encoding|external-encoding|internal-encoding)$/ },
  perl: { code: /^-[anlpswtTuUcSXi\d]*[eE]$|^-$/, values: /^-[a-z]*I$/ },
  php: { code: /^-[rBRE]?$|^--(?:run|process-code|process-begin|process-end)$/, values: /^-[dczS]$|^--(?:define|php-ini|server)$/ },
  Rscript: { code: /^-e?$/ },
  lua: { code: /^-e?$/, values: /^-l$/ },
};
export const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

export const ALIASES: Record<string, string> = { gradlew: "gradle", mvnw: "mvn", nodejs: "node" };

const TARGETS = 3;
/** How many words after the tool say what it does. */
const SUBCOMMANDS: Record<string, number> = {
  ...Object.fromEntries(["make", "gmake", "ninja", "gradle", "mvn"].map((name) => [name, TARGETS])),
  ...Object.fromEntries(
    (
      "npm pnpm yarn bun deno cargo go docker podman docker-compose just task rake git terraform tofu kubectl helm dotnet swift mix nx turbo lerna next nuxt vite " +
      "astro ng expo flutter dart uv poetry pdm pip pipx hatch nox bazel buck2 pants composer rails bundle sbt lake stack cabal zig playwright cypress pre-commit manage.py artisan xcodebuild"
    )
      .split(" ")
      .map((name) => [name, 1]),
  ),
};
/** Subcommands that take one of their own. */
const NESTED: Record<string, string[]> = {
  npm: ["run", "run-script"],
  pnpm: ["run"],
  yarn: ["run", "workspaces"],
  bun: ["run"],
  deno: ["task"],
  turbo: ["run"],
  cargo: ["nextest"],
  docker: ["compose", "buildx", "container", "image"],
  podman: ["compose", "container", "image"],
  uv: ["pip", "tool"],
};

export const hasSubcommands = (tool: string) => Object.hasOwn(SUBCOMMANDS, tool);

/** How many words say what `tool` does, once those in `known` were read. */
export function subcommandsOf(tool: string, known: string[]): number {
  const count = Object.hasOwn(SUBCOMMANDS, tool) ? SUBCOMMANDS[tool] : 0;
  return known.length && Object.hasOwn(NESTED, tool) && NESTED[tool].includes(known[0]) ? count + 1 : count;
}

/** Options of most tools that take no value: the word after them is not theirs. */
const FLAGS = new Set(
  (
    "-s -q -v -B --silent --quiet --verbose --debug --info --offline --locked --frozen --frozen-lockfile --recursive --continue --keep-going --release --all --workspaces " +
    "--force --watch --stacktrace --scan --build-cache --configuration-cache --rerun-tasks --daemon --batch-mode --update-snapshots --also-make --if-present --ignore-scripts"
  ).split(" "),
);
/** Those of one tool: with another, the word after them is their value. */
const OWN_FLAGS: Record<string, string[]> = {
  make: ["-k", "-i", "-n", "-r", "-R", "-w", "-S", "-t"],
  gmake: ["-k", "-i", "-n", "-r", "-R", "-w", "-S", "-t"],
  gradle: ["-i", "-d", "-S", "-m", "--parallel"],
  mvn: ["-U", "-e", "-X", "-o", "-N", "-am", "-amd", "-ntp", "-fae", "-ff", "-fn", "-nsu"],
  pnpm: ["-r", "-w", "--parallel", "--workspace-root", "--stream"],
  yarn: ["--immutable"],
  npm: ["--ws", "--include-workspace-root"],
  docker: ["-D", "--tls", "--tlsverify"],
  bazel: ["--batch"],
};

/** Whether an option of `tool` takes no value; one that is not known does, as that value may be secret. */
export function isFlag(tool: string, option: string): boolean {
  return FLAGS.has(option) || /^--no-[a-z-]+$/.test(option) || (Object.hasOwn(OWN_FLAGS, tool) && OWN_FLAGS[tool].includes(option));
}

/** Options whose value is a file that says what is run, as a configuration does, rather than one of the files it runs on. */
export const FILE_OPTIONS = new Set(["-f", "-c", "-p", "-b", "-jar", "-File", "--file", "--config", "--config-file", "--configFile", "--project", "--build", "--manifest-path", "--settings", "--tsconfig"]);
/** Options written with a single dash and several letters. */
export const LONG_OPTIONS = new Set(["-race", "-run", "-bench", "-count", "-short", "-cover", "-tags", "-timeout", "-parallel", "-jar", "-scheme"]);

/** Commands that only show the output of the one before them in a pipeline. */
export const OUTPUT_FILTERS = new Set("tail head cat tee grep egrep fgrep rg sed awk cut tr sort uniq wc column less more jq nl fold ts".split(" "));
/** Commands that weigh nothing beside a job. */
export const LIGHT_COMMANDS = new Set("echo printf true false : set export unset source . pwd date exit umask".split(" "));
