#!/usr/bin/env bash
# Runs demo/race.sh several times and fails if any run errors, prints EPIPE, or is missing the winner's claim,
# the loser's refusal, or the loser's next job. CI runs it on Linux, where timing bugs in the demo show up.
# Every run is under a hostile git config (signing that cannot sign, a url rewrite, a hooks path whose hook fails,
# config in the environment), so the demo fails here if it ever reads git config from the machine again.
#
#   bash demo/check-race.sh [runs]   (default 8)
set -euo pipefail
DEMO="$(cd "$(dirname "$0")" && pwd)/race.sh"
runs="${1:-8}"
H="$(mktemp -d)"; out="$H/out"; err="$H/err"; trap 'rm -rf "$H"' EXIT
# CI exports GIT_CONFIG_NOSYSTEM=1 for the whole job, which would hide the hostile system file below.
unset GIT_CONFIG_NOSYSTEM

# Hostile git config in every place git reads it: ~/.gitconfig, $XDG_CONFIG_HOME, the system file, the global file a
# user points at, and the environment (GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS). Two kinds of setting:
#   signing  commit and tag signing that cannot sign, a url rewrite, a hooks path whose pre-commit fails: what a
#            real machine has
#   poison   core.abbrev=banana, a value that makes any git command that reads it die, even one that signs nothing,
#            so a git call that runs before the isolation shows up too
# world <name> <kinds...> sets W_ENV to the env settings that put those kinds everywhere.
world() {
  local d="$H/$1"; shift; local cfg="$d/config" keys=() vals=() k
  mkdir -p "$d/home/.config/git" "$d/hooks"; : > "$cfg"
  printf '#!/bin/sh\necho "hostile pre-commit hook ran" >&2\nexit 1\n' > "$d/hooks/pre-commit"; chmod +x "$d/hooks/pre-commit"
  for k in "$@"; do
    if [ "$k" = signing ]; then
      printf '[commit]\n\tgpgsign = true\n[tag]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n[core]\n\thooksPath = %s\n[pull]\n\tff = false\n[init]\n\tdefaultBranch = trunk\n[url "file:///nonexistent/"]\n\tinsteadOf = /\n' "$d/hooks" >> "$cfg"
      keys+=(commit.gpgsign gpg.program); vals+=(true false)
    else
      printf '[core]\n\tabbrev = banana\n' >> "$cfg"
      keys+=(core.abbrev); vals+=(banana)
    fi
  done
  cp "$cfg" "$d/home/.gitconfig"; cp "$cfg" "$d/home/.config/git/config"
  W_ENV=(HOME="$d/home" XDG_CONFIG_HOME="$d/home/.config" GIT_CONFIG_SYSTEM="$cfg" GIT_CONFIG_GLOBAL="$cfg" GIT_CONFIG_COUNT="${#keys[@]}")
  local params=""
  for n in "${!keys[@]}"; do
    W_ENV+=("GIT_CONFIG_KEY_$n=${keys[$n]}" "GIT_CONFIG_VALUE_$n=${vals[$n]}"); params+="'${keys[$n]}'='${vals[$n]}' "
  done
  W_ENV+=("GIT_CONFIG_PARAMETERS=$params")
}
world signing signing; SIGNING=("${W_ENV[@]}")
world poison poison; POISON=("${W_ENV[@]}")
world both signing poison; BOTH=("${W_ENV[@]}")
ID=(GIT_AUTHOR_NAME=c GIT_AUTHOR_EMAIL=c@example.com GIT_COMMITTER_NAME=c GIT_COMMITTER_EMAIL=c@example.com)

# If a hostile config did not stop git, the runs below would prove nothing. Check each kind does, before trusting them.
# The git calls here are the only ones in demo/ that run on purpose under hostile config; the marker tells checks/rules.mjs.
git init -q "$H/canary" # git-config: hostile on purpose
if env "${SIGNING[@]}" "${ID[@]}" git -C "$H/canary" commit -q --no-verify --allow-empty -m canary 2>/dev/null; then # git-config: hostile on purpose
  echo "The hostile git config did not stop a signed commit ($(git --version)), so this check proves nothing. Fix the config in demo/check-race.sh." # git-config: hostile on purpose
  exit 1
fi
if env "${POISON[@]}" git init -q "$H/canary2" 2>/dev/null; then # git-config: hostile on purpose
  echo "The poison git config (core.abbrev=banana) did not stop git init ($(git --version)), so this check proves nothing. Fix the config in demo/check-race.sh." # git-config: hostile on purpose
  exit 1
fi
if env "${SIGNING[@]}" "${ID[@]}" git -C "$H/canary" commit -q --allow-empty --no-gpg-sign -m hook 2>/dev/null; then # git-config: hostile on purpose
  echo "The hostile hooks path did not stop a commit ($(git --version)), so this check proves nothing. Fix the config in demo/check-race.sh." # git-config: hostile on purpose
  exit 1
fi
# The system file alone, with a clean global file: proves git here reads GIT_CONFIG_SYSTEM, which GIT_CONFIG_NOSYSTEM hides.
: > "$H/clean"
if env GIT_CONFIG_GLOBAL="$H/clean" GIT_CONFIG_SYSTEM="$H/poison/config" git init -q "$H/canary3" 2>/dev/null; then # git-config: hostile on purpose
  echo "A poison system config did not stop git init ($(git --version)), so the system file is not being read and this check proves nothing." # git-config: hostile on purpose
  exit 1
fi
echo "hostile git config confirmed: signing, hooks path, poison, and the system file each stop git ($(git --version))" # git-config: hostile on purpose

for i in $(seq 1 "$runs"); do
  fail() { echo "run $i: $1"; echo "--- stdout"; cat "$out"; echo "--- stderr"; cat "$err"; exit 1; }
  env "${BOTH[@]}" bash "$DEMO" > "$out" 2> "$err" || fail "race.sh failed under a hostile git config (signing, url rewrite, hooks path, system file, config in env). It is reading git config from this machine: check the isolation at the top of demo/race.sh"
  ! grep -q EPIPE "$out" "$err" || fail "EPIPE in the output"
  grep -q "Claimed; you now hold bakery/B2" "$out" || fail "no winner claiming B2"
  grep -q "Refused: B2 is claimed by" "$out" || fail "no loser refused on B2"
  grep -Eq "Claimed; you now hold bakery/B[13]:" "$out" || fail "the loser did not pick another job"
  echo "run $i: ok"
done
