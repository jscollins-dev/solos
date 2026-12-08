# shellcheck shell=bash
# The one definition of "isolated git" for bash: git that cannot read this machine's git config, from any source.
# Source it, with a folder that exists to hold the config file, and say which config:
#
#   . "$CORE/checks/isolated-git.sh" "$T" empty              # nothing in it (demo/race.sh)
#   . "$CORE/checks/isolated-git.sh" "$T" user-config-only   # user.useConfigOnly=true, as the tests have it
#
# checks/isolated-git.mjs is the same definition for Node (test/git.mjs uses it), and test/isolated-git.test.mjs runs
# both under every way config gets in and requires the same result. Change one and the test fails until the other follows.
#
# What it shuts out: the system file (GIT_CONFIG_NOSYSTEM=1, GIT_CONFIG_SYSTEM at our file), ~/.gitconfig and
# $XDG_CONFIG_HOME/git/config (GIT_CONFIG_GLOBAL at our file, and git then reads neither), the file `git config` takes
# from GIT_CONFIG, and config in the environment: GIT_CONFIG_COUNT with every GIT_CONFIG_KEY_<n> and
# GIT_CONFIG_VALUE_<n>, and GIT_CONFIG_PARAMETERS (git sets it for `git -c ...`).
# Not shut out, because it is not config: GIT_AUTHOR_*, GIT_COMMITTER_* and EMAIL.
# The product (cli/, hooks/) must keep reading the user's git config, so checks/rules.mjs refuses a reference there.
#
# Both arguments are required: with none, a sourced file would read the caller's own $1 and $2.
if [ "$#" -ne 2 ] || [ ! -d "$1" ]; then
  echo "checks/isolated-git.sh: usage: . checks/isolated-git.sh <existing folder> empty|user-config-only" >&2
  return 2 2>/dev/null || exit 2
fi
case "$2" in
  empty) : > "$1/gitconfig" ;;
  user-config-only) printf '[user]\n\tuseConfigOnly = true\n' > "$1/gitconfig" ;;
  *) echo "checks/isolated-git.sh: unknown config '$2' (empty or user-config-only)" >&2; return 2 2>/dev/null || exit 2 ;;
esac
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_SYSTEM="$1/gitconfig" GIT_CONFIG_GLOBAL="$1/gitconfig"
unset GIT_CONFIG GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
for _isolated_git_var in $(compgen -e | grep -E '^GIT_CONFIG_(KEY|VALUE)_[0-9]+$' || true); do unset "$_isolated_git_var"; done
unset _isolated_git_var
