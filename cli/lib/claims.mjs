// Local claim records: this machine's memory of the claims it holds (spec: "Finding things").
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stateDir } from './config.mjs';

const dir = space => { const d = path.join(stateDir(), 'claims', space); fs.mkdirSync(d, { recursive: true }); return d; };
export const newSession = () => crypto.randomBytes(4).toString('hex');
export function writeClaim(space, rec) { fs.writeFileSync(path.join(dir(space), `${rec.id}.json`), JSON.stringify(rec, null, 2) + '\n'); }
export function readClaim(space, id) { const f = path.join(dir(space), `${id}.json`); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; }
export function removeClaim(space, id) { fs.rmSync(path.join(dir(space), `${id}.json`), { force: true }); }
export function listClaims(space) {
  return fs.readdirSync(dir(space)).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(dir(space), f), 'utf8')));
}
