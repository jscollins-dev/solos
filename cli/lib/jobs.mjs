// Job files: finding, loading, saving, ids, statuses and transitions (spec: "Job file").
import fs from 'node:fs';
import path from 'node:path';
import { parse, stringify, oneLine } from './frontmatter.mjs';
import { refuse, usage } from './errors.mjs';
import { today, stamp } from './config.mjs';

export const STATUSES = ['open', 'in-progress', 'waiting', 'blocked', 'review', 'done', 'dropped'];
export const OPEN_STATUSES = ['open', 'in-progress', 'waiting', 'blocked', 'review'];
export const CLAIMABLE = ['in-progress', 'waiting', 'blocked', 'review'];
const T = {
  'open': ['in-progress', 'done', 'dropped'],
  'in-progress': ['waiting', 'blocked', 'review', 'done', 'dropped'],
  'waiting': ['in-progress', 'open', 'done', 'dropped'],
  'blocked': ['in-progress', 'open', 'done', 'dropped'],
  'review': ['done', 'in-progress', 'dropped'],
  'done': ['open'],
  'dropped': ['open'],
};
export function assertTransition(from, to) {
  if (!STATUSES.includes(to)) usage(`"${to}" is not a status.`, `Statuses: ${STATUSES.join(', ')}.`);
  if (!(T[from] || []).includes(to)) refuse(`A job cannot go from ${from} to ${to}.`, 'See docs/spec.md, "Status transitions".');
}

export class Job {
  constructor(space, file) {
    this.space = space; this.path = file;
    const { data, body } = parse(fs.readFileSync(file, 'utf8'));
    this.data = data; this.body = body;
  }
  get id() { return this.data.id; }
  get rel() { return path.relative(this.space.root, this.path); }
  get claimed() { return this.data.claimed_by && this.data.claimed_by !== 'none'; }
  set(k, v) { this.data[k] = oneLine(v); return this; }
  touch() { this.data.updated = today(); return this; }
  claim(exec, session, at) { return this.set('claimed_by', exec).set('claimed_at', at).set('claim_session', session); }
  release() { return this.set('claimed_by', 'none').set('claimed_at', 'none').set('claim_session', 'none'); }
  heldBy(exec, session) { return this.data.claimed_by === exec && (!session || this.data.claim_session === session); }
  append(who, kind, text) {
    const line = `- ${stamp()} ${who}${kind ? ` (${kind})` : ''}: ${oneLine(text)}`;
    if (/^## Checkpoints\s*$/m.test(this.body)) this.body = this.body.replace(/\s*$/, '') + '\n' + line + '\n';
    else this.body = this.body.replace(/\s*$/, '') + '\n\n## Checkpoints\n\n' + line + '\n';
    return this;
  }
  lastCheckpoint() {
    const lines = this.body.split('\n').filter(l => /^- \d{4}-\d\d-\d\d \d\d:\d\d /.test(l));
    return lines.length ? lines[lines.length - 1].slice(2) : null;
  }
  save() { fs.writeFileSync(this.path, stringify(this.data, this.body)); return this.path; }
  // Moves the file to jobs/done/ or jobs/dropped/ for finished statuses, back to jobs/ otherwise.
  // Returns the list of paths touched (old and new) for the commit.
  relocate() {
    const s = this.data.status;
    const dir = path.dirname(this.path);
    const base = path.basename(dir) === 'done' || path.basename(dir) === 'dropped' ? path.dirname(dir) : dir;
    const target = s === 'done' || s === 'dropped' ? path.join(base, s) : base;
    if (target === dir) { this.save(); return [this.path]; }
    fs.mkdirSync(target, { recursive: true });
    const old = this.path;
    this.path = path.join(target, path.basename(old));
    fs.rmSync(old);
    this.save();
    return [old, this.path];
  }
}

export function normalizeId(space, s) {
  if (!s) usage('Which job?', 'Pass a job id, for example B12.');
  let v = String(s).trim();
  if (v.includes('/')) {
    const [sp, id] = v.split('/');
    if (sp !== space.name) refuse(`${v} belongs to space ${sp}, not ${space.name}.`, `Run it from the ${sp} space (--space ${sp}).`);
    v = id;
  }
  if (/^\d+$/.test(v)) v = space.prefix + v;
  v = v.replace(/^[a-z]+(?=\d+$)/, m => m.toUpperCase());
  if (!new RegExp(`^${space.prefix}\\d+$`).test(v)) usage(`"${s}" is not a job id in ${space.name}.`, `Ids look like ${space.prefix}109.`);
  return v;
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

export function listJobFiles(space) {
  const re = new RegExp(`^${space.prefix}\\d+(-[^/]*)?\\.md$`);
  return [...walk(space.root)].filter(p => re.test(path.basename(p)) && p.split(path.sep).includes('jobs'));
}
export const listJobs = space => listJobFiles(space).map(f => new Job(space, f));

export function findJob(space, idArg) {
  const id = normalizeId(space, idArg);
  const hits = listJobFiles(space).filter(f => path.basename(f) === `${id}.md` || path.basename(f).startsWith(`${id}-`));
  if (!hits.length) {
    if (space.offline) refuse(`No job ${id} in ${space.name} as of your last pull, and GitHub cannot be reached now.`, 'It may be newer than your copy; try again when online.', 4);
    refuse(`No job ${id} in ${space.name}.`, '`solos jobs` lists jobs.');
  }
  if (hits.length > 1) refuse(`Job ${id} exists twice: ${hits.map(h => path.relative(space.root, h)).join(', ')}.`, 'Run `solos check` and fix the duplicate.', 5);
  return new Job(space, hits[0]);
}

export function nextIdNumber(space) {
  const f = space.file('.solos', 'next-id');
  if (fs.existsSync(f)) return Number(fs.readFileSync(f, 'utf8').trim());
  const nums = listJobFiles(space).map(p => Number(path.basename(p).slice(space.prefix.length).match(/^\d+/)[0]));
  return nums.length ? Math.max(...nums) + 1 : 1;
}

// Released to the runner (solos job go, owner only): the job itself, or a job planned from a step of a released job.
// A child of that child, or a child made by hand, is not released.
export const RUN = 'runner';
// `jobs`, when given, is the space's job list, to find the parent in.
export function released(space, job, jobs = null) {
  const d = job.data;
  if (d.run === RUN) return true;
  if (!d.step || d.step === 'none' || !d.parent || d.parent === 'none') return false;
  if (jobs) return jobs.find(j => j.id === d.parent)?.data.run === RUN;
  try { return findJob(space, d.parent).data.run === RUN; } catch { return false; }
}

export const slugify = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'job';

export function jobDir(space, { area, project, client }) {
  if (project && project !== 'none') return space.file('projects', project, 'jobs');
  if (client && client !== 'none') return space.file('clients', client, 'jobs');
  return space.file('areas', area, 'jobs');
}

// `never` is optional text for a `## Never` section after `## Done means`.
export function newJobText(fields, title, never = '') {
  const section = never.trim() ? `## Never\n\n${never.trim()}\n\n` : '';
  return stringify(fields, `# ${fields.id}, ${title}\n\n## Goal\n\n## Done means\n\n${section}## Checkpoints\n`);
}
