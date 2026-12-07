. "$CORE/checks/isolated-git.sh" "$T" empty
solos jobs |head
solos jobs \
  | head -1
solos jobs | \
  head -1
solos jobs | /usr/bin/head -1
solos jobs |& head -1
