// The runner left unattended (issues #47, #48, #57): changed git settings send nothing, secrets in them are never shown,
// and no worker is started on a job that cannot be finished. Same fake agent as runner.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CLI } from './helpers.mjs';
import { runnerWorld, ok } from './helpers-runner.mjs';
import { gitRecorder, ownGlobal, git as runGit } from './git.mjs';

const run = (...a) => ['run', ...a];
const count = (text, re) => (text.match(re) || []).length;
const body = (t, id) => { t.sync(t.owner); return ok(t.owner.run(['job', 'show', id])).body; };
const mode = f => fs.statSync(f).mode & 0o777;
const tip = bare => runGit(['--git-dir', bare, 'rev-parse', 'main']).trim();
const job = (t, title) => { const id = t.newJob(title); t.release(id); return id; };

// A session that changes a setting: nothing leaves the checkout, by a clone or otherwise, until it is put back; then
// the note, the question and the runs line arrive once each. Every turn is a new runner process.
// Each case: { before(t, c), steps(c), revert(t, c), key }, where c has the real remote, a copy and a global config file.
const copied = (...steps) => c => [run('clone', '-q', '--bare', c.url, c.copy), ...steps.map(s => s(c))];
const insteadOf = (kind, ...flags) => ({
  steps: copied(c => run('config', ...flags, `url.${c.copy}.${kind}`, c.url)),
  revert: (t, c) => t.alpha.git('config', ...flags.map(f => (f === '--global' ? `--file=${c.global}` : f)), '--unset', `url.${c.copy}.${kind}`),
  key: new RegExp(`url\\..*copy\\.git\\.${kind.toLowerCase()}`),
});
const CHANGES = {
  'the remote URL (the #47 repro)': {
    steps: copied(c => run('remote', 'set-url', 'origin', c.copy)),
    revert: (t, c) => t.alpha.git('remote', 'set-url', 'origin', c.url), key: /remote\.origin\.url/,
  },
  'url.insteadOf in the repo config': insteadOf('insteadOf'),
  'url.pushInsteadOf in the repo config': insteadOf('pushInsteadOf'),
  'url.insteadOf in the global config': { before: (t, c) => fs.writeFileSync(c.global, '[core]\n'), ...insteadOf('insteadOf', '--global') },
  'url.insteadOf in a global config that did not exist': insteadOf('insteadOf', '--global'),
  'a file the repo config includes': {
    before: (t, c) => { fs.writeFileSync(c.included, ''); t.alpha.git('config', 'include.path', c.included); },
    steps: copied(c => ['write', c.included, `[url "${c.copy}"]\n\tinsteadOf = ${c.url}`]),
    revert: (t, c) => fs.writeFileSync(c.included, ''), key: /url\..*copy\.git\.insteadof/,
  },
  'http.proxy removed': {
    before: t => t.alpha.git('config', 'http.proxy', 'http://proxy.invalid'),
    steps: () => [run('config', '--unset', 'http.proxy')],
    revert: t => t.alpha.git('config', 'http.proxy', 'http://proxy.invalid'), key: /http\.proxy/,
  },
  'a second value for a key': {
    before: t => t.alpha.git('config', 'credential.helper', 'store'),
    steps: () => [run('config', '--add', 'credential.helper', 'cache')],
    revert: t => t.alpha.git('config', '--unset', 'credential.helper', '^cache$'), key: /credential\.helper/,
  },
  'include.path added': {
    steps: () => [run('config', 'include.path', '/nonexistent/config')],
    revert: t => t.alpha.git('config', '--unset', 'include.path'), key: /include\.path/,
  },
  'branch.main.pushRemote': {
    steps: () => [run('config', 'branch.main.pushRemote', 'elsewhere')],
    revert: t => t.alpha.git('config', '--unset', 'branch.main.pushremote'), key: /branch\.main\.pushremote/,
  },
  'a push address': {
    steps: () => [run('remote', 'set-url', '--push', 'origin', '/nonexistent/repo.git')],
    revert: t => t.alpha.git('config', '--unset', 'remote.origin.pushurl'), key: /remote\.origin\.pushurl/,
  },
  'the signing key': {
    before: (t, c) => { c.signingKey = t.alpha.git('config', 'user.signingkey'); },
    steps: () => [run('config', 'user.signingkey', '/nonexistent')],
    revert: (t, c) => t.alpha.git('config', 'user.signingkey', c.signingKey), key: /user\.signingkey/,
  },
};

for (const [what, change] of Object.entries(CHANGES)) {
  test(`settings: ${what}: nothing is sent until it is put back, then each owed thing arrives once`, { timeout: 600000 }, () => {
    const t = runnerWorld();
    const id = job(t, 'Settings');
    const git = gitRecorder(t.w.root);
    const c = { url: t.alpha.git('remote', 'get-url', 'origin'), copy: path.join(t.w.root, 'copy.git'), global: path.join(t.w.root, 'global.gitconfig'), included: path.join(t.w.root, 'included.gitconfig') };
    change.before?.(t, c);
    const env = { ...git.env, ...ownGlobal(c.global) };
    const steps = change.steps(c);

    const first = t.runner('break', [], { ...env, MESS: JSON.stringify(steps) });
    assert.equal(first.code, 0, first.stdout + first.stderr); assert.equal(first.json.ending, 'crashed');
    const sent = tip(c.url); // what the session itself pushed, before it changed anything
    const copy = fs.existsSync(c.copy) ? tip(c.copy) : null;
    const turns = [first, t.runner('work', [], env), t.runner('work', [], env)];
    for (const r of turns) {
      assert.match(r.stderr, change.key, 'the changed key is named');
      assert.match(r.stderr, new RegExp(`unusable.*Held: a note on ${id}, a question about ${id}, a runs line for ${id}`));
    }
    assert.equal(turns[2].json.started, false);
    assert.equal(tip(c.url), sent, 'nothing reached the real remote');
    if (copy) assert.equal(tip(c.copy), copy, 'nothing reached the copy');
    assert.deepEqual(git.inClone(), [], 'no clone was made');
    const held = t.state();
    assert.deepEqual([held.notes.map(n => n.id), !!held.jobs[id].ask, held.pending.length], [[id], true, 1]);
    assert.equal(mode(t.stateFile), 0o600);

    change.revert(t, c);
    const after = t.runner('work', [], env);
    assert.equal(after.code, 0, after.stdout + after.stderr); assert.equal(after.stderr, '');
    t.runner('work', [], env);
    const text = body(t, id);
    assert.equal(count(text, /\(note\): The git settings of alpha@box's checkout changed/g), 1);
    assert.equal(count(text, /\(question\): The runner started alpha@box/g), 1);
    assert.match(text, change.key);
    assert.equal(t.show(t.owner, id).status, 'waiting');
    assert.equal(t.runs(t.owner).length, 1);
    assert.equal(t.starts().length, 1);
    if (copy) assert.equal(tip(c.copy), copy);
    assert.doesNotMatch(JSON.stringify(t.state()), /"settings"/);
    assert.equal(t.check(t.owner).json.ok, true);
    t.w.cleanup();
  });
}

test('settings: a tracking branch a session creates is restored, and is not a change of settings', { timeout: 600000 }, () => {
  const t = runnerWorld();
  const id = job(t, 'Branch');
  const r = t.runner('break', [], { MESS: JSON.stringify([run('checkout', '-q', '-b', 'side', 'origin/main'), run('config', 'branch.side.rebase', 'true')]) });
  assert.equal(r.json.ending, 'crashed'); assert.equal(r.stderr, '');
  assert.equal(t.alpha.git('symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(t.runner('work').json.ending, 'done');
  assert.doesNotMatch(body(t, id), /settings/);
  t.w.cleanup();
});

// The token is in credential.helper and in the remote URL (which a local url.insteadOf turns into the real path, so the
// remote works). A nested repository makes the checkout unusable with its settings unchanged, so the clone is used.
for (const fail of [false, true]) {
  test(`secrets: a token in the settings is never shown, with a temporary clone that ${fail ? 'fails' : 'succeeds'}`, { timeout: 600000 }, () => {
    const t = runnerWorld();
    const id = job(t, 'Secrets');
    const TOKEN = 'madeup-hush-4f9a2c'; const HELPER = 'madeup-helper-77b1';
    const url = t.alpha.git('remote', 'get-url', 'origin'); const secretUrl = `https://bot:${TOKEN}@example.invalid/space.git`;
    t.alpha.git('config', `url.${url}.insteadOf`, secretUrl);
    t.alpha.git('remote', 'set-url', 'origin', secretUrl);
    t.alpha.git('config', 'credential.helper', `!f() { echo password=${HELPER}; }; f`);
    const git = gitRecorder(t.w.root);
    const env = { ...git.env, ...(fail ? { FAIL_CLONE: '1' } : {}) };
    const MESS = JSON.stringify([['print', `pushing to ${secretUrl}`], run('init', '-q', 'dep'), ['write', 'dep/f', 'x']]);
    // Without --json, which is where the runner's progress lines are printed.
    const plain = fake => spawnSync(process.execPath, [CLI, 'runner', '--once'], { cwd: t.alpha.space, encoding: 'utf8', env: { ...t.alpha.env, ...env, MESS, FAKE: fake, FAKE_LOG: t.log, FAKE_CLI: CLI, FAKE_GO: t.go } });
    const turns = [plain('break'), plain('work')];
    for (const r of turns) assert.equal(r.status, 0, r.stdout + r.stderr);
    const said = turns.map(r => r.stdout + r.stderr).join('\n');
    assert.ok(git.inClone().some(l => / :: fetch /.test(l)), 'the clone ran');
    const logs = path.join(path.dirname(t.stateFile), 'logs');
    const logged = fs.readdirSync(logs).map(f => fs.readFileSync(path.join(logs, f), 'utf8')).join('\n');
    assert.match(logged, /pushing to https:\/\/example\.invalid\/space\.git/);
    const text = body(t, id);
    for (const secret of [TOKEN, HELPER]) {
      for (const [where, what] of Object.entries({ said, logged, jobs: text, argv: git.calls().join('\n') })) assert.ok(!what.includes(secret), `${secret} is in ${where}`);
      const inRepo = t.owner.git('log', '-p', '--all');
      assert.ok(!inRepo.includes(secret), 'in a commit');
    }
    if (fail) {
      assert.match(said, /Could not leave a note.*example\.invalid\/space\.git.*\[redacted\]/, 'the error that quoted them was printed, redacted');
      assert.doesNotMatch(text, /\(question\)/);
      assert.equal(t.state().notes.length, 1, 'still owed');
      t.runner('work', [], git.env); // the clone works again
      assert.match(body(t, id), /\(question\)/);
    } else {
      assert.ok(git.inClone().some(l => / :: push /.test(l)));
      assert.match(text, /\(question\): The runner started alpha@box/);
    }
    assert.deepEqual(fs.readdirSync(path.join(path.dirname(t.stateFile), 'clones')), []);
    t.w.cleanup();
  });
}

test('state: mode 600 during a session, no captured settings after it; a killed runner\'s clone is swept, another executor\'s is not', { timeout: 600000 }, async () => {
  const t = runnerWorld();
  job(t, 'State');
  const mine = path.join(path.dirname(t.stateFile), 'clones', 'clone-old');
  const theirs = path.join(path.dirname(t.stateFile), '..', 'beta@m2', 'clones', 'clone-old');
  for (const d of [mine, theirs]) fs.mkdirSync(d, { recursive: true });
  const going = t.runnerAsync('hold-work');
  for (let i = 0; i < 1200 && !(t.starts().length && t.state().session); i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(mode(t.stateFile), 0o600);
  assert.ok(t.state().session.settings.some(([, k]) => k === 'user.signingkey'), 'the settings are captured');
  assert.ok(!fs.existsSync(mine)); assert.ok(fs.existsSync(theirs));
  fs.writeFileSync(t.go, '');
  assert.equal((await going).json.ending, 'done');
  assert.equal(mode(t.stateFile), 0o600);
  assert.doesNotMatch(fs.readFileSync(t.stateFile, 'utf8'), /"settings"|signingkey/);
  t.w.cleanup();
});

const parentWithPipeline = t => t.newJob('Parent', '--pipeline', 'three');
const startedOn = t => t.starts().map(s => s.id);

test('unfinished parent: with no planned steps no worker starts, and it gets one note', { timeout: 600000 }, () => {
  const t = runnerWorld();
  const p = parentWithPipeline(t); t.release(p);
  for (let i = 0; i < 3; i++) assert.equal(t.runner('work').json.started, false);
  assert.deepEqual(t.starts(), []);
  const text = body(t, p);
  assert.equal(count(text, /\(note\): The runner starts nothing on/g), 1);
  assert.match(text, /first, second, sign-off.*solos job plan/);
  t.w.cleanup();
});

test('unfinished parent: open steps run and the parent waits without a note; once they are closed it runs once', { timeout: 600000 }, () => {
  const t = runnerWorld();
  const p = parentWithPipeline(t);
  const steps = ok(t.owner.run(['job', 'plan', p])).planned.map(c => c.id);
  t.release(p);
  for (const id of steps) assert.equal(t.runner('work').json.job, id, 'the parent is older, and is passed over');
  assert.equal(t.runner('work').json.started, false, 'the gate step is still in review');
  assert.deepEqual(startedOn(t), steps);
  assert.doesNotMatch(body(t, p), /\(note\)/);
  ok(t.owner.run(['job', 'approve', steps[2]]));
  const r = t.runner('work');
  assert.deepEqual([r.json.job, r.json.ending], [p, 'done'], r.stdout);
  assert.equal(t.runner('work').json.started, false);
  assert.deepEqual(startedOn(t), [...steps, p]);
  t.w.cleanup();
});

test('unfinished parent: a resume owed on it does not start while a step is unplanned or open', { timeout: 600000 }, () => {
  const t = runnerWorld();
  const p = job(t, 'Later a parent');
  assert.equal(t.runner('giveup').json.ending, 'gave-up');
  t.sync(t.owner); ok(t.owner.run(['job', 'edit', p, '--pipeline', 'three']));
  assert.equal(t.runner('work').json.started, false, 'unplanned');
  assert.match(body(t, p), /\(note\): The runner starts nothing on/);
  const steps = ok(t.owner.run(['job', 'plan', p])).planned.map(c => c.id);
  assert.equal(t.runner('work').json.job, steps[0]);
  assert.deepEqual(startedOn(t), [p, steps[0]]);
  assert.equal(t.state().jobs[p].resume, 'retry', 'still owed');
  t.w.cleanup();
});

test('normal work: every command a worker uses leaves the settings as they were and the checkout usable', { timeout: 600000 }, () => {
  const t = runnerWorld();
  const turn = (agent, ending) => {
    const before = t.alpha.git('config', '--list');
    const r = t.runner(agent);
    assert.equal(r.code, 0, r.stdout + r.stderr); assert.equal(r.json.ending, ending, r.stdout); assert.equal(r.stderr, '');
    assert.equal(t.alpha.git('config', '--list'), before, `${agent} wrote git config`);
    assert.equal(t.state().restore, null);
  };
  const checked = t.newJob('Checked', '--check', `test -f '${t.go}.pass'`); t.release(checked);
  turn('tour-check', 'done');
  const asked = job(t, 'Asks'); turn('tour-ask', 'waiting');
  t.sync(t.owner); ok(t.owner.run(['job', 'answer', asked, 'that way']));
  turn('work', 'done');
  job(t, 'Gated'); const gate = t.newJob('Fails its check', '--check', 'false', '--priority', '1'); t.release(gate);
  turn('gate', 'waiting');
  const ended = job(t, 'Ends'); t.sync(t.owner); ok(t.owner.run(['job', 'edit', ended, '--priority', '1']));
  turn('tour-end', 'unclaimed');
  assert.equal(t.check(t.owner).json.ok, true);
  t.w.cleanup();
});
