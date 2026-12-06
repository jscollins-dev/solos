# SOLOS

A terminal-first operating system for a one-person business, run by a person and their AI agents through one command.

I run a small web studio alone, with AI agents doing real work. The hard part was never getting an agent to write
code. It was keeping several of them from stepping on each other, knowing who is doing what, and stopping them from
doing what only I should do. Rules written into a prompt don't hold. SOLOS moves the rules into a command that refuses
what is wrong, and keeps all of the state in git.

```sh
bash demo/race.sh   # two agents start the same job at the same moment: one wins, one is refused (git and Node only)
```

## How it works

- **A space is a git repo.** A business, a household, a side project. Jobs are markdown files with a small frontmatter
  block, grouped by area (`areas/marketing/jobs/B1-draft-the-spring-newsletter.md`). There is no database.
- **The command is the only way to change a job.** Agents run `solos start`, `checkpoint`, `ask` and `job done`. The
  command checks the move, writes the file and commits it with trailers (`Job:`, `Event:`, `Executor:`, `Via: solos`).
- **A push is the lock.** A claim counts only once its commit reaches the remote. When two agents claim one job, both
  push, one is rejected, pulls, sees the claim and is refused cleanly. There is no server and no lock service.
- **Every commit is signed, and CI checks the history.** Each agent signs with its own SSH key. On every push the
  space's CI replays the new commits and fails anything that got past the local hooks: an unsigned commit, a commit
  claiming to be someone else, work on a job its signer doesn't hold, a forged `Via: solos` commit, an agent changing
  who may do what, a job moved past an unanswered question. See [docs/security.md](docs/security.md).
- **Agents ask instead of guessing.** `solos ask` parks the job and stops the agent. The owner answers and the agent is
  started again on the job. An agent the owner talks to in a chat app can record the owner's answer, marked as relayed.
- **The owner keeps the last word.** A job can need the owner's review before it counts as done. The owner can freeze
  one agent or all of them from any machine, and only the owner changes who may work where.
- **Work can be planned.** Jobs can depend on other jobs and review another job's work (never by the agent that did
  it). A pipeline file turns one job into a set of child jobs, wired together, in one commit.
- **It works offline.** Checkpoints and notes queue and are pushed later. Anything that needs the lock refuses and
  changes nothing.

```mermaid
flowchart LR
  O[Owner] -- "solos job work W12" --> A[Agent on a server]
  A -- "start, checkpoint, ask, job done" --> S[(Space repo on GitHub)]
  S -- "every push" --> CI[CI: signatures, claims, rules]
  A -. "ask" .-> O
  O -- "answer, approve, return" --> S
```

## Status

Early, and in daily use by its author: one person, a Claude Code agent and a hosted agent working real jobs from a
small server since December 2026. Version 0.6. The design is settled; commands still change between minor versions.
[CHANGELOG.md](CHANGELOG.md) lists what each release added.

Built: the job lifecycle and session commands, claims, review, ask and answer, freeze, offline queueing, signed
commits checked in CI, a secret scan, a leak check for public repos, dependencies, reviews and pipelines.
Next: starting workers on every ready job of a plan, a gate for production changes, and budgets.

## Try it

You need Node 22 or later and git.

```sh
git clone <this repo's URL> ~/solos/core
cd ~/solos/core
npm test           # builds throwaway spaces with local bare repos standing in for GitHub, and races machines
bash demo/race.sh  # the claim race
```

To set up a space of your own, start from the `solos-example` repo, published next to this one, which shows the shape of a
space and walks through a session, then:

```sh
ln -s ~/solos/core/cli/solos.mjs /usr/local/bin/solos   # or anywhere on your PATH
solos setup --config <your solos-config repo or folder> --executor you@this-machine --signing-key ~/.ssh/id_ed25519
solos doctor
```

## A session

```sh
solos job new bakery/marketing "Draft the spring newsletter" --review
solos start B12
solos context B12                      # the job, the space's rules, the area's notes
solos checkpoint B12 "Outline written"
solos ask B12 "Lead with the open house or the new hours?"
#   the owner answers: solos job answer B12 "Open house"
solos resume B12
solos job done B12 "Draft in areas/marketing/newsletter/spring.md"   # goes to the owner for review
```

`solos help` lists every command. Agents read [AGENTS.md](AGENTS.md); the full rules are in [docs/spec.md](docs/spec.md).

## Layout

| Path | What |
|---|---|
| `cli/` | the command: `solos.mjs`, one file per command in `commands/`, shared code in `lib/` |
| `hooks/` | git hooks for every space: commit rules, the secret scan, the leak check |
| `templates/` | the CI workflow for a space, and an example pipeline |
| `schemas/` | JSON schemas for `space.json`, `executors.json` and job frontmatter |
| `setup/box.sh` | prepares an Ubuntu server for agents: a Linux user each, SSH keys only, a firewall |
| `demo/` | `race.sh`, the claim race |
| `docs/` | the spec and the security model |
| `test/` | node:test suites, no dependencies |

## License

MIT
