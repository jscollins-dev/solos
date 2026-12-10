# Changelog

Each space pins the core version it was checked against (`"core"` in `space.json`), and its CI runs that tag.

## Unreleased

- Runner hardening (issues #47, #48, #57). If any git setting in effect in the checkout changes during a session, the runner sends nothing from the space until it is put back, and holds what is owed. Captured settings and URLs are never process arguments, the state file is mode 600, temporary clones live in the state folder, and printed text is redacted. A released job is not worked while its pipeline has an unplanned or open step.
- The runner. It acts only on a release the owner signed, with every commit since passing `solos check --commits`; after a session the checkout is put back, with commits that pass the check kept and everything else saved in a stash or under `refs/solos-runner/`, and the job says so; if the checkout cannot be used though its git settings are unchanged, its note or question still arrives through a temporary clone. The owner releases a job with `solos job go <id>` (`--stop` takes it back), which sets `run: runner` on it. On an executor's machine, `solos runner [--space <name>] [--once]` then works that job and the steps planned from it with nobody starting a session by hand: one headless worker at a time from the executor's `headless` launch entry, one runner per executor per space, as that executor and never the owner. It starts nothing while the checkout is dirty, the remote is unreachable or the executor is frozen, and kills a worker after 60 minutes (`--minutes`). Every way a worker ends goes somewhere a person sees it: done, review or waiting need nothing more; a job left held is started once more with `solos resume`, then put to the supervisor with `solos ask`; a worker that never took the job leaves a note and the job is skipped until it changes; out of usage (the executor's new `limit` pattern) is a pause, with one note, until the time it names, costing no restart. `job answer`, `job return` and `job work` on a released job start no second session. Each session adds one line to `.solos/runs/YYYY-MM.jsonl` (event `ran`): job, executor, model, start, end, ending, and tokens and cost when the executor's new `report` entry finds them, else null. Lines that cannot be pushed wait on the machine. CI refuses a non-owner setting or clearing `run`, and any change to a runs file other than `ran` appending its own lines: by hand, by another event, in a merge, or by deleting or moving the file. `solos job show` and `solos jobs` show what is released. `templates/runner.service` is a systemd user unit for it. **Upgrading:** a space's CI must run this core before a job is released or a runner started, since older cores know neither `run` nor `ran`.

- Pipelines and what is planned from them are the owner's (issues #36 and #37). Pipeline files (`areas/*/pipelines/*/README.md`) are owner files: CI refuses anyone else adding, changing, moving or deleting one, by hand, through solos or in a merge. A non-owner may set a job's first `pipeline` (`job new --pipeline`, or `job edit --pipeline` where it is none); only the owner changes or clears a set one, or sets one on a job that already has children planned from steps. A child counts for a step only while its `pipeline` is its parent's, so after the owner changes a parent's pipeline `job plan` plans the new one's steps. A gate added to a step after planning does not reach the child already made. On a child planned from a step, only the owner changes `depends_on`, `review_of`, `pipeline`, `check`, `review`, `gate` or `step`, and only the owner drops it, in `job edit` and `job drop` and in CI; the one exception is `job done` routing `review` to the step's reviewer. `job done` refuses a job while its pipeline has a step with no child job, or has problems, and `job approve` does the same, also refusing while a step child is open; both refuse the owner too, who can take the pipeline off with `--pipeline none`. CI holds `done`, `review` and `approved` commits to the same. A non-owner's `job done` and `job approve` both need a committed checkout. A planned child is not asked to plan again while its `pipeline` is its parent's. `job plan` refuses a pipeline file that differs from the last commit. **Upgrading:** an executor that kept its own pipeline files must have the owner commit them, and one that changed or dropped planned steps itself must now ask the owner.
- CI judges a commit made through solos by an allowlist, not a refusal list. For every non-owner commit that says `Via: solos`, `solos check --commits` looks up its `Event:` in one list (`cli/lib/allowlist.mjs`, one entry per event solos writes) and refuses what the entry does not allow: which files the event may add (only `created` and `planned` add a job, with the next id from `.solos/next-id`, moved on in the same commit, and never an id that existed in the history) or move (only within `jobs/`, keeping the file's name), which frontmatter fields it may change and to what, and which history lines it may add, each in its signer's name. A commit with an unknown or missing event, an owner-only event from a non-owner, or a job other than the one its `Job:` names is refused. This closes the rename found in the review of the check gate (issue #31): moving a job out from under its id and adding it again without its gate lines is refused, as is any route that has the same shape. Before, a `Via: solos` commit was trusted except for the changes someone had thought to list. The owner stays exempt, hand commits are judged as before, and no command commits anything different. Each entry also carries what its command checks before committing: who may write the event, from which status and on what conditions. So a holder cannot finish a job that has review set, approve its own job, turn review off, send a question or review to a third party, or add a history line outside `## Checkpoints` unnoticed (a goal that quotes a log line at the start of a line is now refused from anyone but the owner). A merge commit by anyone but the owner may no longer say `Via: solos`, change a job file, `.solos/next-id` or an owner file (`allowed_signers`, `executors.json`, `space.json`) beyond what its parents hold, or join two lines that each changed those or a pipeline file; before, such a merge could add a signing key for the owner. A child added by `job plan` must match its pipeline step, so a forged one cannot drop a gate, and a failed check adds exactly one `(gate)` line. CI still cannot tell a forged passing `done` from a real one, since it does not re-run the check. Rule 6 in `docs/spec.md` and `docs/security.md` is now the list, and the event-by-event wording in rule 9 is gone. A test fails if an event has no entry, and one runs every job-changing command in a test world and checks its commits. Existing tests are unchanged except one in `test/signers.test.mjs`: the delete-and-recreate replay now also reports the re-add.
- The check is a gate. When a job's check fails, an executor's `job done` is refused: the job stays in progress and held, the failed proof is saved and pushed (event `gate-failed`), and the message says to fix the work and run `job done` again. A timeout counts as a failure. The third failure in a row sends the job to its supervisor instead (the holder of its parent, else the owner): it becomes `waiting` on them with a `For:` trailer (event `escalated`), and the agent is told to stop. The count comes from the job's own `(gate)` history lines, follows the job when it changes hands, and starts again as below. The owner is not stopped: the failed proof is saved, the output says the check failed, and the job finishes. Jobs with no check behave as before. Before, a failing check was only recorded. A job that is `blocked` escalates too. Only the owner may change or clear a check that is set (`job edit --check`), and CI (`solos check --commits`) refuses anyone else doing it, and refuses removing, reordering or hand-adding `(gate)`, `(returned)` or `(reopened)` history lines, so a holder cannot reset its own count. The count restarts only on an `(answer)`, `(returned)` or `(reopened)` line written by the job's supervisor or by the owner, either directly or through a listed relay speaking for the owner; any other answer, such as a colleague's, is recorded and leaves the count where it was. CI refuses such a line in a name other than its signer's, and a `relayed from` line that is not a relay's answer. The CLI refuses a holder that makes itself what its job waits on (`job edit --waiting-on`) or answers its own job, and CI refuses those by hand, a holder that makes itself the job's reviewer, a `returned` line on a job that is not in review, and a non-owner changing a job's `parent` after creation or deleting a job file (judging parent-holder edits by the job's `parent` before the commit (for a new job, the one it is created with), so an agent cannot swap its supervisor).
- A job can carry a `## Never` section after `## Done means` (`job new --never`, `job edit --never`, or `--never` alone for your editor). `solos context` prints it, and a child's context prints its parent's. `job plan` copies the parent's Never into each child it makes, once. A pipeline step can carry `check: "<command>"`, which becomes its child's check; `solos check` reports a step whose check is empty or an unquoted list. Job files without these are unchanged.

- The hooks' job guardrails apply only in spaces this install connects in `solos-config/spaces.json`. Before, a space that was only checked out, such as a public example with the hooks on for the leak check, refused every owner commit for having no `Job:` trailer, because the example's owner is not you. With no config or no `spaces.json`, every space is still guarded. The secret scan and the AI co-author refusal are unchanged.

## 0.7.0 (2026-12-08)

- Isolated git is defined once, in `checks/isolated-git.sh` (bash) and `checks/isolated-git.mjs` (Node), and the tests, the demo and CI all use it: `demo/race.sh` sources the first, `test/git.mjs` calls the second, and CI no longer exports its own copy for the whole job, so a leak in either now fails there. Before, `test/git.mjs` shut out the system and global files but not config passed through the environment, so `GIT_CONFIG_PARAMETERS` (which git sets for `git -c ...`), `GIT_CONFIG_COUNT` with its keys, or `GIT_CONFIG` could fail the suite on a machine that had them. `test/isolated-git.test.mjs` runs git under each of those routes and requires the two files to shut out the same things. `checks/rules.mjs` now refuses a demo script that runs git or solos without sourcing the shared file (a hand-written copy does not count), a `test/git.mjs` that does not use it, a second isolation in another test file, and any use of it, or of `GIT_CONFIG_*` isolation, in `cli/` or `hooks/`: the product still reads your git config, and `solos setup` relies on that. The test helper also removes its temp folder when the run ends.
- `npm run demo` no longer reads the machine's git config: no system file, no `~/.gitconfig`, and none passed through `GIT_CONFIG_*` environment variables, so a developer with `commit.gpgsign=true` gets the same demo as everyone else. `demo/check-race.sh` runs the demo under a hostile config, and `checks/rules.mjs` refuses a git or solos call in any file in `demo/` above the isolation, including `command git` and `/usr/bin/git`, or after a value that does not isolate (`GIT_CONFIG_NOSYSTEM=0`, a global file under `~` or `$HOME`). Only `demo/check-race.sh` may run git under a hostile config on purpose. The product still reads your git config; `solos setup` relies on that.
- The suite enforces three rules that had only shown up as failures. `checks/rules.mjs` refuses a terminal
  write from `cli/` outside `cli/lib/out.mjs` (any `console`, `process.stdout` or `process.stderr`, including one
  taken off `process`), a pipe into `head` in `demo/`, and a `git` command argument in `test/` outside
  `test/git.mjs`. That helper sets `GIT_CONFIG_NOSYSTEM=1` and a global config of only
  `user.useConfigOnly=true` (see the entry above for how it is now defined). A test that commits passes the author on that call. `test/rules.test.mjs` runs the
  check on planted violations and lookalikes in `checks/fixtures/`, so a way around a rule stays closed.
- Code repos. `solos check --repo` reports a commit in any code repo with no `Job:` trailer, a job no space has, a job held by someone else, or a commit that lands after the job is done or dropped. The job id's prefix picks the space; optional config `repos.json` sets the day checking starts and the repos to skip. The owner's signed commits need not hold the job. A commit GitHub made (a squash or rebase merge) fails, so repos merge with merge commits. It only reads.
- Job checks and proof. A job can carry a check, one shell command set with `job new --check` or `job edit --check`. `job done` runs it in the space checkout and saves the exit status and output under `## Proof` in the same commit. The check runs as whoever marks the job done, with no input, for at most 120 seconds (`SOLOS_CHECK_TIMEOUT`, up to 3600). Saved output is redacted with the secret scan's rules and cut to 32,000 characters per stream. A failing check is recorded but does not stop the job moving to done or review, and `job approve` does not read the proof yet. A job with no check finishes as before.
- The pre-push leak check no longer blocks every new branch because of a commit that is already public. On a new branch it checks only commits the public remote does not already have. It trusts the remote's tracking refs only when every fetch and push URL of that remote is the public one and no other remote writes into its refs; otherwise it checks everything the branch reaches. Tracking refs can be stale, so after scrubbing a leak from public history, run `git fetch --prune` before pushing again. `solos leak-check` still audits the full history.
- Fixed: redaction took minutes on one long line of output, such as minified code or a check printing a long line. Its time grew with the square of the line's length, so it could stall `job done` and the commit hooks. A 1 MiB line now takes about 10 ms.
- Fixed: newer git (2.53, seen on Linux) reports a lost push race as `incorrect old value provided`, which was treated as a refusal for good instead of being retried. Also fixed: a commit hash containing `403` was read as an HTTP 403, so a lost race was not retried.
- Fixed: `solos ... | head` could crash with an `EPIPE` stack trace when the reader closed early. It now exits quietly, after the command's work is done.
- `npm run demo` runs `demo/race.sh`, whose headings are now in plain words, and which ends by saying who won and which job the other agent took instead. The README's "Try it" has two paths: see it work in about 30 seconds, or run the tests in about a minute and a half.
- Fixed: the space tests failed on a machine with no global git identity.

## 0.6.1 (2026-12-06)

- A push the remote refuses for good (no write access, a missing repo, a rule on the remote) now fails at once with
  the remote's reason and undoes the commit, instead of retrying and saying "Push kept failing".
- Space CI fails any force push: history should never be rewritten, and private repos on GitHub's free plan cannot
  block it.
- Fixed: an apostrophe in a pipeline step's title ("the bakery's voice") was read as a quote, so the step lost the
  keys after it.
- `demo/race.sh`: two agents start the same job at the same moment, one wins and one is refused.
- `docs/security.md`: who can do what, the three layers that enforce it, and the limits.

## 0.6.0 (2026-12-06)

- `review_of`: a job that reviews another job's work. It is ready once that work is in review or done, and an agent
  may not review a job it worked on.
- Pipeline files (`areas/<area>/pipelines/<name>/README.md`): steps with `after`, `review_of` and an optional owner or
  ship `gate`. `solos check` reports their problems by line.
- `solos job plan <id>`: one child job per pipeline step, wired together, in one commit. Planning again adds only new
  steps.
- Fixed: `solos check` refused a review routed to an orchestrator.

## 0.5.0 (2026-12-06)

- `depends_on`: jobs that wait for other jobs. `next`, `start` and `job work` take only ready jobs; a job whose
  dependency was dropped is shown as stuck, with the fix. `solos check` reports missing dependencies and cycles.

## 0.4.1 (2026-12-06)

- A job waiting on someone's answer moves on only through that answer, in the command and in CI.
- `job work` sets review on jobs for executors that work unwatched.
- The owner's inbox lists answers relayed for them since they last looked.

## 0.4.0 (2026-12-06)

- Relays: an executor the owner names may record the owner's answer given in a chat app, marked as relayed. Answers
  only; approvals stay the owner's.

## 0.3.1 (2026-12-06)

- `inbox` lists the jobs you hold apart from what waits for you, so a wake hook does not start a second worker.
- `start` says whether it made a new claim or took up a reservation; `setup` points git at each space's signers.

## 0.3.0 (2026-12-06)

- CI catches commits that skip the hooks: a taken claim, work with no job, a forged `Via: solos` commit.

## 0.2.1 (2026-12-06)

- `freeze` works from any folder, and a local edit can no longer lift a freeze.

## 0.2.0 (2026-12-06)

- Signed commits checked in CI (`solos check --commits`), and the core's own tests on every push.
- `For:` trailers and `solos inbox`: who acts next, for agents that poll.
- `solos job work`: reserve a job for an executor and start it in a Rex tab on its machine.
- A model per job, with the owner's say over expensive models.
- `ask` stops the agent; `job answer` and `job return` start it again with what to do.
- The leak check for public repos, `solos update`, the server setup script, and fixes from the first walkthroughs.

## 0.1.0 (2026-12-05)

- The first core: the job lifecycle, claims, checkpoints, ask and answer, review, freeze, offline queueing, commit
  hooks with a secret scan, `check`, `context`, `bulletin`, `setup` and `doctor`.
