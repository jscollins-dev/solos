// The only place tests spawn git. It hides this machine's git config, from every source, and does not invent an
// identity: a commit passes its author on that call (see spaces.test.mjs). The definition of "hides" is
// checks/isolated-git.mjs, shared with demo/race.sh through checks/isolated-git.sh; checks/rules.mjs refuses this file
// without it. Config a test adds on purpose goes in a call's env (GIT_CONFIG_COUNT and its keys, as signers.test.mjs does).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolatedEnv, isolationVars, writeConfig } from '../checks/isolated-git.mjs';

// user.useConfigOnly: there is no name or email in the config, so a commit with no author fails everywhere.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-git-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const configFile = writeConfig(dir, { useConfigOnly: true });
const vars = isolationVars(configFile);

// solos itself spawns git with the test's environment, so the isolation has to be on the process, not only on the
// git() calls below. A direct spawn is still refused by checks/rules.mjs.
const isolated = isolatedEnv(process.env, configFile);
for (const k of Object.keys(process.env)) if (!(k in isolated)) delete process.env[k];
Object.assign(process.env, isolated);

// The machine's environment is already isolated above. A call's own env is the test's choice and is kept, except that
// it cannot point git back at another config file.
function withGit(extra = {}) {
  return { ...process.env, ...extra, ...vars };
}

// Throws on a non-zero status, as execFileSync does. stdout comes back as a string.
export function git(args, { cwd, env, encoding = 'utf8', stdio = ['ignore', 'pipe', 'pipe'] } = {}) {
  return execFileSync('git', args, { cwd, env: withGit(env), encoding, stdio });
}

// Does not throw. Hooks tests need the status and stderr of a commit git refuses.
export function gitSpawn(args, { cwd, env, encoding = 'utf8' } = {}) {
  return spawnSync('git', args, { cwd, env: withGit(env), encoding });
}

// A git that records every call as "<folder> :: <arguments>" and then runs the real one; first on PATH for what takes
// the returned env. With FAIL_CLONE set, a fetch in a runner's temporary clone fails and prints that clone's URL and
// credential lines, as a git error that quotes them would.
export function gitRecorder(dir) {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(dir, 'recorder'); const log = path.join(dir, 'git-calls.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
printf '%s :: %s\\n' "$PWD" "$(printf '%s' "$*" | tr '\\n' ' ')" >> '${log}'
case "$PWD" in */clones/*) if [ -n "$FAIL_CLONE" ] && [ "$1" = fetch ]; then echo "fatal: $(grep -E 'url|helper|insteadOf' .git/config | tr '\\n' ' ')" >&2; exit 128; fi;; esac
exec '${real}' "$@"
`, { mode: 0o755 });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` }, calls, inClone: () => calls().filter(l => /\/clones\/clone-[^ ]* :: /.test(l)) };
}

// Gives a spawned command a global git config of the test's own, in place of the isolated one.
export const ownGlobal = file => ({ GIT_CONFIG_GLOBAL: file });
