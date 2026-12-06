import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world, solos } from './helpers.mjs';

test('setup links config, clones missing spaces, installs hooks; doctor reports', () => {
  const w = world();
  const fakeHome = path.join(w.root, 'userhome'); fs.mkdirSync(fakeHome);
  const base = path.join(w.root, 'fresh');
  const homeCheckout = path.join(base, 'solos-config');
  execFileSync('git', ['clone', '-q', w.configRemote, homeCheckout]);
  fs.writeFileSync(path.join(homeCheckout, 'spaces.json'), JSON.stringify({ spaces: [{ name: 'test', repo: w.spaceRemote, path: path.join(base, 'solos-test') }] }));
  const env = { ...process.env, HOME: fakeHome, SOLOS_STATE: path.join(w.root, 'st') };
  delete env.SOLOS_CONFIG; delete env.SOLOS_EXECUTOR;
  const r = solos(['setup', '--config', homeCheckout, '--executor', 'alpha@m1'], { cwd: w.root, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(path.join(fakeHome, '.config/solos/executor'), 'utf8').trim(), 'alpha@m1');
  assert.ok(fs.existsSync(path.join(base, 'solos-test', 'space.json')));
  const hp = execFileSync('git', ['config', 'core.hooksPath'], { cwd: path.join(base, 'solos-test'), encoding: 'utf8' }).trim();
  assert.match(hp, /hooks$/);
  const d = solos(['doctor'], { cwd: w.root, env });
  const levels = Object.fromEntries(d.json ? (d.json.checks || []).map(c => [c.what, c.level]) : []);
  assert.equal(levels['space test: hooks'], 'ok', d.stdout);
  assert.equal(levels['space test: alpha@m1 listed in executors.json'], 'ok', d.stdout);
  w.cleanup();
});

test('setup without a config refuses with a fix', () => {
  const w = world();
  const fakeHome = path.join(w.root, 'userhome'); fs.mkdirSync(fakeHome);
  const env = { ...process.env, HOME: fakeHome }; delete env.SOLOS_CONFIG;
  const r = solos(['setup'], { cwd: w.root, env });
  assert.equal(r.code, 2); assert.match(r.json.fix, /--config/);
  w.cleanup();
});

test('setup skips spaces that do not list this executor, and keeps going when a clone fails', () => {
  const w = world();
  const fakeHome = path.join(w.root, 'userhome2'); fs.mkdirSync(fakeHome);
  const base = path.join(w.root, 'fresh2'); const cfg = path.join(base, 'config');
  execFileSync('git', ['clone', '-q', w.configRemote, cfg]);
  fs.writeFileSync(path.join(cfg, 'spaces.json'), JSON.stringify({ spaces: [
    { name: 'test', repo: w.spaceRemote, path: path.join(base, 'test'), executors: ['alpha'] },
    { name: 'private', repo: w.spaceRemote, path: path.join(base, 'private'), executors: ['owner'] },
    { name: 'gone', repo: path.join(w.root, 'missing.git'), path: path.join(base, 'gone') },
  ] }));
  const env = { ...process.env, HOME: fakeHome, SOLOS_STATE: path.join(w.root, 'st2') }; delete env.SOLOS_CONFIG; delete env.SOLOS_EXECUTOR;
  const r = solos(['setup', '--config', cfg, '--executor', 'alpha@m1'], { cwd: w.root, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(base, 'test', 'space.json')));
  assert.ok(!fs.existsSync(path.join(base, 'private')), 'a space not listing the executor is never cloned');
  const d = solos(['doctor'], { cwd: w.root, env: { ...env, SOLOS_CONFIG: cfg, SOLOS_EXECUTOR: 'alpha@m1' } });
  const priv = JSON.parse(d.stdout).checks.filter(c => c.what.startsWith('space private'));
  assert.deepEqual(priv.map(c => [c.level, c.what]), [['ok', 'space private: not for alpha@m1']]);
  w.cleanup();
});
