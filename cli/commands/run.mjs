// solos run <area>/<name> [args...]: run an area script from the space root and exit with its code.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { usage, refuse } from '../lib/errors.mjs';

export const meta = { name: 'run', summary: 'Runs an area script (areas/<area>/scripts/<name>.mjs|.sh|.py).', usage: 'solos run <area>/<name> [args...]' };

const RUNNERS = { mjs: process.execPath, sh: 'bash', py: 'python3' };

export async function run(ctx) {
  const { args } = ctx; const space = ctx.space;
  const target = args._[0];
  const m = /^([a-z0-9][\w-]*)\/([\w][\w.-]*)$/i.exec(target || '');
  if (!m) usage('Which script?', meta.usage);
  const [, area, name] = m;
  space.assertArea(area);
  const found = Object.keys(RUNNERS).map(ext => ({ ext, file: space.file('areas', area, 'scripts', `${name}.${ext}`) })).filter(x => fs.existsSync(x.file));
  if (!found.length) refuse(`No script ${target}: looked for areas/${area}/scripts/${name}.{mjs,sh,py}.`, `ls areas/${area}/scripts`);
  if (found.length > 1) refuse(`${target} is ambiguous: ${found.map(x => `${name}.${x.ext}`).join(', ')}.`, 'Keep one script per name.');
  // Pass the script's own arguments untouched, not as parsed by solos.
  const raw = process.argv.slice(3);
  const rest = raw.slice(raw.indexOf(target) + 1);
  const r = spawnSync(RUNNERS[found[0].ext], [found[0].file, ...rest], { cwd: space.root, stdio: 'inherit' });
  if (r.error) refuse(`Could not run ${target}: ${r.error.message}.`, `Install ${RUNNERS[found[0].ext]}.`, 5);
  process.exit(r.status ?? 1);
}
