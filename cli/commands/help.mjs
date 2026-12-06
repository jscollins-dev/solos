import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
export const meta = { name: 'help', summary: 'Lists commands.', usage: 'solos help', freezeCheck: false };
export async function run(ctx) {
  const files = fs.readdirSync(ctx.cmdDir).filter(f => f.endsWith('.mjs')).sort();
  ctx.out.line('solos: the SOLOS command.\n');
  const list = [];
  for (const f of files) {
    const m = (await import(pathToFileURL(path.join(ctx.cmdDir, f)).href)).meta;
    list.push({ usage: m.usage, summary: m.summary });
    ctx.out.line(`  ${m.usage.padEnd(52)} ${m.summary}`);
  }
  ctx.out.set('commands', list).next('`solos <command> --help` for one command', 'Agents: `solos start <id>`, then do what it prints');
}
