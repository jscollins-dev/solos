// Work repos: code repos a space (or one job) names in config work.json. The job stays in the space.
// `solos check --work` reads commits there and reports ones that are not tied to a claim. It never writes.
//
// Who made a commit: a good signature against the space's allowed_signers, when there is one. Otherwise the
// git author name, and only when that name is an executor id (name@host) or the owner. Author emails are not
// executor ids, so an unsigned commit under any other name fails. Nothing stops a person setting that name, so
// only a signature lets the owner commit without holding the job.
//
// The claim is the job file in the space, as of the newest space commit whose committer date is at or before
// the work commit's committer date. Local claim records are this machine's memory and are not consulted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from './git.mjs';
import { loadSpaces } from './config.mjs';
import { parseTrailers } from './events.mjs';
import { parse } from './frontmatter.mjs';
import { normalizeRemote } from './leaks.mjs';
import { Space } from './space.mjs';
import { refuse } from './errors.mjs';

const home = p => String(p).replace(/^~(?=\/|$)/, os.homedir());
const FINISHED = new Set(['done', 'dropped']);
// The committer GitHub uses for squash and rebase merges and for edits made on github.com.
const GITHUB = 'noreply@github.com';

// [{ url, path, space, job }]. A missing file means the owner has named no work repo.
export function loadWork(config) {
  const f = path.join(config, 'work.json');
  if (!fs.existsSync(f)) return [];
  let j;
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { refuse(`work.json is not valid JSON: ${e.message}`, `Fix ${f}.`); }
  if (!j || !Array.isArray(j.repos)) refuse('work.json needs a "repos" list.', `See docs/spec.md, "Work repos". The file is ${f}.`);
  return j.repos.map((r, i) => {
    const at = `work.json repos[${i}]`;
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.url !== 'string' || !r.url || typeof r.space !== 'string' || !r.space)
      refuse(`${at} needs "url" and "space".`, 'A bare string is not enough: the repo has to name the space whose jobs govern it.');
    if (r.job != null && r.job !== '' && !/^[A-Z]+\d+$/.test(r.job))
      refuse(`${at} job "${r.job}" is not a job id.`, 'Use an id like B12, or leave job out to allow any job in the space.');
    return { url: r.url, path: r.path ? home(r.path) : null, space: r.space, job: r.job || null };
  });
}

// Entries whose url matches a remote (loosely, as public.json does) or whose path is this checkout.
export function matchingWork(entries, top, remoteUrls) {
  const resolved = path.resolve(top);
  const remotes = (remoteUrls || []).map(normalizeRemote).filter(Boolean);
  return entries.filter(e => {
    if (e.path && path.resolve(e.path) === resolved) return true;
    const n = normalizeRemote(e.url);
    return !!n && remotes.includes(n);
  });
}

const jobFileAt = (root, prefix, id, sha) => {
  if (!id.startsWith(prefix) || !/^\d+$/.test(id.slice(prefix.length))) return null;
  const names = git(root, ['ls-tree', '-r', '--name-only', sha], { allowFail: true });
  if (!names) return null;
  return names.split('\n').find(f => {
    const base = path.basename(f);
    return f.split('/').includes('jobs') && (base === `${id}.md` || (base.startsWith(`${id}-`) && base.endsWith('.md')));
  }) || null;
};

const jobState = (root, prefix, id, sha) => {
  const file = jobFileAt(root, prefix, id, sha);
  if (!file) return null;
  const data = parse(git(root, ['show', `${sha}:${file}`], { allowFail: true }) || '').data;
  const by = data.claimed_by;
  return { status: data.status || '', claimed_by: by && by !== 'none' ? by : null };
};

// null when the commit may stand. Otherwise a problem string.
function judge(repo, commit, entries, spaceOf, revAt) {
  const t = parseTrailers(commit.body);
  const id = t.job;
  if (!id || id === 'none') return 'has no Job: trailer';
  const allowed = entries.filter(e => !e.job || e.job === id);
  if (!allowed.length) {
    const named = [...new Set(entries.map(e => e.job).filter(Boolean))];
    return `names ${id}, but this repo is named for ${named.join(' or ')}`;
  }
  const failures = [];
  for (const spaceName of [...new Set(allowed.map(e => e.space))]) {
    const space = spaceOf(spaceName);
    const who = attribute(repo, commit, space);
    if (who.bad) { failures.push(who.bad); continue; }
    const rev = revAt(space.root, commit.when);
    const state = rev ? jobState(space.root, space.prefix, id, rev) : null;
    // The owner's signed commit need not hold the job, as a hand commit in a space need not. The rest still applies.
    const owner = who.signed && space.isOwner(who.name);
    if (!state) {
      const ever = jobState(space.root, space.prefix, id, 'HEAD');
      failures.push(!ever ? `names ${id}, which is not a job in ${space.name}`
        : owner ? `names ${id} before it was a job in ${space.name}` : `is by ${who.name}, but nobody holds ${id}`);
      continue;
    }
    if (FINISHED.has(state.status)) { failures.push(`lands after ${id} is ${state.status}`); continue; }
    if (owner) return null;
    if (state.claimed_by !== who.name) failures.push(`is by ${who.name}, but ${state.claimed_by ? `${state.claimed_by} holds ${id}` : `nobody holds ${id}`}`);
    else return null;
  }
  return failures[0] || `names ${id}, which is not a job`;
}

function lookupRev(root, when, cache) {
  const key = `${root}\0${when}`;
  if (cache.has(key)) return cache.get(key);
  const sha = git(root, ['rev-list', '-1', `--until=${when}`, 'HEAD'], { allowFail: true }) || '';
  cache.set(key, sha);
  return sha;
}

// The executor this commit counts as. A bad signature fails closed; an unsigned commit falls through to the author name.
function attribute(repo, commit, space) {
  const signers = path.join(space.root, 'allowed_signers');
  if (fs.existsSync(signers)) {
    const raw = git(repo, ['-c', `gpg.ssh.allowedSignersFile=${signers}`, 'log', '-1', '--format=%G?%x1f%GS', commit.sha], { allowFail: true }) || '';
    const [status, principal] = raw.split('\x1f');
    if (status === 'G' && principal) return { name: principal, signed: true };
    if (status && status !== 'N' && commit.committerEmail === GITHUB)
      return { bad: 'was made by GitHub (a squash or rebase merge, or an edit on github.com), so it carries GitHub\'s signature, not a key in allowed_signers' };
    if (status && status !== 'N')
      return { bad: `has no good signature from a key in allowed_signers (status ${status}${principal ? `, signer ${principal}` : ''})` };
  }
  if (space.executors[commit.author] || space.isOwner(commit.author)) return { name: commit.author };
  return { bad: `is by ${commit.author} <${commit.email}>, which is not an executor in ${space.name}` };
}

// { checked, problems } or null when `range` is not a revision in the repo. Merge commits are counted and exempt.
export function checkWorkCommits(repo, range, entries, config) {
  const spec = range || 'HEAD';
  const revs = new Map();
  const raw = git(repo, ['log', '--reverse', '--format=%H%x1f%cI%x1f%an%x1f%ae%x1f%ce%x1f%s%x1f%P%x1f%B%x1e', spec], { allowFail: true });
  if (raw === null) return null;
  const spaces = new Map();
  const spaceOf = name => {
    if (spaces.has(name)) return spaces.get(name);
    const listed = loadSpaces(config).find(s => s.name === name);
    if (!listed) refuse(`work.json names space "${name}", which is not in spaces.json.`, 'Use the space\'s name from spaces.json.');
    if (!listed.path || !fs.existsSync(path.join(listed.path, 'space.json')))
      refuse(`Space "${name}" is not checked out at ${listed.path || '(no path)'}.`, 'Run `solos setup`, then `solos check --work` again.');
    const space = new Space(listed.path);
    spaces.set(name, space);
    return space;
  };
  const problems = [];
  let checked = 0;
  for (const rec of raw.split('\x1e')) {
    const parts = rec.replace(/^\n/, '').split('\x1f');
    const [sha, when, author, email, committerEmail, subject, parents] = parts;
    if (!sha) continue;
    checked++;
    if ((parents || '').split(' ').filter(Boolean).length > 1) continue;
    const body = parts.slice(7).join('\x1f');
    const problem = judge(repo, { sha, when, author, email, committerEmail, body }, entries, spaceOf, (root, when) => lookupRev(root, when, revs));
    if (problem) problems.push({ commit: sha.slice(0, 8), subject, problem });
  }
  return { checked, problems };
}
