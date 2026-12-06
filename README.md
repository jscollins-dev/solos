# SOLOS

A terminal-first operating system for a one-person business and life, run by people and AI agents through one command.

SOLOS is two things:

- **The `solos` command,** in this repo. Node 22, no dependencies.
- **Your spaces,** each a git repo of your own: a business, a household, a side project. Jobs, areas, rules and notes live there as plain markdown.

Agents do not work by following written rules. They run `solos start`, `solos checkpoint`, `solos ask` and `solos job done`, and the command refuses what is wrong: a job someone else holds, a status change that makes no sense, a secret in a commit, an agent working outside the areas it is allowed. A claim is a pushed git commit, so two agents can never hold the same job.

## Status

Early. The spec is in `docs/spec.md`. Things will change.

## Install

```sh
git clone <this repo> ~/solos/core
ln -s ~/solos/core/cli/solos.mjs /usr/local/bin/solos   # or anywhere on your PATH
solos setup --config <your solos-config repo> --executor you@this-machine
solos doctor
```

`solos-config` is a small private repo with `spaces.json` (your spaces), `freeze.json` and your own rules. See the example space for the shape of a space.

To keep private names out of public repos, list them in `leak-check.txt` and the public repos in `public.json` in your config; every push to a public repo is then checked, and `solos leak-check` checks any repo on demand (see "Public repos and the leak check" in `docs/spec.md`).

## A session

```sh
solos job new --area marketing "Draft the spring newsletter"
solos start T12
solos context T12
solos checkpoint T12 "Outline written"
solos ask T12 "Lead with the open house or the new hours?"
solos job done T12 "Draft in areas/marketing/newsletter/spring.md"
```

`solos help` lists every command.

## Tests

```sh
npm test
```

The tests build throwaway spaces with local bare repos standing in for GitHub, and race several "machines" against each other.

## License

MIT
