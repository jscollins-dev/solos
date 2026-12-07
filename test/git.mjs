// Git for a test that is setting up a repo of its own. Throwaway spaces still go through test/helpers.mjs.
import { execFileSync, spawnSync } from 'node:child_process';

export function git(cwd, args, env) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: env ? { ...process.env, ...env } : process.env,
  }).trim();
}

// A git command that is allowed to fail: { code, stdout, stderr }.
export function gitResult(cwd, args, env) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
