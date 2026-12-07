import { isolatedEnv } from '../../checks/isolated-git.mjs';
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' };
delete process.env.GIT_CONFIG_COUNT;
const x = process.env.GIT_CONFIG_NOSYSTEM;
