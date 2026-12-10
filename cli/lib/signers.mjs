// Commits against a space's rules, after the fact (CI runs this on every push: `solos check --commits <range>`).
// The commit hooks enforce the same rules before a commit; this catches what got past them (`--no-verify`).
//
// Commits are verified with allowed_signers as it was before the range, changed only by commits in the range that
// the owner signed: a push cannot authorise itself by adding a key, and a key the owner adds counts from the next
// commit. Rules per commit; the owner is exempt from 3 to 6:
//   1. signed, with a good signature by a principal in allowed_signers;
//   2. an Executor: trailer, if any, names that same principal;
//   3. a hand commit (no Via: solos) names a job in a Job: trailer, and its signer holds the claim on that job;
//      merge commits are exempt;
//   4. allowed_signers, executors.json, space.json and pipeline files (areas/*/pipelines/*/README.md) change only in
//      commits signed by the owner;
//   5. a hand commit does not add, delete or move job files, change their frontmatter, or change .solos/next-id;
//   6. a commit made through solos (Via: solos) is judged against the allowlist (cli/lib/allowlist.mjs): its Event: must be
//      listed and not owner-only, and the commit changes only what that event's entry allows: which files it adds (a new
//      job, with the next id from .solos/next-id, never one that existed before) or moves, which frontmatter keys it
//      changes and to what, which history lines it adds, in its signer's name. Nothing is ever deleted. On top of that
//      a job's frontmatter changes only if its signer held that job, holds its parent (as it stood before the commit,
//      or as created for a new job), or is claiming a job nobody held. An entry also says from which status, by whom and
//      on what conditions the event applies, as the command checks before it commits;
//   7. a Relayed-for: trailer is allowed only on an answer, naming the owner, signed by a relay listed in space.json
//      as it was before the commit; such an answer may change the job's frontmatter like the owner's would.
//   8. an answer line is added to a job only by an answer (Event: answered) from the one the job waits on, or a relay
//      for the owner, and never by the job's holder; a job waiting on a person other than the signer leaves waiting (or changes whom it waits on)
//      only by such an answer, or once its history has an answer after its last question (solos resume).
//   9. a job's gate lines (gate, answer, returned, reopened in its history) are never removed or reordered, and a
//      holder's gate line and a reviewer's returned line are the only ones added (which event may add a line is the
//      allowlist's); once a job is created, only the owner changes its parent, and once it has a check, only the owner
//      changes or clears it; a returned line only from a job in review; and a non-owner never makes its own signer the
//      one its job waits on, or its reviewer. An answer by a job's holder is refused. Each added gate line names its
//      signer, and says `relayed from` only in a relayed answer (rule 7), since the count trusts both (docs/spec.md).
//  10. runs files (.solos/runs/) change only by Event: ran, which appends lines at the end of the file for the UTC month
//      of its author date and changes nothing else; each line has exactly the runs fields, names the signer (a listed
//      executor) and the commit's Job:. No hand commit, other event or merge by a non-owner changes, moves or deletes one.
//      Once a job exists, only the owner sets or clears its `run` (the release to the runner, solos job go).
// A non-owner merge is judged separately: solos never makes one, so it may not say Via: solos; the job files,
// .solos/next-id and owner files in it must be what its parents give without an edit (mergeProblems); and no two of its
// parents may each have changed, since they split, anything the rules read (splitSides), because the commits it brings
// in were each judged without the other side's changes.
// Via: solos can be typed by hand, so 6 bounds what a forged one can do: it may do only what the real command for that
// event does. The signature still says who did it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from './git.mjs';
import { parseTrailers } from './events.mjs';
import { parse, escapeRe, oneLine } from './frontmatter.mjs';
import { isJobPath } from './guard.mjs';
import { waitsOnPerson, historyLines, answeredSinceQuestion } from './route.mjs';
import { GATE_LINE, HISTORY_LINE, RELAYED, GATE_ROUNDS, gateFailures } from './proof.mjs';
import { readiness, depIds, depValue, reviewOf, workedOn } from './deps.mjs';
import { parsePipeline, pipelineRel, isPipelineName, unfinishedPipeline, plannedSteps } from './pipeline.mjs';
import { OPEN_STATUSES, RUN } from './jobs.mjs';
import { isRunsPath, runsFile, checkLine, FIELDS } from './runs.mjs';
import { ALLOWLIST, ANY, SIGNER, OWNER_NAME, SUPERVISOR, REVIEWER, WORKER, CHEAP, ABSENT, PARENT, JOB, FIRST, Unplanned, isPlanned, lineAllowed, describeSpec } from './allowlist.mjs';

const OWNER_FILES = ['allowed_signers', 'executors.json', 'space.json'];
const NEXT_ID = '.solos/next-id';
const PIPELINE = /^areas\/[^/]+\/pipelines\/[^/]+\/README\.md$/;
const isOwnerFile = f => OWNER_FILES.includes(f) || PIPELINE.test(f);
const ANSWER_FIELDS = ['status', 'waiting_on', 'next', 'updated'];
const ON_ADD = ['may-claim-new', 'gate-reviewed', 'as-planned']; // conditions on a job being added

// Who made a good signature on `sha` under the allowed_signers text `signers`, as { status, principal }.
function signature(root, sha, signers, file) {
  fs.writeFileSync(file, signers);
  const [status = 'N', principal = ''] = git(root, ['-c', `gpg.ssh.allowedSignersFile=${file}`,
    'log', '-1', '--format=%G?%n%GS', sha], { allowFail: true })?.split('\n') ?? [];
  return { status, principal };
}

// The keys and the owner's name that can be believed at `rev`: allowed_signers and space.json's owner as first set, then
// changed only by commits the owner signed (rule 4). A non-owner cannot add a key, or rename the owner, for itself.
// The first version of allowed_signers that lists the owner is taken as it is. null before there is one.
function trustAt(space, root, rev, file) {
  const read = sha => ({
    signers: git(root, ['show', `${sha}:allowed_signers`], { allowFail: true }) || '',
    owner: (() => { try { return JSON.parse(git(root, ['show', `${sha}:space.json`], { allowFail: true }) || '{}').owner; } catch { return undefined; } })(),
  });
  const isOwner = (who, owner) => !!owner && (who === owner || who.split('@')[0] === owner);
  let trust = null;
  const shas = git(root, ['log', '--reverse', '--topo-order', '--full-history', '--format=%H', rev, '--', 'allowed_signers', 'space.json']).split('\n').filter(Boolean);
  for (const sha of shas) {
    if (!trust) {
      const first = read(sha);
      if (first.signers.split('\n').some(l => l.split(/\s+/)[0].split(',').some(p => isOwner(p, first.owner)))) trust = first;
      continue;
    }
    const s = signature(root, sha, trust.signers, file);
    if (s.status === 'G' && isOwner(s.principal, trust.owner)) trust = read(sha);
  }
  return trust;
}

// The newest commit that released job `id`: it has `run` and none of its parents did.
function releaseCommit(space, root, id) {
  const run = rev => tree(space, root, rev).job(id)?.data.run;
  const shas = git(root, ['log', '--topo-order', '--full-history', '--format=%H %P', 'HEAD', '--', `:(glob)**/${id}.md`, `:(glob)**/${id}-*.md`]).split('\n').filter(Boolean);
  for (const line of shas) {
    const [sha, ...parents] = line.split(' ');
    if (run(sha) === RUN && !parents.some(p => run(p) === RUN)) return sha;
  }
  return null;
}

// What the runner trusts (docs/spec.md, "The runner"): the release of job `id` stands only if the owner signed the
// commit that set it and every commit from that one to HEAD passes checkCommits. null when it does, else
// { release, commit, problem }, commit being the one that fails (null when no commit made the release).
export function unverifiedRelease(space, id) {
  const root = space.root;
  const release = releaseCommit(space, root, id);
  if (!release) return { release: null, commit: null, problem: `no commit releases ${id}` };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-trust-'));
  try {
    const file = path.join(tmp, 'signers');
    const trust = git(root, ['rev-parse', '--verify', '--quiet', `${release}^`], { allowFail: true }) && trustAt(space, root, `${release}^`, file);
    const refused = problem => ({ release, commit: release.slice(0, 8), problem });
    if (!trust) return refused('no allowed_signers naming the owner comes before it');
    const as = Object.create(space, { json: { value: { ...space.json, owner: trust.owner } } });
    const s = signature(root, release, trust.signers, file);
    if (s.status !== 'G' || !as.isOwner(s.principal)) return refused(`sets run: ${RUN} on ${id} and is not signed by ${trust.owner}`);
    const [bad] = checkCommits(as, `${release}^..HEAD`, { signers: trust.signers }).problems;
    return bad ? { release, commit: bad.commit, problem: bad.problem } : null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// signers: the allowed_signers to start from, instead of the file as it was before the range.
export function checkCommits(space, range, { signers: from = null } = {}) {
  const root = space.root;
  const shas = git(root, ['rev-list', '--reverse', range]).split('\n').filter(Boolean);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-signers-'));
  const problems = [];
  const first = shas[0] && git(root, ['rev-parse', '--verify', '--quiet', `${shas[0]}^`], { allowFail: true });
  let trusted = from ?? ((first && git(root, ['show', `${first}:allowed_signers`], { allowFail: true })) || '');
  const show = spec => git(root, ['show', spec], { allowFail: true });
  const front = spec => { const t = show(spec); return t === null ? null : parse(t).data; };
  const holderOf = data => (data?.claimed_by && data.claimed_by !== 'none' ? data.claimed_by : null);
  try {
    for (const sha of shas) {
      const short = sha.slice(0, 8);
      const subject = git(root, ['log', '-1', '--format=%s', sha]);
      const add = msg => problems.push({ commit: short, subject, problem: msg });

      const parents = git(root, ['log', '-1', '--format=%P', sha]).split(' ').filter(Boolean);
      const parent = parents[0] || null;
      const signers = path.join(tmp, `${short}.signers`);
      const { status, principal } = signature(root, sha, trusted, signers);
      if (status !== 'G') {
        add(status === 'N' ? 'is not signed' : `has no good signature from a key in allowed_signers (status ${status}${principal ? `, signer ${principal}` : ''})`);
        continue;
      }

      const t = parseTrailers(git(root, ['log', '-1', '--format=%B', sha]));
      if (t.executor && t.executor !== principal) add(`says Executor: ${t.executor} but is signed by ${principal}`);
      const owner = space.isOwner(principal);
      const viaSolos = t.via === 'solos';
      const merge = parents.length > 1;
      let relayOk = false;
      if (t.relayedFor) { // Rule 7.
        const relays = (() => { try { return JSON.parse(show(`${parent}:space.json`) || '{}').relays || []; } catch { return []; } })();
        if (t.event !== 'answered') add(`has Relayed-for: on a commit with Event: ${t.event || 'none'}; relays record answers only`);
        else if (!space.isOwner(t.relayedFor)) add(`says Relayed-for: ${t.relayedFor}, but only ${space.owner}'s answers are relayed`);
        else if (!relays.includes(principal)) add(`relays an answer for ${t.relayedFor}, but ${principal} is not a relay in space.json`);
        else relayOk = true;
      }

      // Rule 3: hand commits belong to a job their signer holds.
      if (!owner && !viaSolos && !merge) {
        if (!t.job || t.job === 'none') add(`is a hand commit by ${principal} with no Job: trailer`);
        else {
          const holder = claimHolder(root, sha, space.prefix, t.job);
          if (holder !== principal) add(`is a hand commit on ${t.job} by ${principal}, but ${holder ? `${holder} holds the claim` : 'nobody holds the claim'}`);
        }
      }

      // What changed, with moves: [{ st, from, to }].
      const changes = [];
      const parts = git(root, ['diff-tree', '--no-commit-id', '-r', '-M', '--name-status', '-z', ...(parent ? [] : ['--root']), sha]).split('\0').filter(Boolean);
      for (let i = 0; i < parts.length;) {
        const st = parts[i++][0];
        if (st === 'R' || st === 'C') changes.push({ st, from: parts[i++], to: parts[i++] });
        else { const p = parts[i++]; changes.push({ st, from: p, to: p }); }
      }
      const paths = changes.flatMap(c => [c.from, c.to]);

      // Rule 4.
      const touched = [...new Set(paths.filter(isOwnerFile))];
      if (touched.length && !owner) add(`changes ${touched.join(', ')}, which only ${space.owner} may change (signed by ${principal})`);
      else if (touched.includes('allowed_signers')) trusted = show(`${sha}:allowed_signers`) || '';
      if (owner) continue;
      if (merge) { // Rules 4, 5 and 6 for merges.
        if (viaSolos) add('is a merge commit that says Via: solos; solos never makes merge commits');
        for (const p of mergeProblems(space, root, sha, parents)) add(`is a merge that changes ${p} beyond what its parents hold; only ${space.owner} may, or rebase instead`);
        const sides = splitSides(space, root, parents);
        if (sides.length > 1) add(`is a merge of lines that each changed job files, ${NEXT_ID}, owner files or pipelines since they split (${sides.map(s => s.join(', ')).join(' | ')}), so each was judged without the other's changes; only ${space.owner} may, or rebase instead`);
        continue;
      }

      // A move that also rewrites most of the body (such as a large Proof on job done) falls below git -M's threshold and
      // shows up as D + A of the same job id; pair them back into R so before and after stay together.
      const jobId = p => isJobPath(space, p) ? path.basename(p).match(/^[A-Z]+\d+/)?.[0] : null;
      for (let i = 0; i < changes.length; i++) {
        const d = changes[i]; const id = d.st === 'D' && jobId(d.from);
        const j = id ? changes.findIndex(a => a.st === 'A' && jobId(a.to) === id) : -1;
        if (j >= 0) { changes[i] = { st: 'R', from: d.from, to: changes[j].to }; changes.splice(j, 1); if (j < i) i--; }
      }

      // Rule 10: runs files. Only Event: ran appends to one, at its end, in the file for its UTC month (cli/lib/runs.mjs).
      const runsChange = c => {
        const where = c.st === 'R' || c.st === 'C' ? `${c.from} to ${c.to}` : c.to;
        if (!viaSolos) return add(`changes ${where} by hand; only solos runner appends to runs files (Event: ran)`);
        if (!listed?.runs) return add(`changes ${where} with Event: ${t.event || 'none'}; only Event: ran appends to runs files`);
        if (c.st !== 'A' && c.st !== 'M') return add(`${{ D: 'deletes', R: 'moves', C: 'copies' }[c.st] || 'changes'} runs file ${where}; only ${space.owner} may`);
        const date = new Date(git(root, ['log', '-1', '--format=%aI', sha]));
        if (c.to !== runsFile(date)) return add(`adds to ${c.to}, but a commit dated ${date.toISOString()} appends to ${runsFile(date)} (its UTC month)`);
        if (!was_?.executors[principal]) return add(`adds a runs line to ${c.to}, but ${principal} is not in executors.json`);
        if (!was_?.job(t.job)) return add(`adds a runs line to ${c.to} for ${t.job || 'no job'}, which is not a job in ${space.name}`);
        const was = c.st === 'A' ? [] : (show(`${parent}:${c.to}`) || '').split('\n');
        const now = (show(`${sha}:${c.to}`) || '').split('\n');
        if (was.some((l, i) => now[i] !== l)) return add(`changes or removes earlier lines of ${c.to}; runs lines are only appended`);
        const added = now.slice(was.length);
        if (!added.length) return add(`adds no line to ${c.to}`);
        added.forEach((l, i) => {
          let v = null; try { v = JSON.parse(l); } catch {}
          // The parser keeps only the last of a repeated key, so the text itself must be what the fields give back.
          const why = checkLine(v, { job: t.job, executor: principal })
            || (JSON.stringify(Object.fromEntries(FIELDS.map(k => [k, v[k]]))) !== l ? 'is not written as the runner writes it (a repeated key, extra text or another field order); a runs line holds only its fields, in order' : null);
          if (why) add(`adds line ${was.length + i + 1} of ${c.to}, which ${why}`);
        });
      };

      // The people rules (3 to 9), for one change. The allowlist (below) then judges what the change is, once these find nothing.
      const judge = c => {
        if (isRunsPath(c.from) || isRunsPath(c.to)) return runsChange(c);
        const isJob = isJobPath(space, c.from) || isJobPath(space, c.to);
        if (!isJob && c.to !== NEXT_ID) { if (viaSolos) add(`says Via: solos but changes ${c.to}, which solos never commits`); return; }
        if (c.to === NEXT_ID) { if (!viaSolos) add(`changes ${NEXT_ID} by hand; \`solos job new\` allocates ids`); return; }

        const before = c.st === 'A' ? null : front(`${parent}:${c.from}`);
        const after = c.st === 'D' ? null : front(`${sha}:${c.to}`);
        const same = before && after && JSON.stringify(before) === JSON.stringify(after);
        // Rule 8: answers come from whoever was asked; a job waiting on someone does not move on without one.
        const beforeText = c.st === 'A' ? '' : show(`${parent}:${c.from}`);
        const afterText = c.st === 'D' ? '' : show(`${sha}:${c.to}`);
        // A holder never answers its own job: a question it answers itself was never put to anyone. (Its answer would
        // not restart the gate's count either; only the supervisor's or the owner's do.) A relayed answer is the owner's words, recorded by a relay the owner lists, so the holder rule does not apply to it.
        const answerer = viaSolos && t.event === 'answered' && (relayOk || (before?.waiting_on === principal && holderOf(before) !== principal));
        if (historyLines(afterText, 'answer').length > historyLines(beforeText, 'answer').length && !answerer)
          add(`adds an answer to ${c.to}, but only ${before?.waiting_on && before.waiting_on !== 'none' ? before.waiting_on : space.owner} (or a relay for ${space.owner}) answers it`);
        if (waitsOnPerson(space, before) && before.waiting_on !== principal && after && !answerer
          && (after.status !== before.status || after.waiting_on !== before.waiting_on) && !answeredSinceQuestion(afterText))
          add(`moves ${c.to} on while it waits on ${before.waiting_on}, with no answer`);
        // Rule 9: the gate's count is read from the job's history, so those lines are guarded like answers. The lines of
        // kind gate, answer, returned and reopened keep their order and are never removed; a gate line is added only by a
        // failed `job done` from the holder, a returned line only by `job return` from the job's reviewer (not its
        // holder), a reopened line never by a non-owner (reopening is the owner's).
        const kept = text => (text || '').split('\n').filter(l => GATE_LINE.test(l));
        const was9 = kept(beforeText); const now9 = kept(afterText);
        if (c.st !== 'D' && was9.some((l, i) => now9[i] !== l)) add(`removes or reorders gate, answer, returned or reopened lines of ${c.to}`);
        else for (const l of now9.slice(was9.length)) {
          const kind = l.match(GATE_LINE)[1]; const holds = holderOf(before) === principal;
          // The count restarts on whose name a line carries, so the name must be the signer's, and only a relay's
          // answer (Relayed-for:) may say it records the owner's words.
          const [, who = null, , text = ''] = l.match(HISTORY_LINE) || [];
          if (who !== principal) add(`adds a ${kind} line to ${c.to} in the name of ${who || 'nobody'}, but ${principal} signed it`);
          if (RELAYED.test(text) && !relayOk) add(`adds a line to ${c.to} that says it is relayed, but the commit is not a relayed answer by a relay in space.json`);
          const fine = kind === 'answer' ? true // Rule 8 judges answers
            : kind === 'gate' ? viaSolos && holds // which event may add it is the allowlist's
            : kind === 'returned' ? viaSolos && before?.status === 'review' && before?.review === principal && !holds : false;
          if (!fine) add(`adds a ${kind} line to ${c.to} that only ${kind === 'gate' ? 'a failed solos job done by its holder' : kind === 'returned' ? 'solos job return by its reviewer' : `${space.owner}'s solos job reopen`} writes`);
        }
        // Rule 9, the parent and the check: a job's parent is set when it is created and only the owner changes it
        // afterwards (so nobody swaps the job's supervisor); once a job has a check, only the owner changes or clears it.
        if (before && after && (after.parent ?? 'none') !== (before.parent ?? 'none'))
          add(`changes the parent of ${c.to}, which only ${space.owner} may do once a job is created`);
        if (before && after && before.check && before.check !== 'none' && (after.check ?? 'none') !== before.check)
          add(`changes or clears the check of ${c.to}, which only ${space.owner} may do once it is set`);
        // The release to the runner is the owner's (solos job go): nobody else sets or clears `run`.
        if (before && after && (after.run ?? 'none') !== (before.run ?? 'none'))
          add(`changes run of ${c.to} to ${after.run ?? 'nothing'}; only ${space.owner} releases a job to the runner (solos job go)`);
        // Rule 9, the holder's doors: a holder never makes itself the one its job waits on, nor its reviewer, so it never
        // answers or returns its own job. The count does not rely on these: it restarts only for the supervisor or the owner.
        if (after && after.waiting_on === principal && before?.waiting_on !== principal)
          add(`makes ${c.to} wait on ${principal}, its own signer`);
        if (after && after.review === principal && before?.review !== principal)
          add(`makes ${principal}, the signer, the reviewer of ${c.to}; a job is never reviewed by its holder`);
        // Rule 5: hand commits only edit job bodies.
        if (!viaSolos) {
          if (c.st === 'A' || c.st === 'C') add(`adds job file ${c.to} by hand; \`solos job new\` creates jobs`);
          else if (c.st === 'D') add(`deletes job file ${c.from} by hand`);
          else if (c.st === 'R') add(`moves job file ${c.from} by hand`);
          else if (!same) add(`changes the frontmatter of ${c.to} by hand`);
          return;
        }
        // Rule 6: through solos, a frontmatter change needs a reason the signer may make it.
        if (same) return;
        const was = holderOf(before);
        const parentId = (before || after)?.parent; // an existing job's parent as it stood before; a new job's as created
        const supervisor = parentId && parentId !== 'none' ? claimHolder(root, sha, space.prefix, parentId) : null;
        const claimingFree = !was && (!after || [principal, null].includes(holderOf(after)));
        if (relayOk && !(was === principal || supervisor === principal)) {
          const changed = Object.keys({ ...before, ...after }).filter(k => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]));
          const extra = changed.filter(k => !ANSWER_FIELDS.includes(k));
          if (extra.length) add(`relays an answer but also changes ${extra.join(', ')} of ${c.to}`);
          return;
        }
        if (!(was === principal || supervisor === principal || claimingFree))
          add(`changes ${c.to}${was ? `, which ${was} holds,` : ''} as ${principal}, who neither holds it nor its parent`);
      };

      // Rule 6, the allowlist: what the commit's event may change (cli/lib/allowlist.mjs). The people rules above come
      // first and name who may not; this names what the event may not do, and refuses an event it does not list.
      const ev = `Event: ${t.event}`;
      let listed = null; let refusedEvent = null; // refusedEvent is reported when nothing else is wrong with the commit
      if (viaSolos) {
        const e = Object.hasOwn(ALLOWLIST, t.event) ? ALLOWLIST[t.event] : null;
        if (!e) refusedEvent = `says Via: solos with ${t.event ? ev : 'no Event:'}, which is not in the allowlist; solos writes only the events it lists`;
        else if (e.owner) refusedEvent = `says Via: solos with ${ev}, which only ${space.owner}'s solos writes (signed by ${principal})`;
        else listed = e;
      }
      const start = problems.length;
      const idOf = p => path.basename(p).match(new RegExp(`^${space.prefix}\\d+`))?.[0];
      // History lines are the timestamped lines of the body, wherever they sit: every reader of a job's history reads
      // the whole body, so a line outside `## Checkpoints` counts the same.
      const histOf = text => (text ? parse(text).body : '').split('\n').filter(l => /^- \d{4}-\d\d-\d\d \d\d:\d\d /.test(l));
      const sub = d => (['done', 'dropped'].includes(path.basename(d)) ? path.basename(d) : '');
      // The preconditions of the event's entry, judged on the repo as it was before the commit.
      const was_ = parent ? tree(space, root, parent) : null;
      const supervisorOf = data => {
        const h = data?.parent && data.parent !== 'none' ? holderOf(was_.job(data.parent)?.data) : null;
        return h && !space.isOwner(h) && h !== data.claimed_by ? h : space.owner;
      };
      const mayClaim = (who, area) => space.isOwner(who) || !!was_.executors[who]?.areas?.some(a => a === '*' || a === area);
      const otherWorker = (data, who) => { const r = reviewOf(data); const work = r && was_.job(r); return !work || space.isOwner(who) || !workedOn(work, who); };
      const expensive = name => Object.values(was_.executors).some(e => e.models?.[name]?.expensive);
      // Whether `value` meets one spec; `before` is the job before the commit (null for a new one), `now` after it.
      const meets = (spec, value, before, now) => {
        if (spec === ABSENT) return value === undefined;
        if (value === undefined) return false;
        if (spec === ANY) return true;
        if (spec instanceof Unplanned) return !isPlanned(before) && meets(spec.spec, value, before, now);
        if (Array.isArray(spec)) return spec.some(s => meets(s, value, before, now));
        if (typeof spec === 'object') return Object.hasOwn(spec, value) && spec[value].includes(before?.status);
        if (spec === SIGNER) return value === principal;
        if (spec === OWNER_NAME) return value === space.owner;
        if (spec === SUPERVISOR) return value === supervisorOf(before);
        if (spec === REVIEWER) return value === (['owner', 'ship'].includes(before?.gate) ? space.owner : supervisorOf(before));
        if (spec === WORKER) return value !== principal && mayClaim(value, now.area) && otherWorker(now, value);
        if (spec === CHEAP) return value === 'none' || !expensive(value);
        if (spec === PARENT) return value === 'none' || !!was_.job(value);
        if (spec === JOB) return value === t.job;
        if (spec === FIRST) return !before.pipeline || before.pipeline === 'none';
        return spec === value;
      };
      const may = (role, d) => {
        const mine = holderOf(d) === principal; const free = !holderOf(d) && d.status === 'open';
        if (role === 'holder') return mine;
        if (role === 'worker') return mine && d.claim_session !== 'handoff';
        if (role === 'editor') return mine || (free && mayClaim(principal, d.area));
        if (role === 'claimer') return free || (mine && d.claim_session === 'handoff');
        if (role === 'reviewer') return d.review === principal;
        return relayOk || d.waiting_on === principal; // asked
      };
      const ROLES = { holder: 'the job\'s holder', worker: 'the holder, once it has started the job', editor: 'the holder, or one who may claim an open job',
        claimer: 'one starting an open job or its own reservation', reviewer: 'the job\'s reviewer', asked: 'the one the job waits on' };
      // Why a named condition does not hold, or null. `before` is the job before, `after` after (null for a new job).
      const unmet = (need, { before, after, beforeText, afterText, file, id }) => {
        if (need === 'checkpoint') return checkpointed(root, parent, id, before) ? null : `${id}'s holder has no checkpoint since it claimed it`;
        if (need === 'no-open-children') { const open = was_.children(id).filter(j => OPEN_STATUSES.includes(j.data.status)); return open.length ? `${id} has open child jobs: ${open.map(j => j.data.id).join(', ')}` : null; }
        if (need === 'not-awaiting') return waitsOnPerson(space, before) && before.waiting_on !== principal ? `${id} waits on ${before.waiting_on}` : null;
        if (need === 'answered-first') {
          if (!waitsOnPerson(space, before) || before.waiting_on === principal || (after.status === before.status && after.waiting_on === before.waiting_on)) return null;
          const asked = Math.max(-1, ...historyLines(beforeText, 'question'), ...historyLines(beforeText, 'gate'));
          return historyLines(beforeText, 'answer').some(i => i > asked) ? null : `${id} waits on ${before.waiting_on}, who has not answered`;
        }
        if (need === 'waits-consistent') {
          if (after.status === before.status && after.waiting_on === before.waiting_on) return null;
          const waits = ['waiting', 'blocked'].includes(after.status);
          return waits === (!!after.waiting_on && after.waiting_on !== 'none') ? null : `${id} would be ${after.status} with waiting_on ${after.waiting_on}`;
        }
        if (need === 'may-claim') return mayClaim(principal, before.area) ? null : `${principal} may not claim ${before.area} jobs`;
        if (need === 'may-claim-new') {
          if (!was_.areas.includes(after.area)) return `"${after.area}" is not an area of ${space.name}`;
          return holderOf(after) && !mayClaim(principal, after.area) ? `${principal} may not claim ${after.area} jobs` : null;
        }
        if (need === 'first-pipeline-unplanned') {
          const first = (!before.pipeline || before.pipeline === 'none') && after.pipeline && after.pipeline !== 'none';
          return first && was_.children(id).some(j => isPlanned(j.data)) ? `sets a pipeline on ${id}, which has jobs planned from steps, as only ${space.owner} may` : null;
        }
        if (need === 'steps-planned') {
          const rel = isPipelineName(before.pipeline) ? pipelineRel(before.area, before.pipeline) : null;
          const why = unfinishedPipeline(before, was_.job(before.parent)?.data.pipeline, rel && show(`${parent}:${rel}`),
            plannedSteps(before.pipeline, was_.children(id)));
          return why && `${id} ${why}`;
        }
        if (need === 'no-open-steps') {
          const open = was_.children(id).filter(j => isPlanned(j.data) && OPEN_STATUSES.includes(j.data.status));
          return open.length ? `${id} has open pipeline steps: ${open.map(j => j.data.id).join(', ')}` : null;
        }
        if (need === 'not-planned') return isPlanned(before) ? `${id} is planned from step ${before.step}, which only ${space.owner} may drop` : null;
        if (need === 'other-worker') return otherWorker(before, principal) ? null : `${id} reviews ${reviewOf(before)}, which ${principal} worked on`;
        if (need === 'ready') {
          if (before.status !== 'open') return null;
          const ids = [...depIds(before), ...(reviewOf(before) ? [reviewOf(before)] : [])];
          const r = readiness(before, new Map(ids.map(i => [i, was_.job(i)?.data.status])));
          return r.ready ? null : `${id} waits on ${r.waiting.map(d => d.id).join(', ')}`;
        }
        if (need === 'trace') return traced(root, parent, file, before, principal) ? null : `${principal} has recorded nothing on ${id} since claiming it`;
        if (need === 'relayed-limits') {
          if (!t.relayedFor) return null;
          if (!['waiting', 'blocked'].includes(before.status) || !(before.waiting_on === space.owner || space.isOwner(before.waiting_on))) return `${id} is not waiting on ${space.owner}`;
          return after.model === before.model ? null : 'a relayed answer cannot choose a model';
        }
        if (need === 'rounds-left' || need === 'rounds-spent') {
          const n = gateFailures(parse(afterText).body, { isOwner: x => space.isOwner(x), isRelay: x => was_.relays.includes(x), supervisor: supervisorOf(before) });
          if (need === 'rounds-left') return n < GATE_ROUNDS ? null : `${id} has failed ${n} times, so it escalates`;
          return n >= GATE_ROUNDS ? null : `${id} has failed ${n} times, not ${GATE_ROUNDS}`;
        }
        if (need === 'gate-reviewed') return after.gate && after.gate !== 'none' && after.review !== space.owner ? `${after.id} is a ${after.gate} gate with no review by ${space.owner}` : null;
        if (need === 'as-planned') return notAsPlanned(after);
        if (need === 'one-gate-line') {
          const n = historyLines(afterText, 'gate').length - historyLines(beforeText, 'gate').length;
          return n === 1 ? null : `${id} gets ${n} (gate) lines; a failed check adds one`;
        }
        throw new Error(`allowlist names an unknown condition: ${need}`);
      };
      // job plan's twin: each child it adds is what the parent's pipeline, as it stood before the commit, gives its step.
      const notAsPlanned = child => {
        const job = was_?.job(t.job);
        if (!job) return `${t.job || 'no job'} does not exist`;
        const { area, pipeline } = job.data;
        const rel = isPipelineName(pipeline) ? pipelineRel(area, pipeline) : null;
        const text = rel && show(`${parent}:${rel}`);
        const p = text ? parsePipeline(text) : null;
        if (!p || p.problems.length) return `${t.job} has no readable pipeline (${rel || pipeline || 'none'})`;
        const step = p.steps.find(s => s.id === child.step);
        if (!step) return `step ${child.step ?? 'none'} is not a step of ${rel}`;
        const ids = new Map([...plannedSteps(pipeline, was_.children(t.job))].map(([s, j]) => [s, j.data.id]));
        if (ids.has(step.id)) return `step ${step.id} already has a job, ${ids.get(step.id)}`;
        const added = changes.filter(c => c.st === 'A' && isJobPath(space, c.to)).map(c => front(`${sha}:${c.to}`));
        if (added.filter(d => d.step === step.id).length > 1) return `step ${step.id} is given two jobs`;
        for (const d of added) ids.set(d.step, d.id);
        const unplanned = [...step.after, ...(step.review_of ? [step.review_of] : [])].find(s => !ids.has(s));
        if (unplanned) return `step ${step.id} waits on step ${unplanned}, which has no job`;
        const want = {
          gate: step.gate || 'none', review: step.gate || p.steps.some(s => s.review_of === step.id) ? space.owner : 'none',
          check: oneLine(step.check || 'none'), review_of: step.review_of ? ids.get(step.review_of) : 'none', depends_on: depValue(step.after.map(a => ids.get(a))),
        };
        const wrong = Object.keys(want).filter(k => child[k] !== want[k]);
        return wrong.length ? `step ${step.id} of ${rel} gives ${wrong.map(k => `${k} ${want[k]}, not ${child[k] ?? 'none'}`).join('; ')}` : null;
      };
      // Whether the entry applies to this job at all: who, from which status, with which fields, and its conditions.
      const preconditions = (ctx, name) => {
        const { before } = ctx;
        if (listed.from && !listed.from.includes(before.status)) return add(`${ev} on ${name}, which is ${before.status}; it applies only to a job that is ${listed.from.join(' or ')}`);
        if (listed.by && !listed.by.some(r => may(r, before))) return add(`${ev} on ${name} by ${principal}; only ${listed.by.map(r => ROLES[r]).join(' or ')} may`);
        for (const [k, want] of Object.entries(listed.when || {}))
          if ((before[k] && before[k] !== 'none' ? 'set' : 'none') !== want) return add(`${ev} on ${name}, whose ${k} is ${before[k] ?? 'none'}; it applies only where ${k} is ${want}`);
        for (const need of listed.needs || []) {
          if (ON_ADD.includes(need)) continue; // judged on the job added
          const why = unmet(need, ctx);
          if (why) add(`${ev} on ${name}: ${why}`);
        }
      };
      const checkListed = c => {
        if (isRunsPath(c.from) || isRunsPath(c.to)) return; // judged by runsChange
        if (c.to === NEXT_ID) return listed.nextId ? undefined : add(`changes ${NEXT_ID}, which ${ev} may not`);
        if (c.st === 'D') return add(`deletes job file ${c.from}; solos never deletes jobs`);
        if (c.st === 'C') return add(`copies job file ${c.from} to ${c.to}; solos never does`);
        const before = c.st === 'A' ? null : front(`${parent}:${c.from}`);
        const after = front(`${sha}:${c.to}`);
        const beforeText = c.st === 'A' ? '' : show(`${parent}:${c.from}`);
        const afterText = show(`${sha}:${c.to}`);
        if (c.st === 'A') { // a new job
          if (!listed.add) return add(`adds job file ${c.to}, which ${ev} may not; only a new job is added, by created or planned`);
          if (after?.id !== idOf(c.to)) add(`adds ${c.to} with id ${after?.id}, not the id in its name`);
          for (const [k, spec] of Object.entries(listed.add))
            if (!meets(spec, after?.[k], null, after)) add(`adds ${c.to} with ${k} ${after?.[k]}; ${ev} adds a job with ${k} ${describeSpec(spec)}`);
          for (const need of ON_ADD.filter(n => listed.needs?.includes(n))) {
            const why = unmet(need, { after });
            if (why) add(`adds ${c.to}, but ${why}`);
          }
          if (histOf(afterText).length) add(`adds ${c.to} with history lines already in it`);
          return;
        }
        if (idOf(c.to) !== t.job) add(`changes ${c.to}, but the Job: trailer names ${t.job || 'no job'}; ${ev} changes that job only`);
        else if (!listed.add) preconditions({ before, after, beforeText, afterText, file: c.from, id: t.job }, c.to);
        if (c.st === 'R') {
          const [df, dt] = [path.dirname(c.from), path.dirname(c.to)];
          const top = d => (sub(d) ? path.dirname(d) : d);
          const fits = isJobPath(space, c.from) && isJobPath(space, c.to) && path.basename(c.from) === path.basename(c.to)
            && (listed.move === 'state' ? top(df) === top(dt) && sub(dt) === ({ done: 'done', dropped: 'dropped' }[after?.status] || '')
              : listed.move === 'folder' && sub(df) === sub(dt));
          if (!fits) add(`moves job file ${c.from} to ${c.to}, which ${ev} may not${listed.move ? ` (it may only move a job file ${listed.move === 'state' ? 'to or from its done/ or dropped/ folder' : 'to another jobs/ folder, keeping its name'})` : ''}`);
        }
        for (const k of Object.keys({ ...before, ...after }).filter(k => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]))) {
          const spec = listed.fields?.[k];
          if (spec === undefined) add(`changes ${k} of ${c.to}, which ${ev} may not`);
          else if (spec instanceof Unplanned && isPlanned(before))
            add(`changes ${k} of ${c.to}, planned from step ${before.step}, which only ${space.owner} may`);
          else if (!meets(spec, after?.[k], before, after)) {
            const own = spec instanceof Unplanned ? spec.spec : spec;
            add(`sets ${k} of ${c.to} to ${after?.[k]}; ${ev} sets it to ${typeof own === 'object' && !Array.isArray(own)
              ? `${Object.keys(own).join(' or ')} only (${Object.entries(own).map(([to, from]) => `${to} from ${from.join(' or ')}`).join(', ')})` : `${describeSpec(own)} only`}`);
          }
        }
        const was = histOf(beforeText); const now = histOf(afterText);
        if (was.some((l, i) => now[i] !== l)) add(`changes earlier history lines of ${c.to}`);
        else for (const l of now.slice(was.length)) {
          const [, who = null, kind = null] = l.match(HISTORY_LINE) || [];
          if (!lineAllowed(listed, kind)) add(`adds a ${kind ? `(${kind})` : 'checkpoint'} line to ${c.to}, which ${ev} may not`);
          else if (who !== principal) add(`adds a line to ${c.to} in the name of ${who || 'nobody'}, but ${principal} signed it`);
        }
      };
      // New jobs take their ids from .solos/next-id, which the same commit moves on, and never reuse an id.
      const checkNewIds = () => {
        const adds = changes.filter(c => c.st === 'A' && isJobPath(space, c.to));
        if (!listed.nextId || !(adds.length || changes.some(c => c.to === NEXT_ID))) return;
        const num = p => Number(idOf(p).slice(space.prefix.length));
        const stored = show(`${parent}:${NEXT_ID}`);
        const was = /^\d+$/.test(stored || '') ? Number(stored)
          : Math.max(0, ...(parent ? git(root, ['ls-tree', '-r', '--name-only', parent]).split('\n') : []).filter(f => isJobPath(space, f)).map(num)) + 1;
        const now = show(`${sha}:${NEXT_ID}`);
        if (Number(now) !== was + adds.length) add(`moves ${NEXT_ID} to ${now ?? 'nothing'} while adding ${adds.length} job(s) from ${was}; ${ev} moves it on by the jobs it adds`);
        else if (adds.map(c => num(c.to)).sort((a, b) => a - b).some((n, i) => n !== was + i))
          add(`adds ${adds.map(c => idOf(c.to)).join(', ')}, but ${NEXT_ID} says the next id is ${space.prefix}${was}`);
        for (const c of adds)
          if (parent && git(root, ['log', '-1', '--format=%H', parent, '--', `:(glob)**/${idOf(c.to)}.md`, `:(glob)**/${idOf(c.to)}-*.md`], { allowFail: true }))
            add(`adds job file ${c.to}, but ${idOf(c.to)} already existed earlier in this space's history`);
      };
      for (const c of changes) {
        const before = problems.length;
        judge(c);
        if (listed && problems.length === before) checkListed(c);
      }
      // An event that adds jobs under another one (planned) has its preconditions on that job, changed or not.
      if (listed?.add && listed.by) {
        const job = was_?.job(t.job);
        if (!job) add(`${ev}, but the Job: trailer names ${t.job || 'no job'}, which does not exist`);
        else preconditions({ before: job.data, id: t.job }, t.job);
      }
      if (listed) checkNewIds();
      if (listed?.runs) { // a runs line, and nothing else: not even a job's body
        const other = changes.filter(c => !isRunsPath(c.from) && !isRunsPath(c.to)).map(c => c.to);
        if (other.length) add(`says Event: ${t.event} but also changes ${other.join(', ')}; it changes only its runs file`);
        if (!changes.some(c => isRunsPath(c.to))) add(`says Event: ${t.event} but adds no runs line`);
      }
      if (refusedEvent && problems.length === start) add(refusedEvent);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { checked: shas.length, problems };
}

// The space as it was in the tree at `rev`: its jobs, executors, areas and relays.
function tree(space, root, rev) {
  const show = file => git(root, ['show', `${rev}:${file}`], { allowFail: true });
  const json = file => { try { return JSON.parse(show(file) || '{}'); } catch { return {}; } };
  let files; const list = () => (files ||= git(root, ['ls-tree', '-r', '--name-only', rev]).split('\n').filter(f => isJobPath(space, f)));
  const load = file => ({ file, ...parse(show(file)) });
  const spaceJson = json('space.json');
  return {
    executors: json('executors.json').executors || {}, areas: spaceJson.areas || [], relays: spaceJson.relays || [],
    job: id => { const f = id && list().find(x => new RegExp(`^${id}(-[^/]*)?\\.md$`).test(path.basename(x))); return f ? load(f) : null; },
    children: id => (git(root, ['grep', '-l', '-E', `^parent: ${id}$`, rev], { allowFail: true }) || '').split('\n').filter(Boolean)
      .map(l => l.slice(l.indexOf(':') + 1)).filter(f => isJobPath(space, f)).map(load).filter(j => j.data.parent === id),
  };
}

// Whether the job's holder has a checkpoint commit since its claim, in the history up to `rev` (job done's test).
function checkpointed(root, rev, id, data) {
  const since = Date.parse(data.claimed_at);
  return (git(root, ['log', '--format=%cI%x1f%B%x1e', rev], { allowFail: true }) || '').split('\x1e').some(r => {
    const [date, body = ''] = r.split('\x1f'); const t = parseTrailers(body);
    return t.via === 'solos' && t.event === 'checkpoint' && t.job === id && t.executor === data.claimed_by && Date.parse(date.trim()) >= since;
  });
}

// Whether `who` has written a checkpoint, note or question on the job since the claim it holds (solos end's test).
function traced(root, rev, file, data, who) {
  const logs = text => text.split('\n').filter(l => /^- \d{4}-\d\d-\d\d \d\d:\d\d /.test(l));
  const out = git(root, ['log', '--follow', '--name-only', '--format=@@%H', rev, '--', file], { allowFail: true }) || '';
  let base = null;
  for (const chunk of out.split('@@').filter(Boolean)) {
    const [hash, ...names] = chunk.split('\n').filter(Boolean);
    const text = git(root, ['show', `${hash}:${names[names.length - 1]}`], { allowFail: true });
    if (text === null) break;
    const v = parse(text);
    if (v.data.claimed_at !== data.claimed_at || v.data.claimed_by !== data.claimed_by) break;
    base = v;
  }
  const now = logs(parse(git(root, ['show', `${rev}:${file}`])).body);
  const mine = new RegExp(`^- \\S+ \\S+ ${escapeRe(who)}( \\((note|question)\\))?: `);
  return (base ? now.slice(logs(base.body).length) : now).some(l => mine.test(l));
}

const mergeBases = (root, parents) => (git(root, ['merge-base', '--all', ...(parents.length > 2 ? ['--octopus'] : []), ...parents], { allowFail: true }) || '').split('\n').filter(Boolean);
// What only the owner or solos writes: the owner's files, job files and the id counter.
const guarded = (space, f) => f === NEXT_ID || isOwnerFile(f) || isJobPath(space, f) || isRunsPath(f);

// The guarded files that a merge holds otherwise than its parents give them: a file only one side changed since the
// merge base takes that side's version, one nobody changed keeps the base's. Two different changes to one file need an
// edit, which is a change of the merge's own. Taking one side's older copy is one too.
function mergeProblems(space, root, sha, parents) {
  const names = parents.flatMap(p => git(root, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', p, sha]).split('\0'));
  const files = [...new Set(names)].filter(f => f && guarded(space, f));
  if (!files.length) return [];
  const bases = mergeBases(root, parents);
  const blob = (rev, f) => (rev && git(root, ['rev-parse', '--verify', '--quiet', `${rev}:${f}`], { allowFail: true })?.trim()) || '';
  return files.filter(f => (bases.length ? bases : [null]).some(base => {
    const was = blob(base, f);
    const changed = [...new Set(parents.map(p => blob(p, f)).filter(b => b !== was))];
    return changed.length > 1 || blob(sha, f) !== (changed.length ? changed[0] : was);
  }));
}

// For each parent of a merge that changed any guarded file since the parents split, those files: what its own commits touched, and how it differs from the merge base.
function splitSides(space, root, parents) {
  const bases = mergeBases(root, parents);
  return parents.map(p => {
    const own = git(root, ['log', '--format=', '--name-only', '--no-renames', '-z', p, '--not', ...parents.filter(x => x !== p)]);
    const net = bases.map(b => git(root, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', b, p]));
    return [...new Set([own, ...net].join('\0').split(/[\0\n]/))].filter(f => f && guarded(space, f));
  }).filter(files => files.length);
}

// claimed_by of the job file for `id` in the tree at `sha`, or null.
function claimHolder(root, sha, prefix, id) {
  if (!id.startsWith(prefix)) return null;
  const file = git(root, ['ls-tree', '-r', '--name-only', sha]).split('\n')
    .find(f => f.split('/').includes('jobs') && new RegExp(`^${id}(-[^/]*)?\\.md$`).test(path.basename(f)));
  if (!file) return null;
  const by = parse(git(root, ['show', `${sha}:${file}`])).data.claimed_by;
  return by && by !== 'none' ? by : null;
}
