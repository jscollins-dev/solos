import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world } from './helpers.mjs';

const EXECUTORS = {
  'owner@m0': { areas: ['*'], tier: 'build', ship: true, max_workers: 1 },
  'alpha@box': { areas: ['*'], tier: 'build', ship: false, max_workers: 2, user: 'alpha', host: 'box-host',
    model: 'opus', models: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', fable: { id: 'claude-fable-5-2', expensive: true, max_jobs: 1 } },
    interactive: ['claude-run', '--model', '{model}', '{prompt}'], headless: ['claude-run', '-p', '--model', '{model}', '{prompt}'] },
  'bot@cloud': { areas: ['marketing'], tier: 'build', ship: false, max_workers: 1 },
};

// A stand-in for rex: logs each call as a JSON line and lists no sessions.
function fakeRex(dir) {
  const log = path.join(dir, 'rex.log'); const bin = path.join(dir, 'rex');
  // After its first session new, it reports the session and one earlier tab per job, so the close path runs.
  fs.writeFileSync(bin, `#!/bin/sh\nnode -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2))+"\\n")' "${log}" "$@"\ncase "$*" in *"session ls"*) if grep -q '"session","new"' "${log}"; then echo '{"sessions":[{"label":"test"}]}'; else echo '{"sessions":[]}'; fi;; *"window ls"*) echo '{"windows":[{"label":"T1","window_id":"window:old"}]}';; esac\n`, { mode: 0o755 });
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
  assert.deepEqual(cmd.slice(-4, -1), ['claude-run', '--model', 'claude-opus-5-5']);
  assert.match(cmd.at(-1), new RegExp(`You are working job test/${id}\\. Run \`solos start ${id}\``));
  assert.match(o.git('log', '-1', '--format=%B'), new RegExp(`^Reserve ${id}: for alpha@box \\(opus\\)[\\s\\S]*Event: reserved`));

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
  assert.equal(work([id2, '--no-rex']).code, 0);
  const id3 = o.run(['job', 'new', '--area', 'development', 'Third']).json.id;
  const busy = work([id3]);
  assert.equal(busy.code, 1); assert.match(busy.json.error, /max_workers is 2/);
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
  const calls = rex.calls().slice(before);
  const opened = calls.findIndex(c => c.includes('new') && c.includes('window'));
  const closed = calls.findIndex(c => c.includes('close'));
  assert.ok(opened >= 0, 'a new tab was opened'); assert.match(calls[opened].at(-1), new RegExp(`solos start ${id}`));
  assert.ok(closed > opened, 'the old tab is closed only after the new one opens'); assert.ok(calls[closed].includes('window:old'));
  const s = a.run(['start', id]);
  ok(s); assert.equal(s.json.job.status, 'in-progress');
  ok(a.run(['checkpoint', id, 'Wrote the report']));
  ok(a.run(['job', 'done', id, 'Report written']));
  const ret = o.run(['job', 'return', id, 'Shorter please'], { env });
  ok(ret); assert.equal(ret.json.launched, true);
  w.cleanup();
});

test('models: the job model is used; fable needs the owner, --expensive, and one job at a time', () => {
  const { w, o, a, rex, work } = setup();
  const lastWindow = () => rex.calls().filter(c => c.includes('window') && c.includes('new')).at(-1);
  const modelOf = c => c[c.indexOf('--model') + 1];
  const env = { SOLOS_REX: rex.bin };

  const s1 = o.run(['job', 'new', '--area', 'development', '--model', 'sonnet', 'Quick check']).json.id;
  assert.equal(work([s1]).code, 0); assert.equal(modelOf(lastWindow()), 'claude-sonnet-5-5');
  assert.equal(o.run(['job', 'drop', s1, 'Done testing']).code, 0);

  assert.equal(o.run(['job', 'new', '--area', 'development', '--model', 'gpt', 'X']).code, 2);
  let r = o.run(['job', 'new', '--area', 'development', '--model', 'fable', 'Big build']);
  assert.equal(r.code, 1); assert.match(r.json.error, /expensive/); assert.match(r.json.fix, /--expensive/);
  r = a.run(['job', 'new', '--area', 'development', '--model', 'fable', '--expensive', 'Sneaky']);
  assert.equal(r.code, 1); assert.match(r.json.error, /Only owner/);
  const f1 = o.run(['job', 'new', '--area', 'development', '--model', 'fable', '--expensive', 'Big build']).json.id;
  r = o.run(['job', 'work', f1], { env });
  assert.equal(r.code, 0, r.stdout); assert.equal(r.json.model, 'fable'); assert.equal(modelOf(lastWindow()), 'claude-fable-5-2');
  assert.equal(o.run(['job', 'work', f1, '--no-rex']).json.expensive, true);

  // A second fable job is refused while the first is active; one-off --model fable on job work needs --expensive too.
  const f2 = o.run(['job', 'new', '--area', 'development', 'Another']).json.id;
  r = o.run(['job', 'work', f2, '--model', 'fable'], { env });
  assert.equal(r.code, 1); assert.match(r.json.fix, /--expensive/);
  r = o.run(['job', 'edit', f2, '--model', 'fable', '--expensive']);
  assert.equal(r.code, 0, r.stdout);
  r = o.run(['job', 'work', f2, '--by', 'alpha@box'], { env });
  assert.equal(r.code, 1); assert.match(r.json.error, /already in use on/);
  assert.equal(o.run(['job', 'show', f2]).json.job.claimed_by, 'none', 'the refused job was not reserved');
  const c = o.run(['check']);
  assert.equal(c.code, 0, 'model is a valid job field: ' + c.stdout);
  w.cleanup();
});

test('goals from an editor; return --model switches model; approve closes the job tab', () => {
  const { w, o, a, rex, id, work } = setup();
  const ok = r => { assert.equal(r.code, 0, r.stdout + r.stderr); return r.json; };
  // An "editor" that appends a line to whatever it is given.
  const ed = path.join(w.root, 'ed.sh');
  fs.writeFileSync(ed, '#!/bin/sh\nprintf "Second line from the editor.\\n" >> "$1"\n', { mode: 0o755 });
  const env = { SOLOS_REX: rex.bin, SOLOS_EDITOR: ed };

  const made = ok(o.run(['job', 'new', '--area', 'development', 'Long brief', '--goal', 'First line.'], { env }));
  assert.match(fs.readFileSync(path.join(o.space, made.path), 'utf8'), /## Goal\n\nFirst line\.\n\n## Done means/);
  ok(o.run(['job', 'edit', made.id, '--goal'], { env }));
  const goal = ok(o.run(['job', 'show', made.id])).path;
  assert.match(fs.readFileSync(path.join(o.space, goal), 'utf8'), /## Goal\n\nFirst line\.\n\nSecond line from the editor\./, 'the editor starts from the current goal');

  ok(o.run(['job', 'edit', id, '--review']));
  ok(work([id]));
  ok(a.run(['start', id])); ok(a.run(['checkpoint', id, 'Did it'])); ok(a.run(['job', 'done', id, 'Done']));
  const ret = ok(o.run(['job', 'return', id, 'Again, quicker', '--model', 'sonnet'], { env }));
  assert.equal(ret.model, 'sonnet');
  assert.match(ret.command.at(-1), /returned it with changes to make: "Again, quicker"\. Make these changes to the work itself/);
  ok(a.run(['start', id])); ok(a.run(['checkpoint', id, 'Again'])); ok(a.run(['job', 'done', id, 'Done again']));
  const before = rex.calls().length;
  const ap = ok(o.run(['job', 'approve', id], { env }));
  assert.equal(ap.tabs_closed, 1);
  assert.ok(rex.calls().slice(before).some(c => c.includes('close') && c.includes('window:old')));
  w.cleanup();
});

test('the owner is pointed at job work, and told plainly when start claims a job for them', () => {
  const { w, o } = setup();
  const r = o.run(['job', 'new', '--area', 'development', 'Owner job']);
  assert.ok(r.json.next.some(n => n.includes('solos job work')) && !r.json.next.some(n => n.startsWith('solos start')));
  const s = o.run(['start', r.json.id]);
  assert.equal(s.code, 0); assert.equal(s.json.owner_claim, true);
  w.cleanup();
});
