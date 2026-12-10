// depends_on: jobs that wait for other jobs in the same space (spec: "Dependencies").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world, CLI } from './helpers.mjs';
import { checkResult } from './check-result.mjs';
import { edit } from './helpers-c.mjs';

const ok = (r, msg = '') => { assert.equal(r.code, 0, msg + (r.stdout || '') + (r.stderr || '')); return r.json; };
const human = (m, args) => execFileSync(process.execPath, [CLI, ...args], { cwd: m.space, env: m.env, encoding: 'utf8' });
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
  assert.match(o.read(show(j3).path), /\nparent: none\ndepends_on: T1, T2\nreview_of: none\npriority: 2\n/);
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

test('ready: next skips jobs whose dependencies are not all done; start refuses them, naming each and its status', () => {
  const { w, o, a, j1, j2, j3 } = setup();
  ok(o.run(['job', 'edit', j3, '--priority', '1'])); // the best job, if it were ready
  const n = ok(a.run(['next']));
  assert.equal(n.id, j1);
  const r = a.run(['start', j3]);
  assert.equal(r.code, 1);
  assert.match(r.json.error, new RegExp(`${j3} is not ready: it waits on ${j1} \\(in-progress\\), ${j2} \\(open\\)`));
  assert.match(r.json.fix, /solos jobs --ready/);
  ok(a.run(['checkpoint', j1, 'Drew it'])); ok(a.run(['job', 'done', j1, 'Designed']));
  assert.equal(ok(a.run(['next'])).id, j2);
  ok(a.run(['checkpoint', j2, 'Wrote it'])); ok(a.run(['job', 'done', j2, 'Written']));
  assert.equal(ok(a.run(['next'])).id, j3, 'ready once both are done');
  w.cleanup();
});

test('a dropped dependency is not done: the job is stuck, and start says the owner must edit or reopen', () => {
  const { w, o, a, j1, j2, j3 } = setup();
  ok(o.run(['job', 'drop', j1, 'Not needed']));
  ok(o.run(['job', 'drop', j2, 'Not needed']));
  a.git('pull', '-q');
  assert.equal(ok(a.run(['next'])).id, null);
  const r = a.run(['start', j3]);
  assert.equal(r.code, 1);
  assert.match(r.json.error, new RegExp(`${j3} is stuck: it depends on ${j1} \\(dropped\\), ${j2} \\(dropped\\), which will never be done`));
  assert.match(r.json.fix, new RegExp(`solos job edit ${j3} --depends-on .* or reopens ${j1}, ${j2}`));
  ok(o.run(['job', 'edit', j3, '--depends-on', 'none']));
  ok(a.run(['start', j3]));
  w.cleanup();
});

test('job work refuses a job that is not ready, and leaves it unreserved', () => {
  const EXECUTORS = { 'owner@m0': { areas: ['*'], tier: 'build', ship: true, max_workers: 1 }, 'bot@cloud': { areas: ['*'], tier: 'build', ship: false, max_workers: 1 } };
  const w = world({ executors: EXECUTORS }); const o = w.machine('owner@m0');
  const j1 = ok(o.run(['job', 'new', '--area', 'development', 'First'])).id;
  const j2 = ok(o.run(['job', 'new', '--area', 'development', 'Second', '--depends-on', j1])).id;
  const r = o.run(['job', 'work', j2, '--by', 'bot@cloud']);
  assert.equal(r.code, 1); assert.match(r.json.error, new RegExp(`${j2} is not ready: it waits on ${j1} \\(open\\)`));
  assert.equal(ok(o.run(['job', 'show', j2])).job.claimed_by, 'none');
  ok(o.run(['job', 'work', j1, '--by', 'bot@cloud']));
  w.cleanup();
});

test('showing it: job show lists each dependency with its status; jobs marks jobs not ready; --ready lists ready open jobs', () => {
  const { w, o, a, j1, j2, j3 } = setup();
  ok(a.run(['start', j1]));
  const s = ok(o.run(['job', 'show', j3]));
  assert.deepEqual(s.depends_on, [{ id: j1, status: 'in-progress' }, { id: j2, status: 'open' }]);
  assert.equal(s.ready, false);
  assert.match(human(o, ['job', 'show', j3]), new RegExp(`Depends on: ${j1} \\(in-progress\\), ${j2} \\(open\\)\n${j3} is not ready: it waits on`));
  assert.match(human(o, ['jobs']), new RegExp(`${j3} .*Build   \\[not ready: waits on ${j1}, ${j2}\\]`));

  const list = ok(o.run(['jobs']));
  const row = id => list.jobs.find(j => j.id === id);
  assert.equal(row(j2).ready, true); assert.equal(row(j3).ready, false); assert.equal(row(j3).stuck, false);
  assert.deepEqual(row(j3).waits_on_jobs.map(x => x.id), [j1, j2]);
  assert.deepEqual(ok(o.run(['jobs', '--ready'])).jobs.map(j => j.id), [j2], 'in-progress and waiting jobs are not listed');
  w.cleanup();
});

test('stuck shows plainly: jobs and job show say which dependency was dropped; the owner\'s inbox lists it', () => {
  const { w, o, a, j1, j3 } = setup();
  ok(o.run(['job', 'drop', j1, 'Not needed']));
  assert.match(human(o, ['jobs']), new RegExp(`${j3} .*\\[stuck: ${j1} dropped\\]`));
  assert.match(human(o, ['job', 'show', j3]), new RegExp(`${j3} is stuck: it depends on ${j1} \\(dropped\\).*reopens ${j1}`));
  const row = ok(o.run(['jobs'])).jobs.find(j => j.id === j3);
  assert.equal(row.stuck, true);
  const inbox = ok(o.run(['inbox']));
  assert.deepEqual(inbox.items.map(i => [i.kind, i.id]), [['stuck', j3]]);
  assert.equal(ok(a.run(['inbox'])).items.length, 0, 'only the owner can unstick it');
  w.cleanup();
});

test('inbox lists a job reserved for you but not ready apart from what to start', () => {
  const EXECUTORS = { 'owner@m0': { areas: ['*'], tier: 'build', ship: true, max_workers: 1 }, 'bot@cloud': { areas: ['*'], tier: 'build', ship: false, max_workers: 2 } };
  const w = world({ executors: EXECUTORS }); const o = w.machine('owner@m0'); const b = w.machine('bot@cloud');
  const j1 = ok(o.run(['job', 'new', '--area', 'development', 'First'])).id;
  const j2 = ok(o.run(['job', 'new', '--area', 'development', 'Second'])).id;
  ok(o.run(['job', 'work', j2, '--by', 'bot@cloud']));
  ok(o.run(['job', 'edit', j2, '--depends-on', j1])); // added after the reservation
  const r = ok(b.run(['inbox']));
  assert.deepEqual(r.items, []);
  assert.deepEqual(r.not_ready.map(n => n.id), [j2]);
  assert.match(b.run(['start', j2]).json.error, /not ready/);
  w.cleanup();
});

test('check reports dependencies on missing jobs, on the job itself, and cycles', () => {
  const { w, o, j1, j2, j3 } = setup();
  const file = id => ok(o.run(['job', 'show', id])).path;
  edit(o, file(j1), t => t.replace('depends_on: none', `depends_on: ${j3}`));
  edit(o, file(j2), t => t.replace('depends_on: none', `depends_on: ${j2}, T42, bakery`));
  const r = o.run(['check']);
  assert.equal(r.code, 1);
  const text = checkResult(r).problems.map(p => `${p.path}: ${p.problem}`).join('\n');
  assert.match(text, /T2-copy\.md: depends on itself/);
  assert.match(text, /T2-copy\.md: depends on T42, which does not exist/);
  assert.match(text, /T2-copy\.md: depends_on "bakery" is not a job id in test/);
  assert.match(text, new RegExp(`T1-design\\.md: dependency cycle: ${j1} -> ${j3} -> ${j1}`));
  assert.equal(text.match(/dependency cycle/g).length, 1, 'a cycle is reported once');
  w.cleanup();
});
