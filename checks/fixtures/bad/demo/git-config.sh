git init -q "$T/d" # git-config: hostile on purpose
x=$(git rev-parse HEAD)
env FOO=1 git status
(cd "$T" && git log)
node "$CORE/cli/solos.mjs" jobs
solos jobs
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
git init -q "$T/b"
unset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
git init -q "$T/c"
