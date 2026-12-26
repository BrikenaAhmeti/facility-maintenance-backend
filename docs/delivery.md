# Delivery verification and rollback

## Gates

Backend CI runs lint, type checks for the backend and HTTP runner, unit tests, PostgreSQL, Redis
and RabbitMQ end-to-end tests, and the production build. The root end-to-end files run serially
because some subscribe to the same RabbitMQ queue. Only a successful main push reaches the
existing Maintenance image publishing job.

Local Kubernetes Deploy starts after a successful Backend CI push on this repository's `main`.
A manual run on `main` may select a full SHA with a successful main push run. The workflow checks
out that exact Maintenance commit and its recursive submodules. The image tag for each of Identity,
Property, Notifications and the frontend is its own Gitlink SHA. GHCR images must match both the
expected OCI source repository and revision. The workflow records the registry digest and loads the
verified images into Kind. The deployments only use loaded images. The nested workflows continue
to own their independent test and publishing jobs.

If the repositories are private, give `SUBMODULES_TOKEN` read access to the submodules and allow
the parent repository to read each GHCR package. Supply both JWT Actions secrets to use an existing
RSA pair, or leave both unset for a disposable pair. The database, storage, broker, and seed
credentials are generated in the runner's temporary directory.

## Order and diagnostics

1. Verify the five image versions, create a fresh Kind cluster, install the Gateway API and
   Traefik, apply secrets and migration files, and load the verified images.
2. Apply Kustomize. Identity and Maintenance migrations run in init containers before the HTTP
   servers become ready. Maintenance also creates or checks the private photo bucket.
3. Wait for all workloads, Gateway programming, accepted route references, and all four event
   consumers. Seed Identity, Property and the Maintenance SLA rules.
4. Replay Identity, Property and Maintenance in that order, waiting for the event queues between
   replays. Mark the Property protection rebuild complete.
5. Check service health, HTTP-to-HTTPS redirect, the frontend and the 41 HTTP API cases.

The workflow uploads the current run's redacted HTTP report. Failure diagnostics list workload and
container state, event reasons, and summaries of structured warnings and errors. They omit raw
pod messages, request payloads, credentials, and Kubernetes Secret values.

For a local run, use a fresh test directory with ports 80 and 443 available. Install the repository's
Node version, Kind, kubectl, Helm, jq, and OpenSSL. `scripts/k8s-up.sh` builds the checkouts for
local testing. Use `--reviewed-local` to exercise the image checks against locally built SHA-tagged
images with the same OCI labels as CI. `--reviewed` reads the registry versions.

```sh
testDir=$(mktemp -d)
scripts/kind-test-env.sh "$testDir/stack"
source "$testDir/stack/runtime.sh"
scripts/k8s-up.sh
scripts/kind-test-verify.sh
scripts/k8s-down.sh
```

The [local Kind API report](../tests/reports/cluster.json) records an actual disposable deployment
using the reviewed application revisions and locally built images.

## Rollback

Identify the previous passing Maintenance SHA, its four Gitlink SHAs, and their recorded image
digests. For a disposable test deployment, select that Maintenance SHA on the manual workflow.
Verify the resolved digests against the recorded ones before using the bundle. Re-run readiness,
replay and the four API checks before treating that version as verified.

In a persistent environment, check whether the previous services can read the current database
schema and event versions before switching images. Keep the existing secrets, database and object
storage volumes. If the schema or data is incompatible, restore a tested set of matching database
and storage backups before starting the previous bundle. A pod rollback alone only switches the
workload, so the databases and queues retain their current state.
