import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world, solos } from './helpers.mjs';

// The owner's machine, plus a second space "writing" (prefix WR) made with solos space new and pushed to its own remote.
function twoSpaces() {
  const w = world(); const o = w.machine('owner@m0');
  const remote = path.join(w.root, 'remotes', 'writing.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  const at = (args, cwd = w.root) => solos(args, { cwd, env: o.env });
  // space new clones and commits in a fresh checkout; give it an identity so the test passes on a machine with no global git user.
  const id = { GIT_AUTHOR_NAME: 'owner@m0', GIT_AUTHOR_EMAIL: 'owner@test', GIT_COMMITTER_NAME: 'owner@m0', GIT_COMMITTER_EMAIL: 'owner@test' };
  const r = solos(['space', 'new', 'writing', '--prefix', 'wr', '--areas', 'drafts,ideas', '--repo', remote, '--path', path.join(o.dir, 'writing')], { cwd: w.root, env: { ...o.env, ...id } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  for (const [k, v] of Object.entries({ 'user.name': 'owner@m0', 'user.email': 'owner@test' })) execFileSync('git', ['config', k, v], { cwd: path.join(o.dir, 'writing') });
  return { w, o, at };
}

test('space new refuses a name or prefix in use; a prefix only has to differ, not the first letter', () => {
  const { w, o, at } = twoSpaces();
  assert.equal(JSON.parse(fs.readFileSync(path.join(o.config, 'spaces.json'), 'utf8')).spaces.find(s => s.name === 'writing').prefix, 'WR');
  let r = at(['space', 'new', 'writing', '--prefix', 'X', '--areas', 'a']);
  assert.equal(r.code, 1); assert.match(r.json.error, /named writing already exists/);
  r = at(['space', 'new', 'tasks', '--prefix', 'T', '--areas', 'a']);
  assert.equal(r.code, 1); assert.match(r.json.error, /test already uses the job prefix T/);
  r = at(['space', 'list']);
  assert.deepEqual(r.json.spaces.map(s => [s.name, s.prefix]), [['test', 'T'], ['writing', 'WR']]);
  assert.match(at(['doctor']).stdout, /"what":"job prefixes unique"/);
  w.cleanup();
});

test('from any folder: job new <space>/<area>, ids find their space, jobs lists everything or a scope', () => {
  const { w, at } = twoSpaces();
  let r = at(['job', 'new', 'writing/drafts', 'First draft']);
  assert.equal(r.code, 0, r.stdout + r.stderr); assert.equal(r.json.id, 'WR1');
  r = at(['job', 'new', 'test/development', 'Fix the form']);
  assert.equal(r.code, 0, r.stdout); assert.equal(r.json.id, 'T1');
  r = at(['job', 'show', 'wr1']);
  assert.equal(r.code, 0, r.stdout); assert.equal(r.json.job.title, 'First draft');
  assert.equal(at(['job', 'show', 'T1']).code, 0);
  r = at(['jobs']);
  assert.deepEqual(r.json.jobs.map(j => [j.space, j.id]), [['test', 'T1'], ['writing', 'WR1']]);
  assert.deepEqual(at(['jobs', 'writing']).json.jobs.map(j => j.id), ['WR1']);
  assert.deepEqual(at(['jobs', 'test/marketing']).json.jobs, []);
  assert.equal(at(['jobs', 'test/nope']).code, 2);
  r = at(['job', 'edit', 'X9', '--next', 'x']);
  assert.equal(r.code, 2); assert.match(r.json.fix, /Name a job/);
  w.cleanup();
});

test('space prefix renames jobs and records the prefix; refuses one in use or while a job is claimed', () => {
  const { w, o, at } = twoSpaces();
  const id = at(['job', 'new', 'test/development', 'Parent']).json.id;
  at(['job', 'new', 'test/development', 'Child', '--parent', id]);
  let r = at(['space', 'prefix', 'test', 'WR']);
  assert.equal(r.code, 1); assert.match(r.json.error, /writing already uses/);
  at(['start', 'T2']);
  r = at(['space', 'prefix', 'test', 'Q']);
  assert.equal(r.code, 1); assert.match(r.json.error, /claimed: T2/);
  at(['checkpoint', 'T2', 'note']); at(['end', 'T2']);
  r = at(['space', 'prefix', 'test', 'q']);
  assert.equal(r.code, 0, r.stdout + r.stderr); assert.equal(r.json.renamed, 2);
  const child = at(['job', 'show', 'Q2']);
  assert.equal(child.code, 0, child.stdout); assert.equal(child.json.job.parent, 'Q1');
  assert.match(fs.readFileSync(path.join(o.space, child.json.path), 'utf8'), /^# Q2, Child$/m);
  assert.equal(at(['job', 'show', 'T1']).code, 2);
  assert.equal(at(['job', 'new', 'test/development', 'Next']).json.id, 'Q3');
  assert.equal(JSON.parse(fs.readFileSync(path.join(o.config, 'spaces.json'), 'utf8')).spaces.find(s => s.name === 'test').prefix, 'Q');
  // Another machine that has not pulled yet still lists the renamed jobs.
  const b = w.machine('beta@m2');
  execFileSync('git', ['reset', '-q', '--hard', 'HEAD~3'], { cwd: b.space });
  assert.deepEqual(b.run(['jobs']).json.jobs.map(j => j.id), ['Q1', 'Q2', 'Q3']);
  w.cleanup();
});
