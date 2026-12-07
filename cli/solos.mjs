#!/usr/bin/env node
// Entry point: `solos <command> [args]`, or `solos job <verb> [args]`. One module per command in cli/commands/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from './lib/args.mjs';
import { Out, writeStderr } from './lib/out.mjs';
import { SolosError } from './lib/errors.mjs';
import { resolveSpace, configPath, executor } from './lib/config.mjs';
import { checkFreeze } from './lib/freeze.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cmdDir = path.join(here, 'commands');
const argv = process.argv.slice(2);

function resolve(argv) {
  if (['job', 'space'].includes(argv[0]) && argv[1] && !argv[1].startsWith('-')) return [`${argv[0]}-${argv[1]}`, argv.slice(2)];
  return [argv[0] || 'help', argv.slice(1)];
}

const [name, rest] = resolve(argv);
const file = path.join(cmdDir, `${name}.mjs`);
const json = rest.includes('--json');
const out = new Out(json);

try {
  if (!/^[a-z][a-z-]*$/.test(name) || !fs.existsSync(file)) {
    throw new SolosError(`Unknown command "${argv.slice(0, /^(job|space)-/.test(name) ? 2 : 1).join(' ')}".`, { fix: 'Run `solos help`.', code: 2 });
  }
  const mod = await import(pathToFileURL(file).href);
  const args = parseArgs(rest, mod.meta?.booleans || []);
  if (args.flags.help) { out.line(`${mod.meta.usage}\n\n${mod.meta.summary}`); out.done(); process.exit(0); }
  const cache = {};
  const ctx = {
    args, out, cmdDir,
    get config() { return cache.config ??= configPath(); },
    get space() { return cache.space ??= resolveSpace(args.flags.space, args._); },
    get executor() { return cache.executor ??= executor(); },
  };
  if (mod.meta?.freezeCheck !== false) checkFreeze(ctx.executor);
  await mod.run(ctx);
  out.done();
} catch (e) {
  if (e instanceof SolosError) { out.fail(e); process.exit(e.code); }
  out.fail(new SolosError(e.message, { code: 5 }));
  if (process.env.SOLOS_DEBUG) writeStderr(`${e.stack}\n`);
  process.exit(5);
}
