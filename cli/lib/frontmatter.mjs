// Flat frontmatter: `key: value` lines between --- fences. Values are single-line strings.
export const JOB_FIELDS = ['id', 'title', 'status', 'area', 'pipeline', 'project', 'client', 'parent', 'depends_on', 'review_of', 'step', 'gate', 'priority', 'review', 'model',
  'updated', 'next', 'check', 'waiting_on', 'claimed_by', 'claimed_at', 'claim_session', 'run'];

// Fields older job files may lack.
// `run` is written only while the owner has released the job to the runner (solos job go).
export const OPTIONAL_FIELDS = ['model', 'depends_on', 'review_of', 'step', 'gate', 'check', 'run'];

export function parse(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { data: {}, body: text, order: [] };
  const data = {}; const order = [];
  for (const line of m[1].split('\n')) {
    if (!line.trim()) continue;
    const i = line.indexOf(':');
    if (i < 0) continue;
    const k = line.slice(0, i).trim();
    data[k] = line.slice(i + 1).trim();
    order.push(k);
  }
  return { data, body: text.slice(m[0].length), order };
}

export function stringify(data, body, order = JOB_FIELDS) {
  const keys = [...order.filter(k => k in data), ...Object.keys(data).filter(k => !order.includes(k))];
  const fm = keys.map(k => `${k}: ${oneLine(data[k])}`).join('\n');
  return `---\n${fm}\n---\n${body}`;
}

export const oneLine = v => String(v ?? 'none').replace(/\s*\n\s*/g, ' ').trim() || 'none';

export const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
