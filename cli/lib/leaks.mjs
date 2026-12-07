// The leak check: strings from the owner's private list (config `leak-check.txt`) must never reach a public repo.
// Shared by `solos leak-check` and the pre-push hook. Matching is whole-word and case-insensitive.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const home = p => String(p).replace(/^~(?=\/|$)/, os.homedir());
const BIG = 1 << 30;
const raw = (cwd, args, input) => execFileSync('git', args, { cwd, input, maxBuffer: BIG, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });

// One string per line; blank lines and lines starting with # are skipped. Missing file: empty list.
export function loadLeakList(config) {
  const f = path.join(config, 'leak-check.txt');
  if (!fs.existsSync(f)) return [];
  return [...new Set(fs.readFileSync(f, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')))];
}

// { repos: [{ url, path }], allowed_emails: [] }. A repo may also be given as a bare URL string.
export function loadPublic(config) {
  const f = path.join(config, 'public.json');
  if (!fs.existsSync(f)) return { repos: [], allowed_emails: [] };
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  const repos = (j.repos || []).map(r => typeof r === 'string' ? { url: r, path: null } : { url: r.url, path: r.path ? home(r.path) : null });
  return { repos, allowed_emails: (j.allowed_emails || []).map(e => String(e).trim().toLowerCase()).filter(Boolean) };
}

// host/owner/repo for https, ssh:// and scp-like (git@host:owner/repo) URLs; local paths stay paths.
export function normalizeRemote(url) {
  let u = String(url || '').trim().toLowerCase();
  let m;
  if ((m = u.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]*)(?::\d+)?(\/.*)?$/))) u = m[1] + (m[2] || '');
  else if ((m = u.match(/^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/))) u = `${m[1]}/${m[2]}`;
  return u.replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/+$/, '');
}

export function isPublicRemote(url, pub) {
  const n = normalizeRemote(url);
  return !!n && (pub?.repos || []).some(r => normalizeRemote(typeof r === 'string' ? r : r.url) === n);
}

// A function from text to [{ line, term }], one entry per term per line. A term's edge only needs a
// word boundary when that edge is a word character, so "acme.example" and "@handle" match as written.
export function matcher(list) {
  const terms = [...new Set(list.map(t => t.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!terms.length) return () => [];
  const W = /[\p{L}\p{N}_]/u;
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alt = terms.map(t => `${W.test(t[0]) ? '(?<![\\p{L}\\p{N}_])' : ''}${esc(t)}${W.test(t.at(-1)) ? '(?![\\p{L}\\p{N}_])' : ''}`);
  const re = new RegExp(alt.join('|'), 'giu');
  const byLower = new Map(terms.map(t => [t.toLowerCase(), t]));
  return text => {
    const found = [];
    text.split('\n').forEach((l, i) => {
      const seen = new Set();
      for (const m of l.matchAll(re)) {
        const term = byLower.get(m[0].toLowerCase()) ?? m[0];
        if (!seen.has(term)) { seen.add(term); found.push({ line: i + 1, term }); }
      }
    });
    return found;
  };
}

const isBinary = buf => buf.subarray(0, 8000).includes(0);

// Every tracked file at rev: its path (reported as line 0) and, for text files, its contents.
export function scanTree(cwd, rev, list) {
  const match = matcher(list);
  const found = [];
  if (!list.length) return found;
  const blobs = [];
  for (const entry of raw(cwd, ['ls-tree', '-r', '-z', '--full-tree', rev]).toString('utf8').split('\0')) {
    const m = entry.match(/^\d+ (\w+) ([0-9a-f]+)\t([\s\S]+)$/);
    if (!m) continue;
    for (const { term } of match(m[3])) found.push({ file: m[3], line: 0, term });
    if (m[1] === 'blob') blobs.push({ sha: m[2], file: m[3] });
  }
  if (!blobs.length) return found;
  // One cat-file process reads every blob: "<sha> blob <size>\n<bytes>\n" each.
  const out = raw(cwd, ['cat-file', '--batch'], blobs.map(b => b.sha).join('\n') + '\n');
  let at = 0;
  for (const b of blobs) {
    const nl = out.indexOf(10, at);
    const size = Number(out.subarray(at, nl).toString().split(' ')[2]);
    const body = out.subarray(nl + 1, nl + 1 + size);
    at = nl + 1 + size + 1;
    if (isBinary(body)) continue;
    for (const { line, term } of match(body.toString('utf8'))) found.push({ file: b.file, line, term });
  }
  return found;
}

// The commits a public remote already has, as far as this repo can tell: the tips of its tracking refs. These are
// trusted only when remote is a configured remote whose every fetch and push URL is url, and no other remote's name
// or fetch refspec writes into refs/remotes/<remote>/. Refs are matched literally, never as a pattern. Anything
// else gives [] so the caller checks every commit. Stale refs (a branch deleted on the remote without a later
// fetch --prune, or a remote repointed with set-url) still count as public: `solos leak-check` audits full history.
export function publicTips(cwd, remote, url) {
  const run = args => { try { return raw(cwd, args).toString('utf8').split('\n').filter(Boolean); } catch { return null; } };
  const remotes = run(['remote']) ?? [];
  if (!remote || !remotes.includes(remote)) return [];
  const want = normalizeRemote(url);
  for (const args of [['remote', 'get-url', '--all', remote], ['remote', 'get-url', '--push', '--all', remote]]) {
    const urls = run(args);
    if (!urls?.length || urls.some(u => normalizeRemote(u) !== want)) return [];
  }
  const ns = `refs/remotes/${remote}/`;
  for (const other of remotes) {
    if (other === remote) continue;
    if (`refs/remotes/${other}/`.startsWith(ns)) return [];
    const specs = run(['config', '--get-all', `remote.${other}.fetch`]) ?? [];
    if (specs.some(sp => (sp.replace(/^\+/, '').split(':')[1] ?? '').startsWith(ns))) return [];
  }
  const tips = new Set();
  for (const l of run(['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/remotes/']) ?? []) {
    const [ref, sha] = l.split('\0');
    if (ref.startsWith(ns) && ref !== `${ns}HEAD`) tips.add(sha);
  }
  return [...tips];
}

// Each commit in range (anything `git log` takes: "a..b", or one sha for all it reaches). Emails must be
// in allowedEmails when that list is not empty; the message, and the names and emails of identities not on
// the allowed list, are scanned for terms. Returns [{ commit, where, line?, term?, email? }].
// range: a revision range string, or an array of git log revision arguments.
export function scanCommits(cwd, range, list, allowedEmails = []) {
  const match = matcher(list);
  const allowed = new Set(allowedEmails.map(e => e.toLowerCase()));
  const found = [];
  const revs = [].concat(range);
  if (!revs.length) throw new Error('scanCommits needs a range: git log with none would scan HEAD');
  const log = raw(cwd, ['log', '--no-color', '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e', ...revs, '--']).toString('utf8');
  for (const rec of log.split('\x1e')) {
    const [commit, an, ae, cn, ce, msg] = rec.replace(/^\n/, '').split('\x1f');
    if (!commit) continue;
    // The same person as author and committer is reported once.
    const people = an === cn && ae === ce ? [['author and committer', an, ae]] : [['author', an, ae], ['committer', cn, ce]];
    for (const [who, name, email] of people) {
      const okEmail = allowed.has(email.toLowerCase());
      if (allowed.size && !okEmail) found.push({ commit, where: `${who} email`, email });
      // An approved email approves the whole identity: the owner's own name on their own public commits is not a leak.
      if (!okEmail) for (const { term } of match(name)) found.push({ commit, where: `${who} name`, term });
      if (!okEmail) for (const { term } of match(email)) found.push({ commit, where: `${who} email`, term });
    }
    for (const { line, term } of match(msg ?? '')) found.push({ commit, where: 'message', line, term });
  }
  return found;
}

// One line per problem, for people.
export function describe(p) {
  if (p.file !== undefined) return p.line ? `${p.file}:${p.line} has "${p.term}"` : `${p.file}: the file name has "${p.term}"`;
  const c = p.commit.slice(0, 10);
  if (p.email && !p.term) return `commit ${c}: ${p.where} ${p.email} is not in allowed_emails`;
  return `commit ${c}: ${p.where}${p.line ? ` line ${p.line}` : ''} has "${p.term}"`;
}
