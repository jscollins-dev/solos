// Commit signatures against a space's allowed_signers (CI runs this on every push: `solos check --commits <range>`).
//
// Commits are verified with allowed_signers as it was before the range, changed only by commits in the range that
// the owner signed: a push cannot authorise itself by adding a key, and a key the owner adds counts from the next
// commit. Rules per commit:
//   1. signed, with a good signature by a principal in allowed_signers;
//   2. an Executor: trailer, if any, names that same principal;
//   3. a hand commit (Job: trailer, no Via: solos) is signed by the owner or by the job's claim holder at that commit;
//   4. allowed_signers, executors.json and space.json change only in commits signed by the owner.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from './git.mjs';
import { parseTrailers } from './events.mjs';
import { parse } from './frontmatter.mjs';

const OWNER_FILES = ['allowed_signers', 'executors.json', 'space.json'];

export function checkCommits(space, range) {
  const root = space.root;
  const shas = git(root, ['rev-list', '--reverse', range]).split('\n').filter(Boolean);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-signers-'));
  const problems = [];
  const first = shas[0] && git(root, ['rev-parse', '--verify', '--quiet', `${shas[0]}^`], { allowFail: true });
  let trusted = (first && git(root, ['show', `${first}:allowed_signers`], { allowFail: true })) || '';
  try {
    for (const sha of shas) {
      const short = sha.slice(0, 8);
      const subject = git(root, ['log', '-1', '--format=%s', sha]);
      const add = msg => problems.push({ commit: short, subject, problem: msg });

      const parent = git(root, ['rev-parse', '--verify', '--quiet', `${sha}^`], { allowFail: true });
      const signers = path.join(tmp, `${short}.signers`);
      fs.writeFileSync(signers, trusted);

      const [status = 'N', principal = ''] = git(root, ['-c', `gpg.ssh.allowedSignersFile=${signers}`,
        'log', '-1', '--format=%G?%n%GS', sha], { allowFail: true })?.split('\n') ?? [];
      if (status !== 'G') {
        add(status === 'N' ? 'is not signed' : `has no good signature from a key in allowed_signers (status ${status}${principal ? `, signer ${principal}` : ''})`);
        continue;
      }

      const t = parseTrailers(git(root, ['log', '-1', '--format=%B', sha]));
      if (t.executor && t.executor !== principal) add(`says Executor: ${t.executor} but is signed by ${principal}`);

      if (t.job && t.job !== 'none' && t.via !== 'solos' && !space.isOwner(principal)) {
        const holder = claimHolder(root, sha, space.prefix, t.job);
        if (holder !== principal) add(`is a hand commit on ${t.job} by ${principal}, but ${holder ? `${holder} holds the claim` : 'nobody holds the claim'}`);
      }

      const changed = git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', ...(parent ? [] : ['--root']), sha]).split('\n');
      const touched = OWNER_FILES.filter(f => changed.includes(f));
      if (touched.length && !space.isOwner(principal)) add(`changes ${touched.join(', ')}, which only ${space.owner} may change (signed by ${principal})`);
      else if (touched.includes('allowed_signers')) trusted = git(root, ['show', `${sha}:allowed_signers`], { allowFail: true }) || '';
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { checked: shas.length, problems };
}

// claimed_by of the job file for `id` in the tree at `sha`, or null.
function claimHolder(root, sha, prefix, id) {
  const file = git(root, ['ls-tree', '-r', '--name-only', sha]).split('\n')
    .find(f => f.split('/').includes('jobs') && new RegExp(`^${id}(-[^/]*)?\\.md$`).test(path.basename(f)));
  if (!file || !id.startsWith(prefix)) return null;
  const by = parse(git(root, ['show', `${sha}:${file}`])).data.claimed_by;
  return by && by !== 'none' ? by : null;
}
