# Facility Maintenance

This repository contains the Maintenance API and the local stack for Identity, Property,
Notifications, and the frontend.

## Requirements

- Git, Docker with Compose v2, OpenSSL, and mkcert for a locally trusted certificate.
- For Kubernetes, Kind v0.33.0, kubectl 1.37.x, and Helm 4.

## Clone and configure

```sh
git clone --recurse-submodules https://github.com/BrikenaAhmeti/facility-maintenance-backend.git
cd facility-maintenance-backend
```

For an existing checkout, run `git submodule update --init --recursive`.

```sh
for service in identity property maintenance notification; do
  if [ ! -f "env/$service.env" ]; then
    cp "env/$service.env.example" "env/$service.env"
  fi
done
```

Set `JWT_PUBLIC_KEY` in all four env files to the same RSA public key of at least 2048 bits.
Set `JWT_PRIVATE_KEY` in `env/identity.env` to the matching private key.
Write the PEM on one line with literal `\n` between its lines. If you need a key pair, these
commands keep the private key in a temporary directory outside the repository.

```sh
jwtDir=$(mktemp -d)
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$jwtDir/jwt-key.pem"
openssl pkey -in "$jwtDir/jwt-key.pem" -pubout | awk 'NR > 1 { printf "\\n" } { printf "%s", $0 } END { print "" }'
```

Set `GRAFANA_ADMIN_PASSWORD`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` before starting
either stack. Compose reads them from the shell or root `.env`. Export them in the shell for Kind.
Keep the same storage credentials when restarting a stack with existing data.

Use the existing certificate and key in `infra/nginx/certs` or create them if both files are absent.

```sh
mkdir -p infra/nginx/certs
mkcert -install
mkcert -cert-file infra/nginx/certs/domus.localhost.pem \
  -key-file infra/nginx/certs/domus.localhost-key.pem domus.localhost
```

## Docker Compose

```sh
docker compose up --build -d --wait
docker compose ps
```

Open the frontend at [domus.localhost](https://domus.localhost). The gateway serves all four
API bases, `/ws` and signed photo downloads over HTTPS. The service ports 3000–3003 stay
available on loopback for direct API and health checks. To use another HTTPS port or origin, set
`COMPOSE_FRONTEND_PORT` and `COMPOSE_PUBLIC_ORIGIN` together and use a certificate for that host.

Identity and Maintenance migrations run before their HTTP servers start. To load local data,
set `SEED_PASSWORD` in `env/identity.env` before starting the stack, then run these commands.

```sh
docker compose exec -T identity node dist/database/seed.js
docker compose exec -T property node dist/database/seed.js
docker compose run --rm --no-deps -T -v "$PWD/seeds:/app/seeds:ro" \
  maintenance node dist/database/seed.js
```

Once the `events.maintenance` and `events.property` queues have active consumers in
RabbitMQ management, populate their local copies.

```sh
docker compose exec -T identity node dist/events-replay.js
docker compose exec -T property node dist/events-replay.js
docker compose exec -T maintenance node dist/events-replay.js
```

After the Maintenance replay has been applied, mark the Property rebuild complete with
`docker compose exec -T property node dist/work-orders/protection-readiness.js complete`.
Property returns `503` on archive requests until that point. Subsequent ticket changes
can take time to reach Property through RabbitMQ.

Use `docker compose down` to stop Compose. Run one local stack at a time to avoid port conflicts.

### Compose smoke test

Run `node scripts/compose-smoke.mjs` with the Node version in `.nvmrc`. The test creates a
separate Compose project with temporary credentials, ports, and volumes. It checks migrations,
seeds, consumer readiness, all three replays, Mailpit delivery, and the report-to-confirmation
flow. It also checks that signed photo URLs open from the host and that unsigned reads fail.
The script prints service logs when a check fails and removes its containers and volumes.

### HTTP contract tests

Run `npm run test:api` against an isolated local or cluster stack. The runner checks all four
services and writes redacted results to `tests/reports`. See the [HTTP runner setup](tests/api/README.md).

## Kubernetes

If you set `KUBE_POSTGRES_PASSWORD`, use the same password in the service database URLs.
`KUBE_RABBITMQ_PASSWORD` sets the password for the `facility` management account.

```sh
scripts/k8s-up.sh
```

The script creates or reuses the `domus` Kind cluster, installs Traefik and the Gateway API CRDs,
creates the runtime secrets, builds and loads the five `:local` images, and waits for the
deployments to become ready. The Identity and Maintenance init containers apply migrations.
RustFS stores private photos on a persistent volume. The gateway passes the signed photo
path and query through to RustFS, which checks the signature before serving the file.

To seed a disposable cluster, set `SEED_PASSWORD` in `env/identity.env` before starting it.

```sh
kubectl --context kind-domus -n domus exec deployment/identity -- node dist/database/seed.js
kubectl --context kind-domus -n domus exec deployment/property -- node dist/database/seed.js
kubectl --context kind-domus -n domus exec -i statefulset/postgres -- \
  psql -U postgres -d maintenance -v ON_ERROR_STOP=1 < seeds/work-order-sla.sql
for service in identity property maintenance; do
  kubectl --context kind-domus -n domus exec "deployment/$service" -- node dist/events-replay.js
done
kubectl --context kind-domus -n domus exec deployment/property -- \
  node dist/work-orders/protection-readiness.js complete
```

In another terminal, run `scripts/port-forward.sh` for Grafana, Prometheus, RabbitMQ management,
and Mailpit. Stop the forwards with Ctrl+C. Use `scripts/k8s-down.sh` to delete the Kind cluster
and its data.

## API bases and local ports

Both gateways use the same public HTTPS origin and route these bases.

| Service       | Frontend base        | Routes                                                                                          |
| ------------- | -------------------- | ----------------------------------------------------------------------------------------------- |
| Identity      | `/api/v1`            | Auth, users, clients, registration, catalog plans, quotes, checkout, subscriptions and invoices |
| Property      | `/api/property`      | Nodes, items and catalog                                                                        |
| Maintenance   | `/api/maintenance`   | Dashboard, shifts and preventive schedules, work orders, messages and exports                   |
| Notifications | `/api/notifications` | Inbox, failed deliveries and audit logs                                                         |

Canonical `/api/v1` routes also work for all four services. The refresh cookie still uses
`/api/v1/auth`. The inbox connects to `wss://domus.localhost/ws`. Notifications sends test mail
to Mailpit in both stacks.

| Service              | Docker Compose                                        | Kubernetes                                                 |
| -------------------- | ----------------------------------------------------- | ---------------------------------------------------------- |
| Frontend and API     | [domus.localhost](https://domus.localhost)            | [domus.localhost](https://domus.localhost)                 |
| Maintenance health   | [127.0.0.1:3000/health](http://127.0.0.1:3000/health) | `maintenance:3000/health` in the cluster                   |
| Identity health      | [127.0.0.1:3001/health](http://127.0.0.1:3001/health) | `identity:3001/health` in the cluster                      |
| Property health      | [127.0.0.1:3002/health](http://127.0.0.1:3002/health) | `property:3002/health` in the cluster                      |
| Notifications health | [127.0.0.1:3003/health](http://127.0.0.1:3003/health) | `notification:3003/health` in the cluster                  |
| Grafana              | [127.0.0.1:3004](http://127.0.0.1:3004)               | [localhost:3000](http://localhost:3000) via port-forward   |
| Prometheus           | [127.0.0.1:9090](http://127.0.0.1:9090)               | [localhost:9090](http://localhost:9090) via port-forward   |
| RabbitMQ management  | [127.0.0.1:15672](http://127.0.0.1:15672)             | [localhost:15672](http://localhost:15672) via port-forward |
| Mailpit              | [127.0.0.1:8025](http://127.0.0.1:8025)               | [localhost:8025](http://localhost:8025) via port-forward   |
| Photos               | Signed HTTPS links from the Maintenance API           | Signed HTTPS links from the Maintenance API                |

Both gateways serve HTTPS on 443 and redirect HTTP on 80. Grafana's default username
is `admin`. Sign in to RabbitMQ management as `facility`.

## Service events

Compose and Kubernetes provision a RabbitMQ account for each service. If you already have service
env files, update their `RABBITMQ_URL` values from the matching examples. For a separate deployment,
use the service's own RabbitMQ credentials and a RabbitMQ version of at least 4.3. Set
`RABBITMQ_TLS=true` to use `amqps` and use the broker's TLS port in the URL.

Use `EventPublisher` to send an event on the `events` topic exchange. A service can register an
`EventConsumer` subclass with an `eventSubscription` and a validation class for each type and
version it handles. Successful event IDs are kept per service in Redis for seven days. Failed
handlers get three delayed retries before the message goes to `events.<service>.dead-letter`.
Invalid envelopes and payloads go directly to that queue.

Each backend exposes `npm run events:replay`. Register an `EventReplay` provider that yields
the service's current state as events. Replay assigns fresh event IDs so consumers can process
those snapshots.

RabbitMQ handles the retry delay and delivery limit on the service's quorum queue. [RabbitMQ quorum queues](https://www.rabbitmq.com/docs/quorum-queues)

Outside Compose, run `npm run migrate` followed by `npm run seed` with `DATABASE_URL` pointing to
the Maintenance database. Once its consumer is running, use `npm run events:replay` in Identity
and Property to populate the local copies from existing data.

## Work orders

`POST /api/v1/work-orders` requires an `Idempotency-Key` and accepts either an `itemId` or a
`nodeId` with a `category`. Location reports can use covered areas that have no items. Reporting
uses Identity's `ClientAccessSnapshot` and `ClientPlanSnapshot` and Property's `ItemSnapshot` and
`NodeSnapshot` events. Replay both services after upgrading them to versions that publish these
events.

`GET /api/v1/work-orders/shared` lists common-area reports at the member's active client sites.
Each entry includes the work order number, place, category and status. Existing reports with
unknown site or unit scope remain available through the regular work-order routes.

`GET /api/v1/work-orders` accepts `status`, `priority`, `category`, `city`, `siteRef`, `clientId`,
`reporterId`, `assigneeId`, `assigneeIds`, `nodeId`, `search` and `mode`. Pass `assigneeIds` as
comma-separated IDs or repeat the query parameter. Choose `day=YYYY-MM-DD`, `month=YYYY-MM`,
`year=YYYY` or a `from` and `to` range. These filters use the report's creation time.
Calendar dates use Europe/Tirane, including the full day for a date-only `to`. Timestamps with
explicit offsets also work in ranges.

Use `minElapsedMinutes` and `maxElapsedMinutes` to filter elapsed time. Time starts when the
report is created and ends at its latest completion or cancellation. Open and reopened work
orders use the current time. Lists include the site reference, city code and elapsed minutes.
They can be sorted with `sortBy` and `sortOrder` and paged with `page` and `pageSize`. The
default order is newest first. `GET /api/v1/work-orders/:id` includes the work order's history.

`GET /api/v1/dashboard/summary` and `GET /api/v1/dashboard/technicians` use the same filters
for platform and client admins. The work-order list and both dashboard routes default platform
admins to `mode=managed`. They can use `mode=self` or `mode=all`. Client admins see their own
organization's work orders.

The dashboard counts overdue and urgent orders among open work. Workload counts open assigned
orders. The first acknowledgement uses the earliest acknowledgement in the history. Completion
averages use the latest transition to done for orders currently done or confirmed. Technician
counts follow current assignments, and timing metrics follow the technician who took the action.
Dashboards cache responses in Redis for up to 30 seconds per user, role, organization and filter
set. Work-order changes and relevant projection updates invalidate results for the affected
client and for queries across clients.

Assignment takes `assigneeId` and cancellation requires a nonempty `reason`. Suggestions return
eligible technicians in order of open assignments. Redis scores refresh from current work orders
when suggestions are requested.

`GET /api/v1/work-orders/offers` lists up to 25 current offers the technician can claim.
`POST /api/v1/work-orders/:id/claim` assigns and acknowledges an offer in one transaction.
An offer that has already been taken returns 409. An unanswered urgent offer emits
`WorkOrderUrgentOfferEscalated` after ten minutes of paid service time per offer cycle.

`PATCH /api/v1/work-orders/:id/status` accepts `status: "en_route"` with `etaMinMinutes`,
`etaMaxMinutes` and `note`. `status: "done"` requires `workSummary`. The work-order history
includes those details. Reporting or reopening emits `WorkOrderOpened`. Marking work done or
cancelling emits `WorkOrderClosed`.

`GET /api/v1/work-orders/:id/messages` returns the private thread newest first with `page` and
`pageSize`. The reporter, owning client admins and current assignee can read and post messages.
`POST /api/v1/work-orders/:id/messages` takes plain `text` and a UUID `clientMessageId`. Retrying
the same message ID and text as the same sender returns the existing message. Reopening keeps the
thread. Time-log notes are stored separately.

Assigned technicians can add time at `POST /api/v1/work-orders/:id/logs` with `minutes` and `note`
and record parts at `POST /api/v1/work-orders/:id/parts` with `name`, `quantity` and `unitPrice`.
Minutes and quantity are positive integers. Unit prices support up to two decimal places.

Managed visits are reserved on claim or acknowledgement and also when an assigned technician
starts work directly. Each site uses its allowance for the Europe/Tirane calendar year.
Cancellation releases the reservation. Reopening keeps the same reservation, and confirmation
consumes it once. Each visit includes the first 60 minutes across all work on the ticket.

Platform admins can change the demo defaults at `PATCH /api/v1/work-orders/rates` using
`hourlyRateCents` or `extraVisitCents`. New reservations use the current rates. The initial
defaults are €30 per hour and €15 per extra visit.

After acceptance, platform staff can quote `minutes` and `parts` at
`POST /api/v1/work-orders/:id/estimate`. Each part has a `name`, `quantity` and
`unitPriceCents`. An extra visit starts with a pending estimate. The owning client admin reviews
the current revision at `POST /api/v1/work-orders/:id/estimate/decision` with `revision` and
`decision` set to `approve` or `reject`. `GET /api/v1/work-orders/:id/estimate` returns
the reservation, current estimate and final charges to authorized users.

Confirmation emits `WorkOrderChargesFinalized` v1 for approved billable work, using actual
managed time and parts. Self-team work is excluded. Existing entries are kept as recorded.
`WorkOrderSiteUsageChanged` v1 sends versioned visit totals and unresolved jobs for the site,
including work awaiting confirmation. A new plan snapshot also refreshes these totals.

`POST /api/v1/work-orders/:id/attachments` accepts multipart fields `file` and `kind`.
Assigned technicians can upload `before` and `after` images. The reporter and client admin can
upload `report` images. JPEG, PNG, GIF, WebP, AVIF and HEIC/HEIF files are limited to 5 MiB.
The work order detail includes logs, parts and attachments. Attachment responses include URLs
that expire after five minutes.

Uploads use a private bucket. Compose and Kind send uploads to `http://storage:9000` and sign
downloads for the public HTTPS origin. For deployments with an existing bucket, set `S3_ENDPOINT`,
`S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` for Maintenance. Set
`S3_PUBLIC_ENDPOINT` if browsers reach the storage server at a different URL. `S3_REGION`
defaults to `us-east-1`. The keys need read, write and delete access to the `work-orders/` prefix.

## API and audit

Run `npm run docs:openapi` locally to regenerate [docs/openapi.json](docs/openapi.json) from the
Nest controllers. The generator uses an ephemeral key and does not start a listener or connect
to services.

Maintenance checks active Identity membership before serving protected requests. After applying
the database migrations, run Identity's `npm run events:replay` with the Maintenance consumer
running to populate staff and client access. Revocations take effect when Maintenance applies the
updated snapshot.

Maintenance publishes `AuditRecorded` v1 through the work order outbox. Audit records contain
the actor, client, target, outcome and changed field names. Private text and signed photo URLs
stay out of audit records. Set `DEMO_SERVED_BY=true` in demos to return the pod hostname in
`X-Served-By`. It defaults to `false`.

## GitHub Actions

**Local Kubernetes Deploy** runs on pushes to `main` and can be started manually with a GHCR tag.
It defaults to `latest`. The selected tag must exist for all five Facility Maintenance images.
The workflow creates a fresh Kind cluster on the runner, loads the published images, and checks
service health and admin login through the Gateway.

Set the `JWT_PUBLIC_KEY` and `JWT_PRIVATE_KEY` Actions secrets to the matching RSA PEMs. Set
`SMOKE_ADMIN_EMAIL` to `admin@facility.test` and set `SMOKE_ADMIN_PASSWORD` to the seed password.
The runner applies the pinned Identity submodule's migrations and uses `SMOKE_ADMIN_PASSWORD`
as `SEED_PASSWORD` before it checks `/api/v1/auth/login`.

For private submodules, set `SUBMODULES_TOKEN` to a token with read access to their repositories.
For private GHCR packages, grant this repository read access under each package's Actions settings.
