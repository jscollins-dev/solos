#!/usr/bin/env bash
# Two agents, one job: a few-second demo of SOLOS's claim lock. Needs only git and Node 22.
#
#   bash demo/race.sh
#
# Builds a throwaway world in a temp folder: a small bakery space, a local bare repo standing in for GitHub,
# and two "machines" (claude@laptop and helper@server) with their own checkouts. Both start the same job at the
# same moment. A claim counts only once its commit is pushed, so exactly one wins and the other is refused.
# Nothing outside the temp folder is touched, and nothing outside it is read: git config from the machine does not reach it.
set -euo pipefail
CORE="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
# Git config isolation. This must stay above the first git call, and solos spawns git, so above the first solos call too.
# The demo runs on whatever this machine's git config says (commit.gpgsign, url.*.insteadOf, core.hooksPath), unless it is shut out.
# Same idea as test/git.mjs, with every way config gets in: the system file, ~/.gitconfig and $XDG_CONFIG_HOME/git/config,
# and config passed through the environment. checks/rules.mjs refuses a git call above this block.
: > "$T/gitconfig"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_SYSTEM="$T/gitconfig" GIT_CONFIG_GLOBAL="$T/gitconfig"
unset GIT_CONFIG GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
for v in $(compgen -e | grep -E '^GIT_CONFIG_(KEY|VALUE)_[0-9]+$' || true); do unset "$v"; done
solos() { node "$CORE/cli/solos.mjs" "$@"; }
export GIT_AUTHOR_NAME=demo GIT_AUTHOR_EMAIL=demo@example.com GIT_COMMITTER_NAME=demo GIT_COMMITTER_EMAIL=demo@example.com

echo "== Setting up: a pretend GitHub in a temporary folder, holding the jobs of a small bakery that Sam owns"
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
echo; echo "== Sam's open jobs"
as laptop claude@laptop jobs --open | sed -n '1,/^$/p'

echo "== Two agents, claude@laptop and helper@server, both take job B2 at the same moment (solos start B2)"
as laptop claude@laptop start B2 > "$T/a.out" 2>&1 & a=$!
as server helper@server start B2 > "$T/b.out" 2>&1 & b=$!
wait $a || true; wait $b || true
echo; echo "-- claude@laptop:"; head -2 "$T/a.out"
echo; echo "-- helper@server:"; head -2 "$T/b.out"

echo; echo "== Who holds B2, according to the pretend GitHub (solos who)"
as laptop claude@laptop who | sed -n '1,/^$/p'
echo "== The winner saves progress on B2; the other agent takes the next open job instead (solos next)"
grep -l "you now hold" "$T/a.out" "$T/b.out" > "$T/winner"; winner=$(head -1 "$T/winner")
if [ "$winner" = "$T/a.out" ]; then w=laptop; we=claude@laptop; l=server; le=helper@server; else w=server; we=helper@server; l=laptop; le=claude@laptop; fi
as $w $we checkpoint B2 "Called the service company; two dates offered" > "$T/w.out"; head -1 "$T/w.out"
as $l $le next > "$T/l.out"; head -1 "$T/l.out"
echo; echo "== The record: every step is a git commit, labelled with what happened and who did it"
git -C "$T/$w/space" pull -q
git -C "$T/$w/space" log --format='%s%n%(trailers:key=Executor,key=Event)' -4 | grep -v '^$'

next_job=$(sed -n 's|.*you now hold bakery/\(B[0-9]*\).*|\1|p' "$T/l.out")
echo
echo "== What happened"
echo "Both agents went for B2 at once. Exactly one got it ($we). The other was told who had it, and took $next_job instead."
echo "There is no SOLOS server or separate lock service: the first claim to reach GitHub wins. The second push is rejected, so"
echo "that agent pulls, sees the claim, and is refused."
echo "Run it again and the winner may change, but there is always exactly one."
