// Pipeline files and solos job plan (spec: "Pipelines").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers.mjs';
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
    '6: unknown key "titel"; a step has id, title, after, review_of, gate, model',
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
  assert.deepEqual(r.json.problems.map(p => `${p.path}: ${p.problem}`), [
    'areas/finance/pipelines/empty: a pipeline folder needs a README.md with its steps',
    'areas/marketing/pipelines/launch/README.md:8: step preview is after "check", which is not a step in this file',
  ]);
  w.cleanup();
});
