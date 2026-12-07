import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { solos } from './helpers.mjs';
import { git as runGit } from './git.mjs';
import { leakWorld } from './helpers-leak.mjs';
import { matcher, isPublicRemote, normalizeRemote, loadLeakList, loadPublic, scanTree, scanCommits } from '../cli/lib/leaks.mjs';

// Every listed string in this file is made up.
const TERMS = ['zorblax', 'Quillfeather Bakery', 'vexmoor.example', 'sam'];

test('matching is whole-word and case-insensitive', () => {
  const m = matcher(TERMS);
  assert.deepEqual(m('a sample of samples, same as samuel'), []);
  assert.deepEqual(m('Sam said hi'), [{ line: 1, term: 'sam' }]);
  assert.deepEqual(m("ok\nsam's ZORBLAX notes"), [{ line: 2, term: 'sam' }, { line: 2, term: 'zorblax' }]);
  assert.deepEqual(m('order from quillfeather bakery today'), [{ line: 1, term: 'Quillfeather Bakery' }]);
  assert.deepEqual(m('see https://www.vexmoor.example/x and zorblaxian'), [{ line: 1, term: 'vexmoor.example' }]);
  assert.deepEqual(m('sam_x samzorblax'), []);
  assert.deepEqual(matcher([])('anything'), []);
});

test('remote URLs compare loosely across https, ssh, .git and case', () => {
  const pub = { repos: [{ url: 'https://git.example.com/Someone/Core.git' }, 'git@git.example.com:someone/space'] };
  for (const u of ['https://git.example.com/someone/core', 'git@git.example.com:Someone/Core.git', 'ssh://git@git.example.com/someone/core.git', 'https://token@git.example.com/someone/core/', 'https://git.example.com/someone/space.git'])
    assert.ok(isPublicRemote(u, pub), u);
  for (const u of ['https://git.example.com/someone/core-private', 'git@other.example.com:someone/core.git', ''])
    assert.ok(!isPublicRemote(u, pub), u);
  assert.equal(normalizeRemote('/tmp/x/open.git/'), '/tmp/x/open');
});

test('lists load with comments skipped; missing files mean nothing', () => {
  const w = leakWorld({ terms: TERMS, allowed: ['Tess@Example.invalid'] });
  assert.deepEqual(loadLeakList(w.config), TERMS);
  assert.deepEqual(loadPublic(w.config).allowed_emails, ['tess@example.invalid']);
  const empty = path.join(w.root, 'empty'); fs.mkdirSync(empty);
  assert.deepEqual(loadLeakList(empty), []);
  assert.deepEqual(loadPublic(empty), { repos: [], allowed_emails: [] });
  w.cleanup();
});

test('scanTree reports file:line, file names, and skips binary files', () => {
  const w = leakWorld({ terms: TERMS });
  w.commit({ 'notes.md': 'line one\nwe met Zorblax\n', 'zorblax/readme.txt': 'clean\n', 'pic.bin': Buffer.from([0, 1, 2, 0x7a, 0x6f, 0x72, 0x62, 0x6c, 0x61, 0x78]), 'sample.md': 'a sample\n' });
  const found = scanTree(w.work, 'HEAD', TERMS).sort((a, b) => (a.file + a.line).localeCompare(b.file + b.line));
  assert.deepEqual(found, [{ file: 'notes.md', line: 2, term: 'zorblax' }, { file: 'zorblax/readme.txt', line: 0, term: 'zorblax' }]);
  w.cleanup();
});

test('pre-push refuses a listed term to a public remote and allows it to a private one', () => {
  const w = leakWorld({ terms: TERMS });
  w.commit({ 'README.md': 'clean start\n' });
  assert.equal(w.git(['push', '-q', 'public', 'main']).code, 0);
  w.commit({ 'docs/guide.md': 'intro\nbuilt for Quillfeather Bakery\n' });
  const r = w.git(['push', '-q', 'public', 'main']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /docs\/guide\.md:2 has "Quillfeather Bakery"/);
  assert.match(r.stderr, /Fix: /);
  assert.equal(w.git(['push', '-q', 'private', 'main']).code, 0, 'a private remote is not checked');
  w.cleanup();
});

test('pre-push scans only the new commits, but the whole tree', () => {
  const w = leakWorld({ terms: TERMS });
  w.commit({ 'a.md': 'clean\n' }, 'Start the zorblax work');
  assert.equal(w.git(['push', '-q', 'private', 'main']).code, 0);
  let r = w.git(['push', '-q', 'public', 'main']);
  assert.notEqual(r.code, 0, 'a new branch on the remote scans every commit it reaches');
  assert.match(r.stderr, /message line 1 has "zorblax"/);
  w.git(['commit', '-q', '--amend', '-m', 'Start the work']);
  assert.equal(w.git(['push', '-q', 'public', 'main']).code, 0);
  w.commit({ 'b.md': 'more\n' }, 'Add b');
  assert.equal(w.git(['push', '-q', 'public', 'main']).code, 0);
  w.cleanup();
});

test('a new branch is checked only for commits the remote does not already have', () => {
  const w = leakWorld({ terms: TERMS });
  w.commit({ 'a.md': 'clean\n' });
  assert.equal(w.git(['push', '-q', 'public', 'main']).code, 0);
  // A commit that reached the public main some other way (merged on GitHub, pushed from another machine).
  w.commit({ 'b.md': 'clean\n' }, 'Start the zorblax work');
  assert.equal(w.git(['push', '-q', '--no-verify', 'public', 'main']).code, 0);
  // A new branch from that main, with a clean commit, is not blocked by what is already public.
  assert.equal(w.git(['switch', '-q', '-c', 'feature']).code, 0);
  w.commit({ 'c.md': 'clean\n' }, 'Add c');
  let r = w.git(['push', '-q', 'public', 'feature']);
  assert.equal(r.code, 0, r.stderr);
  // Its own new commits are still checked.
  assert.equal(w.git(['switch', '-q', '-c', 'second']).code, 0);
  w.commit({ 'd.md': 'clean\n' }, 'More zorblax');
  r = w.git(['push', '-q', 'public', 'second']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /message line 1 has "zorblax"/);
  assert.equal((r.stderr.match(/has "zorblax"/g) || []).length, 1, 'only the new commit, not the one already public');
  w.cleanup();
});

// A leak already on the public main (pushed without the hook), then a clean new branch from it.
function leakedMain(w) {
  w.commit({ 'a.md': 'clean\n' });
  assert.equal(w.git(['push', '-q', 'public', 'main']).code, 0);
  w.commit({ 'b.md': 'clean\n' }, 'Start the zorblax work');
  assert.equal(w.git(['push', '-q', '--no-verify', 'public', 'main']).code, 0);
  assert.equal(w.git(['switch', '-q', '-c', 'feature']).code, 0);
  w.commit({ 'c.md': 'clean\n' }, 'Add c');
}

test('a push by URL does not trust any tracking refs, so every commit is checked', () => {
  const w = leakWorld({ terms: TERMS });
  leakedMain(w);
  const r = w.git(['push', '-q', w.publicRemote, 'feature']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /message line 1 has "zorblax"/);
  w.cleanup();
});

test('a remote that fetches from a private repo and also pushes to the public one is checked in full', () => {
  const w = leakWorld({ terms: TERMS });
  w.commit({ 'a.md': 'clean\n' }, 'Start the zorblax work');
  assert.equal(w.git(['remote', 'add', 'all', w.privateRemote]).code, 0);
  assert.equal(w.git(['remote', 'set-url', '--add', '--push', 'all', w.privateRemote]).code, 0);
  assert.equal(w.git(['remote', 'set-url', '--add', '--push', 'all', w.publicRemote]).code, 0);
  assert.equal(w.git(['fetch', '-q', 'all']).code, 0);
  // Git pushes to the private URL first, which moves refs/remotes/all/main to the new commit before the public one.
  const r = w.git(['push', '-q', 'all', 'main']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /message line 1 has "zorblax"/);
  assert.equal(w.git(['--git-dir', w.publicRemote, 'rev-parse', '-q', '--verify', 'refs/heads/main']).code, 1, 'nothing reached the public repo');
  w.cleanup();
});

test('a glob remote name or a pushInsteadOf alias does not exclude other remotes\' refs', () => {
  const w = leakWorld({ terms: TERMS });
  w.commit({ 'a.md': 'clean\n' }, 'Start the zorblax work');
  assert.equal(w.git(['push', '-q', 'private', 'main']).code, 0);
  assert.equal(w.git(['config', 'remote.*.url', w.publicRemote]).code, 0);
  let r = w.git(['push', '-q', '*', 'main']);
  assert.notEqual(r.code, 0, 'remote "*"');
  assert.match(r.stderr, /message line 1 has "zorblax"/);
  assert.equal(w.git(['config', '--unset', 'remote.*.url']).code, 0);
  assert.equal(w.git(['config', `url.${w.publicRemote}.pushInsteadOf`, 'priv*']).code, 0);
  r = w.git(['push', '-q', 'priv*', 'main']);
  assert.notEqual(r.code, 0, 'alias "priv*"');
  assert.match(r.stderr, /message line 1 has "zorblax"/);
  w.cleanup();
});

test('pre-push refuses a commit whose author email is not allowed', () => {
  const w = leakWorld({ terms: TERMS, allowed: ['tess@example.invalid'] });
  w.commit({ 'README.md': 'clean\n' });
  assert.equal(w.git(['push', '-q', 'public', 'main']).code, 0);
  w.commit({ 'more.md': 'still clean\n' }, 'Add more', { GIT_AUTHOR_EMAIL: 'someone@elsewhere.invalid' });
  const r = w.git(['push', '-q', 'public', 'main']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /author email someone@elsewhere\.invalid is not in allowed_emails/);
  w.cleanup();
});

test('a clean push passes, and deleting a remote ref always passes', () => {
  const w = leakWorld({ terms: TERMS, allowed: ['tess@example.invalid'] });
  w.commit({ 'README.md': 'a sample project\n' });
  assert.equal(w.git(['push', '-q', 'public', 'main']).code, 0);
  assert.equal(w.git(['push', '-q', 'public', 'main:topic']).code, 0);
  w.commit({ 'later.md': 'zorblax\n' });
  const r = w.git(['push', '-q', 'public', '--delete', 'topic']);
  assert.equal(r.code, 0, r.stderr);
  w.cleanup();
});

test('pre-push does nothing without a config', () => {
  const w = leakWorld({ terms: TERMS });
  w.commit({ 'README.md': 'zorblax\n' });
  const r = w.git(['push', '-q', 'public', 'main'], { SOLOS_CONFIG: '' });
  assert.equal(r.code, 0, r.stderr);
  w.cleanup();
});

test('solos leak-check finds a term in a file and in history, and reports a clean repo', () => {
  const w = leakWorld({ terms: TERMS, allowed: ['tess@example.invalid'] });
  w.commit({ 'README.md': 'a sample project\n' });
  let r = solos(['leak-check', w.work], { cwd: w.root, env: w.env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.problems, []);
  assert.equal(r.json.terms, TERMS.length);

  w.commit({ 'src/app.js': '// talk to vexmoor.example\n' }, 'Add app', { GIT_AUTHOR_EMAIL: 'other@elsewhere.invalid' });
  r = solos(['leak-check', w.work], { cwd: w.root, env: w.env });
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.problems.filter(p => p.file), [{ file: 'src/app.js', line: 1, term: 'vexmoor.example' }]);
  assert.ok(r.json.problems.some(p => p.email === 'other@elsewhere.invalid'));

  r = solos(['leak-check', w.work, '--rev', 'HEAD~1'], { cwd: w.root, env: w.env });
  assert.equal(r.code, 0, 'an earlier rev is clean');
  w.cleanup();
});

test('scanCommits checks author and committer names and emails', () => {
  const w = leakWorld({ terms: TERMS });
  w.commit({ 'a.md': 'x\n' }, 'Plain', { GIT_COMMITTER_NAME: 'Sam Zorblax', GIT_COMMITTER_EMAIL: 'ops@vexmoor.example' });
  const found = scanCommits(w.work, 'HEAD', TERMS, []).map(p => `${p.where}:${p.term}`).sort();
  assert.deepEqual(found, ['committer email:vexmoor.example', 'committer name:sam', 'committer name:zorblax']);
  assert.deepEqual(scanCommits(w.work, 'HEAD', TERMS, ['tess@example.invalid']).filter(p => p.email).map(p => p.where), ['committer email']);
  w.cleanup();
});

test('setup installs the hooks in a local checkout of a public repo', () => {
  const w = leakWorld({ terms: TERMS, hooks: false });
  const env = { ...w.env, SOLOS_STATE: path.join(w.root, 'st') }; delete env.SOLOS_CONFIG;
  const r = solos(['setup', '--config', w.config, '--executor', 'alpha@m1'], { cwd: w.root, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.public_repos, [w.work]);
  const hp = runGit(['config', 'core.hooksPath'], { cwd: w.work }).trim();
  assert.match(hp, /hooks$/);
  w.cleanup();
});

test('an approved email approves its name: the owner can publish under their own name', () => {
  const w = leakWorld({ terms: TERMS });
  w.commit({ 'a.md': 'x\n' }, 'Plain', { GIT_AUTHOR_NAME: 'Sam Zorblax', GIT_AUTHOR_EMAIL: 'sam@users.invalid', GIT_COMMITTER_NAME: 'Sam Zorblax', GIT_COMMITTER_EMAIL: 'sam@users.invalid' });
  assert.deepEqual(scanCommits(w.work, 'HEAD', TERMS, ['sam@users.invalid']), []);
  assert.ok(scanCommits(w.work, 'HEAD', TERMS, ['other@users.invalid']).some(p => p.where.endsWith('name')));
  w.cleanup();
});
