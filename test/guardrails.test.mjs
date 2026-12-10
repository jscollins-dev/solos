import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { world, solos as solosRun } from './helpers.mjs';
import { checkResult } from './check-result.mjs';
import { git as runGit } from './git.mjs';
import { withHooks, gitAs, edit } from './helpers-c.mjs';
import { scanText, scanDiff } from '../cli/lib/secrets.mjs';

// Fake secrets are assembled at runtime so this file holds nothing that looks like one.
const pick = (set, n) => Array.from(crypto.randomBytes(n), b => set[b % set.length]).join('');
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const rand = n => '7' + pick(ALNUM, n - 1);
const j = (...p) => p.join('');
const FAKES = {
  'private-key': j('-----BEGIN ', 'RSA PRIVATE', ' KEY-----'),
  'aws-access-key-id': j('AK', 'IA', '7', pick('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 15)),
  'github-token': j('gh', 'p_', rand(36)),
  'stripe-live-key': j('sk', '_live_', rand(24)),
  'stripe-webhook-secret': j('wh', 'sec_', rand(32)),
  'slack-token': j('xo', 'xb-', rand(12), '-', rand(24)),
  'anthropic-key': j('sk', '-ant-', 'api03-', rand(40)),
  'openai-key': j('sk', '-proj-', rand(40)),
  'doppler-token': j('dp', '.st.', 'prd.', rand(40)),
  'generic-secret': j('POSTMARK_SERVER_TOK', 'EN=', rand(36)),
};
const fakeLine = rule => `value = "${FAKES[rule]}"`;

test('scanText finds every rule, reports no values, and honours the allow marker', () => {
  for (const rule of Object.keys(FAKES)) {
    const found = scanText(`first line\n${rule === 'generic-secret' ? FAKES[rule] : fakeLine(rule)}\n`);
    assert.deepEqual(found, [{ line: 2, rule }], rule);
  }
  assert.deepEqual(scanText(j('github', '_pat_', rand(40))).map(f => f.rule), ['github-token']);
  assert.deepEqual(scanText(`${fakeLine('github-token')} # solos-allow-secret`), []);
  assert.deepEqual(scanText(['PASSWORD=please_change_this_value_now', 'API_KEY: ${{ secrets.API_KEY }}', 'token = short'].join('\n')), []);
  const diff = `+++ b/config/app.env\n@@ -3,0 +4,2 @@\n+OK=1\n+${FAKES['stripe-live-key']}\n`;
  assert.deepEqual(scanDiff(diff), [{ file: 'config/app.env', line: 5, rule: 'stripe-live-key' }]);
});

test('pre-commit refuses a staged fake secret and never prints it', () => {
  const w = world(); const a = withHooks(w.machine('alpha@m1'));
  edit(a, 'notes/keys.txt', () => `hello\n${fakeLine('anthropic-key')}\n`);
  a.git('add', 'notes/keys.txt');
  const r = gitAs(a, ['commit', '-m', 'Add notes\n\nJob: T1'], { SOLOS_INTERNAL: '1' });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /notes\/keys\.txt:2 looks like a secret \(anthropic-key\)/);
  assert.equal(r.stderr.includes(FAKES['anthropic-key']), false);
  w.cleanup();
});

test('pre-commit refuses a frontmatter hand edit by a non-owner; allows body edits, SOLOS_INTERNAL and the owner', () => {
  const w = world(); const a = withHooks(w.machine('alpha@m1'));
  const { id, path: rel } = a.run(['job', 'new', '--area', 'development', 'Guarded']).json;
  assert.equal(a.run(['start', id]).code, 0);
  const original = a.read(rel);

  edit(a, rel, t => t.replace('priority: 2', 'priority: 1'));
  a.git('add', rel);
  let r = gitAs(a, ['commit', '-m', `Bump priority\n\nJob: ${id}`]);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /frontmatter changed by hand/); assert.match(r.stderr, /solos job edit/);

  r = gitAs(a, ['commit', '-m', `Bump priority\n\nJob: ${id}`], { SOLOS_INTERNAL: '1' });
  assert.equal(r.code, 0, r.stderr);

  edit(a, rel, t => t + '\nSome notes in the body.\n');
  a.git('add', rel);
  r = gitAs(a, ['commit', '-m', `Add notes\n\nJob: ${id}`]);
  assert.equal(r.code, 0, r.stderr);

  edit(a, 'areas/development/jobs/T99-sneaky.md', () => original.replace(`id: ${id}`, 'id: T99'));
  edit(a, '.solos/next-id', () => '100\n');
  a.git('add', '-A');
  r = gitAs(a, ['commit', '-m', `Sneak\n\nJob: ${id}`]);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /new job file/); assert.match(r.stderr, /next-id/);
  r = gitAs(a, ['commit', '-m', 'Owner fix'], { SOLOS_EXECUTOR: 'owner@m0' });
  assert.equal(r.code, 0, r.stderr);

  fs.mkdirSync(path.join(a.space, path.dirname(rel), 'done'));
  a.git('mv', rel, rel.replace('/jobs/', '/jobs/done/'));
  r = gitAs(a, ['commit', '-m', `Move\n\nJob: ${id}`]);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /is moved to/);
  w.cleanup();
});

test('commit-msg refuses a commit without a Job trailer or claim, and accepts one with a held claim', () => {
  const w = world(); const a = withHooks(w.machine('alpha@m1'));
  const id = a.run(['job', 'new', '--area', 'development', 'Write docs']).json.id;
  edit(a, 'docs/guide.md', () => '# Guide\n');
  a.git('add', 'docs/guide.md');
  let r = gitAs(a, ['commit', '-m', 'Add guide']);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /no `Job: <id>` trailer/); assert.match(r.stderr, /solos start/);
  r = gitAs(a, ['commit', '-m', `Add guide\n\nJob: ${id}`]);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /holds no claim on/);
  assert.equal(a.run(['start', id]).code, 0);
  a.git('add', 'docs/guide.md');
  r = gitAs(a, ['commit', '-m', `Add guide\n\nJob: ${id}\nCo-Authored-By: Claude Opus <noreply@anthropic.com>`]);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /Co-Authored-By line for an AI agent/);
  r = gitAs(a, ['commit', '-m', `Add guide\n\nJob: ${id}`]);
  assert.equal(r.code, 0, r.stderr);
  w.cleanup();
});

test('the job guardrails skip a space this install does not connect, and stay on when spaces.json is missing', () => {
  const w = world(); const a = withHooks(w.machine('alpha@m1'));
  const spaces = path.join(a.config, 'spaces.json');
  const { path: rel } = a.run(['job', 'new', '--area', 'development', 'Guarded']).json;

  // Checked out but not connected: a hand commit with no job, and a frontmatter edit, go through.
  fs.writeFileSync(spaces, JSON.stringify({ spaces: [{ name: 'other', path: '/nowhere' }] }));
  edit(a, 'docs/guide.md', () => '# Guide\n');
  edit(a, rel, t => t.replace('priority: 2', 'priority: 1'));
  a.git('add', '-A');
  let r = gitAs(a, ['commit', '-m', 'Add guide']);
  assert.equal(r.code, 0, r.stderr);

  // The secret scan and the AI co-author refusal still apply there.
  edit(a, 'notes/keys.txt', () => `${fakeLine('github-token')}\n`);
  a.git('add', 'notes/keys.txt');
  r = gitAs(a, ['commit', '-m', 'Add keys']);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /looks like a secret/);
  a.git('rm', '-q', '--cached', 'notes/keys.txt');
  edit(a, 'docs/guide.md', t => t + 'More.\n');
  a.git('add', 'docs/guide.md');
  r = gitAs(a, ['commit', '-m', 'More guide\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>']);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /Co-Authored-By line for an AI agent/);

  // No spaces.json, an unreadable one, or one naming this space: guarded again.
  for (const write of [() => fs.rmSync(spaces), () => fs.writeFileSync(spaces, '{ not json'),
    () => fs.writeFileSync(spaces, JSON.stringify({ spaces: [{ name: 'test', path: '/elsewhere' }] }))]) {
    write();
    r = gitAs(a, ['commit', '-m', 'More guide']);
    assert.notEqual(r.code, 0); assert.match(r.stderr, /no `Job: <id>` trailer/);
  }
  w.cleanup();
});

test('solos commands still work with the hooks installed, including a concurrent rebase', async () => {
  const w = world(); const a = withHooks(w.machine('alpha@m1')); const b = withHooks(w.machine('beta@m2'));
  const [ra, rb] = await Promise.all([a.runAsync(['job', 'new', '--area', 'development', 'A']), b.runAsync(['job', 'new', '--area', 'development', 'B'])]);
  assert.equal(ra.code, 0, ra.stdout + ra.stderr); assert.equal(rb.code, 0, rb.stdout + rb.stderr);
  w.cleanup();
});

test('check passes on a fresh space and reports a hand-broken job', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const r1 = a.run(['job', 'new', '--area', 'development', 'One']);
  a.run(['job', 'new', '--area', 'marketing', 'Two', '--start']);
  let r = a.run(['check']);
  assert.equal(r.code, 0, r.stdout + r.stderr); assert.deepEqual(checkResult(r).problems, []);

  edit(a, r1.json.path, t => t.replace('status: open', 'status: finished').replace('priority: 2\n', '').replace('claimed_by: none', 'claimed_by: alpha@m1').replace('parent: none', 'parent: T42'));
  edit(a, '.solos/next-id', () => '2\n');
  r = a.run(['check']);
  assert.equal(r.code, 1); assert.equal(r.json.ok, false);
  const text = checkResult(r).problems.map(p => `${p.path}: ${p.problem}`).join('\n');
  assert.match(text, /T1-one\.md: missing fields: priority/);
  assert.match(text, /status "finished" is not one of/);
  assert.match(text, /all none or all set/);
  assert.match(text, /parent T42 does not exist/);
  assert.match(text, /next-id: 2 is not greater than the highest id T2/);
  w.cleanup();
});

test('check --all reports a stale claim; a recent checkpoint by the holder keeps it fresh', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const { path: rel } = a.run(['job', 'new', '--area', 'development', 'Old claim', '--start'], { env: { SOLOS_NOW: '2026-12-01T09:00:00Z' } }).json;
  assert.equal(a.run(['check']).code, 0);
  let r = a.run(['check', '--all']);
  assert.equal(r.code, 1); assert.match(checkResult(r).problems[0].problem, /stale claim: alpha@m1/);
  edit(a, rel, t => t + '- 2026-12-04 10:00 alpha@m1: still going\n');
  r = a.run(['check', '--all']);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  w.cleanup();
});

test('freeze stops an executor with exit 3; unfreeze lifts it; the freeze is a pushed config commit', () => {
  const w = world(); const o = w.machine('owner@m0'); const a = w.machine('alpha@m1');
  let r = o.run(['freeze', 'alpha@m1', '--why', 'runaway loop']);
  assert.equal(r.code, 0, r.stdout + r.stderr); assert.equal(r.json.pushed, true);
  const log = execGit(o.config, ['log', '-1', '--format=%B']);
  assert.match(log, /^Freeze alpha@m1: runaway loop\n/); assert.match(log, /Job: none\nEvent: frozen/);

  r = a.run(['job', 'new', '--area', 'development', 'Blocked']);
  assert.equal(r.code, 3); assert.match(r.json.error, /alpha@m1 is frozen: runaway loop/);

  r = o.run(['unfreeze', 'alpha@m1']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(execGit(o.config, ['log', '-1', '--format=%B']), /Event: unfrozen/);
  assert.equal(a.run(['job', 'new', '--area', 'development', 'Free again']).code, 0);
  assert.equal(o.run(['unfreeze', 'alpha@m1']).code, 1);

  assert.equal(o.run(['freeze', '--why', 'everyone stop']).code, 0);
  assert.equal(a.run(['check']).code, 0);
  assert.equal(o.run(['unfreeze']).code, 0, 'the owner can lift a freeze on all');
  w.cleanup();
});

test('a non-owner cannot freeze', () => {
  const w = world(); const b = w.machine('beta@m2');
  const r = b.run(['freeze', 'alpha@m1', '--why', 'mine now']);
  assert.equal(r.code, 1); assert.match(r.json.error, /Only the owner can/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(b.config, 'freeze.json'), 'utf8')).executors['alpha@m1'], undefined);
  w.cleanup();
});

test('the owner can freeze and unfreeze from outside any space', () => {
  const w = world(); const o = w.machine('owner@m0'); const a = w.machine('alpha@m1');
  const outside = { cwd: o.dir, env: o.env };
  let r = solosRun(['freeze', 'alpha@m1', '--why', 'from anywhere'], outside);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(a.run(['job', 'new', '--area', 'development', 'Blocked']).code, 3);
  assert.equal(solosRun(['unfreeze', 'alpha@m1'], outside).code, 0);
  assert.equal(a.run(['job', 'new', '--area', 'development', 'Free']).code, 0);
  w.cleanup();
});

const execGit = (cwd, args) => runGit(args, { cwd });
