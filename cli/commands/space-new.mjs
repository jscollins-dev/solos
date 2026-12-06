// solos space new <name> --prefix <letters> --areas a,b [--repo <git url>] [--path <dir>] [--title "<title>"]:
// creates a space checkout, pushes it to an existing empty repo when given, and adds it to solos-config/spaces.json.
// Refuses a name or job prefix another connected space already uses. The prefix is free: bakery can be B and books BK.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../lib/git.mjs';
import { refuse, usage } from '../lib/errors.mjs';
import { message } from '../lib/events.mjs';
import { checkName, checkPrefix, conflicts, editSpaces, tildePath, NAME } from '../lib/spaces.mjs';

export const meta = {
  name: 'space new', summary: 'Creates a space; refuses a name or job prefix already in use.',
  usage: 'solos space new <name> --prefix <letters> --areas a,b,c [--repo <empty git repo url>] [--path <dir>] [--title "<title>"]',
};

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function run(ctx) {
  const { args, out } = ctx; const f = args.flags; const exec = ctx.executor; const config = ctx.config;
  const name = args._[0];
  checkName(name);
  const prefix = String(f.prefix || '').toUpperCase();
  checkPrefix(prefix);
  const areas = String(f.areas || '').split(',').map(a => a.trim()).filter(Boolean);
  if (!areas.length) usage('A space needs at least one area.', meta.usage);
  for (const a of areas) if (!NAME.test(a)) usage(`"${a}" is not an area name.`, 'Lowercase letters, digits and dashes.');
  const problems = conflicts(config, { name, prefix });
  if (problems.length) refuse(problems.join(' '), '`solos space list` shows the names and prefixes in use; pick others.');
  const dir = path.resolve(String(f.path || path.join(os.homedir(), 'solos', name)).replace(/^~(?=\/|$)/, os.homedir()));
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) refuse(`${dir} already exists and is not empty.`, 'Pass --path <empty folder>.');
  const owner = exec.split('@')[0];

  const files = {
    'space.json': JSON.stringify({ name, title: f.title || name, job_prefix: prefix, core: JSON.parse(fs.readFileSync(path.join(coreRoot, 'package.json'), 'utf8')).version, format: 1, owner, areas, digest_to_model: false }, null, 2) + '\n',
    'executors.json': JSON.stringify({ executors: {} }, null, 2) + '\n',
    'AGENTS.md': `# ${f.title || name}\n\nRead the SOLOS core \`AGENTS.md\` first; its rules apply here. Areas are under \`areas/\`.\n`,
    '.solos/next-id': '1\n',
    ...Object.fromEntries(areas.map(a => [`areas/${a}/README.md`, `# ${a}\n\nArea of the ${f.title || name} space.\n`])),
  };
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'core.hooksPath', path.join(coreRoot, 'hooks')]);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message('space', { id: 'none', area: 'none', space: name, executor: exec }, `${name} (${prefix})`)], { env: { SOLOS_INTERNAL: '1' } });
  let unpushed = false;
  if (f.repo) {
    git(dir, ['remote', 'add', 'origin', String(f.repo)]);
    unpushed = git(dir, ['push', '-q', '-u', 'origin', 'main'], { allowFail: true }) === null;
  }
  const { pushed } = await editSpaces(config, exec, `Add space ${name} (${prefix})`, list => {
    list.push({ name, repo: f.repo ? String(f.repo) : null, path: tildePath(dir), prefix, executors: [owner] });
  });
  out.set('name', name).set('prefix', prefix).set('path', dir).set('pushed', pushed);
  out.line(`Created space ${name}, job prefix ${prefix} (jobs are ${prefix}1, ${prefix}2, ...), at ${dir}.`);
  if (!f.repo) out.line('It has no remote yet, so jobs cannot be created until it does.');
  if (unpushed) out.line(`Could not push to ${f.repo}. Make sure it exists, is empty and you can push to it, then run: git -C ${dir} push -u origin main`);
  out.next(f.repo ? `solos job new ${name}/${areas[0]} "<title>"` : `create an empty private repo, then: git -C ${dir} remote add origin <url> && git -C ${dir} push -u origin main, and add its repo to spaces.json`,
    'add executors to its executors.json');
}
