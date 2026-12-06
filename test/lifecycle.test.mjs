import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world } from './helpers.mjs';
import { checkpoint, raw, write } from './helpers-b.mjs';

const ok = r => assert.equal(r.code, 0, r.stderr + r.stdout);
const newJob = (m, title, ...flags) => { const r = m.run(['job', 'new', '--area', 'development', title, ...flags]); ok(r); return r.json.id; };

test('edit: valid and invalid status changes, waiting_on rule', () => {
  const w = world(); const a = w.machine('alpha@m1'); const b = w.machine('beta@m2');
  const id = newJob(a, 'Edit me', '--start');
  let r = a.run(['job', 'edit', id, '--status', 'waiting']);
  assert.equal(r.code, 1); assert.match(r.json.fix, /--waiting-on/);
  r = a.run(['job', 'edit', id, '--status', 'waiting', '--waiting-on', 'DNS change']);
  ok(r); assert.equal(r.json.job.status, 'waiting'); assert.equal(r.json.job.waiting_on, 'DNS change'); assert.equal(r.json.pushed, true);
  assert.match(a.git('log', '-1', '--format=%B'), /Event: edited/);
  r = a.run(['job', 'edit', id, '--status', 'blocked', '--waiting-on', 'x']);
  assert.equal(r.code, 1); assert.match(r.json.error, /cannot go from waiting to blocked/);
  r = a.run(['job', 'edit', id, '--status', 'done']);
  assert.equal(r.code, 1); assert.match(r.json.fix, /job done/);
  r = a.run(['job', 'edit', id, '--status', 'in-progress']);
  ok(r); assert.equal(r.json.job.waiting_on, 'none');
  // Waiting on a person (the owner) is different: only their answer moves it on.
  ok(a.run(['job', 'edit', id, '--status', 'waiting', '--waiting-on', 'owner']));
  r = a.run(['job', 'edit', id, '--status', 'in-progress']);
  assert.equal(r.code, 1); assert.match(r.json.error, /only their answer moves it on/);
  r = b.run(['job', 'edit', id, '--next', 'mine now']);
  assert.equal(r.code, 1); assert.match(r.json.error, /held by alpha@m1/);
  r = a.run(['job', 'edit', id, '--no-review']);
  assert.equal(r.code, 1); assert.match(r.json.error, /Only owner/);
  w.cleanup();
});

test('edit --goal replaces the Goal section; --title and --project move and rename', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const id = newJob(a, 'Goal job');
  ok(a.run(['job', 'edit', id, '--goal', 'First goal']));
  let r = a.run(['job', 'edit', id, '--goal', 'Better goal', '--title', 'Renamed', '--priority', '1']);
  ok(r);
  const text = a.read(r.json.path);
  assert.match(text, /## Goal\n\nBetter goal\n\n## Done means/); assert.doesNotMatch(text, /First goal/);
  assert.match(text, /^title: Renamed$/m); assert.match(text, new RegExp(`^# ${id}, Renamed$`, 'm'));
  r = a.run(['job', 'edit', id, '--project', 'site']);
  ok(r); assert.match(r.json.path, /^projects\/site\/jobs\//);
  assert.equal(a.git('status', '--porcelain'), '');
  w.cleanup();
});

test('done moves the file to jobs/done and frees the claim', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const id = newJob(a, 'Finish me', '--start');
  let r = a.run(['job', 'done', id, 'Shipped']);
  assert.equal(r.code, 1); assert.match(r.json.error, /no checkpoint/);
  checkpoint(a, id, 'did the work');
  r = a.run(['job', 'done', id, 'Shipped']);
  ok(r); assert.equal(r.json.status, 'done'); assert.match(r.json.path, /^areas\/development\/jobs\/done\//);
  const text = a.read(r.json.path);
  assert.match(text, /^claimed_by: none$/m); assert.match(text, /alpha@m1 \(done\): Shipped/);
  assert.equal(fs.existsSync(path.join(a.env.SOLOS_STATE, 'claims', 'test', `${id}.json`)), false);
  assert.match(a.git('log', '-1', '--format=%B'), /Event: done/);
  w.cleanup();
});

test('done is refused while a child job is open', () => {
  const w = world(); const o = w.machine('owner@m0');
  const parent = newJob(o, 'Parent');
  const child = newJob(o, 'Child', '--parent', parent);
  let r = o.run(['job', 'done', parent, 'All set']);
  assert.equal(r.code, 1); assert.match(r.json.error, new RegExp(`open child jobs: ${child} \\(open\\)`));
  ok(o.run(['job', 'done', child, 'Child finished']));
  ok(o.run(['job', 'done', parent, 'All set']));
  w.cleanup();
});

test('review: done submits, the owner returns, then approves', () => {
  const w = world(); const a = w.machine('alpha@m1'); const o = w.machine('owner@m0');
  const id = newJob(a, 'Reviewed', '--start', '--review');
  checkpoint(a, id, 'first pass');
  let r = a.run(['job', 'done', id, 'Ready']);
  ok(r); assert.equal(r.json.status, 'review');
  assert.match(a.read(r.json.path), /^claimed_by: alpha@m1$/m);
  r = a.run(['job', 'approve', id]);
  assert.equal(r.code, 1); assert.match(r.json.error, /Only owner/);
  o.git('pull', '-q');
  r = o.run(['job', 'return', id, 'Fix the footer']);
  ok(r); assert.equal(r.json.status, 'in-progress'); assert.equal(r.json.holder, 'alpha@m1');
  let text = o.read(`areas/development/jobs/${path.basename(o.git('ls-files', `*/${id}-*.md`))}`);
  assert.match(text, /^next: Fix the footer$/m); assert.match(text, /owner@m0 \(returned\): Fix the footer/);
  assert.match(text, /^claim_session: handoff$/m, 'a returned job is reserved for its holder');
  a.git('pull', '-q');
  ok(a.run(['start', id]));
  checkpoint(a, id, 'fixed the footer');
  r = a.run(['job', 'done', id, 'Footer fixed']);
  ok(r); assert.equal(r.json.status, 'review');
  o.git('pull', '-q');
  r = o.run(['job', 'approve', id]);
  ok(r); assert.equal(r.json.status, 'done'); assert.match(r.json.path, /jobs\/done\//);
  assert.match(o.git('log', '-1', '--format=%B'), /Event: approved/);
  r = o.run(['job', 'edit', id, '--goal', 'Late change']);
  assert.equal(r.code, 1); assert.match(r.json.error, /finished jobs are not edited/);
  w.cleanup();
});

test('drop and reopen round trip moves the file back', () => {
  const w = world(); const a = w.machine('alpha@m1'); const o = w.machine('owner@m0');
  const id = newJob(a, 'Maybe later', '--start');
  const before = a.run(['job', 'show', id]).json.path;
  assert.equal(a.run(['job', 'drop', id]).code, 2);
  let r = a.run(['job', 'drop', id, 'Not needed']);
  ok(r); assert.match(r.json.path, /jobs\/dropped\//);
  r = a.run(['job', 'reopen', id, 'Needed after all']);
  assert.equal(r.code, 1);
  o.git('pull', '-q');
  r = o.run(['job', 'reopen', id, 'Needed after all']);
  ok(r); assert.equal(r.json.status, 'open'); assert.equal(r.json.path, before);
  const shown = o.run(['job', 'show', id]).json;
  assert.match(shown.body, /\(dropped\): Not needed/); assert.match(shown.body, /\(reopened\): Needed after all/);
  assert.equal(shown.job.claimed_by, 'none');
  w.cleanup();
});

test('jobs filters and sorts by priority then id', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const t1 = newJob(a, 'Low', '--priority', '3');
  const t2 = newJob(a, 'High', '--priority', '1');
  const t3 = newJob(a, 'Mid');
  const t4 = a.run(['job', 'new', '--area', 'marketing', 'Ads', '--priority', '1', '--start']).json.id;
  let r = a.run(['jobs']);
  ok(r); assert.deepEqual(r.json.jobs.map(j => j.id), [t2, t4, t3, t1]);
  assert.deepEqual(a.run(['jobs', '--area', 'marketing']).json.jobs.map(j => j.id), [t4]);
  assert.deepEqual(a.run(['jobs', '--mine']).json.jobs.map(j => j.id), [t4]);
  assert.deepEqual(a.run(['jobs', '--claimed']).json.jobs.map(j => j.id), [t4]);
  assert.deepEqual(a.run(['jobs', '--status', 'open']).json.jobs.map(j => j.id), [t2, t3, t1]);
  ok(a.run(['start', t1])); ok(a.run(['job', 'drop', t1, 'no']));
  assert.deepEqual(a.run(['jobs', '--open']).json.jobs.map(j => j.id), [t2, t4, t3]);
  assert.match(raw(a, ['jobs']).stdout, new RegExp(`${t4}\\s+in-progress\\s+p1\\s+marketing\\s+alpha@m1\\s+Ads`));
  w.cleanup();
});

test('who lists claimed jobs with holder, session and last checkpoint', () => {
  const w = world(); const a = w.machine('alpha@m1'); const b = w.machine('beta@m2');
  const id1 = newJob(a, 'One', '--start');
  newJob(a, 'Unclaimed');
  b.git('pull', '-q');
  const id3 = newJob(b, 'Three', '--start');
  checkpoint(b, id3, 'halfway');
  a.git('pull', '-q');
  const r = a.run(['who']);
  ok(r);
  assert.deepEqual(r.json.claims.map(c => [c.id, c.holder]), [[id1, 'alpha@m1'], [id3, 'beta@m2']]);
  assert.match(r.json.claims[1].last_checkpoint, /beta@m2: halfway/);
  assert.match(r.json.claims[0].session, /^[0-9a-f]{8}$/);
  w.cleanup();
});

test('bulletin shows created and claimed events, newest first, with filters', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const id = newJob(a, 'News');
  ok(a.run(['start', id]));
  a.run(['job', 'new', '--area', 'marketing', 'Other']);
  let r = a.run(['bulletin', '--area', 'development']);
  ok(r);
  assert.deepEqual(r.json.events.map(e => [e.event, e.job, e.executor]), [['claimed', id, 'alpha@m1'], ['created', id, 'alpha@m1']]);
  assert.equal(a.run(['bulletin']).json.events.length, 3);
  assert.equal(a.run(['bulletin', '--since', '2999-01-01']).json.events.length, 0);
  assert.match(raw(a, ['bulletin']).stdout, new RegExp(`created\\s+${id}\\s+alpha@m1\\s+Create ${id}: News`));
  w.cleanup();
});

test('context includes the job, rules, area README, parent and config rules, and nothing outside the space', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const parent = newJob(a, 'Big picture');
  ok(a.run(['job', 'edit', parent, '--goal', 'Launch the site']));
  const id = newJob(a, 'Small part', '--parent', parent);
  write(a.space, 'rules/style.md', 'SPACE-RULE: short sentences\n');
  write(a.space, 'areas/development/README.md', 'AREA-README: how we build\n');
  write(a.space, 'areas/marketing/README.md', 'OTHER-AREA\n');
  write(a.config, 'rules/owner.md', 'CONFIG-RULE: no weekend pushes\n');
  write(a.dir, 'solos-other/rules/secret.md', 'OTHER-SPACE\n');
  fs.symlinkSync(path.join(a.dir, 'solos-other/rules/secret.md'), path.join(a.space, 'rules/leak.md'));
  const r = raw(a, ['context', id]);
  ok(r);
  for (const s of [`==> areas/development/jobs/${id}-small-part.md <==`, '==> AGENTS.md <==', '==> rules/style.md <==', 'SPACE-RULE',
    '==> areas/development/README.md <==', 'AREA-README', `==> parent ${parent}`, 'Title: Big picture', 'Goal: Launch the site',
    '==> config:rules/owner.md <==', 'CONFIG-RULE']) assert.ok(r.stdout.includes(s), `missing ${s}\n${r.stdout}`);
  assert.doesNotMatch(r.stdout, /OTHER-SPACE|OTHER-AREA|leak\.md/);
  w.cleanup();
});

test('run executes an area script with its args and passes its exit code', () => {
  const w = world(); const a = w.machine('alpha@m1');
  write(a.space, 'areas/development/scripts/hello.mjs', "console.log('hello', process.argv.slice(2).join(','), process.cwd());\nprocess.exit(3);\n");
  write(a.space, 'areas/development/scripts/ok.sh', 'echo "sh $1"\n');
  let r = raw(a, ['run', 'development/hello', 'x', '--flag', 'y']);
  assert.equal(r.code, 3); assert.match(r.stdout, /^hello x,--flag,y /); assert.ok(r.stdout.trim().endsWith(fs.realpathSync(a.space)), r.stdout);
  r = raw(a, ['run', 'development/ok', 'there']);
  assert.equal(r.code, 0); assert.equal(r.stdout, 'sh there\n');
  write(a.space, 'areas/development/scripts/ok.py', 'print(1)\n');
  r = raw(a, ['run', 'development/ok']);
  assert.equal(r.code, 1); assert.match(r.stderr, /ambiguous/);
  r = raw(a, ['run', 'development/missing']);
  assert.equal(r.code, 1); assert.match(r.stderr, /No script/);
  w.cleanup();
});
