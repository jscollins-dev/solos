// checks/rules.mjs must catch every way a rule was once dodged, and leave lookalikes alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const checks = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'checks');
const rules = root => spawnSync(process.execPath, [path.join(checks, 'rules.mjs'), path.join(checks, 'fixtures', root)], { encoding: 'utf8' });

test('rules.mjs refuses each planted violation, with a Fix: line for each', () => {
  const r = rules('bad');
  assert.equal(r.status, 1, r.stderr);
  const refused = [...new Set([...r.stderr.matchAll(/^Refused: (\S+:\d+) /gm)].map(m => m[1]))].sort();
  assert.deepEqual(refused, [
    'cli/isolates.mjs:1', 'cli/isolates.mjs:2', 'cli/isolates.mjs:3', 'cli/isolates.mjs:4',
    'cli/writes.js:1',
    'cli/writes.mjs:1', 'cli/writes.mjs:2', 'cli/writes.mjs:3', 'cli/writes.mjs:4', 'cli/writes.mjs:5',
    'demo/pipes.sh:2', 'demo/pipes.sh:4', 'demo/pipes.sh:5', 'demo/pipes.sh:7', 'demo/pipes.sh:8',
    'demo/git-config.sh:1', 'demo/git-config.sh:2', 'demo/git-config.sh:3', 'demo/git-config.sh:4', 'demo/git-config.sh:5', 'demo/git-config.sh:6', 'demo/git-config.sh:8', 'demo/git-config.sh:10',
    'demo/no-isolation.sh:1', 'demo/no-isolation.sh:2',
    'demo/prefixes.bash:1', 'demo/prefixes.bash:2', 'demo/prefixes.bash:3', 'demo/prefixes.bash:4',
    'demo/probe:1',
    'demo/source-after-call.sh:1',
    'demo/source-ineffective.sh:2', 'demo/source-ineffective.sh:4', 'demo/source-ineffective.sh:8', 'demo/source-ineffective.sh:10',
    'demo/source-ineffective.sh:12', 'demo/source-ineffective.sh:14', 'demo/source-ineffective.sh:16', 'demo/source-ineffective.sh:18',
    'demo/source-undone.sh:4', 'demo/source-undone.sh:7', 'demo/source-undone.sh:9', 'demo/source-undone.sh:11', 'demo/source-undone.sh:14',
    'hooks/pre-commit:2', 'hooks/pre-commit:3',
    'demo/weak-isolation.sh:2', 'demo/weak-isolation.sh:4', 'demo/weak-isolation.sh:6', 'demo/weak-isolation.sh:8', 'demo/weak-isolation.sh:11',
    'test/git.mjs:1', 'test/marker.mjs:2',
    'test/env-config.mjs:1', 'test/env-config.mjs:2', 'test/env-config.mjs:3', 'test/env-config.mjs:4',
    'test/own-isolation.mjs:1', 'test/own-isolation.mjs:2', 'test/own-isolation.mjs:3', 'test/own-isolation.mjs:4',
    'test/spawns.mjs:2', 'test/spawns.mjs:3', 'test/spawns.mjs:4', 'test/spawns.mjs:6',
  ].sort());
  const lines = r.stderr.trim().split('\n');
  for (let i = 0; i < lines.length; i += 2) {
    assert.match(lines[i], /^Refused: /);
    assert.match(lines[i + 1], /^Fix: /, `no Fix: line after ${lines[i]}`);
  }
});

test('rules.mjs passes lookalikes and the allowed files', () => {
  const r = rules('good');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
});
