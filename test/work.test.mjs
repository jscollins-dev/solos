import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world } from './helpers.mjs';

const EXECUTORS = {
  'owner@m0': { areas: ['*'], tier: 'build', ship: true, max_workers: 1 },
  'alpha@box': { areas: ['*'], tier: 'build', ship: false, max_workers: 1, user: 'alpha', host: 'box-host',
    interactive: ['claude-run', '{prompt}'], headless: ['claude-run', '-p', '{prompt}'] },
  'bot@cloud': { areas: ['marketing'], tier: 'build', ship: false, max_workers: 1 },
};

// A stand-in for rex: logs each call as a JSON line and lists no sessions.
function fakeRex(dir) {
  const log = path.join(dir, 'rex.log'); const bin = path.join(dir, 'rex');
  fs.writeFileSync(bin, `#!/bin/sh\nnode -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2))+"\\n")' "${log}" "$@"\ncase "$*" in *"session ls"*) echo '{"sessions":[]}';; esac\n`, { mode: 0o755 });
  return { bin, calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [] };
}

function setup() {
  const w = world({ executors: EXECUTORS });
  const o = w.machine('owner@m0'); const a = w.machine('alpha@box');
  const rex = fakeRex(w.root);
  const id = o.run(['job', 'new', '--area', 'development', 'Migrate a site']).json.id;
  return { w, o, a, rex, id, work: (args) => o.run(['job', 'work', ...args], { env: { SOLOS_REX: rex.bin } }) };
}

test('job work reserves the job and opens a Rex tab on the executor host, as its user, in its checkout', () => {
  const { w, o, a, rex, id, work } = setup();
  const r = work([id]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.by, 'alpha@box'); assert.equal(r.json.launched, true); assert.equal(r.json.host, 'box-host');
  const [ls, sess, win] = rex.calls();
  assert.deepEqual(ls, ['-S', 'box-host', 'session', 'ls', '--json']);
  assert.deepEqual(sess, ['-S', 'box-host', 'session', 'new', 'test']);
  assert.deepEqual(win.slice(0, 7), ['-S', 'box-host', 'window', 'new', '-s', 'test', id]);
  const cmd = win.slice(win.indexOf('--') + 1);
  assert.deepEqual(cmd.slice(0, 5), ['sudo', '-u', 'alpha', '-H', '--']);
  assert.equal(cmd.at(-2), 'claude-run');
  assert.match(cmd.at(-1), new RegExp(`You are working job test/${id}\\. Run \`solos start ${id}\``));
  assert.match(o.git('log', '-1', '--format=%B'), new RegExp(`^Reserve ${id}: for alpha@box[\\s\\S]*Event: reserved`));

  // The agent accepts it with solos start: in-progress, a real session.
  const s = a.run(['start', id]);
  assert.equal(s.code, 0, s.stderr);
  assert.equal(s.json.job.status, 'in-progress'); assert.notEqual(s.json.session, 'handoff');
  w.cleanup();
});

test('job work refuses non-owners, busy executors and held jobs; --no-rex prints the command', () => {
  const { w, o, a, rex, id, work } = setup();
  const byAgent = a.run(['job', 'work', id], { env: { SOLOS_REX: rex.bin } });
  assert.equal(byAgent.code, 1); assert.match(byAgent.json.error, /Only owner/);

  const p = work([id, '--no-rex']);
  assert.equal(p.code, 0, p.stderr); assert.equal(p.json.launched, false);
  assert.match(p.stdout, /claude-run/);
  assert.equal(rex.calls().length, 0);
  assert.equal(work([id, '--no-rex']).code, 0, 'running it again on a reserved job just starts it again');

  const id2 = o.run(['job', 'new', '--area', 'development', 'Second']).json.id;
  const busy = work([id2]);
  assert.equal(busy.code, 1); assert.match(busy.json.error, /max_workers is 1/);
  w.cleanup();
});

test('job work for an executor with no launch entry only reserves', () => {
  const { w, o, work } = setup();
  const id = o.run(['job', 'new', '--area', 'marketing', 'Post']).json.id;
  const r = work([id, '--by', 'bot@cloud']);
  assert.equal(r.code, 0, r.stderr); assert.equal(r.json.launched, false);
  assert.match(r.json.next.join(' '), new RegExp(`solos start ${id}`));
  w.cleanup();
});

test('ask stops the agent; job answer and job return start it again in a fresh tab, closing the old one', () => {
  const { w, o, a, rex, id, work } = setup();
  assert.equal(o.run(['job', 'edit', id, '--review']).code, 0);
  assert.equal(work([id]).code, 0);
  const ok = r => assert.equal(r.code, 0, r.stdout + r.stderr);
  ok(a.run(['start', id]));
  const q = a.run(['ask', id, 'Blog too?']);
  ok(q); assert.match(q.json.next.join(' '), /stop here/);
  assert.equal(a.run(['checkpoint', id, 'still here']).code, 1, 'the asking session no longer holds the job');
  const before = rex.calls().length;
  const env = { SOLOS_REX: rex.bin };
  const ans = o.run(['job', 'answer', id, 'Main page only'], { env });
  ok(ans); assert.equal(ans.json.launched, true);
  const win = rex.calls().slice(before).find(c => c.includes('new') && c.includes('window'));
  assert.ok(win, 'a new tab was opened'); assert.match(win.at(-1), new RegExp(`solos start ${id}`));
  const s = a.run(['start', id]);
  ok(s); assert.equal(s.json.job.status, 'in-progress');
  ok(a.run(['checkpoint', id, 'Wrote the report']));
  ok(a.run(['job', 'done', id, 'Report written']));
  const ret = o.run(['job', 'return', id, 'Shorter please'], { env });
  ok(ret); assert.equal(ret.json.launched, true);
  w.cleanup();
});
