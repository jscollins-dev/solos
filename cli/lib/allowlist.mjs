// What a commit made through solos (Via: solos) may change, per Event:, and when. `solos check --commits` reads this
// for every non-owner commit that says Via: solos (cli/lib/signers.mjs). Anything the entry for the commit's event does
// not allow is refused, and so is an event with no entry. The owner is exempt. docs/spec.md ("The allowlist") explains it.
//
// Each precondition is the twin of a refusal in the command that writes the event (cli/commands/): a command that gains
// one needs it here too (test/allowlist.test.mjs pins the refusals per command, so that shows).
//
// An entry says, for one event:
//   owner    true: only the owner's solos writes this event, so a non-owner commit with it is refused.
//   by       who may write it, judged on the job as it was before the commit; any one of:
//            'holder' it claims the job; 'worker' it claims the job and has started it (not just reserved for it);
//            'editor' it claims the job, or the job is open and unclaimed in an area it may claim;
//            'claimer' the job is reserved for it, or open and unclaimed; 'reviewer' the job's `review` names it;
//            'asked' the job waits on it (or it is a relay for the owner).
//   from     the statuses the job may have had before the commit.
//   when     what other fields held before: 'none', 'set' (anything but none).
//            A spec wrapped by fromStep() holds only on a job with no step: on a planned child the field is the owner's.
//   needs    other conditions, each named for what the command checks (signers.mjs, `unmet`).
//   add      the event may add job files (new jobs). Each takes its id from .solos/next-id, which the same commit
//            advances (`nextId`). The value is what a new job's frontmatter must hold for the keys named; others are free.
//   move     'state'  a job file moves between jobs/ and jobs/done/ or jobs/dropped/, keeping its name (done, dropped);
//            'folder' it moves to another jobs/ folder, keeping its name and its done/dropped folder (job edit --project).
//            No event renames a job file, moves it out of a jobs/ folder, copies it or deletes it.
//   nextId   the event may change .solos/next-id: by the number of jobs it adds.
//   fields   the frontmatter keys of an existing job the event may change, each with what it may change to (a spec,
//            below). Any other key, `id` included, stays as it was.
//   runs     the event appends lines to the space's runs file (.solos/runs/, cli/lib/runs.mjs) and changes nothing else;
//            signers.mjs checks the lines. Only ran has it; every other event leaves runs files alone.
//   lines    the kinds of history line (`- <time> <who> (<kind>): <text>`) the event may add to the job, each in the
//            signer's name. null is a checkpoint line, which has no kind; a kind ending in * matches by its start.
// A spec is ANY, one of the named specs below, a list of values and named specs, or { <new value>: [<values before>] }.
// One change in a commit is judged against the entry, and every job a commit changes must be the one its Job: names
// (planned also adds the jobs it creates; its preconditions are on the Job: job).
export const ANY = true;
export const SIGNER = Symbol('its signer');
export const OWNER_NAME = Symbol('the owner');
export const SUPERVISOR = Symbol('the job\'s supervisor (the holder of its parent, else the owner)');
export const REVIEWER = Symbol('the owner for a gate job, else the job\'s supervisor');
export const WORKER = Symbol('another executor who may take the job');
export const CHEAP = Symbol('a model that is not expensive');
export const ABSENT = Symbol('nothing: the field is not written');
export const PARENT = Symbol('none or an existing job');
export const JOB = Symbol('the job the Job: trailer names');
export const FIRST = Symbol('a value where there was none');

// What a planned child (a job with `step`) carries from its pipeline, and so what holds its gates. Once a job has `step`,
// only the owner changes these. The one exception is Event: review, which routes `review` to the job's reviewer: the
// owner for a gate, else the supervisor.
export const FROM_STEP = ['depends_on', 'review_of', 'pipeline', 'check', 'review', 'gate', 'step'];
export const isPlanned = data => !!data?.step && data.step !== 'none';
export class Unplanned { constructor(spec) { this.spec = spec; } }
// The specs for FROM_STEP fields: each applies only to a job with no step.
const fromStep = specs => Object.fromEntries(Object.entries(specs).map(([k, spec]) => {
  if (!FROM_STEP.includes(k)) throw new Error(`${k} is not in FROM_STEP`);
  return [k, new Unplanned(spec)];
}));

const NONE = ['none'];
const PRIORITY = ['1', '2', '3'];
const RELEASED = { claimed_by: NONE, claimed_at: NONE, claim_session: NONE };
const RESERVED = { claimed_by: SIGNER, claimed_at: ANY, claim_session: ['handoff'] };
const OWNER = { owner: true };
const LIVE = ['open', 'in-progress', 'waiting', 'blocked', 'review'];
const FINISHABLE = ['open', 'in-progress', 'waiting', 'blocked'];
// What `job done` checks before it commits, whichever way it ends.
const DONE_NEEDS = ['checkpoint', 'no-open-children', 'steps-planned', 'not-awaiting'];

export const ALLOWLIST = {
  created: { nextId: true, fields: {}, lines: [], needs: ['may-claim-new'], add: {
    status: ['open', 'in-progress'], waiting_on: NONE, claimed_by: ['none', SIGNER], review: ['none', OWNER_NAME], priority: PRIORITY,
    model: CHEAP, parent: PARENT, step: ABSENT, gate: ABSENT, run: ABSENT } },
  planned: { by: ['holder'], from: LIVE, when: { pipeline: 'set' }, nextId: true, fields: { updated: ANY }, lines: ['planned'], needs: ['gate-reviewed', 'as-planned'], add: {
    status: ['open'], waiting_on: NONE, ...RELEASED, review: ['none', OWNER_NAME], model: CHEAP, parent: JOB, run: ABSENT } },
  claimed: { by: ['claimer'], from: LIVE, needs: ['may-claim', 'other-worker', 'ready'], lines: [],
    fields: { status: { 'in-progress': ['open'] }, claimed_by: SIGNER, claimed_at: ANY, claim_session: ANY, updated: ANY } },
  checkpoint: { by: ['worker'], fields: { next: ANY, updated: ANY }, lines: [null] },
  note: { fields: {}, lines: ['note'] }, // anyone, on any job
  asked: { by: ['worker'], from: ['in-progress'], lines: ['question'],
    fields: { status: ['waiting'], waiting_on: SUPERVISOR, next: ANY, ...RESERVED, updated: ANY } },
  answered: { by: ['asked'], needs: ['relayed-limits'], lines: ['answer'],
    fields: { status: { 'in-progress': ['waiting', 'blocked'], open: ['waiting', 'blocked'] }, waiting_on: NONE, next: ANY, model: CHEAP, updated: ANY } },
  edited: { by: ['editor'], from: LIVE, needs: ['answered-first', 'waits-consistent', 'first-pipeline-unplanned'], move: 'folder', lines: [], fields: {
    title: ANY, next: ANY, priority: PRIORITY, waiting_on: ANY, model: CHEAP,
    status: { 'in-progress': ['waiting', 'blocked', 'review'], waiting: ['in-progress'], blocked: ['in-progress'] },
    project: ANY, client: ANY, updated: ANY, ...fromStep({ check: ANY, review: [OWNER_NAME], depends_on: ANY, review_of: ANY, pipeline: FIRST }) } },
  released: { by: ['worker'], needs: ['trace'], fields: { status: { open: ['in-progress'] }, ...RELEASED, updated: ANY }, lines: [] },
  handoff: { by: ['worker'], fields: { claimed_by: WORKER, claimed_at: ANY, claim_session: ['handoff'], updated: ANY }, lines: ['handoff to *'] },
  review: { by: ['holder'], from: ['in-progress'], when: { review: 'set' }, needs: DONE_NEEDS, lines: ['done'],
    fields: { status: ['review'], review: REVIEWER, updated: ANY } },
  done: { by: ['holder'], from: FINISHABLE, when: { review: 'none' }, needs: DONE_NEEDS, move: 'state', lines: ['done'],
    fields: { status: ['done'], ...RELEASED, updated: ANY } },
  approved: { by: ['reviewer'], from: ['review'], needs: ['steps-planned', 'no-open-steps'], move: 'state', fields: { status: ['done'], ...RELEASED, updated: ANY }, lines: ['approved'] },
  dropped: { by: ['holder'], from: LIVE, needs: ['not-planned'], move: 'state', fields: { status: ['dropped'], ...RELEASED, updated: ANY }, lines: ['dropped'] },
  returned: { by: ['reviewer'], from: ['review'], lines: ['returned'],
    fields: { status: ['in-progress'], next: ANY, model: CHEAP, claimed_at: ANY, claim_session: ['handoff'], updated: ANY } },
  'gate-failed': { by: ['holder'], from: FINISHABLE, when: { check: 'set' }, needs: [...DONE_NEEDS, 'one-gate-line', 'rounds-left'], fields: { updated: ANY }, lines: ['gate'] },
  escalated: { by: ['holder'], from: ['in-progress', 'waiting', 'blocked'], when: { check: 'set' }, needs: [...DONE_NEEDS, 'one-gate-line', 'rounds-spent'], lines: ['gate'],
    fields: { status: ['waiting'], waiting_on: SUPERVISOR, next: ANY, ...RESERVED, updated: ANY } },
  // A runs line from the runner, for a session of the job its Job: names (the checks are in signers.mjs, `runsProblems`).
  ran: { runs: true, fields: {}, lines: [] },
  // Owner only: the commands refuse anyone else. space, spaces, frozen and unfrozen never touch a job file. go sets or
  // clears `run`, the release to the runner, which no other event changes.
  go: OWNER, reserved: OWNER, taken: OWNER, reopened: OWNER, prefix: OWNER, space: OWNER, spaces: OWNER, frozen: OWNER, unfrozen: OWNER,
};

// Whether a history line of `kind` (null for none) is one the entry lists.
export const lineAllowed = (entry, kind) => (entry.lines || []).some(k => k === kind || (typeof k === 'string' && k.endsWith('*') && typeof kind === 'string' && kind.startsWith(k.slice(0, -1))));

export const describeSpec = spec => spec instanceof Unplanned ? describeSpec(spec.spec) : (Array.isArray(spec) ? spec : [spec]).map(v => (typeof v === 'symbol' ? v.description : v)).join(' or ');
