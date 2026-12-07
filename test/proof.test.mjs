// A job's check runs when it is marked done, and the output is saved on the job (spec: "Proof").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world } from './helpers.mjs';
import { checkpoint } from './helpers-b.mjs';
import crypto from 'node:crypto';
import { runJobCheck } from '../cli/lib/proof.mjs';
import { redactSecrets, scanText, scanDiff } from '../cli/lib/secrets.mjs';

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

// A fake private key in PEM shape, built at run time so this file holds nothing a secret scanner would flag.
const pemLabel = kind => '-----' + kind + ' ' + 'PRIVATE KEY-----';
function fakePem() {
  const body = [];
  for (let i = 0; i < 6; i++) {
    let line;
    do line = crypto.randomBytes(48).toString('base64'); while (!(/\d/.test(line) && /[a-z]/.test(line) && /[A-Z]/.test(line)));
    body.push(line);
  }
  body.push(crypto.randomBytes(20).toString('base64'));
  return { body, text: [pemLabel('BEGIN'), ...body, pemLabel('END')].join('\n') };
}

test('a multi-line private key printed by a check is redacted as a whole, and the scanners flag a body without its header', () => {
  const w = world(); const o = w.machine('owner@m0');
  const key = fakePem();
  const keyFile = path.join(w.root, 'fake-key.pem');
  fs.writeFileSync(keyFile, `before-key\n${key.text}\nafter-key\n`);
  const id = ok(o.run(['job', 'new', '--area', 'development', 'Prints a key', '--check', `cat ${JSON.stringify(keyFile)}`])).id;
  const r = ok(o.run(['job', 'done', id, 'Ran']));
  assert.equal(r.check.exit, 0);
  const proof = o.read(r.path).match(/^## Proof\n[\s\S]*?(?=^## )/m)[0];
  for (const line of key.body) assert.equal(proof.includes(line), false, `key body line in ## Proof: ${line}`);
  assert.doesNotMatch(proof, /PRIVATE KEY|-----END/);
  assert.match(proof, /stdout:\n  before-key\n  \[redacted\]\n  after-key\n/);

  // No END line (cut short): everything from BEGIN on goes.
  const open = redactSecrets(`ok\n${pemLabel('BEGIN')}\n${key.body.slice(0, 3).join('\n')}`);
  assert.equal(open, 'ok\n[redacted]');

  // With the header gone, the body and the END line are still found, by both scanners and by redaction.
  const headless = [...key.body.slice(0, 6), pemLabel('END')].join('\n');
  const rules = scanText(headless).map(f => f.rule);
  assert.equal(rules.filter(x => x === 'private-key-body').length, 6, rules.join(','));
  assert.ok(rules.includes('private-key'));
  const diff = `+++ b/areas/x/jobs/X1.md\n@@ -0,0 +1,7 @@\n${headless.split('\n').map(l => '+  ' + l).join('\n')}\n`;
  assert.equal(scanDiff(diff).length, 7);
  const red = redactSecrets(headless);
  for (const line of key.body.slice(0, 6)) assert.equal(red.includes(line), false);
  w.cleanup();
});

test('a check printing more than 64 KiB is not killed, and its output is clipped', () => {
  const w = world(); const o = w.machine('owner@m0');
  // About 200 KB on stdout (half of it two-byte UTF-8) and 100 KB on stderr; exits 0.
  const script = path.join(w.root, 'loud.js');
  fs.writeFileSync(script, `process.stdout.write('x'.repeat(100000) + '\\u00e9'.repeat(50000)); process.stderr.write('y'.repeat(100000));`);
  const p = runJobCheck(w.root, `node ${JSON.stringify(script)}`);
  assert.equal(p.exit, 0, p.stderr.slice(-300));
  assert.equal(p.timedOut, false);
  assert.equal(p.truncated, true);
  assert.equal(p.stdout.length, 32_000 + '\n[truncated]'.length);
  assert.equal(p.stderr.length, 32_000 + '\n[truncated]'.length);
  w.cleanup();
});

test('a secret crossing the 32,000-character cut is redacted before the clip', () => {
  const w = world();
  const secret = 'Q9z' + crypto.randomBytes(30).toString('hex').slice(0, 37);
  // 'sk-ant-' starts at 31,985, so a clip-first cut would keep 'sk-ant-' plus 8 characters of the secret:
  // shorter than the rule's 20, so it would not be redacted.
  const script = path.join(w.root, 'straddle.js');
  fs.writeFileSync(script, `process.stdout.write('a'.repeat(31984) + ' sk-ant-' + ${JSON.stringify(secret)} + ' ' + 'b'.repeat(100))`);
  const p = runJobCheck(w.root, `node ${JSON.stringify(script)}`);
  assert.equal(p.exit, 0);
  assert.equal(p.stdout.includes(secret.slice(0, 8)), false, p.stdout.slice(31_980));
  assert.equal(p.stdout.includes('sk-ant-'), false);
  assert.match(p.stdout, /a \[redacted\] b/);
  w.cleanup();
});

test('the time limit kills the check\'s whole process group, including a background child', () => {
  const w = world();
  const pidFile = path.join(w.root, 'child.pid');
  const p = runJobCheck(w.root, `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; sleep 300`, { ...process.env, SOLOS_CHECK_TIMEOUT: '1' });
  assert.equal(p.timedOut, true);
  assert.equal(p.exit, 124);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  const alive = () => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
  const until = Date.now() + 3000;
  while (alive() && Date.now() < until) execFileSync('sleep', ['0.1']);
  assert.equal(alive(), false, `background child ${pid} outlived the time limit`);
  w.cleanup();
});

test('redaction and the scanners stay fast on a 1 MiB line', () => {
  // The assignment rule once retried from every position of a long word: 80,000 characters took 9 seconds,
  // and 1 MiB would have taken many minutes inside job done. Each shape here is about 1 MiB on one line.
  const shapes = {
    letters: 'x'.repeat(1 << 20),
    words: 'ab '.repeat(350_000),
    keyword: 'TOKEN'.repeat(210_000),
    assignments: 'MY_API_KEY='.repeat(95_000),
    base64: 'aB3+/'.repeat(210_000),
  };
  for (const [name, text] of Object.entries(shapes)) {
    let started = Date.now();
    redactSecrets(text);
    assert.ok(Date.now() - started < 2000, `redacting ${name} took ${Date.now() - started} ms`);
    started = Date.now();
    scanText(text);
    assert.ok(Date.now() - started < 2000, `scanning ${name} took ${Date.now() - started} ms`);
  }
  const value = 'Zq9xT4kLmP2vR8sW1yB6nC3dF7';
  assert.equal(redactSecrets(`export GITHUB_TOKEN=${value}`), 'export GITHUB_TOKEN=[redacted]');
  assert.equal(redactSecrets(`A_VERY_LONG_SERVICE_ACCOUNT_API_KEY = ${value}`), 'A_VERY_LONG_SERVICE_ACCOUNT_API_KEY = [redacted]');
});
