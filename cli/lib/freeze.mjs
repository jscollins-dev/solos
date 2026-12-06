// The freeze: solos-config/freeze.json, checked before most commands (spec: "freeze.json").
import fs from 'node:fs';
import path from 'node:path';
import { configPath } from './config.mjs';
import { git } from './git.mjs';
import { SolosError } from './errors.mjs';

export function readFreeze(config) {
  const f = path.join(config, 'freeze.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { all: null, executors: {} };
}

// Reads freeze.json as last fetched from the remote, not the working copy, so a local edit cannot lift a freeze.
export function checkFreeze(exec) {
  const config = configPath({ required: false });
  if (!config) return;
  git(config, ['pull', '--quiet', '--ff-only'], { allowFail: true }); // best effort; offline uses the last fetched file
  const remote = git(config, ['show', '@{u}:freeze.json'], { allowFail: true });
  let fz;
  try { fz = remote ? JSON.parse(remote) : readFreeze(config); } catch { fz = readFreeze(config); }
  const hit = fz.all || fz.executors?.[exec];
  if (hit) throw new SolosError(`${fz.all ? 'All executors are' : exec + ' is'} frozen: ${hit.why} (since ${hit.at}).`,
    { fix: 'Stop here. Only the owner can lift it with `solos unfreeze`.', code: 3 });
}
