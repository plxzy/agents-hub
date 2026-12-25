# GitHub review publisher

The always-on dok publisher turns completed review bundles of the mapped repositories into
GitHub draft PRs. Pi has no GitHub credential. The publisher has only the mapped
bare repositories, a private GitHub App key, a dedicated Hub credential and its own
state/socket volumes. dev-workflow remains internal.

A completed changed receipt and its verified R2 bundle queue one immutable job.
Publication verifies checksum, Git objects, exact head and base ancestry before
pushing `review/agents/<conversation-root>`. Retries reconcile the existing branch
and PR. Follow-ups fast-forward that branch without replacing human PR edits.
Unexpected branch changes or a closed PR needing another commit block publication.
A blocked job also holds later jobs in its conversation. `publish_review {run_id}`
retries/backfills the saved artifact without running Pi again. No merge is performed.

A *new* PR's title comes from the run receipt: the agent's own leading summary
line in its final output when it can name the change (a single plain sentence,
no secrets, at most 400 characters before the 120-character cap), otherwise the
task-derived title previously used. The publisher never PATCHes an existing
PR's title, so a conversation's draft keeps the title set when its first run
was published; a follow-up run may be re-titled only if the PR is later
recreated. The PR body keeps the full agent report.

Independent runs ask the publisher to fetch GitHub main into an immutable per-run
ref before checkout. Failure stops setup; it cannot silently use stale main.
Published continuations fetch the current PR head; internal continuations and interrupted-run recovery retain their saved commits.
The receipt records the fetched commit and observation time. Publication of an
older saved result does not establish acceptance against today's main.

## Install

Create a private owner-only GitHub App, disable webhooks and install only on the
allowed repositories. Permissions: Contents, Pull requests and Workflows write;
Metadata read. Tokens are short-lived and requested for one repository at a time;
base-fetch tokens have only Contents read. Store the PEM and publisher.json outside
this repository, mode 600, in a mode-700 directory owned by UID 1000 on dok.

Configuration (replace placeholders; never commit real credentials):

```json
{
  "endpoint": "https://YOUR-HUB.workers.dev",
  "token": "DEDICATED-HUB-PUBLISHER-SECRET",
  "state": "/state",
  "socket": "/control/publisher.sock",
  "github": { "app_id": 0, "installation_id": 0, "private_key_file": "/config/github-app.pem" },
  "repositories": {
    "vm": { "github": "OWNER/vm", "base": "main", "repository": "/repos/vm.git" }
  }
}
```

1. Apply Hub migration `0008_review_publications.sql`, set matching
   `REVIEW_PUBLISHER_TOKEN`, deploy Hub. Existing Mac and dok credentials are separate.
2. Create external volumes `agents-review-state`, `agents-review-control` and
   `agents-review-config`, owned by container UID 1000. Copy the private configuration
   and PEM into the config volume, mode 600 (directory 700). Rootless Docker maps
   host and container UIDs differently; do not relax file permissions to compensate.
   Build from the repository root with this directory's Dockerfile.
3. Run this directory's Compose project. It mounts configuration read-only and uses
   volume subpaths of existing `agents-home`. Each mapped repository needs its own mount.
   `compose.yaml` has the one for `vm`: change it if you have no such repository, and put more
   in a `compose.override.yaml` next to it, which Git ignores:

   ```yaml
   services:
     publisher:
       volumes:
         - { type: volume, source: runner_home, target: /repos/NAME.git, volume: { subpath: repos/NAME.git } }
   ```
4. Add `reviewPublisher: {socket: "/run/agents-review/publisher.sock",
   repositories: ["vm"]}` to the private runner config. Install the
   committed workflow revision using the runner's draining installer and updated
   Compose file. Never start a second supervisor.
5. Insert exact mappings into `review_repositories` with `enabled_after` set to the
   activation time. Historical jobs are excluded unless explicitly backfilled.

The dashboard shows publisher liveness, publication state, retry action and PR link.
Health is stale after 60 seconds without Hub contact. Logs contain run ID/status;
Git diagnostics and credential values are never returned. Leases renew every 15
seconds, expire after five minutes, and serialize unfinished jobs per conversation.
Transient failures retry with capped backoff; permissions/conflicts require repair.

## Verify and rollback

Run `node --test tools/review-publisher/publisher.test.mjs` and the Hub/workflow suites.
Verify real GitHub PR head equals the saved receipt; check draft status separately
from CI success. Stop/restart the publisher to test durable retry. A healthy
container alone does not establish end-to-end publication.

Rollback: drain the runner before restoring its previous release/config/Compose;
stop this Compose project and remove the trusted repository rows to stop automatic
queueing. Retain queue tables, R2 bundles, state volumes and GitHub branches/PRs for
recovery. Never delete review work to roll back a service. Restoring an older runner
also restores its earlier base-selection behavior.

## PR continuation and merge cleanup

Apply additive migration `0009_review_state.sql` before deploying the updated Hub, publisher and runner.
`review_threads.observation` stores dated PR state independently of the last published run commit.
The existing publisher polls linked PRs every minute, and `/prepare-review` always checks GitHub again.
Preparation records under the private `bases/` directory bind the run to its fetched PR head; publication
checks that trusted record and fast-forward ancestry. Read tokens for PR observation additionally request
Pull requests read. Pi still has no GitHub credential.

Automatic remote deletion defaults off. After live acceptance set `cleanupMergedBranches: true` in the
private publisher configuration. Only Hub branch names with a verified merged PR are eligible. The
merge commit must be reachable from freshly fetched main, the tip must equal the merged PR head, and no
open PR may still use it. Deletion uses an exact-head lease; changed branches are preserved. Private
`cleanup/` records retain the proof. Already deleted branches and retries after merge are idempotent.
Rollback can disable this flag and restore the previous release; retain all DB rows, pinned refs and bundles.
