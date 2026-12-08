# . "$CORE/checks/isolated-git.sh" "$T" empty
git init -q "$T/a"
echo '. "$CORE/checks/isolated-git.sh" "$T" empty'
git init -q "$T/b"
f() {
  . "$CORE/checks/isolated-git.sh" "$T" empty
}
git init -q "$T/c"
( . "$CORE/checks/isolated-git.sh" "$T" empty )
git init -q "$T/d"
[ -n "$T" ] && . "$CORE/checks/isolated-git.sh" "$T" empty
git init -q "$T/e"
. "$CORE/checks/isolated-git.mjs" "$T" empty
git init -q "$T/f"
. "$CORE/checks/isolated-git.sh.bak" "$T" empty
git init -q "$T/g"
. "$CORE/isolated-git.sh" "$T" empty
git init -q "$T/h"
