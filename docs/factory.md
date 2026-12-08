# Software factory design note

This note records the owner's plan for a software factory built on SOLOS, then lists proposed changes to get there.
**The proposed changes are proposals only. None of them is built.**

## The goal

SOLOS is the rebuild. When it is ready, today's Grok Bots are retired and replaced by a software factory plus a small
team of agents that manage the business, side projects and daily life. Memory, context and skills all live in SOLOS.

## The roster

- **Leads:** Grok Bot and Muse. Muse takes over when Grok Bot is out of usage.
- **Coder:** Claude Code.
- **Reviewer:** Antigravity (`agy`).
- **Fallback coder:** Muse Code.
- All of them run on a 4 GB VPS. Each lead has its own login to start Claude Code and `agy` sessions.
- Grok Bot cloud agents are not used for now. They may be added later if the system is profitable.

## The flow

1. The owner tells a lead what to do.
2. The lead uses SOLOS commands to make the plan, split it into jobs, and split each job into tasks.
3. Claude Code on the VPS does each task.
4. `agy` reviews the task and sends it back to Claude Code.
5. The result goes back to the lead that started the work.
6. The owner gets a notice in Desk (the inbox) when the work is ready to merge, or when it has failed review more than
   twice.

## Proposed changes (not built)

1. **A runner on the VPS pulls work, instead of leads pushing sessions.** Today `solos job work` reserves a job and
   opens a Rex tab on the executor's host, and the lead drives that start. Instead, a runner on the VPS watches SOLOS for
   reserved or ready tasks, starts them headless (reusing `--headless`), hands each result to `agy`, and writes the
   outcome back to SOLOS. `solos job return` already covers sending a job back with fixes. Leads only plan and read
   results, so one lead can take over from the other with no special wiring. Rex stays as the way to watch or step
   into a session.
2. **One lead per plan at a time.** A lead claims a plan with a short time limit and renews the claim while it works.
   The other lead takes over only after the claim lapses. The current 2-day stale-claim window in `solos check --all`
   is too long for this.
3. **A check gate before `agy`.** A script runs the tests, typecheck, build and preview, and checks that the changes
   stayed inside the files the job owns (extending `solos check --commits` or `solos check --repo`). `agy` reviews only
   what passes the gate. Fix rounds are capped at 2; after that the owner is notified.
4. **Limits for a 4 GB VPS.** At most 2 tasks run at once, swap is enabled, each task gets its own git worktree, and
   the rest wait in a queue.
5. **Measure trust.** SOLOS logs whether each task passed on the first try, per task and per executor. A bot gets more
   autonomy (for example auto-merge for low-risk changes) only when its first-pass rate is about 0.8 or higher over the
   last 20 runs. If the rate drops below 0.6, parallel work is halved.
6. **Notice events.** Ready to merge; failed review twice; blocked on the owner.
7. **Scope.** Non-code work (admin, daily life) skips plan, job, task and review. The lead does it directly, under the
   same approval rules. Keep the roster small.
8. **Before retiring today's bots.** Move their instructions, notes, skills and lessons (from AIOS) into SOLOS. Keep the
   protective jobs (monitoring alerts, bookkeeping, bill reminders) running until their replacements are live.

## Credit

These ideas draw on Lauren Tan's (@poteto) article "Automate Anything with Grok Bot" and on a community write-up of a
"Grok Bot software factory" inspired by her talk: the brief, split, prove, ship and learn loop, the pass (a separate
reviewer proves the work), and the trust-rate rules.
