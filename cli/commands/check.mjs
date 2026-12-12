// solos check [--all]: validate the space files and every job, print every problem. --all adds stale claims.
import fs from 'node:fs';
import path from 'node:path';
import { parse, JOB_FIELDS, OPTIONAL_FIELDS } from '../lib/frontmatter.mjs';
import { listJobFiles, STATUSES, CLAIMABLE } from '../lib/jobs.mjs';
import { today } from '../lib/config.mjs';
import { refuse, usage, SolosError } from '../lib/errors.mjs';
import { checkCommits } from '../lib/signers.mjs';
import { depIds, reviewOf, waitIds, findCycle } from '../lib/deps.mjs';
import { pipelineFiles, readPipeline } from '../lib/pipeline.mjs';
import { git } from '../lib/git.mjs';
import { loadRepos, skippedBy, checkRepoCommits } from '../lib/repos.mjs';

export const meta = {
  name: 'check', summary: 'Validates the space and its jobs. --all also reports stale claims; --commits checks signatures and claims in a range of commits; --repo checks that commits in a code repo name a job their author held.',
  usage: 'solos check [--all] [--commits <from>..<to>] [--repo [<path>] [--commits <from>..<to>]]', booleans: ['all'], freezeCheck: false,
};

const STALE_DAYS = 2;
const days = d => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 864e5;
const isStr = v => typeof v === 'string' && v.trim() !== '';

function checkSpaceJson(j, add) {
  const want = {
    name: v => isStr(v) && /^[a-z0-9-]+$/.test(v), title: isStr, job_prefix: v => isStr(v) && /^[A-Z]+$/.test(v),
    core: v => isStr(v) && /^\d+\.\d+\.\d+$/.test(v), format: v => v === 1, owner: isStr,
    areas: v => Array.isArray(v) && v.length > 0 && v.every(isStr), digest_to_model: v => typeof v === 'boolean',
  };
  for (const [k, ok] of Object.entries(want)) {
    if (!(k in j)) add('space.json', `missing field "${k}"`);
    else if (!ok(j[k])) add('space.json', `field "${k}" has an invalid value`);
  }
  if ('require_check' in j && typeof j.require_check !== 'boolean') add('space.json', 'field "require_check" has an invalid value');
}

function checkExecutors(space, add) {
  const f = space.file('executors.json');
  if (!fs.existsSync(f)) return;
  let j;
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return add('executors.json', `not valid JSON: ${e.message}`); }
  if (!j || typeof j.executors !== 'object' || Array.isArray(j.executors)) return add('executors.json', 'needs an "executors" object');
  for (const [name, e] of Object.entries(j.executors)) {
    const at = `executor "${name}"`;
    if (!/^[^@\s]+@[^@\s]+$/.test(name)) add('executors.json', `${at} is not name@host`);
    if (!e || typeof e !== 'object') { add('executors.json', `${at} is not an object`); continue; }
    if (!Array.isArray(e.areas) || !e.areas.every(isStr)) add('executors.json', `${at} needs "areas" as a list`);
    else for (const a of e.areas) if (a !== '*' && !space.areas.includes(a)) add('executors.json', `${at} lists unknown area "${a}"`);
    if (!isStr(e.tier)) add('executors.json', `${at} needs a "tier"`);
    if (typeof e.ship !== 'boolean') add('executors.json', `${at} needs "ship" true or false`);
    if (!Number.isInteger(e.max_workers) || e.max_workers < 1) add('executors.json', `${at} needs "max_workers" of 1 or more`);
  }
}

function checkJob(space, file, d, order, body, all, add) {
  const rel = path.relative(space.root, file);
  const p = msg => add(rel, msg);
  const missing = JOB_FIELDS.filter(k => !(k in d) && !OPTIONAL_FIELDS.includes(k));
  const extra = order.filter(k => !JOB_FIELDS.includes(k));
  if (missing.length) p(`missing fields: ${missing.join(', ')}`);
  if (extra.length) p(`unknown fields: ${extra.join(', ')}`);
  const want = JOB_FIELDS.filter(k => k in d);
  if (!missing.length && !extra.length && order.join() !== want.join()) p(`fields out of order; the order is ${JOB_FIELDS.join(', ')}`);

  if ('status' in d && !STATUSES.includes(d.status)) p(`status "${d.status}" is not one of ${STATUSES.join(', ')}`);
  if ('priority' in d && !['1', '2', '3'].includes(d.priority)) p(`priority "${d.priority}" is not 1, 2 or 3`);
  if ('gate' in d && !['none', 'owner', 'ship'].includes(d.gate)) p(`gate "${d.gate}" is not none, owner or ship`);
  // A child's review is routed to the executor holding its parent (an orchestrator) at job done.
  if ('review' in d && d.review !== 'none' && d.review !== space.owner && !space.executors[d.review]) p(`review "${d.review}" is not none, ${space.owner} or an executor in executors.json`);
  const waits = d.status === 'waiting' || d.status === 'blocked';
  if (waits && (!d.waiting_on || d.waiting_on === 'none')) p(`status ${d.status} needs waiting_on set`);
  if (!waits && d.waiting_on && d.waiting_on !== 'none') p(`waiting_on is set but status is ${d.status}`);

  const claim = ['claimed_by', 'claimed_at', 'claim_session'].map(k => d[k] ?? 'none');
  const claimed = claim.some(v => v !== 'none');
  if (claimed && claim.includes('none')) p('claimed_by, claimed_at and claim_session must be all none or all set');
  // An open job may be reserved (claim_session handoff, by solos job work); a real claim needs a working status.
  const reservedOpen = d.status === 'open' && d.claim_session === 'handoff';
  if (claimed && d.status && !CLAIMABLE.includes(d.status) && !reservedOpen) p(`a ${d.status} job cannot be claimed`);

  const base = path.basename(file);
  if (!d.id) return;
  if (!new RegExp(`^${space.prefix}\\d+$`).test(d.id)) p(`id "${d.id}" is not ${space.prefix}<number>`);
  if (base !== `${d.id}.md` && !base.startsWith(`${d.id}-`)) p(`id ${d.id} does not match the file name`);
  if ('area' in d && !space.areas.includes(d.area)) p(`area "${d.area}" is not in space.json`);

  const dir = path.basename(path.dirname(file));
  const finished = d.status === 'done' || d.status === 'dropped';
  if (finished && dir !== d.status) p(`a ${d.status} job belongs in jobs/${d.status}/`);
  if (!finished && STATUSES.includes(d.status) && dir !== 'jobs') p(`a ${d.status} job belongs in jobs/, not jobs/${dir}/`);

  if (all && claimed && !claim.includes('none')) {
    const now = days(today());
    const recent = body.split('\n').some(l => {
      const m = l.match(/^- (\d{4}-\d\d-\d\d) \d\d:\d\d (\S+): /);
      return m && m[2] === d.claimed_by && now - days(m[1]) <= STALE_DAYS;
    });
    if (now - days(d.claimed_at) > STALE_DAYS && !recent)
      p(`stale claim: ${d.claimed_by} claimed it at ${d.claimed_at} and has no checkpoint in the last ${STALE_DAYS} days`);
  }
}

// depends_on and review_of: ids in this space, existing, not the job itself, and no cycles through either
// (each cycle reported once).
function checkDeps(space, jobs, seen, add) {
  const graph = new Map();
  for (const { file, data } of jobs) {
    if (!data.id) continue;
    const rel = path.relative(space.root, file);
    const ids = depIds(data);
    for (const id of ids) {
      if (!new RegExp(`^${space.prefix}\\d+$`).test(id)) add(rel, `depends_on "${id}" is not a job id in ${space.name}`);
      else if (id === data.id) add(rel, 'depends on itself');
      else if (!seen.has(id)) add(rel, `depends on ${id}, which does not exist`);
    }
    const r = reviewOf(data);
    if (r && !new RegExp(`^${space.prefix}\\d+$`).test(r)) add(rel, `review_of "${r}" is not a job id in ${space.name}`);
    else if (r === data.id) add(rel, 'is a review of itself');
    else if (r && !seen.has(r)) add(rel, `is a review of ${r}, which does not exist`);
    graph.set(data.id, waitIds(data).filter(id => id !== data.id));
  }
  const reported = new Set();
  for (const { file, data } of jobs) {
    const c = data.id && findCycle(graph, data.id);
    if (!c) continue;
    const key = [...new Set(c)].sort().join();
    if (reported.has(key)) continue;
    reported.add(key);
    add(path.relative(space.root, file), `dependency cycle: ${c.join(' -> ')}`);
  }
}

export async function run(ctx) {
  if (ctx.args.flags.repo !== undefined) return repoCheck(ctx);
  const { args, out } = ctx;
  let space;
  try { space = ctx.space; } catch (e) {
    if (e instanceof SolosError) throw e;
    refuse(`space.json or executors.json cannot be read: ${e.message}`, 'Fix the file by hand, then run `solos check` again.');
  }
  if (args.flags.commits !== undefined) return commits(space, args.flags.commits, out);
  const problems = [];
  const add = (p, problem) => problems.push({ path: p, problem });

  checkSpaceJson(space.json, add);
  checkExecutors(space, add);

  const jobs = [];
  for (const file of listJobFiles(space)) {
    const { data, order, body } = parse(fs.readFileSync(file, 'utf8'));
    if (!order.length) { add(path.relative(space.root, file), 'no frontmatter'); continue; }
    checkJob(space, file, data, order, body, !!args.flags.all, add);
    jobs.push({ file, data });
  }

  const seen = new Map();
  for (const { file, data } of jobs) if (data.id) seen.set(data.id, [...(seen.get(data.id) || []), path.relative(space.root, file)]);
  for (const [id, files] of seen) if (files.length > 1) add(files.join(', '), `id ${id} is used ${files.length} times`);
  for (const { file, data } of jobs)
    if (data.parent && data.parent !== 'none' && !seen.has(data.parent)) add(path.relative(space.root, file), `parent ${data.parent} does not exist`);
  checkDeps(space, jobs, seen, add);
  for (const rel of pipelineFiles(space)) for (const p of readPipeline(space, rel).problems) add(p.at, p.problem);

  const ids = jobs.map(j => (j.data.id || '').slice(space.prefix.length)).filter(n => /^\d+$/.test(n)).map(Number);
  const idFile = space.file('.solos', 'next-id');
  if (fs.existsSync(idFile)) {
    const raw = fs.readFileSync(idFile, 'utf8').trim();
    if (!/^\d+$/.test(raw)) add('.solos/next-id', `"${raw}" is not a number`);
    else if (ids.length && Number(raw) <= Math.max(...ids)) add('.solos/next-id', `${raw} is not greater than the highest id ${space.prefix}${Math.max(...ids)}`);
  } else if (ids.length) add('.solos/next-id', 'missing');

  out.set('ok', problems.length === 0).set('problems', problems);
  if (!problems.length) {
    out.line(`${space.name}: no problems in ${jobs.length} job${jobs.length === 1 ? '' : 's'}.`);
    out.next('solos jobs', !args.flags.all && 'solos check --all   (also reports stale claims)');
    return;
  }
  for (const x of problems) out.line(`${x.path}: ${x.problem}`);
  out.line(`\n${problems.length} problem${problems.length === 1 ? '' : 's'}.`);
  out.next(`${space.owner} fixes these by hand (the hooks refuse job frontmatter edits from others)`, 'solos check again to confirm');
  process.exitCode = 1;
}

// --commits <range>: every commit signed by a key in allowed_signers, by the executor it names, and by the claim
// holder for hand commits on a job (lib/signers.mjs). CI runs it on each push's range.
function commits(space, range, out) {
  if (typeof range !== 'string' || !range) usage('Which commits?', 'solos check --commits <from>..<to>, for example origin/main..HEAD.');
  const { checked, problems } = checkCommits(space, range);
  out.set('ok', problems.length === 0).set('checked', checked).set('problems', problems);
  if (!problems.length) {
    out.line(`${space.name}: ${checked} commit${checked === 1 ? '' : 's'} signed and matching their claims.`);
    return;
  }
  for (const p of problems) out.line(`${p.commit} ${p.subject}: ${p.problem}`);
  out.line(`\n${problems.length} problem${problems.length === 1 ? '' : 's'} in ${checked} commit${checked === 1 ? '' : 's'}.`);
  out.next(`a commit made outside solos or without signing: tell ${space.owner}; history is only rewritten by ${space.owner}`,
    'an executor without a key in allowed_signers: solos setup --signing-key <key>, then the owner adds the line it prints');
  process.exitCode = 1;
}

// --repo [<path>] [--commits <range>]: commits in any code repo, unless config repos.json skips it. Reads only.
function repoCheck(ctx) {
  const { args, out } = ctx;
  const where = args.flags.repo === true ? process.cwd() : String(args.flags.repo);
  const dir = path.resolve(where);
  const top = git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!top) usage(`${dir} is not inside a git repo.`, 'Pass the code repo: solos check --repo <path>.');
  const range = args.flags.commits;
  if (range !== undefined && typeof range !== 'string') usage('Which commits?', 'solos check --repo [<path>] --commits <from>..<to>, for example origin/main..HEAD.');
  const config = ctx.config;
  if (fs.existsSync(path.join(top, 'space.json'))) refuse(`${top} is a space, not a code repo.`, 'Check a space with solos check --commits <from>..<to> from inside it.');
  if (fs.existsSync(config) && fs.realpathSync(top) === fs.realpathSync(config)) refuse(`${top} is the SOLOS config repo, not a code repo.`, 'Config changes are the owner\'s; there is no job to check them against.');
  const remotes = (git(top, ['config', '--get-regexp', '^remote\\..*\\.url'], { allowFail: true }) || '')
    .split('\n').filter(Boolean).map(l => l.slice(l.indexOf(' ') + 1));
  const repos = loadRepos(config);
  if (skippedBy(repos.skip, top, remotes)) refuse(`${top} is skipped in repos.json.`, `Remove it from "skip" in ${path.join(config, 'repos.json')} to check it.`);
  const result = checkRepoCommits(top, typeof range === 'string' ? range : '', config, repos.since);
  if (!result) usage(`No commits for "${range || 'HEAD'}" in ${top}.`, 'Pass --commits <from>..<to> with commits that exist in the repo.');
  out.set('ok', result.problems.length === 0).set('repo', top).set('since', typeof range === 'string' ? null : repos.since).set('checked', result.checked).set('problems', result.problems);
  if (!result.problems.length) {
    out.line(`${path.basename(top)}: ${result.checked} commit${result.checked === 1 ? '' : 's'} tied to a job the committing executor held.`);
    out.next('solos check --repo again on the next commits');
    return;
  }
  for (const p of result.problems) out.line(`${p.commit} ${p.subject}: ${p.problem}`);
  out.line(`\n${result.problems.length} problem${result.problems.length === 1 ? '' : 's'} in ${result.checked} commit${result.checked === 1 ? '' : 's'}.`);
  out.next('a commit with no Job: trailer: end the message with Job: <id> for the job you hold',
    'a commit after the job is done, or on a job someone else holds: that work belongs on a job you still hold',
    result.problems.some(p => /was made by GitHub/.test(p.problem)) && 'a commit made by GitHub: merge pull requests with a merge commit, not squash or rebase, so your own signed commits land as they are');
  process.exitCode = 1;
}
