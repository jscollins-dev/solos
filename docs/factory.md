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

## The factory loop in SOLOS (proposed, not built)

This section maps the Lauren-style factory loop onto SOLOS: what already exists, and what would need adding. Like the
changes above, it is a proposal. Nothing here is built.

### The loop

1. **Brief.** Before any work, the lead restates three things: GOAL, DONE MEANS and NEVER. Proposal: SOLOS jobs carry
   these as sections. Jobs already have `## Goal` and `## Done means`; a `## Never` section would sit next to `## Proof`.
   PR #4 added the job `check` that `solos job done` runs and saves under `## Proof` (see "Proof" in `spec.md`).
2. **Split.** One owner per file, and no overlapping owned paths across tasks, using SOLOS areas and owned paths. The
   lead shows the plan to the owner and waits for the owner's go before work starts.
3. **Swarm.** The VPS runner gives each task to Claude Code in its own git worktree.
4. **Prove.** The check gate runs the tests, typecheck and a preview with a snapshot, and checks that the diff stays
   within the task's owned paths. Then `agy` reviews as the independent reviewer. The author never reviews its own work.
   On a failure, the exact fixes go back to the coder. After 2 failed rounds, the owner is notified.
5. **Ship.** One small PR per slice goes to the owner's inbox, where the owner can settle it, snooze it or steer it.
6. **Learn.** When the same issue happens twice, it is enforced with code instead of adding prose to an instructions
   file. Order of preference:
   1. A mechanical check that blocks it, such as a lint rule, a test, a type or schema constraint, a git hook or a
      `solos check` rule, so a repeat fails the gate.
   2. Only if it can't be checked mechanically: a SOLOS skill with a script.
   3. Prose in instructions only as a last resort, noted as a candidate to turn into code later.

   Every lesson is recorded with the incident that caused it, and the failed cases are rerun to confirm the new check
   catches them. A proposed fix is kept only if the pass rate rises. Background routines watch the factory: a weekday
   friction scan and a Monday waste audit. This is Lauren Tan's "encode lessons in structure" principle.

### Two loops

- **Fast loop:** agents doing tasks (brief, split, swarm, prove, ship).
- **Slow loop:** routines running in the background (the learning step, the friction scan, the waste audit).

### Trust rules

T is the first-pass gate rate: the share of tasks that pass the check gate and review on the first try, counted over
the first k tries.

- **Scale:** add parallel work only if T ≥ 0.8 over the last 20 runs and the other slices did not drop.
- **Shrink:** if T < 0.6, halve parallel work, and fix the codebase, lint and CI before changing prompts.
- **Lessons:** when the same issue happens twice, prefer a mechanical check, then a skill with a script, then prose
  (see "Learn"). Keep a proposed check or skill only if the pass rate rises when the failed cases are rerun.
- **Useful work:** with c = the cost of a bad PR in units of a good PR, more workers only help when T > c / (1 + c).
  For example, c = 3 needs T > 0.75.

### Role mapping

Every role has one job and one anti-job.

| Role | Who | One job | Never (anti-job) |
|---|---|---|---|
| Lead | Grok Bot or Muse | Splits the work and routes it | Never codes |
| Engineer | Claude Code (Muse Code as fallback) | Does the tasks | Never merges |
| QA | The check gate plus `agy` | Proves the work | Never reviews its own work |
| Bot designer | Whoever designs the new team | Designs and changes the agents | Not set yet |
| Scout (later) | | Reads X | Never posts |
| Herald (later) | | Drafts release notes | Never sends |

### The ten setup questions

1. What is each agent's one job?
2. What does it never do?
3. Who splits the work, and who owns each file?
4. How does it prove it is done?
5. Who reviews it? Never the author.
6. Which actions need the owner's OK (billing, auth, migrations, sending mail)?
7. What repeats, and how is it enforced? Prefer a mechanical check (lint, test, type or schema constraint, git hook,
   `solos check` rule), then a SOLOS skill with a script, and prose in instructions only as a last resort.
8. What runs on a schedule?
9. What is shared (the vault, the one machine), and who can touch it?
10. How is the whole factory evaluated? T per week.

### Growth path

1. Start with a lead and one engineer.
2. Add more engineers and QA.
3. Add the scout and the herald.

Climb a step only when T ≥ 0.8.

## Credit

This note draws on Lauren Tan's (@poteto) article "Automate Anything with Grok Bot" and on a community write-up of a
"Grok Bot software factory" inspired by her public talk: the brief, split, swarm, prove, ship and learn loop, the pass (a
separate reviewer proves the work), the role roster, and the trust-rate rules and maths. The loop, the roster and the
maths in that write-up are its author's own framing, not Lauren's own notes. The order for encoding lessons under
"Learn" is Lauren Tan's "encode lessons in structure" principle.
