// Commit messages with trailers, and reading them back (spec: "Commits and trailers").
const TITLES = { created: 'Create', claimed: 'Start', checkpoint: 'Checkpoint', asked: 'Ask', answered: 'Answer', edited: 'Edit',
  released: 'Release', handoff: 'Hand off', reserved: 'Reserve', taken: 'Take', note: 'Note', done: 'Finish', review: 'Submit for review',
  approved: 'Approve', returned: 'Return', dropped: 'Drop', reopened: 'Reopen', frozen: 'Freeze', unfrozen: 'Unfreeze',
  space: 'Create space', prefix: 'Change job prefix', spaces: '' };

export function message(event, { id, area, space, executor, session = 'none' }, text = '') {
  const head = id === 'none' ? (TITLES[event] ?? event) : `${TITLES[event] || event} ${id}`;
  const subject = `${head}${text ? (id === 'none' ? ' ' : ': ') + text.replace(/\s+/g, ' ').slice(0, 72) : ''}`.trim();
  return `${subject}\n\nJob: ${id}\nEvent: ${event}\nArea: ${area}\nSpace: ${space}\nExecutor: ${executor}\nSession: ${session}\nVia: solos\n`;
}

export function parseTrailers(msg) {
  const t = {};
  for (const line of msg.split('\n')) {
    const m = line.match(/^(Job|Event|Area|Space|Executor|Session|Via): (.+)$/);
    if (m) t[m[1].toLowerCase()] = m[2].trim();
  }
  return t;
}
