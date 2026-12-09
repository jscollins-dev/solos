// A job's `check` is one shell command. `job done` runs it and stores the output on the job (spec: "Proof").
// The command is the job author's. Bounds: the space checkout as cwd, no stdin, a time limit, and the saved
// text redacted and cut short. `timeout` kills the process group, so a child of `sh -c` does not outlive the limit.
import { spawnSync } from 'node:child_process';
import { usage } from './errors.mjs';
import { redactSecrets } from './secrets.mjs';

export const CHECK_ENV = 'SOLOS_JOB_CHECK';
export const DEFAULT_TIMEOUT_SEC = 120;
const MAX_OUTPUT = 32_000;
// Per stream. The output is redacted before it is clipped to MAX_OUTPUT characters, so the buffer must hold well
// past that: up to 4 bytes a character in UTF-8, plus room for a secret that crosses the cut. A check that
// prints more is stopped by Node (ENOBUFS).
const MAX_BUFFER = 1024 * 1024;

// `--check` once, with a command. `none` clears it. Repeated flags are a usage error.
export function checkFlag(v) {
  if (v === undefined) return 'none';
  if (Array.isArray(v)) usage('Pass one --check.', 'solos job edit <id> --check "<command>", or --check none to clear it.');
  if (v === true) usage('--check needs a command.', 'solos job edit <id> --check "<command>", or --check none to clear it.');
  return String(v);
}

// Seconds, from SOLOS_CHECK_TIMEOUT. Anything else is the default. Capped so a typo cannot wait for days.
export function timeoutSec(env = process.env) {
  const raw = env.SOLOS_CHECK_TIMEOUT;
  if (raw === undefined || raw === '') return DEFAULT_TIMEOUT_SEC;
  if (!/^\d+$/.test(raw)) return DEFAULT_TIMEOUT_SEC;
  const n = Number(raw);
  return n >= 1 && n <= 3600 ? n : DEFAULT_TIMEOUT_SEC;
}

function clip(text) {
  const s = typeof text === 'string' ? text : '';
  if (s.length <= MAX_OUTPUT) return { text: s, truncated: false };
  return { text: s.slice(0, MAX_OUTPUT) + '\n[truncated]', truncated: true };
}

function spawnCheck(command, cwd, seconds, env) {
  const opts = {
    cwd, env: { ...env, [CHECK_ENV]: '1' }, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_BUFFER,
    timeout: (seconds + 15) * 1000, killSignal: 'SIGKILL',
  };
  // GNU timeout puts the command in its own process group and exits 124 when the limit wins.
  const r = spawnSync('timeout', ['-k', '2', String(seconds), 'sh', '-c', command], opts);
  if (r.error?.code === 'ENOENT') return spawnSync('sh', ['-c', command], { ...opts, timeout: seconds * 1000 });
  return r;
}

export function runJobCheck(cwd, command, env = process.env) {
  const seconds = timeoutSec(env);
  const started = Date.now();
  const r = spawnCheck(command, cwd, seconds, env);
  const elapsed = Date.now() - started;
  const timedOut = r.error?.code === 'ETIMEDOUT' || (r.status === 124 && elapsed >= seconds * 1000 - 250);
  // Redact first, then clip: a cut through a secret would leave a piece shorter than its rule, in plain text.
  let err = typeof r.stderr === 'string' ? r.stderr : '';
  if (r.error && r.error.code !== 'ETIMEDOUT' && r.error.code !== 'ENOBUFS') err = `${err}${err ? '\n' : ''}${r.error.message}`;
  const stdout = clip(redactSecrets(typeof r.stdout === 'string' ? r.stdout : ''));
  const stderr = clip(redactSecrets(err));
  const truncated = stdout.truncated || stderr.truncated || r.error?.code === 'ENOBUFS';
  const exit = timedOut ? 124 : (Number.isInteger(r.status) ? r.status : 1);
  return { command, exit, timedOut, truncated, stdout: stdout.text, stderr: stderr.text };
}

const indent = s => s.replace(/\s*$/, '').split('\n').map(l => `  ${l}`).join('\n');

// The ## Proof body. Output lines are indented so a line the command prints cannot close the section.
export function proofText(p) {
  const lines = [`exit: ${p.exit}`, `command: ${p.command}`];
  if (p.timedOut) lines.push('timed_out: true');
  if (p.truncated) lines.push('truncated: true');
  let s = lines.join('\n');
  if (p.stdout) s += `\n\nstdout:\n${indent(p.stdout)}`;
  if (p.stderr) s += `\n\nstderr:\n${indent(p.stderr)}`;
  return s;
}

// The gate (spec: "Proof"). A check that does not exit 0 stops a non-owner's `job done`. Two failures send the job
// back to its holder to fix; the third goes to the supervisor. A timeout is exit 124, so it fails too.
export const GATE_ROUNDS = 3;
export const gateFailed = p => p.exit !== 0 || p.timedOut;

// Failures so far in the current round of fixes, counted from the job's own history lines: `(gate)` lines since the
// last line that shows the job left its supervisor: the supervisor's answer, a return, or a reopen. An escalation
// does not end the count, so a job moved on without an answer (job edit --status) goes straight back to the supervisor. The count belongs to
// the job, so a new holder carries on from it. The executor name may not hold a colon, so a checkpoint whose text reads `(answer): x` cannot forge a line.
export const GATE_LINE = /^- \d{4}-\d\d-\d\d \d\d:\d\d [^\s:]+ \((gate|answer|returned|reopened)\): /;
// Any history line: the executor who wrote it, and its kind in brackets when it has one (a checkpoint has none).
const HISTORY_LINE = /^- \d{4}-\d\d-\d\d \d\d:\d\d ([^\s:()]+)(?: \(([^():]+)\))?: (.*)$/;
const RELAYED = /^relayed from (\S+): /; // a relay's record of the owner's answer (job answer --relayed-from)
const RESTARTS = ['answer', 'returned', 'reopened'];
// The count restarts on an answer, return or reopen only when someone other than the agent it counts writes it.
// Not the holder now, not anyone who has written on the job since the last restart (`met`; a handoff line names the
// holder who handed it on, so earlier holders are in it), and not a non-owner whose line would be their own reset.
// The owner's restarts always count. Anyone who is refused leaves the count as it is, so a refused restart can
// only make the next failure escalate sooner, never later.
export function gateFailures(body, { isOwner = () => false, holder = null } = {}) {
  let n = 0; let met = new Set();
  for (const l of (body || '').split('\n')) {
    const m = l.match(HISTORY_LINE);
    if (!m) continue;
    const [, who, kind, text] = m;
    if (RESTARTS.includes(kind)) {
      const relayed = RELAYED.exec(text);
      const ownersWords = isOwner(who) || (relayed && isOwner(relayed[1]));
      const counted = !ownersWords && (who === holder || met.has(who));
      if (counted) continue;
      n = 0; met = new Set();
      continue;
    }
    if (kind === 'gate') n++;
    met.add(who);
  }
  return n;
}

export function writeProof(body, text) {
  const block = `## Proof\n\n${text.trim()}\n\n`;
  const re = /^## Proof[ \t]*\n[\s\S]*?(?=^## |(?![\s\S]))/m;
  if (re.test(body)) return body.replace(re, () => block);
  const at = body.search(/^## Checkpoints[ \t]*$/m);
  if (at >= 0) return body.slice(0, at) + block + body.slice(at);
  return body.replace(/\s*$/, '\n\n') + block;
}
