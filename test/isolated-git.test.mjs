// "Isolated git" is defined once, as checks/isolated-git.sh (bash, for demo/race.sh) and checks/isolated-git.mjs (Node, for
// test/git.mjs). This runs real git under every way config gets in, one at a time and all together, and requires:
//   1. unisolated git sees the hostile config (the canary: otherwise nothing below proves anything)
//   2. the .sh and the .mjs each shut it out, for both configs they support
//   3. the environments the two produce are the same
//   4. test/git.mjs, which is what the suite runs git through, is isolated from each route too
// This file is the one place that runs git under hostile config on purpose, so it is the one test file that may call git
// directly, on a line that says so (checks/rules.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolatedEnv, writeConfig } from '../checks/isolated-git.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const shFile = path.join(root, 'checks', 'isolated-git.sh');
const gitHelper = pathToFileURL(path.join(root, 'test', 'git.mjs')).href;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-iso-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = name => { const d = path.join(tmp, `${name}-${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };

// One hostile config, with a value that makes any git command that reads it die (core.abbrev) and the signing that
// failed the suite on a developer's machine. The same settings, in every route.
const hostile = [['core.abbrev', 'banana'], ['commit.gpgsign', 'true'], ['gpg.program', 'false']];
const hostileText = '[core]\n\tabbrev = banana\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n';
const hostileFile = path.join(fresh('hostile'), 'config');
fs.writeFileSync(hostileFile, hostileText);
const emptyHome = fresh('home');
const homeWithConfig = fresh('home-config');
fs.writeFileSync(path.join(homeWithConfig, '.gitconfig'), hostileText);
const xdg = fresh('xdg');
fs.mkdirSync(`${xdg}/git`);
fs.writeFileSync(`${xdg}/git/config`, hostileText);
const countVars = Object.fromEntries([['GIT_CONFIG_COUNT', String(hostile.length)], ...hostile.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])]);
const params = hostile.map(([k, v]) => `'${k}'='${v}'`).join(' ');

// Each route alone: what a machine does to put config in front of git.
const routes = {
  home: { HOME: homeWithConfig },
  xdg: { XDG_CONFIG_HOME: xdg },
  system: { GIT_CONFIG_SYSTEM: hostileFile },
  global: { GIT_CONFIG_GLOBAL: hostileFile },
  legacy: { GIT_CONFIG: hostileFile },
  count: countVars,
  params: { GIT_CONFIG_PARAMETERS: params },
};
const stray = { GIT_CONFIG_KEY_7: 'core.abbrev', GIT_CONFIG_VALUE_7: 'banana' }; // no COUNT: git ignores it, but it must not survive
const everything = Object.assign({}, ...Object.values(routes), { HOME: homeWithConfig }, stray);

// A process environment with no git config in it at all, from which a route is added. Not the ambient one: the machine
// running this may itself be hostile (that is the point), and a route must be alone to prove anything.
function base(extra) {
  const env = {};
  for (const k of ['PATH', 'TMPDIR', 'LANG', 'SystemRoot']) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, HOME: emptyHome, ...extra };
}

// The single place this file runs git. Always in an empty folder that is no repository.
const cwd = fresh('cwd');
function rawGit(args, env, dir = cwd) {
  return spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' }); // git-config: hostile on purpose
}
const list = env => rawGit(['config', '--list'], env);
const seen = env => rawGit(['config', '--get-regexp', '^(core\\.abbrev|commit\\.gpgsign|gpg\\.program)$'], env).stdout;

// The environment a bash shell that sourced the .sh passes on. The shell is not asked to print it (env -0 is not on
// every machine): it starts node, which does.
function shellEnv(env, dir, mode) {
  const r = spawnSync('bash', ['-c', '. "$1" "$2" "$3" && "$4" -p "JSON.stringify(process.env)"', '_', shFile, dir, mode, process.execPath], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function nodeEnv(env, dir, useConfigOnly) {
  return isolatedEnv(env, writeConfig(dir, { useConfigOnly }));
}

const modes = [
  { mode: 'empty', useConfigOnly: false, expected: '' },
  { mode: 'user-config-only', useConfigOnly: true, expected: 'user.useconfigonly=true\n' },
];
const gitVars = env => Object.fromEntries(Object.entries(env).filter(([k]) => /^GIT_/.test(k)).sort(([a], [b]) => a.localeCompare(b)));

// Each file gets a folder of its own, so neither can read the config file the other wrote. Requires the two config files
// to hold the same text, and the two environments to match once each folder is written as <dir>.
function both(env, mode, useConfigOnly) {
  const shDir = fresh('iso-sh');
  const jsDir = fresh('iso-js');
  const sh = shellEnv(env, shDir, mode);
  const js = nodeEnv(env, jsDir, useConfigOnly);
  const shConfig = path.join(shDir, 'gitconfig');
  assert.ok(fs.existsSync(shConfig), 'checks/isolated-git.sh wrote no gitconfig');
  assert.equal(fs.readFileSync(shConfig, 'utf8'), fs.readFileSync(path.join(jsDir, 'gitconfig'), 'utf8'), 'the .sh and the .mjs write different config files');
  const norm = (e, dir) => Object.fromEntries(Object.entries(gitVars(e)).map(([k, v]) => [k, v.split(dir).join('<dir>')]));
  assert.deepEqual(norm(sh, shDir), norm(js, jsDir), 'the .sh and the .mjs produce different environments');
  return { sh, js };
}

for (const [name, extra] of Object.entries({ ...routes, all: everything })) {
  test(`${name}: unisolated git sees the hostile config`, () => {
    const env = base(extra);
    assert.match(seen(env), /core\.abbrev banana/, 'the hostile value is not visible, so this route proves nothing');
    // Every route but GIT_CONFIG, which only `git config` reads, also makes plain git die on the poison value.
    if (name !== 'legacy') assert.notEqual(rawGit(['init', '-q', fresh('canary')], env).status, 0);
  });

  for (const { mode, useConfigOnly, expected } of modes) {
    test(`${name}: the .sh and the .mjs shut it out (${mode}), and agree`, () => {
      const { sh, js } = both(base(extra), mode, useConfigOnly);
      for (const [who, e] of [['checks/isolated-git.sh', sh], ['checks/isolated-git.mjs', js]]) {
        const l = list(e);
        assert.equal(l.status, 0, `${who}: ${l.stderr}`);
        assert.equal(l.stdout, expected, `${who} left config in front of git`);
        assert.equal(seen(e), '', `${who} left a hostile value visible`);
        assert.equal(rawGit(['init', '-q', fresh('after')], e).status, 0, `${who} left git unable to run`);
      }
    });
  }
}

test('a stray GIT_CONFIG_KEY_n with no COUNT does not survive either file', () => {
  const env = base(stray);
  assert.deepEqual(Object.keys(gitVars(env)).sort(), ['GIT_CONFIG_KEY_7', 'GIT_CONFIG_VALUE_7']);
  const { sh, js } = both(env, 'empty', false);
  assert.deepEqual(Object.keys(gitVars(sh)).sort(), Object.keys(gitVars(js)).sort());
  assert.deepEqual(Object.keys(gitVars(js)).sort(), ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM']);
});

test('identity variables are not config: both files leave them as they were', () => {
  const env = base({ GIT_AUTHOR_NAME: 'a', GIT_COMMITTER_EMAIL: 'c@example.com', EMAIL: 'e@example.com' });
  const { sh, js } = both(env, 'empty', false);
  for (const e of [sh, js]) assert.deepEqual([e.GIT_AUTHOR_NAME, e.GIT_COMMITTER_EMAIL, e.EMAIL], ['a', 'c@example.com', 'e@example.com']);
});

test('the .sh refuses a call that does not say which config, instead of reading the caller\'s own arguments', () => {
  for (const args of [[], ['x'], [tmp], [tmp, 'weird'], [path.join(tmp, 'missing'), 'empty'], [tmp, 'empty', 'extra']]) {
    const r = spawnSync('bash', ['-c', '. "$@"', '_', shFile, ...args], { env: base({}), encoding: 'utf8' });
    assert.equal(r.status, 2, `${JSON.stringify(args)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /isolated-git\.sh: /);
  }
});

// test/git.mjs is what the suite runs git through, and what solos itself inherits (it spawns git with the test's environment).
// Run it in a child process under each route, as `npm test` would be, and look at what it does and what it leaves in process.env.
const child = `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { git, gitSpawn } = await import(${JSON.stringify(gitHelper)});
const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-iso-child-'));
process.on('exit', () => fs.rmSync(empty, { recursive: true, force: true }));
const out = { list: git(['config', '--list'], { cwd: empty }), env: Object.keys(process.env).filter(k => k.startsWith('GIT_CONFIG')).sort() };
const repo = path.join(empty, 'repo');
git(['init', '-q', repo]);
const noAuthor = { GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined, EMAIL: undefined };
const bare = gitSpawn(['commit', '--allow-empty', '-q', '-m', 'x'], { cwd: repo, env: noAuthor });
const named = gitSpawn(['commit', '--allow-empty', '-q', '-m', 'x'], { cwd: repo, env: { ...noAuthor, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' } });
const added = git(['config', '--get', 'commit.gpgsign'], { cwd: repo, env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true' } }).trim();
const pointed = git(['config', '--list'], { cwd: empty, env: { GIT_CONFIG_GLOBAL: ${JSON.stringify(hostileFile)} } });
process.stdout.write(JSON.stringify({ ...out, bare: bare.status, bareErr: bare.stderr, named: named.status, added, pointed }));
`;
for (const [name, extra] of Object.entries({ none: {}, ...routes, all: everything })) {
  test(`test/git.mjs under ${name}: isolated, no identity of its own, explicit author and added config still work`, () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { env: base(extra), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.list, 'user.useconfigonly=true\n', 'test/git.mjs lets config through');
    assert.deepEqual(o.env, ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM'], 'process.env still carries config for the solos it spawns');
    assert.notEqual(o.bare, 0, 'a commit with no author must fail, not get an identity from somewhere');
    assert.match(o.bareErr, /Author identity unknown|unable to auto-detect|empty ident name/);
    assert.equal(o.named, 0, 'a commit that passes its author must work');
    assert.equal(o.added, 'true', 'config a test adds through its own env must reach git');
    assert.equal(o.pointed, 'user.useconfigonly=true\n', 'a call cannot point git back at another config file');
  });
}
