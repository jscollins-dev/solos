// console.log('a comment is not a write')
import { spawnSync } from 'node:child_process';
const hint = 'see the console';
spawnSync('editor', [hint], { stdio: 'inherit' });
