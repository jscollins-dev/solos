// solos check --repo: commits in any code repo must carry Job: for a job the author held, unless repos.json skips the repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world } from './helpers.mjs';
import { checkResult } from './check-result.mjs';
import { git as runGit, gitSpawn } from './git.mjs';
import { loadRepos, skippedBy } from '../cli/lib/repos.mjs';

// test/git.mjs runs git with no identity and no machine config; these keep the (cwd, args, env) shape used below.
const git = (cwd, args, env) => runGit(args, { cwd, env }).trim();
const gitResult = (cwd, args, env) => { const r = gitSpawn(args, { cwd, env }); return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }; };
const ok = (r, msg = '') => { assert.equal(r.code, 0, msg + (r.stdout || '') + (r.stderr || '')); return r.json; };
const at = iso => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso, SOLOS_NOW: iso });

function workRepo(root) {
  const bare = path.join(root, 'remotes', 'site.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(root, ['init', '-q', '--bare', '-b', 'main', bare]);
  const work = path.join(root, 'site');
  git(root, ['clone', '-q', bare, work]);
  git(work, ['config', 'user.name', 'alpha@m1']);
  git(work, ['config', 'user.email', 'alpha@m1@test']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(work, 'README.md'), 'site\n');
  git(work, ['add', 'README.md']);
  const seeded = gitResult(work, ['commit', '-q', '-m', 'Init'], at('2026-11-01T00:00:00Z'));
  assert.equal(seeded.code, 0, seeded.stderr);
  return { bare, work, base: git(work, ['rev-parse', 'HEAD']) };
}

function commitWork(work, msg, env = {}) {
  fs.appendFileSync(path.join(work, 'page.txt'), msg.split('\n')[0] + '\n');
  const add = gitResult(work, ['add', '-A']);
  assert.equal(add.code, 0, add.stderr);
  const r = gitResult(work, ['commit', '-q', '-m', msg], env);
  assert.equal(r.code, 0, r.stderr);
}

// A claimed job and a code repo. No config names the repo: every repo is checked.
function claimed() {
  const w = world();
  const owner = w.machine('owner@m0');
  const alpha = w.machine('alpha@m1');
  const id = ok(owner.run(['job', 'new', '--area', 'development', 'Build the page'])).id;
  alpha.git('pull', '-q');
  ok(alpha.run(['start', id], { env: at('2026-12-01T12:00:00Z') }));
  ok(alpha.run(['checkpoint', id, 'Started'], { env: at('2026-12-01T12:10:00Z') }));
  const site = workRepo(w.root);
  const check = (range = `${site.base}..HEAD`) => { const r = alpha.run(['check', '--repo', site.work, '--commits', range]); checkResult(r); return r; };
  return { w, owner, alpha, id, ...site, check };
}

test('repos.json skips repos by a loosely matched url or a path, and sets the day checking starts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-repos-'));
  try {
    assert.deepEqual(loadRepos(dir), { since: null, skip: [] });
    fs.writeFileSync(path.join(dir, 'repos.json'), JSON.stringify({
      since: '2026-12-08',
      skip: [{ url: 'https://Git.Example.com/Someone/AIOS.git/' }, { path: '~/old-game' }],
    }));
    const r = loadRepos(dir);
    assert.equal(r.since, '2026-12-08');
    assert.equal(r.skip[1].path, path.join(os.homedir(), 'old-game'));
    assert.ok(skippedBy(r.skip, '/tmp/aios', ['git@git.example.com:someone/aios']));
    assert.ok(skippedBy(r.skip, path.join(os.homedir(), 'old-game'), []));
    assert.equal(skippedBy(r.skip, '/tmp/site', ['git@git.example.com:someone/site']), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a commit with no Job: trailer fails', () => {
  const { w, check, work } = claimed();
  try {
    commitWork(work, 'Add a page', at('2026-12-01T12:30:00Z'));
    const r = check();
    assert.equal(r.code, 1);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.problems.length, 1);
    assert.match(r.json.problems[0].problem, /has no Job: trailer/);
    assert.match(r.json.problems[0].subject, /^Add a page$/);
  } finally { w.cleanup(); }
});

test('a trailer naming an unknown job fails', () => {
  const { w, check, work } = claimed();
  try {
    commitWork(work, 'Name a missing job\n\nJob: T999', at('2026-12-01T12:30:00Z'));
    const r = check();
    assert.equal(r.code, 1);
    assert.match(r.json.problems[0].problem, /names T999, which is not a job in test/);
  } finally { w.cleanup(); }
});

test('a job claimed by a different executor fails', () => {
  const { w, id, check, work } = claimed();
  try {
    commitWork(work, `Someone else\n\nJob: ${id}`, {
      ...at('2026-12-01T12:30:00Z'),
      GIT_AUTHOR_NAME: 'beta@m2', GIT_AUTHOR_EMAIL: 'beta@m2@test',
      GIT_COMMITTER_NAME: 'beta@m2', GIT_COMMITTER_EMAIL: 'beta@m2@test',
    });
    const r = check();
    assert.equal(r.code, 1);
    assert.match(r.json.problems[0].problem, new RegExp(`is by beta@m2, but alpha@m1 holds ${id}`));
  } finally { w.cleanup(); }
});

test('a commit after the job is done fails, and one made while it was claimed does not', () => {
  const { w, alpha, id, check, work } = claimed();
  try {
    commitWork(work, `While it was open\n\nJob: ${id}`, at('2026-12-01T12:30:00Z'));
    ok(alpha.run(['job', 'done', id, 'Shipped'], { env: at('2026-12-01T13:00:00Z') }));
    commitWork(work, `Too late\n\nJob: ${id}`, at('2026-12-01T14:00:00Z'));
    const r = check();
    assert.equal(r.code, 1);
    assert.equal(r.json.problems.length, 1, JSON.stringify(r.json.problems));
    assert.match(r.json.problems[0].subject, /^Too late$/);
    assert.match(r.json.problems[0].problem, new RegExp(`lands after ${id} is done`));
  } finally { w.cleanup(); }
});

test('a commit on the job the author holds passes, and the check does not write', () => {
  const { w, alpha, id, check, work } = claimed();
  try {
    commitWork(work, `Build the page\n\nJob: ${id}`, at('2026-12-01T12:30:00Z'));
    const before = git(work, ['rev-parse', 'HEAD']);
    const r = ok(check());
    assert.equal(r.ok, true);
    assert.equal(r.checked, 1);
    assert.deepEqual(r.problems, []);
    assert.equal(r.since, null);
    assert.equal(git(work, ['rev-parse', 'HEAD']), before);
    assert.equal(git(work, ['status', '--porcelain']), '');
    assert.equal(alpha.git('status', '--porcelain'), '');
  } finally { w.cleanup(); }
});

test('a job id no space has fails', () => {
  const { w, check, work } = claimed();
  try {
    commitWork(work, 'Names another prefix\n\nJob: Z5', at('2026-12-01T12:30:00Z'));
    const r = check();
    assert.equal(r.code, 1);
    assert.match(r.json.problems[0].problem, /names Z5, which is not a job in any space/);
  } finally { w.cleanup(); }
});

test('a skipped repo, a space and the config repo are refused, not checked', () => {
  const { w, alpha, work, bare } = claimed();
  try {
    fs.writeFileSync(path.join(alpha.config, 'repos.json'), JSON.stringify({ skip: [{ url: bare + '/' }] }));
    let r = alpha.run(['check', '--repo', work]);
    assert.equal(r.code, 1);
    assert.match(String(r.json.error), /is skipped in repos\.json/, JSON.stringify(r.json));
    r = alpha.run(['check', '--repo', alpha.space]);
    assert.equal(r.code, 1);
    assert.match(String(r.json.error), /is a space, not a code repo/, JSON.stringify(r.json));
    r = alpha.run(['check', '--repo', alpha.config]);
    assert.equal(r.code, 1);
    assert.match(String(r.json.error), /is the SOLOS config repo/, JSON.stringify(r.json));
  } finally { w.cleanup(); }
});

test('with no range, commits before repos.json "since" are not checked; a range is checked whole', () => {
  const { w, alpha, id, work, base } = claimed();
  try {
    commitWork(work, 'Before SOLOS', at('2026-11-15T12:00:00Z'));
    commitWork(work, `After\n\nJob: ${id}`, at('2026-12-01T12:30:00Z'));
    fs.writeFileSync(path.join(alpha.config, 'repos.json'), JSON.stringify({ since: '2026-12-01' }));
    const r = ok(alpha.run(['check', '--repo', work]));
    assert.equal(r.checked, 1);
    assert.equal(r.since, '2026-12-01');
    const ranged = alpha.run(['check', '--repo', work, '--commits', `${base}..HEAD`]);
    assert.equal(ranged.code, 1);
    assert.deepEqual(checkResult(ranged).problems.map(p => p.subject), ['Before SOLOS']);
  } finally { w.cleanup(); }
});

test('a signature names the executor, ahead of the author name', () => {
  const { w, alpha, id, work, base } = claimed();
  try {
    const key = path.join(w.root, 'alpha.key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'alpha', '-f', key]);
    const pub = fs.readFileSync(key + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
    fs.writeFileSync(path.join(alpha.space, 'allowed_signers'), `alpha@m1 namespaces="git" ${pub}\n`);
    git(work, ['config', 'gpg.format', 'ssh']);
    git(work, ['config', 'user.signingkey', key]);
    git(work, ['config', 'commit.gpgsign', 'true']);
    commitWork(work, `Signed by alpha\n\nJob: ${id}`, {
      ...at('2026-12-01T12:30:00Z'),
      GIT_AUTHOR_NAME: 'Pat Example', GIT_AUTHOR_EMAIL: 'pat@example.invalid',
      GIT_COMMITTER_NAME: 'Pat Example', GIT_COMMITTER_EMAIL: 'pat@example.invalid',
    });
    const r = ok(alpha.run(['check', '--repo', work, '--commits', `${base}..HEAD`]));
    assert.equal(r.checked, 1);
    assert.deepEqual(r.problems, []);
  } finally { w.cleanup(); }
});

// A fresh ssh key. With a principal, it goes in the checking machine's allowed_signers; without one, git knows nothing of it.
function signingKey(w, alpha, name, principal) {
  const key = path.join(w.root, `${name}.key`);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key]);
  const pub = fs.readFileSync(key + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
  if (principal) {
    fs.appendFileSync(path.join(alpha.space, 'allowed_signers'), `${principal} namespaces="git" ${pub}\n`);
    // Uncommitted on purpose: the check reads the checkout as it stands, and solos refuses to finish a job over a dirty one.
    fs.appendFileSync(path.join(alpha.space, '.git', 'info', 'exclude'), 'allowed_signers\n');
  }
  return key;
}
const signedBy = key => ({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'gpg.format', GIT_CONFIG_VALUE_0: 'ssh',
  GIT_CONFIG_KEY_1: 'user.signingkey', GIT_CONFIG_VALUE_1: key, GIT_CONFIG_KEY_2: 'commit.gpgsign', GIT_CONFIG_VALUE_2: 'true' });
const as = name => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: `${name}@test`, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: `${name}@test` });

test('the owner\'s signed commit need not hold the job, but still needs the trailer and a job that is not done', () => {
  const { w, alpha, id, check, work } = claimed();
  try {
    const key = signingKey(w, alpha, 'owner', 'owner');
    commitWork(work, `Owner fixes a typo\n\nJob: ${id}`, { ...at('2026-12-01T12:30:00Z'), ...as('owner'), ...signedBy(key) });
    commitWork(work, 'Owner forgets the trailer', { ...at('2026-12-01T12:35:00Z'), ...as('owner'), ...signedBy(key) });
    ok(alpha.run(['job', 'done', id, 'Shipped'], { env: at('2026-12-01T13:00:00Z') }));
    commitWork(work, `Owner after done\n\nJob: ${id}`, { ...at('2026-12-01T14:00:00Z'), ...as('owner'), ...signedBy(key) });
    const r = check();
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.problems.map(p => p.subject), ['Owner forgets the trailer', 'Owner after done'], JSON.stringify(r.json.problems));
    assert.match(r.json.problems[1].problem, new RegExp(`lands after ${id} is done`));
  } finally { w.cleanup(); }
});

test('an unsigned commit under the owner\'s name still has to hold the job', () => {
  const { w, id, check, work } = claimed();
  try {
    commitWork(work, `Says it is the owner\n\nJob: ${id}`, { ...at('2026-12-01T12:30:00Z'), ...as('owner') });
    const r = check();
    assert.equal(r.code, 1);
    assert.match(r.json.problems[0].problem, new RegExp(`is by owner, but alpha@m1 holds ${id}`));
  } finally { w.cleanup(); }
});

test('a signature from a key not in allowed_signers fails, even under the holder\'s name', () => {
  const { w, alpha, id, check, work } = claimed();
  try {
    signingKey(w, alpha, 'alpha', 'alpha@m1');
    const stranger = signingKey(w, alpha, 'stranger');
    commitWork(work, `Unknown key\n\nJob: ${id}`, { ...at('2026-12-01T12:30:00Z'), ...signedBy(stranger) });
    const r = check();
    assert.equal(r.code, 1);
    assert.match(r.json.problems[0].problem, /has no good signature from a key in allowed_signers/);
  } finally { w.cleanup(); }
});

test('a commit GitHub made fails and says to merge with a merge commit', () => {
  const { w, alpha, id, check, work } = claimed();
  try {
    signingKey(w, alpha, 'alpha', 'alpha@m1');
    const github = signingKey(w, alpha, 'github');
    commitWork(work, `Squashed on GitHub (#3)\n\nJob: ${id}`, {
      ...at('2026-12-01T12:30:00Z'), ...signedBy(github), GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com',
    });
    const r = check();
    assert.equal(r.code, 1);
    assert.match(r.json.problems[0].problem, /was made by GitHub/);
    assert.ok(r.json.next.some(s => /merge commit/.test(s)), JSON.stringify(r.json.next));
  } finally { w.cleanup(); }
});

test('a merge commit is exempt; the commits it brings in are checked', () => {
  const { w, id, check, work } = claimed();
  try {
    git(work, ['checkout', '-q', '-b', 'page']);
    commitWork(work, `On the branch\n\nJob: ${id}`, at('2026-12-01T12:30:00Z'));
    git(work, ['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(work, 'other.txt'), 'main\n');
    git(work, ['add', 'other.txt']);
    git(work, ['commit', '-q', '-m', `On main\n\nJob: ${id}`], at('2026-12-01T12:31:00Z'));
    const merged = gitResult(work, ['merge', '-q', '--no-ff', '--no-edit', 'page'], at('2026-12-01T12:40:00Z'));
    assert.equal(merged.code, 0, merged.stderr);
    const r = ok(check());
    assert.equal(r.checked, 3);
    assert.deepEqual(r.problems, []);
  } finally { w.cleanup(); }
});
