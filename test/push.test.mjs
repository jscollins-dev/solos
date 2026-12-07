import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryable, denied } from '../cli/lib/txn.mjs';

test('push errors: lost races are retried, refusals are not, a hash containing 403 is not a refusal', () => {
  const lost = [
    ' ! [rejected]        main -> main (fetch first)',
    ' ! [remote rejected] main -> main (incorrect old value provided)',
    "error: cannot lock ref 'refs/heads/main': is at 8ed03a5766bf9b40301066a7a23b418c093f1db0 but expected 2b12e2d86d3174d3d82436c275eaabb61a7c83be",
  ];
  for (const err of lost) assert.equal(retryable(err), true, err);
  for (const err of ['remote: Permission to x/y.git denied to someone.', 'The requested URL returned error: 403', 'ERROR: Repository not found.']) {
    assert.equal(denied(err), true, err); assert.equal(retryable(err), false, err);
  }
});
