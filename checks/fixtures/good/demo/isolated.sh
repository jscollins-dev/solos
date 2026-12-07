# git init and solos jobs in a comment are not calls
solos() { node "$CORE/cli/solos.mjs" "$@"; }
echo "git status and solos jobs in a string are not calls"; echo github gitconfig digit
. "$CORE/checks/isolated-git.sh" "$T" empty # the shared definition, above the first call
source "$CORE/checks/isolated-git.sh" "$T" user-config-only
git init -q "$T/a"
solos jobs
