// depends_on: jobs that wait for other jobs in the same space (spec: "Dependencies").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world } from './helpers.mjs';
import { edit } from './helpers-c.mjs';

const ok = (r, msg = '') => { assert.equal(r.code, 0, msg + (r.stdout || '') + (r.stderr || '')); return r.json; };
const fm = (m, rel) => m.read(rel).match(/^depends_on: (.*)$/m)?.[1];

// Three jobs from the owner; the third waits for the first two.
function setup() {
  const w = world();
  const o = w.machine('owner@m0'); const a = w.machine('alpha@m1');
  const j1 = ok(o.run(['job', 'new', '--area', 'development', 'Design'])).id;
  const j2 = ok(o.run(['job', 'new', '--area', 'development', 'Copy'])).id;
  const j3 = ok(o.run(['job', 'new', '--area', 'development', 'Build', '--depends-on', `${j1},${j2}`])).id;
  a.git('pull', '-q');
  return { w, o, a, j1, j2, j3 };
}

test('the field: job new writes depends_on (none when empty) in its place; older files without it still check', () => {
  const { w, o, j1, j2, j3 } = setup();
  const show = id => ok(o.run(['job', 'show', id]));
  assert.equal(fm(o, show(j1).path), 'none');
  assert.equal(fm(o, show(j3).path), `${j1}, ${j2}`);
  assert.match(o.read(show(j3).path), /\nparent: none\ndepends_on: T1, T2\npriority: 2\n/);
  edit(o, show(j1).path, t => t.replace('depends_on: none\n', ''));
  assert.deepEqual(ok(o.run(['check'])).problems, []);
  w.cleanup();
});

test('setting it: job new and job edit take a comma list, a repeated flag or none, and refuse bad ids and cycles', () => {
  const { w, o, a, j1, j2, j3 } = setup();
  const j4 = ok(o.run(['job', 'new', '--area', 'development', 'Launch', '--depends-on', j3, '--depends-on', '1'])).id;
  assert.equal(ok(o.run(['job', 'show', j4])).job.depends_on, `${j3}, ${j1}`);
  ok(o.run(['job', 'edit', j4, '--depends-on', 'none']));
  assert.equal(ok(o.run(['job', 'show', j4])).job.depends_on, 'none');

  const refused = (args, re, code = 1) => { const r = o.run(args); assert.equal(r.code, code, r.stdout); assert.match(r.json.error, re); };
  refused(['job', 'new', '--area', 'development', 'X', '--depends-on', 'T99'], /No job T99 in test/);
  refused(['job', 'edit', j1, '--depends-on', j1], /cannot depend on itself/);
  refused(['job', 'edit', j1, '--depends-on', 'other/T2'], /belongs to space other/);
  refused(['job', 'edit', j1, '--depends-on', 'Q2'], /not a job id in test/, 2);
  refused(['job', 'edit', j1, '--depends-on', j3], new RegExp(`cycle: ${j1} -> ${j3} -> ${j1}`));
  refused(['job', 'edit', j1, '--depends-on', `${j2},none`], /ids or none, not both/, 2);
  refused(['job', 'edit', j1, '--depends-on'], /needs a value/, 2);

  // Same permission rules as other edits: a job held by someone else is theirs or the owner's to change.
  ok(a.run(['start', j1]));
  const b = w.machine('beta@m2');
  const r = b.run(['job', 'edit', j1, '--depends-on', j2]);
  assert.equal(r.code, 1); assert.match(r.json.error, /held by alpha@m1/);
  ok(a.run(['job', 'edit', j1, '--depends-on', j2]));
  w.cleanup();
});

test('space prefix renames the ids in depends_on too', () => {
  const { w, o, j3 } = setup();
  ok(o.run(['space', 'prefix', 'test', 'X']));
  assert.equal(ok(o.run(['job', 'show', 'X' + j3.slice(1)])).job.depends_on, 'X1, X2');
  w.cleanup();
});
