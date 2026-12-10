// The commit allowlist (cli/lib/allowlist.mjs): `solos check --commits` judges every non-owner Via: solos commit by its Event:.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world } from './helpers.mjs';
import { checkResult } from './check-result.mjs';
import { gitAs, edit } from './helpers-c.mjs';
import { ALLOWLIST, ANY, FROM_STEP, Unplanned } from '../cli/lib/allowlist.mjs';
import { EVENTS } from '../cli/lib/events.mjs';

const ok = (r, msg = '') => { assert.equal(r.code, 0, msg + (r.stdout || '') + (r.stderr || '')); return r.json; };
const head = m => m.git('rev-parse', 'HEAD');

function signWith(w, m, name) {
  const key = path.join(w.root, `${name}.key`);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key]);
  m.git('config', 'gpg.format', 'ssh');
  m.git('config', 'user.signingkey', key);
  m.git('config', 'commit.gpgsign', 'true');
  return fs.readFileSync(key + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
}
const commit = (m, msg) => { const r = gitAs(m, ['commit', '-q', '--no-verify', '-a', '-m', msg]); assert.equal(r.code, 0, r.stderr); };
// A commit that claims to come from solos, as a hand-forged one would.
const forge = (m, id, event, subject = 'Forged') => commit(m, `${subject} ${id}\n\nJob: ${id}\nEvent: ${event}\nExecutor: ${m.executor}\nVia: solos`);
const found = (m, base) => { const r = m.run(['check', '--commits', `${base}..HEAD`]); return checkResult(r).problems.map(p => `${p.subject}: ${p.problem}`); };

// owner, alpha and beta, each signing; the space has a pipeline, and beta is a relay.
function signedWorld() {
  const w = world();
  const owner = w.machine('owner@m0'); const alpha = w.machine('alpha@m1'); const beta = w.machine('beta@m2');
  const keys = { 'owner@m0': signWith(w, owner, 'owner'), 'alpha@m1': signWith(w, alpha, 'alpha'), 'beta@m2': signWith(w, beta, 'beta') };
  edit(owner, 'allowed_signers', () => Object.entries(keys).map(([p, k]) => `${p} namespaces="git" ${k}`).join('\n') + '\n');
  edit(owner, 'space.json', s => { const j = JSON.parse(s); j.relays = ['beta@m2']; return JSON.stringify(j, null, 2) + '\n'; });
  edit(owner, 'areas/development/pipelines/site/README.md', () => '---\ntitle: Site\nsteps:\n  - { id: build, title: Build it }\n  - { id: review, title: Review it, review_of: build }\n---\n');
  owner.git('add', '-A');
  commit(owner, 'Add signing keys, a relay and a pipeline');
  owner.git('push', '-q');
  alpha.git('pull', '-q'); beta.git('pull', '-q');
  return { w, owner, alpha, beta };
}
const sync = (...ms) => ms.forEach(m => m.git('pull', '-q', '--rebase'));

// ---- 2: one list, one entry per event ----

test('the allowlist has one entry for every event solos writes, and none for an event that does not exist', () => {
  assert.deepEqual(Object.keys(ALLOWLIST).sort(), [...EVENTS].sort());
  const known = new Set(['id', 'title', 'status', 'area', 'pipeline', 'project', 'client', 'parent', 'depends_on', 'review_of', 'priority', 'review', 'model',
    'updated', 'next', 'check', 'waiting_on', 'claimed_by', 'claimed_at', 'claim_session', 'step', 'gate', 'run']);
  for (const [event, e] of Object.entries(ALLOWLIST)) {
    const shape = Object.keys(e).filter(k => !['owner', 'by', 'from', 'when', 'needs', 'add', 'move', 'nextId', 'fields', 'lines', 'runs'].includes(k));
    assert.deepEqual(shape, [], `${event} has keys the checker does not read`);
    if (e.owner) { assert.deepEqual(Object.keys(e), ['owner'], `${event} is owner only and lists nothing else`); continue; }
    for (const k of [...Object.keys(e.fields || {}), ...Object.keys(e.add || {})]) assert.ok(known.has(k), `${event} names ${k}, which is not a job field`);
    for (const k of ['id', 'parent', 'area', 'step', 'gate']) assert.equal(e.fields?.[k], undefined, `${event} may change ${k} of an existing job`);
    for (const spec of Object.values(e.fields || {})) assert.ok(spec === ANY || typeof spec === 'symbol' || typeof spec === 'object');
    assert.ok(e.lines !== undefined && e.fields !== undefined, `${event} says which fields and lines it may touch`);
  }
  assert.deepEqual(Object.keys(ALLOWLIST).filter(k => ALLOWLIST[k].add).sort(), ['created', 'planned']);
  assert.deepEqual(Object.keys(ALLOWLIST).filter(k => ALLOWLIST[k].nextId).sort(), ['created', 'planned']);
});

// ---- 3: every command's commit passes ----

const CONFIG_ONLY = ['space', 'spaces', 'frozen', 'unfrozen']; // written outside a space's own history (space new, solos-config)

test('every job-changing command, run as a non-owner where it allows one, makes commits CI accepts', () => {
  const { w, owner, alpha, beta } = signedWorld();
  const base = head(alpha);
  const ran = new Set();
  const run = (m, ...args) => { ran.add(['job', 'space'].includes(args[0]) ? `${args[0]} ${args[1]}` : args[0]); return ok(m.run(args), args.join(' ')); };
  const big = `node -e "process.stdout.write('ok\\n'.repeat(4000))"`;

  // job new (by a non-owner, started, with a parent and a check), start, checkpoint, note, edit (fields, then a move to a project)
  const a1 = run(alpha, 'job', 'new', '--area', 'development', 'First job', '--start').id;
  run(alpha, 'checkpoint', a1, 'began');
  sync(beta); run(beta, 'note', a1, 'a thought from beta');
  run(alpha, 'job', 'edit', a1, '--title', 'First job, renamed', '--priority', '1', '--next', 'carry on', '--goal', 'Do it', '--depends-on', 'none');
  run(alpha, 'job', 'edit', a1, '--project', 'site');
  // ask, an owner answer, resume (takes the reservation up, and moves it back to in-progress), handoff, start, end, next
  run(alpha, 'ask', a1, 'Which way?');
  sync(owner); run(owner, 'job', 'answer', a1, 'Left', '--no-start');
  sync(alpha); run(alpha, 'resume', a1);
  run(alpha, 'checkpoint', a1, 'went left');
  run(alpha, 'handoff', a1, '--to', 'beta@m2', 'Over to you');
  sync(beta); run(beta, 'start', a1);
  run(beta, 'checkpoint', a1, 'carrying on');
  run(beta, 'end', a1);
  sync(alpha); run(alpha, 'next');
  run(alpha, 'checkpoint', a1, 'again');
  run(alpha, 'job', 'edit', a1, '--status', 'blocked', '--waiting-on', 'DNS propagation');
  run(alpha, 'job', 'edit', a1, '--status', 'in-progress');
  run(alpha, 'job', 'done', a1, 'Shipped');

  // The gate: two failures, the third escalates; the owner answers, then loosens the check; done moves the file with a large proof.
  const g = run(alpha, 'job', 'new', '--area', 'development', 'Gated', '--start', '--check', 'exit 1').id;
  run(alpha, 'checkpoint', g, 'work');
  for (let i = 0; i < 3; i++) assert.equal(alpha.run(['job', 'done', g, 'x']).code, 1);
  sync(owner); run(owner, 'job', 'answer', g, 'Loosen it', '--no-start');
  run(owner, 'job', 'edit', g, '--check', big);
  sync(alpha); run(alpha, 'resume', g);
  run(alpha, 'checkpoint', g, 'again');
  run(alpha, 'job', 'done', g, 'Passed');

  // A job in review: the owner returns it, then approves it. A child in review: its parent's holder returns it, then approves it.
  const r = run(alpha, 'job', 'new', '--area', 'development', 'Reviewed', '--start', '--review').id;
  run(alpha, 'checkpoint', r, 'work'); run(alpha, 'job', 'done', r, 'ready');
  sync(owner); run(owner, 'job', 'return', r, 'Fix it', '--no-start');
  sync(alpha); run(alpha, 'resume', r); run(alpha, 'checkpoint', r, 'fixed'); run(alpha, 'job', 'done', r, 'ready again');
  sync(owner); run(owner, 'job', 'approve', r);
  const p = run(alpha, 'job', 'new', '--area', 'development', 'Parent', '--start').id;
  const c = run(alpha, 'job', 'new', '--area', 'development', 'Child', '--parent', p, '--review').id;
  sync(beta); run(beta, 'start', c); run(beta, 'checkpoint', c, 'work'); run(beta, 'job', 'done', c, 'ready');
  sync(alpha); run(alpha, 'job', 'return', c, 'Fix it', '--no-start');
  sync(beta); run(beta, 'resume', c); run(beta, 'checkpoint', c, 'fixed'); run(beta, 'job', 'done', c, 'ready again');
  sync(alpha); run(alpha, 'job', 'approve', c);
  run(alpha, 'checkpoint', p, 'children done'); run(alpha, 'job', 'done', p, 'All done');

  // A relay records the owner's answer; a dropped job; the owner reopens, takes and reserves.
  const q = run(alpha, 'job', 'new', '--area', 'development', 'Question', '--start').id;
  run(alpha, 'ask', q, 'Left or right?');
  sync(beta); run(beta, 'job', 'answer', q, 'Left', '--relayed-from', 'owner');
  sync(alpha); run(alpha, 'resume', q); run(alpha, 'checkpoint', q, 'on it'); run(alpha, 'job', 'drop', q, 'not needed');
  sync(owner); run(owner, 'job', 'reopen', q, 'needed after all');
  sync(beta); run(beta, 'start', q); run(beta, 'checkpoint', q, 'mine');
  sync(owner); run(owner, 'job', 'take', q, 'taking over', '--to', 'alpha@m1');
  const o = run(owner, 'job', 'new', '--area', 'development', 'For a worker').id;
  run(owner, 'job', 'work', o, '--by', 'alpha@m1', '--no-rex');
  sync(alpha); run(alpha, 'start', o);

  // The owner releases a job to the runner, stops it and releases it again; alpha's runner starts an agent that never
  // takes the job, so it leaves a note and pushes a runs line.
  const rel = run(owner, 'job', 'new', '--area', 'development', 'For the runner').id;
  run(owner, 'job', 'go', rel); run(owner, 'job', 'go', rel, '--stop'); run(owner, 'job', 'go', rel);
  edit(owner, 'executors.json', s => { const j = JSON.parse(s); Object.assign(j.executors['alpha@m1'], { headless: [process.execPath, '-e', 'process.exit(0)'], max_workers: 9 }); return JSON.stringify(j, null, 2) + '\n'; });
  commit(owner, 'Give alpha a headless entry'); owner.git('push', '-q');
  sync(alpha); assert.equal(run(alpha, 'runner', '--once').ending, 'unclaimed');

  // job plan: the parent's holder adds the children and moves next-id in one commit.
  const site = run(owner, 'job', 'new', '--area', 'development', '--pipeline', 'site', 'Make the site').id;
  sync(alpha); run(alpha, 'start', site);
  assert.equal(run(alpha, 'job', 'plan', site).planned.length, 2);
  sync(alpha, beta, owner);

  // The range, by who signed what.
  const listing = alpha.git('-c', `gpg.ssh.allowedSignersFile=${path.join(alpha.space, 'allowed_signers')}`, 'log', '--reverse', '--format=%H%x1f%GS%x1f%(trailers:key=Event,valueonly,separator=)%x1f%(trailers:key=Via,valueonly,separator=)', `${base}..HEAD`)
    .split('\n').filter(Boolean).map(l => l.split('\x1f'));
  const by = {}; // event -> signers, for commits made through solos
  for (const [, signer, event, via] of listing) if (via.trim() === 'solos') (by[event.trim()] ||= new Set()).add(signer);
  const nonOwner = Object.keys(ALLOWLIST).filter(e => !ALLOWLIST[e].owner);
  const ownerOnly = Object.keys(ALLOWLIST).filter(e => ALLOWLIST[e].owner && !CONFIG_ONLY.includes(e) && e !== 'prefix'); // prefix has a test of its own
  for (const e of nonOwner) {
    assert.ok(by[e], `no commit with Event: ${e} in the run`);
    assert.ok([...by[e]].some(s => s !== 'owner@m0'), `Event: ${e} was only ever signed by the owner, who is exempt`);
  }
  for (const e of ownerOnly) assert.deepEqual([...by[e] || []], ['owner@m0'], `Event: ${e} is written by the owner only`);
  // The owner's own commits are exempt, so the claim of 'passes' is about the others: none of these was signed by the owner.
  const nonOwnerCommits = listing.filter(([, signer, , via]) => via.trim() === 'solos' && signer !== 'owner@m0').length;
  assert.ok(nonOwnerCommits >= 40, `only ${nonOwnerCommits} non-owner commits were checked`);

  // Shapes the run had to include: a move into a project folder, a move to done/, a large proof seen as delete + add, a commit with two jobs.
  const names = alpha.git('log', '--reverse', '--name-status', '--format=@@%s', `${base}..HEAD`);
  assert.match(names, /@@Edit \S+: title, next, priority, goal, depends_on\n\nM\t/, 'job edit --title keeps the file name, so it is not a move');
  assert.match(names, /^R\d+\t\S+\/jobs\/\S+\tprojects\/site\/jobs\/\S+$/m, 'a job edit that moves the file to a project');
  assert.match(names, /^R\d+\t\S+\/jobs\/\S+\t\S+\/jobs\/done\/\S+$/m, 'a job done that moves the file to done/');
  assert.match(names, /@@Finish \S+: Passed\n\nD\t\S+\/jobs\/\S+\nA\t\S+\/jobs\/done\/\S+/, 'a large proof that git sees as a delete and an add');
  assert.match(names, /@@Plan \S+: 2 jobs[^\n]*\n\n(?:[AM]\t[^\n]+\n){3}[AM]\t/, 'job plan changes two new jobs, its parent and next-id in one commit');

  const r1 = alpha.run(['check', '--commits', `${base}..HEAD`]);
  assert.equal(r1.code, 0, JSON.stringify(checkResult(r1).problems));
  assert.equal(r1.json.ok, true);
  assert.deepEqual(r1.json.problems, []);
  assert.ok(r1.json.checked >= listing.length - 1);
  // The commands covered, for the record.
  assert.deepEqual([...ran].sort(), ['checkpoint', 'end', 'handoff', 'job answer', 'job approve', 'job drop', 'job edit', 'job done', 'job go', 'job new', 'job plan', 'job reopen',
    'job return', 'job take', 'job work', 'next', 'note', 'resume', 'ask', 'start', 'runner'].sort());
  w.cleanup();
});

test('space prefix by the owner passes', () => {
  const { w, owner, alpha } = signedWorld();
  const id = ok(alpha.run(['job', 'new', '--area', 'development', 'Rename me'])).id;
  sync(owner);
  const base = head(owner);
  ok(owner.run(['space', 'prefix', 'test', 'TK']));
  sync(alpha);
  assert.deepEqual(found(alpha, base), []);
  assert.match(alpha.git('log', '-1', '--format=%B'), /^Event: prefix$/m);
  void id;
  w.cleanup();
});

// ---- the contract's replays and mismatches ----

// A held job with a check that failed twice: what the rename in issue #31 starts from. `twice` is the head after the failures.
function heldWithGate() {
  const t = signedWorld(); const { owner, alpha } = t;
  const id = ok(owner.run(['job', 'new', '--area', 'development', 'Gated', '--check', 'exit 1'])).id;
  const other = ok(owner.run(['job', 'new', '--area', 'development', 'Other'])).id;
  sync(alpha); ok(alpha.run(['start', id])); ok(alpha.run(['checkpoint', id, 'work']));
  for (let i = 0; i < 2; i++) assert.equal(alpha.run(['job', 'done', id, 'x']).json.round, i + 1);
  const file = alpha.git('ls-files', `*${id}-*.md`);
  return { ...t, id, other, file, base: alpha.git('rev-parse', 'HEAD~4'), twice: head(alpha) };
}
// The fresh T1 of the replay: no gate lines, check none, parent T2.
const fresh = (text, other) => text.replace(/^check: .*$/m, 'check: none').replace(/^parent: .*$/m, `parent: ${other}`).split('\n').filter(l => !/\(gate\)/.test(l)).join('\n');

test('issue #31: a Via: solos move of a job out of jobs/, then a fresh add of it, is refused', () => {
  const { w, alpha, id, other, file, base } = heldWithGate();
  const text = fs.readFileSync(path.join(alpha.space, file), 'utf8');
  fs.mkdirSync(path.join(alpha.space, 'parked'));
  alpha.git('mv', file, `parked/${path.basename(file)}`);
  forge(alpha, id, 'edited', 'Park');
  edit(alpha, file, () => fresh(text, other)); alpha.git('add', file);
  forge(alpha, id, 'created', 'Recreate');
  const all = found(alpha, base).join('\n');
  assert.match(all, new RegExp(`^Park ${id}: moves job file ${file.replace(/[.]/g, '\\.')} to parked/${path.basename(file).replace(/[.]/g, '\\.')}, which Event: edited may not`, 'm'));
  assert.match(all, new RegExp(`^Recreate ${id}: adds job file ${file.replace(/[.]/g, '\\.')}, but ${id} already existed earlier in this space's history`, 'm'));
  w.cleanup();
});

test('issue #31: a Via: solos move to another id\'s file name with id changed, then a fresh add, is refused', () => {
  const { w, alpha, id, other, file, base } = heldWithGate();
  const text = fs.readFileSync(path.join(alpha.space, file), 'utf8');
  const parked = path.join(path.dirname(file), 'T9-parked.md');
  alpha.git('mv', file, parked);
  edit(alpha, parked, s => s.replace(/^id: .*$/m, 'id: T9'));
  forge(alpha, id, 'edited', 'Rename');
  const moved = head(alpha);
  edit(alpha, file, () => fresh(text, other)); alpha.git('add', file);
  forge(alpha, id, 'created', 'Recreate');
  const all = found(alpha, base).join('\n');
  assert.match(all, /^Rename \S+: moves job file \S+ to \S+T9-parked\.md, which Event: edited may not/m);
  assert.match(all, /^Recreate \S+: adds job file \S+, but \S+ already existed earlier/m);
  // The same add under other events is refused too, for its own reason.
  for (const event of ['edited', 'claimed', 'checkpoint']) {
    alpha.git('reset', '-q', '--hard', moved);
    edit(alpha, file, () => fresh(text, other)); alpha.git('add', file);
    forge(alpha, id, event, `Add as ${event}`);
    assert.match(found(alpha, base).join('\n'), new RegExp(`^Add as ${event} \\S+: adds job file \\S+, which Event: ${event} may not`, 'm'));
  }
  void other;
  w.cleanup();
});

test('near miss: a move inside jobs/ that keeps the id but changes the slug is refused (solos never renames a job file)', () => {
  const { w, alpha, id, file, base } = heldWithGate();
  const slug = path.join(path.dirname(file), `${id}-another-slug.md`);
  alpha.git('mv', file, slug);
  forge(alpha, id, 'edited', 'Reslug');
  assert.match(found(alpha, base).join('\n'), /^Reslug \S+: moves job file \S+ to \S+another-slug\.md, which Event: edited may not/m);
  w.cleanup();
});

test('near miss: a move that is not the kind its event makes is refused: done into another folder, edited into done/', () => {
  const { w, alpha, id, file, base, twice } = heldWithGate();
  const name = path.basename(file); const dir = path.dirname(file);
  const move = (to, event, change = s => s) => {
    alpha.git('reset', '-q', '--hard', twice);
    fs.mkdirSync(path.join(alpha.space, path.dirname(to)), { recursive: true });
    alpha.git('mv', file, to); edit(alpha, to, change);
    forge(alpha, id, event, 'Move');
    return found(alpha, base).filter(l => l.startsWith('Move ')).join('\n');
  };
  const done = s => s.replace(/^status: .*$/m, 'status: done').replace(/^claimed_by: .*$/m, 'claimed_by: none');
  // The honest shapes first: done into its own done/ passes, edited into a project folder passes.
  assert.equal(move(`${dir}/done/${name}`, 'done', done), '');
  assert.equal(move(`projects/site/jobs/${name}`, 'edited'), '');
  assert.match(move(`areas/marketing/jobs/done/${name}`, 'done', done), /moves job file \S+ to \S+marketing\/jobs\/done\/\S+, which Event: done may not/);
  assert.match(move(`${dir}/done/${name}`, 'edited'), /moves job file \S+ to \S+jobs\/done\/\S+, which Event: edited may not/);
  assert.match(move(`${dir}/dropped/${name}`, 'done', done), /moves job file \S+ to \S+jobs\/dropped\/\S+, which Event: done may not/);
  assert.match(move(`${dir}/done/${name}`, 'checkpoint'), /moves job file \S+ to \S+, which Event: checkpoint may not$/m);
  w.cleanup();
});

test('an event that is not the list\'s, or whose change is not that event\'s, is refused, naming the event', () => {
  const { w, alpha, id, other, file, base } = heldWithGate();
  ok(alpha.run(['start', other]));
  const otherFile = alpha.git('ls-files', `*${other}-*.md`); // held by alpha, with no check
  const twice = head(alpha);
  const trial = (event, change, re, job = id) => {
    alpha.git('reset', '-q', '--hard', twice);
    change();
    forge(alpha, job, event, 'Trial');
    const all = found(alpha, base).filter(l => l.startsWith('Trial ')).join('\n');
    assert.match(all, re, `${event}: ${all}`);
  };
  const line = (kind, who = 'alpha@m1') => s => s + `- 2026-12-05 10:00 ${who}${kind ? ` (${kind})` : ''}: x\n`;
  trial('checkpoint', () => edit(alpha, file, s => s.replace(/^status: .*$/m, 'status: review')), /changes status of \S+, which Event: checkpoint may not/);
  trial('checkpoint', () => edit(alpha, file, s => s.replace(/^claim_session: .*$/m, 'claim_session: x')), /changes claim_session of \S+, which Event: checkpoint may not/);
  trial('note', () => edit(alpha, file, line('gate')), /adds a \(gate\) line to \S+, which Event: note may not/);
  trial('claimed', () => edit(alpha, otherFile, s => s.replace(/^check: .*$/m, 'check: true')), /changes check of \S+, which Event: claimed may not/, other);
  trial('claimed', () => edit(alpha, file, s => s.replace(/^check: .*$/m, 'check: true')), /changes or clears the check of \S+, which only owner may do once it is set/);
  trial('checkpoint', () => edit(alpha, file, line('note')), /adds a \(note\) line to \S+, which Event: checkpoint may not/);
  trial('checkpoint', () => edit(alpha, file, line(null, 'beta@m2')), /adds a line to \S+ in the name of beta@m2, but alpha@m1 signed it/);
  trial('claimed', () => edit(alpha, file, s => s.replace(/^claimed_by: .*$/m, 'claimed_by: beta@m2')), /sets claimed_by of \S+ to beta@m2; Event: claimed sets it to its signer only/);
  trial('released', () => edit(alpha, file, s => s.replace(/^status: .*$/m, 'status: done').replace(/^claimed_by: .*$/m, 'claimed_by: none')), /sets status of \S+ to done; Event: released sets it to open only/);
  trial('checkpoint', () => edit(alpha, file, s => s.replace('- 2026', '- 2025')), /changes earlier history lines of/);
  // An event with no entry, a made-up one, none at all, and an owner-only one.
  for (const [event, re] of [['nonsense', /with Event: nonsense, which is not in the allowlist/], ['constructor', /with Event: constructor, which is not in the allowlist/],
    ['reopened', /with Event: reopened, which only owner's solos writes/]]) trial(event, () => edit(alpha, file, s => s + '- 2026-12-05 10:00 alpha@m1: x\n'), re);
  alpha.git('reset', '-q', '--hard', twice);
  edit(alpha, file, s => s + '- 2026-12-05 10:00 alpha@m1: x\n');
  commit(alpha, `Trial ${id}\n\nJob: ${id}\nExecutor: alpha@m1\nVia: solos`);
  assert.match(found(alpha, base).filter(l => l.startsWith('Trial ')).join('\n'), /says Via: solos with no Event:, which is not in the allowlist/);
  w.cleanup();
});

test('a commit changes only the job its Job: trailer names', () => {
  const { w, alpha, id, other, base } = heldWithGate();
  ok(alpha.run(['start', other])); ok(alpha.run(['checkpoint', other, 'mine too']));
  const otherFile = alpha.git('ls-files', `*${other}-*.md`);
  edit(alpha, otherFile, s => s + '- 2026-12-05 10:00 alpha@m1: x\n');
  forge(alpha, id, 'checkpoint');
  assert.match(found(alpha, base).join('\n'), new RegExp(`changes \\S+${other}-\\S+, but the Job: trailer names ${id}; Event: checkpoint changes that job only`));
  w.cleanup();
});

test('adds: a new job takes the next id from .solos/next-id, in the commit that moves it on, and never an id that existed', () => {
  const { w, owner, alpha } = signedWorld();
  const good = ok(alpha.run(['job', 'new', '--area', 'development', 'Honest'])).id;
  const mid = head(alpha);
  assert.deepEqual(found(alpha, alpha.git('rev-parse', 'HEAD~1')), []);
  const template = alpha.read(alpha.git('ls-files', `*${good}-*.md`));
  const asJob = id => template.replace(new RegExp(good, 'g'), id);
  const add = (id, event, subject) => {
    const f = `areas/development/jobs/${id}-forged.md`;
    edit(alpha, f, () => asJob(id));
    alpha.git('add', '-A');
    forge(alpha, id, event, subject);
    return found(alpha, mid).join('\n');
  };
  // Skipping ahead, with next-id left alone.
  assert.match(add(`T${Number(alpha.read('.solos/next-id')) + 5}`, 'created', 'Skip'), /moves \.solos\/next-id to \d+ while adding 1 job\(s\) from \d+; Event: created moves it on/);
  alpha.git('reset', '-q', '--hard', mid);
  // Not a new-job event.
  assert.match(add(`T${Number(alpha.read('.solos/next-id'))}`, 'checkpoint', 'AsCheckpoint'), /adds job file \S+, which Event: checkpoint may not/);
  alpha.git('reset', '-q', '--hard', mid);
  assert.match(add(`T${Number(alpha.read('.solos/next-id'))}`, 'edited', 'AsEdit'), /adds job file \S+, which Event: edited may not/);
  alpha.git('reset', '-q', '--hard', mid);
  // The right id and next-id, but a new job that starts as done, or with something to wait on.
  for (const [what, fn, re] of [['status', t => t.replace(/^status: .*$/m, 'status: done'), /with status done; Event: created adds a job with status open or in-progress/],
    ['waiting_on', t => t.replace(/^waiting_on: .*$/m, 'waiting_on: owner'), /with waiting_on owner; Event: created adds a job with waiting_on none/]]) {
    const n = Number(alpha.read('.solos/next-id'));
    edit(alpha, '.solos/next-id', () => `${n + 1}\n`);
    edit(alpha, `areas/development/jobs/T${n}-forged.md`, () => fn(asJob(`T${n}`)));
    alpha.git('add', '-A'); forge(alpha, `T${n}`, 'created', `Odd ${what}`);
    assert.match(found(alpha, mid).filter(l => l.startsWith(`Odd ${what}`)).join('\n'), re);
    alpha.git('reset', '-q', '--hard', mid);
  }
  // The right next-id, moved on in the same commit: passes.
  const n = Number(alpha.read('.solos/next-id'));
  edit(alpha, '.solos/next-id', () => `${n + 1}\n`);
  assert.deepEqual(add(`T${n}`, 'created', 'Honest too'), '');
  alpha.git('reset', '-q', '--hard', mid);

  // The right id and next-id, but an id that existed: the owner rewinds next-id (hand, signed), the old job is gone.
  const old = ok(owner.run(['job', 'new', '--area', 'development', 'Old one'])).id;
  ok(owner.run(['job', 'drop', old, 'gone']));
  edit(owner, '.solos/next-id', () => `${old.slice(1)}\n`); owner.git('add', '-A'); commit(owner, 'Rewind next-id'); owner.git('push', '-q');
  sync(alpha);
  const base2 = head(alpha);
  alpha.git('rm', '-q', alpha.git('ls-files', `*${old}-*.md`));
  forge(alpha, old, 'dropped', 'Forget');
  edit(alpha, '.solos/next-id', () => `${Number(old.slice(1)) + 1}\n`);
  edit(alpha, `areas/development/jobs/${old}-again.md`, () => asJob(old));
  alpha.git('add', '-A');
  forge(alpha, old, 'created', 'Reuse');
  assert.match(found(alpha, base2).join('\n'), new RegExp(`^Reuse ${old}: adds job file \\S+${old}-again\\.md, but ${old} already existed earlier in this space's history$`, 'm'));
  w.cleanup();
});

test('the owner is exempt: a Via: solos commit the allowlist would refuse passes when the owner signs it', () => {
  const { w, owner, alpha } = signedWorld();
  const id = ok(owner.run(['job', 'new', '--area', 'development', 'Owner job', '--check', 'exit 1'])).id;
  const base = head(owner);
  const file = owner.git('ls-files', `*${id}-*.md`);
  edit(owner, file, s => s.replace(/^status: .*$/m, 'status: done').replace(/^check: .*$/m, 'check: none').replace(/^parent: .*$/m, 'parent: T9'));
  forge(owner, id, 'checkpoint');
  fs.mkdirSync(path.join(owner.space, 'parked')); owner.git('mv', file, `parked/${path.basename(file)}`);
  forge(owner, id, 'nonsense');
  assert.deepEqual(found(owner, base), []);
  // The same commits from alpha are refused.
  alpha.git('pull', '-q');
  edit(alpha, file, s => s.replace(/^check: .*$/m, 'check: none'));
  forge(alpha, id, 'checkpoint');
  assert.notDeepEqual(found(alpha, base), []);
  void owner; w.cleanup();
});

test('near misses pass: a merge commit, and solos commits next to hand work by the holder', () => {
  const { w, alpha, owner } = signedWorld();
  const id = ok(owner.run(['job', 'new', '--area', 'development', 'Merge me'])).id;
  sync(alpha); ok(alpha.run(['start', id]));
  const base = head(alpha);
  alpha.git('checkout', '-q', '-b', 'side');
  edit(alpha, 'notes.md', () => 'side\n'); alpha.git('add', 'notes.md'); commit(alpha, `Side work\n\nJob: ${id}`);
  alpha.git('checkout', '-q', 'main');
  edit(alpha, 'main.md', () => 'main\n'); alpha.git('add', 'main.md'); commit(alpha, `Main work\n\nJob: ${id}`);
  const r = gitAs(alpha, ['merge', '-q', '--no-ff', '-m', 'Merge side', 'side']);
  assert.equal(r.code, 0, r.stderr);
  alpha.git('push', '-q'); // a pull --rebase would flatten an unpushed merge
  ok(alpha.run(['checkpoint', id, 'after the merge']));
  assert.equal(alpha.git('rev-list', '--merges', '--count', `${base}..HEAD`), '1');
  assert.deepEqual(found(alpha, base), []);
  w.cleanup();
});

// ---- preconditions and merges ----

const STATUSES = ['open', 'in-progress', 'waiting', 'blocked', 'review', 'done', 'dropped'];
const set = (text, fields) => Object.entries(fields).reduce((s, [k, v]) => s.replace(new RegExp(`^${k}: .*$`, 'm'), `${k}: ${v}`), text);
const stampLine = (who, kind, text = 'x') => `- 2026-12-05 10:00 ${who}${kind ? ` (${kind})` : ''}: ${text}\n`;
const fileOf = (m, id) => m.git('ls-files', `*/${id}-*.md`);
const touch = (m, f, fields, extra = '') => edit(m, f, s => set(s, fields) + extra);
const ownerSets = (owner, f, fields, extra = '') => { touch(owner, f, fields, extra); commit(owner, 'Set up the case by hand'); owner.git('push', '-q'); };
// What `solos check --commits` says about the commits named `Trial` since `base`.
const trialOf = (m, base) => found(m, base).filter(l => l.startsWith('Trial ')).join('\n');
const nothing = (m, base, msg) => assert.deepEqual(found(m, base), [], msg);

test('item 1: a non-owner merge may not change job files or next-id beyond what its parents hold', () => {
  const { w, alpha, id, other, file, base, twice } = heldWithGate();
  const merge = (change, via, { stale } = {}) => {
    alpha.git('reset', '-q', '--hard', twice);
    alpha.git('branch', '-q', '-f', 'side', stale || twice);
    alpha.git('checkout', '-q', 'side');
    edit(alpha, 'side.md', () => 'side\n'); alpha.git('add', 'side.md'); commit(alpha, `Side work\n\nJob: ${id}`);
    alpha.git('checkout', '-q', 'main');
    edit(alpha, 'main.md', () => 'main\n'); alpha.git('add', 'main.md'); commit(alpha, `Main work\n\nJob: ${id}`);
    gitAs(alpha, ['merge', '-q', '--no-ff', '--no-commit', 'side']);
    change();
    alpha.git('add', '-A');
    commit(alpha, via ? `Trial ${id}\n\nJob: ${id}\nEvent: checkpoint\nExecutor: alpha@m1\nVia: solos` : `Trial ${id}`);
    return trialOf(alpha, base);
  };
  const gates = () => edit(alpha, file, s => set(s, { check: 'none', parent: other }).split('\n').filter(l => !/\(gate\)/.test(l)).join('\n'));
  const solosMerge = merge(gates, true);
  assert.match(solosMerge, /is a merge commit that says Via: solos/);
  assert.match(solosMerge, new RegExp(`is a merge that changes ${file} beyond what its parents hold`));
  assert.match(merge(gates, false), new RegExp(`is a merge that changes ${file} beyond`));
  // Issue #31's route inside a merge: park the job, add a fresh one under its name.
  const park = () => {
    const text = alpha.read(file);
    fs.mkdirSync(path.join(alpha.space, 'parked'), { recursive: true });
    alpha.git('mv', file, `parked/${path.basename(file)}`);
    edit(alpha, file, () => fresh(text, other));
  };
  assert.match(merge(park, false), new RegExp(`is a merge that changes ${file} beyond`));
  assert.match(merge(() => edit(alpha, '.solos/next-id', () => '99\n'), false), /is a merge that changes \.solos\/next-id beyond/);
  // Taking one parent's older copy of a job (before the gate lines) is also a change of the merge's own.
  const before = alpha.git('rev-parse', `${twice}~2`);
  assert.match(merge(() => alpha.git('checkout', '-q', 'side', '--', file), false, { stale: before }), new RegExp(`is a merge that changes ${file} beyond`));
  // Hand merges that leave job files as their parents give them pass, including one whose sides differ in a job file.
  merge(() => {}, false);
  nothing(alpha, base);
  merge(() => {}, false, { stale: before });
  nothing(alpha, base, 'a merge of an older branch keeps the newer job file');
  w.cleanup();
});

test('item 2: review cannot be skipped with events the list allows', () => {
  const { w, owner, alpha } = signedWorld();
  const id = ok(alpha.run(['job', 'new', '--area', 'development', 'Reviewed', '--start', '--review'])).id;
  ok(alpha.run(['checkpoint', id, 'work']));
  const file = fileOf(alpha, id); const start = head(alpha);
  const finish = (event, kind) => {
    const to = path.join(path.dirname(file), 'done', path.basename(file));
    fs.mkdirSync(path.join(alpha.space, path.dirname(to)), { recursive: true });
    alpha.git('mv', file, to);
    touch(alpha, to, { status: 'done', claimed_by: 'none', claimed_at: 'none', claim_session: 'none' }, stampLine('alpha@m1', kind));
    alpha.git('add', '-A'); forge(alpha, id, event, 'Trial');
    return trialOf(alpha, start);
  };
  assert.notEqual(alpha.run(['job', 'approve', id]).code, 0);
  assert.match(finish('done', 'done'), /Event: done on \S+, whose review is owner; it applies only where review is none/);
  // A2: in review, the holder approves it.
  alpha.git('reset', '-q', '--hard', start);
  ok(alpha.run(['job', 'done', id, 'ready']));
  const inReview = head(alpha);
  const to = path.join(path.dirname(file), 'done', path.basename(file));
  fs.mkdirSync(path.join(alpha.space, path.dirname(to)), { recursive: true });
  alpha.git('mv', file, to);
  touch(alpha, to, { status: 'done', claimed_by: 'none', claimed_at: 'none', claim_session: 'none' }, stampLine('alpha@m1', 'approved'));
  alpha.git('add', '-A'); forge(alpha, id, 'approved', 'Trial');
  assert.match(trialOf(alpha, inReview), /Event: approved on \S+ by alpha@m1; only the job's reviewer may/);
  // A3: the holder turns review off under Event: edited.
  alpha.git('reset', '-q', '--hard', inReview);
  assert.notEqual(alpha.run(['job', 'edit', id, '--no-review']).code, 0);
  touch(alpha, file, { review: 'none' }); forge(alpha, id, 'edited', 'Trial');
  assert.match(trialOf(alpha, inReview), /sets review of \S+ to none; Event: edited sets it to the owner only/);
  // Turning it on stays the holder's, as `job edit --review` allows.
  alpha.git('reset', '-q', '--hard', inReview);
  const plain = ok(alpha.run(['job', 'new', '--area', 'development', 'Plain', '--start'])).id;
  const mid = head(alpha);
  ok(alpha.run(['job', 'edit', plain, '--review']));
  nothing(alpha, mid);
  void owner; w.cleanup();
});

test('item 3: escalated and review go to the supervisor or the owner, nobody else', () => {
  const { w, owner, alpha, beta } = signedWorld();
  const p = ok(alpha.run(['job', 'new', '--area', 'development', 'Parent', '--start'])).id;
  const c = ok(alpha.run(['job', 'new', '--area', 'development', 'Child', '--parent', p, '--review', '--check', 'exit 1'])).id;
  sync(beta); ok(beta.run(['start', c])); ok(beta.run(['checkpoint', c, 'work']));
  const f = fileOf(beta, c);
  for (let i = 0; i < 2; i++) assert.equal(beta.run(['job', 'done', c, 'x']).code, 1);
  const twice = head(beta);
  touch(beta, f, { status: 'waiting', waiting_on: 'gamma@m3', claim_session: 'handoff' }, stampLine('beta@m2', 'gate'));
  forge(beta, c, 'escalated', 'Trial');
  assert.match(trialOf(beta, twice), /sets waiting_on of \S+ to gamma@m3; Event: escalated sets it to the job's supervisor/);
  beta.git('reset', '-q', '--hard', twice);
  ok(beta.run(['job', 'edit', c, '--status', 'blocked', '--waiting-on', 'a thing']));
  ok(beta.run(['job', 'edit', c, '--status', 'in-progress']));
  const mid = head(beta);
  touch(beta, f, { status: 'review', review: 'gamma@m3' }, stampLine('beta@m2', 'done'));
  forge(beta, c, 'review', 'Trial');
  assert.match(trialOf(beta, mid), /sets review of \S+ to gamma@m3; Event: review sets it to the owner for a gate job/);
  // The honest third failure goes to the parent's holder.
  beta.git('reset', '-q', '--hard', mid);
  assert.equal(beta.run(['job', 'done', c, 'x']).json.waiting_on, 'alpha@m1');
  nothing(beta, twice);
  void owner; w.cleanup();
});

test('item 4: a history line is judged wherever it sits in the body', () => {
  const { w, alpha, id, file, base, twice } = heldWithGate();
  const trial = change => {
    alpha.git('reset', '-q', '--hard', twice);
    edit(alpha, file, change); forge(alpha, id, 'checkpoint', 'Trial');
    return trialOf(alpha, base);
  };
  const forged = stampLine('alpha@m1', 'approved') + stampLine('owner@m0', 'note');
  const renamed = trial(s => s.replace('## Checkpoints', '## Checkpoints (old)') + forged);
  assert.match(renamed, /adds a \(approved\) line to \S+, which Event: checkpoint may not/);
  assert.match(renamed, /adds a \(note\) line to \S+, which Event: checkpoint may not/);
  // Above the section, under the goal.
  const inGoal = trial(s => s.replace('## Goal\n', `## Goal\n\n${stampLine('owner@m0', null)}`));
  assert.match(inGoal, /changes earlier history lines of|in the name of owner@m0/);
  w.cleanup();
});

// Every entry with a `by`, `from` or `when`, forged from the wrong status, by the wrong signer and with the wrong field.
// beta holds the parent, so the people rules let beta through and what refuses is the entry itself.
test('every precondition in the list refuses the wrong status, the wrong signer and the wrong field', () => {
  const { w, owner, alpha, beta } = signedWorld();
  const p = ok(alpha.run(['job', 'new', '--area', 'development', 'Parent'])).id;
  const c = ok(alpha.run(['job', 'new', '--area', 'development', 'Child', '--parent', p])).id;
  sync(beta); ok(beta.run(['start', p]));
  sync(owner);
  const file = fileOf(owner, c);
  const held = { claimed_by: 'alpha@m1', claimed_at: '2026-12-05T08:00:00.000Z', claim_session: 'abc' };
  // Fields under which alpha is who the role names.
  const fits = role => ({ ...held, ...(role === 'reviewer' ? { review: 'alpha@m1' } : {}), ...(role === 'asked' ? { claimed_by: 'beta@m2', waiting_on: 'alpha@m1' } : {}) });
  const covered = [];
  const trial = (m, event, fields, re, what) => {
    sync(owner); ownerSets(owner, file, { status: 'in-progress', review: 'none', check: 'none', pipeline: 'none', waiting_on: 'none', ...held, ...fields }, stampLine('owner@m0', null, `${event} ${what} ${covered.length}`));
    sync(alpha, beta);
    const base = head(m);
    // planned judges the Job: job, which here is the child itself.
    touch(m, file, { updated: '2026-12-06' }); forge(m, c, event, 'Trial');
    assert.match(trialOf(m, base), re, `${event}: ${what}`);
    m.git('reset', '-q', '--hard', base);
    covered.push(`${event} ${what}`);
  };
  for (const [event, e] of Object.entries(ALLOWLIST)) {
    if (e.owner || !(e.by || e.from || e.when)) continue;
    const when = Object.fromEntries(Object.entries(e.when || {}).map(([k, v]) => [k, v === 'set' ? (k === 'review' ? 'owner' : 'x') : 'none']));
    const good = { status: e.from?.[0] || 'in-progress', ...fits(e.by?.[0]), ...when };
    for (const status of STATUSES.filter(s => e.from && !e.from.includes(s)))
      trial(alpha, event, { ...good, status }, new RegExp(`Event: ${event} on \\S+, which is ${status}; it applies only`), `from ${status}`);
    if (e.by) trial(beta, event, good, new RegExp(`Event: ${event} on \\S+ by beta@m2; only`), 'by a bystander');
    for (const [k, v] of Object.entries(e.when || {}))
      trial(alpha, event, { ...good, [k]: v === 'set' ? 'none' : (k === 'review' ? 'owner' : 'x') }, new RegExp(`Event: ${event} on \\S+, whose ${k} is \\S+; it applies only`), `where ${k} is wrong`);
  }
  const withBy = Object.keys(ALLOWLIST).filter(k => ALLOWLIST[k].by);
  assert.equal(covered.filter(x => x.endsWith('by a bystander')).length, withBy.length);
  assert.ok(withBy.length >= 13, 'the table lost its preconditions');
  // ran changes no job: who may append a runs line is judged on the line (a listed executor naming itself, rule 10).
  assert.deepEqual(Object.keys(ALLOWLIST).filter(k => !ALLOWLIST[k].owner && !ALLOWLIST[k].by), ['created', 'note', 'ran'], 'only a new job, a note and a runs line are anyone\'s');
  w.cleanup();
});

test('each condition a command checks is refused when forged', () => {
  const { w, owner, alpha, beta } = signedWorld();
  edit(owner, 'executors.json', s => { const j = JSON.parse(s); j.executors['alpha@m1'].models = { dear: { id: 'x', expensive: true }, cheap: 'y' }; return JSON.stringify(j, null, 2) + '\n'; });
  edit(owner, 'areas/development/pipelines/gated/README.md', () => '---\ntitle: Gated\nsteps:\n  - { id: ship, title: Ship it, gate: owner }\n---\n');
  owner.git('add', '-A'); commit(owner, 'Models and a gated pipeline'); owner.git('push', '-q'); sync(alpha, beta);
  const trial = (id, event, change, re, m = alpha) => {
    const base = head(m);
    change(); m.git('add', '-A'); forge(m, id, event, 'Trial');
    assert.match(trialOf(m, base), re, `${event}: ${trialOf(m, base)}`);
    m.git('reset', '-q', '--hard', base);
  };
  const a = ok(alpha.run(['job', 'new', '--area', 'development', 'Mine', '--start'])).id;
  const f = fileOf(alpha, a);
  const done = () => touch(alpha, f, { status: 'done', claimed_by: 'none', claimed_at: 'none', claim_session: 'none' });
  trial(a, 'done', done, /holder has no checkpoint since it claimed it/);
  trial(a, 'released', () => touch(alpha, f, { status: 'open', claimed_by: 'none', claimed_at: 'none', claim_session: 'none' }), /has recorded nothing on \S+ since claiming it/);
  ok(alpha.run(['checkpoint', a, 'work']));
  const child = ok(alpha.run(['job', 'new', '--area', 'development', 'Kid', '--parent', a])).id;
  trial(a, 'done', done, new RegExp(`has open child jobs: ${child}`));
  trial(a, 'edited', () => touch(alpha, f, { model: 'dear' }), /sets model of \S+ to dear; Event: edited sets it to a model that is not expensive/);
  trial(a, 'edited', () => touch(alpha, f, { priority: '0' }), /sets priority of \S+ to 0/);
  trial(a, 'edited', () => touch(alpha, f, { status: 'waiting' }), /would be waiting with waiting_on none/);
  trial(a, 'handoff', () => touch(alpha, f, { claimed_by: 'gamma@m3', claim_session: 'handoff' }, stampLine('alpha@m1', 'handoff to gamma@m3')), /sets claimed_by of \S+ to gamma@m3; Event: handoff sets it to another executor/);
  trial(a, 'handoff', () => touch(alpha, f, { claimed_by: 'nobody@x', claim_session: 'handoff' }), /Event: handoff sets it to another executor/);
  // The gate: neither a failure count that should have escalated, nor an early escalation.
  const g = ok(alpha.run(['job', 'new', '--area', 'development', 'Checked', '--start', '--check', 'exit 1'])).id;
  ok(alpha.run(['checkpoint', g, 'work'])); const gf = fileOf(alpha, g);
  trial(g, 'escalated', () => touch(alpha, gf, { status: 'waiting', waiting_on: 'owner', claim_session: 'handoff' }, stampLine('alpha@m1', 'gate')), /has failed 1 times, not 3/);
  for (let i = 0; i < 2; i++) assert.equal(alpha.run(['job', 'done', g, 'x']).code, 1);
  trial(g, 'gate-failed', () => touch(alpha, gf, {}, stampLine('alpha@m1', 'gate')), /has failed 3 times, so it escalates/);
  // A job escalated again waits on the owner although an older answer is in its history.
  assert.equal(alpha.run(['job', 'done', g, 'x']).code, 1);
  sync(owner); ok(owner.run(['job', 'answer', g, 'go on', '--no-start'])); sync(alpha); ok(alpha.run(['resume', g]));
  for (let i = 0; i < 3; i++) assert.equal(alpha.run(['job', 'done', g, 'x']).code, 1);
  trial(g, 'edited', () => touch(alpha, gf, { status: 'in-progress', waiting_on: 'none' }), /waits on owner, who has not answered/);
  trial(g, 'done', () => touch(alpha, gf, { status: 'done' }), /Event: done on \S+: \S+ waits on owner/);
  // Starting: dependencies, areas, and a review of one's own work.
  const dep = ok(owner.run(['job', 'new', '--area', 'development', 'Needs', '--depends-on', a])).id;
  const rev = ok(owner.run(['job', 'new', '--area', 'development', 'Look at it', '--review-of', a])).id;
  const mk = ok(owner.run(['job', 'new', '--area', 'finance', 'Money'])).id;
  sync(alpha, beta);
  const claim = (m, id) => () => touch(m, fileOf(m, id), { status: 'in-progress', claimed_by: m.executor, claimed_at: '2026-12-05T08:00:00.000Z', claim_session: 'abc' });
  trial(dep, 'claimed', claim(alpha, dep), new RegExp(`waits on ${a}`));
  trial(rev, 'claimed', claim(alpha, rev), /which alpha@m1 worked on/);
  const gamma = w.machine('gamma@m3'); const gk = signWith(w, gamma, 'gamma');
  sync(owner); edit(owner, 'allowed_signers', s => s + `gamma@m3 namespaces="git" ${gk}\n`); commit(owner, 'Add gamma'); owner.git('push', '-q'); sync(gamma);
  trial(mk, 'claimed', claim(gamma, mk), /gamma@m3 may not claim finance jobs/, gamma);
  // New jobs: what job new writes and checks.
  const n = () => Number(gamma.read('.solos/next-id'));
  const template = fs.readFileSync(path.join(alpha.space, fileOf(alpha, mk)), 'utf8');
  const add = (m, fields, re, extra = s => s) => {
    sync(m); const id = `T${Number(m.read('.solos/next-id'))}`;
    trial(id, 'created', () => { edit(m, `areas/development/jobs/${id}-new.md`, () => extra(set(template, { id, area: 'development', ...fields }))); edit(m, '.solos/next-id', () => `${Number(id.slice(1)) + 1}\n`); }, re, m);
  };
  add(alpha, { review: 'gamma@m3' }, /with review gamma@m3; Event: created adds a job with review none or the owner/);
  add(alpha, { model: 'dear' }, /with model dear/);
  add(alpha, { parent: 'T999' }, /with parent T999; Event: created adds a job with parent none or an existing job/);
  add(alpha, { area: 'nowhere' }, /"nowhere" is not an area/);
  add(alpha, {}, /with gate owner/, s => s.replace('\nclaim_session:', '\ngate: owner\nclaim_session:'));
  add(gamma, { claimed_by: 'gamma@m3', status: 'in-progress' }, /gamma@m3 may not claim development jobs/);
  assert.ok(n() > 1);
  // job plan: the parent's holder, a pipeline, and a gate step reviewed by the owner.
  const site = ok(owner.run(['job', 'new', '--area', 'development', '--pipeline', 'gated', 'Site'])).id;
  sync(alpha, beta); ok(alpha.run(['start', site])); sync(beta);
  const before = head(alpha);
  ok(alpha.run(['job', 'plan', site]));
  nothing(alpha, before, 'an honest plan with a gate step passes');
  const planned = head(alpha);
  const kid = alpha.git('diff', '--name-only', before, planned).split('\n').find(x => /-ship-it\.md$/.test(x));
  const forgedPlan = (m, fields, re) => {
    sync(m); const id = `T${Number(m.read('.solos/next-id'))}`;
    trial(site, 'planned', () => { edit(m, `areas/development/jobs/${id}-again.md`, () => set(fs.readFileSync(path.join(m.space, kid), 'utf8'), { id, ...fields })); edit(m, '.solos/next-id', () => `${Number(id.slice(1)) + 1}\n`); }, re, m);
  };
  forgedPlan(alpha, { review: 'none' }, /is a owner gate with no review by owner/);
  forgedPlan(alpha, { parent: 'none' }, /with parent none; Event: planned adds a job with parent the job the Job: trailer names/);
  forgedPlan(beta, {}, new RegExp(`Event: planned on ${site} by beta@m2; only the job's holder may`));
  w.cleanup();
});

test('a relayed answer is refused off an owner question, and when it chooses a model', () => {
  const { w, owner, alpha, beta } = signedWorld();
  const id = ok(alpha.run(['job', 'new', '--area', 'development', 'Q', '--start'])).id;
  const file = fileOf(alpha, id);
  const relay = (fields, re) => {
    sync(beta); const base = head(beta);
    touch(beta, file, fields, stampLine('beta@m2', 'answer', 'relayed from owner: yes'));
    commit(beta, `Trial ${id}\n\nJob: ${id}\nEvent: answered\nExecutor: beta@m2\nRelayed-for: owner\nVia: solos`);
    assert.match(trialOf(beta, base), re);
    beta.git('reset', '-q', '--hard', base);
  };
  relay({}, /is not waiting on owner/);
  ok(alpha.run(['ask', id, 'which?']));
  relay({ status: 'in-progress', waiting_on: 'none', model: 'cheap' }, /a relayed answer cannot choose a model|changes model/);
  void owner; w.cleanup();
});

test('honest edge flows pass: reservations, a review taken back, an orchestrator, a job picked up again', () => {
  const { w, owner, alpha, beta } = signedWorld();
  const base = head(alpha);
  const run = (m, ...a) => { sync(m); return ok(m.run(a), a.join(' ')); };
  const p = run(alpha, 'job', 'new', '--area', 'development', 'Parent', '--start').id;
  const c = run(alpha, 'job', 'new', '--area', 'development', 'Child', '--parent', p, '--check', 'true').id;
  run(beta, 'start', c);
  run(beta, 'ask', c, 'which?');
  run(alpha, 'job', 'answer', c, 'left', '--no-start');
  run(beta, 'resume', c);
  run(beta, 'job', 'edit', c, '--review');
  run(beta, 'checkpoint', c, 'work');
  run(beta, 'job', 'done', c, 'ready');
  run(beta, 'job', 'edit', c, '--status', 'in-progress');
  run(beta, 'checkpoint', c, 'more');
  run(beta, 'handoff', c, '--to', 'alpha@m1', 'yours');
  run(alpha, 'resume', c);
  run(alpha, 'job', 'drop', c, 'enough');
  const o = run(alpha, 'job', 'new', '--area', 'development', 'Open one').id;
  run(beta, 'job', 'edit', o, '--priority', '3', '--model', 'none');
  run(beta, 'start', o);
  run(beta, 'note', o, 'kept');
  run(beta, 'end', o);
  sync(alpha);
  nothing(alpha, base);
  void owner; w.cleanup();
});

// A command that gains a refusal needs its twin in the list. This cannot tell that the twin is right, only that someone
// has to look: when a count here changes, add the twin to cli/lib/allowlist.mjs, then the count.
test('the refusals in the job commands are the ones the list was written against', () => {
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'cli');
  const files = ['ask', 'checkpoint', 'end', 'handoff', 'note', 'job-answer', 'job-approve', 'job-done', 'job-drop', 'job-edit', 'job-new', 'job-plan', 'job-reopen', 'job-return', 'job-take', 'job-work', 'resume', 'start', 'next']
    .map(f => `commands/${f}.mjs`).concat(['lib/session.mjs', 'lib/lifecycle.mjs']);
  const counts = Object.fromEntries(files.map(f => [f, (fs.readFileSync(path.join(dir, f), 'utf8').match(/(?<!function )\b(refuse|refuseHeld|checkStatus|assert[A-Z]\w*)\(/g) || []).length]));
  assert.deepEqual(counts, {
    'commands/ask.mjs': 2,
    'commands/checkpoint.mjs': 1,
    'commands/end.mjs': 3,
    'commands/handoff.mjs': 3,
    'commands/job-answer.mjs': 7,
    'commands/job-approve.mjs': 4,
    'commands/job-done.mjs': 10,
    'commands/job-drop.mjs': 3,
    'commands/job-edit.mjs': 20,
    'commands/job-new.mjs': 4,
    'commands/job-plan.mjs': 8,
    'commands/job-reopen.mjs': 2,
    'commands/job-return.mjs': 3,
    'commands/job-take.mjs': 3,
    'commands/job-work.mjs': 11,
    'commands/next.mjs': 3,
    'commands/note.mjs': 0,
    'commands/resume.mjs': 3,
    'commands/start.mjs': 0,
    'lib/session.mjs': 12,
    'lib/lifecycle.mjs': 3,
  });
});

// ---- merges: what they change, and what they bring in ----

const SPLIT = /is a merge of lines that each changed job files, \.solos\/next-id, owner files or pipelines since they split/;
// Runs `onSide` for real (the command pushes), keeps its commits as a branch `side`, takes them off the remote again, then
// runs `onMain` for the owner. Returns the head both started from.
function split(t, onSide, onMain, m = t.alpha) {
  const { owner } = t;
  sync(owner, m);
  const fork = head(m);
  onSide(); m.git('branch', '-q', '-f', 'side', 'HEAD');
  m.git('push', '-q', '-f', 'origin', `${fork}:main`); m.git('reset', '-q', '--hard', fork);
  sync(owner); owner.git('reset', '-q', '--hard', 'origin/main'); onMain(); owner.git('push', '-q'); sync(m);
  return fork;
}
const mergeSide = (m, change = () => {}, branches = ['side']) => {
  const r = gitAs(m, ['merge', '-q', '--no-ff', '--no-commit', ...branches]);
  assert.equal(r.code, 0, r.stderr);
  change(); m.git('add', '-A'); commit(m, 'Merge side');
};
const mergeFound = (m, base) => found(m, base).filter(l => l.startsWith('Merge side')).join('\n');
const note = (m, name, id) => { edit(m, name, () => `${name}\n`); m.git('add', name); commit(m, `Code\n\nJob: ${id}`); };

test('a non-owner merge may not add a signing key or an area for itself', () => {
  const { w, owner, alpha } = signedWorld();
  const id = ok(alpha.run(['job', 'new', '--area', 'development', 'Mine', '--start', '--review'])).id;
  const base = head(alpha);
  alpha.git('checkout', '-q', '-b', 'side'); note(alpha, 'side.md', id);
  alpha.git('checkout', '-q', 'main'); note(alpha, 'main.md', id);
  const mine = signWith(w, alpha, 'second'); alpha.git('config', 'user.signingkey', path.join(w.root, 'alpha.key'));
  mergeSide(alpha, () => {
    edit(alpha, 'allowed_signers', s => `${s}owner@m0 namespaces="git" ${mine}\n`);
    edit(alpha, 'executors.json', s => { const j = JSON.parse(s); j.executors['alpha@m1'].areas = ['*']; j.executors['alpha@m1'].tier = 'ship'; return JSON.stringify(j, null, 2) + '\n'; });
  });
  const all = mergeFound(alpha, base);
  assert.match(all, /is a merge that changes allowed_signers beyond what its parents hold; only owner may/);
  assert.match(all, /is a merge that changes executors\.json beyond what its parents hold/);
  alpha.git('reset', '-q', '--hard', 'HEAD~1');
  mergeSide(alpha, () => edit(alpha, 'space.json', s => JSON.stringify({ ...JSON.parse(s), relays: ['alpha@m1'] }, null, 2) + '\n'));
  assert.match(mergeFound(alpha, base), /is a merge that changes space\.json beyond/);
  // The owner's own change, merged with code, passes; a merge that drops it does not.
  alpha.git('reset', '-q', '--hard', base); alpha.git('push', '-q');
  split({ owner, alpha }, () => note(alpha, 'side.md', id), () => { edit(owner, 'allowed_signers', s => `${s}# a comment\n`); commit(owner, 'Owner edits the keys'); });
  const before = head(alpha);
  mergeSide(alpha);
  nothing(alpha, base);
  alpha.git('reset', '-q', '--hard', before);
  mergeSide(alpha, () => alpha.git('checkout', '-q', base, '--', 'allowed_signers'));
  assert.match(mergeFound(alpha, before), /is a merge that changes allowed_signers beyond/);
  w.cleanup();
});

test('a non-owner merge may not bring in commits judged without the other side\'s changes', () => {
  const t = signedWorld(); const { w, owner, alpha, beta } = t;
  const id = ok(owner.run(['job', 'new', '--area', 'development', 'Wanted'])).id;
  // M4b: the owner takes the area away; alpha merges a start made before that.
  const start = () => ok(alpha.run(['start', id]));
  const take = () => { edit(owner, 'executors.json', s => { const j = JSON.parse(s); j.executors['alpha@m1'].areas = ['marketing']; return JSON.stringify(j, null, 2) + '\n'; }); commit(owner, 'Take development from alpha'); };
  split(t, start, take);
  const before = head(alpha);
  assert.notEqual(alpha.run(['start', id]).code, 0);
  mergeSide(alpha);
  assert.match(mergeFound(alpha, before), SPLIT);
  assert.match(mergeFound(alpha, before), /executors\.json/);
  // The other way round: the stale commit is the merge's first parent.
  alpha.git('checkout', '-q', '-B', 'main', 'side');
  alpha.git('branch', '-q', '-f', 'side', before);
  mergeSide(alpha);
  assert.match(mergeFound(alpha, before), SPLIT);
  alpha.git('reset', '-q', '--hard', before);
  edit(owner, 'executors.json', s => { const j = JSON.parse(s); j.executors['alpha@m1'].areas = ['*']; return JSON.stringify(j, null, 2) + '\n'; });
  commit(owner, 'Give it back'); owner.git('push', '-q'); sync(alpha);

  // M4: the owner adds an open child; alpha merges a job done made before that.
  ok(alpha.run(['start', id])); ok(alpha.run(['checkpoint', id, 'work']));
  let child;
  split(t, () => ok(alpha.run(['job', 'done', id, 'all of it'])), () => { child = ok(owner.run(['job', 'new', '--area', 'development', 'Late child', '--parent', id])).id; });
  const open = head(alpha);
  const refused = alpha.run(['job', 'done', id, 'again']);
  assert.match(refused.stdout + refused.stderr, new RegExp(`has open child jobs: ${child}`));
  mergeSide(alpha);
  assert.match(mergeFound(alpha, open), SPLIT);
  // The same in an octopus, with a code branch as the third head.
  alpha.git('reset', '-q', '--hard', open);
  alpha.git('checkout', '-q', '-b', 'code', open); note(alpha, 'code.md', id); alpha.git('checkout', '-q', 'main');
  mergeSide(alpha, () => {}, ['side', 'code']);
  assert.match(mergeFound(alpha, open), SPLIT);

  // A pipeline is read by Event: planned, so it counts as well.
  alpha.git('reset', '-q', '--hard', open);
  split(t, () => ok(alpha.run(['checkpoint', id, 'more'])), () => { edit(owner, 'areas/development/pipelines/site/README.md', s => s.replace('Build it', 'Build it well')); commit(owner, 'Edit the pipeline'); });
  const piped = head(alpha);
  mergeSide(alpha);
  assert.match(mergeFound(alpha, piped), SPLIT);

  // Merges where only one side changed any of it pass: code merged into job changes, and job changes merged into code.
  alpha.git('reset', '-q', '--hard', piped);
  split(t, () => note(alpha, 'late.md', id), () => ok(owner.run(['job', 'new', '--area', 'development', 'Elsewhere'])));
  const clean = head(alpha);
  mergeSide(alpha);
  nothing(alpha, clean);
  alpha.git('reset', '-q', '--hard', clean);
  split(t, () => ok(alpha.run(['checkpoint', id, 'on the side'])), () => { edit(owner, 'code-main.md', () => 'x\n'); owner.git('add', '-A'); commit(owner, 'Owner code'); });
  const other = head(alpha);
  mergeSide(alpha);
  nothing(alpha, other);
  void beta; w.cleanup();
});

// ---- planned children match their pipeline step ----

test('a planned child is what job plan writes for its step: a forged one cannot drop a gate', () => {
  const { w, owner, alpha } = signedWorld();
  const pipe = (name, steps) => edit(owner, `areas/development/pipelines/${name}/README.md`, () => `---\ntitle: ${name}\nsteps:\n${steps.map(s => `  - ${s}\n`).join('')}---\n`);
  pipe('solo', ['{ id: ship, title: Ship it, gate: owner, check: "exit 1" }']);
  pipe('full', ['{ id: build, title: Build it, check: "true" }', '{ id: look, title: Look at it, review_of: build }', '{ id: ship, title: Ship it, after: [look], gate: owner, check: "exit 1" }']);
  owner.git('add', '-A'); commit(owner, 'Pipelines'); owner.git('push', '-q');
  const plan = pipeline => {
    const site = ok(owner.run(['job', 'new', '--area', 'development', '--pipeline', pipeline, `Site ${pipeline}`])).id;
    sync(alpha); ok(alpha.run(['start', site]));
    const before = head(alpha);
    const made = ok(alpha.run(['job', 'plan', site])).planned;
    nothing(alpha, before, `an honest ${pipeline} plan passes`);
    return { site, before, planned: head(alpha), made };
  };
  // The honest plan's commit again, with one thing changed.
  const forged = ({ site, before, planned }, change) => {
    alpha.git('reset', '-q', '--hard', before);
    alpha.git('checkout', '-q', planned, '--', '.');
    change(); alpha.git('add', '-A'); forge(alpha, site, 'planned', 'Trial');
    const all = trialOf(alpha, before);
    alpha.git('reset', '-q', '--hard', planned);
    return all;
  };
  const child = (p, step) => p.made.find(m => m.step === step).path;
  const solo = plan('solo');
  assert.match(forged(solo, () => touch(alpha, child(solo, 'ship'), { gate: 'none', review: 'none', check: 'none' })),
    /step ship of \S+solo\/README\.md gives gate owner, not none; review owner, not none; check exit 1, not none/);
  assert.match(forged(solo, () => touch(alpha, child(solo, 'ship'), { step: 'nowhere' })), /step nowhere is not a step of/);

  const full = plan('full');
  for (const [step, field, value] of [['build', 'check', 'none'], ['build', 'review', 'none'], ['look', 'review_of', 'none'], ['ship', 'depends_on', 'none'], ['ship', 'gate', 'ship']])
    assert.match(forged(full, () => touch(alpha, child(full, step), { [field]: value })), new RegExp(`step ${step} of \\S+ gives ${field} .+, not ${value}`), `${step} ${field}`);
  assert.match(forged(full, () => touch(alpha, child(full, 'look'), { step: 'ship' })), /step ship is given two jobs/);
  // A child that waits on a step the commit leaves out.
  assert.match(forged(full, () => fs.rmSync(path.join(alpha.space, child(full, 'look')))), /step ship waits on step look, which has no job/);
  // A second child for a step already planned.
  const n = Number(alpha.read('.solos/next-id'));
  const at = head(alpha);
  edit(alpha, `areas/development/jobs/T${n}-again.md`, () => set(alpha.read(child(full, 'ship')), { id: `T${n}` }));
  edit(alpha, '.solos/next-id', () => `${n + 1}\n`); alpha.git('add', '-A'); forge(alpha, full.site, 'planned', 'Trial');
  assert.match(trialOf(alpha, at), new RegExp(`step ship already has a job, ${full.made.find(m => m.step === 'ship').id}`));
  alpha.git('reset', '-q', '--hard', at);
  // A pipeline that gained a step is planned again, and passes.
  sync(owner); edit(owner, 'areas/development/pipelines/full/README.md', s => s.replace(/---\n$/, '  - { id: after, title: Afterwards, after: [ship], review_of: build }\n---\n')); commit(owner, 'A new step'); owner.git('push', '-q'); sync(alpha);
  const grown = head(alpha);
  assert.equal(ok(alpha.run(['job', 'plan', full.site])).planned.length, 1);
  nothing(alpha, grown);
  w.cleanup();
});

test('gate-failed and escalated add exactly one (gate) line', () => {
  const { w, alpha, id, file, base, twice } = heldWithGate();
  const lines = n => stampLine('alpha@m1', 'gate').repeat(n);
  const esc = n => {
    alpha.git('reset', '-q', '--hard', twice);
    touch(alpha, file, { status: 'waiting', waiting_on: 'owner', claim_session: 'handoff' }, lines(n));
    forge(alpha, id, 'escalated', 'Trial');
    return trialOf(alpha, base);
  };
  assert.match(esc(3), /gets 3 \(gate\) lines; a failed check adds one/);
  assert.match(esc(0), /gets 0 \(gate\) lines/);
  assert.equal(esc(1), '', 'the third failure escalates');
  const fresh = ok(alpha.run(['job', 'new', '--area', 'development', 'Checked', '--start', '--check', 'exit 1'])).id;
  ok(alpha.run(['checkpoint', fresh, 'work']));
  const f = fileOf(alpha, fresh); const mid = head(alpha);
  for (const [n, want] of [[2, /gets 2 \(gate\) lines/], [0, /gets 0 \(gate\) lines/]]) {
    alpha.git('reset', '-q', '--hard', mid);
    touch(alpha, f, { updated: '2026-12-06' }, lines(n)); forge(alpha, fresh, 'gate-failed', 'Trial');
    assert.match(trialOf(alpha, mid), want);
  }
  w.cleanup();
});

// ---- pipelines are the owner's (issues #36 and #37) ----

const pipeRel = name => `areas/development/pipelines/${name}/README.md`;
const pipeText = steps => `---\ntitle: P\nsteps:\n${steps.map(s => `  - ${s}\n`).join('')}---\n`;
// The owner commits and pushes a pipeline, and the others pull it.
function ownerPipe(owner, name, steps, ...others) {
  sync(owner); edit(owner, pipeRel(name), () => pipeText(steps)); owner.git('add', pipeRel(name));
  commit(owner, `Pipeline ${name}`); owner.git('push', '-q'); sync(...others);
}
const newJob = (m, title, ...flags) => ok(m.run(['job', 'new', '--area', 'development', ...flags, title])).id;
const started = (m, title, ...flags) => { const id = newJob(m, title, ...flags, '--start'); ok(m.run(['checkpoint', id, 'began'])); return id; };
const show = (m, id) => ok(m.run(['job', 'show', id])).job;
const status = m => m.git('status', '--porcelain', '--untracked-files=all');
const clean = (m, base) => { const r = m.run(['check', '--commits', `${base}..HEAD`]); const j = checkResult(r); assert.deepEqual(j.problems, []); assert.equal(j.ok, true); };
const refused = (m, args, re) => {
  const before = head(m);
  const r = m.run(args);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.json.error, re);
  assert.equal(head(m), before, 'nothing is committed');
  assert.equal(status(m), '', 'and nothing is left behind');
  return r.json;
};

test('#36: a holder hand-editing a gate out of a pipeline is refused, whatever job plan then makes of it', () => {
  const { w, owner, alpha } = signedWorld();
  ownerPipe(owner, 'gated', ['{ id: ship, title: Ship it, gate: owner }'], alpha);
  const id = newJob(owner, 'Site', '--pipeline', 'gated'); sync(alpha); ok(alpha.run(['start', id]));
  const base = head(alpha);
  edit(alpha, pipeRel('gated'), s => s.replace(', gate: owner', ''));
  commit(alpha, `Loosen the gate\n\nJob: ${id}`);
  assert.equal(alpha.git('show', '--name-only', '--format=', 'HEAD'), pipeRel('gated'), 'the hand commit touches the pipeline only');
  const [child] = ok(alpha.run(['job', 'plan', id])).planned;
  assert.equal(child.gate, 'none', 'the route in the issue: the plan has lost the gate');
  assert.deepEqual(found(alpha, base), [`Loosen the gate: changes ${pipeRel('gated')}, which only owner may change (signed by alpha@m1)`]);
  w.cleanup();
});

test('a non-owner may not add, delete or move a pipeline file, by hand or as solos; a file beside it is not one', () => {
  const { w, alpha } = signedWorld();
  const id = newJob(alpha, 'Work', '--start');
  const only = new RegExp(`changes areas/\\S+README\\.md.*, which only owner may change \\(signed by alpha@m1\\)`);
  const trial = (change, msg = `Hand\n\nJob: ${id}`) => {
    const base = head(alpha);
    change(); alpha.git('add', '-A'); commit(alpha, msg);
    const out = found(alpha, base);
    alpha.git('reset', '-q', '--hard', base);
    return out;
  };
  for (const [what, change] of Object.entries({
    add: () => edit(alpha, pipeRel('mine'), () => pipeText(['{ id: a, title: A }'])),
    edit: () => edit(alpha, pipeRel('site'), s => s.replace('Build it', 'Skip it')),
    delete: () => alpha.git('rm', '-q', pipeRel('site')),
    move: () => alpha.git('mv', 'areas/development/pipelines/site', 'areas/development/pipelines/other'),
    'move away': () => alpha.git('mv', pipeRel('site'), 'areas/development/pipelines/site/OLD.md'),
  })) {
    const out = trial(change);
    assert.equal(out.length, 1, `${what}: ${out}`);
    assert.match(out[0], only, what);
  }
  assert.deepEqual(trial(() => edit(alpha, 'areas/development/pipelines/site/notes.md', () => 'a note\n')), []);
  for (const event of ['checkpoint', 'edited', 'planned', 'created', 'done']) {
    const out = trial(() => edit(alpha, pipeRel('site'), s => s.replace('Build it', 'Skip it')), `Forged\n\nJob: ${id}\nEvent: ${event}\nExecutor: alpha@m1\nVia: solos`);
    assert.ok(out.some(p => only.test(p)), `${event}: ${out}`);
  }
  w.cleanup();
});

test('a merge that edits a pipeline file itself is refused; merging the owner\'s edit with code passes', () => {
  const { w, owner, alpha } = signedWorld();
  const id = newJob(alpha, 'Work', '--start');
  const base = head(alpha);
  const mergeSide = (change, extra = () => {}) => {
    alpha.git('checkout', '-q', '-b', 'side', base); change(); alpha.git('checkout', '-q', 'main');
    edit(alpha, 'main.md', () => 'main\n'); alpha.git('add', 'main.md'); commit(alpha, `Main work\n\nJob: ${id}`);
    assert.equal(gitAs(alpha, ['merge', '-q', '--no-ff', '--no-commit', 'side']).code, 0);
    extra(); alpha.git('add', '-A'); commit(alpha, 'Merge side');
    const out = found(alpha, base);
    alpha.git('reset', '-q', '--hard', base); alpha.git('branch', '-q', '-D', 'side');
    return out;
  };
  const code = () => { edit(alpha, 'side.md', () => 'side\n'); alpha.git('add', 'side.md'); commit(alpha, `Side work\n\nJob: ${id}`); };
  assert.deepEqual(mergeSide(code, () => edit(alpha, pipeRel('site'), s => s.replace('Build it', 'Skip it'))),
    [`Merge side: is a merge that changes ${pipeRel('site')} beyond what its parents hold; only owner may, or rebase instead`]);
  sync(owner); ownerPipe(owner, 'site', ['{ id: build, title: Build it well }']); alpha.git('fetch', '-q');
  assert.deepEqual(mergeSide(() => alpha.git('merge', '-q', '--ff-only', 'origin/main')), []);
  w.cleanup();
});

test('#36: only the owner changes or clears a set pipeline, in the command and in CI', () => {
  const { w, owner, alpha } = signedWorld();
  ownerPipe(owner, 'other', ['{ id: a, title: A }'], alpha);
  const id = started(alpha, 'Parent', '--pipeline', 'site');
  for (const name of ['other', 'none']) refused(alpha, ['job', 'edit', id, '--pipeline', name], /Only owner can change or clear a pipeline that is set/);
  const file = fileOf(alpha, id);
  const trial = change => {
    const base = head(alpha);
    edit(alpha, file, change); forge(alpha, id, 'edited');
    const out = found(alpha, base);
    alpha.git('reset', '-q', '--hard', base);
    return out;
  };
  for (const to of ['other', 'none']) assert.deepEqual(trial(s => s.replace(/^pipeline: site$/m, `pipeline: ${to}`)),
    [`Forged ${id}: sets pipeline of ${file} to ${to}; Event: edited sets it to a value where there was none only`]);
  assert.match(trial(s => s.replace(/^pipeline: site\n/m, '')).join(), /sets pipeline of .* to undefined; Event: edited/);
  assert.deepEqual(trial(s => s.replace(/^updated: .*$/m, 'updated: 2026-12-06')), [], 'a pipeline left as it was is not a change');
  // The same value through the command is no change of pipeline either.
  const base = head(alpha);
  ok(alpha.run(['job', 'edit', id, '--pipeline', 'site'], { env: { SOLOS_TODAY: '2026-12-06' } }));
  clean(alpha, base);
  // The owner may, and CI takes it.
  sync(owner);
  for (const name of ['other', 'none']) ok(owner.run(['job', 'edit', id, '--pipeline', name]));
  assert.equal(show(owner, id).pipeline, 'none');
  clean(owner, base);
  w.cleanup();
});

test('a non-owner may set the first pipeline, on a new job or one with none', () => {
  const { w, alpha } = signedWorld();
  const base = head(alpha);
  const plain = newJob(alpha, 'Plain', '--start');
  assert.equal(show(alpha, plain).pipeline, 'none');
  ok(alpha.run(['job', 'edit', plain, '--pipeline', 'site']));
  newJob(alpha, 'From the start', '--pipeline', 'site');
  const unclaimed = newJob(alpha, 'Unclaimed');
  ok(alpha.run(['job', 'edit', unclaimed, '--pipeline', 'site']));
  clean(alpha, base);
  w.cleanup();
});

test('#36: job done refuses a job whose pipeline has a step with no job, until job plan has run', () => {
  const { w, owner, alpha, beta } = signedWorld();
  ownerPipe(owner, 'one', ['{ id: a, title: A }'], alpha, beta);
  const base = head(alpha);
  const id = started(alpha, 'Parent', '--pipeline', 'one', '--check', 'exit 0');
  const before = alpha.read(fileOf(alpha, id));
  const r = refused(alpha, ['job', 'done', id, 'All done'], /has one steps with no job yet: a\.$/);
  assert.match(r.fix, new RegExp(`solos job plan ${id}`));
  assert.equal(alpha.read(fileOf(alpha, id)), before, 'the job stays as it was, with no proof of a check run');
  const [child] = ok(alpha.run(['job', 'plan', id])).planned;
  refused(alpha, ['job', 'done', id, 'All done'], /has open child jobs/);
  // A planned child carries its parent's pipeline and has nothing of its own to plan.
  sync(beta); ok(beta.run(['start', child.id])); ok(beta.run(['checkpoint', child.id, 'did it'])); ok(beta.run(['job', 'done', child.id, 'done']));
  sync(alpha); assert.equal(ok(alpha.run(['job', 'done', id, 'All done'])).status, 'done');
  // No pipeline, and "none", finish as before.
  const none = started(alpha, 'No pipeline');
  assert.equal(ok(alpha.run(['job', 'done', none, 'x'])).status, 'done');
  clean(alpha, base);
  w.cleanup();
});

test('a pipeline that gained a step after planning, or cannot be read, keeps the job from finishing', () => {
  const { w, owner, alpha } = signedWorld();
  ownerPipe(owner, 'one', ['{ id: a, title: A }'], alpha);
  const id = started(alpha, 'Parent', '--pipeline', 'one');
  const [a] = ok(alpha.run(['job', 'plan', id])).planned;
  sync(owner); ok(owner.run(['job', 'drop', a.id, 'x'])); // a dropped child still counts as planned
  ownerPipe(owner, 'one', ['{ id: a, title: A }', '{ id: b, title: B, gate: owner }'], alpha);
  refused(alpha, ['job', 'done', id, 'x'], /has one steps with no job yet: b\./);
  ownerPipe(owner, 'one', ['{ id: a, title: A, after: [zz] }'], alpha);
  refused(alpha, ['job', 'done', id, 'x'], /has a pipeline \(one\) with problems/);
  w.cleanup();
});

test('CI refuses a forged done or review on a job with unplanned steps', () => {
  const { w, alpha } = signedWorld();
  for (const [event, flags, fields] of [['done', [], { status: 'done', claimed_by: 'none', claimed_at: 'none', claim_session: 'none' }], ['review', ['--review'], { status: 'review' }]]) {
    const id = started(alpha, `Forge ${event}`, '--pipeline', 'site', ...flags);
    const base = head(alpha); const file = fileOf(alpha, id);
    edit(alpha, file, s => Object.entries(fields).reduce((t, [k, v]) => t.replace(new RegExp(`^${k}: .*$`, 'm'), `${k}: ${v}`), s) + `${stampLine('alpha@m1', 'done')}\n`);
    forge(alpha, id, event);
    assert.deepEqual(found(alpha, base), [`Forged ${id}: Event: ${event} on ${file}: ${id} has site steps with no job yet: build, review`]);
    alpha.git('reset', '-q', '--hard', base);
  }
  w.cleanup();
});

test('the owner is refused too on unplanned steps, and may take the pipeline off; the owner\'s pipeline edits pass', () => {
  const { w, owner } = signedWorld();
  const base = head(owner);
  edit(owner, pipeRel('site'), s => s.replace('Build it', 'Build it well')); commit(owner, 'Edit a pipeline');
  owner.git('mv', 'areas/development/pipelines/site', 'areas/development/pipelines/web'); commit(owner, 'Move a pipeline');
  const id = newJob(owner, 'Parent', '--pipeline', 'web');
  refused(owner, ['job', 'done', id, 'x'], /has web steps with no job yet: build, review/);
  ok(owner.run(['job', 'edit', id, '--pipeline', 'none']));
  assert.equal(ok(owner.run(['job', 'done', id, 'x'])).status, 'done');
  owner.git('rm', '-q', pipeRel('web')); commit(owner, 'Delete a pipeline');
  clean(owner, base);
  w.cleanup();
});

test('#37: job plan refuses a pipeline file that differs from the last commit, staged or not', () => {
  const { w, owner, alpha } = signedWorld();
  const id = started(alpha, 'Parent', '--pipeline', 'site');
  const added = pipeText(['{ id: build, title: Build it }', '{ id: extra, title: Extra }']);
  const plan = (m, change, shows) => {
    change();
    const before = head(m);
    const r = m.run(['job', 'plan', id]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.json.error, /areas\/development\/pipelines\/\S+\/README\.md differs from the last commit/);
    assert.match(r.json.fix, /Commit it first/);
    assert.equal(head(m), before, 'nothing is committed');
    assert.equal(status(m), shows.trim(), 'only the change made here is left'); // m.git trims
    m.git('reset', '-q', '--hard'); m.git('clean', '-qfd');
  };
  const rel = pipeRel('site');
  plan(alpha, () => edit(alpha, rel, () => added), ` M ${rel}`);
  plan(alpha, () => { edit(alpha, rel, () => added); alpha.git('add', rel); }, `M  ${rel}`);
  sync(owner);
  plan(owner, () => edit(owner, rel, () => added), ` M ${rel}`); // the owner too
  // A pipeline that was never committed.
  ownerPipe(owner, 'tmp', ['{ id: a, title: A }']);
  const other = newJob(owner, 'Other', '--pipeline', 'tmp');
  owner.git('rm', '-q', '--cached', pipeRel('tmp')); commit(owner, 'Untrack it');
  const r = owner.run(['job', 'plan', other]);
  assert.match(r.json.error, /tmp\/README\.md differs from the last commit/);
  owner.git('add', pipeRel('tmp')); commit(owner, 'Track it'); owner.git('push', '-q');
  // Committed, it plans, and CI takes it.
  ownerPipe(owner, 'site', ['{ id: build, title: Build it }', '{ id: extra, title: Extra }'], alpha);
  const base = head(alpha);
  assert.deepEqual(ok(alpha.run(['job', 'plan', id])).planned.map(p => p.step), ['build', 'extra']);
  clean(alpha, base);
  w.cleanup();
});

// ---- a planned child's gates are the owner's ----

// A parent held by alpha, planned from `pipeline`, with its children's ids by step.
function planned(t, pipeline, steps, ...flags) {
  ownerPipe(t.owner, pipeline, steps, t.alpha, t.beta);
  const base = head(t.alpha);
  const id = started(t.alpha, `Parent of ${pipeline}`, '--pipeline', pipeline, ...flags);
  const made = ok(t.alpha.run(['job', 'plan', id])).planned;
  return { base, id, kid: Object.fromEntries(made.map(m => [m.step, m.id])) };
}
const work = (m, id, ...flags) => { sync(m); ok(m.run(['start', id])); ok(m.run(['checkpoint', id, 'did it'])); return ok(m.run(['job', 'done', id, 'done', ...flags])); };
// What CI says about a forged commit by alpha, which is then thrown away.
function forged(m, id, event, change) {
  const base = head(m);
  change(); m.git('add', '-A'); forge(m, id, event, 'Trial');
  const out = found(m, base);
  m.git('reset', '-q', '--hard', base);
  return out;
}

// Over the list and not over routes: a new event, or a new field in FROM_STEP, is covered without anyone adding a case.
test('no event but the owner\'s changes what a planned child carries from its pipeline, or drops it', () => {
  const t = signedWorld(); const { w, owner, alpha } = t;
  const { kid } = planned(t, 'one', ['{ id: a, title: A }']);
  sync(owner);
  const id = kid.a; const file = fileOf(owner, id);
  // alpha holds the child, so the refusals are about the field and not about who.
  ownerSets(owner, file, { status: 'in-progress', claimed_by: 'alpha@m1', claimed_at: '2026-12-05T08:00:00.000Z', claim_session: 'abc' });
  sync(alpha);
  const to = { depends_on: 'T1', review_of: 'T1', pipeline: 'site', check: 'exit 0', review: 'beta@m2', gate: 'owner', step: 'other' };
  assert.deepEqual(Object.keys(to).sort(), [...FROM_STEP].sort(), 'a value to forge for every field in FROM_STEP');
  const events = Object.keys(ALLOWLIST).filter(k => !ALLOWLIST[k].owner);
  for (const event of events) {
    for (const field of FROM_STEP) {
      const out = forged(alpha, id, event, () => touch(alpha, file, { [field]: to[field] }));
      assert.ok(out.some(p => new RegExp(`(changes|sets) ${field} of ${file}`).test(p)), `${event} ${field}: ${out}`);
    }
    const out = forged(alpha, id, event, () => {
      touch(alpha, file, { status: 'dropped', claimed_by: 'none', claimed_at: 'none', claim_session: 'none' }, stampLine('alpha@m1', 'dropped'));
      fs.mkdirSync(path.join(alpha.space, path.dirname(file), 'dropped'), { recursive: true });
      alpha.git('mv', file, path.join(path.dirname(file), 'dropped', path.basename(file)));
    });
    const why = event === 'dropped' ? new RegExp(`${id} is planned from step a, which only owner may drop`) : new RegExp(`(changes|sets) status of `);
    assert.ok(out.some(p => why.test(p)), `${event} drops it: ${out}`);
    if (event === 'dropped') assert.equal(out.length, 1, `dropped has no other reason: ${out}`);
  }
  // The list says it where an entry names such a field at all; `review` routing is the one exception.
  for (const event of events) for (const [k, spec] of Object.entries(ALLOWLIST[event].fields || {}))
    if (FROM_STEP.includes(k) && !(event === 'review' && k === 'review')) assert.ok(spec instanceof Unplanned, `${event} may change ${k} of a planned child`);
  w.cleanup();
});

test('a gate step cannot be dropped, by the command or forged, and the owner may drop it', () => {
  const t = signedWorld(); const { w, owner, alpha } = t;
  const { base, id, kid } = planned(t, 'gated', ['{ id: build, title: Build }', '{ id: ship, title: Ship it, gate: owner, after: [build] }']);
  work(alpha, kid.build);
  ok(alpha.run(['start', kid.ship]));
  refused(alpha, ['job', 'drop', kid.ship, 'skip'], new RegExp(`Only owner can drop ${kid.ship}, planned from step ship`));
  refused(alpha, ['job', 'done', id, 'x'], /has open child jobs/);
  clean(alpha, base);
  // The owner may, and the dropped step then counts as planned.
  sync(owner); ok(owner.run(['job', 'drop', kid.ship, 'not needed'])); sync(alpha);
  assert.equal(ok(alpha.run(['job', 'done', id, 'x'])).status, 'done');
  clean(alpha, base);
  w.cleanup();
});

test('a holder cannot take away what a planned step waits on or reviews', () => {
  const t = signedWorld(); const { w, owner, alpha } = t;
  const { base, kid } = planned(t, 'g2', ['{ id: approve, title: Approve, gate: owner }', '{ id: deploy, title: Deploy, after: [approve] }', '{ id: look, title: Look, review_of: deploy }']);
  for (const args of [['--depends-on', 'none'], ['--review-of', 'none']]) {
    const target = args[0] === '--depends-on' ? kid.deploy : kid.look;
    sync(alpha); ok(alpha.run(['job', 'edit', target, '--priority', '1'])); // an open child is otherwise editable
    refused(alpha, ['job', 'edit', target, ...args], /Only owner can change (depends_on|review_of) of \S+, planned from step/);
  }
  for (const args of [['--check', 'exit 0'], ['--pipeline', 'none']])
    refused(alpha, ['job', 'edit', kid.deploy, ...args], /planned from step deploy|a pipeline that is set/);
  refused(alpha, ['job', 'edit', kid.look, '--review'], new RegExp(`Only owner can change review of ${kid.look}, planned from step look`));
  assert.equal(alpha.run(['start', kid.deploy]).code, 1, 'still waits on the gate');
  clean(alpha, base);
  sync(owner); ok(owner.run(['job', 'edit', kid.deploy, '--depends-on', 'none']));
  clean(owner, base);
  w.cleanup();
});

test('a planned child the owner gave another pipeline plans it before it finishes', () => {
  const t = signedWorld(); const { w, owner, alpha } = t;
  ownerPipe(owner, 'gx', ['{ id: ok, title: Ok, gate: owner }'], alpha);
  const { base, kid } = planned(t, 'plain', ['{ id: one, title: One }']);
  sync(owner); ok(owner.run(['job', 'edit', kid.one, '--pipeline', 'gx'])); sync(alpha);
  ok(alpha.run(['start', kid.one])); ok(alpha.run(['checkpoint', kid.one, 'did it']));
  refused(alpha, ['job', 'done', kid.one, 'x'], /has gx steps with no job yet: ok\./);
  const file = fileOf(alpha, kid.one);
  const out = forged(alpha, kid.one, 'done', () => touch(alpha, file, { status: 'done', claimed_by: 'none', claimed_at: 'none', claim_session: 'none' }, stampLine('alpha@m1', 'done')));
  assert.deepEqual(out, [`Trial ${kid.one}: Event: done on ${file}: ${kid.one} has gx steps with no job yet: ok`]);
  // Planned, its own steps are planned children of the same pipeline, which have nothing to plan.
  const [made] = ok(alpha.run(['job', 'plan', kid.one])).planned;
  work(alpha, made.id);
  sync(owner); ok(owner.run(['job', 'approve', made.id])); sync(alpha);
  assert.equal(ok(alpha.run(['job', 'done', kid.one, 'x'])).status, 'done');
  clean(alpha, base);
  w.cleanup();
});

test('approving rechecks the steps: one added in review, planned or not, keeps the job from being approved', () => {
  const t = signedWorld(); const { w, owner, alpha, beta } = t;
  ownerPipe(owner, 'one', ['{ id: a, title: A }'], alpha, beta);
  const base = head(alpha);
  const g = started(beta, 'Boss');
  sync(alpha);
  const p = started(alpha, 'Parent', '--parent', g, '--review', '--pipeline', 'one');
  const [a] = ok(alpha.run(['job', 'plan', p])).planned;
  work(alpha, a.id);
  assert.equal(ok(alpha.run(['job', 'done', p, 'x'])).status, 'review');
  assert.equal(show(alpha, p).review, 'beta@m2');
  ownerPipe(owner, 'one', ['{ id: a, title: A }', '{ id: b, title: B, gate: owner }'], alpha, beta);
  const file = fileOf(beta, p);
  const done = path.join(path.dirname(file), 'done', path.basename(file));
  const approve = () => forged(beta, p, 'approved', () => {
    touch(beta, file, { status: 'done', claimed_by: 'none', claimed_at: 'none', claim_session: 'none' }, stampLine('beta@m2', 'approved'));
    fs.mkdirSync(path.join(beta.space, path.dirname(file), 'done'), { recursive: true });
    beta.git('mv', file, done);
  });
  refused(beta, ['job', 'approve', p], /has one steps with no job yet: b\./);
  assert.deepEqual(approve(), [`Trial ${p}: Event: approved on ${done}: ${p} has one steps with no job yet: b`]);
  // Planned while in review, the new gate step is open, and that holds the approval too.
  sync(alpha); const [b] = ok(alpha.run(['job', 'plan', p])).planned; sync(beta);
  refused(beta, ['job', 'approve', p], new RegExp(`has open pipeline steps: ${b.id} \\(open\\)`));
  assert.deepEqual(approve(), [`Trial ${p}: Event: approved on ${done}: ${p} has open pipeline steps: ${b.id}`]);
  sync(owner); refused(owner, ['job', 'approve', p], /has open pipeline steps/); // the owner too
  work(alpha, b.id);
  sync(owner); ok(owner.run(['job', 'approve', b.id])); sync(beta);
  assert.equal(ok(beta.run(['job', 'approve', p])).status, 'done');
  clean(beta, base);
  w.cleanup();
});

test('a reviewed step still routes to the parent\'s holder, who approves it', () => {
  const t = signedWorld(); const { w, alpha, beta } = t;
  const { base, kid } = planned(t, 'look', ['{ id: build, title: Build }', '{ id: check, title: Check, review_of: build }']);
  assert.equal(work(beta, kid.build).status, 'review');
  sync(alpha);
  assert.equal(show(alpha, kid.build).review, 'alpha@m1');
  assert.equal(ok(alpha.run(['job', 'approve', kid.build])).status, 'done');
  clean(alpha, base);
  w.cleanup();
});

// ---- a step is matched within its pipeline ----

// alpha's parent planned from `plain`, with the owner then able to point it or its child at `gx`, which gates the same step.
function twoPipelines() {
  const t = signedWorld();
  ownerPipe(t.owner, 'gx', ['{ id: one, title: One, gate: owner }'], t.alpha, t.beta);
  return { ...t, ...planned(t, 'plain', ['{ id: one, title: One }']) };
}
const ownerEdits = ({ owner, alpha }, id, ...flags) => { sync(owner); ok(owner.run(['job', 'edit', id, ...flags])); sync(alpha); };

test('F1(a): the owner clearing a parent\'s pipeline does not let its holder adopt the one a child was given', () => {
  const t = twoPipelines(); const { w, alpha, base, id, kid } = t;
  ownerEdits(t, kid.one, '--pipeline', 'gx');
  ownerEdits(t, id, '--pipeline', 'none');
  const before = head(alpha);
  refused(alpha, ['job', 'edit', id, '--pipeline', 'gx'], new RegExp(`Only owner can set a pipeline on ${id}, which has jobs planned from steps`));
  assert.equal(head(alpha), before, 'nothing is committed');
  // Forged, CI refuses it too.
  const file = fileOf(alpha, id);
  assert.deepEqual(forged(alpha, id, 'edited', () => touch(alpha, file, { pipeline: 'gx' })),
    [`Trial ${id}: Event: edited on ${file}: sets a pipeline on ${id}, which has jobs planned from steps, as only owner may`]);
  clean(alpha, base);
  // The owner may, and has then chosen it.
  ownerEdits(t, id, '--pipeline', 'gx');
  clean(alpha, base);
  w.cleanup();
});

test('F1(b): a child planned from another pipeline plans nothing, so the new pipeline\'s steps are planned', () => {
  const t = twoPipelines(); const { w, alpha, base, id, kid } = t;
  ownerEdits(t, id, '--pipeline', 'gx');
  refused(alpha, ['job', 'done', id, 'x'], /has open child jobs/);
  ownerEdits(t, kid.one, '--pipeline', 'none');
  work(alpha, kid.one);
  refused(alpha, ['job', 'done', id, 'x'], /has gx steps with no job yet: one\./);
  const file = fileOf(alpha, id);
  const out = forged(alpha, id, 'done', () => touch(alpha, file, { status: 'done', claimed_by: 'none', claimed_at: 'none', claim_session: 'none' }, stampLine('alpha@m1', 'done')));
  assert.ok(out.some(p => p.endsWith(`${id} has gx steps with no job yet: one`)), out.join('\n'));
  const made = ok(alpha.run(['job', 'plan', id])).planned;
  assert.deepEqual(made.map(m => [m.step, m.gate]), [['one', 'owner']]);
  assert.equal(work(alpha, made[0].id).status, 'review', 'the new pipeline\'s gate binds');
  refused(alpha, ['job', 'done', id, 'x'], /has open child jobs/);
  clean(alpha, base);
  w.cleanup();
});

test('F3: a reviewer\'s job approve needs a committed checkout, so a local pipeline change cannot pass it', () => {
  const t = signedWorld(); const { w, owner, alpha, beta } = t;
  ownerPipe(owner, 'one', ['{ id: a, title: A }'], alpha, beta);
  // beta holds the parent, so alpha's job done sends the job to beta for review.
  const top = started(beta, 'Top'); sync(alpha);
  const id = started(alpha, 'Parent', '--parent', top, '--pipeline', 'one', '--review');
  const [a] = ok(alpha.run(['job', 'plan', id])).planned;
  work(alpha, a.id);
  assert.equal(ok(alpha.run(['job', 'done', id, 'All done'])).status, 'review');
  ownerPipe(owner, 'one', ['{ id: a, title: A }', '{ id: b, title: B }'], alpha, beta);
  sync(beta);
  const base = head(beta);
  for (const change of [() => fs.rmSync(path.join(beta.space, pipeRel('one'))), () => edit(beta, pipeRel('one'), () => pipeText(['{ id: a, title: A }']))]) {
    change();
    const r = beta.run(['job', 'approve', id]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.json.error, /^Uncommitted work in .*pipelines\/one\/README\.md/);
    assert.equal(head(beta), base, 'nothing is committed');
    beta.git('checkout', '--', '.');
  }
  refused(beta, ['job', 'approve', id], /has one steps with no job yet: b\./);
  // Committed and every step finished, the reviewer approves.
  sync(alpha); const [b] = ok(alpha.run(['job', 'plan', id])).planned; work(alpha, b.id);
  sync(beta); assert.equal(ok(beta.run(['job', 'approve', id])).status, 'done');
  clean(beta, base);
  w.cleanup();
});
