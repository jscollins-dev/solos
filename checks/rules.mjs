// The check is the rule. `npm test` runs this before the suite.
//   cli/ touches the terminal only through cli/lib/out.mjs
//   demo/ does not pipe into head
//   demo/ runs git, or solos (which spawns git), only after it has shut out this machine's git config
//   test/ passes git to a command only through test/git.mjs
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
const gitFix = 'Fix: run git only through test/git.mjs. It sets GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL to a file with only user.useConfigOnly=true, so this machine\'s git config cannot supply an identity. A call that commits passes the author itself.';
for (const file of codeFiles(path.join(root, 'test'))) {
  if (rel(file) === 'test/git.mjs') continue;
  const text = fs.readFileSync(file, 'utf8');
  for (const index of gitArgs(text)) refuse(rel(file), lineAt(text, index), 'passes git to a command.', gitFix);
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
// got signing prompts, and a demo that clones through a url rewrite broke. A script that runs git, or solos (which
// spawns git), must set GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL to a file of its own, and unset GIT_CONFIG_COUNT and
// GIT_CONFIG_PARAMETERS, above the first such call. Only demo/check-race.sh runs git under a hostile config on purpose,
// and only there does `# git-config: hostile on purpose` on a line excuse it.
const isoFix = 'Fix: in demo/, set GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL (to an empty file in the script\'s temp folder) and unset GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS above the first git or solos call, as demo/race.sh does. Without it the demo reads this machine\'s git config.';
const hostileOk = '# git-config: hostile on purpose';
const hostileFile = 'demo/check-race.sh';
// A command word at the start of a command: after a line start, ; & | ( { ` or $( , past VAR=x words, env and
// command (with their flags), and any path in front of git or solos (/usr/bin/git).
const callRe = /(?:^|[;&|({`]|\$\()\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:env\s+(?:-\S+\s+)*(?:[A-Za-z_]\w*=\S*\s+)*)?(?:command\s+(?:-\S+\s+)*)?(?:\S*\/)?(?:git|solos)(?=\s|$)|\bnode\s+\S*solos\.mjs\b/;
// Each part must actually isolate: NOSYSTEM=0 does not, and a global file at ~ or $HOME is this machine's own. The
// last assignment wins, as in the shell: a later bad value, or an unset, undoes an earlier good one.
const isolations = [
  { set: /\bGIT_CONFIG_NOSYSTEM=/, ok: /\bGIT_CONFIG_NOSYSTEM=["']?(?:1|true)\b/, undo: /\bunset\b.*\bGIT_CONFIG_NOSYSTEM\b/ },
  { set: /\bGIT_CONFIG_GLOBAL=/, ok: /\bGIT_CONFIG_GLOBAL=["']?(?!~|\$HOME\b|\$\{HOME\}|["'\s;]|$)/, undo: /\bunset\b.*\bGIT_CONFIG_GLOBAL\b/ },
  { set: /\bunset\b.*\bGIT_CONFIG_COUNT\b/ },
  { set: /\bunset\b.*\bGIT_CONFIG_PARAMETERS\b/ },
];
// Every script in demo/, whatever its extension; only docs are skipped.
for (const file of walk(path.join(root, 'demo')).filter(f => !f.endsWith('.md'))) {
  const done = isolations.map(() => false); // each part of the isolation, once it has been seen above
  const excused = rel(file) === hostileFile;
  fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    const code = line.replace(/(^|\s)#.*$/, '');
    if (/^\s*\w+\s*\(\)/.test(code)) return; // a function definition is not a call
    if (callRe.test(code) && !(excused && line.includes(hostileOk)) && !done.every(Boolean)) {
      refuse(rel(file), i + 1, 'runs git or solos before this script shuts out the machine\'s git config.', isoFix);
    }
    isolations.forEach(({ set, ok = set, undo }, k) => {
      if (undo?.test(code)) done[k] = false;
      if (set.test(code)) done[k] = ok.test(code);
    });
  });
}

if (problems.length) {
  process.stderr.write(problems.join('\n') + '\n');
  process.exit(1);
}
