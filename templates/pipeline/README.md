---
title: Move a site to a new stack
steps:
  - { id: archive, title: Archive the old site }
  - { id: build, title: Build the new site, after: [archive], check: "npm test" }
  - { id: copy-review, title: Copy and voice review, review_of: build }
  - { id: code-review, title: Code review, review_of: build }
  - { id: checks, title: Accessibility, SEO and readiness checks, after: [copy-review, code-review] }
  - { id: preview, title: Send the preview to the client, after: [checks], gate: owner }
  - { id: go-live, title: Production deploy and DNS, after: [preview], gate: ship }
---
# Move a site to a new stack

An example pipeline. Copy this folder to `areas/<area>/pipelines/<name>/` in a space, change the steps, and set
`pipeline: <name>` on a job in that area (`solos job new ... --pipeline <name>`); `solos job plan <id>` then makes
one child job per step. Each child's `solos context` includes this file, so write here how each step is done:
the runbooks, scripts and checks to use, and what "done" means for each.

## archive

## build

The step's `check` runs when the worker marks it done. If it fails, the worker fixes the work and tries again; the third failure comes to whoever holds the parent job.

## copy-review, code-review

Reviews run on a different worker from the one that built the site. Return the work with what to fix.

## checks

## preview

An owner gate: the owner approves before it counts as done. Nobody but the owner emails the client.

## go-live

A ship gate: deploys and DNS changes go through the owner.
