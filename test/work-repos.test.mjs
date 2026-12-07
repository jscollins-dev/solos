// solos check --work: commits in a repo named by config work.json must carry Job: for a job the author held.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world } from './helpers.mjs';
import { git as runGit, gitSpawn } from './git.mjs';
import { loadWork, matchingWork } from '../cli/lib/work.mjs';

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

// A claimed job and a work repo whose url is the bare remote with a trailing slash, so the match is the loose one.
function claimed() {
  const w = world();
  const owner = w.machine('owner@m0');
  const alpha = w.machine('alpha@m1');
  const id = ok(owner.run(['job', 'new', '--area', 'development', 'Build the page'])).id;
  alpha.git('pull', '-q');
  ok(alpha.run(['start', id], { env: at('2026-12-01T12:00:00Z') }));
  ok(alpha.run(['checkpoint', id, 'Started'], { env: at('2026-12-01T12:10:00Z') }));
  const site = workRepo(w.root);
  fs.writeFileSync(path.join(alpha.config, 'work.json'), JSON.stringify({
    repos: [{ url: site.bare + '/', space: 'test' }],
  }, null, 2) + '\n');
  const check = (range = `${site.base}..HEAD`) => alpha.run(['check', '--work', site.work, '--commits', range]);
  return { w, owner, alpha, id, ...site, check };
}

test('work.json matches a remote loosely and can name one job', () => {
  const entries = [
    { url: 'https://Git.Example.com/Someone/Site.git/', path: null, space: 'wbj', job: null },
    { url: 'https://git.example.com/someone/one.git', path: '/home/me/one', space: 'wbj', job: 'W12' },
  ];
  assert.equal(matchingWork(entries, '/tmp/site', ['git@git.example.com:someone/site']).length, 1);
  assert.equal(matchingWork(entries, '/tmp/other', ['git@git.example.com:someone/other']).length, 0);
  assert.equal(matchingWork(entries, '/home/me/one', []).length, 1);
  assert.equal(matchingWork(entries, '/home/me/one', [])[0].job, 'W12');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-work-'));
  fs.writeFileSync(path.join(dir, 'work.json'), JSON.stringify({ repos: [{ url: 'https://git.example.com/a.git', path: '~/site', space: 'wbj', job: 'W12' }] }));
  const loaded = loadWork(dir);
  assert.equal(loaded[0].path, path.join(os.homedir(), 'site'));
  assert.equal(loaded[0].job, 'W12');
  assert.deepEqual(loadWork(path.join(dir, 'absent')), []);
  fs.rmSync(dir, { recursive: true, force: true });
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
    assert.deepEqual(r.spaces, ['test']);
    assert.equal(git(work, ['rev-parse', 'HEAD']), before);
    assert.equal(git(work, ['status', '--porcelain']), '');
    assert.equal(alpha.git('status', '--porcelain'), '');
  } finally { w.cleanup(); }
});

test('a repo named for one job refuses a commit for another, and an unnamed repo is refused', () => {
  const { w, owner, alpha, id, work, bare, base } = claimed();
  try {
    const other = ok(owner.run(['job', 'new', '--area', 'development', 'The other page'])).id;
    alpha.git('pull', '-q');
    ok(alpha.run(['start', other], { env: at('2026-12-01T12:20:00Z') }));
    fs.writeFileSync(path.join(alpha.config, 'work.json'), JSON.stringify({
      repos: [{ url: bare, space: 'test', job: id }],
    }, null, 2) + '\n');
    commitWork(work, `Wrong job\n\nJob: ${other}`, at('2026-12-01T12:40:00Z'));
    const r = alpha.run(['check', '--work', work, '--commits', `${base}..HEAD`]);
    assert.equal(r.code, 1);
    assert.match(r.json.problems[0].problem, new RegExp(`names ${other}, but this repo is named for ${id}`));

    const elsewhere = path.join(w.root, 'elsewhere');
    git(w.root, ['init', '-q', '-b', 'main', elsewhere]);
    const refused = alpha.run(['check', '--work', elsewhere]);
    assert.equal(refused.code, 1);
    assert.match(refused.json.error, /not named in work\.json/);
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
    const r = ok(alpha.run(['check', '--work', work, '--commits', `${base}..HEAD`]));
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
