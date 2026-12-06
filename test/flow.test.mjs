// End to end: the whole life of a job across three machines, with the hooks installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { world } from './helpers.mjs';

// git as that machine: its executor identity and local claims, so the hooks judge it fairly.
const gitAs = (m, ...a) => execFileSync('git', a, { cwd: m.space, env: m.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const hooks = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks');
const ok = (r, msg = '') => { assert.equal(r.code, 0, msg + (r.stdout || '') + (r.stderr || '')); return r.json; };

test('a job goes from creation to approval across machines', () => {
  const w = world();
  const owner = w.machine('owner'); const alpha = w.machine('alpha@m1'); const beta = w.machine('beta@m2');
  for (const m of [owner, alpha, beta]) m.git('config', 'core.hooksPath', hooks);

  const id = ok(owner.run(['job', 'new', '--area', 'development', '--priority', '1', '--review', 'Build the thing'])).id;
  // alpha has not pulled since; next must still find it.
  assert.equal(ok(alpha.run(['next'])).id, id);
  assert.equal(beta.run(['start', id]).code, 1);

  ok(alpha.run(['checkpoint', id, 'Scaffolded']));
  ok(alpha.run(['ask', id, 'Blue or green?']));
  ok(owner.run(['job', 'answer', id, 'Green']));
  const r = ok(alpha.run(['resume', id]));
  assert.equal(r.job?.status ?? r.status, 'in-progress', JSON.stringify(r));

  ok(alpha.run(['checkpoint', id, 'Painted it green']));
  ok(alpha.run(['job', 'done', id, 'Built and green']));
  owner.git('pull', '-q');
  assert.match(owner.read(ok(owner.run(['job', 'show', id])).path), /status: review/);

  ok(owner.run(['job', 'return', id, 'Add a label']));
  ok(alpha.run(['resume', id])); // a returned job is reserved for its holder; resume takes it up again
  ok(alpha.run(['checkpoint', id, 'Label added']));
  ok(alpha.run(['job', 'done', id, 'Built, green, labelled']));
  ok(owner.run(['job', 'approve', id]));

  const shown = ok(owner.run(['job', 'show', id]));
  assert.match(shown.path, /jobs\/done\//);
  assert.equal(shown.job.status, 'done'); assert.equal(shown.job.claimed_by, 'none');
  assert.equal(ok(owner.run(['check'])).problems.length, 0);
  assert.equal((ok(owner.run(['who'])).claims || ok(owner.run(['who'])).jobs || []).length, 0);
  const events = JSON.stringify(ok(owner.run(['bulletin'])));
  for (const e of ['created', 'claimed', 'checkpoint', 'asked', 'answered', 'review', 'returned', 'approved']) assert.match(events, new RegExp(e), e);
  w.cleanup();
});

test('with hooks installed, an agent cannot hand-edit job frontmatter or commit without a job', () => {
  const w = world(); const alpha = w.machine('alpha@m1');
  alpha.git('config', 'core.hooksPath', hooks);
  const j = ok(alpha.run(['job', 'new', '--area', 'development', 'Guarded']));
  const file = path.join(alpha.space, j.path);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('status: open', 'status: done'));
  alpha.git('add', j.path);
  assert.throws(() => gitAs(alpha, 'commit', '-q', '-m', `Sneak\n\nJob: ${j.id}`), /frontmatter/);
  alpha.git('checkout', '--', '.'); alpha.git('reset', '-q', '--hard');
  fs.writeFileSync(path.join(alpha.space, 'notes.md'), 'hello\n'); alpha.git('add', 'notes.md');
  assert.throws(() => gitAs(alpha, 'commit', '-q', '-m', 'No job'), /Job/);
  ok(alpha.run(['start', j.id]));
  gitAs(alpha, 'commit', '-q', '-m', `Add notes\n\nJob: ${j.id}`);
  w.cleanup();
});
