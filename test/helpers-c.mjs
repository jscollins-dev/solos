// Helpers for the guardrail tests: install the hooks in a machine's space checkout and run git as that machine.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks');

export function withHooks(m) {
  m.git('config', 'core.hooksPath', HOOKS);
  return m;
}

// Runs git in the machine's space with its SOLOS environment (unlike m.git), so hooks see the executor.
export function gitAs(m, args, env = {}) {
  const r = spawnSync('git', args, { cwd: m.space, env: { ...m.env, ...env }, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

export function edit(m, rel, fn) {
  const f = path.join(m.space, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, fn(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''));
}
