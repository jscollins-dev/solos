// solos freeze ["<executor>"] --why "<why>": the owner stops one executor, or all, from changing anything.
import fs from 'node:fs';
import path from 'node:path';
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { readFreeze } from '../lib/freeze.mjs';
import { nowIso } from '../lib/config.mjs';
import { usage } from '../lib/errors.mjs';

export const meta = {
  name: 'freeze', summary: 'Owner only: freezes one executor, or all, until unfreeze.',
  usage: 'solos freeze ["<executor>"] --why "<why>"', freezeCheck: false,
};

// Shared with unfreeze: checks the caller, then rewrites config freeze.json with change(fz, target) and pushes it.
export async function editFreeze(ctx, event, what, change) {
  const space = ctx.space; const exec = ctx.executor; const config = ctx.config;
  space.assertOwner(exec, what);
  const target = ctx.args._[0] || 'all';
  if (target !== 'all' && !/^[^@\s]+@[^@\s]+$/.test(target)) usage(`"${target}" is not an executor.`, 'Executors look like name@host; leave it out to mean all.');
  const file = path.join(config, 'freeze.json');
  const { pushed, result } = await transact({ root: config, name: 'config' }, {
    needsPush: true,
    attempt: () => {
      const fz = readFreeze(config);
      fz.executors ||= {};
      const text = change(fz, target);
      fs.writeFileSync(file, JSON.stringify(fz, null, 2) + '\n');
      const msg = message(event, { id: 'none', area: 'none', space: 'config', executor: exec }, text ? `${target}: ${text}` : target);
      return { files: [file], message: msg, freeze: fz };
    },
  });
  ctx.out.set('target', target).set('pushed', pushed).set('freeze', result.freeze);
  return target;
}

export async function run(ctx) {
  const why = ctx.args.flags.why;
  if (typeof why !== 'string' || !why.trim()) usage('A freeze needs a reason.', meta.usage);
  const target = await editFreeze(ctx, 'frozen', 'freeze executors', (fz, t) => {
    const entry = { why: why.trim(), at: nowIso() };
    if (t === 'all') fz.all = entry; else fz.executors[t] = entry;
    return why.trim();
  });
  ctx.out.line(`Frozen: ${target === 'all' ? 'all executors' : target} (${why.trim()}).`);
  ctx.out.next(`solos unfreeze${target === 'all' ? '' : ` "${target}"`} when it is safe again`);
}
