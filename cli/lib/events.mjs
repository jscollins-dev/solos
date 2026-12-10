// Commit messages with trailers, and reading them back (spec: "Commits and trailers").
const TITLES = { created: 'Create', claimed: 'Start', checkpoint: 'Checkpoint', asked: 'Ask', answered: 'Answer', edited: 'Edit',
  released: 'Release', handoff: 'Hand off', reserved: 'Reserve', taken: 'Take', note: 'Note', done: 'Finish', review: 'Submit for review',
  approved: 'Approve', returned: 'Return', dropped: 'Drop', reopened: 'Reopen', planned: 'Plan', 'gate-failed': 'Check failed', escalated: 'Escalate', go: 'Go', ran: 'Record run', frozen: 'Freeze', unfrozen: 'Unfreeze',
  space: 'Create space', prefix: 'Change job prefix', spaces: '' };

// Every event name solos writes. CI keys its allowlist by these (cli/lib/allowlist.mjs).
export const EVENTS = Object.keys(TITLES);

// for: who has to act next (an executor, or the owner's name), so agents polling git can find what is theirs.
// relayedFor: the owner, when a relay executor records the owner's answer (Relayed-for: trailer).
export function message(event, { id, area, space, executor, session = 'none', for: forWho = null, relayedFor = null }, text = '') {
  const head = id === 'none' ? (TITLES[event] ?? event) : `${TITLES[event] || event} ${id}`;
  const subject = `${head}${text ? (id === 'none' ? ' ' : ': ') + text.replace(/\s+/g, ' ').slice(0, 72) : ''}`.trim();
  return `${subject}\n\nJob: ${id}\nEvent: ${event}\nArea: ${area}\nSpace: ${space}\nExecutor: ${executor}\nSession: ${session}\n${forWho ? `For: ${forWho}\n` : ''}${relayedFor ? `Relayed-for: ${relayedFor}\n` : ''}Via: solos\n`;
}

export function parseTrailers(msg) {
  const t = {};
  for (const line of msg.split('\n')) {
    const m = line.match(/^(Job|Event|Area|Space|Executor|Session|For|Relayed-for|Via): (.+)$/);
    if (m) t[m[1].toLowerCase().replace('-f', 'F')] = m[2].trim();
  }
  return t;
}
