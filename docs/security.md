# Security model

SOLOS lets AI agents do real work in a business's repos. This page says what an agent can and cannot do, what
enforces it, and where the limits are. The rules themselves are in `spec.md` ("Signatures", "Public repos and the leak
check").

## Who is who

- The owner decides: who may work where, what counts as done, what ships. One person.
- Executors do the work: AI agents (each its own Linux user on a server, with its own keys) and the owner's own
  machines. Each has a name like `claude@server` and an entry in the space's `executors.json` saying which areas it may
  claim and how many jobs it may hold at once.
- The remote (GitHub) holds each space. A push to it is the lock on a job, and its CI is the after-the-fact check.

## Three layers

1. The command refuses. `solos` checks every move before writing anything: a job someone else holds, a status
   change the lifecycle doesn't allow, an area the executor may not claim, a job that is waiting on someone's answer,
   a review by the agent that did the work, an expensive model chosen by anyone but the owner. A refusal changes
   nothing and says what to do instead.
2. Local hooks refuse. Every space checkout uses the core's git hooks: no secrets in a commit, no hand edits to
   job frontmatter, no job files added, moved or deleted by hand, no AI co-author lines, and on public repos no private
   names or unlisted emails (the leak check). Hooks can be skipped with `--no-verify`, so they are a convenience, not
   the guarantee.
3. CI checks the history. On every push, the space's workflow (`templates/space-ci.yml`) runs `solos check` on the
   whole space and `solos check --commits` on the pushed commits, then scans them for secrets. This is the layer that
   holds even when an agent skips the hooks.

## What CI enforces on every pushed commit

Commits are verified against `allowed_signers` as it stood before the push, so a push cannot authorise a key it adds.

- Signed, with a good signature from a listed key; an `Executor:` trailer names that same signer.
- A hand commit (anything not made by the command) names a job its signer holds.
- Only the owner changes `allowed_signers`, `executors.json`, `space.json` and the pipeline files
  (`areas/*/pipelines/*/README.md`).
- On a job with a pipeline, a non-owner may set the first `pipeline` (not on a job that already has children planned
  from steps) but not change or clear one, and cannot finish or approve the job while a step has no child job with that
  pipeline (nor approve it while a step child is open). A gate the owner adds to a step after planning does not reach
  the child already made. `job plan` refuses a pipeline file that differs from the last commit.
- On a child planned from a step, a non-owner cannot change `depends_on`, `review_of`, `pipeline`, `check`, `review`,
  `gate` or `step`, nor drop it. The one change allowed is the routing of `review` to the reviewer when the step is
  finished: the owner for a gate step, else the holder of the parent.
- A hand commit doesn't add, move or delete job files, or change their frontmatter or the id counter.
- A merge commit by anyone but the owner may not say `Via: solos`, nor leave a job file, `.solos/next-id`,
  `allowed_signers`, `executors.json`, `space.json` or a pipeline file otherwise than its parents give it. Nor may it join
  two lines that each changed any of those since they split: the commits it brings in were checked without the
  other side's changes.
- A commit marked `Via: solos` is judged against one allowlist, keyed by its `Event:` (`cli/lib/allowlist.mjs`; spec:
  "The allowlist"). The entry for the event says which files it may add (only a new job, with the next id from
  `.solos/next-id`, never an id that existed) or move (never out of a `jobs/` folder, never to another name), which
  frontmatter fields it may change and to what, and which history lines it may add, in its signer's name. Anything the
  entry does not allow is refused, an unknown or missing event is refused, and nothing deletes a job file. The entry
  also holds the command's preconditions: who may write the event (holder, reviewer, the one waited on), from which
  status, and what the command checks first, so `done` applies only where `review` is `none`, `approved` only from the
  reviewer on a job in review, and only the owner turns review off. A job added by `planned` must match its pipeline
  step (gate, review, check, dependencies), and a failed check adds exactly one `(gate)` line. On top of
  that the signer must hold the job, hold its parent (an orchestrator) as it stood before the commit, or be claiming
  a job nobody held. `Via: solos` can be typed by hand; the list holds a forged one to the fields, lines, moves and
  preconditions of that event, which is not proof that the command ran (see Limits), and the signature still says who
  made it. The owner is exempt.
- An answer relayed for the owner comes only from an executor the owner listed as a relay, and changes only what an
  answer changes.
- An answer comes only from the one the question was put to, and a job waiting on someone moves on only through
  their answer.
- A job's gate lines (`gate`, `answer`, `returned` and `reopened` in its history) are never removed or reordered. A
  `gate` line is added only from the job's holder, a `returned` line only from the job's reviewer (not its holder), and
  a `reopened` line only by the owner; the allowlist says which event may add which. So a holder cannot reset its own failure
  count by editing the job. The count restarts only on an `answer`, `returned` or `reopened` line written by the job's
  supervisor or by the owner, either directly or through a listed relay speaking for the owner (spec: "The gate"). CI
  refuses such a line in a name other than its signer's, and a `relayed from` line that is not a relay's answer, so
  nobody writes one as the supervisor or the owner. The CLI refuses a holder that waits on itself or answers its own job, and CI refuses
  the same by hand, so the holder's own route is closed on both sides. A job is never reviewed by its holder. A job's
  `parent` is set when the job is created and only the owner changes it afterwards, so an agent cannot swap its
  supervisor; once a job has a check, only the owner changes or clears it; a holder may add one to a job that has none.
  `job approve` still does not read the proof.
- Only the owner releases a job to the runner: a non-owner commit that sets or clears a job's `run` is refused, and so
  is a new job that has one.
- Runs files (`.solos/runs/`) change only by `ran` from a listed executor: lines added at the end of the file for the
  commit's UTC month, nothing else in the commit, each with exactly the fixed fields and naming its signer and the
  commit's `Job:`. Earlier lines never change, and nobody but the owner deletes or moves a runs file, by hand, through
  solos or in a merge.
- A force push fails the run: history should never be rewritten.

## The runner

`solos runner` starts agents with nobody watching, so it is built to add no power of its own:

- It starts only what the owner released (`solos job go`), and the steps planned from it. It does not take `main`'s
  word for it: the release must be a commit the owner signed, with every commit since passing `solos check --commits`,
  judged with keys that only the owner's signed commits can change. What was already there when the owner released is
  covered by the release. The first `allowed_signers` listing the owner is taken as it is.
- It runs as one executor, with that executor's key, in that executor's checkout. It refuses to run as the owner and
  never uses `sudo`. It changes jobs only through solos commands (`note`, `ask`), so every rule above applies to it.
- The agent it starts is the executor's `headless` launch entry, an owner file. That entry names the tools and
  commands the agent may use and the agent denies the rest; it never carries a flag that skips the agent's permission
  checks. The core does not read the entry's flags (it does not know the agent), so this is the owner's to keep. It is
  a guardrail with holes, not a sandbox: an agent that may run tests may run code, and the example entry in the spec
  allows `Bash(git:*)` and `Bash(solos:*)`, either of which runs any command (a git alias starting `!`, a job
  `--check` that `job done` runs). The wall is that no executor the runner starts holds a ship-tier key.
- What a session leaves in the checkout is not pushed unless it passes `solos check --commits`; the rest is saved on
  the machine, under `refs/solos-runner/` or in a stash, and never pushed. When the checkout cannot be used, the note or
  question goes through a temporary clone, signed with the same key and under the same rules.
- A session that changes any git setting in effect in the checkout gets nothing sent at all, by the checkout or by a
  clone: what is owed waits until the settings are put back. Settings and URLs the runner captured are never process
  arguments, and are redacted from what it prints.
- What it writes to the space is its notes and questions, and one runs line per session, with fixed fields only. The session's output goes to a
  log in the executor's state folder, with secrets redacted, and is never committed.

## Keys and access

- Each executor has its own SSH deploy key per repo: write access to the spaces it works in, read-only to the
  owner's private config repo. It never sees the other spaces.
- Each executor signs with its own SSH key; the owner adds the public half to `allowed_signers`.
- The freeze list lives in the config repo and is read from the remote, so an agent cannot lift a freeze by editing
  its local copy, and cannot push to the config repo at all.
- Secrets are never stored in a space. They come from a secrets manager at run time; the secret scan runs in the
  commit hook and again in CI.

## Limits, stated plainly

- CI detects; it does not prevent. A bad push lands, then the run fails and the owner is alerted. Requiring pull
  requests would break the push-as-lock design. Branch protection that blocks force pushes would help, but GitHub's
  free plan offers it only on public repos.
- An agent with write access can push anything; it cannot hide who did it. Every commit is signed by its maker's
  key, and the owner's own checkouts keep the history a force push would rewrite.
- The rules check moves, not judgement. An agent can still do poor work, or decide something it should have asked
  about. Review is the gate for that: a job with review set does not count as done until the owner approves it, and an
  agent that works without anyone watching gets review by default.
- A job's check is a shell command stored in the job. Whoever runs `job done` runs it as themselves, in the space
  checkout, with no standard input, for at most 120 seconds. When `timeout` is installed, child processes are killed with it.
  The saved proof is the output after the secret scan's rules have redacted it and after it has been cut short, so a
  key the check prints is not written into the job. That redaction is those rules, not every shape a password can
  take. This is not a sandbox: the command can do anything that person can already do. A failing check stops an
  executor's `job done` (twice back to the holder, the third time to the job's supervisor); the owner is not stopped, and
  the failed proof is saved. The environment is inherited, so a test can use its usual
  credentials, and the environment itself is not copied into the job.
- CI does not re-run a job's check, so it cannot tell a forged passing `done` (or `review`) from a real one: a holder
  that writes the same change by hand skips the check. Review narrows this, since only the reviewer approves a job that
  has review set, but it does nothing for a job without it.
- CI judges one pushed range. A commit it refused stays in the history, and later pushes are checked against the
  `allowed_signers` and pipeline files that are there by then. So a failed run that names `allowed_signers`,
  `executors.json`, `space.json` or a pipeline file means the owner must put the file back before trusting anything
  after it.
- A hand commit's claim (rule 3) is read from the tree it was made on. Merged from a branch made before the job
  changed hands, a commit that touches no job file still passes.
- A relay is trusted to quote the owner. A relayed answer says it was relayed, and the owner's inbox lists every
  one since they last looked, but nothing can compare it with the chat it came from.
- The owner's machine is trusted. Owner commits are exempt from most rules; the owner's signing key is the key to
  everything.
- The runner's usage-limit check is a pattern over the last lines of a worker that failed. An agent can print that text
  on purpose to pause its executor; it cannot do more with it, since a pause only stops starts. A real limit could not
  be produced to test it, so how well the pattern matches is not proven.
- The runner's time limit kills the worker's process group. A process the agent starts in a new group or session
  escapes it. A runner killed outright leaves its worker running until the next start of the runner stops it.
- A worker runs as the same user as the runner, so one with a shell can still reach it by other routes, such as
  `~/.ssh/config`, `.git/hooks` or the runner's state folder. The walls are the headless entry's tool list and a
  separate Linux user: every executor the runner starts unattended has its own Linux user that holds only its own
  signing key, its own checkout and a deploy key for its own space, never a user shared with another executor.
- A person who changes git settings while a session runs leaves the checkout unusable, with what is owed held, until it
  is put back. Change settings only when no session is running: a change made between sessions is the new normal, since
  the settings are captured when each session starts.
- The local hooks do not refuse a hand edit to a runs file; CI does.
- Code repos are not checked by space CI or hooks. `solos check --repo` reads them after the fact. Who made an
  unsigned commit is the git author name, and only when that name is the executor id; there is no map from email to
  executor, and setting the author name is enough to pass. A signature against the space's `allowed_signers` is the
  strong identity, and only a signed owner commit skips holding the job. Requiring a signature on every code-repo
  commit waits on `solos setup` turning signing on in code checkouts. The check uses the space checkout as it stands and does not fetch.
