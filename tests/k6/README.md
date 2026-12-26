# Local k6 performance check

## Reproduce

Use a disposable stack with the same five source revisions, a fresh database and RabbitMQ, and
both Maintenance replicas ready. Install the repository's Node version, Docker, Kind, kubectl,
Helm, jq and OpenSSL. The runner uses the pinned k6 2.4.0 image on the Kind network and trusts
the disposable certificate for `domus.localhost`.

```sh
npm run build
testDir=$(mktemp -d)
DEMO_SERVED_BY=true scripts/kind-test-env.sh "$testDir/stack"
source "$testDir/stack/runtime.sh"
scripts/k8s-up.sh
scripts/kind-test-verify.sh
tests/k6/run.sh
node tests/k6/verify.mjs
scripts/k8s-down.sh
```

The two runs each use two virtual users with 20 iterations per user and a one-second pause after
each iteration. There is one setup login, then 40 samples per read for the catalog, layout, work
order list and each dashboard cache case. Each cold dashboard request uses a fresh filter key.
Its warm pair immediately repeats that exact filter. Both passes use the same fixtures and run
before the cache edit and retry checks. Throughput is request count divided by elapsed time.

## Recorded runs

| Measure                 | Run A | Run B | B minus A |
| ----------------------- | ----: | ----: | --------: |
| Requests                |   201 |   201 |         0 |
| Failures                |     0 |     0 |         0 |
| Requests/s              | 9.771 | 9.804 |    +0.033 |
| p50 (ms)                | 4.575 | 4.232 |    −0.343 |
| p95 (ms)                | 9.522 | 8.782 |    −0.740 |
| Dashboard cold p95 (ms) | 8.481 | 6.589 |    −1.892 |
| Dashboard warm p95 (ms) | 3.561 | 2.957 |    −0.604 |

[Run A](../reports/k6-run-a.json) and [Run B](../reports/k6-run-b.json) include per-route counts,
failures, throughput, p50 and p95. Warm dashboard p95 measured 4.920 ms below cold in run A and
3.632 ms below cold in run B.

In the follow-up check, cancelling the fixture order changed the cached open count from 1 to 0
and advanced the Redis revision from 21 to 22. A separate 24-request probe through the Kubernetes
Service reached the two ready Maintenance replicas 7 and 17 times. The fixture event used the
shared consumer and RabbitMQ quorum retry policy. RabbitMQ delivered it twice, flagged the second
delivery as a redelivery, and the consumer persisted one processed result. The report includes
matching request correlation IDs from the server logs, Prometheus samples and the matching
Grafana datasource output. [Observability report](../reports/k6-observability.json) ·
[Grafana dashboard capture](../reports/k6-grafana.png)

## Limits and one improvement

These samples cover one laptop, one Kind node, a small seeded tenant, and a fixed low request
rate. Cold reads start with an empty dashboard cache key while the processes and databases are
already running. There is one login sample per run because login is rate-limited. The two passes
measure run-to-run variation under this workload.

Add dashboard cache hit and miss counters by section so the next run can measure hit rate directly
alongside the latency of each request pair.
