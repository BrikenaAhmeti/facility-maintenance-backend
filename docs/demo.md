# Facility Maintenance demo

Use the [PowerPoint slides](facility-maintenance-demo.pptx) for a six-minute walkthrough.
Keep one browser profile for the self-managed client administrator
`admin@business.facility.test` and another for `technician@business.facility.test`.
Use the disposable seed password and keep it off screen.

## 1. Start the local stack

From the [recursive checkout](operations.md#checkout-and-secrets) with dependencies installed,
start a separate Kind cluster. These commands need the local HTTPS ports available.

```sh
testDir=$(mktemp -d)
scripts/kind-test-env.sh "$testDir/stack"
source "$testDir/stack/runtime.sh"
scripts/k8s-up.sh
scripts/kind-test-verify.sh
```

The last command applies the seed order, waits for event replay and runs the four-service
HTTP suite. It saves its report outside the checkout. Open [domus.localhost](https://domus.localhost)
with local TLS trust or use the verified HTTP results to walk through the requests.
For a disposable Compose run with automatic cleanup, use `node scripts/compose-smoke.mjs`.

## 2. Follow a repair

| Who                  | Show                                                                                                                     | Evidence                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Client administrator | Sign in and open the profile. In Layout, create, read, rename and archive a disposable area under a paid location.       | The renamed record keeps its ID. The archived area disappears from the active tree.                                                         |
| Same administrator   | Report an uncovered asset, then a covered asset. Repeat the successful request with the same body and `Idempotency-Key`. | The uncovered asset returns `422 ITEM_NOT_COVERED`. The repeated `201` returns the original ticket and there is one creation history entry. |
| Same administrator   | Assign the eligible technician and open the ticket history.                                                              | The ticket is assigned and an inbox entry arrives for the technician.                                                                       |
| Technician           | Acknowledge, start, and complete the job with a work summary.                                                            | The timeline records the acknowledgement time and status changes. Completing before start returns `409 WORK_ORDER_INVALID_TRANSITION`.      |
| Reporter             | Confirm the completed repair.                                                                                            | The ticket is `confirmed`. In the Compose smoke, the area was protected until confirmation.                                                 |

Use the [HTTP contract runner](../tests/api/README.md) for the repeated request and
blocked transition. It creates its own uniquely named fixtures and logs out both
accounts. For a browser walkthrough, create a different area from the one you archive.

## 3. Inspect storage and delivery

In the disposable Kind context, read the latest HTTP fixture and its status changes.
These queries leave the fixture in place.

```sh
kubectl --context "$KUBE_CONTEXT" -n domus exec statefulset/postgres -- \
  psql -U postgres -d maintenance -c "
    SELECT w.number, w.status, array_agg(h.action ORDER BY h.sequence) AS history
    FROM work_orders w JOIN status_history h ON h.work_order_id = w.id
    WHERE w.title LIKE 'API fixture %'
    GROUP BY w.id ORDER BY w.created_at DESC LIMIT 1;"

kubectl --context "$KUBE_CONTEXT" -n domus exec statefulset/mongo -- \
  mongosh --quiet property --eval 'print(db.layout_nodes.countDocuments({name:/^API fixture /, archivedAt:{$ne:null}}))'

kubectl --context "$KUBE_CONTEXT" -n domus exec statefulset/rabbitmq -- \
  su-exec rabbitmq rabbitmqctl -q list_queues name consumers messages_ready messages_unacknowledged
```

Open the technician's inbox and mark an entry read. Point out that RabbitMQ delivers events
from Maintenance's outbox while Notifications owns the inbox. Show the correlation ID on
an HTTP error and the matching structured log entry. The validation layer rejects unknown
fields and the service still checks membership, role and the ticket transition.
See [system ownership and errors](architecture.md).

## 4. Show monitoring and timing

Forward Grafana locally with
`kubectl --context "$KUBE_CONTEXT" -n domus port-forward svc/grafana 13000:3000`.
Open [Grafana](http://localhost:13000) and use the disposable admin password. Show request
rate, latency, errors and queue depth. The [recorded dashboard](../tests/reports/k6-grafana.png)
is available when the rehearsal cluster is stopped.

The [Kind rehearsal](../tests/reports/rehearsal-kind.json) passed 41 HTTP checks.
PostgreSQL showed the confirmed ticket and its six history entries. MongoDB showed the
archived area. Each service queue had two consumers, with no ready or unacknowledged events
when checked.

The two recorded k6 runs sent 201 requests each with zero failures and p95 of 9.522 ms and
8.782 ms. A separate probe reached both Maintenance replicas with 7 and 17 requests.
The RabbitMQ fixture was delivered twice and processed once. These are local results from
the seeded stack. See the [timings](../tests/k6/README.md) and
[observability report](../tests/reports/k6-observability.json).

## 5. Rehearse the ticket number filter

As the reporter, send `GET /api/maintenance/work-orders?number=<ticket-number>` using
the number from PostgreSQL. Use lowercase to show that the API normalizes the input.
The full number returns the matching ticket. A partial number returns 400. The same
number queried by an unrelated client gives an empty page.

The filter uses the shared work-order query. To rerun the regression, configure the
[disposable test services](operations.md#checks) and run
`E2E_USE_SERVICES=true npm run test:e2e`. The case is named
“filters by exact ticket number within the caller scope.” It passed in the temporary
checkout as part of the 25-test Maintenance integration suite. The same three checks
passed through the Kind gateway.

The local delivery and performance commits `b1ab34e` and `f1d47d7` list
`BrikenaAhmeti` as author. The [delivery notes](delivery.md) record the hosted workflow
attempt. The 375 px Chromium run used mocked APIs. The live browser checkout test was
skipped in this rehearsal.

Leave the demo project and its data available after the talk. Keep passwords, cookies,
verification codes and signed URLs out of what you share.
