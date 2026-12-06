// solos setup: make this machine ready. Safe to run again; it repairs what is missing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { loadSpaces, spaceAllows } from '../lib/config.mjs';
import { git } from '../lib/git.mjs';
import { loadPublic } from '../lib/leaks.mjs';
import { usage, refuse } from '../lib/errors.mjs';

export const meta = {
  name: 'setup', freezeCheck: false,
  summary: 'Makes this machine ready: links solos-config, clones its spaces, installs hooks and the signing key.',
  usage: 'solos setup [--config <path or git url>] [--executor name@host] [--signing-key <ssh private key path>] [--dir <where repos go>]',
};

const cfgDir = () => path.join(os.homedir(), '.config', 'solos');
const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function run(ctx) {
  const { flags } = ctx.args; const out = ctx.out;
  fs.mkdirSync(cfgDir(), { recursive: true });
  const base = path.resolve((flags.dir || path.join(os.homedir(), 'solos')).replace(/^~/, os.homedir()));
  const done = [];

  // 1. Config.
  let config = process.env.SOLOS_CONFIG || (fs.existsSync(path.join(cfgDir(), 'config')) ? fs.readFileSync(path.join(cfgDir(), 'config'), 'utf8').trim() : '');
  if (flags.config) {
    if (fs.existsSync(flags.config)) config = path.resolve(flags.config);
    else {
      config = path.join(base, path.basename(flags.config).replace(/\.git$/, '').replace(/^solos-/, '')); // solos-config clones to <dir>/config
      if (!fs.existsSync(config)) { fs.mkdirSync(base, { recursive: true }); git(base, ['clone', '--quiet', flags.config, config]); done.push(`cloned config to ${config}`); }
    }
  }
  if (!config || !fs.existsSync(config)) usage('No solos-config yet.', 'Pass --config <path or git url of your solos-config repo>.');
  if (!process.env.SOLOS_CONFIG) { fs.writeFileSync(path.join(cfgDir(), 'config'), config + '\n'); }
  done.push(`config: ${config}`);

  // 2. Executor identity.
  const exFile = path.join(cfgDir(), 'executor');
  if (flags.executor) {
    if (!/^[a-z0-9._-]+(@[a-z0-9._-]+)?$/i.test(flags.executor)) usage('Executor looks like name@host, for example claude@laptop.');
    fs.writeFileSync(exFile, flags.executor + '\n');
  }
  const exec = process.env.SOLOS_EXECUTOR || (fs.existsSync(exFile) ? fs.readFileSync(exFile, 'utf8').trim() : '');
  if (!exec) usage('No executor identity for this machine.', 'Pass --executor name@host.');
  done.push(`executor: ${exec}`);

  // 3. Spaces, hooks, signing.
  const hooks = path.join(coreRoot, 'hooks');
  const key = flags['signing-key'] ? path.resolve(String(flags['signing-key']).replace(/^~/, os.homedir())) : null;
  if (key && !fs.existsSync(key + '.pub')) refuse(`No public key at ${key}.pub.`, 'Make one with ssh-keygen -t ed25519 -f <path>.');
  const repos = [config];
  for (const s of loadSpaces(config)) {
    if (!spaceAllows(s, exec)) { // the never-mix rule
      out.line(`- ${s.name}: skipped, ${exec} is not listed for this space`); continue;
    }
    if (!fs.existsSync(path.join(s.path, 'space.json'))) {
      if (!s.repo) { out.line(`! ${s.name}: not checked out at ${s.path} and no repo given in spaces.json`); continue; }
      fs.mkdirSync(path.dirname(s.path), { recursive: true });
      if (git(path.dirname(s.path), ['clone', '--quiet', s.repo, s.path], { allowFail: true }) === null) {
        out.line(`! ${s.name}: could not clone ${s.repo} (no access yet?); rerun solos setup once access is in place`); continue;
      }
      done.push(`cloned ${s.name} to ${s.path}`);
    }
    repos.push(s.path);
  }
  for (const r of repos) {
    git(r, ['config', 'core.hooksPath', hooks]);
    // So git log --show-signature and %G? check against the space's own signers, as CI does.
    if (fs.existsSync(path.join(r, 'allowed_signers'))) git(r, ['config', 'gpg.ssh.allowedSignersFile', path.join(r, 'allowed_signers')]);
    if (key) {
      git(r, ['config', 'gpg.format', 'ssh']);
      git(r, ['config', 'user.signingkey', key]);
      git(r, ['config', 'commit.gpgsign', 'true']);
    }
  }
  done.push(`hooks installed in ${repos.length} repo(s)`);
  if (key) done.push('commits will be signed with ' + key);

  // 4. Local checkouts of public repos (config public.json) get the hooks, so the pre-push leak check runs there.
  const publicRepos = [];
  for (const p of loadPublic(config).repos) {
    if (!p.path) continue;
    // Most machines (agents' included) have no checkout of the public repos; nothing to protect there, so no warning.
    if (!fs.existsSync(p.path) || git(p.path, ['rev-parse', '--show-toplevel'], { allowFail: true }) === null) continue;
    git(p.path, ['config', 'core.hooksPath', hooks]);
    publicRepos.push(p.path);
  }
  if (publicRepos.length) done.push(`leak check installed in ${publicRepos.length} public repo checkout(s)`);

  out.set('config', config).set('executor', exec).set('repos', repos).set('public_repos', publicRepos).set('done', done);
  for (const d of done) out.line('- ' + d);
  const steps = ['solos doctor'];
  if (key) {
    const pub = fs.readFileSync(key + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
    steps.push(`ask the owner to add this line to each space's allowed_signers: ${exec} namespaces="git" ${pub}`);
  } else steps.push('signing: rerun with --signing-key <ssh key> so CI can tell executors apart');
  out.next(...steps);
}
