// Shared by the git hooks: where we are and whether the guardrails apply.
import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.mjs';
import { writeStderr } from './out.mjs';
import { Space } from './space.mjs';
import { executor, configPath, loadSpaces } from './config.mjs';

// The space at the root of the repo in cwd, or null outside a SOLOS space.
export function spaceAt(cwd) {
  const top = git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true });
  return top && fs.existsSync(path.join(top, 'space.json')) ? new Space(top) : null;
}

export function hookExecutor() {
  try { return executor(); } catch { return null; }
}

// Whether this install connects the space: its name is in solos-config/spaces.json. A space that is only checked out,
// such as a public example with the hooks on for the leak check, is not one this install works jobs in. With no config,
// no spaces.json, or one that cannot be read, every space counts as connected, so the guardrails stay on.
export function connected(space) {
  try {
    const config = configPath({ required: false });
    if (!config || !fs.existsSync(path.join(config, 'spaces.json'))) return true;
    return loadSpaces(config).some(s => s.name === space.name);
  } catch { return true; }
}

// Changes made through `solos`, by the owner, or in a space this install does not connect skip the job guardrails.
// The secret scan, the AI co-author refusal and the leak check do not depend on this.
export function exempt(space, exec) {
  return process.env.SOLOS_INTERNAL === '1' || (!!exec && space.isOwner(exec)) || !connected(space);
}

export const isJobPath = (space, rel) =>
  new RegExp(`^${space.prefix}\\d+(-[^/]*)?\\.md$`).test(path.basename(rel)) && rel.split('/').includes('jobs');

export function refuseHook(lines, fix) {
  writeStderr(lines.map(l => `Refused: ${l}`).join('\n') + '\n' + (fix ? `Fix: ${fix}\n` : ''));
  process.exit(1);
}
