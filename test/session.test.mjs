import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world } from './helpers.mjs';

// A world with one job claimed by alpha@m1. Returns the world, the machine and the job id.
function claimed(opts) {
  const w = world(opts); const a = w.machine('alpha@m1');
  const id = a.run(['job', 'new', '--area', 'development', 'Session job']).json.id;
  const s = a.run(['start', id]); assert.equal(s.code, 0, s.stderr);
  return { w, a, id };
}
const pull = m => m.git('pull', '-q', '--rebase');
function findPath(m, id) {
  const dir = path.join(m.space, 'areas', 'development', 'jobs');
  return path.relative(m.space, path.join(dir, fs.readdirSync(dir).find(f => f.startsWith(id + '-'))));
}
const field = (m, id, k) => m.read(findPath(m, id)).match(new RegExp(`^${k}: (.*)$`, 'm'))[1];

test('checkpoint by the holder; a non-holder is refused with the holder and solos who', () => {
  const { w, a, id } = claimed(); const b = w.machine('beta@m2');
  const r = a.run(['checkpoint', id, 'Wired the form', '--next', 'Add the check']);
  assert.equal(r.code, 0, r.stderr); assert.equal(r.json.pushed, true);
  assert.match(a.read(findPath(a, id)), /^- 2026-12-05 \d\d:\d\d alpha@m1: Wired the form$/m);
  assert.equal(field(a, id, 'next'), 'Add the check');
  assert.match(a.git('log', '-1', '--format=%B'), /Event: checkpoint/);
  const rb = b.run(['checkpoint', id, 'Not mine']);
  assert.equal(rb.code, 1); assert.match(rb.json.error, /held by alpha@m1/); assert.match(rb.json.fix, /solos who/);
  w.cleanup();
});

test('checkpoint offline queues the commit; sync pushes it', () => {
  const { w, a, id } = claimed();
  const url = a.git('remote', 'get-url', 'origin');
  a.git('remote', 'set-url', 'origin', '/nonexistent/remote.git');
  const r = a.run(['checkpoint', id, 'Offline work']);
  assert.equal(r.code, 0, r.stderr); assert.equal(r.json.pushed, false); assert.match(r.json.next.join(' '), /solos sync/);
  assert.equal(a.run(['sync']).code, 4);
  a.git('remote', 'set-url', 'origin', url);
  const s = a.run(['sync']);
  assert.equal(s.code, 0, s.stderr); assert.equal(s.json.pushed, 1);
  assert.equal(a.run(['sync']).json.pushed, 0);
  const b = w.machine('beta@m2');
  assert.match(b.read(findPath(b, id)), /alpha@m1: Offline work/);
  w.cleanup();
});

test('note by anyone queues offline and changes neither status nor claim', () => {
  const { w, id } = claimed(); const b = w.machine('beta@m2');
  const r = b.run(['note', id, 'Mind the cache']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(b.read(findPath(b, id)), /beta@m2 \(note\): Mind the cache/);
  assert.equal(field(b, id, 'claimed_by'), 'alpha@m1'); assert.equal(field(b, id, 'status'), 'in-progress');
  w.cleanup();
});

test('ask, then the owner answers from a stale checkout, then resume shows it in progress with the answer', () => {
  const w = world(); const o = w.machine('owner'); const a = w.machine('alpha@m1');
  const id = a.run(['job', 'new', '--area', 'development', 'Session job', '--start']).json.id;
  const q = a.run(['ask', id, 'Which provider?']);
  assert.equal(q.code, 0, q.stderr);
  assert.equal(field(a, id, 'status'), 'waiting'); assert.equal(field(a, id, 'waiting_on'), 'owner');
  assert.equal(field(a, id, 'next'), 'Answer: Which provider?'); assert.equal(field(a, id, 'claimed_by'), 'alpha@m1');
  const bad = a.run(['job', 'answer', id, 'Myself']);
  assert.equal(bad.code, 1); assert.match(bad.json.error, /Only owner/);
  const ans = o.run(['job', 'answer', id, 'Use the first one']);
  assert.equal(ans.code, 0, ans.stderr); assert.equal(ans.json.status, 'in-progress');
  const r = a.run(['resume', id]);
  assert.equal(r.code, 0, r.stderr); assert.equal(r.json.status, 'in-progress');
  assert.match(r.json.since_claim.join('\n'), /owner \(answer\): Use the first one/);
  w.cleanup();
});

test('resume returns an answered waiting job to in-progress, re-creates a lost claim record, lists changed files', () => {
  const { w, a, id } = claimed(); const o = w.machine('owner');
  a.run(['ask', id, 'Which colour?']);
  // An answer appended without the status change (for example by hand), and work committed for the job.
  pull(o);
  const f = findPath(o, id);
  fs.appendFileSync(path.join(o.space, f), '- 2026-12-05 12:00 owner (answer): Blue\n');
  fs.writeFileSync(path.join(o.space, 'site.css'), 'body{}\n');
  o.git('add', '-A'); o.git('commit', '-q', '-m', `Work\n\nJob: ${id}\n`); o.git('push', '-q');
  fs.rmSync(path.join(a.dir, 'state'), { recursive: true });
  const r = a.run(['resume']);
  assert.equal(r.code, 2, 'no local record, so the id cannot be left out');
  const r2 = a.run(['resume', id]);
  assert.equal(r2.code, 0, r2.stderr); assert.equal(r2.json.resumed, true); assert.equal(r2.json.status, 'in-progress');
  assert.deepEqual(r2.json.files, ['site.css']);
  assert.equal(field(a, id, 'waiting_on'), 'none');
  assert.equal(a.run(['resume']).code, 0, 'the local record is back');
  const b = w.machine('beta@m2');
  assert.match(b.run(['resume', id]).json.error, /claimed by alpha@m1/);
  w.cleanup();
});

test('end is refused without a checkpoint and allowed after one', () => {
  const { w, a, id } = claimed();
  const r = a.run(['end', id]);
  assert.equal(r.code, 1); assert.match(r.json.fix, /solos checkpoint/);
  a.run(['checkpoint', id, 'Stopping here']);
  const e = a.run(['end', id]);
  assert.equal(e.code, 0, e.stderr); assert.equal(e.json.status, 'open');
  assert.equal(field(a, id, 'claimed_by'), 'none');
  assert.equal(fs.existsSync(path.join(a.dir, 'state', 'claims', 'test', `${id}.json`)), false);
  w.cleanup();
});

test('next picks by priority, then age, then id, and respects executors.json', () => {
  const w = world(); const a = w.machine('alpha@m1'); const g = w.machine('gamma@m3');
  const mk = (area, title, p) => a.run(['job', 'new', '--area', area, title, '--priority', p]).json.id;
  const low = mk('development', 'Low', '3'); const fin = mk('finance', 'Books', '1');
  const mkt1 = mk('marketing', 'Post one', '2'); const mkt2 = mk('marketing', 'Post two', '2');
  assert.equal(a.run(['next']).json.id, fin);
  const gn = g.run(['next']);
  assert.equal(gn.code, 0, gn.stderr); assert.equal(gn.json.id, mkt1, 'gamma may only claim marketing');
  assert.equal(g.run(['next']).json.id, mkt2);
  const none = g.run(['next']);
  assert.equal(none.code, 0); assert.equal(none.json.id, null);  assert.equal(a.run(['next', '--area', 'development']).json.id, low);
  w.cleanup();
});

test('handoff reserves the job; the target starts it and a third machine cannot', () => {
  const { w, a, id } = claimed(); const b = w.machine('beta@m2'); const g = w.machine('gamma@m3');
  const bad = a.run(['handoff', id, '--to', 'gamma@m3', 'Halfway']);
  assert.equal(bad.code, 1); assert.match(bad.json.error, /may not claim development/);
  const h = a.run(['handoff', id, '--to', 'beta@m2', 'Halfway there']);
  assert.equal(h.code, 0, h.stderr);
  assert.equal(field(a, id, 'claim_session'), 'handoff');
  assert.match(a.read(findPath(a, id)), /alpha@m1 \(handoff to beta@m2\): Halfway there/);
  assert.equal(a.run(['checkpoint', id, 'x']).code, 1);
  const s = b.run(['start', id]);
  assert.equal(s.code, 0, s.stderr); assert.equal(s.json.job.claimed_by, 'beta@m2'); assert.notEqual(s.json.session, 'handoff');
  const third = w.machine('alpha@m9');
  assert.equal(g.run(['start', id]).code, 1);
  assert.match(third.run(['start', id]).json.error, /claimed by beta@m2/);
  w.cleanup();
});

test('take: the owner moves the claim; a non-owner is refused', () => {
  const { w, a, id } = claimed(); const b = w.machine('beta@m2'); const o = w.machine('owner');
  const r = b.run(['job', 'take', id, 'Stuck']);
  assert.equal(r.code, 1); assert.match(r.json.error, /Only owner/);
  const t = o.run(['job', 'take', id, 'Needs a decision']);
  assert.equal(t.code, 0, t.stderr); assert.equal(t.json.from, 'alpha@m1'); assert.equal(t.json.claimed_by, 'owner');
  assert.match(o.read(findPath(o, id)), /owner \(taken\): by the owner, from alpha@m1: Needs a decision/);
  assert.equal(o.run(['checkpoint', 'Decided']).code, 0, 'the owner holds it locally now');
  const t2 = o.run(['job', 'take', id, 'Your turn', '--to', 'beta@m2']);
  assert.equal(t2.code, 0, t2.stderr);
  assert.equal(b.run(['start', id]).code, 0);
  pull(a); assert.equal(a.run(['checkpoint', 'Mine?']).code, 2, 'stale local record is dropped');
  w.cleanup();
});

test('the id may be left out with exactly one local claim, not with several', () => {
  const { w, a, id } = claimed();
  const r = a.run(['checkpoint', 'No id given', '--next', 'More']);
  assert.equal(r.code, 0, r.stderr); assert.equal(r.json.id, id);
  assert.equal(a.run(['checkpoint', 'Two words']).json.id, id);
  const id2 = a.run(['job', 'new', '--area', 'marketing', 'Second', '--start']).json.id;
  const several = a.run(['end']);
  assert.equal(several.code, 2); assert.match(several.json.error, new RegExp(`${id}, ${id2}`));
  w.cleanup();
});

test('job done and end refuse while the agent has uncommitted work', () => {
  const { w, a, id } = claimed();
  fs.mkdirSync(path.join(a.space, 'drafts'), { recursive: true });
  fs.writeFileSync(path.join(a.space, 'drafts', 'page.html'), '<p>hi</p>\n');
  assert.equal(a.run(['checkpoint', id, 'Drafted the page']).code, 0);
  let r = a.run(['job', 'done', id, 'Drafted']);
  assert.equal(r.code, 1); assert.match(r.json.error, /Uncommitted work in test: drafts\/page.html/); assert.match(r.json.fix, new RegExp(`Job: ${id}`));
  r = a.run(['end', id]);
  assert.equal(r.code, 1); assert.match(r.json.error, /Uncommitted work/);
  a.git('add', 'drafts/page.html'); a.git('commit', '-q', '-m', `Add the page\n\nJob: ${id}`);
  r = a.run(['job', 'done', id, 'Drafted']);
  assert.equal(r.code, 0, r.stdout);
  assert.match(a.git('log', 'origin/main', '--format=%s', '-3'), /Add the page/, 'the work commit was pushed with the status change');
  w.cleanup();
});

test('a worker job reports to the orchestrator holding its parent; inbox and For: show who acts', () => {
  const w = world(); const o = w.machine('owner'); const a = w.machine('alpha@m1'); const b = w.machine('beta@m2'); const g = w.machine('gamma@m3');
  const ok = r => { assert.equal(r.code, 0, r.stdout + (r.stderr || '')); return r.json; };
  const parent = ok(o.run(['job', 'new', '--area', 'development', 'Big job'])).id;
  ok(a.run(['start', parent]));
  const child = ok(a.run(['job', 'new', '--area', 'development', '--parent', parent, '--review', 'Worker part'])).id;
  ok(b.run(['start', child]));
  const q = ok(b.run(['ask', child, 'Blue or green?']));
  assert.equal(q.waiting_on, 'alpha@m1');
  assert.match(b.git('log', '-1', '--format=%B'), /^For: alpha@m1$/m);
  const inbox = ok(a.run(['inbox']));
  assert.deepEqual(inbox.items.map(i => [i.kind, i.id]), [['question', child]]);
  assert.deepEqual(ok(o.run(['inbox'])).items, [], 'the owner is not asked; the orchestrator is');
  assert.equal(g.run(['job', 'answer', child, 'Red']).code, 1, 'an unrelated executor cannot answer');
  ok(a.run(['job', 'answer', child, 'Green', '--no-start']));
  b.git('fetch', '-q');
  assert.match(b.git('log', 'origin/main', '-1', '--format=%B'), /^For: beta@m2$/m);
  assert.deepEqual(ok(b.run(['inbox'])).items.map(i => i.kind), ['start']);
  ok(b.run(['resume', child])); ok(b.run(['checkpoint', child, 'Painted green'])); ok(b.run(['job', 'done', child, 'Green done']));
  assert.deepEqual(ok(a.run(['inbox'])).items.map(i => [i.kind, i.id]), [['review', child]]);
  ok(a.run(['job', 'approve', child]));
  const done = o.run(['job', 'show', child]);
  assert.match(fs.readFileSync(path.join(o.space, done.json.path), 'utf8'), /alpha@m1 \(answer\): Green[\s\S]*alpha@m1 \(approved\)/, 'the orchestrator\'s decisions stay in the job history');
  // Without an orchestrator, questions still go to the owner.
  const solo = ok(b.run(['job', 'new', '--area', 'development', 'Solo', '--start'])).id;
  assert.equal(ok(b.run(['ask', solo, 'Owner?'])).waiting_on, 'owner');
  assert.deepEqual(ok(o.run(['inbox'])).items.map(i => i.id), [solo]);
  w.cleanup();
});

test('inbox lists held jobs apart from items; start says whether it claimed or took up a reservation', () => {
  const w = world(); const o = w.machine('owner'); const a = w.machine('alpha@m1');
  const ok = r => { assert.equal(r.code, 0, r.stdout + (r.stderr || '')); return r.json; };
  const id = ok(o.run(['job', 'new', '--area', 'development', 'Held job'])).id;
  const s = ok(a.run(['start', id]));
  assert.equal(s.claim, 'new');
  const inbox = ok(a.run(['inbox']));
  assert.deepEqual(inbox.items, [], 'a held job is not waiting on anyone, so a wake hook keyed on items stays quiet');
  assert.deepEqual(inbox.holding.map(h => [h.id, h.act]), [[id, `solos resume ${id}`]]);
  ok(a.run(['ask', id, 'Which way?']));
  assert.deepEqual(ok(a.run(['inbox'])).holding, [], 'a released (reserved) job is not held');
  assert.equal(ok(o.run(['job', 'answer', id, 'Left', '--no-start'])).reserved_for, 'alpha@m1');
  assert.equal(ok(a.run(['start', id])).claim, 'reservation');
  w.cleanup();
});

test('offline, a job not in the local copy says the remote cannot be reached', () => {
  const w = world(); const o = w.machine('owner'); const a = w.machine('alpha@m1');
  a.git('remote', 'set-url', 'origin', '/nonexistent/remote.git');
  const r = a.run(['note', 'T999', 'Hello']);
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + (r.stderr || ''), /as of your last pull, and GitHub cannot be reached/);
  void o; w.cleanup();
});

test('job work gives review to a job for an executor with no launch entry; the owner\'s inbox lists relayed answers once', () => {
  const w = world(); const o = w.machine('owner'); const a = w.machine('alpha@m1');
  const ok = r => { assert.equal(r.code, 0, r.stdout + (r.stderr || '')); return r.json; };
  const ex = JSON.parse(fs.readFileSync(path.join(o.space, 'executors.json'), 'utf8'));
  for (const e of Object.values(ex.executors)) { delete e.interactive; delete e.headless; }
  fs.writeFileSync(path.join(o.space, 'executors.json'), JSON.stringify(ex, null, 2) + '\n');
  const sj = JSON.parse(fs.readFileSync(path.join(o.space, 'space.json'), 'utf8')); sj.relays = ['alpha@m1'];
  fs.writeFileSync(path.join(o.space, 'space.json'), JSON.stringify(sj, null, 2) + '\n');
  o.git('add', '-A'); o.git('commit', '-q', '-m', 'Set up'); o.git('push', '-q');
  const id = ok(o.run(['job', 'new', '--area', 'development', 'Unwatched'])).id;
  assert.equal(ok(o.run(['job', 'work', id, '--by', 'alpha@m1'])).review, 'owner');
  a.git('pull', '-q');
  ok(a.run(['start', id])); ok(a.run(['ask', id, 'Which?']));
  ok(a.run(['job', 'answer', id, 'This one', '--relayed-from', 'owner']));
  const first = ok(o.run(['inbox']));
  assert.deepEqual(first.relayed.map(r => [r.id, r.by]), [[id, 'alpha@m1']]);
  assert.match(first.relayed[0].text, /This one/);
  assert.deepEqual(ok(o.run(['inbox'])).relayed, [], 'shown once, then counted as seen');
  ok(a.run(['start', id])); ok(a.run(['checkpoint', id, 'Did it']));
  assert.equal(ok(a.run(['job', 'done', id, 'Done'])).status, 'review');
  w.cleanup();
});
