// The push-with-retry transaction (spec: "Pushing").
// attempt() re-reads state, checks preconditions (throwing a refusal before writing anything),
// writes files and returns { files, message }. It runs again from fresh state after a rejected push.
import { git, fetch, hasUpstream, commit } from './git.mjs';
import { SolosError } from './errors.mjs';

export async function transact(space, { needsPush, attempt, tries = 5 }) {
  const cwd = space.root;
  if (!hasUpstream(cwd)) {
    if (needsPush) throw new SolosError(`${space.name} has no remote to push to.`, { fix: 'Set an upstream for the space checkout (`git push -u origin main`).', code: 4 });
    const r = attempt(); commit(cwd, r.files, r.message); return { pushed: false, queued: true, result: r };
  }
  for (let i = 0; i < tries; i++) {
    if (!fetch(cwd)) {
      space.offline = true;
      if (needsPush) throw new SolosError('Cannot reach the remote, and this change needs a push to count.', { fix: 'Try again when online. Nothing was changed.', code: 4 });
      const r = attempt(); commit(cwd, r.files, r.message);
      return { pushed: false, queued: true, result: r };
    }
    if (git(cwd, ['rebase', '--quiet', '--autostash', '@{u}'], { allowFail: true }) === null) {
      git(cwd, ['rebase', '--abort'], { allowFail: true });
      throw new SolosError('Local commits conflict with the remote.', { fix: 'Resolve by hand in the space checkout, then run `solos sync`.', code: 5 });
    }
    const r = attempt();
    commit(cwd, r.files, r.message);
    if (git(cwd, ['push', '--quiet'], { allowFail: true }) !== null) return { pushed: true, queued: false, result: r };
    if (!needsPush && i === tries - 1) return { pushed: false, queued: true, result: r }; // keep it; solos sync pushes later
    git(cwd, ['reset', '--quiet', '--keep', 'HEAD~1']); // drop our commit, keep everything else, retry from fresh state
  }
  throw new SolosError(`Push kept failing after ${tries} tries.`, { fix: 'Run `solos sync`, then try again.', code: 4 });
}
