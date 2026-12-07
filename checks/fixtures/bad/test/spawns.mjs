import { execFileSync as run, execSync, spawn } from 'node:child_process';
run('git', ['status']);
execSync('git status');
const cmd = 'git';
spawn(cmd);
const o = { cmd: 'git' };
