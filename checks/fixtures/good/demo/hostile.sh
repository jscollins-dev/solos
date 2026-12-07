# A script that runs git under a hostile config on purpose says so on each call.
git init -q "$T/canary" # git-config: hostile on purpose
if env HOME="$H" git -C "$T/canary" commit -q --allow-empty -m c; then # git-config: hostile on purpose
  echo "$(git --version)" # git-config: hostile on purpose
fi
