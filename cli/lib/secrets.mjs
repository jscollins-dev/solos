// Secret scanning for hooks and CI. Results carry only a line number and a rule name, never the matched value.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git } from './git.mjs';

export const ALLOW_MARKER = 'solos-allow-secret';

const RULES = [
  // BEGIN or END: with the header gone, the END line still marks a key.
  ['private-key', /-----(?:BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  // A PEM body line (64 base64 characters, mixed case and digits) on its own: a key whose header was removed.
  ['private-key-body', /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])\s*[A-Za-z0-9+/]{64}\s*$/],
  ['aws-access-key-id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['github-token', /\b(?:ghp|gho|ghs)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}/],
  ['stripe-live-key', /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/],
  ['stripe-webhook-secret', /\bwhsec_[A-Za-z0-9]{20,}/],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai-key', /\bsk-proj-[A-Za-z0-9_-]{20,}/],
  ['doppler-token', /\bdp\.(?:st|pt)\.[A-Za-z0-9._-]{20,}/],
];
// NAME_TOKEN=..., client_secret: "...", PASSWORD = '...' followed by a long value.
// The name starts at a word's start and is at most 64 characters around the keyword. Without that bound the match
// is retried from every position of a long word and its time grows with the square of the line (a check printing
// one 80,000-character line took 9 seconds to redact).
const ASSIGN = /(?<![A-Za-z0-9_])[A-Za-z0-9_]{0,64}?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY)[A-Za-z0-9_]{0,64}["']?\s*[:=]\s*["']?([A-Za-z0-9+/=_.-]{20,})/i;

function entropy(s) {
  const n = {};
  for (const c of s) n[c] = (n[c] || 0) + 1;
  return -Object.values(n).reduce((h, k) => h + (k / s.length) * Math.log2(k / s.length), 0);
}
// Placeholders like "please_change_this_value" have no digits or little entropy; real keys have both.
const randomLooking = v => /\d/.test(v) && /[A-Za-z]/.test(v) && entropy(v) >= 3.5;

function scanLine(text) {
  if (text.includes(ALLOW_MARKER)) return [];
  const hits = RULES.filter(([, re]) => re.test(text)).map(([rule]) => rule);
  if (!hits.length) {
    const m = text.match(ASSIGN);
    if (m && randomLooking(m[1])) hits.push('generic-secret');
  }
  return hits;
}

export function scanText(text) {
  const found = [];
  text.split('\n').forEach((l, i) => { for (const rule of scanLine(l)) found.push({ line: i + 1, rule }); });
  return found;
}

// Replaces matched secret values with `[redacted]`. Used for a check's saved output, which must not
// keep a key the command happened to print. The allow marker is ignored: proof is not a place to opt out.
export function redactSecrets(text) {
  if (!text) return '';
  // A private key spans lines: redact from BEGIN through END as one unit, or to the end of the text when the END
  // line is missing, so no body line is left behind. Then the line rules.
  return text.replace(PEM_BLOCK, '[redacted]').split('\n').map(redactLine).join('\n');
}
const PEM_BLOCK = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g;

function redactLine(line) {
  let s = line;
  for (const [, re] of RULES) s = s.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), '[redacted]');
  return s.replace(new RegExp(ASSIGN.source, 'gi'), (full, value) => {
    if (!randomLooking(value)) return full;
    const i = full.indexOf(value);
    return full.slice(0, i) + '[redacted]' + full.slice(i + value.length);
  });
}

// Scans the added lines of a unified diff (as from `git diff -U0`). Returns [{ file, line, rule }].
export function scanDiff(diff) {
  const found = [];
  let file = null; let line = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) { file = l === '+++ /dev/null' ? null : l.slice(4).replace(/^b\//, '').replace(/\t$/, ''); continue; }
    const h = l.match(/^@@ -\S+ \+(\d+)(?:,\d+)? @@/);
    if (h) { line = Number(h[1]); continue; }
    if (!file) continue;
    if (l.startsWith('+')) { for (const rule of scanLine(l.slice(1))) found.push({ file, line, rule }); line++; }
    else if (l.startsWith(' ')) line++;
  }
  return found;
}

// The staged changes in cwd, plus gitleaks findings when gitleaks is installed.
export function scanStaged(cwd) {
  const diff = git(cwd, ['-c', 'core.quotePath=false', 'diff', '--cached', '-U0', '--no-color', '--no-ext-diff', '--diff-filter=ACMR']);
  const found = scanDiff(diff);
  for (const f of gitleaks(cwd)) if (!found.some(x => x.file === f.file && x.line === f.line)) found.push(f);
  return found;
}

function gitleaks(cwd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-gitleaks-'));
  const report = path.join(dir, 'report.json');
  try {
    const r = spawnSync('gitleaks', ['protect', '--staged', '--redact', '--no-banner', '--exit-code', '0', '--report-format', 'json', '--report-path', report], { cwd, stdio: 'ignore' });
    if (r.error || !fs.existsSync(report)) return [];
    return JSON.parse(fs.readFileSync(report, 'utf8') || '[]').map(f => ({ file: f.File, line: f.StartLine, rule: `gitleaks:${f.RuleID}` }));
  } catch { return []; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
