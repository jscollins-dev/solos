// A job's check runs when it is marked done, and the output is saved on the job (spec: "Proof").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world } from './helpers.mjs';
import { checkpoint } from './helpers-b.mjs';

const ok = r => { assert.equal(r.code, 0, (r.stderr || '') + (r.stdout || '')); return r.json; };
const sleeps = () => { try { return execFileSync('pgrep', ['-a', 'sleep'], { encoding: 'utf8' }); } catch { return ''; } };

test('a passing check is saved when the job is submitted, and a later done replaces it', () => {
  const w = world(); const a = w.machine('alpha@m1'); const o = w.machine('owner@m0');
  const cmd = `node -e "console.log('## Not a heading'); console.log('check-ok'); console.log(process.cwd())"`;
  const id = ok(a.run(['job', 'new', '--area', 'development', 'Checked', '--start', '--review', '--check', cmd])).id;
  const created = ok(a.run(['job', 'show', id]));
  const before = a.read(created.path);
  assert.match(before, /\nnext: none\ncheck: node -e .*\nwaiting_on: none\n/);
  assert.match(before, /## Done means\n\n## Checkpoints/);
  // Not finished yet: a missing checkpoint refuses before the check runs.
  let early = a.run(['job', 'done', id, 'Too soon']);
  assert.equal(early.code, 1);
  assert.match(early.json.error, /no checkpoint/);
  assert.doesNotMatch(a.read(created.path), /^## Proof$/m);
  checkpoint(a, id, 'did the work');
  const r = ok(a.run(['job', 'done', id, 'Ready']));
  assert.equal(r.status, 'review');
  assert.deepEqual(r.check, { command: cmd, exit: 0, timed_out: false });
  const text = a.read(r.path);
  assert.match(text, /^claimed_by: alpha@m1$/m);
  assert.match(text, /^## Proof\n\nexit: 0\ncommand: node -e/m);
  assert.match(text, /stdout:\n  ## Not a heading\n  check-ok\n/);
  assert.ok(text.includes(a.space), text);
  assert.match(text, /## Proof[\s\S]*\n## Checkpoints\n/);
  assert.match(text, /alpha@m1 \(done\): Ready/);
  assert.equal(a.git('status', '--porcelain'), '');
  assert.deepEqual(ok(a.run(['check'])).problems, []);
  o.git('pull', '-q');
  ok(o.run(['job', 'approve', id]));
  assert.match(o.read(ok(o.run(['job', 'show', id])).path), /check-ok/);
  ok(o.run(['job', 'reopen', id, 'Run the check again']));
  ok(o.run(['job', 'edit', id, '--check', 'echo proof-v2']));
  const again = ok(o.run(['job', 'done', id, 'Second']));
  assert.equal(again.status, 'done');
  assert.equal(again.check.exit, 0);
  const text2 = o.read(again.path);
  assert.match(text2, /stdout:\n  proof-v2\n/);
  assert.doesNotMatch(text2, /check-ok/);
  assert.equal((text2.match(/^## Proof$/gm) || []).length, 1);
  w.cleanup();
});

test('a failing check is saved with its exit status and the job still finishes', () => {
  const w = world(); const o = w.machine('owner@m0');
  const cmd = 'echo out-marker; echo failed-marker >&2; exit 2';
  const id = ok(o.run(['job', 'new', '--area', 'development', 'Fails', '--check', cmd])).id;
  const r = ok(o.run(['job', 'done', id, 'Tried']));
  assert.equal(r.status, 'done');
  assert.deepEqual(r.check, { command: cmd, exit: 2, timed_out: false });
  assert.match(r.path, /jobs\/done\//);
  const text = o.read(r.path);
  assert.match(text, /^exit: 2$/m);
  assert.match(text, /## Done means\n\n## Proof/);
  assert.match(text, /stdout:\n  out-marker\n/);
  assert.match(text, /stderr:\n  failed-marker\n/);
  assert.equal(o.git('status', '--porcelain'), '');
  w.cleanup();
});

test('a job with no check finishes with no proof', () => {
  const w = world(); const o = w.machine('owner@m0');
  const id = ok(o.run(['job', 'new', '--area', 'development', 'Plain'])).id;
  assert.equal(ok(o.run(['job', 'show', id])).job.check, 'none');
  let r = ok(o.run(['job', 'done', id, 'Shipped']));
  assert.equal(r.check, null);
  assert.equal(r.status, 'done');
  assert.doesNotMatch(o.read(r.path), /^## Proof$/m);

  const id2 = ok(o.run(['job', 'new', '--area', 'development', 'Cleared', '--check', 'echo should-not-run'])).id;
  ok(o.run(['job', 'edit', id2, '--check', 'none']));
  r = ok(o.run(['job', 'done', id2, 'Shipped']));
  assert.equal(r.check, null);
  const cleared = o.read(r.path);
  assert.doesNotMatch(cleared, /should-not-run|^## Proof$/m);

  const id3 = ok(o.run(['job', 'new', '--area', 'development', 'Older'])).id;
  const rel = ok(o.run(['job', 'show', id3])).path;
  fs.writeFileSync(path.join(o.space, rel), o.read(rel).replace('check: none\n', ''));
  assert.deepEqual(ok(o.run(['check'])).problems, []);
  r = ok(o.run(['job', 'done', id3, 'Shipped']));
  assert.equal(r.check, null);
  assert.equal(r.status, 'done');
  assert.doesNotMatch(o.read(r.path), /^## Proof$/m);
  assert.equal(o.git('status', '--porcelain'), '');
  w.cleanup();
});

test('check output is redacted, a hung check is killed, and a check cannot finish a job', () => {
  const w = world(); const o = w.machine('owner@m0');
  const token = 'ghp_' + 'A'.repeat(36);
  const id = ok(o.run(['job', 'new', '--area', 'development', 'Secret', '--check', `node -e "console.log('ghp_' + 'A'.repeat(36))"`])).id;
  let r = ok(o.run(['job', 'done', id, 'Ran']));
  assert.equal(r.check.exit, 0);
  const text = o.read(r.path);
  assert.equal(text.includes(token), false);
  assert.match(text, /stdout:\n  \[redacted\]\n/);

  const id2 = ok(o.run(['job', 'new', '--area', 'development', 'Hung', '--check', 'sleep 30'])).id;
  r = ok(o.run(['job', 'done', id2, 'Waited'], { env: { SOLOS_CHECK_TIMEOUT: '1' } }));
  assert.equal(r.status, 'done');
  assert.deepEqual(r.check, { command: 'sleep 30', exit: 124, timed_out: true });
  assert.match(o.read(r.path), /^exit: 124\ncommand: sleep 30\ntimed_out: true$/m);
  assert.doesNotMatch(sleeps(), /sleep 30/);

  const id3 = ok(o.run(['job', 'new', '--area', 'development', 'Nested'])).id;
  const refused = o.run(['job', 'done', id3, 'No'], { env: { SOLOS_JOB_CHECK: '1' } });
  assert.equal(refused.code, 1);
  assert.match(refused.json.error, /cannot finish/);
  assert.equal(ok(o.run(['job', 'show', id3])).job.status, 'open');
  const bad = o.run(['job', 'edit', id3, '--check']);
  assert.equal(bad.code, 2);
  assert.match(bad.json.error, /needs a value/);
  w.cleanup();
});
