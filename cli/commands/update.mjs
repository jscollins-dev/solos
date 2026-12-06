// solos update: bring this machine's core checkout up to date with its remote.
// Every repo on the machine uses this one checkout (the command and its hooks), so one update covers them all.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { git } from '../lib/git.mjs';
import { refuse } from '../lib/errors.mjs';

export const meta = { name: 'update', summary: 'Updates this machine\'s copy of the solos core from its remote.', usage: 'solos update', freezeCheck: false };
export const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const coreVersion = () => JSON.parse(fs.readFileSync(path.join(coreRoot, 'package.json'), 'utf8')).version;

export async function run(ctx) {
  const before = git(coreRoot, ['rev-parse', '--short', 'HEAD']); const vBefore = coreVersion();
  if (git(coreRoot, ['status', '--porcelain', '--untracked-files=no'])) refuse('The core checkout has local changes.', `Commit or discard them in ${coreRoot} first.`);
  if (git(coreRoot, ['pull', '--quiet', '--ff-only'], { allowFail: true }) === null) refuse('Could not pull the core.', `Check the network, then run git -C ${coreRoot} pull.`, 4);
  const after = git(coreRoot, ['rev-parse', '--short', 'HEAD']); const vAfter = coreVersion();
  ctx.out.set('before', before).set('after', after).set('version', vAfter);
  if (before === after) ctx.out.line(`Already up to date (core ${vAfter}, ${after}).`);
  else {
    ctx.out.line(`Updated core ${vBefore} (${before}) to ${vAfter} (${after}):`);
    for (const l of git(coreRoot, ['log', '--format=  %h %s', `${before}..${after}`]).split('\n')) ctx.out.line(l);
  }
  ctx.out.next('solos doctor');
}
