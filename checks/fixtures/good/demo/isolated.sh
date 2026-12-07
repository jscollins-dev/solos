# git init and solos jobs in a comment are not calls
solos() { node "$CORE/cli/solos.mjs" "$@"; }
echo "git status and solos jobs in a string are not calls"; echo github gitconfig digit
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_SYSTEM="$T/c" GIT_CONFIG_GLOBAL="$T/c"
unset GIT_CONFIG GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
git init -q "$T/a"
solos jobs
