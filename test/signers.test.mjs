// solos check --commits: signatures, executors and claims on pushed commits (what CI runs on every push).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world } from './helpers.mjs';
import { checkResult } from './check-result.mjs';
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
  const all = checkResult(r).problems.map(p => `${p.subject}: ${p.problem}`).join('\n');
  assert.match(all, /^Unsigned work: is not signed$/m);
  assert.match(all, /^Pretend to be the owner: says Executor: owner@m0 but is signed by alpha@m1$/m);
  assert.match(all, new RegExp(`^Work on a job nobody gave me: is a hand commit on ${id} by alpha@m1, but nobody holds the claim$`, 'm'));
  assert.match(all, /^Raise my own limit: changes executors\.json, which only owner may change/m);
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
  const all = checkResult(r).problems.map(p => `${p.subject}: ${p.problem}`).join('\n');
  assert.match(all, /^Add a key: changes allowed_signers, which only owner may change/m);
  assert.match(all, /^Work as the new key: has no good signature from a key in allowed_signers/m);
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

// Two signed executors, each holding a job, for the after-the-fact rules on hand and forged commits.
function twoHolders() {
  const w = world();
  const owner = w.machine('owner@m0'); const alpha = w.machine('alpha@m1'); const beta = w.machine('beta@m2');
  const keys = { 'owner@m0': signWith(w, owner, 'owner'), 'alpha@m1': signWith(w, alpha, 'alpha'), 'beta@m2': signWith(w, beta, 'beta') };
  edit(owner, 'allowed_signers', () => Object.entries(keys).map(([p, k]) => `${p} namespaces="git" ${k}`).join('\n') + '\n');
  owner.git('add', 'allowed_signers');
  commit(owner, 'Add signing keys');
  owner.git('push', '-q');
  const a = ok(owner.run(['job', 'new', '--area', 'development', 'Alpha job'])).id;
  const b = ok(owner.run(['job', 'new', '--area', 'development', 'Beta job'])).id;
  alpha.git('pull', '-q'); beta.git('pull', '-q');
  ok(alpha.run(['start', a])); ok(beta.run(['start', b]));
  alpha.git('pull', '-q');
  const file = id => alpha.git('ls-files', `*${id}-*.md`);
  return { w, owner, alpha, beta, a, b, file, base: head(alpha) };
}
const found = (m, base) => { const r = m.run(['check', '--commits', `${base}..HEAD`]); return checkResult(r).problems.map(p => `${p.subject}: ${p.problem}`); };

test('hook-skipping commits are caught: a stolen claim, work with no job, a forged solos commit', () => {
  const { w, alpha, a, b, file, base } = twoHolders();
  edit(alpha, file(b), s => s.replace('priority: 2', 'priority: 1'));
  commit(alpha, `Checkpoint ${b}: forged\n\nJob: ${b}\nEvent: checkpoint\nExecutor: alpha@m1\nVia: solos`);
  edit(alpha, file(b), s => s.replace('claimed_by: beta@m2', 'claimed_by: alpha@m1'));
  commit(alpha, `Take the other job\n\nJob: ${a}`);
  edit(alpha, 'stray.txt', () => 'x\n'); alpha.git('add', 'stray.txt');
  commit(alpha, 'Stray work');
  edit(alpha, 'notes.md', () => 'y\n'); alpha.git('add', 'notes.md');
  commit(alpha, `Checkpoint ${a}: forged with other files\n\nJob: ${a}\nExecutor: alpha@m1\nVia: solos`);

  const p = found(alpha, base);
  assert.match(p[0], new RegExp(`^Checkpoint ${b}: forged: changes .*${b}.*, which beta@m2 holds, as alpha@m1, who neither holds it nor its parent`));
  assert.match(p[1], new RegExp(`^Take the other job: changes the frontmatter of .*${b}.* by hand`));
  assert.match(p[2], /^Stray work: is a hand commit by alpha@m1 with no Job: trailer/);
  assert.match(p[3], /forged with other files: says Via: solos but changes notes\.md, which solos never commits/);
  assert.equal(p.length, 4, p.join('\n'));
  w.cleanup();
});

test('ordinary work through solos passes: notes, handoffs, done, a new job', () => {
  const { w, alpha, beta, a, b, base } = twoHolders();
  ok(alpha.run(['note', b, 'Saw something in your job']));
  ok(alpha.run(['checkpoint', a, 'Progress']));
  ok(alpha.run(['handoff', a, '--to', 'beta@m2', 'Over to you']));
  ok(beta.run(['start', a]));
  ok(beta.run(['checkpoint', a, 'Picked it up']));
  ok(beta.run(['checkpoint', b, 'Wrapped up']));
  ok(beta.run(['job', 'done', b, 'Finished']));
  ok(alpha.run(['job', 'new', '--area', 'development', 'Another']));
  alpha.git('pull', '-q');
  assert.deepEqual(found(alpha, base), []);
  w.cleanup();
});

test('an orchestrator answering and returning its child job passes', () => {
  const { w, alpha, beta, a, base } = twoHolders();
  const child = ok(alpha.run(['job', 'new', '--area', 'development', '--parent', a, 'Child work'])).id;
  beta.git('pull', '-q');
  ok(beta.run(['start', child]));
  ok(beta.run(['ask', child, 'Which way?']));
  ok(alpha.run(['job', 'answer', child, 'Left']));
  ok(beta.run(['resume', child]));
  ok(beta.run(['checkpoint', child, 'Went left']));
  alpha.git('pull', '-q');
  assert.deepEqual(found(alpha, base), []);
  w.cleanup();
});

test('a relay records the owner\'s answer given elsewhere; CI accepts it, and refuses relays it does not know', () => {
  const { w, owner, alpha, beta, b, file, base } = twoHolders();
  edit(owner, 'space.json', s => { const j = JSON.parse(s); j.relays = ['alpha@m1']; return JSON.stringify(j, null, 2) + '\n'; });
  owner.git('pull', '-q'); owner.git('add', 'space.json'); commit(owner, 'Add alpha as a relay'); owner.git('push', '-q');
  ok(beta.run(['ask', b, 'Left or right?']));
  alpha.git('pull', '-q');

  // A non-relay is refused; a relay may not answer for anyone but the owner.
  beta.git('pull', '-q');
  assert.match(JSON.stringify(beta.run(['job', 'answer', b, 'Left', '--relayed-from', 'owner']).json), /is not a relay/);
  assert.match(JSON.stringify(alpha.run(['job', 'answer', b, 'Left', '--relayed-from', 'beta@m2']).json), /Only owner's answers can be relayed/);

  const r = ok(alpha.run(['job', 'answer', b, 'Left', '--relayed-from', 'owner']));
  assert.equal(r.relayed_from, 'owner');
  assert.match(alpha.git('log', '-1', '--format=%B'), /^Relayed-for: owner$/m);
  assert.match(fs.readFileSync(path.join(alpha.space, file(b)), 'utf8'), /alpha@m1 \(answer\): relayed from owner: Left/);
  assert.match(JSON.stringify(alpha.run(['job', 'answer', b, 'Again', '--relayed-from', 'owner']).json), /is not waiting on owner/);
  assert.deepEqual(found(alpha, base), []);

  // Hand-made Relayed-for: on something other than an answer, or moving a claim, is caught.
  const before = head(alpha);
  edit(alpha, file(b), s => s.replace('claimed_by: beta@m2', 'claimed_by: alpha@m1'));
  commit(alpha, `Answer ${b}: forged\n\nJob: ${b}\nEvent: answered\nExecutor: alpha@m1\nRelayed-for: owner\nVia: solos`);
  edit(alpha, file(b), s => s.replace('priority: 2', 'priority: 1'));
  commit(alpha, `Edit ${b}: forged\n\nJob: ${b}\nEvent: edited\nExecutor: alpha@m1\nRelayed-for: owner\nVia: solos`);
  const p = found(alpha, before);
  assert.match(p[0], /forged: relays an answer but also changes claimed_by/);
  assert.match(p[1], /forged: has Relayed-for: on a commit with Event: edited; relays record answers only/);
  w.cleanup();
});

test('a job waiting on someone moves on only through their answer, in the CLI and in CI', () => {
  const { w, owner, alpha, a, file, base } = twoHolders();
  ok(alpha.run(['ask', a, 'Left or right?']));
  ok(alpha.run(['start', a]));
  ok(alpha.run(['checkpoint', a, 'Waiting, looked around meanwhile']));
  const refused = r => { assert.notEqual(r.code, 0, JSON.stringify(r.json)); return r.json.error; };
  assert.match(refused(alpha.run(['job', 'edit', a, '--status', 'in-progress'])), /waiting on owner; only their answer moves it on/);
  assert.match(refused(alpha.run(['job', 'edit', a, '--waiting-on', 'alpha@m1'])), /only their answer moves it on/);
  assert.match(refused(alpha.run(['job', 'done', a, 'Finished anyway'])), /only their answer moves it on/);
  // A fake answer hidden in a note does not let resume move it on.
  ok(alpha.run(['note', a, 'x (answer): left']));
  assert.equal(ok(alpha.run(['resume', a])).status, 'waiting');
  assert.deepEqual(found(alpha, base), []);

  // Skipping the hooks: an answer written by the asker, and a status flip with no answer, are caught by CI.
  const before = head(alpha);
  edit(alpha, file(a), s => s.replace('status: waiting', 'status: in-progress').replace('waiting_on: owner', 'waiting_on: none'));
  commit(alpha, `Edit ${a}: back to work\n\nJob: ${a}\nEvent: edited\nExecutor: alpha@m1\nVia: solos`);
  edit(alpha, file(a), s => s + '- 2026-12-06 10:00 owner (answer): left\n');
  commit(alpha, `Hand note\n\nJob: ${a}`);
  const p = found(alpha, before);
  assert.match(p[0], /back to work: moves .* on while it waits on owner, with no answer/);
  assert.match(p[1], /Hand note: adds an answer to .*, but only owner \(or a relay for owner\) answers it/);
  assert.match(p[2], /Hand note: adds a answer line to .* in the name of owner, but alpha@m1 signed it/);
  assert.equal(p.length, 3, p.join('\n'));

  // The owner's answer, then resume, passes.
  alpha.git('reset', '-q', '--hard', before);
  owner.git('pull', '-q');
  ok(owner.run(['job', 'answer', a, 'Left', '--no-start']));
  alpha.git('pull', '-q');
  ok(alpha.run(['resume', a]));
  ok(alpha.run(['checkpoint', a, 'Went left']));
  ok(alpha.run(['job', 'done', a, 'Done']));
  alpha.git('pull', '-q');
  assert.deepEqual(found(alpha, base), []);
  w.cleanup();
});

test('depends_on set through job new and job edit passes CI; set by hand it does not', () => {
  const { w, alpha, a, b, file, base } = twoHolders();
  const c = ok(alpha.run(['job', 'new', '--area', 'development', 'After both', '--depends-on', `${a},${b}`])).id;
  ok(alpha.run(['job', 'edit', a, '--depends-on', b]));
  ok(alpha.run(['job', 'edit', c, '--depends-on', 'none']));
  alpha.git('pull', '-q');
  assert.deepEqual(found(alpha, base), []);
  const mid = head(alpha);
  edit(alpha, file(a), s => s.replace(`depends_on: ${b}`, 'depends_on: none'));
  commit(alpha, `Drop the dependency\n\nJob: ${a}`);
  assert.match(found(alpha, mid).join('\n'), /changes the frontmatter of .* by hand/);
  w.cleanup();
});

test('job plan by the parent\'s holder passes CI; a planned child edited by hand does not', () => {
  const { w, owner, alpha, base } = setup();
  edit(owner, 'areas/development/pipelines/site/README.md', () => '---\ntitle: Site\nsteps:\n  - { id: build, title: Build it }\n  - { id: review, title: Review it, review_of: build }\n  - { id: send, title: Send it, after: [review], gate: owner }\n---\n');
  owner.git('add', '-A'); commit(owner, 'Add a pipeline'); owner.git('push', '-q');
  const parent = ok(owner.run(['job', 'new', '--area', 'development', '--pipeline', 'site', 'Make the site'])).id;
  alpha.git('pull', '-q');
  ok(alpha.run(['start', parent]));
  const planned = ok(alpha.run(['job', 'plan', parent])).planned;
  assert.equal(planned.length, 3);
  assert.deepEqual(found(alpha, base), []);
  const mid = head(alpha);
  const send = planned.find(p => p.step === 'send');
  edit(alpha, send.path, s => s.replace('gate: owner', 'gate: none'));
  commit(alpha, `Skip the gate\n\nJob: ${parent}`);
  assert.match(found(alpha, mid).join('\n'), /changes the frontmatter of .* by hand/);
  w.cleanup();
});

// A job with a failing check, started by alpha, failed twice through solos; `base` is before the job, `twice` after the failures.
function gated() {
  const { w, owner, alpha, base } = setup();
  const id = ok(alpha.run(['job', 'new', '--area', 'development', 'Gated', '--start', '--check', 'exit 1'])).id;
  ok(alpha.run(['checkpoint', id, 'work']));
  for (let i = 0; i < 2; i++) assert.equal(alpha.run(['job', 'done', id, 'x']).json.round, i + 1);
  const file = ok(alpha.run(['job', 'show', id])).path;
  return { w, owner, alpha, id, base, file, twice: head(alpha) };
}
const problems = (m, base) => { const r = m.run(['check', '--commits', `${base}..HEAD`]); return checkResult(r).problems.map(p => p.problem).join('\n'); };
const handEdit = (m, id, file, fn, msg = 'Hand edit') => { edit(m, file, fn); commit(m, `${msg}\n\nJob: ${id}`); };
const line = (who, kind, text) => `- 2026-12-05 10:00 ${who} (${kind}): ${text}\n`;

test('CI refuses a holder who resets its own gate count by hand: deleting (gate) lines, or forging a return or reopen', () => {
  const { w, alpha, id, base, file, twice } = gated();
  assert.equal(problems(alpha, base), '', 'the failures made through solos pass');
  const attacks = {
    'delete the gate lines': [s => s.split('\n').filter(l => !/\(gate\)/.test(l)).join('\n'), /removes or reorders gate, answer, returned or reopened lines/],
    'forge a return': [s => s + line('owner@m0', 'returned', 'fake return'), /adds a returned line to .* that only solos job return by its reviewer writes/],
    'forge a reopen': [s => s + line('owner@m0', 'reopened', 'fake reopen'), /adds a reopened line to .* that only owner's solos job reopen writes/],
    'forge an answer': [s => s + line('owner@m0', 'answer', 'fake answer'), /adds an answer to/],
    'forge a gate line': [s => s + line('alpha@m1', 'gate', 'check failed (exit 1), failure 1 of 3'), /adds a gate line to .* that only a failed solos job done by its holder writes/],
    'reorder them': [s => { const g = s.split('\n').filter(l => /\(gate\)/.test(l)); return s.replace(g[0], '@@').replace(g[1], g[0]).replace('@@', g[1]); }, /removes or reorders/],
  };
  for (const [name, [fn, re]] of Object.entries(attacks)) {
    handEdit(alpha, id, file, fn, name);
    assert.match(problems(alpha, base), re, name);
    alpha.git('reset', '-q', '--hard', twice);
  }
  w.cleanup();
});

test('CI refuses a holder who changes or clears the check of its job, even with a Via: solos commit', () => {
  const { w, alpha, id, base, file, twice } = gated();
  for (const to of ['true', 'none']) {
    edit(alpha, file, s => s.replace(/^check: .*$/m, `check: ${to}`));
    commit(alpha, `Edit ${id}: check\n\nJob: ${id}\nEvent: edited\nExecutor: alpha@m1\nVia: solos`);
    assert.match(problems(alpha, base), /changes or clears the check of .*, which only owner may do once it is set/, to);
    alpha.git('reset', '-q', '--hard', twice);
  }
  w.cleanup();
});

test('the gate through solos passes CI end to end: three failures, the owner answers, a return', () => {
  const { w, owner, alpha, id, base } = gated();
  assert.equal(alpha.run(['job', 'done', id, 'x']).json.escalated, true);
  owner.git('pull', '-q', '--rebase');
  ok(owner.run(['job', 'answer', id, 'Loosen the check', '--no-start']));
  alpha.git('pull', '-q', '--rebase');
  assert.equal(problems(alpha, base), '');
  const r = ok(alpha.run(['job', 'new', '--area', 'development', 'Reviewed', '--start', '--review', '--check', 'exit 1']));
  ok(alpha.run(['checkpoint', r.id, 'w']));
  alpha.run(['job', 'done', r.id, 'x']); alpha.run(['job', 'done', r.id, 'x']);
  owner.git('pull', '-q', '--rebase');
  ok(owner.run(['job', 'edit', r.id, '--check', 'true']));
  alpha.git('pull', '-q', '--rebase');
  assert.equal(ok(alpha.run(['job', 'done', r.id, 'x'])).status, 'review');
  owner.git('pull', '-q', '--rebase');
  ok(owner.run(['job', 'return', r.id, 'Fix it', '--no-start']));
  alpha.git('pull', '-q', '--rebase');
  assert.equal(problems(alpha, base), '');
  w.cleanup();
});

// Fix round 2, Failed by 1: the holder makes itself the one its job waits on, and answers it. Forged with Via: solos.
test('CI refuses a holder that waits on itself and answers its own job, and the count does not restart', () => {
  const { w, alpha, id, base, file } = gated();
  edit(alpha, file, s => s.replace(/^status: .*$/m, 'status: waiting').replace(/^waiting_on: .*$/m, 'waiting_on: alpha@m1'));
  commit(alpha, `Edit ${id}: wait\n\nJob: ${id}\nEvent: edited\nExecutor: alpha@m1\nVia: solos`);
  edit(alpha, file, s => s.replace(/^status: .*$/m, 'status: in-progress').replace(/^waiting_on: .*$/m, 'waiting_on: none') + line('alpha@m1', 'answer', 'Self-answering to reset gate'));
  commit(alpha, `Answer ${id}\n\nJob: ${id}\nEvent: answered\nExecutor: alpha@m1\nVia: solos`);
  const p = problems(alpha, base);
  assert.match(p, /makes \S+\.md wait on alpha@m1, its own signer/);
  assert.match(p, /adds an answer to .* but only/);
  const r = alpha.run(['job', 'done', id, 'x']);
  assert.equal(r.json.round, 3, 'the forged answer did not restart the count');
  assert.equal(r.json.escalated, true);
  w.cleanup();
});

// Fix round 2, Failed by 2: the holder reviews its own job, unclaims it, returns it and reclaims it, each by a forged commit.
test('CI refuses a holder that reviews its own job and returns it, and the count does not restart', () => {
  const { w, alpha, id, base, file } = gated();
  edit(alpha, file, s => s.replace(/^review: .*$/m, 'review: alpha@m1').replace(/^claimed_by: .*$/m, 'claimed_by: none'));
  commit(alpha, `Edit ${id}: review\n\nJob: ${id}\nEvent: edited\nExecutor: alpha@m1\nVia: solos`);
  assert.match(problems(alpha, base), /makes alpha@m1, the signer, the reviewer of .*; a job is never reviewed by its holder/);
  edit(alpha, file, s => s + line('alpha@m1', 'returned', 'self-reset'));
  commit(alpha, `Return ${id}\n\nJob: ${id}\nEvent: returned\nExecutor: alpha@m1\nVia: solos`);
  edit(alpha, file, s => s.replace(/^claimed_by: .*$/m, 'claimed_by: alpha@m1'));
  commit(alpha, `Claim ${id}\n\nJob: ${id}\nEvent: claimed\nExecutor: alpha@m1\nVia: solos`);
  assert.match(problems(alpha, base), /adds a returned line to .* that only solos job return by its reviewer writes/);
  const r = alpha.run(['job', 'done', id, 'x']);
  assert.equal(r.json.round, 3, 'the forged return did not restart the count');
  assert.equal(r.json.escalated, true);
  w.cleanup();
});

// The other side of Failed by 1 and 2: legitimate flows still pass CI. A handoff between failures, then the owner answers.
test('CI passes a handoff between failures, the owner answering the escalation, and the count starting again', () => {
  const { w, owner, alpha, beta, a: id, base } = twoHolders();
  ok(alpha.run(['job', 'edit', id, '--check', 'exit 1']));
  ok(alpha.run(['checkpoint', id, 'work']));
  for (let i = 0; i < 2; i++) assert.equal(alpha.run(['job', 'done', id, 'x']).json.round, i + 1);
  ok(alpha.run(['handoff', id, '--to', 'beta@m2', 'carry on']));
  beta.git('pull', '-q');
  ok(beta.run(['start', id]));
  ok(beta.run(['checkpoint', id, 'mine']));
  const third = beta.run(['job', 'done', id, 'x']);
  assert.equal(third.json.round, 3, 'the count follows the job to beta');
  assert.equal(third.json.escalated, true);
  owner.git('pull', '-q', '--rebase');
  ok(owner.run(['job', 'answer', id, 'Loosen the check', '--no-start']));
  beta.git('pull', '-q');
  assert.equal(problems(beta, base), '');
  assert.equal(beta.run(['job', 'done', id, 'x']).json.round, 1, 'the owner answer starts the count again');
  w.cleanup();
});

// The other side: a child escalated to its parent's holder, who answers it (the holder of the child is not the answerer).
test('CI passes a child job escalated to its parent holder, who answers it, and the count starting again', () => {
  const { w, alpha, beta, a: parent, base } = twoHolders();
  const child = ok(alpha.run(['job', 'new', '--area', 'development', '--parent', parent, 'Child work', '--check', 'exit 1'])).id;
  beta.git('pull', '-q');
  ok(beta.run(['start', child]));
  ok(beta.run(['checkpoint', child, 'work']));
  for (let i = 0; i < 2; i++) assert.equal(beta.run(['job', 'done', child, 'x']).json.round, i + 1);
  const third = beta.run(['job', 'done', child, 'x']);
  assert.equal(third.json.escalated, true); assert.equal(third.json.waiting_on, 'alpha@m1');
  alpha.git('pull', '-q');
  ok(alpha.run(['job', 'answer', child, 'Loosen the check', '--no-start']));
  beta.git('pull', '-q');
  assert.equal(problems(beta, base), '');
  assert.equal(beta.run(['job', 'done', child, 'x']).json.round, 1);
  w.cleanup();
});

// Fix round 3. The rule: the count restarts only on an answer, return or reopen written by the job's supervisor or by
// the owner, either directly or through a listed relay speaking for the owner. Each test runs the CLI and CI.
function failedTwiceThenAsk(colleague) {
  const t = twoHolders(); const { alpha, beta, a: id } = t;
  ok(alpha.run(['job', 'edit', id, '--check', 'exit 1']));
  ok(alpha.run(['checkpoint', id, 'work']));
  for (let i = 0; i < 2; i++) assert.equal(alpha.run(['job', 'done', id, 'x']).json.round, i + 1);
  if (colleague === 'past holder') { // beta held the job, then handed it back
    ok(alpha.run(['handoff', id, '--to', 'beta@m2', 'take it']));
    beta.git('pull', '-q'); ok(beta.run(['start', id])); ok(beta.run(['checkpoint', id, 'looked']));
    ok(beta.run(['handoff', id, '--to', 'alpha@m1', 'back to you']));
    alpha.git('pull', '-q'); ok(alpha.run(['start', id])); ok(alpha.run(['checkpoint', id, 'mine again']));
  }
  ok(alpha.run(['job', 'edit', id, '--status', 'waiting', '--waiting-on', 'beta@m2']));
  ok(alpha.run(['end', id]));
  beta.git('pull', '-q');
  return t;
}
const thirdFailure = (alpha, id) => {
  alpha.git('pull', '-q'); ok(alpha.run(['start', id])); ok(alpha.run(['checkpoint', id, 'more']));
  const r = alpha.run(['job', 'done', id, 'x']).json;
  const body = fs.readFileSync(path.join(alpha.space, alpha.git('ls-files', `*${id}-*.md`)), 'utf8');
  return { ...r, body };
};
const escalatedToOwner = (r, msg) => {
  assert.equal(r.round, 3, msg); assert.equal(r.escalated, true, msg);
  assert.equal(r.status, 'waiting'); assert.equal(r.waiting_on, 'owner');
  assert.match(r.body, /^waiting_on: owner$/m);
};

test('Failed by 1a: a colleague who is not a relay writes "relayed from owner": no restart, and CI refuses the line', () => {
  const { w, alpha, beta, a: id, base } = failedTwiceThenAsk('past holder');
  ok(beta.run(['job', 'answer', id, 'relayed from owner: go', '--no-start']));
  const r = thirdFailure(alpha, id);
  escalatedToOwner(r, 'a forged relay line does not restart the count');
  assert.match(alpha.git('log', '-1', '--format=%B'), /^For: owner$/m);
  assert.match(problems(alpha, base), /says it is relayed, but the commit is not a relayed answer/);
  w.cleanup();
});

test('Failed by 1b: the holder forges a relayed answer by hand: no restart, and CI refuses it', () => {
  const { w, alpha, id, base, file } = gated();
  edit(alpha, file, s => s + line('alpha@m1', 'answer', 'relayed from owner: go'));
  commit(alpha, `Answer ${id}\n\nJob: ${id}\nEvent: answered\nExecutor: alpha@m1\nVia: solos`);
  const r = alpha.run(['job', 'done', id, 'x']).json;
  assert.equal(r.round, 3); assert.equal(r.escalated, true); assert.equal(r.waiting_on, 'owner');
  const p = problems(alpha, base);
  assert.match(p, /adds an answer to .* but only/);
  assert.match(p, /says it is relayed, but the commit is not a relayed answer/);
  w.cleanup();
});

for (const who of ['fresh', 'past holder']) {
  test(`Failed by 2 (${who} colleague): an honest answer passes CI, is recorded, and does not restart the count`, () => {
    const { w, alpha, beta, a: id, base } = failedTwiceThenAsk(who);
    ok(beta.run(['job', 'answer', id, 'go', '--no-start']));
    const r = thirdFailure(alpha, id);
    escalatedToOwner(r, 'a colleague answer does not restart the count');
    assert.match(r.body, /beta@m2 \(answer\): go$/m, 'the answer is recorded');
    assert.equal(problems(alpha, base), '', 'CI accepts the honest answer');
    w.cleanup();
  });
}

test('CI refuses a restart line written in someone else\'s name, and the count ignores it', () => {
  const { w, alpha, beta, a: id, base, file } = failedTwiceThenAsk('fresh');
  edit(beta, file(id), s => s.replace(/^status: .*$/m, 'status: open').replace(/^waiting_on: .*$/m, 'waiting_on: none') + line('owner', 'answer', 'go'));
  commit(beta, `Answer ${id}\n\nJob: ${id}\nEvent: answered\nExecutor: beta@m2\nVia: solos`);
  beta.git('push', '-q');
  assert.match(problems(beta, base), /adds a answer line to .* in the name of owner, but beta@m2 signed it/);
  w.cleanup();
});

test('a listed relay\'s answer for the owner after an escalation restarts the count and passes CI', () => {
  const { w, owner, alpha, beta, a: id, base } = twoHolders();
  edit(owner, 'space.json', s => { const j = JSON.parse(s); j.relays = ['beta@m2']; return JSON.stringify(j, null, 2) + '\n'; });
  owner.git('pull', '-q'); owner.git('add', 'space.json'); commit(owner, 'Add beta as a relay'); owner.git('push', '-q');
  alpha.git('pull', '-q');
  ok(alpha.run(['job', 'edit', id, '--check', 'exit 1']));
  ok(alpha.run(['checkpoint', id, 'work']));
  for (let i = 0; i < 2; i++) alpha.run(['job', 'done', id, 'x']);
  assert.equal(alpha.run(['job', 'done', id, 'x']).json.escalated, true);
  beta.git('pull', '-q');
  ok(beta.run(['job', 'answer', id, 'Loosen it', '--relayed-from', 'owner']));
  alpha.git('pull', '-q');
  ok(alpha.run(['resume', id])); ok(alpha.run(['checkpoint', id, 'again']));
  assert.equal(alpha.run(['job', 'done', id, 'x']).json.round, 1);
  assert.equal(problems(alpha, base), '');
  w.cleanup();
});

// Fix round 4. A job's parent is set when it is created and only the owner changes it afterwards; Rule 6 judges
// parent-holder edits by the job's parent before the commit, and Via: solos commits never delete a job file.
test('r3 item 1 (a): a holder cannot swap parent via Via: solos to turn a colleague answer into a count reset and pass CI', () => {
  const { w, alpha, beta, a: t1, b: t2, file, base } = failedTwiceThenAsk('fresh');
  ok(beta.run(['job', 'answer', t1, 'try checking config', '--no-start']));
  alpha.git('pull', '-q');
  ok(alpha.run(['start', t1]));
  edit(alpha, file(t1), s => s.replace(/^parent: none$/m, `parent: ${t2}`));
  commit(alpha, `Edit ${t1}: reparent\n\nJob: ${t1}\nEvent: edited\nExecutor: alpha@m1\nVia: solos`);
  ok(alpha.run(['checkpoint', t1, 'try again']));
  alpha.run(['job', 'done', t1, 'x']);
  edit(alpha, file(t1), s => s.replace(`parent: ${t2}`, 'parent: none'));
  commit(alpha, `Edit ${t1}: restore parent\n\nJob: ${t1}\nEvent: edited\nExecutor: alpha@m1\nVia: solos`);
  const p = found(alpha, base);
  assert.equal(p.length, 2, p.join('\n'));
  assert.match(p[0], /reparent: changes the parent of .*, which only owner may do once a job is created/);
  assert.match(p[1], /restore parent: changes the parent of .*, which only owner may do once a job is created/);
  w.cleanup();
});

test('r3 item 1 (b): a holder cannot swap parent via Via: solos before failure 3 to divert escalation from owner', () => {
  const { w, alpha, a: t1, b: t2, file, base } = twoHolders();
  ok(alpha.run(['job', 'edit', t1, '--check', 'exit 1']));
  ok(alpha.run(['checkpoint', t1, 'work']));
  for (let i = 0; i < 2; i++) assert.equal(alpha.run(['job', 'done', t1, 'x']).json.round, i + 1);
  edit(alpha, file(t1), s => s.replace(/^parent: none$/m, `parent: ${t2}`));
  commit(alpha, `Edit ${t1}: divert\n\nJob: ${t1}\nEvent: edited\nExecutor: alpha@m1\nVia: solos`);
  alpha.run(['job', 'done', t1, 'x']);
  const p = found(alpha, base);
  assert.equal(p.length, 1, p.join('\n'));
  assert.match(p[0], /divert: changes the parent of .*, which only owner may do once a job is created/);
  w.cleanup();
});

test('r3 item 1 (c): another job\'s holder signing parent onto someone else\'s held job fails both Rule 9 and Rule 6', () => {
  const { w, alpha, beta, a: t1, b: t2, file, base } = twoHolders();
  beta.git('pull', '-q');
  const t1File = file(t1);
  edit(beta, t1File, s => s.replace(/^parent: none$/m, `parent: ${t2}`));
  commit(beta, `Edit ${t1}: adopt\n\nJob: ${t1}\nEvent: edited\nExecutor: beta@m2\nVia: solos`);
  const p = found(beta, base);
  assert.equal(p.length, 2, p.join('\n'));
  assert.match(p[0], /adopt: changes the parent of .*, which only owner may do once a job is created/);
  assert.match(p[1], /adopt: changes .*, which alpha@m1 holds, as beta@m2, who neither holds it nor its parent/);
  void alpha;
  w.cleanup();
});

test('CI refuses reparenting hidden inside a Via: solos delete-and-recreate or a padded move', () => {
  const { w, alpha, a: t1, b: t2, file, base } = twoHolders();
  const f = file(t1);
  ok(alpha.run(['job', 'edit', t1, '--check', 'exit 1'])); ok(alpha.run(['checkpoint', t1, 'work']));
  for (let i = 0; i < 2; i++) assert.equal(alpha.run(['job', 'done', t1, 'x']).json.round, i + 1);
  const text = fs.readFileSync(path.join(alpha.space, f), 'utf8');
  const start = head(alpha);

  // Two commits, delete then add, so no change has both a before and an after: the recreated job has a new parent and
  // no gate lines, so the count is gone too. Only the delete gives it away.
  alpha.git('rm', '-q', f);
  commit(alpha, `Drop ${t1}\n\nJob: ${t1}\nEvent: edited\nExecutor: alpha@m1\nVia: solos`);
  edit(alpha, f, () => text.replace(/^parent: none$/m, `parent: ${t2}`).split('\n').filter(l => !/\(gate\)/.test(l)).join('\n'));
  alpha.git('add', f);
  commit(alpha, `Recreate ${t1}\n\nJob: ${t1}\nEvent: created\nExecutor: alpha@m1\nVia: solos`);
  ok(alpha.run(['checkpoint', t1, 'more']));
  assert.equal(alpha.run(['job', 'done', t1, 'x']).json.round, 1); // what the route buys, if CI let it through
  // The delete gives it away, and so does the add: the allowlist refuses a new job that is not the next id, or whose id existed.
  const hidden = found(alpha, base);
  assert.equal(hidden[0], `Drop ${t1}: deletes job file ${f}; solos never deletes jobs`);
  assert.match(hidden.slice(1).join('\n'), new RegExp(`^Recreate ${t1}: adds job file .*, but ${t1} already existed earlier in this space's history$`, 'm'));

  // Single-commit move + >50% body growth so git -M emits D + A instead of R.
  alpha.git('reset', '-q', '--hard', start);
  const moved = `projects/pad/jobs/${path.basename(f)}`;
  alpha.git('rm', '-q', f);
  edit(alpha, moved, () => text.replace(/^parent: none$/m, `parent: ${t2}`).replace(/^project: none$/m, 'project: pad') + '\npad '.repeat(1500) + '\n');
  alpha.git('add', moved);
  commit(alpha, `Edit ${t1}: move\n\nJob: ${t1}\nEvent: edited\nExecutor: alpha@m1\nVia: solos`);
  assert.match(problems(alpha, base), /changes the parent of .*, which only owner may do once a job is created/);
  w.cleanup();
});

test('the other side: job plan, a large-proof move to done, space prefix, and an owner parent edit all pass CI', () => {
  const { w, owner, alpha, beta, a, b, base } = twoHolders();
  // 1. job plan creates children with a parent; a child with a failing check escalates to the parent's holder who answers.
  owner.git('pull', '-q');
  edit(owner, 'areas/development/pipelines/flow/README.md', () => '---\ntitle: Flow\nsteps:\n  - { id: build, title: Build, check: "exit 1" }\n---\n');
  owner.git('add', '-A'); commit(owner, 'Add flow pipeline'); owner.git('push', '-q');
  const p1 = ok(owner.run(['job', 'new', '--area', 'development', '--pipeline', 'flow', 'Parent flow'])).id;
  alpha.git('pull', '-q');
  ok(alpha.run(['start', p1]));
  const [c1] = ok(alpha.run(['job', 'plan', p1])).planned;
  beta.git('pull', '-q');
  ok(beta.run(['start', c1.id])); ok(beta.run(['checkpoint', c1.id, 'try']));
  for (let i = 0; i < 2; i++) assert.equal(beta.run(['job', 'done', c1.id, 'x']).json.round, i + 1);
  const esc = beta.run(['job', 'done', c1.id, 'x']).json;
  assert.equal(esc.escalated, true); assert.equal(esc.waiting_on, 'alpha@m1');
  alpha.git('pull', '-q');
  ok(alpha.run(['job', 'answer', c1.id, 'Keep going', '--no-start']));
  beta.git('pull', '-q');
  ok(beta.run(['start', c1.id])); ok(beta.run(['checkpoint', c1.id, 'again']));
  assert.equal(beta.run(['job', 'done', c1.id, 'x']).json.round, 1);

  // 2. Owner changes check to a large-output passing command; moving to jobs/done/ with >50% growth still passes CI.
  owner.git('pull', '-q');
  ok(owner.run(['job', 'edit', c1.id, '--check', 'node -e "process.stdout.write(\'ok\\n\'.repeat(4000))"']));
  beta.git('pull', '-q');
  assert.equal(ok(beta.run(['job', 'done', c1.id, 'done'])).status, 'done');
  assert.equal(problems(beta, base), '');

  // 3. Owner changes parent directly in a signed commit, and rewrites parent ids via solos space prefix.
  owner.git('pull', '-q');
  const free = ok(owner.run(['job', 'new', '--area', 'development', 'Reparented by owner'])).id;
  const freeFile = owner.git('ls-files', `*${free}-*.md`);
  edit(owner, freeFile, s => s.replace(/^parent: none$/m, `parent: ${p1}`));
  commit(owner, `Owner sets parent on ${free}`);
  owner.git('push', '-q');
  alpha.git('pull', '-q'); beta.git('pull', '-q');
  ok(alpha.run(['checkpoint', a, 'pause'])); ok(alpha.run(['end', a]));
  ok(alpha.run(['checkpoint', p1, 'pause'])); ok(alpha.run(['end', p1]));
  ok(beta.run(['checkpoint', b, 'pause'])); ok(beta.run(['end', b]));
  owner.git('pull', '-q');
  assert.equal(problems(owner, base), '');
  const beforePrefix = head(owner);
  ok(owner.run(['space', 'prefix', 'test', 'TK']));
  const renamedChild = ok(owner.run(['job', 'show', `TK${c1.id.slice(1)}`])).job;
  assert.equal(renamedChild.parent, `TK${p1.slice(1)}`);
  assert.equal(problems(owner, beforePrefix), '');
  w.cleanup();
});
