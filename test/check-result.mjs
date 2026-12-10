// What a `solos check` run said. A run that crashed, was killed or printed no parsed result throws with
// everything it printed, so no test can read it as "no problems". solos() and solosAsync() (helpers.mjs) put
// every `check` through checkRan(), so no call site can skip it.
import assert from 'node:assert/strict';

// A result: a problems list, with ok and the exit code both agreeing with it. A killed run has no exit code.
const isResult = ({ code, json }) => Array.isArray(json?.problems) && json.ok === !json.problems.length && code === (json.ok ? 0 : 1);
// A refusal or usage error the command chose to give. A crash exits 5.
const isRefusal = ({ code, json }) => json?.ok === false && typeof json.error === 'string' && (code === 1 || code === 2);

const printed = r => `exit ${r.code}${r.signal ? `, signal ${r.signal}` : ''}${r.error ? `, ${r.error}` : ''}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`;

// For reading what check found. Returns the parsed output.
export function checkResult(r) {
  assert.ok(isResult(r), `solos check gave no problems list: ${printed(r)}`);
  return r.json;
}

// For every run of check: a result or a refusal. Returns r.
export function checkRan(r) {
  assert.ok(isResult(r) || isRefusal(r), `solos check did not run to an answer: ${printed(r)}`);
  return r;
}
