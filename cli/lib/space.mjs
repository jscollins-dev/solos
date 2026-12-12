// A space checkout: space.json, executors.json, and who may do what.
import fs from 'node:fs';
import path from 'node:path';
import { refuse } from './errors.mjs';

export class Space {
  constructor(root) {
    this.root = root;
    this.json = JSON.parse(fs.readFileSync(path.join(root, 'space.json'), 'utf8'));
    const ef = path.join(root, 'executors.json');
    this.executors = fs.existsSync(ef) ? JSON.parse(fs.readFileSync(ef, 'utf8')).executors || {} : {};
  }
  get name() { return this.json.name; }
  get prefix() { return this.json.job_prefix; }
  get owner() { return this.json.owner; }
  get areas() { return this.json.areas || []; }
  // When true, a new job needs a check, or an explicit waiver (job new --no-check).
  get requiresCheck() { return this.json.require_check === true; }
  // Executors the owner lets record the owner's answers given elsewhere (a chat): answers only, never approvals.
  get relays() { return Array.isArray(this.json.relays) ? this.json.relays : []; }
  isRelay(exec) { return this.relays.includes(exec); }
  isOwner(exec) { return exec === this.owner || exec.split('@')[0] === this.owner; }
  canClaim(exec, area) {
    if (this.isOwner(exec)) return true;
    const e = this.executors[exec];
    return !!e && (e.areas.includes('*') || e.areas.includes(area));
  }
  assertCanClaim(exec, area) {
    if (!this.canClaim(exec, area))
      refuse(`${exec} may not claim ${area} jobs in ${this.name}.`, `executors.json lists what each executor may claim; only ${this.owner} can change it.`);
  }
  assertOwner(exec, what) {
    if (!this.isOwner(exec)) refuse(`Only ${this.owner} can ${what}.`, `Ask ${this.owner}: solos ask "<question>".`);
  }
  assertArea(area) {
    if (!this.areas.includes(area)) refuse(`"${area}" is not an area of ${this.name}.`, `Areas: ${this.areas.join(', ')}.`, 2);
  }
  file(...p) { return path.join(this.root, ...p); }
}
