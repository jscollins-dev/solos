command git init -q "$T/a"
/usr/bin/git init -q "$T/b"
command -p git status
env -i git status
