// The runner (spec: "The runner"): on an executor's machine, works the jobs the owner released (solos job go) and the
// steps planned from them, one headless worker at a time, in the executor's own checkout. It holds no authority of its
// own: it runs as the executor, starts the executor's `headless` launch entry, and changes jobs only through solos
// commands (note, ask). What it keeps between runs (the lock, the current session, owed restarts, a usage pause, runs
// lines not yet pushed, logs) lives in the state folder, never in the space.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stateDir } from './config.mjs';
import { Space } from './space.mjs';
import { Out } from './out.mjs';
import { git, fetch } from './git.mjs';
import { transact } from './txn.mjs';
import { message } from './events.mjs';
import { listJobs, findJob, released, OPEN_STATUSES } from './jobs.mjs';
import { readiness, statusMap, reviewOf, workedOn } from './deps.mjs';
import { checkFreeze } from './freeze.mjs';
import { SolosError, refuse } from './errors.mjs';
import { unfinishedIn, plannedSteps } from './pipeline.mjs';
import { agentCommand, promptFor, hasLaunch } from './launch.mjs';
import { unverifiedRelease, checkCommits } from './signers.mjs';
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
// Git settings are compared whole, so no key has to be on a list. Only what ordinary git commands write for a branch is
// ignored. Config passed on the command line or in the environment is the runner's own, which no session can change.
const ORDINARY = /^branch\..+\.(remote|merge|rebase)$/;
function differing(before, after) {
  if (!before || !after) return ['(git cannot read them)'];
  const of = list => {
    const m = new Map();
    for (const [scope, k, v] of list) if (scope !== 'command' && !ORDINARY.test(k)) m.set(k, [...(m.get(k) || []), v]);
    return m;
  };
  const a = of(before); const b = of(after);
  return [...new Set([...a.keys(), ...b.keys()])].filter(k => JSON.stringify(a.get(k)) !== JSON.stringify(b.get(k)));
}
// Settings that describe the checkout itself, not how it signs and connects: a temporary clone does not take them.
const OWN = /^(include|includeif|extensions|branch)\.|^core\.(repositoryformatversion|bare|worktree|logallrefupdates|filemode|ignorecase|precomposeunicode|symlinks)$/;
// A git config file holding entries [key, value]; value null is a key with no "=".
function configText(entries) {
  const esc = t => t.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return entries.map(([k, v]) => {
    const a = k.indexOf('.'); const b = k.lastIndexOf('.');
    return `[${k.slice(0, a)}${a < b ? ` "${esc(k.slice(a + 1, b))}"` : ''}]\n\t${k.slice(b + 1)}${v === null ? '' : ` = "${esc(v).replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`}\n`;
  }).join('');
}
// Values that may hold a secret, and so are never printed.
const SECRET_KEY = /^(credential|http)\.|^core\.(sshcommand|askpass|gitproxy)$|^remote\..+\.proxy$/;
const URL_KEY = /^remote\..+\.(url|pushurl)$/;
const bare = url => url.replace(/\b([a-z][\w+.-]*:\/\/)[^/\s'"]*@/gi, '$1');
const look = (space, id) => { const j = findJob(space, id); return { data: j.data, claimed: j.claimed, body: j.body, hash: hash(j) }; };
const num = (space, j) => Number(j.id.slice(space.prefix.length));

export class Runner {
  // say(text): progress for people. minutes: a worker's time limit.
  // warn(text): what must reach stderr. Everything either prints is redacted here.
  constructor(space, exec, { minutes = DEFAULT_MINUTES, say = () => {}, warn = () => {} } = {}) {
    this.space = space; this.exec = exec; this.usable = true; this.minutes = minutes; this.seen = [];
    this.say = text => say(this.scrub(text)); this.warn = text => warn(this.scrub(text));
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
        // A runner killed outright leaves its temporary clone. The lock means no other runner is using this folder.
        fs.rmSync(path.join(this.dir, 'clones'), { recursive: true, force: true });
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
    try { return { jobs: {}, pending: [], session: null, restore: null, pause: null, notes: [], noted: {}, ...JSON.parse(fs.readFileSync(f, 'utf8')) }; } catch { return { jobs: {}, pending: [], session: null, restore: null, pause: null, notes: [], noted: {} }; }
  }
  // Mode 600: a session's entry holds the git settings from before it, which may hold secrets.
  save(s) {
    const f = path.join(this.dir, 'state.json'); const tmp = f + '.tmp';
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, f);
  }

  // Text safe to print or to write into a job or a log: no secret the scan knows, no captured value that may hold one,
  // and no user or password in a URL.
  scrub(text) {
    let t = String(text ?? '');
    const s = this.state;
    for (const [, k, v] of [...this.seen, ...(s.restore?.settings || []), ...(s.session?.settings || [])]) {
      if (!v) continue;
      if (URL_KEY.test(k)) { const clean = bare(v).replace(/^[^/@\s]+@(?=[^/\s]+:)/, ''); if (clean !== v) t = t.split(v).join(clean); }
      else if (SECRET_KEY.test(k) && v.length >= 8) t = t.split(v).join('[redacted]');
    }
    return bare(redactSecrets(t));
  }

  // One turn: record a session a dead runner left, push waiting runs lines, then start at most one worker and handle
  // how it ended. Returns { started, job, ending, reason, code, wait }.
  async step() {
    try {
      const r = await this.turn();
      return r.reason ? { ...r, reason: this.scrub(r.reason) } : r;
    } catch (e) {
      const known = e instanceof SolosError;
      throw new SolosError(this.scrub(e.message), { code: known ? e.code : 5, ...(known && e.fix ? { fix: this.scrub(e.fix) } : {}) });
    }
  }

  async turn() {
    await this.recover();
    if (this.state.restore) this.restore(this.state.restore);
    const blocked = this.blocked();
    this.usable = !blocked; // an unusable checkout is not written to: what is owed goes through a temporary clone
    if (blocked) {
      this.say(blocked.reason);
      if (blocked.code !== 3) await this.deliver();
      return { started: false, ...blocked };
    }
    await this.flush();
    await this.postNotes();
    const s = this.state;
    if (s.pause) {
      const left = Date.parse(s.pause.until) - now();
      if (left > 0) { this.say(`${this.exec} is paused (usage limit) until ${s.pause.until}; starting nothing.`); return { started: false, reason: 'paused', until: s.pause.until, wait: left }; }
      if (s.pause.resume) (s.jobs[s.pause.job] ||= {}).resume = 'pause';
      this.say(`The pause for ${this.exec} is over.`);
      s.pause = null; this.save(s);
    }
    if (!await this.owedAsks()) return { started: false, reason: 'a question to a supervisor could not be pushed' };
    const pick = this.pick();
    await this.postNotes();
    if (!pick.job) {
      this.say(pick.reason === 'nothing to start' ? `Nothing released for ${this.exec} to start in ${this.space.name}.` : pick.reason);
      return { started: false, reason: pick.reason };
    }
    return this.work(pick);
  }

  // Why nothing may start now, or null: a checkout a session left unusable, uncommitted work, no remote, or a freeze.
  blocked() {
    const root = this.space.root;
    const left = this.state.restore;
    if (left) return { reason: left.stuck ? `The session on ${left.job} left ${this.space.name} in a state the runner cannot clean up (${left.why}); starting nothing until it is fixed.`
      : `The remote of ${this.space.name} cannot be reached; starting nothing until the checkout is put back after ${left.job}.` };
    const st = git(root, ['status', '--porcelain', '--untracked-files=all'], { allowFail: true });
    if (st === null) return { reason: `git cannot read the checkout of ${this.space.name}; starting nothing until it is fixed by hand.` };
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
    // A job whose pipeline is not finished has nothing for a worker to do yet: its job done would be refused.
    const unfinished = job => {
      const why = unfinishedIn(space, job.data, jobs);
      if (why) this.noteOnce(`unplanned:${job.id}:${why}`, job.id, `The runner starts nothing on ${job.id} while it ${why}. Plan them with solos job plan ${job.id}; the runner works the steps first.`);
      return !!why || [...plannedSteps(job.data.pipeline, jobs.filter(c => c.data.parent === job.id)).values()].some(c => OPEN_STATUSES.includes(c.data.status));
    };
    for (const [id, st] of Object.entries(s.jobs)) {
      if (!st.resume) continue;
      const j = byId.get(id);
      if (!j || !mine(j) || j.data.claim_session === 'handoff' || j.data.status !== 'in-progress') { const now = this.state; delete now.jobs[id]?.resume; this.save(now); continue; } // moved on
      const go = released(space, j, jobs) && !unfinished(j) && startable(j, 'resume', st.resume);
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
      if (work && workedOn(work, exec)) return false; // a review needs another worker
      return !unfinished(j);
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
  async postNotes() {
    const left = [];
    for (const n of this.state.notes) {
      const r = await this.send('note', n.id, n.text);
      if (!r.ok) { this.say(`Could not leave a note on ${n.id}: ${r.error}`); left.push(n); continue; }
      // The runner's own note is not a change that makes a never-claimed job worth another start.
      const s = this.state;
      if (r.before && s.jobs[n.id]?.skip === r.before) { s.jobs[n.id].skip = r.after; this.save(s); }
    }
    const s = this.state; s.notes = left; this.save(s);
  }

  // Everything owed to jobs, however unusable the checkout is.
  async deliver() {
    this.stranded();
    const s = this.state;
    const changed = s.restore ? this.changed(s.restore) : [];
    if (changed.length) {
      const held = [...s.notes.map(n => `a note on ${n.id}`), ...Object.entries(s.jobs).filter(([, st]) => st.ask).map(([id]) => `a question about ${id}`), ...s.pending.map(p => `a runs line for ${p.job}`)];
      this.warn(`The checkout of ${this.space.name} is unusable: its git settings changed (${changed.join(', ')}). Nothing is sent from it until they are put back. Held: ${held.join(', ') || 'nothing'}.`);
      return;
    }
    await this.postNotes();
    await this.owedAsks();
  }

  // Runs solos note or solos ask as this executor: in the checkout, and if that is unusable or fails, in a fresh
  // temporary clone, signed the same way. { ok, error, before, after }: the job file's hash around the command.
  async send(command, id, raw) {
    const text = this.scrub(raw);
    const hashIn = space => { try { return hash(findJob(space, id)); } catch { return null; } };
    if (this.usable) {
      const before = hashIn(this.space);
      const r = this.solos([command, id, text]);
      if (r.ok) return { ok: true, before, after: hashIn(this.space) };
      // A command that could not commit leaves its edit behind; the checkout was clean, so only that is put back.
      try { git(this.space.root, ['checkout', '--quiet', 'HEAD', '--', findJob(this.space, id).rel], { allowFail: true }); } catch {}
      if (this.frozen()) return r;
      this.say(`Could not ${command} on ${id} from the checkout (${r.error}); trying from a temporary clone.`);
    }
    try {
      return await this.inClone(async space => {
        checkFreeze(this.exec);
        const before = hashIn(space);
        // The command itself, handed the clone: the CLI would find the job's space by its id, in the checkout.
        const { run } = await import(`../commands/${command}.mjs`);
        const out = new Out(true);
        await run({ args: { _: [id, text], flags: {} }, out, space, executor: this.exec });
        if (!out.data.pushed) return { ok: false, error: 'it could not be pushed' };
        return { ok: true, before, after: hashIn(space) };
      });
    } catch (e) {
      return { ok: false, error: e.message.split('\n')[0] };
    }
  }

  // Calls fn with a fresh temporary clone of the space as a Space, and removes the clone. Only while the checkout's git
  // settings are what they were before the session. The clone reads the user's own config as the checkout does, and gets
  // the checkout's repo settings and URL in its config file, so that none of them is ever a process argument.
  async inClone(fn) {
    const before = this.state.restore || this.state.session;
    if (before && this.changed(before).length) throw new Error('its git settings changed, so nothing is sent until they are put back');
    const { branch, remote, merge, settings } = before || this.checkoutSettings();
    if (!settings) throw new Error('git cannot read the settings of the checkout');
    const clones = path.join(this.dir, 'clones');
    fs.mkdirSync(clones, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(clones, 'clone-'));
    try {
      git(dir, ['init', '--quiet']);
      const entries = settings.filter(([scope, k]) => ['local', 'worktree'].includes(scope) && !OWN.test(k)).map(([, k, v]) => {
        const relative = URL_KEY.test(k) && v && !/^[a-z][\w+.-]*:|^([\w.-]+@)?[\w.-]+:|^[/~]/i.test(v);
        return [k, relative ? path.resolve(this.space.root, v) : v];
      });
      const config = path.join(dir, '.git', 'config');
      fs.chmodSync(config, 0o600);
      fs.appendFileSync(config, configText(entries));
      git(dir, ['fetch', '--quiet', remote]);
      const up = merge ? merge.replace(/^refs\/heads\//, '') : branch || git(dir, ['ls-remote', '--symref', remote, 'HEAD']).match(/refs\/heads\/(\S+)/)[1];
      const local = branch || up;
      fs.appendFileSync(config, configText([[`branch.${local}.remote`, remote], [`branch.${local}.merge`, `refs/heads/${up}`]]));
      git(dir, ['checkout', '--quiet', '-B', local, `refs/remotes/${remote}/${up}`]);
      return await fn(new Space(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // A job as it stands, { data, body, hash }: from the checkout, or from a clone when the checkout is unusable.
  // null when neither can be read.
  async peek(id) {
    try { return this.usable ? look(this.space, id) : await this.inClone(space => look(space, id)); } catch { return null; }
  }

  // What the checkout is before a session: its branch and what it tracks, and every git setting in effect there.
  checkoutSettings() {
    const get = args => git(this.space.root, args, { allowFail: true }) || null;
    const branch = get(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const remote = (branch && get(['config', `branch.${branch}.remote`])) || 'origin';
    return { branch, remote, merge: branch && get(['config', `branch.${branch}.merge`]), head: get(['rev-parse', 'HEAD']), settings: this.settings() };
  }

  // [scope, key, value] for every setting in effect in the checkout, or null when git cannot read them.
  settings() {
    const parts = git(this.space.root, ['config', '--list', '--show-scope', '--includes', '--null'], { allowFail: true })?.split('\0');
    if (!parts) return null;
    const list = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const at = parts[i + 1].indexOf('\n');
      list.push(at < 0 ? [parts[i], parts[i + 1], null] : [parts[i], parts[i + 1].slice(0, at), parts[i + 1].slice(at + 1)]);
    }
    return (this.seen = list);
  }

  // The keys that differ from before a session. Names only, never values.
  changed(before) { return differing(before.settings, this.settings()); }

  // After a session: puts the checkout back, and keeps what that takes until it is done. Returns true when it is.
  restore(session) {
    let r;
    try { r = this.cleanUp(session); } catch (e) { r = { state: 'stuck', why: e.message.split('\n')[0], saved: [] }; }
    const s = this.state;
    if (r.saved.length) { const text = r.saved.join(' '); s.notes.push({ id: session.job, text }); this.say(text); }
    s.restore = r.state === 'ok' ? null : { ...session, stuck: r.state === 'stuck', why: r.why, changed: !!r.settings };
    this.save(s);
    if (r.state === 'stuck') this.noteOnce(`stuck:${session.job}:${session.start}`, session.job, r.settings
      ? `The git settings of ${this.exec}'s checkout changed during the session (${r.why}). The runner sent nothing from it and held this note until they were put back.`
      : `The session left ${this.exec}'s checkout in a state the runner cannot clean up (${r.why}). The runner starts nothing there until the checkout is fixed.`);
    return r.state === 'ok';
  }

  // Puts the checkout back on its branch, clean and able to take its upstream. Commits that rebase onto the remote and
  // pass solos check --commits are the worker's work and stay, to be pushed. Everything else is first saved, in a
  // named stash or under refs/solos-runner/, and nothing is touched while the remote cannot be reached.
  // { state: 'ok' | 'offline' | 'stuck', why, saved: sentences for the job's note }.
  cleanUp(session) {
    const root = this.space.root; const { job: id, branch, merge, remote } = session;
    const saved = [];
    const run = args => git(root, args, { allowFail: true });
    const done = (state, why) => ({ state, why, saved });
    const stuck = why => done('stuck', why);
    const status = () => run(['status', '--porcelain', '--untracked-files=all']);
    if (!branch) return stuck('it was on no branch before the session');
    // Changed settings are not the runner's to rewrite, and it must not fetch, commit or push with them.
    const changed = this.changed(session);
    if (changed.length) return { ...stuck(`the session changed its git settings: ${changed.join(', ')}`), settings: true };
    if (run(['fetch', '--quiet', remote]) === null)
      return run(['ls-remote', remote, 'HEAD']) === null ? done('offline') : stuck('it cannot fetch, though the remote can be reached');

    const gitDir = git(root, ['rev-parse', '--absolute-git-dir']);
    const has = f => fs.existsSync(path.join(gitDir, f));
    // A worker killed inside a git command leaves its lock; nothing else works the runner's checkout.
    if (has('index.lock')) fs.renameSync(path.join(gitDir, 'index.lock'), path.join(gitDir, `index.lock.${Date.now()}`));
    if (status() === null) return stuck('git cannot read it');

    const up = `refs/remotes/${remote}/${(merge || `refs/heads/${branch}`).replace(/^refs\/heads\//, '')}`;
    const onRemote = sha => run(['merge-base', '--is-ancestor', sha, up]) !== null;
    // Saves a commit under a ref of its own, never over another. Throws, so nothing is reset, when it cannot.
    const keep = (sha, why) => {
      const base = `refs/solos-runner/${id}-${session.start.replace(/:/g, '')}`;
      for (let n = 1; ; n++) {
        const ref = n === 1 ? base : `${base}-${n}`;
        const there = run(['rev-parse', '--verify', '--quiet', ref]);
        if (there === sha) return;
        if (there) continue;
        git(root, ['update-ref', ref, sha, '']);
        saved.push(`The session left commits in ${this.exec}'s checkout that ${why}, so the runner saved them as ${ref} (git log ${ref}); nothing was dropped.`);
        return;
      }
    };

    const op = has('rebase-merge') || has('rebase-apply') ? 'rebase' : has('MERGE_HEAD') ? 'merge' : has('CHERRY_PICK_HEAD') ? 'cherry-pick' : has('REVERT_HEAD') ? 'revert' : null;
    // What is on HEAD but not on the branch (no branch, another branch, a half-done rebase) is saved as it is.
    const head = run(['rev-parse', 'HEAD']);
    const tip = run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (head && head !== tip && !onRemote(head)) keep(head, `are not on ${branch}`);

    if (status() || op) {
      const name = `solos runner: ${id} ${session.start}`;
      const top = () => run(['rev-parse', '--verify', '--quiet', 'refs/stash']);
      const before = top();
      // A repository inside this one (listed as "?? dir/") cannot be stashed: asking only makes an empty stash.
      if ((status() || '').split('\n').some(l => l && !/^\?\? .*\/"?$/.test(l))) {
        run(['add', '-A']); // resolves nothing for good: it lets a conflicted index be stashed
        run(['stash', 'push', '--include-untracked', '--quiet', '-m', name]);
      }
      if (top() && top() !== before) {
        const sha = git(root, ['rev-parse', '--short', 'refs/stash']);
        saved.push(`The session left uncommitted changes in ${this.exec}'s checkout, so the runner moved them to the git stash "${name}" (${sha}); nothing was dropped, and git stash apply ${sha} brings them back.`);
      }
      if (op) run([op, op === 'rebase' ? '--abort' : '--quit']);
    }
    const dirty = status();
    if (dirty !== '') return stuck(`it has changes that cannot be moved aside: ${(dirty || '').split('\n').slice(0, 3).join(', ')}`);

    const on = run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (on !== branch) {
      const exists = run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      if (run(['checkout', '--quiet', '--no-overwrite-ignore', ...(exists ? [branch] : ['-b', branch, up])]) === null) return stuck(`${branch} cannot be checked out`);
      saved.push(`The session left ${this.exec}'s checkout on ${on ? `branch ${on}` : 'no branch'}, and the runner put it back on ${branch}.`);
    }
    // Written only when they differ.
    for (const [key, value] of [[`branch.${branch}.remote`, remote], [`branch.${branch}.merge`, merge]])
      if (value && run(['config', '--get', key]) !== value) run(['config', key, value]);
    // Commits that were waiting to be pushed before the session, and that it took off the branch.
    if (session.head && !onRemote(session.head) && run(['merge-base', '--is-ancestor', session.head, 'HEAD']) === null)
      keep(session.head, `were waiting to be pushed and are no longer on ${branch}`);

    const mine = git(root, ['rev-parse', 'HEAD']);
    let why = null;
    if (git(root, ['rev-list', '--count', `${up}..HEAD`]) !== '0' && git(root, ['rev-list', '--merges', '--count', `${up}..HEAD`]) !== '0')
      why = 'include a merge'; // a rebase would drop what the merge itself changed
    else if (run(['rebase', '--quiet', up]) === null) {
      run(['rebase', '--abort']);
      why = 'do not apply on top of the remote';
    } else why = this.refusedByCheck(up);
    if (why) {
      keep(mine, why);
      if (run(['reset', '--quiet', '--keep', up]) === null) return stuck(`${branch} cannot be reset to the remote`);
    }
    return status() === '' ? done('ok') : stuck('it is not clean after being put back');
  }

  // Why the commits waiting to be pushed would fail solos check --commits, or null. The owner is who the remote says.
  refusedByCheck(up) {
    const root = this.space.root;
    if (git(root, ['rev-list', '--count', `${up}..HEAD`]) === '0') return null;
    try {
      const json = JSON.parse(git(root, ['show', `${up}:space.json`]));
      const [bad] = checkCommits(Object.create(this.space, { json: { value: json } }), `${up}..HEAD`).problems;
      return bad ? `do not pass solos check --commits (${bad.problem})` : null;
    } catch (e) {
      return `cannot be checked (${e.message.split('\n')[0]})`;
    }
  }

  // A held job whose session left the checkout unusable cannot be resumed, so its supervisor is asked. Not while a
  // usage pause on it runs: that costs nothing and asks nobody.
  stranded() {
    const s = this.state; const left = s.restore;
    if (!left?.stuck || (s.pause?.job === left.job && Date.parse(s.pause.until) > now())) return;
    const st = (s.jobs[left.job] ||= {});
    if (st.skip) return;
    st.ask ||= left.changed
      ? `The runner started ${this.exec} on ${left.job} and the git settings of ${this.exec}'s checkout changed during the session (${left.why}), so it did not start the job again. The logs are on ${this.exec}'s machine. How should it go on?`
      : `The runner started ${this.exec} on ${left.job} and the session left ${this.exec}'s checkout in a state the runner cannot clean up (${left.why}), so it cannot start the job again. The logs are on ${this.exec}'s machine. How should it go on?`;
    delete st.resume;
    this.save(s);
  }

  // Starts the worker, waits for it, and handles how it ended.
  async work({ job, verb, kind, cmd }) {
    const { space, exec } = this; const id = job.id;
    const s = this.state;
    if (verb === 'start') s.jobs[id] = {}; // a fresh start: no restarts spent
    else { const st = s.jobs[id]; if (kind === 'retry') st.tries = (st.tries || 0) + 1; delete st.resume; }
    const start = now();
    this.say(`Starting ${exec} on ${space.name}/${id} (${verb === 'start' ? 'new session' : kind === 'pause' ? 'resume after the pause' : 'resume, once'}).`);
    const checkout = this.checkoutSettings();
    const r = await this.run(cmd.agent, () => { s.session = { ...checkout, job: id, start: iso(start), pid: this.child.pid, model: cmd.model?.id ?? null }; this.save(s); });
    const ending = await this.finish(this.state.session || { ...checkout, job: id, start: iso(start), model: cmd.model?.id ?? null }, r);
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
    fs.writeFileSync(log, this.scrub(`job: ${id}\nstart: ${session.start}\nend: ${iso(end)}\nexit: ${cut ? 'runner died' : code}${timedOut ? ' (time limit)' : ''}\n\n${output}`));
    const limit = !cut && !timedOut && code !== 0 && this.limitHit(output);
    const clean = this.usable = this.restore(session);
    const job = await this.peek(id) ?? look(space, id); // with no remote to clone, the checkout's copy has to do
    const d = job.data;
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
      const last = job.body.split('\n').filter(l => /^- \d{4}-\d\d-\d\d \d\d:\d\d /.test(l) && !/\(note\): The session left /.test(l)).pop() || '';
      if (!new RegExp(`^- \\S+ \\S+ ${escapeRe(exec)} \\(note\\): Paused: `).test(last))
        note = `Paused: ${exec} reached its usage limit. The runner starts nothing for ${exec} until ${until}, then carries on with ${id}. The job keeps its status and claim.`;
    } else if (held) {
      (st.endings ||= []).push(ending);
      if ((st.tries || 0) < RETRIES) st.resume = 'retry';
      else { st.ask = `The runner started ${exec} on ${id} ${st.endings.length} times and each session stopped with the job unfinished (${st.endings.join(', then ')}). The logs are on ${exec}'s machine. How should it go on?`; delete st.endings; }
    } else if (ending === 'unclaimed') {
      note = `The runner started ${exec} on ${id} and it ended without taking the job (exit ${code}). The runner leaves ${id} until the job changes.`;
    } else delete s.jobs[id];
    if (ending === 'unclaimed') st.skip = job.hash;
    if (note) s.notes.push({ id, text: note });
    this.save(s);
    this.say(`${id} ended: ${ending}${code !== null && !cut ? ` (exit ${code})` : ''}. Log: ${log}`);
    if (!clean) { await this.deliver(); return ending; } // the runs line waits until the checkout can be used
    await this.postNotes();
    if (limit) this.say(`${exec} is paused until ${s.pause.until}.`);
    await this.flush();
    await this.owedAsks();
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

  // Questions to a supervisor the runner owes. False while one cannot be pushed.
  async owedAsks() {
    for (const [id, st] of Object.entries(this.state.jobs)) {
      if (!st.ask) continue;
      const job = await this.peek(id);
      if (!job) { this.say(`Could not ask about ${id} yet: the job cannot be read.`); return false; }
      const d = job.data;
      if (d.claimed_by === this.exec && d.claim_session !== 'handoff' && d.status === 'in-progress') {
        const r = await this.send('ask', id, st.ask);
        if (!r.ok) { this.say(`Could not ask about ${id}: ${r.error}`); return false; }
        this.say(`Asked the supervisor about ${id}.`);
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
      // Whatever stops the commit (a broken signing key or hook too), the line waits and what is owed still goes out.
      try { await this.commitLine(p); } catch (e) {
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
    let undo = null;
    try {
      await transact(space, {
        needsPush: true,
        attempt: () => {
          const at = new Date(Math.floor(+now() / 1000) * 1000);
          const file = path.join(space.root, runsFile(at));
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const there = fs.existsSync(file);
          const text = there ? fs.readFileSync(file, 'utf8') : '';
          undo = () => {
            if (!git(space.root, ['status', '--porcelain', '--untracked-files=all', '--', file], { allowFail: true })) return; // committed, or reset
            git(space.root, ['reset', '--quiet', '--', file], { allowFail: true });
            if (there) fs.writeFileSync(file, text); else fs.rmSync(file, { force: true });
          };
          fs.writeFileSync(file, text + (text && !text.endsWith('\n') ? '\n' : '') + p.line + '\n');
          process.env.GIT_AUTHOR_DATE = `${at / 1000} +0000`;
          return { files: [file], message: message('ran', { id: p.job, area, space: space.name, executor: exec }, p.ending) };
        },
      });
    } catch (e) {
      undo?.();
      throw e;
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
