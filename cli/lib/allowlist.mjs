// What a commit made through solos (Via: solos) may change, per Event:. `solos check --commits` reads this for every
// non-owner commit that says Via: solos (cli/lib/signers.mjs). Anything the entry for the commit's event does not
// allow is refused, and so is an event with no entry. The owner is exempt. docs/spec.md ("The allowlist") explains it.
//
// An entry says, for one event:
//   owner    true: only the owner's solos writes this event, so a non-owner commit with it is refused.
//   add      the event may add job files (new jobs). Each takes its id from .solos/next-id, which the same commit
//            advances (`nextId`). The value is what a new job's frontmatter must hold for the keys named; others are free.
//   move     'state'  a job file moves between jobs/ and jobs/done/ or jobs/dropped/, keeping its name (done, dropped);
//            'folder' it moves to another jobs/ folder, keeping its name and its done/dropped folder (job edit --project).
//            No event renames a job file, moves it out of a jobs/ folder, copies it or deletes it.
//   nextId   the event may change .solos/next-id: by the number of jobs it adds.
//   fields   the frontmatter keys of an existing job the event may change, each with what it may change to:
//            ANY, SIGNER (the commit's signer), or a list of values. Any other key, `id` included, stays as it was.
//   lines    the kinds of history line (`- <time> <who> (<kind>): <text>`) the event may add to the job, each in the
//            signer's name. null is a checkpoint line, which has no kind; a kind ending in * matches by its start.
// One change in a commit is judged against the entry, and every job a commit changes must be the one its Job: names
// (planned also adds the jobs it creates). Who may make the change (the holder, the parent's holder, the owner) is
// judged by the rules in signers.mjs, not here.
export const ANY = true;
export const SIGNER = Symbol('signer');
const NONE = ['none'];
const RELEASED = { claimed_by: NONE, claimed_at: NONE, claim_session: NONE };
const OWNER = { owner: true };

export const ALLOWLIST = {
  created: { add: { status: ['open', 'in-progress'], waiting_on: NONE, claimed_by: ['none', SIGNER] }, nextId: true, fields: {}, lines: [] },
  planned: { add: { status: ['open'], waiting_on: NONE, ...RELEASED }, nextId: true, fields: { updated: ANY }, lines: ['planned'] },
  claimed: { fields: { status: ['in-progress'], claimed_by: SIGNER, claimed_at: ANY, claim_session: ANY, updated: ANY }, lines: [] },
  checkpoint: { fields: { next: ANY, updated: ANY }, lines: [null] },
  note: { fields: {}, lines: ['note'] },
  asked: { fields: { status: ['waiting'], waiting_on: ANY, next: ANY, claimed_by: SIGNER, claimed_at: ANY, claim_session: ['handoff'], updated: ANY }, lines: ['question'] },
  answered: { fields: { status: ['in-progress', 'open'], waiting_on: NONE, next: ANY, model: ANY, updated: ANY }, lines: ['answer'] },
  edited: { move: 'folder', lines: [], fields: {
    title: ANY, next: ANY, check: ANY, priority: ANY, status: ['in-progress', 'waiting', 'blocked'], waiting_on: ANY, review: ANY, model: ANY,
    project: ANY, client: ANY, depends_on: ANY, review_of: ANY, pipeline: ANY, updated: ANY } },
  released: { fields: { status: ['open'], ...RELEASED, updated: ANY }, lines: [] },
  handoff: { fields: { claimed_by: ANY, claimed_at: ANY, claim_session: ['handoff'], updated: ANY }, lines: ['handoff to *'] },
  review: { fields: { status: ['review'], review: ANY, updated: ANY }, lines: ['done'] },
  done: { move: 'state', fields: { status: ['done'], ...RELEASED, updated: ANY }, lines: ['done'] },
  approved: { move: 'state', fields: { status: ['done'], ...RELEASED, updated: ANY }, lines: ['approved'] },
  dropped: { move: 'state', fields: { status: ['dropped'], ...RELEASED, updated: ANY }, lines: ['dropped'] },
  returned: { fields: { status: ['in-progress'], next: ANY, model: ANY, claimed_at: ANY, claim_session: ['handoff'], updated: ANY }, lines: ['returned'] },
  'gate-failed': { fields: { updated: ANY }, lines: ['gate'] },
  escalated: { fields: { status: ['waiting'], waiting_on: ANY, next: ANY, claimed_by: SIGNER, claimed_at: ANY, claim_session: ['handoff'], updated: ANY }, lines: ['gate'] },
  // Owner only: the commands refuse anyone else. space, spaces, frozen and unfrozen never touch a job file.
  reserved: OWNER, taken: OWNER, reopened: OWNER, prefix: OWNER, space: OWNER, spaces: OWNER, frozen: OWNER, unfrozen: OWNER,
};

// Whether `value` meets one field's spec for a commit signed by `signer`.
export const valueAllowed = (spec, value, signer) => value !== undefined && (spec === ANY || (Array.isArray(spec) ? spec : [spec]).map(v => (v === SIGNER ? signer : v)).includes(value));

// Whether a history line of `kind` (null for none) is one the entry lists.
export const lineAllowed = (entry, kind) => (entry.lines || []).some(k => k === kind || (typeof k === 'string' && k.endsWith('*') && typeof kind === 'string' && kind.startsWith(k.slice(0, -1))));

export const describeSpec = spec => (Array.isArray(spec) ? spec : [spec]).map(v => (v === SIGNER ? 'its signer' : v)).join(' or ');
