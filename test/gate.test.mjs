// The check gate: a failing check stops an executor's `job done` (spec: "Proof"), and a job's Never section.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world, CLI } from './helpers.mjs';
import { checkResult } from './check-result.mjs';
import { checkpoint } from './helpers-b.mjs';
import { gateFailures } from '../cli/lib/proof.mjs';

const ok = r => { assert.equal(r.code, 0, (r.stderr || '') + (r.stdout || '')); return r.json; };
// An executor with a started job whose check is `cmd`, and one checkpoint, ready for job done.
function started(cmd, extra = []) {
  const w = world(); const a = w.machine('alpha@m1'); const o = w.machine('owner@m0');
  const id = ok(a.run(['job', 'new', '--area', 'development', 'Gated', '--start', '--check', cmd, ...extra])).id;
  checkpoint(a, id, 'did the work');
  return { w, a, o, id };
}
const jobPath = (m, id) => ok(m.run(['job', 'show', id])).path;
const events = (m, id) => m.git('log', '--format=%B%x1e').split('\x1e').map(s => s.trim()).filter(s => s.includes(`Job: ${id}\n`));
const trailer = (msg, k) => (msg.match(new RegExp(`^${k}: (.+)$`, 'm')) || [])[1];
const lastEvent = (m, id) => events(m, id)[0];

test('a failing check stops the job: it stays in progress, held, with its proof, and the failure is pushed', () => {
  const { w, a, id } = started('echo nope; exit 1');
  const r = a.run(['job', 'done', id, 'Finished']);
  assert.equal(r.code, 1);
  assert.match(r.json.error, /check on T\d+ failed \(exit 1\): echo nope; exit 1/);
  assert.match(r.json.fix, /Fix the work, commit it, then run solos job done T\d+ "<outcome>" again/);
  assert.equal(r.json.round, 1); assert.equal(r.json.escalated, false);
  const j = ok(a.run(['job', 'show', id])).job;
  assert.equal(j.status, 'in-progress'); assert.equal(j.claimed_by, 'alpha@m1'); assert.equal(j.waiting_on, 'none');
  const text = a.read(jobPath(a, id));
  assert.match(text, /^## Proof\n\nexit: 1\ncommand: echo nope; exit 1/m);
  assert.match(text, /alpha@m1 \(gate\): check failed \(exit 1\), failure 1 of 3/);
  assert.doesNotMatch(text, /\(done\)/);
  assert.match(a.git('status', '--porcelain'), /^$/);
  assert.equal(a.git('rev-parse', 'HEAD'), a.git('rev-parse', 'origin/main')); // pushed
  assert.equal(trailer(lastEvent(a, id), 'Event'), 'gate-failed');
  assert.equal(trailer(lastEvent(a, id), 'For'), undefined);
  w.cleanup();
});

test('the third failure in a row goes to the owner, who is told in the inbox; the agent is told to stop', () => {
  const { w, a, id } = started('exit 1');
  const first = a.run(['job', 'done', id, 'x']); const second = a.run(['job', 'done', id, 'x']);
  for (const [r, n] of [[first, 1], [second, 2]]) {
    assert.equal(r.code, 1); assert.equal(r.json.round, n); assert.equal(r.json.escalated, false);
    assert.equal(ok(a.run(['job', 'show', id])).job.status, 'in-progress');
  }
  const third = a.run(['job', 'done', id, 'x']);
  assert.equal(third.code, 1); assert.equal(third.json.escalated, true); assert.equal(third.json.waiting_on, 'owner');
  assert.match(third.json.error, /failure 3 of 3; T\d+ is waiting on owner/);
  assert.match(third.json.fix, /Stop here: do not wait or poll/);
  const j = ok(a.run(['job', 'show', id])).job;
  assert.equal(j.status, 'waiting'); assert.equal(j.waiting_on, 'owner');
  assert.equal(j.claimed_by, 'alpha@m1'); assert.equal(j.claim_session, 'handoff');
  assert.equal(trailer(lastEvent(a, id), 'Event'), 'escalated');
  assert.equal(trailer(lastEvent(a, id), 'For'), 'owner');
  assert.equal((a.read(jobPath(a, id)).match(/\(gate\)/g) || []).length, 3);
  const inbox = ok(a.run(['inbox', '--for', 'owner']));
  assert.ok(inbox.items.some(i => i.id === id), JSON.stringify(inbox.items));
  // The job is parked: a fourth job done is refused for another reason, and adds no failure.
  const fourth = a.run(['job', 'done', id, 'x']);
  assert.equal(fourth.code, 1); assert.match(fourth.json.error, /waiting on owner|only their answer/);
  w.cleanup();
});

test('the count starts again after the owner answers, and after the owner returns a job', () => {
  const { w, a, o, id } = started('exit 1');
  for (let i = 0; i < 3; i++) a.run(['job', 'done', id, 'x']);
  assert.equal(ok(a.run(['job', 'show', id])).job.status, 'waiting');
  o.git('pull', '-q', '--rebase');
  ok(o.run(['job', 'answer', id, 'Loosen the check', '--no-start']));
  a.git('pull', '-q', '--rebase');
  assert.equal(ok(a.run(['job', 'show', id])).job.status, 'in-progress');
  const again = a.run(['job', 'done', id, 'x']);
  assert.equal(again.json.round, 1, 'the first failure after an answer is failure 1'); assert.equal(again.json.escalated, false);
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 2);
  assert.equal(a.run(['job', 'done', id, 'x']).json.escalated, true);
  // Without an answer, a supervisor who just moves the job on gets it straight back on the next failure.
  o.git('pull', '-q', '--rebase');
  ok(o.run(['job', 'edit', id, '--status', 'in-progress']));
  a.git('pull', '-q', '--rebase');
  assert.equal(a.run(['job', 'done', id, 'x']).json.escalated, true);

  // Return: a review job whose check fails is stopped the same way, and a return starts the count again.
  // It fails twice first, so two failures are on the job when it is returned.
  const rid = ok(a.run(['job', 'new', '--area', 'development', 'Reviewed', '--start', '--review', '--check', 'exit 1'])).id;
  checkpoint(a, rid, 'work');
  assert.equal(a.run(['job', 'done', rid, 'x']).json.round, 1);
  assert.equal(a.run(['job', 'done', rid, 'x']).json.round, 2);
  o.git('pull', '-q', '--rebase');
  ok(o.run(['job', 'edit', rid, '--check', 'true']));
  a.git('pull', '-q', '--rebase');
  assert.equal(ok(a.run(['job', 'done', rid, 'x'])).status, 'review');
  o.git('pull', '-q', '--rebase');
  ok(o.run(['job', 'edit', rid, '--check', 'exit 1']));
  ok(o.run(['job', 'return', rid, 'Fix it', '--no-start']));
  a.git('pull', '-q', '--rebase');
  ok(a.run(['start', rid]));
  checkpoint(a, rid, 'more work');
  assert.equal(a.run(['job', 'done', rid, 'x']).json.round, 1);
  assert.equal(a.run(['job', 'done', rid, 'x']).json.round, 2);
  assert.equal(a.run(['job', 'done', rid, 'x']).json.escalated, true);
  w.cleanup();
});

test('gateFailures counts only anchored gate lines since a restart by the supervisor or the owner', () => {
  const g = (k, t) => `- 2026-12-05 10:00 alpha@m1 (${k}): ${t}`;
  assert.equal(gateFailures(''), 0);
  assert.equal(gateFailures([g('gate', 'check failed'), g('gate', 'check failed')].join('\n')), 2);
  assert.equal(gateFailures([g('gate', 'check failed'), g('gate', 'check failed'), g('gate', 'escalated: x')].join('\n')), 3);
  // The rule (spec: "The gate"): the count restarts only on an answer, return or reopen written by the job's
  // supervisor or by the owner, either directly or through a listed relay speaking for the owner.
  const by = (who, k, t = 'x') => `- 2026-12-05 10:00 ${who} (${k}): ${t}`;
  const opts = { isOwner: n => n === 'owner@m0' || n === 'owner', isRelay: n => n === 'relay@m3', supervisor: 'sup@m4' };
  const after = l => gateFailures([g('gate', 'a'), g('gate', 'b'), l, g('gate', 'c')].join('\n'), opts);
  for (const k of ['answer', 'returned', 'reopened']) {
    assert.equal(after(by('owner@m0', k)), 1, `${k} by the owner`);
    assert.equal(after(by('sup@m4', k)), 1, `${k} by the supervisor`);
    assert.equal(after(g(k, 'x')), 3, `${k} by the holder`);
    assert.equal(after(by('beta@m2', k)), 3, `${k} by a colleague`);
  }
  // A listed relay speaking for the owner restarts it; a relay speaking for itself, or anyone else saying they relay, does not.
  assert.equal(after(by('relay@m3', 'answer', 'relayed from owner: go')), 1);
  assert.equal(after(by('relay@m3', 'answer', 'go')), 3);
  assert.equal(after(by('relay@m3', 'answer', 'relayed from beta@m2: go')), 3);
  assert.equal(after(g('answer', 'relayed from owner: go')), 3, 'Failed by 1b: the holder, not a relay');
  assert.equal(after(by('beta@m2', 'answer', 'relayed from owner: go')), 3, 'Failed by 1a: a colleague, not a relay');
  // Writing on the job does not matter any more, for anyone: the owner and the supervisor restart it, others never.
  const cp = (who, t) => `- 2026-12-05 10:00 ${who}: ${t}`;
  assert.equal(gateFailures([g('gate', 'a'), cp('owner@m0', 'looked'), g('gate', 'b'), by('owner@m0', 'answer', 'go')].join('\n'), opts), 0);
  assert.equal(gateFailures([g('gate', 'a'), by('beta@m2', 'handoff to alpha@m1'), by('beta@m2', 'answer', 'self')].join('\n'), opts), 1);
  // A checkpoint, a note or a proof line that merely contains the words is not a failure.
  assert.equal(gateFailures([g('note', '(gate): check failed'), '- 2026-12-05 10:00 alpha@m1: (gate): x', '  - 2026-12-05 10:00 a (gate): x'].join('\n')), 0);
});

test('a handoff between failures: the count follows the job, not the holder', () => {
  const { w, a, o, id } = started('exit 1');
  const b = w.machine('beta@m2');
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 1);
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 2);
  ok(a.run(['handoff', id, '--to', 'beta@m2', 'carry on']));
  b.git('pull', '-q', '--rebase');
  ok(b.run(['start', id]));
  checkpoint(b, id, 'my work');
  const r = b.run(['job', 'done', id, 'x']);
  assert.equal(r.json.escalated, true, JSON.stringify(r.json));
  assert.equal(r.json.round, 3);
  w.cleanup();
});

test('a timeout is a failed gate, not a pass', () => {
  const { w, a, id } = started('sleep 30');
  const r = a.run(['job', 'done', id, 'x'], { env: { SOLOS_CHECK_TIMEOUT: '1' } });
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.check, { command: 'sleep 30', exit: 124, timed_out: true });
  assert.match(r.json.error, /timed out/);
  assert.equal(ok(a.run(['job', 'show', id])).job.status, 'in-progress');
  assert.match(a.read(jobPath(a, id)), /^timed_out: true$/m);
  w.cleanup();
});

test('a passing check, no check and an older job file finish as before', () => {
  const { w, a, o, id } = started('echo fine');
  const r = ok(a.run(['job', 'done', id, 'Finished']));
  assert.equal(r.status, 'done'); assert.deepEqual(r.check, { command: 'echo fine', exit: 0, timed_out: false });
  assert.match(a.read(r.path), /^## Proof\n\nexit: 0\n/m);
  assert.doesNotMatch(a.read(r.path), /\(gate\)/);
  const two = ok(a.run(['job', 'new', '--area', 'development', 'Reviewed', '--start', '--review', '--check', 'true'])).id;
  checkpoint(a, two, 'work');
  assert.equal(ok(a.run(['job', 'done', two, 'x'])).status, 'review');
  // No check at all, and a file in the format before `check` and `## Never` existed.
  const three = ok(a.run(['job', 'new', '--area', 'development', 'Plain', '--start', '--check', 'none'])).id;
  const four = ok(a.run(['job', 'new', '--area', 'development', 'Older', '--start'])).id;
  const rel = jobPath(a, four);
  fs.writeFileSync(path.join(a.space, rel), a.read(rel).replace('check: none\n', ''));
  assert.doesNotMatch(a.read(rel), /^check:|## Never/m);
  a.git('add', '-A'); a.git('commit', '-q', '-m', 'Edit by hand'); // not a solos event; the test world has no hooks
  for (const j of [three, four]) { checkpoint(a, j, 'work'); const d = ok(a.run(['job', 'done', j, 'Finished'])); assert.equal(d.status, 'done'); assert.equal(d.check, null); assert.doesNotMatch(a.read(d.path), /^## Proof$|\(gate\)/m); }
  w.cleanup();
});

test('the owner is not stopped by a failing check: the job finishes, the failed proof is saved, the output says so', () => {
  const w = world(); const o = w.machine('owner@m0');
  const id = ok(o.run(['job', 'new', '--area', 'development', 'Owner job', '--check', 'echo bad; exit 3'])).id;
  const r = ok(o.run(['job', 'done', id, 'Done anyway']));
  assert.equal(r.status, 'done'); assert.deepEqual(r.check, { command: 'echo bad; exit 3', exit: 3, timed_out: false });
  const text = o.read(r.path);
  assert.match(text, /^exit: 3$/m); assert.doesNotMatch(text, /\(gate\)/);
  const human = o.run(['job', 'new', '--area', 'development', 'Again', '--check', 'exit 1']).json.id;
  // Without --json, which o.run adds: the person reading the terminal is told the check failed and the job went on.
  const raw = execFileSync(process.execPath, [CLI, 'job', 'done', human, 'x'], { cwd: o.space, env: o.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(raw, /Check: exit 1 \(exit 1\)/);
  assert.match(raw, /The check failed\. owner is not stopped by it, so the job went on; the failed proof is saved\./);
  assert.match(raw, /Done: /);
  w.cleanup();
});

test('a failing check that prints nothing still stops, and a secret it prints is not in the message or the proof', () => {
  const token = 'ghp_' + 'A'.repeat(36);
  const quiet = started('exit 7');
  const q = quiet.a.run(['job', 'done', quiet.id, 'x']);
  assert.equal(q.code, 1); assert.equal(q.json.check.exit, 7);
  assert.doesNotMatch(quiet.a.read(jobPath(quiet.a, quiet.id)), /^stdout:|^stderr:/m);
  quiet.w.cleanup();
  const s = started(`node -e "console.log('ghp_' + 'A'.repeat(36)); process.exit(1)"`);
  const r = s.a.run(['job', 'done', s.id, 'x']);
  assert.equal(r.code, 1);
  assert.equal(JSON.stringify(r.json).includes(token), false); assert.equal(r.stderr.includes(token), false);
  const text = s.a.read(jobPath(s.a, s.id));
  assert.equal(text.includes(token), false); assert.match(text, /stdout:\n  \[redacted\]/);
  assert.equal(events(s.a, s.id).join('').includes(token), false);
  s.w.cleanup();
});

test('a job reopened after done starts a fresh count', () => {
  const { w, a, o, id } = started('exit 1');
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 1);
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 2);
  o.git('pull', '-q', '--rebase');
  ok(o.run(['job', 'edit', id, '--check', 'exit 0']));
  a.git('pull', '-q', '--rebase');
  ok(a.run(['job', 'done', id, 'Finished']));
  o.git('pull', '-q', '--rebase');
  ok(o.run(['job', 'reopen', id, 'Again']));
  ok(o.run(['job', 'edit', id, '--check', 'exit 1']));
  a.git('pull', '-q', '--rebase');
  ok(a.run(['start', id])); checkpoint(a, id, 'redo');
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 1);
  w.cleanup();
});

test('a child job escalates to the holder of its parent', () => {
  const w = world(); const a = w.machine('alpha@m1'); const b = w.machine('beta@m2');
  const parent = ok(a.run(['job', 'new', '--area', 'development', 'Parent', '--start'])).id;
  b.git('pull', '-q', '--rebase');
  const child = ok(b.run(['job', 'new', '--area', 'development', 'Child', '--parent', parent, '--start', '--check', 'exit 1'])).id;
  checkpoint(b, child, 'work');
  for (let i = 0; i < 2; i++) b.run(['job', 'done', child, 'x']);
  const r = b.run(['job', 'done', child, 'x']);
  assert.equal(r.json.escalated, true); assert.equal(r.json.waiting_on, 'alpha@m1');
  assert.equal(trailer(lastEvent(b, child), 'For'), 'alpha@m1');
  a.git('pull', '-q', '--rebase');
  assert.ok(ok(a.run(['inbox', '--for', 'alpha@m1'])).items.some(i => i.id === child));
  w.cleanup();
});

test('--never writes a Never section after Done means, in new and edit; context shows it and the parent\'s', () => {
  const w = world(); const o = w.machine('owner@m0');
  const parent = ok(o.run(['job', 'new', '--area', 'development', 'Parent', '--never', 'Never touch billing.'])).id;
  const pt = o.read(jobPath(o, parent));
  assert.match(pt, /## Done means\n\n## Never\n\nNever touch billing\.\n\n## Checkpoints\n/);
  const none = ok(o.run(['job', 'new', '--area', 'development', 'Plain'])).id;
  assert.doesNotMatch(o.read(jobPath(o, none)), /## Never/);
  ok(o.run(['job', 'edit', none, '--never', 'No new dependencies.']));
  assert.match(o.read(jobPath(o, none)), /## Done means\n\n## Never\n\nNo new dependencies\.\n\n## Checkpoints\n/);
  ok(o.run(['job', 'edit', none, '--never', 'Only this.']));
  const nt = o.read(jobPath(o, none));
  assert.equal((nt.match(/^## Never$/gm) || []).length, 1); assert.doesNotMatch(nt, /No new dependencies/);
  // Alone, it opens the editor, as --goal does.
  const ed = path.join(w.root, 'ed.sh'); fs.writeFileSync(ed, '#!/bin/sh\nprintf "From the editor." > "$1"\n', { mode: 0o755 });
  ok(o.run(['job', 'edit', none, '--never'], { env: { SOLOS_EDITOR: ed } }));
  assert.match(o.read(jobPath(o, none)), /## Never\n\nFrom the editor\.\n/);
  assert.equal(o.run(['job', 'edit', none, '--never', '']).code, 2);
  const child = ok(o.run(['job', 'new', '--area', 'development', 'Child', '--parent', parent])).id;
  const ctx = ok(o.run(['context', child]));
  assert.ok(ctx.parts.some(p => p.path.startsWith('parent') && /Never: Never touch billing\./.test(p.text)));
  assert.ok(ok(o.run(['context', none])).parts.some(p => /## Never\n\nFrom the editor\./.test(p.text)));
  w.cleanup();
});

const pipe = steps => `---\ntitle: P\nsteps:\n${steps}\n---\n# P\n`;
function planWorld(steps, never) {
  const w = world(); const o = w.machine('owner@m0');
  fs.mkdirSync(path.join(o.space, 'areas/development/pipelines/p'), { recursive: true });
  fs.writeFileSync(path.join(o.space, 'areas/development/pipelines/p/README.md'), pipe(steps));
  o.git('add', '-A'); o.git('commit', '-q', '-m', 'Add pipeline'); o.git('push', '-q');
  const parent = ok(o.run(['job', 'new', '--area', 'development', 'Parent', '--pipeline', 'p', ...(never ? ['--never', never] : [])])).id;
  return { w, o, parent };
}

test('job plan copies the parent\'s Never into each new child once, and a step check becomes the child\'s check', () => {
  const { w, o, parent } = planWorld(`  - { id: one, title: One, check: "npm test, then more" }\n  - { id: two, title: Two, after: [one] }`, 'Never touch billing.');
  const planned = ok(o.run(['job', 'plan', parent])).planned;
  assert.equal(planned.length, 2);
  for (const m of planned) assert.match(o.read(m.path), /## Done means\n\n## Never\n\nNever touch billing\.\n\n## Checkpoints\n/);
  assert.equal(ok(o.run(['job', 'show', planned[0].id])).job.check, 'npm test, then more');
  assert.equal(ok(o.run(['job', 'show', planned[1].id])).job.check, 'none');
  // Planning again, even after the parent's Never changes, leaves the existing children alone.
  ok(o.run(['job', 'edit', parent, '--never', 'Changed.']));
  assert.equal(ok(o.run(['job', 'plan', parent])).planned.length, 0);
  for (const m of planned) { const t = o.read(m.path); assert.equal((t.match(/^## Never$/gm) || []).length, 1); assert.doesNotMatch(t, /Changed/); }
  // A step added later gets the Never as it is now.
  fs.appendFileSync(path.join(o.space, 'areas/development/pipelines/p/README.md'), '');
  const f = path.join(o.space, 'areas/development/pipelines/p/README.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('---\n# P', '  - { id: three, title: Three }\n---\n# P'));
  o.git('add', '-A'); o.git('commit', '-q', '-m', 'Add a step'); o.git('push', '-q');
  const more = ok(o.run(['job', 'plan', parent])).planned;
  assert.equal(more.length, 1); assert.match(o.read(more[0].path), /## Never\n\nChanged\.\n/);
  // A parent with no Never gives its children none.
  w.cleanup();
});

test('job plan on a parent with no Never writes no Never section', () => {
  const { w, o, parent } = planWorld('  - { id: one, title: One }');
  const m = ok(o.run(['job', 'plan', parent])).planned[0];
  assert.doesNotMatch(o.read(m.path), /## Never/);
  w.cleanup();
});

test('solos check reports a step check that is empty or a list, and takes a quoted command that starts with [', () => {
  const bad = planWorld('  - { id: a, title: A, check: }\n  - { id: b, title: B, check: [npm, test] }\n  - { id: c, title: C, check: "[ -f x ]" }\n  - { id: d, title: D, check: \'echo "hi"\' }');
  const res = bad.o.run(['check']);
  assert.equal(res.code, 1);
  const problems = checkResult(res).problems.map(p => p.problem);
  assert.equal(problems.length, 2, JSON.stringify(problems));
  assert.ok(problems.some(p => /step a has a check with no command/.test(p)));
  assert.ok(problems.some(p => /check is not a single-line string/.test(p)));
  bad.w.cleanup();
});

test('a holder cannot change or clear a check that is set; the owner can; a holder may add one to a job with none', () => {
  const { w, a, o, id } = started('exit 1');
  const refused = r => { assert.equal(r.code, 1, JSON.stringify(r.json)); return r.json.error; };
  // The Failed-by of the review: edit the check to pass, then finish.
  assert.match(refused(a.run(['job', 'edit', id, '--check', 'true'])), /Only owner can change or clear a check that is set/);
  assert.match(refused(a.run(['job', 'edit', id, '--check', 'none'])), /Only owner can change or clear a check that is set/);
  assert.equal(ok(a.run(['job', 'show', id])).job.check, 'exit 1');
  const stillFails = a.run(['job', 'done', id, 'Bypassed']);
  assert.equal(stillFails.code, 1); assert.equal(stillFails.json.round, 1);
  // The same value is not a change; other edits are not affected.
  ok(a.run(['job', 'edit', id, '--check', 'exit 1', '--next', 'x']));
  o.git('pull', '-q', '--rebase');
  ok(o.run(['job', 'edit', id, '--check', 'true']));
  a.git('pull', '-q', '--rebase');
  assert.equal(ok(a.run(['job', 'done', id, 'Fine now'])).status, 'done');
  // A job with no check: its holder may add one (that only strengthens the gate), then not drop it.
  const free = ok(a.run(['job', 'new', '--area', 'development', 'Free', '--start'])).id;
  ok(a.run(['job', 'edit', free, '--check', 'exit 1']));
  assert.match(refused(a.run(['job', 'edit', free, '--check', 'none'])), /Only owner can change or clear/);
  w.cleanup();
});

test('a blocked job that fails its check a third time escalates: it becomes waiting on the supervisor', () => {
  const { w, a, id } = started('exit 1');
  ok(a.run(['job', 'edit', id, '--status', 'blocked', '--waiting-on', 'DNS propagation']));
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 1);
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 2);
  assert.equal(ok(a.run(['job', 'show', id])).job.status, 'blocked');
  const third = a.run(['job', 'done', id, 'x']);
  assert.equal(third.code, 1); assert.equal(third.json.escalated, true); assert.equal(third.json.waiting_on, 'owner');
  const j = ok(a.run(['job', 'show', id])).job;
  assert.equal(j.status, 'waiting'); assert.equal(j.waiting_on, 'owner'); assert.equal(j.claimed_by, 'alpha@m1');
  assert.equal(trailer(lastEvent(a, id), 'For'), 'owner'); assert.equal(trailer(lastEvent(a, id), 'Event'), 'escalated');
  assert.ok(ok(a.run(['inbox', '--for', 'owner'])).items.some(i => i.id === id));
  w.cleanup();
});

// Fix round 2, Failed by 1 at the CLI: the holder cannot make itself what its job waits on, and cannot answer a job
// that the owner has made wait on it. Either would restart the count, so the third failure still escalates.
test('a holder cannot make itself what its job waits on, or answer a job that waits on it: the count is not restarted', () => {
  const { w, a, o, id } = started('exit 1');
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 1);
  assert.equal(a.run(['job', 'done', id, 'x']).json.round, 2);
  const self = a.run(['job', 'edit', id, '--status', 'waiting', '--waiting-on', 'alpha@m1']);
  assert.equal(self.code, 1); assert.match(self.json.error, /alpha@m1 cannot make itself what T\d+ waits on/);
  assert.equal(ok(a.run(['job', 'show', id])).job.status, 'in-progress');
  o.git('pull', '-q', '--rebase');
  ok(o.run(['job', 'edit', id, '--status', 'waiting', '--waiting-on', 'alpha@m1']));
  a.git('pull', '-q', '--rebase');
  const ans = a.run(['job', 'answer', id, 'Self-answering to reset gate', '--no-start']);
  assert.equal(ans.code, 1); assert.match(ans.json.error, /alpha@m1 holds T\d+, so it cannot answer it/);
  const third = a.run(['job', 'done', id, 'x']);
  assert.equal(third.json.round, 3); assert.equal(third.json.escalated, true);
  w.cleanup();
});

// Near miss: a review job (review_of) whose check fails is gated like any other job; its third failure goes to the owner.
test('a review job whose check fails is gated: it escalates on the third failure like any other job', () => {
  const { w, a, id } = started('exit 1');
  const rv = ok(a.run(['job', 'new', '--area', 'development', 'Review of it', '--start', '--review-of', id, '--check', 'exit 1'])).id;
  checkpoint(a, rv, 'reviewed');
  assert.equal(a.run(['job', 'done', rv, 'x']).json.round, 1);
  assert.equal(a.run(['job', 'done', rv, 'x']).json.round, 2);
  const third = a.run(['job', 'done', rv, 'x']);
  assert.equal(third.json.escalated, true); assert.equal(third.json.waiting_on, 'owner');
  assert.equal(ok(a.run(['job', 'show', rv])).job.status, 'waiting');
  w.cleanup();
});
