// The check is the rule. `npm test` runs this before the suite.
//   cli/ writes to the terminal only through cli/lib/out.mjs
//   demo/ does not pipe into head
//   test/ spawns git only through test/git.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = p => path.relative(root, p);
const problems = [];

function walk(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function hits(file, re) {
  const text = fs.readFileSync(file, 'utf8');
  const found = [];
  for (const m of text.matchAll(re)) {
    const line = text.slice(0, m.index).split('\n').length;
    found.push(line);
  }
  return found;
}

// 1. A write outside out.mjs skips the EPIPE handler, so a reader that closes the pipe
// crashes the process or turns a real failure into exit 0.
const writeRe = /\b(?:console\.(?:log|error)|process\.(?:stdout|stderr)\.write)\s*\(/g;
for (const file of walk(path.join(root, 'cli'))) {
  if (!file.endsWith('.mjs')) continue;
  if (rel(file) === 'cli/lib/out.mjs') continue;
  for (const line of hits(file, writeRe)) {
    problems.push(
      `${rel(file)}:${line} writes to the terminal.`,
      'Fix: write through cli/lib/out.mjs (Out for a command, writeStderr for a hook or a debug stack). A direct write crashes or exits wrong when a reader closes the pipe early (EPIPE).',
    );
  }
}

// 2. `| head` in a demo. head -n on a file is fine; the pipe is what closes early.
const pipeHead = /\|[ \t]*head\b/g;
const demo = path.join(root, 'demo');
if (fs.existsSync(demo)) {
  for (const file of walk(demo)) {
    for (const line of hits(file, pipeHead)) {
      problems.push(
        `${rel(file)}:${line} pipes into head.`,
        'Fix: do not pipe demo/ into head. Write the command output to a file, then read the line from that file. head closes the pipe and the command can die with EPIPE.',
      );
    }
  }
}

// 3. A direct git spawn reads this machine's config. CI used to set a global identity and stay
// green on a failure that a laptop with no identity hit.
const spawnRe = /(?:execFileSync|execFile|execSync|spawnSync|spawn)\s*\(\s*['"`]git['"`]/g;
const shGit = /\bsh\s*\([^)]*['"`]git['"`]/g;
for (const file of walk(path.join(root, 'test'))) {
  if (!file.endsWith('.mjs')) continue;
  if (rel(file) === 'test/git.mjs') continue;
  for (const line of [...hits(file, spawnRe), ...hits(file, shGit)]) {
    problems.push(
      `${rel(file)}:${line} spawns git directly.`,
      'Fix: run git only through test/git.mjs. It sets GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL to a file with user.useConfigOnly=true and the test identity, so this machine\'s git config cannot change the result.',
    );
  }
}

if (problems.length) {
  for (let i = 0; i < problems.length; i += 2) process.stderr.write(`Refused: ${problems[i]}\n${problems[i + 1]}\n`);
  process.exit(1);
}
