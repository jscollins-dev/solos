export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; unset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
solos jobs |head
solos jobs \
  | head -1
solos jobs | \
  head -1
solos jobs | /usr/bin/head -1
solos jobs |& head -1
