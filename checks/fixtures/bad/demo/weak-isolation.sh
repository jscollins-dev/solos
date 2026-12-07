export GIT_CONFIG_NOSYSTEM=0 GIT_CONFIG_GLOBAL=/dev/null; unset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
git init -q "$T/a"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=~/.gitconfig
git init -q "$T/b"
export GIT_CONFIG_GLOBAL="$HOME/.gitconfig"
git init -q "$T/c"
export GIT_CONFIG_GLOBAL=
git init -q "$T/d"
export GIT_CONFIG_GLOBAL="$T/gitconfig"
unset GIT_CONFIG_NOSYSTEM
git init -q "$T/e"
