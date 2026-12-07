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
    const failure = push(cwd);
    if (failure === null) return { pushed: true, queued: false, result: r };
    if (!retryable(failure)) {
      git(cwd, ['reset', '--quiet', '--keep', 'HEAD~1']); // nothing half-done is left behind
      const url = git(cwd, ['remote', 'get-url', 'origin'], { allowFail: true }) || 'the remote';
      throw new SolosError(`The remote refused the push: ${firstLine(failure)}`, {
        fix: denied(failure) ? `This checkout cannot push to ${url}. To try SOLOS on a copy, point origin at a repo you can push to (git remote set-url origin <url>). Nothing was changed.`
          : 'Nothing was changed. Fix what the remote or a hook reported, then try again.', code: 4 });
    }
    if (!needsPush && i === tries - 1) return { pushed: false, queued: true, result: r }; // keep it; solos sync pushes later
    git(cwd, ['reset', '--quiet', '--keep', 'HEAD~1']); // drop our commit, keep everything else, retry from fresh state
  }
  throw new SolosError(`Push kept failing after ${tries} tries.`, { fix: 'Run `solos sync`, then try again.', code: 4 });
}

// null when the push went through, otherwise git's error text.
function push(cwd) {
  try { git(cwd, ['push', '--quiet']); return null; } catch (e) { return e.stderr || e.message || 'push failed'; }
}
// 403 is matched as a whole number: git's lost-race messages carry commit hashes, which can contain "403".
// Lost a race (someone pushed first; newer git on Linux can say "incorrect old value provided") or the network blinked: fetch, rebase and try again. Anything else will not
// get better by retrying: no write access, a missing repo, a hook or rule on the remote saying no.
export const retryable = err => /non-fast-forward|fetch first|\[rejected\].*\(stale info\)|cannot lock ref|incorrect old value provided|Could not resolve host|Connection (reset|refused|timed out)|timed out|early EOF|unexpected disconnect/i.test(err)
  && !denied(err);
export const denied = err => /denied|\b403\b|Authentication failed|could not read Username|Repository not found|not found|Write access|read-only|deploy key/i.test(err);
const firstLine = err => (err.split('\n').map(l => l.replace(/^(remote: |fatal: |error: |ERROR: )+/, '').trim()).find(l => l && !/^To /.test(l)) || 'unknown error').slice(0, 200);
