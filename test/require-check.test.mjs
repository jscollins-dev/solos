// A space can set "require_check": true in space.json; then a new job needs a check, or an explicit --no-check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world } from './helpers.mjs';

const ok = r => { assert.equal(r.code, 0, (r.stderr || '') + (r.stdout || '')); return r.json; };

function requireChecks(w, o) {
  const f = path.join(o.space, 'space.json');
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({ ...j, require_check: true }, null, 2) + '\n');
  o.git('add', 'space.json');
  o.git('-c', 'user.name=owner', '-c', 'user.email=o@t', 'commit', '-q', '-m', 'Require checks');
  o.git('push', '-q');
}

test('a space without require_check still lets a job be made with no check', () => {
  const w = world(); const o = w.machine('owner@m0');
  const r = ok(o.run(['job', 'new', '--area', 'development', 'No check needed']));
  assert.match(o.read(r.path), /^check: none$/m);
  w.cleanup();
});

test('require_check refuses a job with no check, and says how to fix it', () => {
  const w = world(); const o = w.machine('owner@m0');
  requireChecks(w, o);
  const r = o.run(['job', 'new', '--area', 'development', 'Unchecked']);
  assert.equal(r.code, 2);
  assert.match(r.json.error, /requires every job to have a check/);
  assert.match(r.json.fix, /--check/);
  assert.match(r.json.fix, /--no-check/);
  // Nothing was created: the id was not used.
  const jobs = ok(o.run(['jobs', '--json']));
  assert.equal(JSON.stringify(jobs).includes('Unchecked'), false);
  w.cleanup();
});

test('require_check: --check makes the job, and so does an explicit --no-check', () => {
  const w = world(); const o = w.machine('owner@m0');
  requireChecks(w, o);
  const a = ok(o.run(['job', 'new', '--area', 'development', 'With check', '--check', 'true']));
  assert.match(o.read(a.path), /^check: true$/m);
  const b = ok(o.run(['job', 'new', '--area', 'development', 'Waived', '--no-check']));
  assert.match(o.read(b.path), /^check: none$/m);
  assert.deepEqual(ok(o.run(['check'])).problems, []);
  w.cleanup();
});

test('require_check applies to agents too, and --check with --no-check is refused', () => {
  const w = world(); const o = w.machine('owner@m0'); const a = w.machine('alpha@m1');
  requireChecks(w, o);
  a.git('pull', '-q');
  const r = a.run(['job', 'new', '--area', 'development', 'Agent job']);
  assert.equal(r.code, 2);
  const both = a.run(['job', 'new', '--area', 'development', 'Both', '--check', 'true', '--no-check']);
  assert.equal(both.code, 2);
  assert.match(both.json.error, /contradict/);
  w.cleanup();
});

test('solos check refuses a require_check that is not true or false', () => {
  const w = world(); const o = w.machine('owner@m0');
  const f = path.join(o.space, 'space.json');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), require_check: 'yes' }, null, 2) + '\n');
  const r = o.run(['check']);
  assert.match(JSON.stringify(r.json), /require_check/);
  w.cleanup();
});
