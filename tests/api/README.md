# HTTP contract tests

Run from the backend repository with the Node version in `.nvmrc`. Use a disposable stack with its
own databases, Redis, RabbitMQ and Mailpit. Apply the migrations, seed Identity, Property and
Maintenance, and run event replay after the consumers are ready. Complete the Property work order
protection rebuild as described in the [stack setup](../../README.md). Use service builds that
implement the paid site, scheduling, work order and inbox contracts checked by this suite.

Set `API_TEST_SEED_PASSWORD` to the disposable Identity seed password. The runner uses the seeded
self-managed business client admin and technician. It reuses the paid location and all-day shift
when available and creates uniquely named areas, assets and tickets. The test archives its CRUD
node, confirms the ticket, and logs out both sessions. Reset the disposable stack to clear its
remaining fixture data. Allow the login limiter to reset before running several times in one minute.

## Local

```sh
API_TEST_DISPOSABLE=true npm run test:api
```

Override any default with its environment variable. An origin alone uses the `/api/v1` prefix.

| Service       | Local URL variable                 | Default origin          |
| ------------- | ---------------------------------- | ----------------------- |
| Identity      | `API_TEST_LOCAL_IDENTITY_URL`      | `http://127.0.0.1:3001` |
| Property      | `API_TEST_LOCAL_PROPERTY_URL`      | `http://127.0.0.1:3002` |
| Maintenance   | `API_TEST_LOCAL_MAINTENANCE_URL`   | `http://127.0.0.1:3000` |
| Notifications | `API_TEST_LOCAL_NOTIFICATIONS_URL` | `http://127.0.0.1:3003` |

## Cluster

```sh
API_TEST_TARGET=cluster API_TEST_DISPOSABLE=true npm run test:api
```

Set `API_TEST_CLUSTER_IDENTITY_URL`, `API_TEST_CLUSTER_PROPERTY_URL`,
`API_TEST_CLUSTER_MAINTENANCE_URL` and `API_TEST_CLUSTER_NOTIFICATIONS_URL` to the reachable origins
or API base URLs. The values can use a shared gateway if it routes the four APIs. For HTTPS, use a
certificate trusted by the Node process.

## Reports

Set `API_TEST_IDENTITY_COMMIT`, `API_TEST_PROPERTY_COMMIT`, `API_TEST_MAINTENANCE_COMMIT` and
`API_TEST_NOTIFICATIONS_COMMIT` to the full commit IDs used to build the running services. These
are required for a cluster report to pass. An unspecified local service commit is recorded as
`null`. The runner records its own checkout's `HEAD` separately.

Each run replaces `tests/reports/local.json` or `tests/reports/cluster.json`. The report includes
request field counts, route templates, expected and actual results, retry statuses, and pass, fail
and skipped totals. It records no request values or response payloads. A contract mismatch or
missing run configuration exits nonzero. Cases that need an unavailable fixture are marked skipped.

Set `API_TEST_REPORT_DIR` to save the current run in a separate directory.
