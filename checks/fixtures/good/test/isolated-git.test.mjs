// test/isolated-git.test.mjs runs git under a hostile config on purpose, and says so on each call.
import { execFileSync } from 'node:child_process';
const hostile = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_PARAMETERS: "'core.abbrev'='banana'" };
execFileSync('git', ['config', '--list'], { env: hostile }); // git-config: hostile on purpose
