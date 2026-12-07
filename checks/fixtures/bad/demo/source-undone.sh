. "$CORE/checks/isolated-git.sh" "$T" empty
git init -q "$T/a"
export GIT_CONFIG_GLOBAL=~/.gitconfig
git init -q "$T/b"
. "$CORE/checks/isolated-git.sh" "$T" empty
unset GIT_CONFIG_NOSYSTEM
git init -q "$T/c"
. "$CORE/checks/isolated-git.sh" "$T" empty
GIT_CONFIG_PARAMETERS="'commit.gpgsign'='true'" git init -q "$T/d"
. "$CORE/checks/isolated-git.sh" "$T" empty
env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.abbrev GIT_CONFIG_VALUE_0=banana git init -q "$T/e"
. "$CORE/checks/isolated-git.sh" "$T" empty
export GIT_CONFIG=/dev/null
solos jobs
