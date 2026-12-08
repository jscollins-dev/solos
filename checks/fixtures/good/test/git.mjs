import { execFileSync } from 'node:child_process';
import { isolatedEnv } from '../../checks/isolated-git.mjs';
// GIT_CONFIG_NOSYSTEM in a comment is not a use
const env = isolatedEnv(process.env, '/dev/null');
export const git = args => execFileSync('git', args, { env });
