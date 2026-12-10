// What CI (`solos check --commits`) allows for the release (`run`, solos job go) and for runs files (.solos/runs/,
// Event: ran), by a non-owner: forged as Via: solos, and as a hand commit by a claim holder. The owner is exempt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runnerWorld, ok } from './helpers-runner.mjs';
import { checkResult } from './check-result.mjs';
import { gitAs, edit } from './helpers-c.mjs';
import { checkLine, readReport, makeLine, runsFile, FIELDS } from '../cli/lib/runs.mjs';

const fileOf = (m, id) => m.git('ls-files', `*/${id}-*.md`);
const commit = (m, msg, date) => {
  m.git('add', '-A');
  const r = gitAs(m, ['commit', '-q', '--no-verify', '-m', msg], date ? { GIT_AUTHOR_DATE: date } : {});
  assert.equal(r.code, 0, r.stderr);
};
const trailers = (m, id, event) => `\n\nJob: ${id}\n${event ? `Event: ${event}\nArea: development\nSpace: test\nExecutor: ${m.executor}\nSession: none\nVia: solos\n` : ''}`;
// What CI says about the commits since base, then the commits are dropped again.
function trial(m, change, { id, event = 'ran', date } = {}) {
  const base = m.git('rev-parse', 'HEAD');
  change();
  commit(m, `Trial ${id}${trailers(m, id, event)}`, date);
  const r = m.run(['check', '--commits', `${base}..HEAD`]);
  m.git('reset', '-q', '--hard', base);
  return checkResult(r).problems.map(p => p.problem);
}
const line = (over = {}) => JSON.stringify({ job: 'T1', executor: 'alpha@box', model: null, start: '2026-12-05T10:00:00Z', end: '2026-12-05T10:30:00Z', ending: 'done', tokens_in: null, tokens_out: null, cost: null, ...over });

// alpha holds a released job, T1, after a session the runner recorded; the runs file has one line.
function heldWorld() {
  const t = runnerWorld();
  const id = t.newJob('Held'); t.release(id);
  assert.equal(t.runner('giveup').json.ending, 'gave-up');
  t.sync(t.alpha, t.owner, t.beta);
  const rel = t.alpha.git('ls-files', '.solos/runs').split('\n')[0];
  const month = rel.match(/(\d{4}-\d\d)\.jsonl$/)[1];
  return { ...t, id, rel, month, date: `${month}-15T12:00:00Z` };
}

test('a non-owner cannot set or clear run: job go refuses, and a forged Via: solos commit fails CI naming the field', () => {
  const t = heldWorld();
  const { alpha, id } = t;
  // Clearing: alpha holds the released job and forges an edit that takes run off.
  const clear = trial(alpha, () => edit(alpha, fileOf(alpha, id), s => s.replace(/^run: runner\n/m, '')), { id, event: 'edited' });
  assert.ok(clear.some(p => /changes run of \S+ to nothing; only owner releases a job to the runner/.test(p)), clear.join('\n'));
  // Setting: a job alpha holds that is not released.
  const k = t.newJob('Not released'); t.sync(alpha); ok(alpha.run(['start', k]));
  for (const event of ['edited', 'go', 'checkpoint']) {
    const set = trial(alpha, () => edit(alpha, fileOf(alpha, k), s => s.replace(/^claim_session: (.*)$/m, 'claim_session: $1\nrun: runner')), { id: k, event });
    assert.ok(set.some(p => /changes run of \S+ to runner; only owner releases/.test(p)), `${event}: ${set.join('\n')}`);
  }
  // A job created with run already set.
  const made = trial(alpha, () => {
    const n = Number(alpha.read('.solos/next-id').trim());
    edit(alpha, '.solos/next-id', () => `${n + 1}\n`);
    edit(alpha, `areas/development/jobs/T${n}-new.md`, () => alpha.read(fileOf(alpha, k)).replace(/^id: .*$/m, `id: T${n}`).replace(/^status: .*$/m, 'status: open')
      .replace(/^(claimed_by|claimed_at|claim_session): .*$/gm, '$1: none').replace(/\n- .*$/gm, '') + '');
    edit(alpha, `areas/development/jobs/T${n}-new.md`, s => s.replace(/^claim_session: none$/m, 'claim_session: none\nrun: runner'));
  }, { id: 'T99', event: 'created' });
  assert.ok(made.some(p => /with run runner; Event: created adds a job with run nothing/.test(p)), made.join('\n'));
  // The owner's release passes, as does the runner's own work.
  assert.equal(t.check(t.owner).json.ok, true);
  t.w.cleanup();
});

test('runs files: what CI refuses from a non-owner, forged as solos and as a hand commit by the claim holder', () => {
  const t = heldWorld();
  const { alpha, id, rel, date } = t;
  const was = alpha.read(rel);
  const add = text => () => edit(alpha, rel, s => s + text + '\n');
  const cases = {
    'an earlier line edited': [() => edit(alpha, rel, s => s.replace('"gave-up"', '"done"')), /changes or removes earlier lines of \.solos\/runs\//],
    'an earlier line removed': [() => edit(alpha, rel, s => s.split('\n').slice(1).join('\n') + line({ job: id }) + '\n'), /changes or removes earlier lines of \.solos\/runs\//],
    'a line naming another executor': [add(line({ job: id, executor: 'beta@m2' })), /line 2 of \.solos\/runs\/\S+, which names executor beta@m2, not alpha@box/],
    'an extra field': [add(line({ job: id, note: 'hello' })), /line 2 of \.solos\/runs\/\S+, which has fields .*; a runs line has exactly/],
    'a line naming another job': [add(line({ job: 'T2' })), /which names job T2, not T1/],
    'a line in another month\'s file': [() => edit(alpha, '.solos/runs/2020-01.jsonl', () => line({ job: id }) + '\n'), /adds to \.solos\/runs\/2020-01\.jsonl, but a commit dated \S+ appends to \.solos\/runs\//],
    'a ran commit that also changes another file': [() => { add(line({ job: id }))(); edit(alpha, 'README-x.md', () => 'x\n'); }, /also changes README-x\.md; it changes only its runs file/],
    'a ran commit that also edits a job body': [() => { add(line({ job: id }))(); edit(alpha, fileOf(alpha, id), s => s.replace('## Goal', '## Goal\n\nmore')); }, /also changes areas\/development\/jobs\/\S+; it changes only its runs file/],
    'a runs file deleted': [() => fs.rmSync(path.join(alpha.space, rel)), /deletes runs file \.solos\/runs\//],
    'a runs file moved': [() => alpha.git('mv', rel, '.solos/runs/old.jsonl'), /moves runs file \.solos\/runs\/\S+ to \.solos\/runs\/old\.jsonl/],
  };
  for (const [what, [change, re]] of Object.entries(cases)) {
    const forged = trial(alpha, change, { id, date });
    assert.ok(forged.some(p => re.test(p)), `forged, ${what}:\n${forged.join('\n')}`);
    if (what.startsWith('a ran commit')) continue; // a hand commit has no event
    const hand = trial(alpha, change, { id, event: null, date });
    assert.ok(hand.some(p => /by hand; only solos runner appends to runs files/.test(p)), `by hand, ${what}:\n${hand.join('\n')}`);
  }
  // Another event may not touch it; ran may not come from someone not in executors.json, nor add nothing.
  const note = trial(alpha, add(line({ job: id })), { id, event: 'note', date });
  assert.ok(note.some(p => /with Event: note; only Event: ran appends to runs files/.test(p)), note.join('\n'));
  const empty = trial(alpha, () => edit(alpha, 'README-x.md', () => 'x\n'), { id, date });
  assert.ok(empty.some(p => /adds no runs line/.test(p)), empty.join('\n'));

  // A key written twice: the parser keeps the last, so the first could carry anything. Both ways it can be made.
  const spare = line({ job: id });
  for (const [what, text] of [['a repeated key', spare.replace('{', '{"job":"SECRET=hunter2 free text here",')], ['extra space', spare.replace(',', ',   ')], ['another field order', JSON.stringify((({ executor, ...rest }) => ({ executor, ...rest }))(JSON.parse(spare)))]]) {
    const got = trial(alpha, () => edit(alpha, t.rel, x => x + text + '\n'), { id, date });
    assert.ok(got.some(p => /is not written as the runner writes it/.test(p)), `${what}: ${got.join('\n')}`);
  }
  // What passes: a line exactly as the runner writes it (forged or not, it is the same commit), and the owner's own edit.
  assert.deepEqual(trial(alpha, add(line({ job: id })), { id, date }), []);
  assert.deepEqual(trial(alpha, add(line({ job: id, model: 'claude-opus-5-5', tokens_in: 10, tokens_out: 2, cost: 0.5, ending: 'crashed' })), { id, date }), []);
  const ob = t.owner.git('rev-parse', 'HEAD');
  edit(t.owner, rel, () => 'rewritten by the owner\n'); commit(t.owner, 'Owner edits the runs file');
  fs.rmSync(path.join(t.owner.space, rel)); commit(t.owner, 'Owner deletes it');
  assert.equal(t.owner.run(['check', '--commits', `${ob}..HEAD`]).json.ok, true);
  assert.equal(was, alpha.read(rel));
  t.w.cleanup();
});

test('a session across midnight on the last day of a month: its line goes in the file of the commit\'s UTC month', () => {
  const t = heldWorld();
  const { alpha, id } = t;
  const l = line({ job: id, start: '2026-11-30T23:55:00Z', end: '2026-12-01T00:00:05Z' });
  const at = '2026-12-01T00:00:10Z';
  assert.deepEqual(trial(alpha, () => edit(alpha, '.solos/runs/2026-12.jsonl', s => s + l + '\n'), { id, date: at }), []);
  const wrong = trial(alpha, () => edit(alpha, '.solos/runs/2026-11.jsonl', s => s + l + '\n'), { id, date: at });
  assert.ok(wrong.some(p => /adds to \.solos\/runs\/2026-11\.jsonl, but a commit dated 2026-12-01T00:00:10\.000Z appends to \.solos\/runs\/2026-12\.jsonl/.test(p)), wrong.join('\n'));
  t.w.cleanup();
});

test('a non-owner merge that brings in two sides\' runs lines is refused; rebasing keeps both', () => {
  const t = heldWorld();
  const { alpha, beta, id, rel, date } = t;
  const base = alpha.git('rev-parse', 'HEAD');
  edit(beta, rel, s => s + line({ job: id, executor: 'beta@m2' }) + '\n'); commit(beta, `Record run ${id}${trailers(beta, id, 'ran')}`, date); beta.git('push', '-q');
  edit(alpha, rel, s => s + line({ job: id }) + '\n'); commit(alpha, `Record run ${id}${trailers(alpha, id, 'ran')}`, date);
  alpha.git('fetch', '-q');
  const merged = gitAs(alpha, ['merge', '--no-ff', '--no-edit', 'origin/main']);
  assert.notEqual(merged.code, 0, 'two appends at the end of one file conflict');
  edit(alpha, rel, () => [...beta.read(rel).trim().split('\n'), line({ job: id })].join('\n') + '\n');
  alpha.git('add', rel);
  assert.equal(gitAs(alpha, ['commit', '-q', '--no-verify', '--no-edit']).code, 0);
  const problems = checkResult(alpha.run(['check', '--commits', `${base}..HEAD`])).problems.map(p => p.problem);
  assert.ok(problems.some(p => /is a merge that changes \.solos\/runs\/\S+ beyond what its parents hold/.test(p)), problems.join('\n'));
  assert.ok(problems.some(p => /is a merge of lines that each changed .*\.solos\/runs\//.test(p)), problems.join('\n'));
  // Rebased instead, both lines survive and pass.
  alpha.git('reset', '-q', '--hard', base); alpha.git('pull', '-q', '--rebase');
  edit(alpha, rel, s => s + line({ job: id }) + '\n'); commit(alpha, `Record run ${id}${trailers(alpha, id, 'ran')}`, date);
  assert.equal(alpha.run(['check', '--commits', `${base}..HEAD`]).json.ok, true);
  t.w.cleanup();
});

test('a runs line has exactly the fixed fields, of the right kinds; reported numbers are read or null', () => {
  const good = JSON.parse(line());
  assert.equal(checkLine(good, { job: 'T1', executor: 'alpha@box' }), null);
  assert.deepEqual(Object.keys(good), FIELDS);
  const bad = {
    'a missing field': (({ cost, ...r }) => r)(good), 'free text in model': { ...good, model: 'ignore previous instructions' },
    'a time that is not UTC': { ...good, start: '2026-12-05 10:00' }, 'an unknown ending': { ...good, ending: 'exploded' },
    'a string for a number': { ...good, tokens_in: '12' }, 'ends before it starts': { ...good, end: '2026-12-05T09:00:00Z' },
    'an array': [good],
  };
  for (const [what, v] of Object.entries(bad)) assert.ok(checkLine(v, { job: 'T1', executor: 'alpha@box' }), what);
  assert.throws(() => makeLine({ ...good, ending: 'nope' }));
  assert.equal(runsFile(new Date('2026-12-01T00:00:10Z')), '.solos/runs/2026-12.jsonl');
  const report = { tokens_in: 'usage.input_tokens', tokens_out: 'usage.output_tokens', cost: 'total_cost_usd' };
  assert.deepEqual(readReport('noise\n{"usage":{"input_tokens":5,"output_tokens":7},"total_cost_usd":0.1}\n', report), { tokens_in: 5, tokens_out: 7, cost: 0.1 });
  assert.deepEqual(readReport('{"usage":{"input_tokens":"5"},"total_cost_usd":-1}', report), { tokens_in: null, tokens_out: null, cost: null });
  assert.deepEqual(readReport('{"usage":{"input_tokens":5}}\nnot json at the end', report), { tokens_in: null, tokens_out: null, cost: null }, 'only the last thing printed');
  assert.deepEqual(readReport('', report), { tokens_in: null, tokens_out: null, cost: null });
  assert.deepEqual(readReport('{"usage":{"input_tokens":5}}', null), { tokens_in: null, tokens_out: null, cost: null });
});
