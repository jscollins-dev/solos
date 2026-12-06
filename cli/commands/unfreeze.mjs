// solos unfreeze ["<executor>"]: the owner lifts a freeze on one executor, or the freeze on all.
import { editFreeze } from './freeze.mjs';
import { refuse } from '../lib/errors.mjs';

export const meta = {
  name: 'unfreeze', summary: 'Owner only: lifts a freeze on one executor, or on all.',
  usage: 'solos unfreeze ["<executor>"]', freezeCheck: false,
};

export async function run(ctx) {
  const target = await editFreeze(ctx, 'unfrozen', 'unfreeze executors', (fz, t) => {
    if (t === 'all' ? !fz.all : !fz.executors[t])
      refuse(`${t === 'all' ? 'There is no freeze on all executors' : t + ' is not frozen'}.`, 'Nothing to lift. `cat freeze.json` in solos-config shows what is frozen.');
    if (t === 'all') fz.all = null; else delete fz.executors[t];
    return '';
  });
  ctx.out.line(`Unfrozen: ${target === 'all' ? 'all executors' : target}.`);
  ctx.out.next('solos who   (see who holds what before work resumes)');
}
