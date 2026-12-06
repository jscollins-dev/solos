// Thin git wrapper. All calls are synchronous and run in a given folder.
import { execFileSync } from 'node:child_process';

export function git(cwd, args, { env = {}, allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    if (allowFail) return null;
    const err = new Error(`git ${args.join(' ')} failed: ${(e.stderr || e.message).trim()}`);
    err.stderr = String(e.stderr || '');
    throw err;
  }
}
export const hasUpstream = cwd => git(cwd, ['rev-parse', '--abbrev-ref', '@{u}'], { allowFail: true }) !== null;
export const fetch = cwd => git(cwd, ['fetch', '--quiet'], { allowFail: true }) !== null;
export const ahead = cwd => Number(git(cwd, ['rev-list', '--count', '@{u}..HEAD'], { allowFail: true }) || 0);
export const signingConfigured = cwd => !!git(cwd, ['config', 'user.signingkey'], { allowFail: true });

export function commit(cwd, files, message) {
  git(cwd, ['add', '-A', '--', ...files]);
  const args = ['commit', '--quiet', '-m', message, '--', ...files]; // only these paths, never other staged work
  if (signingConfigured(cwd)) args.splice(1, 0, '-S');
  git(cwd, args, { env: { SOLOS_INTERNAL: '1' } });
}
