// solos check --commits: signatures, executors and claims on pushed commits (what CI runs on every push).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world } from './helpers.mjs';
import { gitAs, edit } from './helpers-c.mjs';

const ok = (r, msg = '') => { assert.equal(r.code, 0, msg + (r.stdout || '') + (r.stderr || '')); return r.json; };

// An SSH signing key for a machine; its checkout signs every commit with it.
function signWith(w, m, name) {
  const key = path.join(w.root, `${name}.key`);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key]);
  m.git('config', 'gpg.format', 'ssh');
  m.git('config', 'user.signingkey', key);
  m.git('config', 'commit.gpgsign', 'true');
  return fs.readFileSync(key + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
}
const commit = (m, msg, env) => {
  const r = gitAs(m, ['commit', '-q', '--no-verify', '-a', '-m', msg], env);
  assert.equal(r.code, 0, r.stderr);
};
const head = m => m.git('rev-parse', 'HEAD');

function setup() {
  const w = world();
  const owner = w.machine('owner@m0'); const alpha = w.machine('alpha@m1');
  const keys = { 'owner@m0': signWith(w, owner, 'owner'), 'alpha@m1': signWith(w, alpha, 'alpha') };
  edit(owner, 'allowed_signers', () => Object.entries(keys).map(([p, k]) => `${p} namespaces="git" ${k}`).join('\n') + '\n');
  owner.git('add', 'allowed_signers');
  commit(owner, 'Add signing keys');
  owner.git('push', '-q');
  const id = ok(owner.run(['job', 'new', '--area', 'development', 'Build the thing'])).id;
  alpha.git('pull', '-q');
  return { w, owner, alpha, id, base: head(alpha) };
}

test('signed commits made through solos pass', () => {
  const { w, alpha, id, base } = setup();
  ok(alpha.run(['start', id]));
  ok(alpha.run(['checkpoint', id, 'Scaffolded']));
  const r = ok(alpha.run(['check', '--commits', `${base}..HEAD`]));
  assert.equal(r.ok, true);
  assert.ok(r.checked >= 2, JSON.stringify(r));
  w.cleanup();
});

test('unsigned, mislabelled, unclaimed and owner-file commits are reported', () => {
  const { w, owner, alpha, id, base } = setup();
  const problems = () => alpha.run(['check', '--commits', `${base}..HEAD`]);

  edit(alpha, 'notes.md', () => 'one\n');
  alpha.git('add', 'notes.md');
  commit(alpha, 'Unsigned work', { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' });
  edit(alpha, 'notes.md', s => s + 'two\n');
  commit(alpha, `Pretend to be the owner\n\nExecutor: owner@m0`);
  edit(alpha, 'notes.md', s => s + 'three\n');
  commit(alpha, `Work on a job nobody gave me\n\nJob: ${id}`);
  edit(alpha, 'executors.json', s => s.replace('"max_workers": 2', '"max_workers": 9'));
  commit(alpha, 'Raise my own limit');

  const r = problems();
  assert.equal(r.code, 1);
  const found = r.json.problems.map(p => `${p.subject}: ${p.problem}`);
  assert.match(found[0], /^Unsigned work: is not signed/);
  assert.match(found[1], /^Pretend to be the owner: says Executor: owner@m0 but is signed by alpha@m1/);
  assert.match(found[2], new RegExp(`^Work on a job nobody gave me: is a hand commit on ${id} by alpha@m1, but nobody holds the claim`));
  assert.match(found[3], /^Raise my own limit: changes executors\.json, which only owner may change/);
  assert.equal(found.length, 4);
  void owner;
  w.cleanup();
});

test('a push cannot authorise its own new key', () => {
  const { w, alpha, base } = setup();
  const mallory = path.join(w.root, 'mallory.key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'mallory', '-f', mallory]);
  const pub = fs.readFileSync(mallory + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
  edit(alpha, 'allowed_signers', s => s + `mallory@m9 namespaces="git" ${pub}\n`);
  commit(alpha, 'Add a key');
  alpha.git('config', 'user.signingkey', mallory);
  edit(alpha, 'notes.md', () => 'hi\n');
  alpha.git('add', 'notes.md');
  commit(alpha, 'Work as the new key');

  const r = alpha.run(['check', '--commits', `${base}..HEAD`]);
  assert.equal(r.code, 1);
  const found = r.json.problems.map(p => `${p.subject}: ${p.problem}`);
  assert.match(found[0], /^Add a key: changes allowed_signers, which only owner may change/);
  assert.match(found[1], /^Work as the new key: has no good signature from a key in allowed_signers/);
  w.cleanup();
});

test('a hand commit by the claim holder passes', () => {
  const { w, alpha, id, base } = setup();
  ok(alpha.run(['start', id]));
  edit(alpha, 'notes.md', () => 'done by hand\n');
  alpha.git('add', 'notes.md');
  commit(alpha, `Hand work\n\nJob: ${id}`);
  ok(alpha.run(['check', '--commits', `${base}..HEAD`]));
  w.cleanup();
});
