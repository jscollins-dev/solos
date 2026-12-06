// solos sync: push commits that were queued offline (checkpoints, notes, edits).
import { git, fetch, hasUpstream, ahead } from '../lib/git.mjs';
import { refuse } from '../lib/errors.mjs';

export const meta = { name: 'sync', summary: 'Pushes changes saved while offline.', usage: 'solos sync' };

export async function run(ctx) {
  const { out } = ctx; const space = ctx.space; const cwd = space.root;
  if (!hasUpstream(cwd)) refuse(`${space.name} has no remote to push to.`, 'Set an upstream for the space checkout (`git push -u origin main`).', 4);
  const queued = ahead(cwd);
  if (!fetch(cwd)) refuse(`Cannot reach the remote; ${queued} change(s) still queued.`, 'Run `solos sync` again when online.', 4);
  if (git(cwd, ['rebase', '--quiet', '--autostash', '@{u}'], { allowFail: true }) === null) {
    git(cwd, ['rebase', '--abort'], { allowFail: true });
    refuse('Local commits conflict with the remote.', 'Resolve by hand in the space checkout, then run `solos sync`.', 5);
  }
  const n = ahead(cwd);
  out.set('pushed', n);
  if (!n) { out.line('Nothing queued; up to date.'); out.next('solos jobs'); return; }
  if (git(cwd, ['push', '--quiet'], { allowFail: true }) === null) refuse(`Push failed; ${n} change(s) still queued.`, 'Run `solos sync` again.', 4);
  out.line(`Pushed ${n} queued change(s) in ${space.name}.`);
  out.next('solos jobs');
}
