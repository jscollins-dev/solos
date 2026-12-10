// review_of: a job that reviews another job's work (spec: "Dependencies").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { world, CLI } from './helpers.mjs';
import { checkResult } from './check-result.mjs';
import { edit } from './helpers-c.mjs';

const ok = (r, msg = '') => { assert.equal(r.code, 0, msg + (r.stdout || '') + (r.stderr || '')); return r.json; };
const human = (m, args) => execFileSync(process.execPath, [CLI, ...args], { cwd: m.space, env: m.env, encoding: 'utf8' });
const refused = (r, re, code = 1) => { assert.equal(r.code, code, r.stdout); assert.match(r.json.error, re); return r.json; };

// The work (reviewed by the owner when done) and a review of it.
function setup() {
  const w = world();
  const o = w.machine('owner@m0'); const a = w.machine('alpha@m1'); const b = w.machine('beta@m2');
  const work = ok(o.run(['job', 'new', '--area', 'development', '--review', 'Build'])).id;
  const rev = ok(o.run(['job', 'new', '--area', 'development', 'Code review', '--review-of', work])).id;
  a.git('pull', '-q'); b.git('pull', '-q');
  return { w, o, a, b, work, rev };
}
// alpha does the work and submits it for review.
function doWork(a, work) {
  ok(a.run(['start', work])); ok(a.run(['checkpoint', work, 'Built it'])); ok(a.run(['job', 'done', work, 'Built']));
}

test('the field: job new and job edit set review_of; unknown ids, itself, other spaces and cycles are refused', () => {
  const { w, o, work, rev } = setup();
  const show = id => ok(o.run(['job', 'show', id]));
  assert.equal(show(rev).job.review_of, work);
  assert.equal(show(work).job.review_of, 'none');
  assert.match(o.read(show(rev).path), new RegExp(`\ndepends_on: none\nreview_of: ${work}\npriority: 2\n`));
  ok(o.run(['job', 'edit', rev, '--review-of', 'none']));
  assert.equal(show(rev).job.review_of, 'none');
  ok(o.run(['job', 'edit', rev, '--review-of', work]));

  refused(o.run(['job', 'new', '--area', 'development', 'X', '--review-of', 'T99']), /No job T99 in test/);
  refused(o.run(['job', 'edit', rev, '--review-of', rev]), /cannot review itself/);
  refused(o.run(['job', 'edit', rev, '--review-of', 'other/T1']), /belongs to space other/);
  refused(o.run(['job', 'edit', rev, '--review-of', `${work},${rev}`]), /not a job id/, 2);
  // The work waiting on its own review would never be ready, and nor would the review.
  refused(o.run(['job', 'edit', work, '--depends-on', rev]), new RegExp(`cycle: ${work} -> ${rev} -> ${work}`));
  w.cleanup();
});

test('ready: a review waits until its work is in review or done, together with depends_on; a dropped work makes it stuck', () => {
  const { w, o, a, b, work, rev } = setup();
  const other = ok(o.run(['job', 'new', '--area', 'development', 'Style guide'])).id;
  ok(o.run(['job', 'edit', rev, '--depends-on', other, '--priority', '1']));
  b.git('pull', '-q');
  refused(b.run(['start', rev]), new RegExp(`${rev} is not ready: it waits on ${other} \\(open\\), ${work} \\(open, the work it reviews\\)`));
  doWork(a, work);
  refused(b.run(['start', rev]), new RegExp(`waits on ${other} \\(open\\)\\.`));
  assert.deepEqual(ok(o.run(['jobs', '--ready'])).jobs.map(j => j.id), [other]);
  ok(o.run(['job', 'edit', rev, '--depends-on', 'none']));
  assert.deepEqual(ok(o.run(['jobs', '--ready'])).jobs.map(j => j.id), [rev, other]);
  assert.equal(ok(b.run(['next'])).id, rev, 'ready once the work is in review');
  w.cleanup();

  const s = setup();
  ok(s.o.run(['job', 'drop', s.work, 'Not needed']));
  const r = refused(s.b.run(['start', s.rev]), new RegExp(`${s.rev} is stuck: it depends on ${s.work} \\(dropped, the work it reviews\\)`));
  assert.match(r.fix, new RegExp(`--review-of <id>\\|none\\) or reopens ${s.work}`));
  assert.deepEqual(ok(s.o.run(['inbox'])).items.map(i => [i.kind, i.id]), [['stuck', s.rev]]);
  s.w.cleanup();
});

test('a different worker: whoever worked on the job may not claim its review; next skips it; the owner may', () => {
  const { w, o, a, b, work, rev } = setup();
  doWork(a, work);
  const r = refused(a.run(['start', rev]), new RegExp(`${rev} reviews ${work}, which alpha@m1 worked on; a review needs a different worker`));
  assert.match(r.fix, /another executor/);
  assert.equal(ok(a.run(['next'])).id, null, 'next does not offer it');
  refused(o.run(['job', 'work', rev, '--by', 'alpha@m1', '--no-rex']), /needs a different worker/);
  assert.equal(ok(o.run(['job', 'show', rev])).job.claimed_by, 'none');
  ok(b.run(['start', rev]));
  w.cleanup();

  const s = setup();
  doWork(s.a, s.work);
  ok(s.o.run(['start', s.rev]), 'the owner is exempt');
  s.w.cleanup();
});

test('a different worker: past holders count too, after a handoff or approval', () => {
  const { w, o, a, b, work, rev } = setup();
  ok(a.run(['start', work])); ok(a.run(['checkpoint', work, 'Half built']));
  ok(a.run(['handoff', work, '--to', 'beta@m2', 'Over to you']));
  b.git('pull', '-q');
  ok(b.run(['start', work])); ok(b.run(['checkpoint', work, 'Finished it'])); ok(b.run(['job', 'done', work, 'Built']));
  ok(o.run(['job', 'approve', work]));
  for (const m of [a, b]) refused(m.run(['start', rev]), /needs a different worker/);
  w.cleanup();
});

test('job show and jobs say what a review is of', () => {
  const { w, o, work, rev } = setup();
  const s = ok(o.run(['job', 'show', rev]));
  assert.deepEqual(s.review_of, { id: work, status: 'open' });
  assert.match(human(o, ['job', 'show', rev]), new RegExp(`Review of: ${work} \\(open\\)\n${rev} is not ready`));
  assert.match(human(o, ['jobs']), new RegExp(`${rev} .*Code review   \\[review of ${work}\\]   \\[not ready: waits on ${work}\\]`));
  assert.equal(ok(o.run(['jobs'])).jobs.find(j => j.id === rev).review_of, work);
  w.cleanup();
});

test('check reports reviews of missing jobs, of themselves, and cycles through a review', () => {
  const { w, o, work, rev } = setup();
  const file = id => ok(o.run(['job', 'show', id])).path;
  const third = ok(o.run(['job', 'new', '--area', 'development', 'Third'])).id;
  edit(o, file(work), t => t.replace('depends_on: none', `depends_on: ${rev}`));
  edit(o, file(third), t => t.replace('review_of: none', `review_of: ${third}`).replace('\npriority', '\ngate: later\npriority'));
  const r = o.run(['check']);
  assert.equal(r.code, 1);
  const text = checkResult(r).problems.map(p => `${p.path}: ${p.problem}`).join('\n');
  assert.match(text, new RegExp(`dependency cycle: (${work} -> ${rev} -> ${work}|${rev} -> ${work} -> ${rev})`));
  assert.match(text, /T3-third\.md: is a review of itself/);
  assert.match(text, /T3-third\.md: gate "later" is not none, owner or ship/);
  edit(o, file(third), t => t.replace(`review_of: ${third}`, 'review_of: T42'));
  assert.match(checkResult(o.run(['check'])).problems.map(p => p.problem).join('\n'), /is a review of T42, which does not exist/);
  w.cleanup();
});

test('space prefix renames review_of with the jobs', () => {
  const { w, o, rev } = setup();
  ok(o.run(['space', 'prefix', 'test', 'X']));
  assert.equal(ok(o.run(['job', 'show', 'X' + rev.slice(1)])).job.review_of, 'X1');
  w.cleanup();
});
