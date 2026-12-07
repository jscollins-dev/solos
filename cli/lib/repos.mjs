// Code repos: every repo the owner works in is checked, except the ones config repos.json skips. A commit names
// its job with `Job: <id>`, and the id's prefix (W12 is in the space whose prefix is W) says which space governs it.
// `solos check --repo` reads the commits and reports ones that are not tied to a claim. It never writes.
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
import { loadSpaces, checkedOutSpaces } from './config.mjs';
import { parseTrailers } from './events.mjs';
import { parse } from './frontmatter.mjs';
import { normalizeRemote } from './leaks.mjs';
import { refuse } from './errors.mjs';

const home = p => String(p).replace(/^~(?=\/|$)/, os.homedir());
const FINISHED = new Set(['done', 'dropped']);
// The committer GitHub uses for squash and rebase merges and for edits made on github.com.
const GITHUB = 'noreply@github.com';

// { since, skip: [{ url, path }] }. A missing file checks every repo and all of its history.
export function loadRepos(config) {
  const f = path.join(config, 'repos.json');
  if (!fs.existsSync(f)) return { since: null, skip: [] };
  let j;
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { refuse(`repos.json is not valid JSON: ${e.message}`, `Fix ${f}.`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) refuse('repos.json needs an object.', `See docs/spec.md, "Code repos". The file is ${f}.`);
  if (j.since != null && (typeof j.since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(j.since) || Number.isNaN(Date.parse(j.since))))
    refuse(`repos.json "since" is not a date: ${JSON.stringify(j.since)}.`, 'Use YYYY-MM-DD, the day SOLOS started governing your repos.');
  const skip = j.skip ?? [];
  if (!Array.isArray(skip)) refuse('repos.json "skip" needs a list.', `See docs/spec.md, "Code repos". The file is ${f}.`);
  return {
    since: j.since || null,
    skip: skip.map((r, i) => {
      if (!r || typeof r !== 'object' || Array.isArray(r) || (typeof r.url !== 'string' && typeof r.path !== 'string'))
        refuse(`repos.json skip[${i}] needs "url" or "path".`, 'Name the repo by its remote url, or by its checkout path on this machine.');
      return { url: typeof r.url === 'string' ? r.url : null, path: typeof r.path === 'string' ? home(r.path) : null };
    }),
  };
}

// The skip entry that names this checkout, by path or (loosely, as public.json does) by remote url, or null.
export function skippedBy(skip, top, remoteUrls) {
  const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const resolved = real(top);
  const remotes = (remoteUrls || []).map(normalizeRemote).filter(Boolean);
  return skip.find(e => (e.path && real(e.path) === resolved) || (e.url && remotes.includes(normalizeRemote(e.url)))) || null;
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
function judge(repo, commit, spaceFor, revAt) {
  const id = parseTrailers(commit.body).job;
  if (!id || id === 'none') return 'has no Job: trailer';
  const space = spaceFor(id);
  if (!space) return `names ${id}, which is not a job in any space`;
  const who = attribute(repo, commit, space);
  if (who.bad) return who.bad;
  const rev = revAt(space.root, commit.when);
  const state = rev ? jobState(space.root, space.prefix, id, rev) : null;
  // The owner's signed commit need not hold the job, as a hand commit in a space need not. The rest still applies.
  const owner = who.signed && space.isOwner(who.name);
  if (!state) {
    const ever = jobState(space.root, space.prefix, id, 'HEAD');
    return !ever ? `names ${id}, which is not a job in ${space.name}`
      : owner ? `names ${id} before it was a job in ${space.name}` : `is by ${who.name}, but nobody holds ${id}`;
  }
  if (FINISHED.has(state.status)) return `lands after ${id} is ${state.status}`;
  if (owner || state.claimed_by === who.name) return null;
  return `is by ${who.name}, but ${state.claimed_by ? `${state.claimed_by} holds ${id}` : `nobody holds ${id}`}`;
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

// The space whose job prefix this id has (W12: the space with prefix W), among the spaces checked out here.
// A space in spaces.json that is not checked out has an unknown prefix, so an id no checked-out space claims is
// refused for the whole run rather than reported as a bad commit.
function spaceResolver(config) {
  const spaces = checkedOutSpaces(config);
  const missing = loadSpaces(config).filter(s => !s.path || !fs.existsSync(path.join(s.path, 'space.json')));
  return id => {
    const m = String(id).match(/^([A-Za-z]+)(\d+)$/);
    const found = m && spaces.find(s => s.prefix === m[1].toUpperCase());
    if (found) return found;
    if (missing.length) refuse(`${id} may belong to ${missing.map(s => s.name).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not checked out here.`,
      'Run `solos setup`, then `solos check --repo` again.');
    return null;
  };
}

// { checked, problems } or null when `range` is not a revision in the repo. Merge commits are counted and exempt.
// With no range, `since` limits the check to commits made on or after that day; a range is checked whole.
export function checkRepoCommits(repo, range, config, since = null) {
  const args = ['log', '--reverse', '--format=%H%x1f%cI%x1f%an%x1f%ae%x1f%ce%x1f%s%x1f%P%x1f%B%x1e'];
  if (!range && since) args.push(`--since=${since}T00:00:00`);
  const raw = git(repo, [...args, range || 'HEAD'], { allowFail: true });
  if (raw === null) return null;
  const spaceFor = spaceResolver(config);
  const revs = new Map();
  const problems = [];
  let checked = 0;
  for (const rec of raw.split('\x1e')) {
    const parts = rec.replace(/^\n/, '').split('\x1f');
    const [sha, when, author, email, committerEmail, subject, parents] = parts;
    if (!sha) continue;
    checked++;
    if ((parents || '').split(' ').filter(Boolean).length > 1) continue;
    const body = parts.slice(7).join('\x1f');
    const problem = judge(repo, { sha, when, author, email, committerEmail, body }, spaceFor, (root, w) => lookupRev(root, w, revs));
    if (problem) problems.push({ commit: sha.slice(0, 8), subject, problem });
  }
  return { checked, problems };
}
