# SOLOS core spec (v0)

The contract every part of the `solos` command follows. Code that disagrees with this file is wrong, or this file needs a change first.

## Words

- **Config:** the owner's private install repo (`solos-config`). Holds `spaces.json`, `freeze.json`, `box.json`, `rules/`, `leak-check.txt`, `public.json`, `repos.json`.
- **Space:** one repo of work (`solos-<name>`), with `space.json` at its root.
- **Executor:** who runs a command, as `name@host` (for example `claude@laptop`). The owner is the executor named in `space.json` `owner` (for example `sam`).
- **Job:** one markdown file with flat frontmatter. One job, one holder.
- **Claim session:** a random id made by `solos start`, so one executor running several workers can tell its claims apart.

## Finding things

| What | How |
|---|---|
| Config | `$SOLOS_CONFIG` (a path), else the path in `~/.config/solos/config` |
| Space | `--space <name>`; else the job or scope named in the first argument (`B12` by its prefix, `bakery/B12`, `bakery/marketing`); else the nearest `space.json` above the current folder; else the only space checked out here; else refuse and ask which |
| Executor | `$SOLOS_EXECUTOR`, else the first line of `~/.config/solos/executor`, else refuse |
| Local state | `$SOLOS_STATE` (a folder), else `~/.local/state/solos` |
| Today | `$SOLOS_TODAY` (YYYY-MM-DD, for tests), else the local date |

`spaces.json` (config root): `{ "spaces": [{ "name", "repo", "path", "prefix", "executors" }] }`. `prefix` records the space's job prefix so names and prefixes can be checked for clashes even where a space is not checked out. `executors` (optional) lists who may have a checkout of that space, by executor or by user name (`claude` covers `claude@box`); `solos setup` never clones a space for anyone not listed.

Commands that name a job work from any folder. Listing commands take a scope: `solos jobs` lists every space checked out here (or just the space whose folder you are in), `solos jobs bakery` one space, `solos jobs bakery/marketing` one area; `solos who` the same. `solos job new bakery/marketing "<title>"` creates a job from anywhere; `--area` still works inside a space. `--goal "<text>"` on `job new` or `job edit` sets the goal; `--goal` alone opens `$SOLOS_EDITOR`, `$VISUAL` or `$EDITOR` (vi), starting from the current goal, so long briefs are not pasted as one line.

Space names and job prefixes are unique across `spaces.json`. A prefix is one to three capital letters chosen freely, not taken from the name: `bakery` can be `B` and `books` `BK`, and `B12` and `BK12` cannot be confused. `solos space new <name> --prefix <letters> --areas a,b [--repo <empty repo>]` refuses a clash, creates the checkout, pushes it and records it in `spaces.json`. `solos space prefix <space> <letters>` (owner) renames every job (`B12` becomes `X12`, parents too) while no job is claimed; old commits keep the old ids. `solos space list` shows names, prefixes and checkouts; `solos doctor` fails on a shared prefix.

Local claim records live in `<state>/claims/<space>/<id>.json`: `{ "id", "space", "executor", "session", "claimed_at" }`. They are the machine's memory of which claims it holds. The job file is the truth; a local record without a matching job claim is stale and is removed when seen.

## Files

### `space.json`

```json
{
  "name": "bakery",
  "title": "Corner Bakery",
  "job_prefix": "B",
  "core": "0.1.0",
  "format": 1,
  "owner": "sam",
  "areas": ["finance", "marketing"],
  "digest_to_model": true
}
```

### `executors.json` (space root)

```json
{
  "executors": {
    "claude@laptop": { "areas": ["*"], "tier": "build", "ship": false, "max_workers": 3 },
    "helper@server": { "areas": ["marketing", "ops"], "tier": "read", "ship": false, "max_workers": 1 }
  }
}
```

An executor not listed may not claim. `"*"` means every area. The owner is always allowed.

An executor that runs in a terminal SOLOS can start also has a launch entry, used by `solos job work`:

```json
"claude@server": {
  "areas": ["*"], "tier": "build", "ship": false, "max_workers": 3,
  "user": "claude", "host": "server",
  "interactive": ["claude", "{prompt}"],
  "headless": ["claude", "-p", "--allowedTools", "Bash(solos:*),Bash(git:*),Read,Edit,Write", "--output-format", "json", "{prompt}"]
}
```

- `user`: the account it runs as. When it differs from the account starting it, the command runs through `sudo -u <user> -H`.
- `host`: how the owner's machine reaches the executor's machine, as a Rex host label. Defaults to the part after `@`.
- `interactive`, `headless`: the command, with `{prompt}`, `{id}`, `{space}` and `{model}` filled in. Never put a secret here. `headless` is what `solos runner` starts with nobody watching, so it names the tools and commands the agent may use and everything else is denied; it never carries a flag that skips the agent's permission checks. The example above is a guardrail with holes, not a sandbox: `Bash(git:*)` and `Bash(solos:*)` can each run any command.
- `limit` (optional, for the runner): `{ "pattern", "minutes" }`. `pattern` is a regular expression that, found in the last 20 lines of a worker that exited non-zero, means the executor is out of usage; the runner then pauses it for `minutes` (default 30).
- `report` (optional, for the runner): where the numbers for a runs line are, as dotted paths into the JSON the agent prints last: `{ "tokens_in": "usage.input_tokens", "tokens_out": "usage.output_tokens", "cost": "total_cost_usd" }`. A number it cannot find is null.
- `model`, `models`: the default model and the short names the executor accepts, each a model id or `{ "id", "expensive", "max_jobs" }`.

Models. A job's `model` field (optional; `none` means the executor's default) picks the model whenever an agent is started on it: `job work`, `job answer`, `job return`. Set it with `job new --model`, `job edit --model`, `job work --model`, `job answer --model` or `job return --model`; it stays with the job. Unknown names are refused. An expensive model is never a default, only the owner may choose one and only with `--expensive`, and at most `max_jobs` (default 1) active jobs may use it at once; `job work` checks that before reserving. A model for an executor whose launch entry has no `{model}` is refused. The reservation records the model: `Reserve B12: for claude@server (opus)`.

```json
"model": "opus",
"models": { "opus": "claude-opus-5-5", "sonnet": "claude-sonnet-5-5",
            "fable": { "id": "claude-fable-5-2", "expensive": true, "max_jobs": 1 } },
"interactive": ["claude", "--model", "{model}", "{prompt}"]
```

`solos job work <id> [--by <executor>] [--headless] [--no-rex]` (owner only) reserves an open job for the executor (`claimed_by` the executor, `claim_session: handoff`, event `reserved`), checking its areas, freeze and `max_workers`. It then opens a Rex tab named after the job, in a Rex session named after the space, on the executor's host, running the launch command in the executor's checkout (the space's path in `spaces.json`, where `~` is the executor's home) with this prompt:

> You are working job bakery/B12. Run `solos start B12`, then `solos context B12`, and follow what they print.

Without Rex, or with `--no-rex`, it prints the command instead. An executor with no launch entry is only reserved; it runs `solos start` on its next wake. The agent's `solos start` turns the reservation into its claim. Without `--by`, the one executor with a launch entry that may claim the job's area is used.

### `.solos/next-id` (space root)

One line: the next job number, for example `109`. Allocation edits this file in the same commit that creates the job, so two agents allocating at once conflict in git and the loser retries.

### Job file

Path: `areas/<area>/jobs/<ID>-<slug>.md`, or `projects/<slug>/jobs/...`, or `clients/<slug>/jobs/...`. Finished jobs move to the sibling `jobs/done/` or `jobs/dropped/` folder. A job is found by id anywhere in the space; ids are unique per space.

```
---
id: B12
title: Book the oven service
status: open
area: development
pipeline: none
project: none
client: none
parent: none
depends_on: none
review_of: none
priority: 2
review: none
updated: 2026-12-05
next: Start with the Turnstile check
waiting_on: none
claimed_by: none
claimed_at: none
claim_session: none
---
# B12, Book the oven service

## Goal

## Done means

## Checkpoints
```

The body has `## Goal`, `## Done means` and `## Checkpoints`. Two sections are optional and written only when there is something to put in them: `## Never`, after `## Done means`, lists what the work must not do (`job new --never`, `job edit --never`; `solos context` prints it, and a child's context prints its parent's too; see Pipelines for how `job plan` copies it), and `## Proof`, above `## Checkpoints` (see Proof). A job file with neither is complete.

Field order is fixed as above; `step` and `gate`, written only on jobs `solos job plan` makes, come between `review_of` and `priority`. Values are single-line strings. `none` means empty. `model`, `depends_on`, `review_of`, `step`, `gate` and `check` are optional, since older job files lack them. `check`, when present, comes after `next`. `run` is written last, and only while the owner has released the job to the runner (see The runner).

| Field | Values |
|---|---|
| status | `open`, `in-progress`, `waiting`, `blocked`, `review`, `done`, `dropped` |
| depends_on | `none`, or ids of jobs in the same space this job waits for, as `B10, B11`. Optional: a file without it has none. |
| review_of | `none`, or the id of the job in the same space whose work this job reviews, as `B10`. Optional. |
| step | `none`, or the pipeline step this job was planned from (`solos job plan`). Optional. |
| gate | `none`, `owner` or `ship`: the job's review is the owner's, never an orchestrator's. Optional. |
| priority | `1` (high), `2`, `3` |
| review | `none`, the owner's name, for example `sam`; or, once a child job is submitted, the executor holding its parent (see Routing) |
| check | `none`, or one shell command, written after `next`. Optional. `job done` runs it; see Proof. |
| run | `runner`, or absent: the owner released the job to the runner (`solos job go`). Optional, last. |
| waiting_on | `none` unless status is `waiting` or `blocked`; then who or what, for example `sam`, `supplier` |
| claimed_by / claimed_at / claim_session | all `none`, or all set. Only `in-progress`, `waiting`, `blocked`, `review` jobs may be claimed. |

Status transitions (anything else is refused):

| From | To | Command |
|---|---|---|
| open | in-progress | `start`, `next` |
| in-progress | waiting | `ask`, `job edit --status waiting --waiting-on <who>` |
| in-progress | blocked | `job edit --status blocked --waiting-on <what>` |
| waiting, blocked | in-progress | `job answer` (owner), `resume`, `job edit --status in-progress` |
| waiting, blocked | open | `job answer` (owner) on a job nobody holds |
| in-progress | review | `job done` when `review` is set |
| review | done | `job approve` (owner) |
| review | in-progress | `job return` (owner) |
| open, in-progress, waiting, blocked | done | `job done` (no review) |
| open, in-progress, waiting, blocked, review | dropped | `job drop` |
| done, dropped | open | `job reopen` (owner) |

Commands are grouped by who runs them: `solos job <verb>` for what the owner does to jobs (`new`, `edit`, `show`, `work`, `answer`, `approve`, `return`, `drop`, `reopen`, `take`), plain `solos <verb>` for the steps an agent runs while working (`start`, `context`, `resume`, `checkpoint`, `ask`, `end`, `handoff`).

An agent's `job done` and `end` refuse while its checkout has uncommitted work, so nothing is left behind for the next session; the work goes in its own commits with a `Job:` trailer. Nobody types into an agent's session. `job approve`, and the owner's `job drop`, close the job's tab on the executor's machine. `ask` leaves the job waiting and reserved for the asker (`claim_session: handoff`, the claim time kept) and tells the agent to stop. `job answer` records the answer, sets the job in progress and starts the reserved executor again from its launch entry, as `job work` does; `job return` does the same after a review. A tab left from the earlier session is closed first. `--no-start` only records. `start` or `resume` takes up a reservation with a fresh session; until then, work commands on it are refused.

`job return` sends the job back reserved for its holder (`claim_session: handoff`), so the holder's next `solos start`, or the owner's `solos job work`, takes it up with a fresh session. Done and dropped jobs are not edited; the owner reopens them first.

### Proof

`check` is one shell command, the runnable part of "done". The prose under `## Done means` is not run. Set it with `solos job new ... --check "<command>"` or `solos job edit <id> --check "<command>"`, and clear it with `--check none`. Once a job has a check, only the owner may change or clear it (as only the owner turns review off); the holder may add one to a job that has none, and a supervisor may not change it either, since the CLI lets only the holder or the owner edit a job. CI refuses a change by anyone else (rule 9). A job with no check (the field missing, or `none`) is finished exactly as before.

`solos job done` runs the check when it finishes the job or submits it for review, in that same commit. For an executor (anyone but the owner) the check is a gate: see below. The command is `sh -c` of the field, in the space checkout, with no standard input, as the person who runs `job done`, with their environment. It may run for 120 seconds (`SOLOS_CHECK_TIMEOUT`, seconds, from 1 to 3600; anything else is 120). Past that it is killed and the exit is 124 with `timed_out: true`. `timeout` kills the process group, so children die too; if `timeout` is not installed, only the command itself is killed. A check that runs `solos job done` is refused, so a check cannot finish the job itself.

The output and exit status are written under `## Proof`, above `## Checkpoints`, replacing any earlier proof:

```
exit: 0
command: npm test

stdout:
  ...
```

Each saved stream is cut at 32,000 characters. Before it is written, text that matches the secret scan is replaced with `[redacted]`, so a key the command prints does not land in the job. Lines of output are indented, so a line the command prints cannot end the section. Files the check creates stay in the worktree; `job done` commits the job file only. A non-zero exit is always saved under `## Proof`. Approval does not read the proof.

**The gate.** A check passes only on exit 0; a timeout (exit 124) fails. When an executor's check fails, `job done` exits 1 and the job does not move to `done` or `review`. Nothing but the job file changes, and it is committed and pushed with the failed proof and a history line `- <time> <executor> (gate): check failed (exit N), failure K of 3`. The message names the check and its exit, points at `## Proof` for the output (not printed, since it may have held a secret), and says to fix the work, commit it and run `job done` again; a checkpoint since the failure is not needed. The job stays `in-progress` and held. The commit's event is `gate-failed`, with no `For:`.

The third failure in a row does not go back to the holder: the job becomes `waiting`, `waiting_on` its supervisor (the holder of its parent when that is not the owner or the executor itself, otherwise the owner), reserved for the holder as `ask` does, with the history line `(gate): escalated: check failed (exit N) 3 times, <who> decides`, the event `escalated` and a `For:` trailer naming the supervisor. The agent is told to stop. `solos inbox --for <who>` lists it as a job waiting on them, and their `job answer` starts the holder again.

The count is read from the job's own `(gate)` history lines, so no field holds it and it follows the job when it is handed to another executor. Those lines cannot be edited by the holder: CI refuses a commit that removes or reorders a `gate`, `answer`, `returned` or `reopened` line, adds one that the command which writes it would not, or adds one in a name other than its signer's (rule 9 below). A job that is `blocked` when it fails the third time becomes `waiting` on the supervisor like any other; what it was blocked on is replaced.

The count restarts only on an `(answer)`, `(returned)` or `(reopened)` line written by the job's supervisor or by the owner, either directly or through a listed relay speaking for the owner. The supervisor is the one the job escalates to, read when `job done` runs from the job's `parent` (which is set when the job is created and never changed by a non-owner). A relay speaks for the owner with `job answer --relayed-from <owner>`, which writes `relayed from <owner>: ...` in the relay's name; it counts only when the relay is in `space.json` `relays`. Every other answer, return or reopen is recorded and leaves the count where it was: a colleague answering a question the holder put to them, and the holder itself. After a restart the next failure is failure 1. A `job return` restarts the count because `job done` sets the reviewer to the supervisor, or to the owner for an owner or ship gate. A reviewer who is neither still returns the job, but the return does not restart the count. That happens when the parent changes hands after the job was submitted: the earlier holder of the parent is then no longer the one the job escalates to, and letting someone else restart the count would let any colleague wipe it. The same holds for an answer from a parent's earlier holder. In both cases the next failure can escalate sooner, never later. An escalation alone does not end the count, so a supervisor who moves the job on without answering (`job edit --status in-progress`) gets it straight back on the next failure.

The owner is not stopped: the owner's `job done` on a failing check saves the failed proof, prints that the check failed, and finishes the job as for a passing one (`check.exit` in `--json` shows it). A job with no check, or a job file older than `check`, has no gate.

### Dependencies

`depends_on` lists the jobs a job waits for, so work can run in order (a later `solos job plan` sets it from a pipeline step's `after:`). Set it with `solos job new ... --depends-on B10,B11` (a comma list; the flag may also repeat) or `solos job edit <id> --depends-on B10,B11`, and clear it with `--depends-on none`; edits follow the usual rules (the holder or the owner, or anyone who may claim an unclaimed open job). Refused: an id that is not a job in this space, a job from another space, the job itself, and anything that would make a cycle.

`review_of` names the one job whose work this job reviews (a later `solos job plan` sets it from a step's `review_of:`). Set it with `solos job new ... --review-of B10` or `solos job edit <id> --review-of B10|none`, under the same rules and refusals as `--depends-on`; cycles are checked through both fields together.

A job is **ready** when every dependency is `done` and, for a review, the job it reviews is in `review` or `done` (the work exists to be looked at). A dropped or missing dependency or reviewed job will never get there, so the job is **stuck** until the owner edits its dependencies or reopens the dropped job; wherever it shows, it says so. One rule serves `next`, `start`, `job work`, `jobs`, `job show` and `inbox` (`cli/lib/deps.mjs`).

**A different worker.** An executor may not claim, be reserved (`job work`) or be handed (`handoff`) a review of a job it worked on: one it holds or held, as the job file shows (`claimed_by`, its checkpoints, `done` lines and questions, and `reserved`, `handoff` and `taken` lines naming it). `solos next` skips such reviews; `start` refuses, saying why. The owner is exempt.

- `solos next` claims only ready jobs. `solos start` and `solos job work` refuse an open job that is not ready, naming each unfinished dependency and its status; there is no override, the owner edits the dependencies instead. Taking up a job already under way (a reservation after an ask or a return) is not checked again.
- `solos job show` lists each dependency with its status (JSON `depends_on`: `[{ id, status }]`, `review_of`: `{ id, status }` or null, `ready`, `stuck`), and for a parent, its children with their status (JSON `children`: `[{ id, title, status, step, holder }]`). `solos jobs` marks a review `[review of B10]`. `solos jobs` marks unfinished jobs `[not ready: waits on B10]` or `[stuck: B10 dropped]` (JSON `ready`, `stuck`, `waits_on_jobs` per job); `solos jobs --ready` lists only open jobs that are ready.
- `solos inbox` lists a job reserved for you that is not ready apart from the jobs to start (JSON `not_ready`), and gives the owner each open job that is stuck (kind `stuck`).
- `solos check` reports a dependency or reviewed job that is not a job id in the space, that does not exist, or that is the job itself, a `gate` other than none, owner or ship, and each cycle once.
- `solos space prefix` renames the ids in `depends_on` and `review_of` with the jobs.

### Pipelines

A pipeline is a folder `areas/<area>/pipelines/<name>/README.md` (name: lowercase letters, digits, dashes). Its frontmatter has a `title:` and a `steps:` list, one step per line in flow-map style; its body says how each step is done. `templates/pipeline/README.md` is an example.

```yaml
---
title: Move a site to a new stack
steps:
  - { id: archive, title: Archive the old site }
  - { id: build, title: Build the new site, after: [archive], model: sonnet }
  - { id: code-review, title: Code review, review_of: build }
  - { id: preview, title: Send the preview to the client, after: [code-review], gate: owner }
---
```

A step has `id` (lowercase letters, digits, dashes; unique in the file), `title`, and optionally `after: [ids]`, `review_of: <id>`, `gate: owner|ship`, `model` and `check: "<command>"` (the child's `check`; one shell command in one line, so quote one that holds `, word:`; `solos check` reports an empty `check:` and an unquoted list or map). This is not general YAML: a comma ends a value only where a `key:` follows, so titles may hold commas; quote a title holding `, word:`. `after` and `review_of` name steps in the same file, and steps may not wait on each other in a cycle. `solos check` reports every problem in every pipeline file in the space as `path:line: problem`, and a pipeline folder without a README.md.

A job uses a pipeline from its own area: `solos job new ... --pipeline <name>` or `solos job edit <id> --pipeline <name>|none` (refused if there is no such pipeline in the area).

**Pipelines are the owner's.** Only the owner adds, changes, moves or deletes a pipeline file (the `README.md`; rule 4 under "Signatures"). Anyone who may edit a job may set its first pipeline, one that has none or `none`, since every pipeline to choose from is the owner's. The exception: on a job that has children planned from steps (so the owner has cleared its pipeline), only the owner sets one again (`job edit` refuses; so does CI), or its holder could adopt the pipeline the owner gave one of those children and count that child as planned. Once set, only the owner changes or clears it.

**Every step is planned before the job is finished.** `solos job done` refuses a job while its pipeline has a step with no child, naming them (a child counts for a step when it has that `step` and its `pipeline` is the job's; a dropped child counts), and also while the pipeline file has problems. This holds for the owner too, who can take the pipeline off with `job edit <id> --pipeline none`. A step added after planning is planned before the job finishes. A job planned from a step (`step` set) carries its parent's `pipeline` as a record, so while the two are the same it has nothing of its own to plan. If they differ (the owner gave the child another pipeline, or changed or cleared the parent's), the child counts for no step of the parent, so `job plan` on the parent plans the parent's pipeline afresh, and the child plans its own before it finishes like any job; the owner can take it off with `job edit <child> --pipeline none`. A job with no pipeline, `none`, or a name with no file in its area has no steps.

`job approve` looks again, since a pipeline can gain a step while a job is in review: it refuses, for the owner too, while the pipeline has a step with no child (or problems), and while a child planned from a step is still open. Like `job done`, it needs a committed checkout from anyone but the owner: it reads the pipeline file there, and CI reads what is committed.

**What a step gives a child is the owner's.** Once a job has `step`, only the owner changes its `depends_on`, `review_of`, `pipeline`, `check`, `review`, `gate` or `step` (`job edit` refuses; so does CI), and only the owner drops it (`job drop` refuses; so does CI). A dropped step child was therefore dropped by the owner, which is why it still counts as planned. The one exception is `review`: when a step child is finished, `job done` routes `review` to its reviewer (below).

`solos job plan <id> [--expensive]` (the job's holder or the owner; needs a push) creates one child job per step, in one commit with event `planned` on the parent and ids allocated together, and prints a table of id, step, depends on, review of and gate. Each child has `parent` the job; the parent's area, client, project, priority and `pipeline`; `title` from the step; `depends_on` from `after` and `review_of` from `review_of` (as the children's ids); `step` the step id; `gate` from the step; `model` from the step (checked as `--model` is, so an expensive one needs the owner and `--expensive`); `check` from the step (`none` when the step has none); the parent's `## Never` section, copied as it is at that moment into each child made by this run; and a goal naming the step and the pipeline file. `review` is set to the owner on gate steps and on steps another step reviews, so that work stops in `review` where its reviewers can see it; at `job done` routing sends a reviewed step to the parent's holder (below), but a gate always to the owner. `gate: ship` is recorded for `solos ship` and otherwise behaves as `owner` for now.

`job plan` refuses while the pipeline file differs from the last commit (changed, staged or untracked), naming it: commit it first.

Planning again adds only steps that no child of the job with the job's `pipeline` (in any status, dropped included) has as its `step`, so a pipeline that gained a step can be planned again, and a job the owner gave another pipeline gets every step of it, whatever the ids; new steps depend on the existing children's ids. Existing children are not changed when their step or the parent's Never changes, so planning again never repeats a Never in them; only a step planned later gets the Never as it then is. This includes gates: a `gate` the owner adds to a step after planning does not reach the child already made. To gate that child, the owner sets `gate: owner` and `review: owner` in its file and commits (`job edit --review` is not enough: when the child is finished, a step with no gate is routed to the parent's holder). A pipeline file with problems is refused whole, listing them; so are a job with no pipeline, one not in the job's area, and a finished job. Each child's `solos context` includes the pipeline file (from `pipeline`), and a review's includes the title, status, goal and last line of the work it reviews.

Checkpoints are appended under `## Checkpoints` as `- YYYY-MM-DD HH:MM executor: text`. Notes as `- YYYY-MM-DD HH:MM executor (note): text`. Answers as `- ... owner (answer): text`.

### The runner

The owner releases a job with `solos job go <id>` (owner only), which sets `run: runner` on it; `solos job go <id> --stop` takes the field off again. Nobody else sets or clears it (rule 9 and the allowlist's `go` entry, which is the owner's). A job released this way, and each job planned from a step of it (`step` set, `parent` the released job), is released. A child made by hand and a child of a step child are not.

`solos runner [--space <name>] [--once] [--minutes <n>] [--poll <seconds>]` runs on an executor's machine, as that executor (never the owner, never with `sudo`), in its checkout of the space. Each turn it:

1. Records a session left by a runner that died: what is left of its worker is stopped and its runs line says `cut-short`.
2. Finishes putting the checkout back, if a session's end could not. Starts nothing while the checkout cannot be used or has uncommitted changes, while the remote cannot be reached or the checkout cannot be brought up to date, or while the executor is frozen; it says why. Under `--once` a freeze exits 3.
3. Pushes runs lines waiting on the machine (below), then starts nothing while the executor is paused for its usage limit.
4. Picks one job: first a job it owes a restart, then the best released job this executor may take, by priority and then the oldest: open, unclaimed and ready, or reserved for this executor (after an answer or a return). It skips a review of work this executor did, a job whose last worker never took it (until the job changes), and anything at all while the executor's claims elsewhere already fill `max_workers` (it names those claims). A job whose release does not stand, or whose launch command is refused, gets one note and is passed over.
5. Starts the executor's `headless` entry in its own process group, with the usual prompt (`solos start`, or `solos resume` for a restart), waits for it, and reads the job.

**What the runner trusts.** The runner acts on `main` with nobody watching, and CI only objects after a push, so it checks for itself. It starts or resumes a job only when the release it relies on (the job's own, or its parent's for a step) was set by a commit the owner signed, and every commit from that one to HEAD passes the `solos check --commits` rules. The keys and the owner's name it believes are `allowed_signers` and `space.json`'s `owner` as first listed, changed since only by commits the owner signed. Otherwise it starts nothing under that release, says which commit failed and leaves one note on the job; the owner looks, then releases again (`job go --stop`, then `job go`). Known limit: whatever was already there when the owner released is covered by the release.

**After a session.** A session starts only on a clean checkout, and afterwards the runner puts the checkout back: on its branch, clean and able to take its upstream. Commits that rebase onto the remote and pass `solos check --commits` are the worker's work: they stay, and are pushed. Everything else is saved before anything is reset, and the job gets a note saying what and where: uncommitted changes (a half-done merge or rebase included) in a git stash named `solos runner: <id> <start>`; commits that fail the check, do not apply, include a merge or are not on the branch under `refs/solos-runner/<id>-<start>` (a second one ends `-2`). The runner drops neither. Nothing is touched while the remote cannot be reached; the runner tries again each turn.

**Git settings.** The runner captures every git setting in effect in the checkout (repo, included files, global and system) before a session, and compares them after it. Any difference makes the checkout unusable: nothing is fetched or pushed from it, no temporary clone is made, and nothing is sent from the space. The notes, questions and runs lines owed wait in the state file, across restarts, and go out on the first turn after the settings are put back; until then each turn names the changed keys, never their values, on stderr. The one difference ignored is `branch.<name>.remote`, `.merge` and `.rebase`, which ordinary git commands write; of these the runner restores `.remote` and `.merge` of its own branch, passing the remote name and branch ref to `git config` when they differ. The runner never repairs any other setting. A person changes settings only while no session is running: a change during one is held like a worker's, and a change between sessions is simply what the next session starts from.

**When the checkout cannot be used** for another reason (a file that cannot be stashed, a repository left inside it, a damaged index, or anything else that stops git), the runner leaves it as it is and starts nothing there. What it owes a job still arrives: having checked that the settings are what they were, it runs `solos note` or `solos ask` as the executor in a fresh temporary clone, and removes the clone. The clone reads the user's own git config as the checkout does; the checkout's repo settings and URL are written into the clone's `.git/config`, so none of them is a process argument. Clones live in the runner's state folder, and one left by a killed runner is removed at the next start. A held job it cannot resume is asked about at once (a usage pause runs out first). Runs lines wait until the checkout works.

**Unfinished parents.** The runner starts or resumes no worker on a job while its pipeline has a step with no child job, or a step child that is still open. Steps with no job get one note on the parent saying to plan them. Open steps get none. The steps are taken as usual, and the parent once they are all closed. Children made by hand do not count.

**What is shown.** Everything the runner prints, notes or logs is redacted by the secret scan's rules, captured credential, HTTP and ssh settings are cut out, and URLs lose their user and password. The state file is mode 600 and holds captured settings only while a session runs or the checkout is waiting to be put back.

One worker at a time, and one runner per executor per space on a machine (a lock in the state folder). Without `--once` it goes on, waiting `--poll` seconds (default 60) when nothing can start. A worker runs for at most `--minutes` (default 60); then its process group is killed.

How a worker ends, and what the runner does next. The usage limit is checked first:

| Ending | When | Then |
|---|---|---|
| `limit` | the executor's `limit` pattern is in the last lines of a worker that exited non-zero | One note on the job says it is paused and until when; status and claim stay. Nothing starts for the executor until then (this survives a restart of the runner), then the job is resumed. It costs no restart and asks nobody. A second limit right after resuming adds no second note. |
| `done`, `review`, `waiting`, `dropped` | what the job became (`waiting` covers blocked) | Nothing. |
| `crashed`, `gave-up`, `timed-out`, `cut-short` | the job is still in progress and held (exit non-zero, exit 0, the time limit, the runner died) | Started once more with `solos resume`. The second time, `solos ask` puts it to the supervisor with what happened. |
| `unclaimed` | the worker never took the job | A note on the job, and the job is skipped until it changes. (After `cut-short`, no note.) |
| `moved` | someone else holds it now | Nothing. |

A job released while a worker runs on it and then stopped keeps its worker until that ends; nothing more starts on it until it is released again. A freeze during a session stops the worker's own solos commands; the runner records the session but pushes nothing and starts nothing until the freeze is lifted. Logs of each session's output go to `<state>/runner/<space>/<executor>/logs/`, with secrets redacted; they are never committed. `job answer`, `job return` and `job work` on a released job record what they record and start nothing: the runner picks the job up.

**Runs files.** When a session ends, the runner appends one line to `.solos/runs/YYYY-MM.jsonl` (the UTC month of the commit's author date, which the runner sets to the moment it writes the line) and commits it alone with event `ran` and `Job:` the session's job. A line holds exactly these fields, in this order: `job`, `executor`, `model` (the model id it started, or null), `start`, `end` (UTC, to the second), `ending` (one of the table above), `tokens_in`, `tokens_out`, `cost` (from the executor's `report`, else null). No free text, output or environment (CI also refuses a line that is not exactly its fields re-serialised in that order, such as one with a repeated key), and job files are not touched. A line that cannot be pushed waits in the state folder and is appended on a later turn, one commit each, so none is lost and the checkout is never left conflicted (two runners appending at once both push after a rebase).

CI (rule 10) allows a non-owner to change a runs file only by `ran`: lines added at the end of that month's file and nothing else in the commit, from an executor in `executors.json`, each line with exactly those fields, naming the signer as its executor and the commit's `Job:`. Earlier lines never change, and only the owner deletes or moves a runs file. A hand commit, another event, or a merge that touches one is refused.

### `freeze.json` (config root)

```json
{ "all": null, "executors": { "helper@server": { "why": "runaway", "at": "2026-12-05T10:00:00Z" } } }
```

`all` is `null` or `{ "why", "at" }`. Every command except `doctor`, `show`, `jobs`, `who`, `bulletin`, `context`, `freeze`, `unfreeze`, `leak-check` checks it first (after a best-effort `git pull` of config) and refuses with exit code 3 if this executor is frozen.

## Commits and trailers

Every commit `solos` makes:

```
<Event> B12: <text>

Job: B12
Event: <event>
Area: development
Space: bakery
Executor: claude@laptop
Session: <claim session or none>
Via: solos
```

Events: `created`, `planned`, `claimed`, `checkpoint`, `asked`, `answered`, `edited`, `released`, `handoff`, `reserved`, `taken`, `note`, `done`, `review`, `approved`, `returned`, `dropped`, `reopened`, `gate-failed`, `escalated`, `go` (the owner's release to the runner), `ran` (a runs line), `frozen`, `unfrozen`, and for spaces `space`, `prefix`, `spaces` (with `Job: none`).

Commits that need someone to act carry a `For:` trailer naming them (an executor, or the owner's name): `asked` (who answers), `review` (who decides), `answered` and `returned` (the holder, who starts again), `reserved` and `handoff` (who starts), `escalated` (the supervisor who decides after a third failed check; `gate-failed` has none: the holder fixes it). An agent that watches git needs only to fetch and look for `For: <itself>`; `solos inbox [--for <executor>]` lists the same things from the job files: questions, reviews and jobs reserved for it.

Waiting on a person. A job that is waiting or blocked on a person (the owner, or an executor in `executors.json`) moves on only through that person's answer: its holder may still checkpoint, note and `end`, but `job edit --status`/`--waiting-on` and `job done` are refused until `job answer` (or `resume` after an answer). A job waiting on a thing (`--waiting-on "DNS change"`) stays the holder's to move on.

Review for unwatched executors. `job work` for an executor with no launch entry (one that wakes on its own, such as a hosted agent) sets the job's review to the owner unless `--no-review`, so nothing it does counts as done until the owner approves.

Relays. The owner may name executors in `space.json` as `"relays": ["muse@server"]`: agents the owner talks to elsewhere, such as a chat, that may write down the owner's answers. A relay runs `solos job answer <id> "<the owner's words>" --relayed-from <owner>` on a question put to the owner; the history reads `muse@server (answer): relayed from sam: ...` and the commit carries `Relayed-for: sam`. A relay records answers only, never approvals, returns, drops or takes, and does not start other executors: a reserved job it answered for someone else is started by the owner (`job work`) or picked up by an executor that polls. The owner's `solos inbox` lists the answers relays recorded for them since they last ran it (JSON `relayed`, from the `Relayed-for:` commits), so a misquote is seen. When the owner is in the conversation while an agent works, the agent asks there and records the reply in a checkpoint; `solos ask` is for when nobody is there.

Routing. A child job reports to whoever holds its parent, when that is not the owner (an orchestrator): its questions go there (`waiting_on`), and so does its review (`review` is set to the reviewer at `job done`). That holder may `job answer`, `job approve` and `job return` it; the owner always may too. Their answers, returns and approvals are written into the job's checkpoints with their name, so the owner sees them at review. Without such a parent, everything goes to the owner. Gate jobs (`gate: owner` or `ship`) are reviewed by the owner even under an orchestrator.

`solos` commits with `SOLOS_INTERNAL=1` in the environment so the hooks know the change came through the command. That is a guardrail, not security.

The job guardrails in the hooks (a `Job:` trailer with a held claim, no hand edits to job frontmatter, no job files added, moved or deleted by hand, no hand edits to `.solos/next-id`) apply only in a space this install connects: one named in `solos-config/spaces.json`. A space that is only checked out, such as a public example whose hooks are on for the leak check, is not guarded, since there is no claim in it for this install to hold. With no config, no `spaces.json`, or one that cannot be read, every space is guarded. The secret scan applies in every repo with the hooks on, and the AI co-author refusal in every space, connected or not.

No commit in a space carries a `Co-Authored-By` line for an AI agent: the author and the `Executor` trailer already say who did the work. The commit-msg hook refuses one, for every executor including the owner.

### Signatures

Every commit in a space is signed with the committer's own SSH key (`solos setup --signing-key <key>` turns signing on for each checkout). The space's `allowed_signers` file lists one line per executor, `<executor> namespaces="git" <public key>`, and only the owner changes it.

`solos check --commits <from>..<to>` checks a range of commits after the fact; the space's CI runs it on every push (`templates/space-ci.yml`), so it catches what got past the hooks (`git commit --no-verify`). Each commit must:

1. have a good signature from a key in `allowed_signers`, as that file stood before the range plus changes the owner signed inside it, so a push cannot authorise a key it adds itself;
2. be signed by the executor its `Executor:` trailer names, if it has one;
3. if it is a hand commit (no `Via: solos`), name a job in a `Job:` trailer and be signed by that job's claim holder (merge commits are exempt from this; rules 5 and 6 judge a merge as below);
4. if it changes `allowed_signers`, `executors.json`, `space.json` or a pipeline file (`areas/<area>/pipelines/<name>/README.md`: adding, changing, moving or deleting it), be signed by the owner;
5. if it is a hand commit, not add, delete or move job files, change their frontmatter, or change `.solos/next-id`;
6. if it says `Via: solos`, make only the change its `Event:` allows in the allowlist (below), and change a job's frontmatter only when its signer held that job, holds the job's parent (as it stood before the commit, or as created for a new job), or is claiming a job nobody held. The entry also says by whom, from which status and on what conditions the event applies.
7. if it has a `Relayed-for:` trailer, be an answer (`Event: answered`) naming the owner, signed by an executor listed in `relays` in `space.json` as it stood before the commit, and change only `status`, `waiting_on`, `next` and `updated` in the job's frontmatter.
8. add an answer line to a job only as an answer (`Event: answered`) from the one the job waits on, or a relay for the owner, and never from the job's holder; and move a job waiting on a person other than its signer out of waiting (or change whom it waits on) only by such an answer, or once the job's history has an answer after its last question (`resume`).
9. keep a job's `gate`, `answer`, `returned` and `reopened` history lines in order and never remove one; add a `gate` line only from the job's holder, a `returned` line only from the job's `review` person who is not its holder, and a `reopened` line never (which event may add which line is the allowlist's); a `returned` line only where the job is in `review`; not change a job's `parent`; and not change or clear a job's `check` once it is set. Each such line names the commit's signer, and says `relayed from` only in a relayed answer (rule 7), since the count trusts both. An `answer` line is never written by the job's holder (rule 8), and a non-owner commit never makes its own signer the one its job waits on (`waiting_on`) or its reviewer (`review`).
10. change a runs file (`.solos/runs/`) only as `ran` (see The runner), never by hand, by another event or in a merge; and change a job's `run` never (only the owner releases).

A merge commit by anyone but the owner is judged by its own rules: `solos` never makes one (it rebases), so a merge that says `Via: solos` is refused, and two things must hold. First, every job file, runs file, `.solos/next-id`, `allowed_signers`, `executors.json`, `space.json` and pipeline file in the merge must be what its parents give without an edit: the version of the one side that changed it since the merge base, or the base's. A resolution that edits one, or takes a side's older copy over a newer one, is refused (this is rule 4 applied to a merge). Second, no two of its parents may each have changed, since they split, any of those files. The commits a merge brings in are checked one by one, each against its own parent, which does not have the other side's changes: a claim made before the owner took the area away, or a `job done` made before a child job was added, would pass there and be refused if rebased. So rebase instead. A hand merge where only one side changed any of those files passes, as does a merge of code alone. Rules 7 to 9 and the list do not otherwise apply to a merge.

The owner is exempt from 3, 5, 6, 8, 9 and 10, and from the merge rule. `Via: solos` can be typed by hand; rule 6 bounds what a forged one can do, and the signature still says who made it.

### The allowlist

Rule 6 is one list, `ALLOWLIST` in `cli/lib/allowlist.mjs`, with one entry for every event `solos` writes (the keys of `TITLES` in `cli/lib/events.mjs`; a test fails if the two differ). CI looks up the commit's `Event:` and refuses the commit when the event has no entry, when there is no `Event:`, and when it changes anything the entry does not allow or when the entry's preconditions do not hold. An unlisted change is refused, however it is dressed: the list says what is allowed, not what is forbidden. An entry says, for its event:

- `owner`: only the owner's `solos` writes it (`reserved`, `taken`, `reopened`, `prefix`, `go`, and the config-side `space`, `spaces`, `frozen`, `unfrozen`), so a non-owner commit with it is refused.
- `by`, `from`, `when` and `needs`: what the command checks before it commits, judged on the space as it was before the commit. `by` is who: the job's holder (or a holder who has started it), its reviewer (`review`), the one it waits on (or a relay), or one starting or editing an open, unclaimed job. `from` is the statuses the job may have had, `when` what its other fields held (`done` only where `review` is `none`, `review` only where it is set), and `needs` the rest: a checkpoint since the claim and no open child jobs and no unplanned pipeline step before finishing, no unplanned step and no open step child before approving, no `step` for `dropped`, no unanswered wait, a record since the claim before `end`, the area, dependencies and review-of rules before a claim, and the gate's failure count (`gate-failed` and `escalated` each add exactly one `(gate)` line, `gate-failed` while the count stays below three, `escalated` once it reaches three). A child `planned` adds must be what `job plan` writes for its step in the parent's pipeline, both read as of the parent commit: a step of that pipeline with no job yet (counting only children with the parent's `pipeline`), given one job, with the step's `gate`, `check`, `review_of` and `depends_on`, and `review` set to the owner for a gate step or a step another step reviews. `job plan` refuses a pipeline file that is not committed, so what it writes can be checked.
- `add`: whether it may add job files, and what a new job's frontmatter must hold. Only `created` and `planned` add. A new job's id is the number `.solos/next-id` held before the commit, the commit moves `.solos/next-id` on by the jobs it adds (`nextId`), and an id that has a job file anywhere in the history before the commit is refused. Where `.solos/next-id` is missing, the next id is the highest job number in the tree plus one, as `job new` takes it.
- `move`: `state` (to or from `jobs/done/` or `jobs/dropped/`, as `done`, `approved` and `dropped` do) or `folder` (to another `jobs/` folder, as `job edit --project` and `--client` do). A moved file keeps its name, so it keeps its id and slug; it never moves out of a `jobs/` folder. Nothing copies a job file, and nothing deletes one: a delete and an add of the same id that git shows apart (a large proof) is read as one move.
- `fields`: the frontmatter keys of an existing job the event may change, each with what it may change to: any value, a list of values (a status only from the statuses named for it), or a value worked out from the job, such as the commit's signer, the owner, the job's supervisor (`waiting_on` in `asked` and `escalated`), its reviewer (`review`: the owner for a gate job, else the supervisor) or a model that is not expensive. `edited` sets `review` only to the owner, so only the owner turns it off, and sets `pipeline` only where the job had none and has no child planned from a step. On a job with `step`, `edited` changes none of `depends_on`, `review_of`, `pipeline`, `check` or `review` (`FROM_STEP` in the list names these, with `gate` and `step`, which no event changes), and `review` changes only as the `review` event routes it. Every other key stays as it was, `id`, `parent` and `area` included.
- `lines`: the kinds of history line the event may add to the job, each in the signer's name. History lines are the timestamped lines (`- YYYY-MM-DD HH:MM ...`) anywhere in the body, since every reader reads the whole body; earlier ones are never changed or reordered. A goal or never that quotes a log line word for word at the start of a line is therefore refused from anyone but the owner: indent it or quote it with `>`. A checkpoint line has no kind.
- `runs`: the event appends to the space's runs file and changes nothing else (only `ran`; rule 10 checks its lines). No other event touches a runs file.
- `.solos/next-id` changes only in an event with `nextId`, and a commit changes only the job its `Job:` trailer names (`planned` also adds the jobs it creates).

The rules above apply as well as the list, and the list judges a change they accept. So a change must pass both: the people rules (6 to 9) and the entry's own preconditions. The owner is exempt from the list, as from rule 6; a hand commit is judged by rules 3 and 5, not the list. A new command, event or job field comes with an entry: `test/allowlist.test.mjs` runs every job-changing command in a test world and requires `solos check --commits` to accept its commits.

The list reads the history before the commit to refuse a reused id, so a checkout that is too shallow to hold it checks less: CI fetches the full history.

A failing check fails the CI run, and GitHub notifies the owner.

## Pushing

- **Needs a push** (refused without one): anything that changes a claim or status: `job new` and `job plan` (id allocation), `start`, `next`, `ask`, `job answer`, `end`, `handoff`, `job take`, `job done/drop/reopen/approve/return`, `job edit --status`, `freeze`, `unfreeze`.
- **Queues offline:** `checkpoint`, `note`, `job edit` without `--status`. If the push fails, the commit stays local and the command says to run `solos sync`.
- **Push procedure:** `git pull --rebase`, then push. On rejection: pull with rebase, re-check the precondition (for example, the claim is still free or still ours), redo the change if the rebase conflicted, push again. Up to 5 tries. If a precondition fails after a pull, the local commit is undone (`git reset --hard` to the remote) and the command refuses.

## Public repos and the leak check

Some repos are public (the core, an example space). The owner keeps strings that must never appear in them (names, domains, account ids, client names, host names) in config `leak-check.txt`: one string per line, blank lines and lines starting with `#` skipped. The list is private and never copied into a public repo.

Config `public.json` names the public repos:

```json
{
  "repos": [
    { "url": "git@git.example.com:someone/solos.git", "path": "~/solos/core" },
    { "url": "https://git.example.com/someone/solos-example" }
  ],
  "allowed_emails": ["someone@users.noreply.example.com"]
}
```

- `url` is compared loosely with a remote's URL: https and ssh forms of the same repo match, as do a trailing `.git`, a trailing `/` and any difference in case. A bare string in `repos` is read as `{ "url": "<string>" }`.
- `path` (optional, `~` allowed) is a local checkout. `solos setup` sets `core.hooksPath` there so the pre-push hook runs; a missing checkout is reported, not cloned.
- `allowed_emails` (optional): when not empty, every author and committer email pushed to a public repo must be one of these (case ignored).
- A missing `public.json` means no repo is public. A missing `leak-check.txt` means no strings are checked.

Matching is case-insensitive and whole-word: a listed `sam` matches `Sam` and `sam's` but not `sample` or `sam_x`. A word edge is only required where the string itself starts or ends with a letter, digit or `_`. The scan covers:

- **Tree:** every tracked file at the commit, its path and, unless it is binary (a NUL byte in its first 8000 bytes), its contents.
- **Commits:** author and committer names, the message, and author and committer emails (emails on `allowed_emails` are not scanned for strings).

**`hooks/pre-push`** runs on every push. It finds config the same way the command does; with no config, or a remote not in `public.json`, it does nothing. For each pushed ref it scans the tree at the local commit and the commits in `<remote sha>..<local sha>`. When the ref is new on the remote, or the remote sha is unknown locally, it scans the commits the local sha reaches that the remote does not already have, going by the remote's tracking refs (`refs/remotes/<remote>/`, matched literally). It trusts those refs only when the push names a configured remote whose every fetch and push URL is that public URL, and no other remote writes into that namespace; a push by URL, by an alias, or through a remote with any other URL scans every commit the local sha reaches. Tracking refs can be stale: a branch deleted on the remote stays until `git fetch --prune`, and `git remote set-url` keeps the old remote's refs. Commits reachable only from such refs are not rescanned. After rewriting public history to remove a leak, prune or delete the tracking refs before pushing again, and use `solos leak-check` for a full-history audit. Deleting a remote ref always passes. On any problem it refuses the whole push and lists each one as `file:line has "<string>"` or `commit <sha>: <where> ...`, with the fix. Printing the string is fine: the hook runs only on the owner's machines.

**`solos leak-check [<path>] [--rev <rev>] [--json]`** runs the same tree scan at `<rev>` (default `HEAD`) and the commit scan over the whole history `<rev>` reaches, on any repo, public or not. Exit 0 when clean, 1 with the list otherwise; with `--json` the refusal carries `problems`: `[{ file, line, term }]` for files (`line` 0 means the file's path) and `[{ commit, where, line?, term?, email? }]` for commits.

## Code repos

A job's file lives in its space. The code it changes lives in a code repo: any other repo the owner works in. Every code repo is covered; there is no list of them. A commit names its job with `Job: <id>`, and the id's prefix says which space governs it (`W12` belongs to the space whose job prefix is `W`). Job prefixes are unique across spaces, so the id is enough.

Config `repos.json` is optional. It sets the day checking starts and names the repos SOLOS should skip (for example a repo whose commits come from bots that do not use SOLOS jobs yet). A missing file checks every repo and all of its history.

```json
{
  "since": "2026-12-08",
  "skip": [
    { "url": "https://github.com/someone/AIOS.git" },
    { "path": "~/src/old-game" }
  ]
}
```

- `since` is a day (`YYYY-MM-DD`). With no `--commits` range, commits whose committer date is before it are not checked, so a repo's history from before SOLOS is not reported. A range is always checked whole.
- `skip` entries follow `public.json`: `url` compared loosely (https and ssh, a trailing `.git` or `/`, case), or `path`, this machine's checkout, with `~` allowed. A skipped repo is refused, not passed.
- A space and the config repo are not code repos: `solos check --repo` refuses them. A space is checked with `solos check --commits`.
- A commit carries `Job: <id>`, the same trailer a hand commit in a space uses. Merge commits are exempt, as they are in a space, and the commits a merge brings in are checked.
- Merge pull requests with a merge commit. A squash or rebase merge on GitHub, or an edit made on github.com, is a new commit that GitHub signs with its own key, which is not in `allowed_signers`, so it fails ("was made by GitHub"). A merge commit keeps the executor's own signed commits as they are.
- `solos check --repo [<path>] [--commits <from>..<to>]` reads those commits. It does not write, fetch, pull or rewrite. `<path>` defaults to the current directory. With no range it checks every commit `HEAD` reaches, from `since` on. Exit 0 when clean, 1 when a commit fails or the repo is skipped, a space or the config repo. A path that is not a git repo, or a range that does not exist, is a usage error (exit 2). `--json` matches `solos check --commits`: `problems` is `[{ commit, subject, problem }]`, plus `repo`, `since` and `checked`. It is not refused while the executor is frozen, same as `solos check`.
- A commit fails when it has no `Job:` trailer (or `Job: none`); names an id no space's prefix claims; names a job that is not in its space; was made by someone other than the executor who held it then; or lands after that job is `done` or `dropped`. When an id's prefix matches no space checked out on this machine and some space in `spaces.json` is not checked out, the run is refused, since that space's prefix is unknown here.
- Who made it: a good signature against the space's `allowed_signers`, as that file stands now, names the executor. An unsigned commit counts only when its git author name is an executor id (`name@host`) or the owner. The author email is not an executor id. That match is loose: nothing stops someone setting their author name to an executor id. A signature that is not good fails closed and the author name is not used instead. `solos` has no map from email to executor.
- The owner's signed commit does not have to hold the job, as a hand commit in a space does not. It still needs the trailer, a job in the space, and a job that was not yet `done` or `dropped`. An unsigned commit under the owner's name gets no exemption: it has to hold the job like anyone else's.
- The claim is `claimed_by` on the job file, including a reservation, in the newest space commit whose committer date is at or before the code commit's committer date. The same revision's `status` says whether the job was already `done` or `dropped`. Local claim files are not read. The space checkout is used as it stands on this machine.
- The check reports after the fact; it is how the owner sees whether agents working unwatched tie their commits to jobs. A monitor that runs it every day checks only new commits: it keeps the last commit it checked for each repo, passes `--commits <last>..<head>`, and moves the mark forward only after a run that finished, so a missed or failed run skips nothing. The mark is a commit, not a time: committer dates are set by whoever commits, and a rebase rewrites them.
- `solos setup` does not install hooks on code repos yet. The space hooks do nothing about `Job:` outside a space. A hook that refuses a commit without a held job, at commit time, is left for later.

## Output

- Human output by default; `--json` prints one JSON object.
- Every successful command ends with a `Next:` block of one to three lines saying what to run next.
- Refusals exit non-zero, print `Refused: <reason>` and a `Fix:` line. Exit codes: 1 refused, 2 usage error, 3 frozen, 4 push failed (offline), 5 internal error.
- JSON shape: `{ "ok": true, ...data, "next": [..] }` or `{ "ok": false, "error": "...", "fix": "...", "code": n }`.

## Code layout

```
cli/solos.mjs              entry: parses argv, finds the command module, runs it
cli/commands/<name>.mjs    one file per command; `job new` is job-new.mjs
cli/lib/*.mjs              shared code
hooks/                     git hooks, installed with core.hooksPath
schemas/                   JSON schemas for space.json, executors.json, job frontmatter
test/                      node:test tests; test/helpers.mjs builds throwaway configs and spaces with bare remotes
```

Each command module exports `export const meta = { name, summary, usage, freezeCheck: true }` and `export async function run(ctx)`. `ctx` has `args` (parsed), `out` (output helper), and lazy getters for `config`, `space`, `executor`. Node 22, no dependencies.
