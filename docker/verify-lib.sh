# Helpers of the container-side verification scripts. Sourced, not run.

note() { printf '\n===== %s =====\n' "$*"; }

permit_of() { node -e 'process.stdout.write((JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).entry||{}).permitToken ?? "")' "$1"; }
state_of() { node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state ?? "")' "$1"; }

# Strip ANSI escapes / control chars from a raw pty log, then join wrapped
# lines so word-wrapped phrases still grep cleanly.
clean_log() { perl -pe 's/\e\[[0-9;?]*[a-zA-Z]//g; s/\e\][^\e\x07]*(?:\e\\|\x07)?//g; s/[\x00-\x08\x0b-\x1f]//g' "$1" | tr '\n' ' '; }
