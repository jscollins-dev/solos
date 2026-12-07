// A job's `check` is one shell command. `job done` runs it and stores the output on the job (spec: "Proof").
// The command is the job author's. Bounds: the space checkout as cwd, no stdin, a time limit, and the saved
// text redacted and cut short. `timeout` kills the process group, so a child of `sh -c` does not outlive the limit.
import { spawnSync } from 'node:child_process';
import { usage } from './errors.mjs';
import { redactSecrets } from './secrets.mjs';

export const CHECK_ENV = 'SOLOS_JOB_CHECK';
export const DEFAULT_TIMEOUT_SEC = 120;
const MAX_OUTPUT = 32_000;
const MAX_BUFFER = 64 * 1024;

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
  let stdout = clip(r.stdout);
  let stderr = clip(r.stderr);
  if (r.error && r.error.code !== 'ETIMEDOUT' && r.error.code !== 'ENOBUFS')
    stderr = clip(`${stderr.text}${stderr.text ? '\n' : ''}${r.error.message}`);
  const truncated = stdout.truncated || stderr.truncated || r.error?.code === 'ENOBUFS';
  const exit = timedOut ? 124 : (Number.isInteger(r.status) ? r.status : 1);
  return {
    command, exit, timedOut, truncated,
    stdout: redactSecrets(stdout.text), stderr: redactSecrets(stderr.text),
  };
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

export function writeProof(body, text) {
  const block = `## Proof\n\n${text.trim()}\n\n`;
  const re = /^## Proof[ \t]*\n[\s\S]*?(?=^## |(?![\s\S]))/m;
  if (re.test(body)) return body.replace(re, () => block);
  const at = body.search(/^## Checkpoints[ \t]*$/m);
  if (at >= 0) return body.slice(0, at) + block + body.slice(at);
  return body.replace(/\s*$/, '\n\n') + block;
}
