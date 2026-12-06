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
  let d = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(d, 'space.json'))) return new Space(d);
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  refuse('Not inside a SOLOS space.', 'cd into a space checkout, or pass --space <name>.', 2);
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
