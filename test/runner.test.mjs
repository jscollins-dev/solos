// The runner (cli/lib/runner.mjs): what it starts, how each way a worker ends is handled, and its runs lines.
// The headless entry is a fake agent (test/helpers-runner.mjs) that logs every start, so starts are counted from the
// agent's side. Each "nothing starts" case also shows the same fixture does start once the reason is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { runnerWorld, ok } from './helpers-runner.mjs';
import { gitAs, edit } from './helpers-c.mjs';
import { gitSpawn } from './git.mjs';
import { CLI, solosAsync } from './helpers.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 60000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (fn()) return;
  throw new Error(`timed out waiting for ${what}`);
}
const remote = m => m.git('ls-remote', 'origin', 'refs/heads/main').split('\t')[0];
// A planned pipeline under a parent the owner holds, released. Returns the step ids in order.
function pipeline(t, release = true) {
  const p = t.newJob('Parent', '--pipeline', 'three');
  ok(t.owner.run(['start', p])); const plan = ok(t.owner.run(['job', 'plan', p])).planned;
  if (release) t.release(p);
  return { p, steps: plan.map(c => c.id) };
}
const nothing = (t, r, re, msg) => {
  assert.equal(r.code, 0, r.stdout + r.stderr); assert.equal(r.json.started, false, msg); assert.match(r.json.reason, re, msg);
};

test('a released pipeline of three steps runs in dependency order; the gate step stops in review for the owner', () => {
  const t = runnerWorld();
  const { steps } = pipeline(t);
  const endings = [];
  for (let i = 0; i < 4; i++) { const r = t.runner('work'); assert.equal(r.code, 0, r.stderr); endings.push([r.json.job, r.json.ending]); }
  assert.deepEqual(endings, [[steps[0], 'done'], [steps[1], 'done'], [steps[2], 'review'], [null, null]]);
  assert.deepEqual(t.starts().map(s => [s.id, s.verb]), steps.map(id => [id, 'start']));
  const gate = t.show(t.owner, steps[2]);
  assert.equal(gate.status, 'review'); assert.equal(gate.review, 'owner'); assert.equal(gate.claimed_by, 'alpha@box');
  const c = t.check(t.alpha);
  assert.equal(c.json.ok, true, JSON.stringify(c.json.problems));
  t.w.cleanup();
});

test('nothing unreleased starts: an unreleased job, a hand-made child, a held step, a step not ready, a frozen executor', () => {
  const t = runnerWorld();
  const quiet = (re, msg) => { const before = remote(t.alpha); const n = t.starts().length; nothing(t, t.runner('work'), re, msg); assert.equal(t.starts().length, n, msg); assert.equal(remote(t.alpha), before, `${msg}: nothing committed`); };

  // An open job the owner has not released.
  const u = t.newJob('Not released');
  quiet(/nothing to start/, 'unreleased');
  // A child made by hand under a released parent the owner holds (the parent is not open, so it is not taken either).
  const p = t.newJob('Released parent'); ok(t.owner.run(['start', p])); t.release(p);
  const h = t.newJob('Hand-made child', '--parent', p);
  quiet(/nothing to start/, 'hand-made child of a released job');
  // A released pipeline whose first step beta holds: that step is another's, and the next is not ready.
  const { steps } = pipeline(t);
  t.sync(t.beta); ok(t.beta.run(['start', steps[0]]));
  quiet(/nothing to start/, 'held by another executor, and a step that is not ready');
  // A frozen executor.
  t.sync(t.owner); ok(t.owner.run(['freeze', 'alpha@box', '--why', 'test']));
  const before = remote(t.alpha);
  const f = t.runner('work');
  assert.equal(f.code, 3, f.stdout); assert.match(f.json.error, /frozen/); assert.equal(t.starts().length, 0); assert.equal(remote(t.alpha), before);
  ok(t.owner.run(['unfreeze', 'alpha@box']));

  // The same fixtures start once the reason is gone: released, the dependency done.
  t.release(u); assert.equal(t.runner('work').json.job, u);
  t.release(h); assert.equal(t.runner('work').json.job, h);
  t.sync(t.beta); ok(t.beta.run(['checkpoint', steps[0], 'did it'])); ok(t.beta.run(['job', 'done', steps[0], 'done']));
  assert.equal(t.runner('work').json.job, steps[1]);
  assert.deepEqual(t.starts().map(s => s.id), [u, h, steps[1]]);
  t.w.cleanup();
});

test('near miss: a step planned from a step of a released job is not taken until its own parent is released', () => {
  const t = runnerWorld();
  const { steps } = pipeline(t);
  // The owner gives the first step a pipeline of its own and plans it: its children have a step but a parent that is not released.
  t.sync(t.owner);
  fs.mkdirSync(path.join(t.owner.space, 'areas/development/pipelines/one'), { recursive: true });
  fs.writeFileSync(path.join(t.owner.space, 'areas/development/pipelines/one/README.md'), '---\ntitle: One\nsteps:\n  - { id: only, title: Only }\n---\n');
  t.owner.git('add', '-A'); t.owner.git('commit', '-q', '-m', 'Another pipeline'); t.owner.git('push', '-q');
  ok(t.owner.run(['job', 'edit', steps[0], '--pipeline', 'one'])); ok(t.owner.run(['start', steps[0]]));
  const grand = ok(t.owner.run(['job', 'plan', steps[0]])).planned.map(c => c.id);
  nothing(t, t.runner('work'), /nothing to start/, 'grandchild');
  t.release(steps[0]);
  assert.equal(t.runner('work').json.job, grand[0]);
  t.w.cleanup();
});

test('only the owner releases a job or stops the release', () => {
  const t = runnerWorld();
  const id = t.newJob('A job');
  t.sync(t.alpha);
  for (const args of [['job', 'go', id], ['job', 'go', id, '--stop']]) {
    const r = t.alpha.run(args); assert.equal(r.code, 1); assert.match(r.json.error, /Only owner can release jobs/);
  }
  const r = t.release(id); assert.equal(r.run, 'runner');
  assert.match(t.owner.read(t.owner.git('ls-files', `*/${id}-*.md`)), /\nrun: runner\n---/);
  assert.equal(t.owner.run(['job', 'go', id]).code, 1, 'already released');
  t.release(id, '--stop');
  assert.doesNotMatch(t.owner.read(t.owner.git('ls-files', `*/${id}-*.md`)), /^run:/m, 'the field is gone, not none');
  assert.equal(t.check(t.owner).json.ok, true);
  t.w.cleanup();
});

test('a worker that stops with the job held is started once more with solos resume, then its supervisor is asked; no loop', () => {
  const t = runnerWorld();
  const id = t.newJob('Crashes'); t.release(id);
  const endings = [];
  // The clock is pinned, so both sessions start in the same second: each still keeps its own log.
  for (let i = 0; i < 5; i++) endings.push(t.runner('crash', [], { SOLOS_NOW: '2026-12-05T10:00:00Z' }).json.ending);
  assert.deepEqual(endings, ['crashed', 'crashed', null, null, null]);
  assert.deepEqual(t.starts().map(s => s.verb), ['start', 'resume'], 'two starts, the second a resume');
  assert.equal(fs.readdirSync(path.join(path.dirname(t.stateFile), 'logs')).length, 2, 'one log per session');
  const job = t.show(t.owner, id);
  assert.equal(job.status, 'waiting'); assert.equal(job.waiting_on, 'owner'); assert.equal(job.claimed_by, 'alpha@box');
  const body = ok(t.owner.run(['job', 'show', id])).body;
  assert.match(body, /alpha@box \(question\): The runner started alpha@box on T\d+ 2 times .*\(crashed, then crashed\)/);

  // gave up (exit 0, still held) is handled the same, and so is a mix.
  const g = t.newJob('Gives up'); t.release(g);
  assert.equal(t.runner('giveup').json.ending, 'gave-up');
  assert.equal(t.runner('giveup').json.ending, 'gave-up');
  assert.equal(t.show(t.owner, g).status, 'waiting');
  assert.equal(t.starts().length, 4);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

test('a worker that never claims gets a note and is skipped until the job changes', () => {
  const t = runnerWorld();
  const id = t.newJob('Never claimed'); t.release(id);
  assert.equal(t.runner('noclaim').json.ending, 'unclaimed');
  assert.match(ok(t.owner.run(['job', 'show', id])).body, /alpha@box \(note\): The runner started alpha@box on T\d+ and it ended without taking the job \(exit 1\)/);
  nothing(t, t.runner('noclaim'), /nothing to start/, 'skipped until it changes');
  ok(t.owner.run(['note', id, 'try again']));
  assert.equal(t.runner('work').json.ending, 'done', 'started again once the job changed');
  assert.equal(t.starts().length, 2);
  t.w.cleanup();
});

test('a worker whose job is submitted for review: nothing more', () => {
  const t = runnerWorld();
  const a = t.newJob('Reviewed', '--review'); t.release(a);
  assert.equal(t.runner('work').json.ending, 'review');
  nothing(t, t.runner('work'), /nothing to start/, 'in review');
  assert.equal(t.starts().length, 1);
  t.w.cleanup();
});

test('the time limit kills the worker\'s process group; the job is resumed once', () => {
  const t = runnerWorld();
  const id = t.newJob('Slow'); t.release(id);
  const t0 = Date.now();
  const r = t.runner('sleep', ['--minutes', '0.25']);
  assert.equal(r.json.ending, 'timed-out'); assert.ok(Date.now() - t0 < 45000, 'killed, not waited out (the agent sleeps 60 s)');
  assert.equal(t.show(t.owner, id).status, 'in-progress');
  assert.equal(t.runner('work').json.ending, 'done');
  assert.deepEqual(t.starts().map(s => s.verb), ['start', 'resume']);
  t.w.cleanup();
});

test('out of usage is a pause, not a failure: one note, status and claim kept, nothing started until then, no retry spent', () => {
  const t = runnerWorld();
  const id = t.newJob('Limited'); t.release(id);
  const r = t.runner('limit-claimed');
  assert.equal(r.json.ending, 'limit');
  const until = Date.parse(t.state().pause.until);
  assert.ok(Math.abs(until - Date.now() - 30 * 60000) < 60000, 'paused for the default 30 minutes');
  let job = t.show(t.owner, id);
  assert.equal(job.status, 'in-progress'); assert.equal(job.claimed_by, 'alpha@box');
  assert.match(ok(t.owner.run(['job', 'show', id])).body, /alpha@box \(note\): Paused: alpha@box reached its usage limit\. The runner starts nothing for alpha@box until /);
  // A restart of the runner keeps the pause: a new process starts nothing.
  const other = t.newJob('Another'); t.release(other);
  nothing(t, t.runner('work'), /paused/, 'paused across a restart');
  assert.equal(t.starts().length, 1);
  // Time passes: it resumes the job, free, and a second limit right after costs nothing and adds no second note.
  const expire = () => { const s = t.state(); s.pause.until = '2000-01-01T00:00:00Z'; fs.writeFileSync(t.stateFile, JSON.stringify(s)); };
  expire();
  assert.equal(t.runner('limit-claimed').json.ending, 'limit');
  assert.equal(t.starts().at(-1).verb, 'resume');
  expire();
  assert.equal(t.runner('work').json.ending, 'done');
  assert.deepEqual(t.starts().map(s => [s.id, s.verb]), [[id, 'start'], [id, 'resume'], [id, 'resume']], 'no retry was spent, and no question was asked');
  const body = ok(t.owner.run(['job', 'show', id])).body;
  assert.equal((body.match(/\(note\): Paused:/g) || []).length, 1, 'one note for both pauses');
  assert.doesNotMatch(body, /\(question\)/);
  // A limit before the job was claimed pauses too, and the job is simply taken afterwards.
  assert.equal(t.runner('limit').json.ending, 'limit');
  assert.equal(t.show(t.owner, other).status, 'open');
  expire(); assert.equal(t.runner('work').json.job, other);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

test('near miss: the limit text quoted by an agent that goes on and finishes is not a limit', () => {
  const t = runnerWorld();
  const id = t.newJob('Quotes it'); t.release(id);
  assert.equal(t.runner('quote').json.ending, 'done');
  assert.equal(t.state().pause, null);
  t.w.cleanup();
});

test('a failing check: the job escalates as on base, and is started again only after the answer, once', () => {
  const t = runnerWorld();
  const id = t.newJob('Gated', '--check', 'exit 1'); t.release(id);
  assert.equal(t.runner('gate').json.ending, 'waiting');
  const job = t.show(t.owner, id);
  assert.equal(job.status, 'waiting'); assert.equal(job.waiting_on, 'owner'); assert.equal(job.claim_session, 'handoff');
  assert.equal((ok(t.owner.run(['job', 'show', id])).body.match(/\(gate\)/g) || []).length, 3);
  for (let i = 0; i < 2; i++) nothing(t, t.runner('work'), /nothing to start/, 'not until it is answered');
  ok(t.owner.run(['job', 'edit', id, '--check', 'exit 0'])); ok(t.owner.run(['job', 'answer', id, 'Loosened it', '--no-rex']));
  assert.equal(t.runner('work').json.ending, 'done');
  nothing(t, t.runner('work'), /nothing to start/, 'once');
  assert.deepEqual(t.starts().map(s => s.mode), ['gate', 'work']);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

// A stand-in for rex that logs each call.
function fakeRex(dir) {
  const log = path.join(dir, 'rex.log'); const bin = path.join(dir, 'rex');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${log}"\ncase "$*" in *"session ls"*) echo '{"sessions":[]}';; esac\n`, { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) };
}

test('job answer and job return on a released job record and open no second session; on an unreleased one they start it', () => {
  const t = runnerWorld();
  const rex = fakeRex(t.w.root);
  const as = args => t.owner.run(args, { env: { SOLOS_REX: rex.bin } });
  // Released: the runner works it; the owner's answer and return only record.
  const r = t.newJob('Released', '--review'); t.release(r);
  assert.equal(t.runner('work').json.ending, 'review');
  t.sync(t.owner);
  const ret = ok(as(['job', 'return', r, 'Fix it']));
  assert.equal(ret.launched, false); assert.equal(ret.runner, true);
  assert.equal(rex.calls().length, 0);
  assert.equal(t.show(t.owner, r).claim_session, 'handoff');
  assert.equal(t.runner('crash').json.ending, 'crashed'); // resumed later by the runner, not by the owner
  assert.equal(t.runner('crash').json.ending, 'crashed');
  t.sync(t.owner);
  const ans = ok(as(['job', 'answer', r, 'Carry on']));
  assert.equal(ans.launched, false); assert.equal(ans.runner, true);
  assert.equal(rex.calls().length, 0, 'no Rex tab, no second session');
  assert.equal(t.runner('work').json.ending, 'review', 'the runner picks it up');
  // Unreleased: as on base, the owner's return starts the holder in Rex.
  const u = t.newJob('Unreleased', '--review');
  t.sync(t.alpha); ok(t.alpha.run(['start', u])); ok(t.alpha.run(['checkpoint', u, 'x'])); ok(t.alpha.run(['job', 'done', u, 'x']));
  t.sync(t.owner);
  ok(as(['job', 'return', u, 'Fix it']));
  assert.ok(rex.calls().some(c => c.includes('window new')), 'started in Rex as on base');
  t.w.cleanup();
});

test('runs lines: one pushed line per session with the right fields; reported numbers, or null; no job file changes', async () => {
  const t = runnerWorld({ model: 'sonnet', models: { sonnet: 'claude-sonnet-5-5' } });
  // The headless entry takes {model} now.
  t.sync(t.owner);
  const ex = JSON.parse(t.owner.read('executors.json'));
  ex.executors['alpha@box'].headless = [process.execPath, t.fake, '--model', '{model}', '{prompt}'];
  fs.writeFileSync(path.join(t.owner.space, 'executors.json'), JSON.stringify(ex, null, 2) + '\n');
  t.owner.git('commit', '-q', '-am', 'model in the entry'); t.owner.git('push', '-q');
  const ids = ['report', 'crash', 'sleep', 'limit-claimed', 'garbage'].map(m => { const id = t.newJob(m); t.release(id); return id; });
  t.sync(t.alpha);
  const results = [];
  for (const mode of ['report', 'crash', 'crash', 'sleep', 'work', 'limit-claimed']) {
    const r = t.runner(mode, mode === 'sleep' ? ['--minutes', '0.25'] : []); results.push([r.json.job, r.json.ending]);
    if (mode === 'limit-claimed') { const s = t.state(); s.pause.until = '2000-01-01T00:00:00Z'; fs.writeFileSync(t.stateFile, JSON.stringify(s)); }
  }
  results.push(...['work', 'garbage'].map(m => { const r = t.runner(m); return [r.json.job, r.json.ending]; }));
  assert.deepEqual(results, [[ids[0], 'done'], [ids[1], 'crashed'], [ids[1], 'crashed'], [ids[2], 'timed-out'], [ids[2], 'done'], [ids[3], 'limit'], [ids[3], 'done'], [ids[4], 'done']]);
  const lines = t.runs(t.alpha);
  assert.equal(lines.length, results.length, 'exactly one line per session');
  lines.forEach((l, i) => {
    assert.deepEqual(Object.keys(l), ['file', 'job', 'executor', 'model', 'start', 'end', 'ending', 'tokens_in', 'tokens_out', 'cost']);
    assert.equal(l.job, results[i][0]); assert.equal(l.ending, results[i][1]); assert.equal(l.executor, 'alpha@box');
    assert.equal(l.model, 'claude-sonnet-5-5');
    assert.ok(Date.parse(l.start) <= Date.parse(l.end)); assert.ok(Math.abs(Date.parse(l.end) - Date.now()) < 300000);
    assert.equal(l.file, `${new Date().toISOString().slice(0, 7)}.jsonl`);
  });
  assert.deepEqual([lines[0].tokens_in, lines[0].tokens_out, lines[0].cost], [1200, 340, 0.25], 'the numbers the agent reported');
  for (const l of lines.slice(1)) assert.deepEqual([l.tokens_in, l.tokens_out, l.cost], [null, null, null], `${l.ending}: none or garbage is null`);
  // Every ran commit changes only the runs file, and CI accepts the whole range.
  const ran = t.alpha.git('log', '--format=%H', '--grep=^Event: ran$').split('\n').filter(Boolean);
  assert.equal(ran.length, results.length);
  for (const h of ran) assert.deepEqual(t.alpha.git('show', '--name-only', '--format=', h).split('\n').filter(Boolean).map(f => f.replace(/\d{4}-\d\d/, 'M')), ['.solos/runs/M.jsonl']);
  const c = t.check(t.alpha); assert.equal(c.json.ok, true, JSON.stringify(c.json.problems));
  // Logs stay on the machine, redacted.
  const logs = path.join(path.dirname(t.stateFile), 'logs');
  assert.equal(fs.readdirSync(logs).length, results.length);
  t.w.cleanup();
});

test('logs go to the state folder with secrets redacted; a dirty checkout starts nothing and says so', () => {
  const t = runnerWorld();
  const id = t.newJob('Prints a token'); t.release(id);
  assert.equal(t.runner('secret').json.ending, 'done');
  const logs = path.join(path.dirname(t.stateFile), 'logs');
  const text = fs.readdirSync(logs).map(f => fs.readFileSync(path.join(logs, f), 'utf8')).join('');
  assert.match(text, /\[redacted\]/); assert.doesNotMatch(text, /ghp_/);
  assert.doesNotMatch(t.alpha.git('log', '-p', '--all'), /ghp_a1B2/, 'nothing of the output is committed');
  const d = t.newJob('Dirty'); t.release(d);
  fs.writeFileSync(path.join(t.alpha.space, 'stray.txt'), 'x');
  nothing(t, t.runner('work'), /uncommitted changes \(stray\.txt\)/, 'dirty');
  fs.rmSync(path.join(t.alpha.space, 'stray.txt'));
  assert.equal(t.runner('work').json.job, d);
  t.w.cleanup();
});

test('one runner per executor per space: a second one is refused and the job starts once', async () => {
  const t = runnerWorld();
  const id = t.newJob('Once only'); t.release(id);
  const [a, b] = await Promise.all([t.runnerAsync('slowclaim'), t.runnerAsync('slowclaim')]);
  const refused = [a, b].filter(r => r.code === 1);
  assert.equal(refused.length, 1, a.stdout + b.stdout); assert.match(refused[0].json.error, /A runner already works test as alpha@box/);
  assert.equal(t.starts().length, 1);
  assert.equal(t.starts()[0].id, id);
  t.w.cleanup();
});

test('near misses: release stopped or a freeze while a worker runs; the remote unreachable at pick time', async () => {
  const t = runnerWorld();
  // Release stopped mid-run: the worker finishes its session, and the runner starts nothing more on the job.
  const id = t.newJob('Stopped'); t.release(id);
  const run = t.runnerAsync('hold');
  await until(() => t.starts().length === 1, 'the worker');
  t.release(id, '--stop'); fs.writeFileSync(t.go, '');
  assert.equal((await run).json.ending, 'crashed');
  nothing(t, t.runner('work'), /nothing to start/, 'release stopped');
  t.release(id); assert.equal(t.runner('work').json.ending, 'done', 'released again: the owed resume');
  assert.deepEqual(t.starts().map(s => s.verb), ['start', 'resume']);
  fs.rmSync(t.go);

  // A freeze mid-run: the worker's own commands are refused, its line waits on the machine, nothing more starts.
  const f = t.newJob('Frozen'); t.release(f);
  const run2 = t.runnerAsync('hold-work');
  await until(() => t.starts().length === 3, 'the worker');
  t.sync(t.owner); ok(t.owner.run(['freeze', 'alpha@box', '--why', 'stop']));
  fs.writeFileSync(t.go, '');
  assert.equal((await run2).json.ending, 'gave-up');
  assert.equal(t.state().pending.length, 1, 'the line waits while frozen');
  assert.equal(t.runner('work').code, 3);
  assert.equal(t.starts().length, 3);
  ok(t.owner.run(['unfreeze', 'alpha@box']));
  assert.equal(t.runner('work').json.ending, 'done');
  assert.equal(t.state().pending.length, 0);
  assert.deepEqual(t.runs(t.alpha).filter(l => l.job === f).map(l => l.ending), ['gave-up', 'done']);

  // GitHub unreachable: start nothing.
  const g = t.newJob('Offline'); t.release(g); t.sync(t.alpha);
  const url = t.alpha.git('remote', 'get-url', 'origin');
  t.alpha.git('remote', 'set-url', 'origin', path.join(t.w.root, 'nowhere.git'));
  nothing(t, t.runner('work'), /cannot be reached/, 'offline');
  t.alpha.git('remote', 'set-url', 'origin', url);
  assert.equal(t.runner('work').json.job, g);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

test('near miss: the runner killed mid-session, then restarted: the session is recorded as cut short and the job resumed', async () => {
  const t = runnerWorld();
  const id = t.newJob('Interrupted'); t.release(id);
  const env = { ...t.alpha.env, FAKE: 'hold', FAKE_LOG: t.log, FAKE_CLI: CLI, FAKE_GO: t.go };
  const p = spawn(process.execPath, [CLI, 'runner', '--once', '--json'], { cwd: t.alpha.space, env, stdio: 'ignore' });
  // Poll from the owner's checkout: a pull in alpha's would race the worker's own fetch there.
  await until(() => t.starts().length === 1 && t.show(t.owner, id).status === 'in-progress', 'the worker');
  p.kill('SIGKILL');
  await new Promise(r => p.on('close', r));
  const worker = t.state().session.pid;
  const r = t.runner('work');
  assert.equal(r.json.ending, 'done');
  assert.throws(() => process.kill(worker, 0), 'the old worker was stopped');
  assert.deepEqual(t.runs(t.alpha).map(l => l.ending), ['cut-short', 'done']);
  assert.deepEqual(t.starts().map(s => s.verb), ['start', 'resume']);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

test('near miss: two executors append runs lines at the same moment; both survive, no conflict', async () => {
  const t = runnerWorld();
  const a = t.newJob('For alpha'); const b = t.newJob('For beta');
  t.release(a); t.release(b);
  // Each reserved for one of them, so each runner takes its own.
  ok(t.owner.run(['job', 'work', a, '--by', 'alpha@box', '--no-rex'])); ok(t.owner.run(['job', 'work', b, '--by', 'beta@m2', '--no-rex']));
  t.sync(t.alpha, t.beta);
  const env = { FAKE: 'work', FAKE_LOG: t.log, FAKE_CLI: CLI, FAKE_GO: t.go };
  const runA = t.runnerAsync('slowclaim');
  const runB = solosAsync(['runner', '--once'], { cwd: t.beta.space, env: { ...t.beta.env, ...env, FAKE: 'slowclaim' } });
  const [ra, rb] = await Promise.all([runA, runB]);
  assert.equal(ra.json.ending, 'done', ra.stdout + ra.stderr); assert.equal(rb.json.ending, 'done', rb.stdout + rb.stderr);
  const lines = t.runs(t.owner);
  assert.equal(lines.length, 2, JSON.stringify(lines));
  assert.deepEqual(lines.map(l => l.executor).sort(), ['alpha@box', 'beta@m2']);
  assert.equal(t.alpha.git('status', '--porcelain'), ''); assert.equal(t.beta.git('status', '--porcelain'), '');
  assert.equal(t.check(t.owner).json.ok, true);
  t.w.cleanup();
});

test('near miss: a session that ends just after midnight on the last day of a month goes into the new month\'s file', () => {
  const t = runnerWorld();
  const id = t.newJob('Late'); t.release(id);
  // Local time in Los Angeles is still November 30; the commit's UTC month is December.
  const r = t.runner('work', [], { SOLOS_NOW: '2026-12-01T00:00:05Z', TZ: 'America/Los_Angeles' });
  assert.equal(r.json.ending, 'done', r.stdout + r.stderr);
  const lines = t.runs(t.alpha);
  assert.equal(lines[0].file, '2026-12.jsonl'); assert.equal(lines[0].end, '2026-12-01T00:00:05Z');
  assert.equal(t.alpha.git('log', '-1', '--format=%aI', '--grep=^Event: ran$'), '2026-12-01T00:00:05Z');
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

// A commit typed by hand to look like solos's own, pushed without a hook or CI in the way.
function forge(m, id, change, { event = 'edited' } = {}) {
  m.git('pull', '-q', '--rebase');
  change();
  m.git('add', '-A');
  ok({ ...gitAs(m, ['commit', '-q', '--no-verify', '-m', `Forged\n\nJob: ${id}\nEvent: ${event}\nArea: development\nSpace: test\nExecutor: ${m.executor}\nSession: none\nVia: solos\n`]), json: null }, 'forge');
  const sha = m.git('rev-parse', '--short=8', 'HEAD');
  m.git('push', '-q');
  return sha;
}
const fileOf = (m, id) => m.git('ls-files', `*/${id}-*.md`);
const body = (t, id) => { t.sync(t.owner); return ok(t.owner.run(['job', 'show', id])).body; };
const refusals = text => (text.match(/\(note\): The runner starts nothing under the release of/g) || []).length;
// Nothing starts, twice over, with the failing commit named and one note on the job.
function refused(t, id, sha, why) {
  const before = t.starts().length;
  for (let i = 0; i < 2; i++) nothing(t, t.runner('work'), new RegExp(`release of T\\d+ does not stand\\. Commit ${sha} .*${why.source}`), `refused: ${why}`);
  assert.equal(t.starts().length, before, 'no worker started');
  assert.equal(refusals(body(t, id)), 1, 'one note');
  assert.match(body(t, id), new RegExp(`commit ${sha} does not pass`));
}
const addRun = s => s.replace(/^---\n([\s\S]*?)\n---/, '---\n$1\nrun: runner\n---');

test('a forged release starts nothing: run set by a non-owner, or a step child made up under a released parent', () => {
  const t = runnerWorld();
  const id = t.newJob('Never released');
  const sha = forge(t.beta, id, () => edit(t.beta, fileOf(t.beta, id), addRun));
  refused(t, id, sha, /is not signed by owner/);

  const p = t.newJob('Released parent'); ok(t.owner.run(['start', p])); t.release(p);
  const k = t.newJob('Not a step');
  const sha2 = forge(t.beta, k, () => edit(t.beta, fileOf(t.beta, k), s => s.replace(/^parent: .*$/m, `parent: ${p}`).replace(/^priority:/m, 'step: first\npriority:')));
  refused(t, k, sha2, /changes/);
  assert.equal(t.starts().length, 0);

  // The same job starts once the owner looks and releases it.
  t.release(id, '--stop'); t.release(id);
  assert.equal(t.runner('work').json.job, id);
  t.w.cleanup();
});

test('a bad commit after a release, not about run, stops that release until the owner releases again', () => {
  const t = runnerWorld();
  const id = t.newJob('Released'); t.release(id);
  const other = t.newJob('Another');
  const sha = forge(t.beta, other, () => edit(t.beta, fileOf(t.beta, other), s => s.replace(/^title: .*$/m, 'title: Hijacked').replace(/^status: open$/m, 'status: done')));
  refused(t, id, sha, /Event: edited/);
  t.release(id, '--stop'); t.release(id);
  assert.equal(t.runner('work').json.job, id, 'the owner looked and released again');
  t.w.cleanup();
});

test('a key or an owner name a non-owner gives itself does not make its release the owner\'s', () => {
  for (const how of ['key', 'name']) {
    const t = runnerWorld();
    const id = t.newJob('Never released');
    const betaKey = fs.readFileSync(t.beta.git('config', 'user.signingkey') + '.pub', 'utf8').split(/\s+/).slice(0, 2).join(' ');
    forge(t.beta, id, () => {
      if (how === 'key') edit(t.beta, 'allowed_signers', s => `${s}owner@evil namespaces="git" ${betaKey}\n`);
      else edit(t.beta, 'space.json', s => s.replace('"owner": "owner"', '"owner": "beta"'));
    });
    const evil = how === 'key' ? { ...t.beta, env: { ...t.beta.env, SOLOS_EXECUTOR: 'owner@evil' }, run: a => t.beta.run(a, { env: { SOLOS_EXECUTOR: 'owner@evil' } }) } : t.beta;
    ok(evil.run(['job', 'go', id]), `${how}: the command itself takes it`);
    const before = t.starts().length;
    nothing(t, t.runner('work'), /is not signed by owner|does not stand/, how);
    assert.equal(t.starts().length, before, how);
    t.w.cleanup();
  }
});

test('leftovers: a session that ends with uncommitted files has them stashed, the job told, and the usual ending follows', () => {
  const t = runnerWorld();
  const id = t.newJob('Scratch'); t.release(id);
  assert.equal(t.runner('scratch').json.ending, 'crashed');
  assert.equal(t.alpha.git('status', '--porcelain'), '');
  assert.match(t.alpha.git('stash', 'list'), new RegExp(`solos runner: ${id} `));
  assert.equal(t.alpha.git('show', 'stash@{0}:scratch-notes.md'), 'half a thought', 'nothing is dropped');
  assert.match(body(t, id), /\(note\): The session left uncommitted changes in alpha@box's checkout, so the runner moved them to the git stash "solos runner: /);
  assert.equal(t.runner('scratch').json.ending, 'crashed', 'resumed once, as for any crash');
  assert.match(body(t, id), /\(question\): The runner started alpha@box/);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

test('leftovers in the job file while the owner writes to it: no conflict, whether the edit is left or already conflicted', async () => {
  for (const mode of ['edit-hold', 'stash-conflict']) {
    const t = runnerWorld();
    const id = t.newJob('Edits'); t.release(id);
    const run = t.runnerAsync(mode);
    await until(() => fs.existsSync(t.go + '.edited'), 'the edit');
    t.sync(t.owner); ok(t.owner.run(['note', id, 'while you work']));
    fs.writeFileSync(t.go, '');
    const r = await run;
    assert.equal(r.json.ending, 'crashed', r.stdout + r.stderr);
    assert.equal(t.alpha.git('status', '--porcelain'), '', mode);
    assert.match(t.alpha.git('stash', 'list'), /solos runner: /);
    assert.match(t.alpha.git('show', `stash@{0}:${fileOf(t.alpha, id)}`), /unsaved line/, 'the edit is kept');
    const text = body(t, id);
    assert.match(text, /while you work/); assert.match(text, /left uncommitted changes/); assert.doesNotMatch(text, /unsaved line|<<<<<<</);
    assert.equal(t.runner('work').json.ending, 'done', `${mode}: the owed resume`);
    assert.equal(t.check(t.alpha).json.ok, true);
    t.w.cleanup();
  }
});

test('leftovers: a time limit that kills an agent mid-edit, with git\'s own lock left behind', () => {
  const t = runnerWorld();
  const id = t.newJob('Slow edit'); t.release(id);
  assert.equal(t.runner('edit-sleep', ['--minutes', '0.25']).json.ending, 'timed-out');
  assert.equal(t.alpha.git('status', '--porcelain'), '');
  assert.match(body(t, id), /left uncommitted changes/);
  assert.equal(t.runner('work').json.ending, 'done');
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

test('leftovers: a runner restarted over what its cut-short session left', async () => {
  const t = runnerWorld();
  const id = t.newJob('Cut short'); t.release(id);
  const env = { ...t.alpha.env, FAKE: 'edit-hold', FAKE_LOG: t.log, FAKE_CLI: CLI, FAKE_GO: t.go };
  const p = spawn(process.execPath, [CLI, 'runner', '--once', '--json'], { cwd: t.alpha.space, env, stdio: 'ignore' });
  await until(() => fs.existsSync(t.go + '.edited'), 'the edit');
  p.kill('SIGKILL'); await new Promise(r => p.on('close', r));
  assert.equal(t.runner('work').json.ending, 'done');
  assert.equal(t.alpha.git('status', '--porcelain'), '');
  assert.match(t.alpha.git('stash', 'list'), new RegExp(`solos runner: ${id} `));
  assert.match(body(t, id), /left uncommitted changes/);
  assert.deepEqual(t.runs(t.alpha).map(l => l.ending), ['cut-short', 'done']);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

// The restore rule: whatever a session leaves, the checkout is back on its branch, clean and level with its remote,
// every commit the session made is on the remote or under a ref of the runner's, and the job is told what was saved.
const run = (...a) => ['run', ...a];
const made = ['made'];
const commit = (file, line = file) => [['write', file, line], run('add', file), run('commit', '-qm', file), made];
const detach = run('checkout', '-q', '--detach');
const branch = name => run('checkout', '-qb', name);
const main = run('checkout', '-q', 'main');
const LEFT = {
  'a hand commit with no Job: trailer': commit('code.txt'),
  'a hand edit of the job file, committed': [['write', '$F', 'more'], run('commit', '-qam', 'edit'), made],
  'a commit on a new branch': [branch('side'), ...commit('s.txt')],
  'no branch': [detach],
  'a commit on no branch': [detach, ...commit('d.txt')],
  'its branch deleted': [branch('side2'), run('branch', '-qD', 'main')],
  'its upstream unset, then a commit': [run('branch', '--unset-upstream'), ...commit('u.txt')],
  'a merge commit': [branch('m'), ...commit('m.txt'), main, ...commit('n.txt'), run('merge', '-q', '--no-edit', 'm'), made],
  'its branch reset behind the remote': [run('reset', '-q', '--hard', 'HEAD~2')],
  'a rebase stopped on a conflict': [branch('o'), ...commit('c.txt', 'a'), main, ...commit('c.txt', 'b'), run('rebase', '-q', 'o')],
  'a commit, then more edits': [...commit('e.txt'), ['write', 'e.txt', 'more'], ['write', 'new.txt', 'new']],
};

test('restore: whatever a session leaves, the checkout is back, nothing is lost and the job is told', { timeout: 900000 }, () => {
  const t = runnerWorld();
  const MADE = path.join(t.w.root, 'made');
  const g = (...a) => t.alpha.git(...a);
  const contains = (ref, sha) => gitSpawn(['merge-base', '--is-ancestor', sha, ref], { cwd: t.alpha.space }).status === 0;
  for (const [what, steps] of Object.entries(LEFT)) {
    const id = t.newJob(what); t.release(id);
    fs.writeFileSync(MADE, '');
    const r = t.runner('mess', [], { MESS: JSON.stringify(steps), MADE });
    assert.equal(r.code, 0, `${what}: ${r.stdout}${r.stderr}`); assert.equal(r.json.ending, 'done', what);
    assert.equal(g('symbolic-ref', '--short', 'HEAD'), 'main', what);
    assert.equal(g('status', '--porcelain', '--untracked-files=all'), '', what);
    assert.equal(g('rev-parse', 'HEAD'), remote(t.alpha), `${what}: level with the remote, so the runs line is pushed`);
    const refs = g('for-each-ref', '--format=%(refname)', 'refs/solos-runner/').split('\n').filter(Boolean);
    for (const sha of fs.readFileSync(MADE, 'utf8').split('\n').filter(Boolean))
      assert.ok(['origin/main', ...refs].some(ref => contains(ref, sha)), `${what}: commit ${sha} is lost`);
    if (what !== 'its branch reset behind the remote') // all of it is on the remote: nothing to save or tell
      assert.match(body(t, id), /\(note\): The session left (?!alpha@box's checkout in a state)/, what);
    assert.equal(t.runs(t.alpha).filter(l => l.job === id).length, 1, what);
  }
  const c = t.check(t.alpha);
  assert.equal(c.json.ok, true, JSON.stringify(c.json.problems));
  t.w.cleanup();
});

test('restore: a commit that passes the check is the worker\'s work: kept and pushed, with nothing set aside', { timeout: 600000 }, () => {
  const t = runnerWorld();
  const id = t.newJob('Hand commit'); t.release(id);
  const MESS = JSON.stringify([['write', 'work.txt', 'work'], run('add', 'work.txt'), run('commit', '-qm', 'Do the work', '-m', 'Job: $ID')]);
  assert.equal(t.runner('break', [], { MESS }).json.ending, 'crashed');
  t.sync(t.owner);
  assert.equal(t.owner.read('work.txt'), 'work\n');
  assert.equal(t.alpha.git('for-each-ref', 'refs/solos-runner/'), '');
  assert.doesNotMatch(body(t, id), /The session left/);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

test('restore: a commit that cannot go on top of what the owner wrote meanwhile is saved, and the owner\'s note stays', { timeout: 600000 }, async () => {
  const t = runnerWorld();
  const id = t.newJob('Meanwhile'); t.release(id);
  const MESS = JSON.stringify([['write', '$F', 'unpushed line'], run('commit', '-qam', 'hand'), ['wait']]);
  const going = t.runnerAsync('break', [], { MESS });
  await until(() => fs.existsSync(t.go + '.waiting'), 'the commit');
  t.sync(t.owner); ok(t.owner.run(['note', id, 'while you work']));
  fs.writeFileSync(t.go, '');
  assert.equal((await going).json.ending, 'crashed');
  assert.equal(t.alpha.git('status', '--porcelain'), '');
  assert.equal(t.alpha.git('rev-parse', 'HEAD'), remote(t.alpha));
  const ref = t.alpha.git('for-each-ref', '--format=%(refname)', 'refs/solos-runner/');
  assert.match(t.alpha.git('show', `${ref}:${fileOf(t.alpha, id)}`), /unpushed line/, 'the commit is kept');
  const text = body(t, id);
  assert.match(text, /while you work/); assert.match(text, /saved them as refs\/solos-runner\//); assert.doesNotMatch(text, /unpushed line/);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

test('restore: nothing is reset while the remote cannot be reached; it is done once it can', { timeout: 600000 }, () => {
  const t = runnerWorld();
  const id = t.newJob('Offline'); t.release(id);
  const url = t.alpha.git('remote', 'get-url', 'origin');
  const MESS = JSON.stringify([branch('side'), ...commit('s.txt').slice(0, -1), ['write', 'loose.txt', 'loose'], ['move', url, `${url}.away`]]);
  assert.equal(t.runner('break', [], { MESS }).json.ending, 'crashed');
  const left = () => [t.alpha.git('symbolic-ref', '--short', 'HEAD'), t.alpha.git('status', '--porcelain'), t.alpha.git('stash', 'list')];
  assert.deepEqual(left(), ['side', '?? loose.txt', ''], 'untouched');
  nothing(t, t.runner('work'), /cannot be reached/, 'offline');
  assert.deepEqual(left(), ['side', '?? loose.txt', '']);
  fs.renameSync(`${url}.away`, url);
  const r = t.runner('work');
  assert.equal(r.json.ending, 'done', `the owed resume: ${r.stdout}${r.stderr}`);
  assert.equal(t.alpha.git('symbolic-ref', '--short', 'HEAD'), 'main');
  assert.match(body(t, id), /saved them as refs\/solos-runner\//);
  assert.equal(t.check(t.alpha).json.ok, true);
  t.w.cleanup();
});

// The backstop: a checkout the runner cannot clean up, in ways it was not written for. The held job still gets its
// question, signed as the executor, and the clone it went through is removed.
// Each: the steps that break the checkout, and a check that it is still broken, so a break that did not take or did not
// last fails as that and not as a missing note. The index is overwritten: git skips bytes appended to it whenever the
// old checksum happens to read as the name of an optional extension.
const UNUSABLE = {
  'a tracked edit beside a file that cannot be read': [[['write', 'AGENTS.md', 'edit'], ['write', 'secret.bin', 's'], ['hide', 'secret.bin']],
    m => { assert.match(m.read('AGENTS.md'), /^edit$/m); assert.throws(() => m.read('secret.bin'), { code: 'EACCES' }); }],
  'a corrupt index': [[['overwrite', '.git/index', 'garbage']],
    m => assert.notEqual(gitSpawn(['status'], { cwd: m.space }).status, 0, 'the index is still readable')],
  'a nested repository left behind': [[run('init', '-q', 'dep'), ['write', 'dep/f', 'x']],
    m => assert.match(m.git('status', '--porcelain'), /^\?\? dep\/$/m)],
  'a remote that is not there': [[run('remote', 'set-url', 'origin', '/nonexistent/repo.git')],
    m => assert.equal(m.git('remote', 'get-url', 'origin'), '/nonexistent/repo.git')],
  'a push address that is not there': [[run('remote', 'set-url', '--push', 'origin', '/nonexistent/repo.git')],
    m => assert.equal(m.git('remote', 'get-url', '--push', 'origin'), '/nonexistent/repo.git')],
  'a signing key that is not there': [[run('config', 'user.signingkey', '/nonexistent')],
    m => assert.equal(m.git('config', 'user.signingkey'), '/nonexistent')],
};
for (const [what, [steps, stillBroken]] of Object.entries(UNUSABLE)) {
  test(`backstop: ${what}: the question reaches the job through a temporary clone`, { timeout: 600000 }, () => {
    const t = runnerWorld();
    const id = t.newJob('Unusable'); t.release(id);
    const TMPDIR = path.join(t.w.root, 'tmp'); fs.mkdirSync(TMPDIR);
    const r = t.runner('break', [], { MESS: JSON.stringify(steps), TMPDIR });
    assert.equal(r.code, 0, r.stdout + r.stderr); assert.equal(r.json.ending, 'crashed');
    stillBroken(t.alpha);
    const text = body(t, id);
    assert.match(text, /\(note\): The session left alpha@box's checkout in a state the runner cannot clean up/);
    assert.match(text, /\(question\): The runner started alpha@box/);
    assert.equal(t.show(t.owner, id).status, 'waiting');
    nothing(t, t.runner('work', [], { TMPDIR }), /cannot clean up/, 'next turn');
    assert.equal(body(t, id), text, 'one note, one question');
    assert.equal(t.starts().length, 1);
    assert.deepEqual(fs.readdirSync(TMPDIR).filter(f => f.startsWith('solos-')), [], 'clones are removed');
    const c = t.check(t.owner);
    assert.equal(c.json.ok, true, JSON.stringify(c.json.problems));
    t.w.cleanup();
  });
}

// A checkout that passes for healthy and still cannot commit: the runs line waits, and does not stop what is owed.
test('backstop: a branch that cannot be written: the runs lines wait and the question still arrives', { timeout: 600000 }, () => {
  const t = runnerWorld();
  const id = t.newJob('Cannot commit'); t.release(id);
  const MESS = JSON.stringify([['write', '.git/refs/heads/main.lock', '']]);
  const lock = path.join(t.alpha.space, '.git/refs/heads/main.lock');
  for (let i = 0; i < 2; i++) {
    const r = t.runner('break', [], { MESS }); assert.equal(r.code, 0, r.stdout + r.stderr); assert.equal(r.json.ending, 'crashed');
    assert.ok(fs.existsSync(lock), 'the branch is still locked');
    assert.equal(t.alpha.git('status', '--porcelain'), '', 'the line that could not be committed is not left in the checkout');
  }
  assert.match(body(t, id), /\(question\): The runner started alpha@box/);
  assert.equal(t.state().pending.length, 2);
  assert.equal(t.check(t.owner).json.ok, true);
  fs.rmSync(lock);
  assert.equal(t.runner('work').code, 0);
  assert.deepEqual(t.runs(t.owner).map(l => l.ending), ['crashed', 'crashed']);
  t.w.cleanup();
});

test('at max_workers the runner names the claims that fill it', () => {
  const t = runnerWorld({ max_workers: 1 });
  const a = t.newJob('In review', '--review'); t.release(a);
  assert.equal(t.runner('work').json.ending, 'review');
  const b = t.newJob('Next'); t.release(b);
  nothing(t, t.runner('work'), new RegExp(`already holds 1 of max_workers 1 \\(${a} review\\), so ${b} waits`), 'at the bound');
  t.w.cleanup();
});

test('a refused launch command puts one note on the job, and does not stop other jobs', () => {
  const t = runnerWorld();
  const bad = t.newJob('Needs a model', '--priority', '1'); t.release(bad);
  t.sync(t.owner);
  edit(t.owner, fileOf(t.owner, bad), s => s.replace(/^model: .*$/m, 'model: sonnet'));
  const ex = JSON.parse(t.owner.read('executors.json'));
  ex.executors['alpha@box'].models = { sonnet: 'claude-sonnet-5-5' };
  edit(t.owner, 'executors.json', () => JSON.stringify(ex, null, 2) + '\n');
  t.owner.git('commit', '-q', '--no-verify', '-am', 'a model the entry cannot take'); t.owner.git('push', '-q');
  t.sync(t.alpha); // executors.json is read as the turn starts
  for (let i = 0; i < 2; i++) nothing(t, t.runner('work'), /Cannot start T\d+: alpha@box cannot choose a model/, 'refused');
  assert.equal((body(t, bad).match(/\(note\): The runner cannot start/g) || []).length, 1, 'one note');
  const good = t.newJob('Fine'); t.release(good);
  assert.equal(t.runner('work').json.job, good);
  t.w.cleanup();
});

// Many runners at once, calling the lock itself, with and without a dead runner's lock to take over.
test('the lock lets exactly one runner in, however many arrive together, over a stale lock too', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-test-lock-'));
  const script = path.join(dir, 'take.mjs');
  fs.writeFileSync(script, `import { Runner } from ${JSON.stringify(new URL('../cli/lib/runner.mjs', import.meta.url).href)};
import fs from 'node:fs';
const [dir, at] = process.argv.slice(2);
while (Date.now() < Number(at));
const r = Object.assign(Object.create(Runner.prototype), { dir, space: { name: 'test' }, exec: 'alpha@box' });
try { r.lock(); } catch (e) { if (e.code !== 1) throw e; process.exit(1); }
setTimeout(() => process.exit(0), 1500);
`);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  for (let round = 0; round < 12; round++) {
    const d = path.join(dir, `r${round}`); fs.mkdirSync(d);
    if (round % 2) fs.writeFileSync(path.join(d, 'lock.1'), String(dead));
    const at = String(Date.now() + 700);
    const codes = await Promise.all(Array.from({ length: 12 }, () => new Promise(r => spawn(process.execPath, [script, d, at], { stdio: 'inherit', timeout: 20000, killSignal: 'SIGKILL' })
      .on('close', (code, signal) => r(signal ? 99 : code))))); // 99: never got an answer, killed
    assert.deepEqual(codes.sort(), [0, ...Array(11).fill(1)], `round ${round}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
