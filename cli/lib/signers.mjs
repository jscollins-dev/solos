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
//   4. allowed_signers, executors.json and space.json change only in commits signed by the owner;
//   5. a hand commit does not add, delete or move job files, change their frontmatter, or change .solos/next-id;
//   6. a commit made through solos (Via: solos) is judged against the allowlist (cli/lib/allowlist.mjs): its Event: must be
//      listed and not owner-only, and the commit changes only what that event's entry allows: which files it adds (a new
//      job, with the next id from .solos/next-id, never one that existed before) or moves, which frontmatter keys it
//      changes and to what, which history lines it adds, in its signer's name. Nothing is ever deleted. On top of that
//      a job's frontmatter changes only if its signer held that job, holds its parent (as it stood before the commit,
//      or as created for a new job), or is claiming a job nobody held;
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
// Via: solos can be typed by hand, so 6 bounds what a forged one can do: it may do only what the real command for that
// event does. The signature still says who did it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from './git.mjs';
import { parseTrailers } from './events.mjs';
import { parse } from './frontmatter.mjs';
import { isJobPath } from './guard.mjs';
import { waitsOnPerson, historyLines, answeredSinceQuestion } from './route.mjs';
import { GATE_LINE, HISTORY_LINE, RELAYED } from './proof.mjs';
import { ALLOWLIST, valueAllowed, lineAllowed, describeSpec } from './allowlist.mjs';

const OWNER_FILES = ['allowed_signers', 'executors.json', 'space.json'];
const NEXT_ID = '.solos/next-id';
const ANSWER_FIELDS = ['status', 'waiting_on', 'next', 'updated'];

export function checkCommits(space, range) {
  const root = space.root;
  const shas = git(root, ['rev-list', '--reverse', range]).split('\n').filter(Boolean);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-signers-'));
  const problems = [];
  const first = shas[0] && git(root, ['rev-parse', '--verify', '--quiet', `${shas[0]}^`], { allowFail: true });
  let trusted = (first && git(root, ['show', `${first}:allowed_signers`], { allowFail: true })) || '';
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
      fs.writeFileSync(signers, trusted);

      const [status = 'N', principal = ''] = git(root, ['-c', `gpg.ssh.allowedSignersFile=${signers}`,
        'log', '-1', '--format=%G?%n%GS', sha], { allowFail: true })?.split('\n') ?? [];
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
      const touched = OWNER_FILES.filter(f => paths.includes(f));
      if (touched.length && !owner) add(`changes ${touched.join(', ')}, which only ${space.owner} may change (signed by ${principal})`);
      else if (touched.includes('allowed_signers')) trusted = show(`${sha}:allowed_signers`) || '';
      if (owner || merge) continue;

      // A move that also rewrites most of the body (such as a large Proof on job done) falls below git -M's threshold and
      // shows up as D + A of the same job id; pair them back into R so before and after stay together.
      const jobId = p => isJobPath(space, p) ? path.basename(p).match(/^[A-Z]+\d+/)?.[0] : null;
      for (let i = 0; i < changes.length; i++) {
        const d = changes[i]; const id = d.st === 'D' && jobId(d.from);
        const j = id ? changes.findIndex(a => a.st === 'A' && jobId(a.to) === id) : -1;
        if (j >= 0) { changes[i] = { st: 'R', from: d.from, to: changes[j].to }; changes.splice(j, 1); if (j < i) i--; }
      }

      // The people rules (3 to 9), for one change. The allowlist (below) then judges what the change is, once these find nothing.
      const judge = c => {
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
      // History lines are the timestamped lines from `## Checkpoints` on, where solos appends them.
      const histOf = text => { const i = (text || '').search(/^## Checkpoints[ \t]*$/m); return i < 0 ? [] : text.slice(i).split('\n').filter(l => /^- \d{4}-\d\d-\d\d \d\d:\d\d /.test(l)); };
      const sub = d => (['done', 'dropped'].includes(path.basename(d)) ? path.basename(d) : '');
      const checkListed = c => {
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
            if (!valueAllowed(spec, after?.[k], principal)) add(`adds ${c.to} with ${k} ${after?.[k]}; ${ev} adds a job with ${k} ${describeSpec(spec)}`);
          if (histOf(afterText).length) add(`adds ${c.to} with history lines already in it`);
          return;
        }
        if (idOf(c.to) !== t.job) add(`changes ${c.to}, but the Job: trailer names ${t.job || 'no job'}; ${ev} changes that job only`);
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
          else if (!valueAllowed(spec, after?.[k], principal)) add(`sets ${k} of ${c.to} to ${after?.[k]}; ${ev} sets it to ${describeSpec(spec)} only`);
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
      if (listed) checkNewIds();
      if (refusedEvent && problems.length === start) add(refusedEvent);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { checked: shas.length, problems };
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
