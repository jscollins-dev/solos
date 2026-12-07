// Shared by the git hooks: where we are and whether the guardrails apply.
import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.mjs';
import { writeStderr } from './out.mjs';
import { Space } from './space.mjs';
import { executor } from './config.mjs';

// The space at the root of the repo in cwd, or null outside a SOLOS space.
export function spaceAt(cwd) {
  const top = git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true });
  return top && fs.existsSync(path.join(top, 'space.json')) ? new Space(top) : null;
}

export function hookExecutor() {
  try { return executor(); } catch { return null; }
}

// Changes made through `solos`, or by the owner, skip the job guardrails.
export function exempt(space, exec) {
  return process.env.SOLOS_INTERNAL === '1' || (!!exec && space.isOwner(exec));
}

export const isJobPath = (space, rel) =>
  new RegExp(`^${space.prefix}\\d+(-[^/]*)?\\.md$`).test(path.basename(rel)) && rel.split('/').includes('jobs');

export function refuseHook(lines, fix) {
  writeStderr(lines.map(l => `Refused: ${l}`).join('\n') + '\n' + (fix ? `Fix: ${fix}\n` : ''));
  process.exit(1);
}
