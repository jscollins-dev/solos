// The runner (spec: "The runner"): on an executor's machine, works the jobs the owner released (solos job go) and the
// steps planned from them, one headless worker at a time, in the executor's own checkout. It holds no authority of its
// own: it runs as the executor, starts the executor's `headless` launch entry, and changes jobs only through solos
// commands (note, ask). What it keeps between runs (the lock, the current session, owed restarts, a usage pause, runs
// lines not yet pushed, logs) lives in the state folder, never in the space.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stateDir } from './config.mjs';
import { git, fetch } from './git.mjs';
import { transact } from './txn.mjs';
import { message } from './events.mjs';
import { listJobs, findJob, released, OPEN_STATUSES } from './jobs.mjs';
import { readiness, statusMap, reviewOf, workedOn } from './deps.mjs';
import { checkFreeze } from './freeze.mjs';
import { SolosError, refuse } from './errors.mjs';
import { agentCommand, promptFor, hasLaunch } from './launch.mjs';
import { unverifiedRelease } from './signers.mjs';
import { redactSecrets } from './secrets.mjs';
import { escapeRe } from './frontmatter.mjs';
import { makeLine, readReport, runsFile } from './runs.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'solos.mjs');
export const DEFAULT_MINUTES = 60; // a worker's time limit
export const DEFAULT_PAUSE = 30; // minutes paused after the usage limit, unless the executor's `limit` says otherwise
const RETRIES = 1; // a held job is started once more with solos resume; after that the supervisor is asked
const TAIL = 4 << 20; // output kept per session, for the log, the limit and the report

const now = () => new Date(process.env.SOLOS_NOW || Date.now());
const iso = d => d.toISOString().replace(/\.\d+Z$/, 'Z');
const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const killGroup = (pid, sig) => { try { process.kill(-pid, sig); } catch {} };
const hash = job => crypto.createHash('sha1').update(fs.readFileSync(job.path)).digest('hex');
const num = (space, j) => Number(j.id.slice(space.prefix.length));

export class Runner {
  // say(text): progress for people. minutes: a worker's time limit.
  constructor(space, exec, { minutes = DEFAULT_MINUTES, say = () => {} } = {}) {
    this.space = space; this.exec = exec; this.minutes = minutes; this.say = say;
    this.entry = space.executors[exec];
    if (space.isOwner(exec)) refuse('The runner works as an executor, never as the owner.', `Run it as the executor whose jobs it starts (SOLOS_EXECUTOR), on that executor's machine.`);
    if (!this.entry) refuse(`${exec} is not in ${space.name}'s executors.json.`, `${space.owner} adds it, with a headless launch entry.`);
    if (!hasLaunch(this.entry) || !Array.isArray(this.entry.headless) || !this.entry.headless.length)
      refuse(`${exec} has no headless launch entry in ${space.name}'s executors.json.`, `${space.owner} adds "headless": the command that starts the agent without a terminal, naming the tools it may use.`);
    this.dir = path.join(stateDir(), 'runner', space.name, exec.replace(/[^\w.@-]/g, '_'));
    fs.mkdirSync(path.join(this.dir, 'logs'), { recursive: true });
    this.child = null;
  }

  // One runner per executor per space on a machine. The lock is the highest-numbered lock.<n> in the state folder,
  // holding its runner's pid. It appears whole (written aside, then linked), and a lock left by a runner that died is
  // taken over by creating the next number, which only one can do: nothing another runner may hold is ever removed.
  lock() {
    const tmp = path.join(this.dir, `.lock-${process.pid}`);
    const file = n => path.join(this.dir, `lock.${n}`);
    const top = () => Math.max(0, ...fs.readdirSync(this.dir).map(f => Number(f.match(/^lock\.(\d+)$/)?.[1] || 0)));
    fs.writeFileSync(tmp, String(process.pid));
    try {
      for (;;) {
        const last = top();
        if (last) {
          let pid; try { pid = Number(fs.readFileSync(file(last), 'utf8')); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
          if (alive(pid)) refuse(`A runner already works ${this.space.name} as ${this.exec} on this machine.`, `One runner per executor per space: stop it first (its pid is in ${file(last)}).`);
        }
        const mine = last + 1;
        try { fs.linkSync(tmp, file(mine)); } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
        if (top() !== mine) { fs.rmSync(file(mine), { force: true }); continue; } // someone got further meanwhile
        for (let n = 1; n < mine; n++) fs.rmSync(file(n), { force: true });
        this.held = file(mine);
        return;
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  // The number stays, marked free, so lock numbers only ever go up.
  unlock() {
    if (!this.held) return;
    const tmp = path.join(this.dir, `.lock-${process.pid}`);
    fs.writeFileSync(tmp, '0'); fs.renameSync(tmp, this.held);
    this.held = null;
  }
  // Stops the worker's whole process group, as the time limit does. The session is recorded on the next start.
  stopWorker() { if (this.child?.pid) killGroup(this.child.pid, 'SIGKILL'); }

  get state() {
    const f = path.join(this.dir, 'state.json');
    try { return { jobs: {}, pending: [], session: null, pause: null, notes: [], noted: {}, ...JSON.parse(fs.readFileSync(f, 'utf8')) }; } catch { return { jobs: {}, pending: [], session: null, pause: null, notes: [], noted: {} }; }
  }
  save(s) { const f = path.join(this.dir, 'state.json'); fs.writeFileSync(f + '.tmp', JSON.stringify(s, null, 2) + '\n'); fs.renameSync(f + '.tmp', f); }

  // One turn: record a session a dead runner left, push waiting runs lines, then start at most one worker and handle
  // how it ended. Returns { started, job, ending, reason, code, wait }.
  async step() {
    await this.recover();
    const blocked = this.blocked();
    if (blocked) { this.say(blocked.reason); return { started: false, ...blocked }; }
    await this.flush();
    this.postNotes();
    const s = this.state;
    if (s.pause) {
      const left = Date.parse(s.pause.until) - now();
      if (left > 0) { this.say(`${this.exec} is paused (usage limit) until ${s.pause.until}; starting nothing.`); return { started: false, reason: 'paused', until: s.pause.until, wait: left }; }
      if (s.pause.resume) (s.jobs[s.pause.job] ||= {}).resume = 'pause';
      this.say(`The pause for ${this.exec} is over.`);
      s.pause = null; this.save(s);
    }
    if (!this.owedAsks()) return { started: false, reason: 'a question to a supervisor could not be pushed' };
    const pick = this.pick();
    this.postNotes();
    if (!pick.job) {
      this.say(pick.reason === 'nothing to start' ? `Nothing released for ${this.exec} to start in ${this.space.name}.` : pick.reason);
      return { started: false, reason: pick.reason };
    }
    return this.work(pick);
  }

  // Why nothing may start now, or null: uncommitted work in the checkout, no remote, or a freeze.
  blocked() {
    const root = this.space.root;
    const st = git(root, ['status', '--porcelain', '--untracked-files=all'], { allowFail: true });
    if (st) return { reason: `${this.space.name} has uncommitted changes (${st.split('\n').map(l => l.slice(3)).slice(0, 3).join(', ')}); starting nothing until the checkout is clean.` };
    if (!fetch(root)) return { reason: `The remote of ${this.space.name} cannot be reached; starting nothing.` };
    if (git(root, ['rebase', '--quiet', '@{u}'], { allowFail: true }) === null) {
      git(root, ['rebase', '--abort'], { allowFail: true });
      return { reason: `${this.space.name} cannot be brought up to date with its remote; starting nothing until it is fixed by hand.` };
    }
    const frozen = this.frozen();
    return frozen ? { reason: `${frozen} Starting nothing.`, code: 3 } : null;
  }
  frozen() {
    try { checkFreeze(this.exec); return null; } catch (e) { if (e instanceof SolosError && e.code === 3) return e.message; throw e; }
  }

  // The job to start: a restart the runner owes (a job it started that stopped while still held), else the best job
  // released to this executor that it may take: open and unclaimed and ready, or reserved for it (after an answer or a
  // return). Priority first, then the oldest. { job, verb: 'start' | 'resume', kind, cmd }, or { reason } for none.
  pick() {
    const { space, exec } = this;
    const s = this.state;
    const jobs = listJobs(space); const byId = new Map(jobs.map(j => [j.id, j])); const statuses = statusMap(jobs);
    const mine = j => j.data.claimed_by === exec;
    const verified = new Map(); const refusals = [];
    const startable = (job, verb, kind) => {
      const cmd = this.mayStart(job, verb, kind, verified);
      if (cmd.reason) { refusals.push(cmd.reason); return null; }
      return { job, verb, kind, cmd };
    };
    for (const [id, st] of Object.entries(s.jobs)) {
      if (!st.resume) continue;
      const j = byId.get(id);
      if (!j || !mine(j) || j.data.claim_session === 'handoff' || j.data.status !== 'in-progress') { delete st.resume; this.save(s); continue; } // moved on
      const go = released(space, j, jobs) && startable(j, 'resume', st.resume);
      if (go) return go;
    }
    const max = Number(this.entry.max_workers ?? 1);
    const held = jobs.filter(j => mine(j) && OPEN_STATUSES.includes(j.data.status));
    const fits = j => {
      const d = j.data;
      const free = d.status === 'open' && !j.claimed;
      const reserved = mine(j) && d.claim_session === 'handoff' && ['open', 'in-progress'].includes(d.status);
      if (!(free || reserved) || !released(space, j, jobs) || !space.canClaim(exec, d.area)) return false;
      if (d.status === 'open' && !readiness(d, statuses).ready) return false;
      if (s.jobs[j.id]?.skip === hash(j)) return false; // never claimed last time, and nothing has changed since
      const work = reviewOf(d) && byId.get(reviewOf(d));
      return !(work && workedOn(work, exec)); // a review needs another worker
    };
    const ready = jobs.filter(fits).sort((a, b) => Number(a.data.priority) - Number(b.data.priority) || num(space, a) - num(space, b));
    const room = ready.filter(j => held.filter(h => h.id !== j.id).length < max);
    for (const job of room) {
      const go = startable(job, 'start', 'new');
      if (go) return go;
    }
    if (refusals.length) return { reason: refusals.join(' ') };
    if (ready.length) return { reason: `${exec} already holds ${held.length} of max_workers ${max} (${held.map(h => `${h.id} ${h.data.status}`).join(', ')}), so ${ready.map(j => j.id).join(', ')} wait${ready.length === 1 ? 's' : ''} until one of those is finished.` };
    return { reason: 'nothing to start' };
  }

  // The command to start `job` with, or { reason } why it may not start: its release does not stand (the runner acts
  // only on what the owner signed and CI accepts), or the launch entry refuses it. Either leaves one note on the job.
  mayStart(job, verb, kind, verified) {
    const { space, exec } = this; const id = job.id;
    const by = job.data.run ? id : job.data.parent; // the released job: itself, or the one it was planned from
    if (!verified.has(by)) verified.set(by, unverifiedRelease(space, by));
    const bad = verified.get(by);
    if (bad) {
      this.noteOnce(`release:${by}:${bad.release}`, id, `The runner starts nothing under the release of ${by}: ${bad.commit ? `commit ${bad.commit} does not pass solos check --commits` : 'no commit made that release'}. ${space.owner} looks at it, then releases again (solos job go ${by} --stop, then solos job go ${by}).`);
      return { reason: `Not starting ${id}: the release of ${by} does not stand. ${bad.commit ? `Commit ${bad.commit} ` : ''}${bad.problem}.` };
    }
    const why = verb === 'resume' ? (kind === 'pause' ? 'Your last session on it stopped at the usage limit; carry on where it left off.'
      : 'Your last session on it stopped before the job was finished; carry on where it left off.') : null;
    try {
      const cmd = agentCommand(space, exec, this.entry, job, 'headless', promptFor(space, id, { verb, why }));
      const s = this.state;
      if (s.noted[`launch:${id}`]) { delete s.noted[`launch:${id}`]; this.save(s); }
      return cmd;
    } catch (e) {
      if (!(e instanceof SolosError)) throw e;
      this.noteOnce(`launch:${id}`, id, `The runner cannot start ${exec} on ${id}: ${e.message}`);
      return { reason: `Cannot start ${id}: ${e.message}` };
    }
  }

  noteOnce(key, id, text) {
    const s = this.state;
    if (s.noted[key]) return;
    s.noted[key] = true; s.notes.push({ id, text }); this.save(s);
  }

  // Notes the runner owes, posted with solos note. One that cannot be posted (a freeze, no network) is tried again.
  postNotes() {
    const left = [];
    for (const n of this.state.notes) {
      let before = null; try { before = hash(findJob(this.space, n.id)); } catch {}
      const r = this.solos(['note', n.id, n.text]);
      if (!r.ok) { this.say(`Could not leave a note on ${n.id}: ${r.error}`); left.push(n); continue; }
      // The runner's own note is not a change that makes a never-claimed job worth another start.
      const s = this.state;
      if (before && s.jobs[n.id]?.skip === before) { s.jobs[n.id].skip = hash(findJob(this.space, n.id)); this.save(s); }
    }
    const s = this.state; s.notes = left; this.save(s);
  }

  // What a session left uncommitted goes to a named stash, never dropped, before the runner pulls or commits. A half
  // done merge or rebase is stashed with it and then abandoned. Returns false while tracked files are still changed.
  stash(session) {
    const root = this.space.root; const id = session.job;
    const status = () => git(root, ['status', '--porcelain', '--untracked-files=all'], { allowFail: true }) || '';
    const gitDir = git(root, ['rev-parse', '--absolute-git-dir']);
    const has = f => fs.existsSync(path.join(gitDir, f));
    const op = has('rebase-merge') || has('rebase-apply') ? 'rebase' : has('MERGE_HEAD') ? 'merge' : has('CHERRY_PICK_HEAD') ? 'cherry-pick' : has('REVERT_HEAD') ? 'revert' : null;
    if (!status() && !op) return true;
    // A worker killed inside a git command leaves its lock; nothing else works the runner's checkout.
    if (has('index.lock')) fs.renameSync(path.join(gitDir, 'index.lock'), path.join(gitDir, `index.lock.${Date.now()}`));
    const name = `solos runner: ${id} ${session.start}`;
    let sha = null;
    if (status()) {
      git(root, ['add', '-A'], { allowFail: true }); // resolves nothing for good: it lets a conflicted index be stashed
      if (git(root, ['stash', 'push', '--include-untracked', '--quiet', '-m', name], { allowFail: true }) !== null)
        sha = git(root, ['log', '-g', '-1', '--format=%h %gs', 'refs/stash'], { allowFail: true })?.match(/^(\w+) .*solos runner: /)?.[1] ?? null;
    }
    if (op) git(root, [op, op === 'rebase' ? '--abort' : '--quit'], { allowFail: true });
    const left = status();
    const s = this.state;
    const kept = sha ? `moved them to the git stash "${name}" (${sha}); nothing was dropped, and git stash apply ${sha} brings them back` : null;
    const text = !left ? kept && `The session left uncommitted changes in ${this.exec}'s checkout, so the runner ${kept}.`
      : `The session left uncommitted changes in ${this.exec}'s checkout that the runner could not all move aside${kept ? ` (it ${kept})` : ''}. It starts nothing until the checkout is clean.`;
    if (text) { s.notes.push({ id, text }); this.save(s); this.say(text); }
    return left.split('\n').every(l => !l || l.startsWith('??'));
  }

  // Starts the worker, waits for it, and handles how it ended.
  async work({ job, verb, kind, cmd }) {
    const { space, exec } = this; const id = job.id;
    const s = this.state;
    if (verb === 'start') s.jobs[id] = {}; // a fresh start: no restarts spent
    else { const st = s.jobs[id]; if (kind === 'retry') st.tries = (st.tries || 0) + 1; delete st.resume; }
    const start = now();
    this.say(`Starting ${exec} on ${space.name}/${id} (${verb === 'start' ? 'new session' : kind === 'pause' ? 'resume after the pause' : 'resume, once'}).`);
    const r = await this.run(cmd.agent, () => { s.session = { job: id, start: iso(start), pid: this.child.pid, model: cmd.model?.id ?? null }; this.save(s); });
    const ending = await this.finish(this.state.session || { job: id, start: iso(start), model: cmd.model?.id ?? null }, r);
    return { started: true, job: id, ending, reason: null };
  }

  // Runs the agent in the checkout, in its own process group, with the time limit. Resolves { code, timedOut, output, stdout }.
  run(agent, started) {
    return new Promise(resolve => {
      let output = ''; let stdout = ''; let timedOut = false; let done = false;
      const keep = (buf, d) => { buf += d; return buf.length > TAIL ? buf.slice(-TAIL) : buf; };
      const child = spawn(agent[0], agent.slice(1), { cwd: this.space.root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      const end = code => { if (done) return; done = true; clearTimeout(timer); killGroup(child.pid, 'SIGKILL'); this.child = null; resolve({ code, timedOut, output, stdout }); };
      const timer = setTimeout(() => {
        timedOut = true; killGroup(child.pid, 'SIGTERM');
        setTimeout(() => killGroup(child.pid, 'SIGKILL'), 5000).unref();
      }, this.minutes * 60000);
      child.stdout.on('data', d => { output = keep(output, d); stdout = keep(stdout, d); });
      child.stderr.on('data', d => { output = keep(output, d); });
      child.on('error', e => { output = keep(output, `${e.message}\n`); end(127); });
      child.on('close', (code, signal) => end(code ?? (signal ? 128 : 1)));
      if (child.pid) started();
    });
  }

  // A session ended: log it, write its runs line (kept in the state folder until pushed), then do what its ending needs.
  async finish(session, { code = null, timedOut = false, output = '', stdout = '', cut = false }) {
    const { space, exec } = this; const id = session.job;
    const end = now();
    // Unique per session: a restart can begin in the same second as the session before it.
    const log = path.join(this.dir, 'logs', `${id}-${session.start.replace(/[:]/g, '')}-${crypto.randomBytes(3).toString('hex')}.log`);
    fs.writeFileSync(log, redactSecrets(`job: ${id}\nstart: ${session.start}\nend: ${iso(end)}\nexit: ${cut ? 'runner died' : code}${timedOut ? ' (time limit)' : ''}\n\n${output}`));
    const limit = !cut && !timedOut && code !== 0 && this.limitHit(output);
    const clean = this.stash(session);
    if (clean && fetch(space.root)) git(space.root, ['rebase', '--quiet', '@{u}'], { allowFail: true }) ?? git(space.root, ['rebase', '--abort'], { allowFail: true });
    const job = findJob(space, id); const d = job.data;
    const held = d.claimed_by === exec && d.claim_session !== 'handoff' && d.status === 'in-progress';
    const unclaimed = (d.status === 'open' && !job.claimed) || (d.claimed_by === exec && d.claim_session === 'handoff' && ['open', 'in-progress'].includes(d.status));
    const ending = limit ? 'limit' : cut ? 'cut-short'
      : { done: 'done', review: 'review', waiting: 'waiting', blocked: 'waiting', dropped: 'dropped' }[d.status]
      ?? (held ? (timedOut ? 'timed-out' : code === 0 ? 'gave-up' : 'crashed') : unclaimed ? 'unclaimed' : 'moved');

    const s = this.state;
    s.session = null;
    s.pending.push({ job: id, ending, line: makeLine({ job: id, executor: exec, model: session.model, start: session.start, end: iso(end), ending, ...(cut ? {} : readReport(stdout, this.entry.report)) }) });
    const st = (s.jobs[id] ||= {});
    let note = null;
    if (limit) {
      const until = iso(new Date(+end + (Number(this.entry.limit?.minutes) > 0 ? Number(this.entry.limit.minutes) : DEFAULT_PAUSE) * 60000));
      s.pause = { until, job: id, resume: held };
      // One note per pause: a second limit right after resuming does not add another.
      const last = job.body.split('\n').filter(l => /^- \d{4}-\d\d-\d\d \d\d:\d\d /.test(l) && !l.includes('(note): The session left uncommitted changes')).pop() || '';
      if (!new RegExp(`^- \\S+ \\S+ ${escapeRe(exec)} \\(note\\): Paused: `).test(last))
        note = `Paused: ${exec} reached its usage limit. The runner starts nothing for ${exec} until ${until}, then carries on with ${id}. The job keeps its status and claim.`;
    } else if (held) {
      (st.endings ||= []).push(ending);
      if ((st.tries || 0) < RETRIES) st.resume = 'retry';
      else { st.ask = `The runner started ${exec} on ${id} ${st.endings.length} times and each session stopped with the job unfinished (${st.endings.join(', then ')}). The logs are on ${exec}'s machine. How should it go on?`; delete st.endings; }
    } else if (ending === 'unclaimed') {
      note = `The runner started ${exec} on ${id} and it ended without taking the job (exit ${code}). The runner leaves ${id} until the job changes.`;
    } else delete s.jobs[id];
    this.save(s);
    this.say(`${id} ended: ${ending}${code !== null && !cut ? ` (exit ${code})` : ''}. Log: ${log}`);
    if (ending === 'unclaimed') { const s2 = this.state; (s2.jobs[id] ||= {}).skip = hash(findJob(space, id)); this.save(s2); }
    if (note) { const s2 = this.state; s2.notes.push({ id, text: note }); this.save(s2); }
    if (!clean) return ending; // nothing is pulled or committed over it; what is owed is posted once it is clean
    this.postNotes();
    if (limit) this.say(`${exec} is paused until ${s.pause.until}.`);
    await this.flush();
    this.owedAsks();
    return ending;
  }

  // The usage limit: the executor's `limit` pattern, in the last lines of a worker that exited non-zero. Text the agent
  // only quoted along the way, or in a session that ended well, does not count.
  limitHit(output) {
    const p = this.entry.limit?.pattern;
    if (typeof p !== 'string' || !p) return false;
    let re; try { re = new RegExp(p, 'm'); } catch { return false; }
    return re.test(output.split('\n').filter(l => l.trim()).slice(-20).join('\n'));
  }

  // A session a dead runner left: stop what is left of its worker and record it as cut short.
  async recover() {
    const session = this.state.session;
    if (!session) return;
    if (alive(session.pid)) killGroup(session.pid, 'SIGKILL');
    this.say(`The runner stopped while ${session.job} was running; recording that session.`);
    await this.finish(session, { cut: true });
  }

  // Questions to a supervisor the runner owes (after a second unfinished session). False while one cannot be pushed.
  owedAsks() {
    const s = this.state;
    for (const [id, st] of Object.entries(s.jobs)) {
      if (!st.ask) continue;
      const job = findJob(this.space, id); const d = job.data;
      if (d.claimed_by === this.exec && d.claim_session !== 'handoff' && d.status === 'in-progress') {
        const r = this.solos(['ask', id, st.ask]);
        if (!r.ok) { this.say(`Could not ask about ${id}: ${r.error}`); return false; }
        this.say(`Asked ${r.json?.waiting_on || 'the supervisor'} about ${id}.`);
      }
      const s2 = this.state; delete s2.jobs[id]; this.save(s2);
    }
    return true;
  }

  // Pushes runs lines waiting in the state folder, oldest first, one ran commit each. Not while frozen.
  async flush() {
    if (!this.state.pending.length || this.frozen()) return;
    for (;;) {
      const s = this.state; const p = s.pending[0];
      if (!p) return;
      try { await this.commitLine(p); } catch (e) {
        if (!(e instanceof SolosError)) throw e;
        this.say(`The runs line for ${p.job} waits on this machine: ${e.message}`);
        return;
      }
      const s2 = this.state; s2.pending.shift(); this.save(s2);
    }
  }

  // Appends one line at the end of the runs file for the commit's UTC month, with the author date pinned to that moment.
  async commitLine(p) {
    const { space, exec } = this;
    const area = findJob(space, p.job).data.area;
    const was = process.env.GIT_AUTHOR_DATE;
    try {
      await transact(space, {
        needsPush: true,
        attempt: () => {
          const at = new Date(Math.floor(+now() / 1000) * 1000);
          const file = path.join(space.root, runsFile(at));
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
          fs.writeFileSync(file, text + (text && !text.endsWith('\n') ? '\n' : '') + p.line + '\n');
          process.env.GIT_AUTHOR_DATE = `${at / 1000} +0000`;
          return { files: [file], message: message('ran', { id: p.job, area, space: space.name, executor: exec }, p.ending) };
        },
      });
    } finally {
      if (was === undefined) delete process.env.GIT_AUTHOR_DATE; else process.env.GIT_AUTHOR_DATE = was;
    }
  }

  // Runs a solos command as this executor in the checkout. { ok, json, error }.
  solos(args) {
    const r = spawnSync(process.execPath, [CLI, ...args, '--json'], { cwd: this.space.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    let json = null; try { json = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch {}
    return { ok: r.status === 0, json, error: json?.error || String(r.stderr || r.error?.message || '').trim().split('\n')[0] };
  }
}
