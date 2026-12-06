// Test helpers for the lifecycle tests: a stand-in checkpoint commit, and running the CLI without --json.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CLI } from './helpers.mjs';
import { message } from '../cli/lib/events.mjs';

// Appends a checkpoint line to the job and pushes a commit shaped like the checkpoint command's.
export function checkpoint(m, id, text) {
  m.git('pull', '-q', '--rebase');
  const rel = m.git('ls-files', '*/' + id + '-*.md');
  const file = path.join(m.space, rel);
  const body = fs.readFileSync(file, 'utf8').replace(/\s*$/, '');
  fs.writeFileSync(file, `${body}\n- 2026-12-05 10:00 ${m.executor}: ${text}\n`);
  const area = body.match(/^area: (.+)$/m)[1]; const session = body.match(/^claim_session: (.+)$/m)[1];
  m.git('add', rel);
  m.git('commit', '-q', '-m', message('checkpoint', { id, area, space: 'test', executor: m.executor, session }, text));
  m.git('push', '-q');
}

// Runs the CLI as a person would (no --json); returns { code, stdout, stderr }.
export function raw(m, args) {
  try {
    return { code: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { cwd: m.space, env: m.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    return { code: e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
  }
}

export function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
