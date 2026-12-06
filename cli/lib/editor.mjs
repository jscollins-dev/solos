// Long text (a job's goal) written in the user's editor, as git does for commit messages, so nothing is lost
// pasting a long line into a terminal. SOLOS_EDITOR, then VISUAL, then EDITOR, then vi.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { refuse } from './errors.mjs';

export function editText(initial, what) {
  const editor = process.env.SOLOS_EDITOR || process.env.VISUAL || process.env.EDITOR || 'vi';
  if (!process.env.SOLOS_EDITOR && !process.stdin.isTTY) refuse(`No terminal to open an editor for the ${what}.`, `Pass the text instead: --${what} "..."`, 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solos-'));
  const file = path.join(dir, `${what}.md`);
  fs.writeFileSync(file, `${initial ? initial + '\n' : ''}\n# Write the ${what} above. Lines starting with # are left out. Save and close to keep it; leave it empty to change nothing.\n`);
  try {
    const r = spawnSync(`${editor} "${file}"`, { shell: true, stdio: 'inherit' });
    if (r.status !== 0) refuse(`The editor exited with an error; the ${what} was not changed.`);
    const text = fs.readFileSync(file, 'utf8').split('\n').filter(l => !l.startsWith('#')).join('\n').trim();
    if (!text) refuse(`The ${what} was left empty; nothing changed.`);
    return text;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
