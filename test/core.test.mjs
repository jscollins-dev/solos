import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world, CLI } from './helpers.mjs';
import { git as runGit } from './git.mjs';
import { checkResult } from './check-result.mjs';

test('job new allocates ids, writes the template and pushes', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const r1 = a.run(['job', 'new', '--area', 'development', 'Wire the contact form']);
  assert.equal(r1.code, 0, r1.stderr); assert.equal(r1.json.id, 'T1'); assert.equal(r1.json.pushed, true);
  const r2 = a.run(['job', 'new', '--area', 'marketing', 'Second job']);
  assert.equal(r2.json.id, 'T2');
  const text = a.read(r1.json.path);
  assert.match(text, /^---\nid: T1\ntitle: Wire the contact form\nstatus: open\narea: development/);
  assert.match(a.git('log', '-1', '--format=%B'), /Job: T2\nEvent: created/);
  assert.equal(a.git('status', '-sb').includes('ahead'), false);
  w.cleanup();
});

test('job new refuses an unknown area', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const r = a.run(['job', 'new', '--area', 'cooking', 'x']);
  assert.equal(r.code, 2); assert.match(r.json.error, /not an area/);
  w.cleanup();
});

test('two machines allocating at once get different ids', async () => {
  const w = world(); const a = w.machine('alpha@m1'); const b = w.machine('beta@m2');
  const [ra, rb] = await Promise.all([a.runAsync(['job', 'new', '--area', 'development', 'From A']), b.runAsync(['job', 'new', '--area', 'development', 'From B'])]);
  assert.equal(ra.code, 0, ra.stderr + ra.stdout); assert.equal(rb.code, 0, rb.stderr + rb.stdout);
  assert.notEqual(ra.json.id, rb.json.id);
  w.cleanup();
});

test('start claims; a second machine is refused with the holder and choices', () => {
  const w = world(); const a = w.machine('alpha@m1'); const b = w.machine('beta@m2');
  const id = a.run(['job', 'new', '--area', 'development', 'Claim me']).json.id;
  const s = a.run(['start', id]);
  assert.equal(s.code, 0, s.stderr); assert.equal(s.json.job.claimed_by, 'alpha@m1'); assert.equal(s.json.job.status, 'in-progress');
  const r = b.run(['start', id]);
  assert.equal(r.code, 1); assert.match(r.json.error, /claimed by alpha@m1/); assert.match(r.json.fix, /solos job take/);
  w.cleanup();
});

test('two machines starting the same job at once: exactly one wins', async () => {
  const w = world(); const a = w.machine('alpha@m1'); const b = w.machine('beta@m2');
  const id = a.run(['job', 'new', '--area', 'development', 'Race']).json.id;
  b.git('pull', '-q');
  const rs = await Promise.all([a.runAsync(['start', id]), b.runAsync(['start', id])]);
  const wins = rs.filter(r => r.code === 0); const losses = rs.filter(r => r.code === 1);
  assert.equal(wins.length, 1, JSON.stringify(rs)); assert.equal(losses.length, 1, JSON.stringify(rs));
  assert.match(losses[0].json.error, /claimed by/);
  w.cleanup();
});

test('an executor outside executors.json areas is refused', () => {
  const w = world(); const g = w.machine('gamma@m3');
  const id = g.run(['job', 'new', '--area', 'finance', 'Books']).json.id;
  const r = g.run(['start', id]);
  assert.equal(r.code, 1); assert.match(r.json.error, /may not claim finance/);
  w.cleanup();
});

test('offline: start refuses and changes nothing', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const id = a.run(['job', 'new', '--area', 'development', 'Offline']).json.id;
  a.git('remote', 'set-url', 'origin', '/nonexistent/remote.git');
  const r = a.run(['start', id]);
  assert.equal(r.code, 4); assert.equal(a.git('status', '--porcelain'), '');
  assert.match(a.git('log', '-1', '--format=%s'), /^Create/);
  w.cleanup();
});

test('a frozen executor is stopped with exit code 3, and a local edit cannot lift it', () => {
  const w = world(); const o = w.machine('owner@m0'); const a = w.machine('alpha@m1');
  const fs = require_fs();
  assert.equal(o.run(['freeze', 'alpha@m1', '--why', 'test']).code, 0);
  let r = a.run(['job', 'new', '--area', 'development', 'x']);
  assert.equal(r.code, 3); assert.match(r.json.error, /frozen/);
  fs.writeFileSync(a.config + '/freeze.json', JSON.stringify({ all: null, executors: {} }));
  r = a.run(['job', 'new', '--area', 'development', 'x']);
  assert.equal(r.code, 3, 'the remote freeze.json counts, not the working copy');
  w.cleanup();
});
import fsMod from 'node:fs';
function require_fs() { return fsMod; }

test('solos commits only its own files, never other staged work', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const id = a.run(['job', 'new', '--area', 'development', 'Stray']).json.id;
  fsMod.writeFileSync(a.space + '/stray.txt', 'mine\n'); a.git('add', 'stray.txt');
  assert.equal(a.run(['start', id]).code, 0);
  assert.doesNotMatch(a.git('show', '--name-only', '--format=', 'HEAD'), /stray\.txt/);
  assert.match(a.git('status', '--porcelain'), /^A  stray\.txt/m);
  w.cleanup();
});

test('a push the remote refuses for good (no write access) fails at once, says why, and leaves nothing behind', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const id = a.run(['job', 'new', '--area', 'development', 'Read-only remote']).json.id;
  const before = a.git('rev-parse', 'HEAD');
  // A pre-receive hook on the bare remote stands in for GitHub refusing a push from a read-only clone.
  const remote = a.git('remote', 'get-url', 'origin');
  const hook = path.join(remote, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\necho "ERROR: Permission to sam/bakery.git denied to tester." >&2\nexit 1\n', { mode: 0o755 });
  runGit(['-C', remote, 'config', 'core.hooksPath', path.join(remote, 'hooks')]); // past any global hooksPath
  const r = a.run(['start', id]);
  assert.equal(r.code, 4, JSON.stringify(r.json));
  assert.match(r.json.error, /The remote refused the push: Permission to sam\/bakery\.git denied to tester\./);
  assert.match(r.json.fix, /cannot push to .*git remote set-url origin/);
  assert.equal(a.git('rev-parse', 'HEAD'), before, 'the claim commit is undone');
  w.cleanup();
});

test('a reader that closes the pipe early gets a quiet exit, not an EPIPE crash', async () => {
  const { spawn } = await import('node:child_process');
  for (let i = 0; i < 5; i++) {
    const child = spawn(process.execPath, [CLI, 'help'], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.destroy();
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, err);
    assert.doesNotMatch(err, /EPIPE/);
  }
});

test('a failing check or doctor still exits 1 when the reader closes the pipe early', async () => {
  const { spawn } = await import('node:child_process');
  const closedEarly = (args, opts) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.destroy();
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, err }));
  });
  const w = world(); const a = w.machine('alpha@m1');
  const r1 = a.run(['job', 'new', '--area', 'development', 'One']);
  const file = path.join(a.space, r1.json.path);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('status: open', 'status: finished'));
  const found = a.run(['check']);
  assert.equal(found.code, 1);
  assert.ok(checkResult(found).problems.some(p => p.path === r1.json.path && p.problem.startsWith('status "finished" is not one of')), found.stdout);
  const doctorEnv = { ...a.env, SOLOS_CONFIG: path.join(w.root, 'no-such-config') };
  // stdout is gone, so stderr tells the two kinds of exit 1 apart: a result leaves it empty, a refusal writes there.
  for (let i = 0; i < 3; i++) {
    let r = await closedEarly(['check'], { cwd: a.space, env: a.env });
    assert.equal(r.code, 1, r.err); assert.equal(r.err, '');
    r = await closedEarly(['doctor'], { cwd: w.root, env: doctorEnv });
    assert.equal(r.code, 1, r.err); assert.equal(r.err, '');
  }
  w.cleanup();
});
