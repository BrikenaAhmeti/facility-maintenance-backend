# Local operations

## Versions

| Part                         | Version in the project                                                                                           |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Backend runtime and compiler | Node 26.13.1, TypeScript 6.0.3, NestJS 12.6.3, CQRS 12.1.3                                                       |
| Backend data clients         | Drizzle ORM 0.45.4, Mongoose 9.13.1, ioredis 6.1.0, amqplib 2.4.3                                                |
| Storage and mail clients     | AWS SDK S3 3.1194.0 in Maintenance, Nodemailer 10.6.6 in Notifications                                           |
| Frontend                     | Node 22, React 19.3.1, Vite 8.4.0, Tailwind CSS 4.3.5, TanStack Query 5.108.4                                    |
| Test tools                   | Node test runner, Vitest 5.1.2, Playwright 1.66.1, k6 2.4.0                                                      |
| Full local stack             | PostgreSQL 19.0, MongoDB 9.0.8, Redis 8.12.0, RabbitMQ 4.4.1, Mailpit 1.34.1                                     |
| HTTPS and monitoring         | Nginx 1.30.8 for Compose, Prometheus 3.17.0, Grafana 13.4.0                                                      |
| Kind workflow                | Kind 0.33.0 on Kubernetes 1.37.0, kubectl 1.37.4, Helm 4.3.3, Traefik 3.8.2 with chart 43.2.0, Gateway API 1.7.0 |

The package lockfiles specify JavaScript dependencies. [Compose](../docker-compose.yml) and
[Kustomize](../infra/kustomization.yaml) specify images. RustFS uses a pinned image digest in
both. The frontend build follows the Node 22 tag and its unprivileged Nginx stage follows
`stable-alpine`. Backend standalone and CI dependency images differ from the full local stack.

## Checkout and secrets

```sh
git clone --recurse-submodules https://github.com/BrikenaAhmeti/facility-maintenance-backend.git
cd facility-maintenance-backend
git submodule status --recursive
```

After checking out an existing revision, use `git submodule update --init --recursive` to
restore the selected versions. Review any nested local changes before switching versions.

Copy the four examples once for an interactive run.

```sh
for service in identity property maintenance notification; do
  if [ ! -f "env/$service.env" ]; then
    cp "env/$service.env.example" "env/$service.env"
  fi
done
```

Set a matching JWT key pair of at least 2048 bits. All services need `JWT_PUBLIC_KEY` and only
Identity needs `JWT_PRIVATE_KEY`. In an env file, represent line breaks in the PEM with literal
`\n`. Keep real env files, keys and certificates in local ignored paths. Use the service-specific
RabbitMQ URLs from the examples. For a reusable development stack, keep the database and object
storage credentials consistent with its volumes.

Set `SEED_PASSWORD` for Identity before seeding. Set `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY` and `GRAFANA_ADMIN_PASSWORD` in the shell or the root Compose `.env`.
Kind reads these from the shell. Use a locally trusted certificate covering `domus.localhost`.
If both certificate files are absent:

```sh
mkdir -p infra/nginx/certs
mkcert -install
mkcert -cert-file infra/nginx/certs/domus.localhost.pem \
  -key-file infra/nginx/certs/domus.localhost-key.pem domus.localhost
```

The disposable Kind helper generates its own credentials and TLS files in a new directory and
lets Node trust that certificate for the smoke test.

## Compose

```sh
docker compose up --build -d --wait
docker compose ps
```

Identity and Maintenance apply migrations before serving requests. Seed in this order after
dependencies are healthy.

```sh
docker compose exec -T identity node dist/database/seed.js
docker compose exec -T property node dist/database/seed.js
docker compose run --rm --no-deps -T -v "$PWD/seeds:/app/seeds:ro" \
  maintenance node dist/database/seed.js
docker compose exec -T rabbitmq su-exec rabbitmq rabbitmqctl -q list_queues name consumers
```

Once the four `events.<service>` queues have consumers, replay Identity, Property and Maintenance
in that order. Let each replay reach its consumers before completing Property's protection
rebuild. Until then an archive request can return `503 WORK_ORDER_PROTECTION_REBUILDING`.

```sh
for service in identity property maintenance; do
  docker compose exec -T "$service" node dist/events-replay.js
done
docker compose exec -T property node dist/work-orders/protection-readiness.js complete
```

Use `docker compose stop` to retain the running project's data for another rehearsal. Avoid
recreating volumes when you want to keep that data.

## Kind

For an isolated rehearsal with a new Kubernetes context:

```sh
testDir=$(mktemp -d)
scripts/kind-test-env.sh "$testDir/stack"
source "$testDir/stack/runtime.sh"
scripts/k8s-up.sh
scripts/kind-test-verify.sh
```

The startup script installs Traefik and the Gateway API, loads the five images, applies the
environment secrets and migration files, and waits for rollouts. Identity and Maintenance
migrate in init containers. Maintenance checks the private photo bucket before starting.
The verification script waits for consumers, seeds, replays, completes the Property rebuild
and runs the HTTP suite. The regular `scripts/k8s-up.sh` path uses the `domus` cluster and the
configured service env files. [Delivery and rollback](delivery.md) describes the reviewed-image
path.

## Endpoints and storage

Both local gateways redirect port 80 to HTTPS on 443. Use a single stack at a time with those
ports. The frontend uses these paths at [domus.localhost](https://domus.localhost).

| Service       | Browser base                                        | Compose loopback health        |
| ------------- | --------------------------------------------------- | ------------------------------ |
| Identity      | `/api/v1`                                           | `http://127.0.0.1:3001/health` |
| Property      | `/api/property`                                     | `http://127.0.0.1:3002/health` |
| Maintenance   | `/api/maintenance`                                  | `http://127.0.0.1:3000/health` |
| Notifications | `/api/notifications` and `wss://domus.localhost/ws` | `http://127.0.0.1:3003/health` |

Canonical `/api/v1` API routes also work through the gateways. In Compose use Grafana on 3004,
Prometheus on 9090, RabbitMQ management on 15672 and Mailpit on 8025. In Kind, use a
loopback port-forward to the matching Service. Mailpit receives test email via SMTP on 1025.
The web app runs directly with Vite for frontend development.

Maintenance writes photos to the private RustFS bucket using `S3_ENDPOINT`. It signs a download
at `S3_PUBLIC_ENDPOINT`. The gateway forwards its path and query to RustFS over the same public
origin. Use server credentials with only the access needed for the work-order prefix in a
separate deployment.

## Checks

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run docs:openapi
node scripts/compose-smoke.mjs
```

Use `E2E_USE_SERVICES=true npm run test:e2e` with the local PostgreSQL, Redis and RabbitMQ
URLs when checking Maintenance against real dependencies. Use the sibling READMEs for their
test variables. The [HTTP tests](../tests/api/README.md) check the four service contracts.
The [k6 run](../tests/k6/README.md) uses a disposable Kind stack and records the measured results.

Local Compose and Kind share one host. Mailpit captures test mail. To exercise the server-side
checkout simulator in a disposable stack, set Identity's `NODE_ENV` to `development` or
`test`. The [performance report](../tests/k6/README.md) covers a small seeded
dataset. Use a real provider, durable backups and a multi-node environment before making
production claims.

## Submission ZIP

Use Python 3 and run `scripts/package.sh` from the recursive Git checkout. It verifies all four checked-out
revisions against the parent's Gitlinks and writes `facility-maintenance-submission.zip` in
the parent. To include the current service README and demo notes from the four sibling
working copies, set `PACKAGE_SIBLING_DOCS_DIR` to the directory containing those copies.
Their committed revisions must match the pins. The archive records the revisions and the
document overlays.

For sibling working copies next to the parent repository:

```sh
PACKAGE_SIBLING_DOCS_DIR="$(dirname "$PWD")" scripts/package.sh
unzip -tq facility-maintenance-submission.zip
```

The script excludes Git metadata, real env files, keys, certificates and generated files.
Use the extracted project for installation, build and Compose smoke commands. Use the
recursive checkout for repackaging and reviewed-image selection.
