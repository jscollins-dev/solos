#!/usr/bin/env bash
# Runs demo/race.sh several times and fails if any run errors, prints EPIPE, or is missing the winner's claim,
# the loser's refusal, or the loser's next job. CI runs it on Linux, where timing bugs in the demo show up.
#
#   bash demo/check-race.sh [runs]   (default 8)
set -euo pipefail
DEMO="$(cd "$(dirname "$0")" && pwd)/race.sh"
runs="${1:-8}"
out="$(mktemp)"; err="$(mktemp)"; trap 'rm -f "$out" "$err"' EXIT
for i in $(seq 1 "$runs"); do
  fail() { echo "run $i: $1"; echo "--- stdout"; cat "$out"; echo "--- stderr"; cat "$err"; exit 1; }
  bash "$DEMO" > "$out" 2> "$err" || fail "race.sh exited with an error"
  ! grep -q EPIPE "$out" "$err" || fail "EPIPE in the output"
  grep -q "Claimed; you now hold bakery/B2" "$out" || fail "no winner claiming B2"
  grep -q "Refused: B2 is claimed by" "$out" || fail "no loser refused on B2"
  grep -Eq "Claimed; you now hold bakery/B[13]:" "$out" || fail "the loser did not pick another job"
  echo "run $i: ok"
done
