#!/usr/bin/env bash
# Two agents, one job: a 30-second demo of SOLOS's claim lock. Needs only git and Node 22.
#
#   bash demo/race.sh
#
# Builds a throwaway world in a temp folder: a small bakery space, a local bare repo standing in for GitHub,
# and two "machines" (claude@laptop and helper@server) with their own checkouts. Both start the same job at the
# same moment. A claim counts only once its commit is pushed, so exactly one wins and the other is refused.
# Nothing outside the temp folder is touched.
set -euo pipefail
CORE="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
solos() { node "$CORE/cli/solos.mjs" "$@"; }
export GIT_AUTHOR_NAME=demo GIT_AUTHOR_EMAIL=demo@example.com GIT_COMMITTER_NAME=demo GIT_COMMITTER_EMAIL=demo@example.com

echo "== A remote standing in for GitHub, holding a small bakery space owned by sam"
git init -q --bare -b main "$T/bakery.git"
git clone -q "$T/bakery.git" "$T/seed" 2>/dev/null
( cd "$T/seed"
  echo '{ "name": "bakery", "title": "Corner Bakery", "job_prefix": "B", "core": "0.6.1", "format": 1, "owner": "sam", "areas": ["sales", "marketing", "ops"] }' > space.json
  echo '{ "executors": { "claude@laptop": { "areas": ["*"], "tier": "build", "ship": false, "max_workers": 2 }, "helper@server": { "areas": ["*"], "tier": "build", "ship": false, "max_workers": 1 } } }' > executors.json
  mkdir -p areas/sales/jobs areas/marketing/jobs areas/ops/jobs && touch areas/sales/jobs/.keep areas/marketing/jobs/.keep areas/ops/jobs/.keep
  git add -A && git commit -q -m "Add the bakery space" && git push -q origin main 2>/dev/null )

machine() { # name executor: a checkout, a config pointing at it, and its own claim state
  local dir="$T/$1"
  git clone -q "$T/bakery.git" "$dir/space"
  mkdir -p "$dir/config" "$dir/state"
  printf '{ "spaces": [ { "name": "bakery", "repo": "", "path": "%s" } ] }\n' "$dir/space" > "$dir/config/spaces.json"
  echo '{ "all": null, "executors": {} }' > "$dir/config/freeze.json"
  git -C "$dir/space" config core.hooksPath "$CORE/hooks"
}
machine laptop; machine server
as() { local who=$1 exe=$2; shift 2; (cd "$T/$who/space" && SOLOS_EXECUTOR=$exe SOLOS_CONFIG="$T/$who/config" SOLOS_STATE="$T/$who/state" solos "$@"); }

for t in "marketing|Draft the spring newsletter" "ops|Book the oven service" "sales|Price a third wholesale cafe"; do
  as laptop sam@laptop job new --area "${t%%|*}" "${t#*|}" > /dev/null
done
echo; echo "== Open jobs (sam, the owner, made them)"
as laptop claude@laptop jobs --open | sed -n '1,/^$/p'

echo "== claude@laptop and helper@server both run: solos start B2, at the same moment"
as laptop claude@laptop start B2 > "$T/a.out" 2>&1 & a=$!
as server helper@server start B2 > "$T/b.out" 2>&1 & b=$!
wait $a || true; wait $b || true
echo; echo "-- claude@laptop:"; head -2 "$T/a.out"
echo; echo "-- helper@server:"; head -2 "$T/b.out"

echo; echo "== Who holds what, as the remote sees it"
as laptop claude@laptop who | sed -n '1,/^$/p'
echo "== The winner works; the loser picks another job"
grep -l "you now hold" "$T/a.out" "$T/b.out" > "$T/winner"; winner=$(head -1 "$T/winner")
if [ "$winner" = "$T/a.out" ]; then w=laptop; we=claude@laptop; l=server; le=helper@server; else w=server; we=helper@server; l=laptop; le=claude@laptop; fi
as $w $we checkpoint B2 "Called the service company; two dates offered" > "$T/w.out"; head -1 "$T/w.out"
as $l $le next > "$T/l.out"; head -1 "$T/l.out"
echo; echo "== The history is plain git, one commit per event, with trailers"
git -C "$T/$w/space" log --format='%s%n%(trailers:key=Executor,key=Event)' -4 | grep -v '^$'
