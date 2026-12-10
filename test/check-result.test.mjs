// The reader of `solos check` results (check-result.mjs): every broken run throws and says what was printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { world } from './helpers.mjs';
import { checkResult } from './check-result.mjs';

// Runs inside the CLI's process before the CLI does.
const preload = code => ({ NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(code)}` });

test('a real passing check and a real failing check come through, also after other output', () => {
  const w = world(); const a = w.machine('alpha@m1');
  try {
    assert.deepEqual(checkResult(a.run(['check'])).problems, []);
    assert.deepEqual(checkResult(a.run(['check'], { env: preload('console.log("a warning\\nanother")') })).problems, []);
    fs.writeFileSync(`${a.space}/space.json`, fs.readFileSync(`${a.space}/space.json`, 'utf8').replace('"format": 1', '"format": 2'));
    const r = a.run(['check']);
    assert.equal(r.code, 1);
    assert.deepEqual(checkResult(r).problems, [{ path: 'space.json', problem: 'field "format" has an invalid value' }]);
  } finally { w.cleanup(); }
});

test('a check that crashed, was killed or printed no parsed result throws from run, naming what was printed', () => {
  const w = world(); const a = w.machine('alpha@m1');
  const broken = (code, ...says) => assert.throws(() => a.run(['check'], { env: preload(code) }),
    e => says.every(s => e.message.includes(s)), code);
  try {
    broken('process.stdout.write("no json here"); process.exit(0)', 'exit 0', 'no json here');
    broken('process.stderr.write("went to stderr"); process.exit(0)', 'exit 0', 'went to stderr');
    broken('process.stdout.write(JSON.stringify({ ok: false, error: "boom", code: 5 })); process.exit(5)', 'exit 5', 'boom');
    broken('process.stdout.write("half {"); process.kill(process.pid, "SIGKILL")', 'signal SIGKILL', 'half {');
    // Killed after a whole passing answer, and a failing exit with an empty problems list: neither is "no problems".
    broken('process.on("exit", () => process.kill(process.pid, "SIGKILL"))', 'signal SIGKILL', '"problems":[]');
    broken('process.on("exit", () => { process.exitCode = 1; })', 'exit 1', '"problems":[]');
    broken('process.stdout.write(JSON.stringify({ ok: false, problems: [] })); process.exit(1)', 'exit 1', '"problems":[]');
  } finally { w.cleanup(); }
});

test('a check on a machine whose checkout is missing throws and says why', () => {
  const w = world(); const a = w.machine('alpha@m1');
  try {
    fs.rmSync(a.space, { recursive: true, force: true });
    assert.throws(() => a.run(['check']), /did not run to an answer[\s\S]*ENOENT/);
  } finally { w.cleanup(); }
});

test('a refusal runs, but is not read as a result', () => {
  const w = world(); const a = w.machine('alpha@m1');
  try {
    const r = a.run(['check', '--repo', w.root]);
    assert.equal(r.code, 2);
    assert.throws(() => checkResult(r), /no problems list: exit 2\nstdout: .*is not inside a git repo/);
  } finally { w.cleanup(); }
});
