// Finding config, spaces, the executor, local state and today's date (spec: "Finding things").
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refuse } from './errors.mjs';
import { Space } from './space.mjs';

const cfgDir = () => path.join(os.homedir(), '.config', 'solos');

export function configPath({ required = true } = {}) {
  let p = process.env.SOLOS_CONFIG;
  if (!p) {
    const f = path.join(cfgDir(), 'config');
    if (fs.existsSync(f)) p = fs.readFileSync(f, 'utf8').trim();
  }
  if (!p || !fs.existsSync(p)) {
    if (!required) return null;
    refuse('No SOLOS config found.', 'Run `solos setup`, or set SOLOS_CONFIG to your solos-config checkout.');
  }
  return path.resolve(p);
}

export function loadSpaces(config = configPath()) {
  const f = path.join(config, 'spaces.json');
  if (!fs.existsSync(f)) return [];
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  return (j.spaces || []).map(s => ({ ...s, path: s.path?.replace(/^~(?=\/|$)/, os.homedir()) }));
}

// A space may list the executors allowed on it (by full name or user); others never get a checkout.
export const spaceAllows = (s, exec) => !Array.isArray(s.executors) || !exec || s.executors.includes(exec) || s.executors.includes(exec.split('@')[0]);

export function findSpace(name, cwd = process.cwd()) {
  if (name) {
    const s = loadSpaces().find(x => x.name === name);
    if (!s) refuse(`No space named "${name}" in solos-config/spaces.json.`, '`solos space list` shows connected spaces.');
    if (!fs.existsSync(path.join(s.path, 'space.json'))) refuse(`Space "${name}" is not checked out at ${s.path}.`, 'Run `solos setup`.');
    return new Space(s.path);
  }
  const here = spaceUp(cwd);
  if (here) return here;
  refuse('Not inside a SOLOS space.', 'cd into a space checkout, or pass --space <name>.', 2);
}

// The space whose checkout holds this folder, or null.
export function spaceUp(cwd = process.cwd()) {
  let d = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(d, 'space.json'))) return new Space(d);
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

// Connected spaces checked out on this machine.
export function checkedOutSpaces(config = configPath({ required: false })) {
  if (!config) return [];
  return loadSpaces(config).filter(s => s.path && fs.existsSync(path.join(s.path, 'space.json'))).map(s => new Space(s.path));
}

// A job or scope named in an argument: "B12" (by the space's job prefix), "bakery/B12" or "bakery/marketing" (by name).
// Returns the space, or null when the argument names none (it may be plain text).
export function spaceForRef(a) {
  if (typeof a !== 'string') return null;
  const named = a.match(/^([a-z][a-z0-9-]*)\/\S+$/);
  if (named) {
    const config = configPath({ required: false });
    return config && loadSpaces(config).some(s => s.name === named[1]) ? findSpace(named[1]) : null;
  }
  const id = a.match(/^([A-Za-z]+)\d+$/);
  if (id) return checkedOutSpaces().find(s => s.prefix === id[1].toUpperCase()) || null;
  return null;
}

// Which space a command acts on: --space, then a job or scope in its first argument, then the folder it runs in,
// then the only space checked out here. Lets commands that name a job run from any folder.
export function resolveSpace(flag, args = [], cwd = process.cwd()) {
  if (flag) return findSpace(flag, cwd);
  const byRef = spaceForRef(args[0]);
  if (byRef) return byRef;
  const here = spaceUp(cwd);
  if (here) return here;
  const all = checkedOutSpaces();
  if (all.length === 1) return all[0];
  refuse('Which space?', `Name a job (for example ${all[0]?.prefix || 'B'}12), a scope (${all.map(s => s.name).join(', ') || 'space'} or <space>/<area>), or pass --space <name>.`, 2);
}

export function executor() {
  let e = process.env.SOLOS_EXECUTOR;
  if (!e) {
    const f = path.join(cfgDir(), 'executor');
    if (fs.existsSync(f)) e = fs.readFileSync(f, 'utf8').split('\n')[0].trim();
  }
  if (!e) refuse('No executor identity.', 'Set SOLOS_EXECUTOR (for example claude@laptop) or run `solos setup`.');
  return e;
}

export function stateDir() {
  const d = process.env.SOLOS_STATE || path.join(os.homedir(), '.local', 'state', 'solos');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function today() {
  if (process.env.SOLOS_TODAY) return process.env.SOLOS_TODAY;
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function stamp() {
  const d = new Date();
  return `${today()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export const nowIso = () => process.env.SOLOS_NOW || new Date().toISOString().replace(/\.\d+Z$/, 'Z');

// What a listing command covers: "bakery" or "bakery/marketing" as its first argument, else --space, else the folder's
// space, else every space checked out here. Returns { spaces, area }.
export function listScope(args, cwd = process.cwd()) {
  const a = args._[0];
  if (typeof a === 'string') {
    const [name, area] = a.split('/');
    const space = findSpace(name, cwd);
    if (area) space.assertArea(area);
    return { spaces: [space], area: area || null };
  }
  if (args.flags.space) return { spaces: [findSpace(args.flags.space, cwd)], area: null };
  const here = spaceUp(cwd);
  if (here) return { spaces: [here], area: null };
  const all = checkedOutSpaces();
  if (!all.length) refuse('No spaces are checked out here.', 'Run `solos setup`.');
  return { spaces: all, area: null };
}
