// Throwaway SOLOS worlds for tests: a bare remote per repo, and any number of "machines",
// each with its own checkout, executor identity and local state. No network, no real GitHub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { git as runGit } from './git.mjs';
import { checkRan } from './check-result.mjs';

export const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'solos.mjs');
const author = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

export function world({ areas = ['development', 'marketing', 'finance'], executors } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-test-'));
  const remotes = path.join(root, 'remotes');
  fs.mkdirSync(remotes);
  const seed = (name, files) => {
    const bare = path.join(remotes, `${name}.git`);
    runGit(['init', '-q', '--bare', '-b', 'main', bare]);
    const tmp = path.join(root, 'seed-' + name);
    runGit(['clone', '-q', bare, tmp], { stdio: 'ignore' });
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      fs.writeFileSync(path.join(tmp, f), typeof c === 'string' ? c : JSON.stringify(c, null, 2) + '\n');
    }
    runGit(['add', '-A'], { cwd: tmp });
    runGit(['commit', '-q', '-m', 'Seed'], { cwd: tmp, env: author });
    runGit(['push', '-q', '-u', 'origin', 'main'], { cwd: tmp, stdio: 'ignore' });
    return bare;
  };
  const spaceRemote = seed('solos-test', {
    'space.json': { name: 'test', title: 'Test space', job_prefix: 'T', core: '0.1.0', format: 1, owner: 'owner', areas, digest_to_model: false },
    'executors.json': { executors: executors || {
      'alpha@m1': { areas: ['*'], tier: 'build', ship: false, max_workers: 2 },
      'beta@m2': { areas: ['*'], tier: 'build', ship: false, max_workers: 2 },
      'gamma@m3': { areas: ['marketing'], tier: 'read', ship: false, max_workers: 1 },
    } },
    'AGENTS.md': '# Test space\n',
  });
  const configRemote = seed('solos-config', { 'freeze.json': { all: null, executors: {} } });

  // A machine: its own checkouts of config and the space, and its own state folder.
  function machine(executor) {
    const m = path.join(root, 'machines', executor.replace(/[^a-z0-9]/gi, '_'));
    fs.mkdirSync(m, { recursive: true });
    const config = path.join(m, 'solos-config'); const space = path.join(m, 'solos-test');
    runGit(['clone', '-q', configRemote, config], { stdio: 'ignore' });
    runGit(['clone', '-q', spaceRemote, space], { stdio: 'ignore' });
    fs.writeFileSync(path.join(config, 'spaces.json'), JSON.stringify({ spaces: [{ name: 'test', repo: spaceRemote, path: space }] }, null, 2));
    for (const d of [config, space]) for (const [k, v] of Object.entries({ 'user.name': executor, 'user.email': `${executor}@test` })) runGit(['config', k, v], { cwd: d });
    const env = { ...process.env, SOLOS_CONFIG: config, SOLOS_EXECUTOR: executor, SOLOS_STATE: path.join(m, 'state'), SOLOS_TODAY: '2026-12-05' };
    delete env.SOLOS_DEBUG;
    const run = (args, opts = {}) => solos(args, { cwd: space, env: { ...env, ...(opts.env || {}) } });
    const runAsync = (args) => solosAsync(args, { cwd: space, env });
    return { executor, dir: m, config, space, env, run, runAsync, git: (...a) => runGit(a, { cwd: space }).trim(), read: f => fs.readFileSync(path.join(space, f), 'utf8') };
  }
  return { root, spaceRemote, configRemote, machine, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

// Runs the CLI with --json and returns { code, json, stdout, stderr }, plus signal and error when the process
// was killed or never started. A `check` that did not run to an answer throws (check-result.mjs).
export function solos(args, { cwd, env }) {
  const a = args.includes('--json') ? args : [...args, '--json'];
  const p = spawnSync(process.execPath, [CLI, ...a], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000, killSignal: 'SIGKILL' });
  const stdout = p.stdout || '';
  return answered(args, { code: p.status, signal: p.signal, error: p.error?.message, stdout, stderr: p.stderr || '', json: safe(stdout) });
}
export function solosAsync(args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, ...args, '--json'], { cwd, env });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', d => stdout += d); p.stderr.on('data', d => stderr += d);
    p.on('close', (code, signal) => { try { resolve(answered(args, { code, signal, stdout, stderr, json: safe(stdout) })); } catch (e) { reject(e); } });
  });
}
const answered = (args, r) => (args[0] === 'check' ? checkRan(r) : r);
const safe = s => { try { return JSON.parse(s.trim().split('\n').pop()); } catch { return null; } };
