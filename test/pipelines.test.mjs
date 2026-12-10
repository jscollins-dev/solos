// Pipeline files and solos job plan (spec: "Pipelines").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { world, CLI } from './helpers.mjs';
import { checkResult } from './check-result.mjs';
import { edit } from './helpers-c.mjs';
import { parsePipeline } from '../cli/lib/pipeline.mjs';

const ok = (r, msg = '') => { assert.equal(r.code, 0, msg + (r.stdout || '') + (r.stderr || '')); return r.json; };

export const WP = `---
title: WordPress to Astro
steps:
  - { id: archive, title: Archive the WordPress site }
  - { id: build, title: Build the Astro site, after: [archive] }
  - { id: code-review, title: Code review, review_of: build }
  - { id: checks, title: Accessibility, SEO and readiness checks, after: [code-review] }
  - { id: preview, title: Send the Preview to the client, after: [checks], gate: owner }
  - { id: go-live, title: Production deploy and DNS, after: [preview], gate: ship }
---
# WordPress to Astro

How each step is done.
`;

test('the parser reads the step subset: after lists, review_of, gate, model, and commas in titles', () => {
  const p = parsePipeline(WP.replace('Code review, review_of', 'Code review, model: sonnet, review_of'));
  assert.deepEqual(p.problems, []);
  assert.equal(p.title, 'WordPress to Astro');
  assert.deepEqual(p.steps.map(s => s.id), ['archive', 'build', 'code-review', 'checks', 'preview', 'go-live']);
  const s = id => p.steps.find(x => x.id === id);
  assert.deepEqual(s('build').after, ['archive']);
  assert.equal(s('code-review').review_of, 'build');
  assert.equal(s('code-review').model, 'sonnet');
  assert.equal(s('checks').title, 'Accessibility, SEO and readiness checks');
  assert.equal(s('go-live').gate, 'ship');
  assert.equal(parsePipeline('---\ntitle: T\nsteps:\n- { id: a, title: "Send it, note: twice" }\n---\n').steps[0].title, 'Send it, note: twice');
  // An apostrophe inside a value is text, not a quote: the keys after it still count.
  const apos = parsePipeline("---\ntitle: T\nsteps:\n- { id: a, title: Draft }\n- { id: b, title: Read it against the bakery's voice, review_of: a }\n---\n");
  assert.deepEqual(apos.problems, []);
  assert.equal(apos.steps[1].title, "Read it against the bakery's voice");
  assert.equal(apos.steps[1].review_of, 'a');
});

test('the parser names the line of each problem', () => {
  const p = parsePipeline(`---
title: Broken
steps:
  - { id: a, title: A, after: [b, zz] }
  - { id: b, title: B, after: [a], gate: later }
  - { id: a, titel: A }
  - { id: c, title: C, review_of: c }
  - id: d
---
`);
  const got = p.problems.map(x => `${x.line}: ${x.problem}`);
  assert.deepEqual(got, [
    '4: step a is after "zz", which is not a step in this file',
    '4: steps wait on each other: a -> b -> a',
    '5: gate "later" is not owner or ship',
    '6: unknown key "titel"; a step has id, title, after, review_of, gate, model, check',
    '6: step a has no title',
    '6: step id "a" is used twice (first on line 4)',
    '7: step c is a review of itself',
    '8: a step is one line: - { id: x, title: ... }',
  ]);
  assert.match(parsePipeline('no frontmatter').problems[0].problem, /no frontmatter/);
  assert.match(parsePipeline('---\ntitle: x\n---\n').problems[0].problem, /no steps: list/);
});

test('check reports problems in every pipeline file in the space', () => {
  const w = world(); const o = w.machine('owner@m0');
  edit(o, 'areas/development/pipelines/wp-to-astro/README.md', () => WP);
  edit(o, 'areas/marketing/pipelines/launch/README.md', () => WP.replace('after: [checks]', 'after: [check]'));
  edit(o, 'areas/finance/pipelines/empty/notes.md', () => 'x');
  const r = o.run(['check']);
  assert.equal(r.code, 1);
  assert.deepEqual(checkResult(r).problems.map(p => `${p.path}: ${p.problem}`), [
    'areas/finance/pipelines/empty: a pipeline folder needs a README.md with its steps',
    'areas/marketing/pipelines/launch/README.md:8: step preview is after "check", which is not a step in this file',
  ]);
  w.cleanup();
});

// A space with the WordPress-to-Astro pipeline in development, and a parent job for an acme client.
const EXECUTORS = {
  'alpha@m1': { areas: ['*'], tier: 'build', ship: false, max_workers: 3, models: { sonnet: 'claude-sonnet-5-5' } },
  'beta@m2': { areas: ['*'], tier: 'build', ship: false, max_workers: 3 },
  'gamma@m3': { areas: ['*'], tier: 'build', ship: false, max_workers: 3 },
};
function setup(pipeline = WP) {
  const w = world({ executors: EXECUTORS });
  const o = w.machine('owner@m0'); const a = w.machine('alpha@m1');
  addPipeline(o, pipeline);
  const parent = ok(o.run(['job', 'new', '--area', 'development', '--client', 'acme', '--pipeline', 'wp-to-astro', '--priority', '1', 'Move acme to Astro'])).id;
  a.git('pull', '-q');
  return { w, o, a, parent };
}
function addPipeline(o, text, rel = 'areas/development/pipelines/wp-to-astro/README.md') {
  edit(o, rel, () => text);
  o.git('add', rel); o.git('commit', '-q', '-m', 'Add a pipeline'); o.git('push', '-q');
}
const byStep = (o, parent) => Object.fromEntries(ok(o.run(['job', 'show', parent])).children.map(c => [c.step, c.id]));

test('job plan makes one child per step in one commit: parent, area, client, depends_on, review_of, step, gate, review', () => {
  const { w, o, parent } = setup(WP.replace('Code review, review_of', 'Code review, model: sonnet, review_of'));
  const before = Number(o.git('rev-list', '--count', 'HEAD'));
  const r = ok(o.run(['job', 'plan', parent]));
  assert.equal(Number(o.git('rev-list', '--count', 'HEAD')), before + 1, 'one commit');
  assert.match(o.git('log', '-1', '--format=%B'), new RegExp(`^Plan ${parent}: 6 jobs from wp-to-astro: T2-T7\n[\\s\\S]*Job: ${parent}\nEvent: planned\n`));
  assert.equal(o.read('.solos/next-id').trim(), '8');
  assert.deepEqual(r.planned.map(p => [p.id, p.step, p.depends_on, p.review_of, p.gate]), [
    ['T2', 'archive', [], 'none', 'none'],
    ['T3', 'build', ['T2'], 'none', 'none'],
    ['T4', 'code-review', [], 'T3', 'none'],
    ['T5', 'checks', ['T4'], 'none', 'none'],
    ['T6', 'preview', ['T5'], 'none', 'owner'],
    ['T7', 'go-live', ['T6'], 'none', 'ship'],
  ]);
  const job = id => ok(o.run(['job', 'show', id])).job;
  const t3 = job('T3');
  assert.deepEqual([t3.parent, t3.area, t3.client, t3.pipeline, t3.priority, t3.step, t3.depends_on, t3.status], [parent, 'development', 'acme', 'wp-to-astro', '1', 'build', 'T2', 'open']);
  assert.equal(t3.review, 'owner', 'work that a step reviews goes to review');
  assert.equal(job('T2').review, 'none');
  assert.equal(job('T4').model, 'sonnet');
  assert.deepEqual([job('T6').review, job('T6').gate, job('T7').review, job('T7').gate], ['owner', 'owner', 'owner', 'ship']);
  assert.ok(ok(o.run(['job', 'show', 'T3'])).path.startsWith('clients/acme/jobs/'), 'same folder rules as the parent');
  assert.deepEqual(ok(o.run(['check'])).problems, []);
  assert.deepEqual(ok(o.run(['jobs', '--ready'])).jobs.map(j => j.id), [parent, 'T2']);
  w.cleanup();
});

test('job plan prints a table; job show on the parent lists its children; context for a child has the pipeline and the work it reviews', () => {
  const { w, o, parent } = setup();
  const text = execFileSync(process.execPath, [CLI, 'job', 'plan', parent], { cwd: o.space, env: o.env, encoding: 'utf8' });
  assert.match(text, /id   step          depends on   review of   gate\n  T2   archive       -            -           -\n  T3   build         T2/);
  assert.match(text, /T7   go-live       T6           -           ship/);
  const show = execFileSync(process.execPath, [CLI, 'job', 'show', parent], { cwd: o.space, env: o.env, encoding: 'utf8' });
  assert.match(show, /Children \(0 of 6 done\):\n  T2      open        archive: Archive the WordPress site\n/);
  const parts = ok(o.run(['context', 'T4'])).parts;
  const paths = parts.map(p => p.path);
  assert.ok(paths.includes('areas/development/pipelines/wp-to-astro/README.md'), paths.join());
  const rev = parts.find(p => p.path.startsWith('review of T3'));
  assert.match(rev.text, /Title: Build the Astro site\nStatus: open/);
  assert.match(parts[0].text, /Step "code-review" of the wp-to-astro pipeline/);
  w.cleanup();
});

test('planning again adds only steps not yet planned, wired to the children already there', () => {
  const { w, o, parent } = setup();
  ok(o.run(['job', 'plan', parent]));
  const again = ok(o.run(['job', 'plan', parent]));
  assert.deepEqual(again.planned, []);
  assert.equal(again.already.length, 6);
  ok(o.run(['job', 'drop', 'T7', 'Not going live yet'])); // a dropped child still counts as planned
  addPipeline(o, WP.replace('---\n# WordPress', '  - { id: seo, title: SEO review, review_of: build, after: [archive] }\n---\n# WordPress'));
  const r = ok(o.run(['job', 'plan', parent]));
  assert.deepEqual(r.planned.map(p => [p.id, p.step, p.depends_on, p.review_of]), [['T8', 'seo', ['T2'], 'T3']]);
  assert.equal(Object.keys(byStep(o, parent)).length, 7);
  w.cleanup();
});

test('job plan refuses: no pipeline, one not in the area, a broken one, someone not holding the parent, a finished parent', () => {
  const { w, o, a, parent } = setup();
  const refused = (r, re, code = 1) => { assert.equal(r.code, code, r.stdout); assert.match(r.json.error, re); return r.json; };
  const plain = ok(o.run(['job', 'new', '--area', 'development', 'No pipeline'])).id;
  assert.match(refused(o.run(['job', 'plan', plain]), /has no pipeline/).fix, /--pipeline <name>/);
  const other = ok(o.run(['job', 'new', '--area', 'marketing', '--pipeline', 'wp-to-astro', 'Wrong area'])).id;
  refused(o.run(['job', 'plan', other]), /No pipeline "wp-to-astro" in the marketing area/);
  refused(o.run(['job', 'edit', plain, '--pipeline', 'nope']), /No pipeline "nope" in the development area/);
  ok(o.run(['job', 'edit', plain, '--pipeline', 'wp-to-astro']));

  a.git('pull', '-q');
  refused(a.run(['job', 'plan', parent]), /T1 is not claimed; only owner can plan it/);
  const step = WP.replace('Code review, review_of', 'Code review, model: opus, review_of');
  addPipeline(o, step);
  refused(o.run(['job', 'plan', parent]), /No executor in test has a model "opus"/, 2);
  addPipeline(o, WP.replace('after: [checks]', 'after: [chekcs]'));
  const r = refused(o.run(['job', 'plan', parent]), /README.md has problems:\n {2}areas\/development\/pipelines\/wp-to-astro\/README.md:8: step preview is after "chekcs"/);
  assert.equal(r.problems.length, 1);
  assert.equal(ok(o.run(['job', 'show', parent])).children.length, 0, 'nothing planned');
  ok(o.run(['job', 'drop', plain, 'Not needed']));
  refused(o.run(['job', 'plan', plain]), /dropped; finished jobs are not planned/);
  w.cleanup();
});

test('an orchestrator holding the parent plans it; work goes to it for review, gates go to the owner', () => {
  const { w, o, a, parent } = setup();
  const b = w.machine('beta@m2'); const g = w.machine('gamma@m3');
  ok(a.run(['start', parent]));
  ok(a.run(['job', 'plan', parent]));
  const s = byStep(o, parent);
  for (const m of [b, g]) m.git('pull', '-q');
  const finish = (m, id) => { ok(m.run(['start', id])); ok(m.run(['checkpoint', id, 'Did it'])); return ok(m.run(['job', 'done', id, 'Done it'])); };
  finish(b, s.archive);
  assert.equal(ok(b.run(['next'])).id, s.build);
  ok(b.run(['checkpoint', s.build, 'Built'])); ok(b.run(['job', 'done', s.build, 'Built']));
  assert.equal(ok(o.run(['job', 'show', s.build])).job.review, 'alpha@m1', 'the orchestrator reviews the work');
  assert.deepEqual(ok(o.run(['check'])).problems, [], 'a review routed to the orchestrator is valid');
  assert.match(b.run(['start', s['code-review']]).json.error, /needs a different worker/);
  g.git('pull', '-q');
  assert.equal(ok(g.run(['next'])).id, s['code-review'], 'the review is ready once the work is in review');
  ok(g.run(['checkpoint', s['code-review'], 'Looks right'])); ok(g.run(['job', 'done', s['code-review'], 'Approved the code']));
  ok(a.run(['job', 'approve', s.build]));
  finish(g, s.checks);
  ok(g.run(['start', s.preview])); ok(g.run(['checkpoint', s.preview, 'Sent'])); ok(g.run(['job', 'done', s.preview, 'Preview sent']));
  const preview = ok(o.run(['job', 'show', s.preview])).job;
  assert.deepEqual([preview.status, preview.review], ['review', 'owner'], 'a gate is the owner\'s, not the orchestrator\'s');
  assert.match(a.run(['job', 'approve', s.preview]).json.error, /Only owner can approve it/);
  ok(o.run(['job', 'approve', s.preview]));
  w.cleanup();
});

test('the example pipeline in templates/ reads without problems', () => {
  const text = fs.readFileSync(new URL('../templates/pipeline/README.md', import.meta.url), 'utf8');
  const p = parsePipeline(text);
  assert.deepEqual(p.problems, []);
  assert.equal(p.steps.length, 7);
});
