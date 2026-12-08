// The one definition of "isolated git" for Node: git that cannot read this machine's git config, from any source.
// test/git.mjs uses it. checks/isolated-git.sh is the same definition for bash (demo/race.sh sources it), and
// test/isolated-git.test.mjs runs both under every way config gets in and requires the same result.
//
// What it shuts out, and how:
//   the system file                         GIT_CONFIG_NOSYSTEM=1, and GIT_CONFIG_SYSTEM at our file
//   ~/.gitconfig, $XDG_CONFIG_HOME/git/config   GIT_CONFIG_GLOBAL at our file (git then reads neither)
//   the file `git config` takes from the environment   GIT_CONFIG is dropped
//   config in the environment               GIT_CONFIG_COUNT, GIT_CONFIG_KEY_<n>, GIT_CONFIG_VALUE_<n> and
//                                           GIT_CONFIG_PARAMETERS (which git sets for `git -c ...`) are dropped
// Not shut out, because it is not config: GIT_AUTHOR_*, GIT_COMMITTER_* and EMAIL (the caller decides on identity).
// The product (cli/, hooks/) must keep reading the user's git config, so checks/rules.mjs refuses a reference to this file there.
import fs from 'node:fs';
import path from 'node:path';

// The file's text. Empty is a config with nothing in it. useConfigOnly stops git inventing a name from the login or
// from EMAIL: there is no name or email, so a missing author fails on a laptop and in CI the same way.
export function configText({ useConfigOnly = false } = {}) {
  return useConfigOnly ? '[user]\n\tuseConfigOnly = true\n' : '';
}

// Writes dir/gitconfig (dir exists) and returns its path. The .sh writes the same file name with the same text.
export function writeConfig(dir, options = {}) {
  const file = path.join(dir, 'gitconfig');
  fs.writeFileSync(file, configText(options));
  return file;
}

const stripped = /^GIT_CONFIG(?:_COUNT|_PARAMETERS|_(?:KEY|VALUE)_\d+)?$/;

// A copy of env that points git at configFile and carries no other config. Values that are undefined are dropped.
export function isolatedEnv(env, configFile) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !stripped.test(k)) out[k] = v;
  return { ...out, ...isolationVars(configFile) };
}

// Just the variables that carry the isolation, for a caller that has added config of its own on purpose and must
// put these back on top.
export function isolationVars(configFile) {
  return { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: configFile, GIT_CONFIG_GLOBAL: configFile };
}
