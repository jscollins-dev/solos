// The commit allowlist (cli/lib/allowlist.mjs): `solos check --commits` judges every non-owner Via: solos commit by its Event:.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world } from './helpers.mjs';
import { gitAs, edit } from './helpers-c.mjs';
import { ALLOWLIST, SIGNER, ANY } from '../cli/lib/allowlist.mjs';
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
const found = (m, base) => { const r = m.run(['check', '--commits', `${base}..HEAD`]); return (r.json?.problems || []).map(p => `${p.subject}: ${p.problem}`); };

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
    'updated', 'next', 'check', 'waiting_on', 'claimed_by', 'claimed_at', 'claim_session', 'step', 'gate']);
  for (const [event, e] of Object.entries(ALLOWLIST)) {
    const shape = Object.keys(e).filter(k => !['owner', 'add', 'move', 'nextId', 'fields', 'lines'].includes(k));
    assert.deepEqual(shape, [], `${event} has keys the checker does not read`);
    if (e.owner) { assert.deepEqual(Object.keys(e), ['owner'], `${event} is owner only and lists nothing else`); continue; }
    for (const k of [...Object.keys(e.fields || {}), ...Object.keys(e.add || {})]) assert.ok(known.has(k), `${event} names ${k}, which is not a job field`);
    for (const k of ['id', 'parent', 'area', 'step', 'gate']) assert.equal(e.fields?.[k], undefined, `${event} may change ${k} of an existing job`);
    for (const spec of Object.values(e.fields || {})) assert.ok(spec === ANY || spec === SIGNER || Array.isArray(spec));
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
  assert.equal(r1.code, 0, JSON.stringify(r1.json?.problems));
  assert.equal(r1.json.ok, true);
  assert.deepEqual(r1.json.problems, []);
  assert.ok(r1.json.checked >= listing.length - 1);
  // The commands covered, for the record.
  assert.deepEqual([...ran].sort(), ['checkpoint', 'end', 'handoff', 'job answer', 'job approve', 'job drop', 'job edit', 'job done', 'job new', 'job plan', 'job reopen',
    'job return', 'job take', 'job work', 'next', 'note', 'resume', 'ask', 'start'].sort());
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
