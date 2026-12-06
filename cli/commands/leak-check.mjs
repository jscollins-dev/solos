// solos leak-check: scans a repo for strings from the owner's leak list, public or not. The pre-push hook
// runs the same scan on every push to a public repo.
import path from 'node:path';
import { git } from '../lib/git.mjs';
import { loadLeakList, loadPublic, scanTree, scanCommits, describe } from '../lib/leaks.mjs';
import { SolosError, usage } from '../lib/errors.mjs';

export const meta = {
  name: 'leak-check', freezeCheck: false,
  summary: 'Scans a repo\'s files and commit history for strings from leak-check.txt and emails not in allowed_emails.',
  usage: 'solos leak-check [<path>] [--rev <rev>] [--json]',
};

export async function run(ctx) {
  const { flags, _ } = ctx.args; const out = ctx.out;
  const dir = path.resolve(_[0] || '.');
  const top = git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!top) usage(`${dir} is not inside a git repo.`, 'Pass the path of a git checkout: solos leak-check <path>.');
  const rev = typeof flags.rev === 'string' ? flags.rev : 'HEAD';
  const sha = git(top, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFail: true });
  if (!sha) usage(`No commit "${rev}" in ${top}.`, 'Pass --rev with a branch, tag or commit that exists.');

  const config = ctx.config;
  const list = loadLeakList(config);
  const pub = loadPublic(config);
  const problems = [...scanTree(top, sha, list), ...scanCommits(top, sha, list, pub.allowed_emails)];
  const summary = { repo: top, rev, terms: list.length, allowed_emails: pub.allowed_emails.length };

  if (problems.length) {
    throw new SolosError(`${problems.length} problem(s) in ${top} at ${rev}:\n${problems.map(p => '  ' + describe(p)).join('\n')}`, {
      fix: 'Remove or replace the strings in the files and commit. For a commit\'s message or email, rewrite the commit (git commit --amend, or git rebase -i; set the author to an allowed email). A false hit means leak-check.txt in your config needs a change.',
      data: { ...summary, problems },
    });
  }
  for (const [k, v] of Object.entries(summary)) out.set(k, v);
  out.set('problems', []);
  if (!list.length) out.line(`! leak-check.txt in ${config} is missing or empty, so no strings were checked.`);
  out.line(`Clean: ${top} at ${rev} (${list.length} string(s) checked over files and commit history${pub.allowed_emails.length ? `, commit emails checked against ${pub.allowed_emails.length} allowed` : ''}).`);
  out.next(list.length ? 'git push' : `add the strings that must stay private to ${path.join(config, 'leak-check.txt')}, one per line`);
}
