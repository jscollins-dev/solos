# SOLOS

[![test](https://github.com/jscollins-dev/solos/actions/workflows/test.yml/badge.svg)](https://github.com/jscollins-dev/solos/actions/workflows/test.yml)

A terminal-first operating system for a one-person business, run by a person and their AI agents through one command.

The rules live in a command that refuses what is wrong, not in a prompt an agent may ignore, and all of the state is
in git, so several agents can work in one business at once without stepping on each other.

```sh
npm run demo   # two agents take the same job at the same moment: one wins, one is refused (see Try it)
```

## How it works

- A space is a git repo: a business, or one part of a life. Jobs are markdown files with a small frontmatter
  block, grouped by area (`areas/marketing/jobs/B1-draft-the-spring-newsletter.md`). There is no database.
- The command is the only way to change a job. Agents run `solos start`, `checkpoint`, `ask` and `job done`. The
  command checks the move, writes the file and commits it with trailers (`Job:`, `Event:`, `Executor:`, `Via: solos`).
- A push is the lock. A claim counts only once its commit reaches the remote. When two agents claim one job, both
  push, one is rejected, pulls, sees the claim and is refused cleanly. There is no server and no lock service.
- Every commit is signed, and CI checks the history. Each agent signs with its own SSH key. On every push the
  space's CI replays the new commits and fails anything that got past the local hooks: an unsigned commit, a commit
  claiming to be someone else, work on a job its signer doesn't hold, a forged `Via: solos` commit, an agent changing
  who may do what, a job moved past an unanswered question. See [docs/security.md](docs/security.md).
- Agents ask instead of guessing. `solos ask` parks the job and stops the agent. The owner answers and the agent is
  started again on the job. An agent the owner talks to in a chat app can record the owner's answer, marked as relayed.
- The owner keeps the last word. A job can need the owner's review before it counts as done. The owner can freeze
  one agent or all of them from any machine, and only the owner changes who may work where.
- Work can be planned. Jobs can depend on other jobs and review another job's work (never by the agent that did
  it). A pipeline file turns one job into a set of child jobs, wired together, in one commit.
- It works offline. Checkpoints and notes queue and are pushed later. Anything that needs the lock refuses and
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
commits checked in CI, a secret scan, a leak check for public repos, a check that commits in your code repos carry
the job, dependencies, reviews and pipelines.
Next: starting workers on every ready job of a plan, a gate for production changes, and budgets.

## Try it

You need git and Node 22 or later, on macOS or Linux. Nothing is installed. Apart from the folder you clone into,
the demo and the tests touch nothing outside a temporary folder.

```sh
git clone https://github.com/jscollins-dev/solos.git ~/solos/core
cd ~/solos/core
```

**See it work (a few seconds).** Run `npm run demo` (the same as `bash demo/race.sh`). It sets up a pretend
GitHub and a small bakery's jobs in a temporary folder, has two AI agents take the same job at the same moment, and
shows that exactly one gets it while the other is told who has it and moves on. It ends with a short summary of
what happened.

**Run the tests (about a minute on Linux, a minute and a half on macOS).** Run `npm test`. It first checks the code's own rules
(`checks/rules.mjs`), then runs every test with Node's test runner. Each test builds throwaway spaces with local bare
repos standing in for GitHub and drives the real `solos` command and real git, including machines racing for the
same job, so most tests take a few seconds. A passing run ends with a summary showing `fail 0`. `bash demo/check-race.sh` runs the
demo eight times and checks each run, as CI does.

To set up a space of your own, start from [solos-example](https://github.com/jscollins-dev/solos-example), which shows the shape of a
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
| `checks/` | `rules.mjs`, the code's own rules, run before the tests |
| `demo/` | `race.sh`, the claim race; `check-race.sh`, which runs it repeatedly and checks each run |
| `docs/` | the spec, the security model and the software factory design note |
| `test/` | node:test suites, no dependencies |

## License

MIT
