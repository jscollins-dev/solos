// solos doctor: is this machine ready? Prints every check; exit 1 if any fails.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { configPath, loadSpaces } from '../lib/config.mjs';
import { git } from '../lib/git.mjs';
import { readFreeze } from '../lib/freeze.mjs';
import { Space } from '../lib/space.mjs';
import { SolosError } from '../lib/errors.mjs';

export const meta = { name: 'doctor', summary: 'Checks this machine: Node, config, executor, spaces, hooks, signing, remotes, freeze.', usage: 'solos doctor', freezeCheck: false };
const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const onPath = bin => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };

export async function run(ctx) {
  const checks = [];
  const add = (level, what, detail = '') => checks.push({ level, what, detail });
  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 22 ? 'ok' : 'fail', `Node ${process.versions.node}`, major >= 22 ? '' : 'needs 22 or later');

  let config = null;
  try { config = configPath(); add('ok', `config ${config}`); } catch (e) { add('fail', 'config', e.fix || e.message); }
  let exec = null;
  try { exec = ctx.executor; add('ok', `executor ${exec}`); } catch (e) { add('fail', 'executor', e.fix || e.message); }

  if (config) {
    const fz = readFreeze(config);
    if (fz.all) add('warn', 'all executors are frozen', fz.all.why);
    else if (exec && fz.executors?.[exec]) add('warn', `${exec} is frozen`, fz.executors[exec].why);
    else add('ok', 'not frozen');
    for (const s of loadSpaces(config)) {
      if (!fs.existsSync(path.join(s.path, 'space.json'))) { add('fail', `space ${s.name}`, `not checked out at ${s.path}; run solos setup`); continue; }
      const sp = new Space(s.path);
      const hp = git(s.path, ['config', 'core.hooksPath'], { allowFail: true });
      add(hp === path.join(coreRoot, 'hooks') ? 'ok' : 'fail', `space ${s.name}: hooks`, hp ? `hooksPath is ${hp}` : 'not installed; run solos setup');
      const reach = git(s.path, ['ls-remote', '--heads', 'origin'], { allowFail: true }) !== null;
      add(reach ? 'ok' : 'warn', `space ${s.name}: remote`, reach ? '' : 'unreachable; claims and status changes will be refused');
      const signed = !!git(s.path, ['config', 'user.signingkey'], { allowFail: true });
      add(signed ? 'ok' : 'warn', `space ${s.name}: signing`, signed ? '' : 'commits are not signed; rerun solos setup --signing-key');
      if (exec) add(sp.isOwner(exec) || sp.executors[exec] ? 'ok' : 'warn', `space ${s.name}: ${exec} listed in executors.json`, sp.isOwner(exec) || sp.executors[exec] ? '' : 'it cannot claim jobs here');
    }
  }
  add(onPath('gitleaks') ? 'ok' : 'warn', 'gitleaks', onPath('gitleaks') ? '' : 'not installed; the built-in secret scan still runs');

  ctx.out.set('checks', checks);
  for (const c of checks) ctx.out.line(`${c.level === 'ok' ? 'ok  ' : c.level === 'warn' ? 'warn' : 'FAIL'}  ${c.what}${c.detail ? ' (' + c.detail + ')' : ''}`);
  if (checks.some(c => c.level === 'fail')) throw new SolosError('Some checks failed.', { fix: 'Fix the FAIL lines above, usually with `solos setup`.' });
  ctx.out.next('solos jobs --open', 'solos next');
}
