// The only place tests spawn git. The name is the rule: a machine's or CI's git identity
// never decides whether the suite passes.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// user.useConfigOnly stops git inventing a name from the login. The name and email are the
// test identity, so a commit still has an author when the checkout has none of its own.
export const configText = '[user]\n\tuseConfigOnly = true\n\tname = SOLOS Test\n\temail = solos-test@example.invalid\n';

const main = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (main) {
  process.stdout.write(configText);
  process.exit(0);
}

const configFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'solos-git-')), 'config');
fs.writeFileSync(configFile, configText);
// solos itself spawns git with the test's environment, so the isolation has to be on the
// process, not only on the git() calls below. A direct spawn is still refused by checks/hot.mjs.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = configFile;

function withGit(extra = {}) {
  return { ...process.env, ...extra, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: configFile };
}

// Throws on a non-zero status, as execFileSync does. stdout comes back as a string.
export function git(args, { cwd, env, encoding = 'utf8', stdio = ['ignore', 'pipe', 'pipe'] } = {}) {
  return execFileSync('git', args, { cwd, env: withGit(env), encoding, stdio });
}

// Does not throw. Hooks tests need the status and stderr of a commit git refuses.
export function gitSpawn(args, { cwd, env, encoding = 'utf8' } = {}) {
  return spawnSync('git', args, { cwd, env: withGit(env), encoding });
}
