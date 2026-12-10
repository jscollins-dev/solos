// Starting an executor on a job reserved for it: the launch entry in executors.json, one prompt, a Rex tab on the
// executor's machine as its own user in its own checkout. Used by job work, answer and job return.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { refuse } from './errors.mjs';
import { findJob, released } from './jobs.mjs';
import { launchModel, usesModel } from './models.mjs';

const machineOf = e => e.split('@')[1] || '';
// Runs the agent in the executor's checkout: ~ in the path means the executor's home, not the launcher's.
const IN_DIR = 'd=$1; shift; case $d in "~/"*) d=$HOME/${d#"~/"};; esac; cd "$d" && exec "$@"';

export const hasLaunch = entry => !!entry && ['interactive', 'headless'].some(m => Array.isArray(entry[m]) && entry[m].length);

// The prompt every start gives: take the job (start, or resume for one the agent still holds), read it, follow it.
export const promptFor = (space, id, { verb = 'start', why = null } = {}) =>
  `You are working job ${space.name}/${id}. Run \`solos ${verb} ${id}\`, then \`solos context ${id}\`, and follow what they print.${why ? ` ${why}` : ''}`;

// The agent's command from the launch entry `entry[mode]`, with {prompt}, {id}, {space} and {model} filled in.
// Returns { agent, model }, model being { name, id, expensive } or null. Refuses a model the entry cannot take.
export function agentCommand(space, by, entry, job, mode, prompt) {
  const id = job.id;
  const model = launchModel(space, by, entry, job);
  if (model && !usesModel(entry)) refuse(`${by} cannot choose a model: its launch entry has no {model}.`, `Leave the job's model as none (solos job edit ${id} --model none), or add {model} to its launch entry.`);
  if (!model && usesModel(entry)) refuse(`${by}'s launch entry needs a model and none is set.`, `Set "model" for ${by} in executors.json, or solos job edit ${id} --model <name>.`);
  const agent = entry[mode].map(a => a.replaceAll('{prompt}', prompt).replaceAll('{id}', id).replaceAll('{space}', space.name).replaceAll('{model}', model?.id ?? ''));
  return { agent, model };
}

// Starts `by` on job `id` and reports it on ctx.out. mode: interactive (default) or headless.
// A tab left from an earlier session on the same job is closed first: the job is only reserved now, so nothing in it holds a claim.
// why: a line saying why it starts again (a return or an answer), put in the prompt so it is acted on, not missed.
export function startExecutor(ctx, space, id, by, { mode = 'interactive', noRex = false, why = null } = {}) {
  const { out } = ctx; const me = ctx.executor;
  const entry = space.executors[by];
  if (!hasLaunch(entry)) {
    out.set('launched', false);
    out.line(`${by} has no launch entry, so it picks the job up itself on its next wake.`);
    out.next(`${by} runs: solos start ${id}`, 'solos who');
    return false;
  }
  // A released job is the runner's to start (solos runner on the executor's machine): never a second session from here.
  const job = findJob(space, id);
  if (released(space, job)) {
    out.set('launched', false).set('runner', true);
    out.line(`${id} is released to the runner, so the runner on ${by}'s machine starts it; nothing was opened here.`);
    out.next(`solos job show ${id}`, 'solos who');
    return false;
  }
  if (!Array.isArray(entry[mode]) || !entry[mode].length) mode = mode === 'interactive' ? 'headless' : 'interactive';
  const { agent, model } = agentCommand(space, by, entry, job, mode, promptFor(space, id, { why }));
  const remote = machineOf(by) !== machineOf(me);
  const asUser = entry.user && (remote || entry.user !== os.userInfo().username) ? entry.user : null;
  const cmd = [...(asUser ? ['sudo', '-u', asUser, '-H', '--'] : []), 'bash', '-lc', IN_DIR, 'solos-work', checkoutPath(ctx, space), ...agent];
  const host = remote ? (entry.host || machineOf(by)) : null;
  out.set('mode', mode).set('command', cmd).set('host', host).set('model', model?.name ?? null).set('expensive', !!model?.expensive);
  if (model?.expensive) out.line(`Using ${model.name}, an expensive model.`);

  const rex = noRex ? null : rexBin();
  if (!rex) {
    out.set('launched', false);
    out.line(`Start it ${host ? `on ${host} ` : ''}with:`).line('  ' + cmd.map(quote).join(' '));
    out.next('solos who');
    return false;
  }
  const S = host ? ['-S', host] : [];
  const rx = a => execFileSync(rex, [...S, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let old = [];
    if (!sessionNames(rx(['session', 'ls', '--json'])).includes(space.name)) rx(['session', 'new', space.name]);
    else old = windowsLabelled(rx(['window', 'ls', '-s', space.name, '--json']), id);
    rx(['window', 'new', '-s', space.name, id, '--focus=false', '--shell=none', '-c', '/', ...(mode === 'headless' ? ['--keep-open'] : []), '--', ...cmd]);
    // Close earlier tabs only after the new one is open: closing a session's last tab ends the whole session.
    if (old.length) rx(['window', 'close', '-s', space.name, ...old]);
  } catch (e) {
    refuse(`Rex could not open the tab${host ? ` on ${host}` : ''}: ${String(e.stderr || e.message).trim().split('\n')[0]}`,
      `The job stays reserved for ${by}. Retry with solos job work ${id}, or add --no-rex to get the command.`, 4);
  }
  out.set('launched', true);
  out.line(`Started ${by} (${mode}${model ? `, ${model.name}` : ''}) in Rex: session ${space.name}, tab ${id}${host ? `, on ${host}` : ''}.`);
  out.next(`watch it in the Rex app: ${host ? `host ${host}, ` : ''}session ${space.name}, tab ${id}`, 'solos who', `solos job show ${id}`);
  return true;
}

// Closes the job's tabs on the machine of the executor that held it, after the job is finished.
// Best effort: Rex missing or unreachable changes nothing. Returns how many tabs were closed.
export function closeTabs(ctx, space, id, by) {
  const entry = by && space.executors[by];
  const rex = rexBin();
  if (!entry || !hasLaunch(entry) || !rex) return 0;
  const host = machineOf(by) !== machineOf(ctx.executor) ? (entry.host || machineOf(by)) : null;
  const rx = a => execFileSync(rex, [...(host ? ['-S', host] : []), ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    if (!sessionNames(rx(['session', 'ls', '--json'])).includes(space.name)) return 0;
    const tabs = windowsLabelled(rx(['window', 'ls', '-s', space.name, '--json']), id);
    if (tabs.length) rx(['window', 'close', '-s', space.name, ...tabs]);
    return tabs.length;
  } catch { return 0; }
}

function windowsLabelled(json, label) {
  try { return (JSON.parse(json).windows || []).filter(w => w.label === label).map(w => w.window_id); } catch { return []; }
}

// The checkout path from spaces.json as written (so ~ stays the executor's home), else this machine's path.
function checkoutPath(ctx, space) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ctx.config, 'spaces.json'), 'utf8')).spaces || [];
    const s = raw.find(x => x.name === space.name);
    if (s?.path) return s.path;
  } catch {}
  return space.root;
}

function rexBin() {
  if (process.env.SOLOS_REX) return process.env.SOLOS_REX;
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    const f = path.join(d, 'rex');
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch {}
  }
  return null;
}

function sessionNames(json) {
  try {
    const j = JSON.parse(json); const list = Array.isArray(j) ? j : j.sessions || [];
    return list.map(s => s.label || s.name).filter(Boolean);
  } catch { return []; }
}

const quote = s => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
