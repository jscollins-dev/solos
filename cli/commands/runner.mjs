// solos runner [--space <name>] [--once] [--minutes <n>] [--poll <seconds>]: on an executor's machine, works the jobs
// the owner released (solos job go) and the steps planned from them, one headless worker at a time (cli/lib/runner.mjs).
// --once does one turn and exits; without it the runner keeps going, waiting --poll seconds when nothing is ready.
import { Runner, DEFAULT_MINUTES } from '../lib/runner.mjs';
import { SolosError, usage } from '../lib/errors.mjs';
import { writeStdout, writeStderr } from '../lib/out.mjs';

export const meta = {
  name: 'runner', booleans: ['once'], freezeCheck: false, // it checks the freeze before every start, and waits it out
  summary: 'Executor: works the jobs released to the runner, one headless worker at a time.',
  usage: 'solos runner [--space <name>] [--once] [--minutes <time limit per worker, default 60>] [--poll <seconds, default 60>]',
};

const number = (v, name, dflt) => {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!(n > 0)) usage(`--${name} needs a number above 0.`, meta.usage);
  return n;
};

export async function run(ctx) {
  const { args, out } = ctx; const once = !!args.flags.once;
  const minutes = number(args.flags.minutes, 'minutes', DEFAULT_MINUTES);
  const poll = number(args.flags.poll, 'poll', 60);
  const said = [];
  const say = text => { said.push(text); if (!once && !out.json) writeStdout(text + '\n'); };
  const runner = new Runner(ctx.space, ctx.executor, { minutes, say, warn: text => writeStderr(text + '\n') });
  runner.lock();
  const stop = () => { runner.stopWorker(); runner.unlock(); process.exit(143); }; // the session is recorded on the next start
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  process.on('exit', () => runner.unlock());
  try {
    for (;;) {
      const r = await runner.step();
      if (once) {
        if (r.code === 3) throw new SolosError(r.reason, { fix: 'Only the owner can lift it with `solos unfreeze`.', code: 3 });
        out.set('started', r.started).set('job', r.job ?? null).set('ending', r.ending ?? null).set('reason', r.reason ?? null).set('until', r.until ?? null);
        for (const l of said) out.line(l);
        out.next(r.started ? `solos job show ${r.job}` : 'solos jobs', 'solos runner --once   (one more turn)');
        return;
      }
      if (!r.started) await new Promise(res => setTimeout(res, Math.min(poll * 1000, r.wait ?? Infinity)));
    }
  } finally {
    runner.unlock();
  }
}
