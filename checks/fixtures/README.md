Trees for `test/rules.test.mjs`. `checks/rules.mjs <root>` checks one of them instead of the repo. `bad/` holds one
violation per line, written the ways that once got past the check. `good/` holds lookalikes it must not flag.
The repo's own run of `checks/rules.mjs` does not read this folder.
