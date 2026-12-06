// Space names and job prefixes, which must be unique across solos-config/spaces.json, and the edits to that file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSpaces } from './config.mjs';
import { Space } from './space.mjs';
import { transact } from './txn.mjs';
import { message } from './events.mjs';
import { usage } from './errors.mjs';

export const NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const PREFIX = /^[A-Z]{1,3}$/;

export function checkName(name) { if (!NAME.test(name || '')) usage(`"${name}" is not a space name.`, 'Lowercase letters, digits and dashes, starting with a letter, for example bakery.'); }
export function checkPrefix(p) { if (!PREFIX.test(p || '')) usage(`"${p}" is not a job prefix.`, 'One to three capital letters, for example W.'); }

// Each connected space with its prefix: from its checkout when it is here, else as recorded in spaces.json.
export function spacesWithPrefixes(config) {
  return loadSpaces(config).map(s => {
    const here = s.path && fs.existsSync(path.join(s.path, 'space.json'));
    return { name: s.name, prefix: here ? new Space(s.path).prefix : s.prefix || null, checkedOut: !!here, path: s.path, repo: s.repo || null };
  });
}

// Problems with using this name and prefix; `self` is the space being changed, which may keep its own.
export function conflicts(config, { name, prefix, self = null }) {
  const problems = [];
  for (const s of spacesWithPrefixes(config)) {
    if (s.name === self) continue;
    if (name && s.name === name) problems.push(`A space named ${name} already exists.`);
    if (prefix && s.prefix === prefix) problems.push(`Space ${s.name} already uses the job prefix ${prefix}.`);
  }
  return problems;
}

// Duplicate prefixes among the connected spaces (for doctor).
export function duplicatePrefixes(config) {
  const seen = {}; const dup = [];
  for (const s of spacesWithPrefixes(config)) {
    if (!s.prefix) continue;
    if (seen[s.prefix]) dup.push(`${s.prefix}: ${seen[s.prefix]} and ${s.name}`); else seen[s.prefix] = s.name;
  }
  return dup;
}

// Rewrites spaces.json in the config through a pushed commit. change(list) edits the list in place.
export async function editSpaces(config, exec, text, change) {
  const file = path.join(config, 'spaces.json');
  return transact({ root: config, name: 'config' }, {
    needsPush: true,
    attempt: () => {
      const j = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { spaces: [] };
      j.spaces ||= [];
      change(j.spaces);
      fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n');
      return { files: [file], message: message('spaces', { id: 'none', area: 'none', space: 'config', executor: exec }, text) };
    },
  });
}

// ~/x for paths under the home folder, so each machine reads it as its own home.
export const tildePath = p => p.startsWith(os.homedir() + path.sep) ? '~' + p.slice(os.homedir().length) : p;
