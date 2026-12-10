// A test world for the runner: an owner and executors who sign their commits, and a fake agent as alpha's headless
// launch entry. The fake agent reads what to do from FAKE (a comma list, one word per start: the last repeats) and logs
// every start it makes to FAKE_LOG, so a test counts starts from the agent's side, not the runner's.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world, CLI } from './helpers.mjs';
import { checkResult } from './check-result.mjs';
import { gitAs, edit } from './helpers-c.mjs';

export const ok = (r, msg = '') => { if (r.code !== 0) throw new Error(`${msg} exit ${r.code}: ${r.stdout}${r.stderr || ''}`); return r.json; };

const FAKE = `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const prompt = process.argv.at(-1) || '';
const m = prompt.match(/job [^/]+\\/(\\w+)\\. Run \\\`solos (start|resume) /);
const [id, verb] = m ? [m[1], m[2]] : [null, null];
const log = process.env.FAKE_LOG;
const starts = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').filter(Boolean).length : 0;
const plan = (process.env.FAKE || 'work').split(',');
const mode = plan[Math.min(starts, plan.length - 1)];
fs.appendFileSync(log, JSON.stringify({ id, verb, mode, prompt }) + '\\n');
const solos = (...a) => spawnSync(process.execPath, [process.env.FAKE_CLI, ...a, '--json'], { encoding: 'utf8' });
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitFor = f => { for (let i = 0; i < 600 && !fs.existsSync(f); i++) sleep(50); };
const take = () => { const r = solos(verb, id); if (r.status !== 0) process.exit(9); };
const finish = () => { solos('checkpoint', id, 'did the work'); return solos('job', 'done', id, 'finished'); };
const git = (...a) => spawnSync('git', a, { encoding: 'utf8' });
const jobFile = () => git('ls-files', '*/' + id + '-*.md').stdout.trim();
// MESS is a list of steps: ['run', ...git arguments], ['write', file, line] (appended), ['overwrite', file, line]
// (replaces what is there), ['hide', file] (made unreadable), ['move', from, to], ['made'] (records HEAD in MADE) and
// ['wait'] (until the test writes FAKE_GO). '$F' is the job file and '$ID' the job.
const mess = () => {
  for (const [op, ...rest] of JSON.parse(process.env.MESS)) {
    const a = rest.map(x => x.replace('$ID', id)).map(x => (x === '$F' ? jobFile() : x));
    if (op === 'run') git(...a);
    else if (op === 'write') fs.appendFileSync(a[0], a[1] + '\\n');
    else if (op === 'overwrite') fs.writeFileSync(a[0], a[1] + '\\n');
    else if (op === 'hide') fs.chmodSync(a[0], 0);
    else if (op === 'move') fs.renameSync(a[0], a[1]);
    else if (op === 'wait') { fs.writeFileSync(process.env.FAKE_GO + '.waiting', ''); waitFor(process.env.FAKE_GO); }
    else if (op === 'print') console.log(a[0]);
    else if (op === 'made') fs.appendFileSync(process.env.MADE, git('rev-parse', 'HEAD').stdout);
    else process.exit(3);
  }
};
const report = '{"usage\":{"input_tokens":1200,"output_tokens":340},"total_cost_usd":0.25,"model":"fake"}';
switch (mode) {
  case 'work': take(); finish(); break;
  case 'report': take(); finish(); console.log('working...'); console.log(report); break;
  case 'garbage': take(); finish(); console.log('{"usage": {"input_tokens": oops'); break;
  case 'crash': take(); process.exit(1);
  case 'giveup': take(); process.exit(0);
  case 'noclaim': process.exit(1);
  case 'sleep': take(); sleep(60000); break;
  case 'slowclaim': sleep(1500); take(); finish(); break;
  case 'limit': console.log('Claude usage limit reached|1767225600'); process.exit(1);
  case 'limit-claimed': take(); console.log('Claude usage limit reached|1767225600'); process.exit(1);
  case 'quote': take(); console.log('The docs say: "Claude usage limit reached" is printed when out of usage.'); for (let i = 0; i < 30; i++) console.log('step ' + i); finish(); break;
  case 'gate': take(); solos('checkpoint', id, 'tried'); for (let i = 0; i < 3; i++) solos('job', 'done', id, 'try ' + i); break;
  case 'tour-check': {
    take(); solos('context', id); solos('checkpoint', id, 'tried');
    if (solos('job', 'done', id, 'too early').status === 0) process.exit(8);
    fs.writeFileSync(process.env.FAKE_GO + '.pass', '');
    process.exit(solos('job', 'done', id, 'finished').status);
  }
  case 'tour-ask': take(); solos('context', id); solos('checkpoint', id, 'stuck'); process.exit(solos('ask', id, 'which way?').status);
  case 'tour-end': take(); solos('checkpoint', id, 'stopping'); process.exit(solos('end', id).status);
  case 'hold': take(); waitFor(process.env.FAKE_GO); process.exit(1);
  case 'hold-work': take(); waitFor(process.env.FAKE_GO); finish(); break;
  case 'secret': take(); console.log('token: ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9'); finish(); break;
  case 'scratch': take(); fs.writeFileSync('scratch-notes.md', 'half a thought'); process.exit(1);
  case 'edit-hold': take(); fs.appendFileSync(jobFile(), 'unsaved line\\n'); fs.writeFileSync(process.env.FAKE_GO + '.edited', ''); waitFor(process.env.FAKE_GO); process.exit(1);
  case 'stash-conflict': take(); fs.appendFileSync(jobFile(), 'unsaved line\\n'); fs.writeFileSync(process.env.FAKE_GO + '.edited', ''); waitFor(process.env.FAKE_GO); git('stash'); git('pull', '-q', '--rebase'); git('stash', 'pop'); process.exit(1);
  case 'edit-sleep': take(); fs.appendFileSync(jobFile(), 'half an edit\\n'); fs.writeFileSync('new-file.md', 'x'); fs.writeFileSync('.git/index.lock', ''); sleep(60000); break;
  // Leaves the checkout as MESS says: after doing the job, or holding it.
  case 'mess': take(); finish(); mess(); process.exit(0);
  case 'break': take(); mess(); process.exit(1);
  default: process.exit(2);
}
`;

function signWith(w, m, name) {
  const key = path.join(w.root, `${name}.key`);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key]);
  m.git('config', 'gpg.format', 'ssh'); m.git('config', 'user.signingkey', key); m.git('config', 'commit.gpgsign', 'true');
  return fs.readFileSync(key + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
}

// executor entry extras for alpha, merged over the defaults.
export function runnerWorld(alphaExtra = {}) {
  const tmp = world({ executors: {} });
  const fake = path.join(tmp.root, 'fake-agent.mjs');
  fs.writeFileSync(fake, FAKE);
  const executors = {
    'owner@m0': { areas: ['*'], tier: 'build', ship: true, max_workers: 1 },
    'alpha@box': { areas: ['*'], tier: 'build', ship: false, max_workers: 2, headless: [process.execPath, fake, '{prompt}'],
      limit: { pattern: '^Claude usage limit reached' }, report: { tokens_in: 'usage.input_tokens', tokens_out: 'usage.output_tokens', cost: 'total_cost_usd' }, ...alphaExtra },
    'beta@m2': { areas: ['*'], tier: 'build', ship: false, max_workers: 2, headless: [process.execPath, fake, '{prompt}'] },
  };
  const owner = tmp.machine('owner@m0'); const alpha = tmp.machine('alpha@box'); const beta = tmp.machine('beta@m2');
  const keys = { 'owner@m0': signWith(tmp, owner, 'owner'), 'alpha@box': signWith(tmp, alpha, 'alpha'), 'beta@m2': signWith(tmp, beta, 'beta') };
  edit(owner, 'allowed_signers', () => Object.entries(keys).map(([p, k]) => `${p} namespaces="git" ${k}`).join('\n') + '\n');
  edit(owner, 'executors.json', () => JSON.stringify({ executors }, null, 2) + '\n');
  edit(owner, 'areas/development/pipelines/three/README.md', () => '---\ntitle: Three steps\nsteps:\n  - { id: first, title: First }\n  - { id: second, title: Second, after: [first] }\n  - { id: sign-off, title: Sign off, after: [second], gate: owner }\n---\n');
  owner.git('add', '-A');
  const r = gitAs(owner, ['commit', '-q', '--no-verify', '-m', 'Signing keys, executors and a pipeline']);
  if (r.code !== 0) throw new Error(r.stderr);
  owner.git('push', '-q');
  for (const m of [alpha, beta]) m.git('pull', '-q');
  const log = path.join(tmp.root, 'starts.log');
  const go = path.join(tmp.root, 'go');
  const base = owner.git('rev-parse', 'HEAD');
  // The runner on alpha's machine. fake: what the agent does on each start.
  const runner = (fake = 'work', args = [], env = {}) => alpha.run(['runner', '--once', ...args], { env: { FAKE: fake, FAKE_LOG: log, FAKE_CLI: CLI, FAKE_GO: go, ...env } });
  const runnerAsync = (fake = 'work', args = [], env = {}) => {
    const m = { ...alpha, env: { ...alpha.env, FAKE: fake, FAKE_LOG: log, FAKE_CLI: CLI, FAKE_GO: go, ...env } };
    return import('./helpers.mjs').then(h => h.solosAsync(['runner', '--once', ...args], { cwd: alpha.space, env: m.env }));
  };
  const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  const sync = (...ms) => ms.forEach(m => m.git('pull', '-q', '--rebase'));
  const show = (m, id) => { sync(m); return ok(m.run(['job', 'show', id])).job; };
  const newJob = (title, ...flags) => ok(owner.run(['job', 'new', '--area', 'development', ...flags, title])).id;
  const release = (id, ...flags) => { sync(owner); return ok(owner.run(['job', 'go', id, ...flags])); };
  const check = m => { sync(m); const r = m.run(['check', '--commits', `${base}..HEAD`]); checkResult(r); return r; };
  const runs = m => { sync(m); const dir = path.join(m.space, '.solos', 'runs'); return fs.existsSync(dir) ? fs.readdirSync(dir).flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map(l => ({ file: f, ...JSON.parse(l) }))) : []; };
  const stateFile = path.join(alpha.dir, 'state', 'runner', 'test', 'alpha@box', 'state.json');
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const head = m => m.git('rev-parse', 'HEAD');
  return { w: tmp, owner, alpha, beta, fake, log, go, base, runner, runnerAsync, starts, sync, show, newJob, release, check, runs, state, stateFile, head };
}
