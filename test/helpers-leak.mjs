// A throwaway world for the leak check: a config folder with leak-check.txt and public.json, a "public" and a
// "private" bare remote, and a working repo with the SOLOS hooks installed. Every string here is made up.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { HOOKS } from './helpers-c.mjs';

export const PERSON = { GIT_AUTHOR_NAME: 'Tess Tester', GIT_AUTHOR_EMAIL: 'tess@example.invalid', GIT_COMMITTER_NAME: 'Tess Tester', GIT_COMMITTER_EMAIL: 'tess@example.invalid' };

export function leakWorld({ terms = [], allowed = [], hooks = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-leak-'));
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const bare = name => { const b = path.join(root, 'remotes', `${name}.git`); execFileSync('git', ['init', '-q', '--bare', '-b', 'main', b]); return b; };
  const publicRemote = bare('open'); const privateRemote = bare('closed');
  const work = path.join(root, 'work');
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  execFileSync('git', ['remote', 'add', 'public', publicRemote], { cwd: work });
  execFileSync('git', ['remote', 'add', 'private', privateRemote], { cwd: work });
  if (hooks) execFileSync('git', ['config', 'core.hooksPath', HOOKS], { cwd: work });

  const config = path.join(root, 'config');
  execFileSync('git', ['init', '-q', '-b', 'main', config]);
  fs.writeFileSync(path.join(config, 'leak-check.txt'), ['# made-up strings for tests', '', ...terms].join('\n') + '\n');
  fs.writeFileSync(path.join(config, 'public.json'), JSON.stringify({ repos: [{ url: publicRemote, path: work }], allowed_emails: allowed }, null, 2));

  const env = { ...process.env, HOME: home, SOLOS_CONFIG: config, ...PERSON };
  delete env.SOLOS_EXECUTOR; delete env.SOLOS_INTERNAL;
  const git = (args, extra = {}) => {
    const r = spawnSync('git', args, { cwd: work, env: { ...env, ...extra }, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  // Writes files and commits them; extra env sets a different author for this commit.
  const commit = (files, message = 'Add files', extra = {}) => {
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
      fs.writeFileSync(path.join(work, f), c);
    }
    const a = git(['add', '-A']); if (a.code) throw new Error(a.stderr);
    const r = git(['commit', '-q', '-m', message], extra); if (r.code) throw new Error(r.stderr);
  };
  return { root, home, config, work, publicRemote, privateRemote, env, git, commit, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
