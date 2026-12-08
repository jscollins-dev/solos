// The check is the rule. `npm test` runs this before the suite.
//   cli/ touches the terminal only through cli/lib/out.mjs
//   demo/ does not pipe into head
//   demo/ runs git, or solos (which spawns git), only after it has sourced checks/isolated-git.sh
//   test/ passes git to a command only through test/git.mjs, and test/git.mjs isolates with checks/isolated-git.mjs
//   cli/ and hooks/ never touch the isolation: the product reads the user's git config
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A root to check can be passed, so test/rules.test.mjs can run this on checks/fixtures.
const root = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const rel = p => path.relative(root, p);
const problems = [];
const seen = new Set();

function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function lineAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

function refuse(file, line, what, fix) {
  const key = `${file}:${line}:${what}`;
  if (seen.has(key)) return;
  seen.add(key);
  problems.push(`Refused: ${file}:${line} ${what}\n${fix}`);
}

// Comments and quotes become spaces, so a word inside one is not a token. Newlines stay put.
function mask(text) {
  let out = '';
  for (let i = 0; i < text.length;) {
    const two = text.slice(i, i + 2);
    if (two === '//' || two === '/*' || text[i] === '\'' || text[i] === '"' || text[i] === '`') {
      const end = two === '//' ? text.indexOf('\n', i) : two === '/*' ? text.indexOf('*/', i + 2) : quoteEnd(text, i);
      const stop = end < 0 ? text.length : end + (two === '/*' ? 2 : two === '//' ? 0 : 1);
      for (let j = i; j < stop; j++) out += text[j] === '\n' ? '\n' : ' ';
      i = stop;
      continue;
    }
    out += text[i++];
  }
  return out;
}

function quoteEnd(text, start) {
  const q = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (q === '`' && text[i] === '$' && text[i + 1] === '{') {
      let depth = 1;
      i += 2;
      for (; i < text.length && depth; i++) {
        if (text[i] === '{') depth++;
        else if (text[i] === '}') depth--;
      }
      i--;
      continue;
    }
    if (text[i] === q) return i;
    if (text[i] === '\n' && q !== '`') return i;
  }
  return -1;
}

function codeFiles(dir) {
  return walk(dir).filter(f => /\.(mjs|js|cjs)$/.test(f));
}

// 1. Any console, or stdout/stderr taken from process, outside out.mjs. The call shape does not matter:
// console['log'], console.warn, and `const {stdout}=process` all skip the EPIPE handler.
const writeRes = [
  [/\bconsole\b/g, 'uses console'],
  [/\bprocess\s*\.\s*std(?:out|err)\b/g, 'uses process.stdout or process.stderr'],
  [/\{[^{}]*\bstd(?:out|err)\b[^{}]*\}\s*=\s*process\b/g, 'takes stdout or stderr from process'],
];
const writeFix = 'Fix: write through cli/lib/out.mjs (Out for a command, writeStderr for a hook or a debug stack). A direct write crashes or exits wrong when a reader closes the pipe early (EPIPE).';
for (const file of codeFiles(path.join(root, 'cli'))) {
  if (rel(file) === 'cli/lib/out.mjs') continue;
  const text = fs.readFileSync(file, 'utf8');
  const masked = mask(text);
  for (const [re, what] of writeRes) {
    for (const m of masked.matchAll(re)) refuse(rel(file), lineAt(text, m.index), what + '.', writeFix);
  }
  // process['stdout']: the key is a string, which mask() blanks, so this one reads the text itself.
  for (const m of text.matchAll(/\bprocess\s*\[\s*['"`]std(?:out|err)['"`]/g)) refuse(rel(file), lineAt(text, m.index), 'uses process.stdout or process.stderr.', writeFix);
}

// 2. A pipe into head, including a continued line, a path (`| /usr/bin/head`) and bash's `|&`. `|| head` is not a pipe.
// `head -n file` with no pipe is fine.
const pipeHead = /(?<!\|)\|(?!\|)&?\s*(?:\\\n\s*)*(?:\S*\/)?head\b/g;
const headFix = 'Fix: do not pipe demo/ into head. Write the command output to a file, then read the line from that file. head closes the pipe and the command can die with EPIPE.';
for (const file of walk(path.join(root, 'demo'))) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(pipeHead)) refuse(rel(file), lineAt(text, m.index), 'pipes into head.', headFix);
}

// 3. A string literal whose value is `git` or starts with `git `, passed as an argument or assigned to one.
// The function name does not matter (`execSync('git status')`, `run('git')`, `cmd = 'git'`). A longer
// string that merely contains "git" (namespaces="git", a git@ URL) is not a command.
const gitFix = 'Fix: run git only through test/git.mjs. It isolates git with checks/isolated-git.mjs, so this machine\'s git config cannot supply an identity or any other setting. A call that commits passes the author itself.';
// test/isolated-git.test.mjs runs git under a hostile config on purpose, to prove the isolation works; only there, only on
// a line that says so.
const hostileMark = 'git-config: hostile on purpose';
const hostileTest = 'test/isolated-git.test.mjs';
for (const file of codeFiles(path.join(root, 'test'))) {
  if (rel(file) === 'test/git.mjs') continue;
  const text = fs.readFileSync(file, 'utf8');
  for (const index of gitArgs(text)) {
    const line = lineAt(text, index);
    if (rel(file) === hostileTest && text.split('\n')[line - 1].includes(hostileMark)) continue;
    refuse(rel(file), line, 'passes git to a command.', gitFix);
  }
}

function gitArgs(text) {
  const found = [];
  for (let i = 0; i < text.length;) {
    const two = text.slice(i, i + 2);
    if (two === '//') { i = text.indexOf('\n', i); if (i < 0) break; continue; }
    if (two === '/*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; continue; }
    if (text[i] === '\'' || text[i] === '"' || text[i] === '`') {
      const start = i;
      const value = readString(text, i);
      i = value.end;
      if (isGitCommand(value.raw) && precededByArg(text, start)) found.push(start);
      continue;
    }
    i++;
  }
  return found;
}

function readString(text, start) {
  const q = text[start];
  let raw = '';
  let i = start + 1;
  for (; i < text.length; i++) {
    if (text[i] === '\\') { raw += text[i] + (text[i + 1] || ''); i++; continue; }
    if (q === '`' && text[i] === '$' && text[i + 1] === '{') {
      raw += '${';
      i += 2;
      let depth = 1;
      for (; i < text.length && depth; i++) {
        if (text[i] === '{') depth++;
        else if (text[i] === '}') depth--;
        if (depth) raw += text[i];
      }
      i--;
      continue;
    }
    if (text[i] === q) { i++; break; }
    raw += text[i];
    if (text[i] === '\n' && q !== '`') break;
  }
  return { raw, end: i };
}

function isGitCommand(raw) {
  return raw === 'git' || raw.startsWith('git ');
}

function precededByArg(text, index) {
  let j = index - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  return j >= 0 && '([,=:'.includes(text[j]);
}

// 4. demo/ runs on whatever git config the machine has, unless it shuts it out first: a developer with commit.gpgsign=true
// got signing prompts, and a demo that clones through a url rewrite broke. A script that runs git, or solos (which spawns
// git), must first source checks/isolated-git.sh, the one definition of isolated git that the tests share (as
// checks/isolated-git.mjs). A hand-written copy does not count: that is how the copies drifted apart. Anything that
// mentions a GIT_CONFIG* variable after the source counts as undoing it, until the source comes again. Only
// demo/check-race.sh runs git under a hostile config on purpose, and only there does `# git-config: hostile on purpose`
// on a line excuse it.
const isoFix = 'Fix: in demo/, put `. "$CORE/checks/isolated-git.sh" "$T" empty` above the first git or solos call, as demo/race.sh does, and do not set or unset a GIT_CONFIG* variable after it. Without it the demo reads this machine\'s git config.';
const hostileOk = '# ' + hostileMark;
const hostileFile = 'demo/check-race.sh';
// A command word at the start of a command: after a line start, ; & | ( { ` or $( , past VAR=x words, env and
// command (with their flags), and any path in front of git or solos (/usr/bin/git).
const callRe = /(?:^|[;&|({`]|\$\()\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:env\s+(?:-\S+\s+)*(?:[A-Za-z_]\w*=\S*\s+)*)?(?:command\s+(?:-\S+\s+)*)?(?:\S*\/)?(?:git|solos)(?=\s|$)|\bnode\s+\S*solos\.mjs\b/;
// The source line: at the start of a line (not in a function, a subshell, an if or after &&, where it would not reach the
// rest of the script), the file by name, a folder and which config. A comment after it is fine.
const sourceRe = /^(?:source|\.)\s+"?[^\s"]*\bchecks\/isolated-git\.sh"?\s+\S+\s+(?:empty|user-config-only)\s*(?:#.*)?$/;
const configVar = /\bGIT_CONFIG\w*/;
// Every script in demo/, whatever its extension; only docs are skipped.
for (const file of walk(path.join(root, 'demo')).filter(f => !f.endsWith('.md'))) {
  let isolated = false; // the source line has been seen above, and nothing since has touched a GIT_CONFIG* variable
  const excused = rel(file) === hostileFile;
  fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    const code = line.replace(/(^|\s)#.*$/, '');
    if (sourceRe.test(line)) { isolated = true; return; }
    const touches = configVar.test(code) && !(excused && line.includes(hostileOk));
    if (/^\s*\w+\s*\(\)/.test(code)) return; // a function definition is not a call
    if (callRe.test(code) && !(excused && line.includes(hostileOk)) && (!isolated || touches)) {
      refuse(rel(file), i + 1, 'runs git or solos before this script has sourced checks/isolated-git.sh, or after it has touched a GIT_CONFIG* variable.', isoFix);
    }
    if (touches) isolated = false;
  });
}

// 5. The product reads the user's git config: `solos setup` writes signing settings that the user's git must honour, and
// hooks run in the user's repos. The isolation belongs to tests and the demo. cli/ and hooks/ may not use the shared
// definition, nor set or read a GIT_CONFIG_NOSYSTEM/SYSTEM/GLOBAL/COUNT/PARAMETERS variable, which would be a copy of it.
const productFix = 'Fix: cli/ and hooks/ read the user\'s git config on purpose (solos setup writes signing settings there). Remove the reference; isolated git is for test/ and demo/ only.';
const productRe = /isolated-git|\bGIT_CONFIG_(?:NOSYSTEM|SYSTEM|GLOBAL|COUNT|PARAMETERS)\b|\bGIT_CONFIG\b/g;
for (const dir of ['cli', 'hooks']) {
  for (const file of walk(path.join(root, dir))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(productRe)) refuse(rel(file), lineAt(text, m.index), 'touches the git config isolation.', productFix);
  }
}

// 6. Tests isolate git in one way: test/git.mjs calls isolatedEnv from checks/isolated-git.mjs. A test file that sets
// GIT_CONFIG_NOSYSTEM/SYSTEM/GLOBAL/PARAMETERS itself is a second definition. (GIT_CONFIG_COUNT and its keys are how a test
// adds config on purpose, as signers.test.mjs does, so they are allowed in one call's env.) Any GIT_CONFIG variable on
// process.env is refused: test/git.mjs isolates process.env once, at import, so a later change there reaches every git and
// solos call after it in that test file. test/isolated-git.test.mjs sets them to prove the isolation holds, and is the one
// file excused.
const envFix = 'Fix: pass config a test needs in that call\'s env (git(args, { env: { GIT_CONFIG_COUNT: ... } }), as signers.test.mjs does), never on process.env, which every later git and solos call in the file inherits.';
const sharedFix = 'Fix: test/git.mjs must import isolatedEnv from ../checks/isolated-git.mjs and use it, and no other test file may set GIT_CONFIG_NOSYSTEM, GIT_CONFIG_SYSTEM, GIT_CONFIG_GLOBAL or GIT_CONFIG_PARAMETERS. One definition of isolated git, shared with demo/, so the copies cannot drift apart.';
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/\/\/.*$/gm, m => ' '.repeat(m.length));
const gitHelper = path.join(root, 'test', 'git.mjs');
if (fs.existsSync(gitHelper)) {
  const text = noComments(fs.readFileSync(gitHelper, 'utf8'));
  if (!/\bimport\b[^;]*\bisolatedEnv\b[^;]*from\s*['"][^'"]*checks\/isolated-git\.mjs['"]/.test(text) || !/\bisolatedEnv\s*\(/.test(text)) {
    refuse('test/git.mjs', 1, 'does not isolate git with checks/isolated-git.mjs.', sharedFix);
  }
}
for (const file of codeFiles(path.join(root, 'test'))) {
  if (['test/git.mjs', hostileTest].includes(rel(file))) continue;
  const text = fs.readFileSync(file, 'utf8');
  for (const m of noComments(text).matchAll(/\bGIT_CONFIG_(?:NOSYSTEM|SYSTEM|GLOBAL|PARAMETERS)\b|\bGIT_CONFIG\b/g)) {
    refuse(rel(file), lineAt(text, m.index), 'sets up its own git config isolation.', sharedFix);
  }
  noComments(text).split('\n').forEach((line, i) => {
    if (/\bprocess\.env\b/.test(line) && /GIT_CONFIG/.test(line)) refuse(rel(file), i + 1, 'puts git config on process.env.', envFix);
  });
}

if (problems.length) {
  process.stderr.write(problems.join('\n') + '\n');
  process.exit(1);
}
