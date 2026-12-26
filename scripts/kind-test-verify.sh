#!/usr/bin/env bash
set -euo pipefail

repoDir="$(cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$repoDir"
: "${KUBE_CONTEXT:?Load the disposable Kind test environment}"
: "${SEED_PASSWORD:?Load the disposable seed password}"
if [[ "$KUBE_CONTEXT" != kind-facility-test-* ]]; then
  printf 'Use the disposable cluster created by kind-test-env.sh\n' >&2
  exit 1
fi
kubectlArgs=(--context "$KUBE_CONTEXT" --namespace domus)

queuesReady() {
  local mode="$1"
  local state attempt
  for ((attempt=0; attempt<45; attempt++)); do
    if state=$(kubectl "${kubectlArgs[@]}" exec statefulset/rabbitmq -- \
      su-exec rabbitmq rabbitmqctl -q list_queues name consumers messages_ready messages_unacknowledged); then
      if awk -v mode="$mode" '
        $1 ~ /^events\.(identity|property|maintenance|notification)$/ && $2 > 0 {
          if (mode == "consumers" || ($3 == 0 && $4 == 0)) ready[$1] = 1
        }
        END { for (queue in ready) count++; exit count == 4 ? 0 : 1 }
      ' <<< "$state"; then
        return
      fi
    fi
    sleep 2
  done
  printf 'Timed out waiting for the four event queues (%s)\n' "$mode" >&2
  return 1
}

kubectl "${kubectlArgs[@]}" rollout status deployments,statefulsets --timeout=5m
kubectl "${kubectlArgs[@]}" wait gateway/domus --for=condition=Programmed --timeout=2m
kubectl "${kubectlArgs[@]}" get httproutes -o json | node -e '
  const result = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
  for (const name of ["application", "http-redirect", "notification-websocket", "work-order-photos"]) {
    const route = result.items.find((item) => item.metadata.name === name);
    const conditions = route?.status?.parents?.find((parent) => parent.parentRef.name === "domus")?.conditions;
    if (!["Accepted", "ResolvedRefs"].every((type) => conditions?.some((item) => item.type === type && item.status === "True"))) {
      throw new Error("Gateway route is not ready: " + name);
    }
  }
'

queuesReady consumers
kubectl "${kubectlArgs[@]}" exec deployment/identity -c identity -- node dist/database/seed.js
kubectl "${kubectlArgs[@]}" exec deployment/property -c property -- node dist/database/seed.js
kubectl "${kubectlArgs[@]}" exec -i statefulset/postgres -- \
  psql -U postgres -d maintenance -v ON_ERROR_STOP=1 < seeds/work-order-sla.sql
for service in identity property maintenance; do
  kubectl "${kubectlArgs[@]}" exec "deployment/$service" -c "$service" -- node dist/events-replay.js
  queuesReady drained
done
kubectl "${kubectlArgs[@]}" exec deployment/property -c property -- \
  node dist/work-orders/protection-readiness.js complete

kubectl "${kubectlArgs[@]}" exec -i deployment/maintenance -c maintenance -- node <<'NODE'
const services = { identity: 3001, property: 3002, maintenance: 3000, notification: 3003 };
Promise.all(Object.entries(services).map(async ([service, port]) => {
  const response = await fetch(`http://${service}:${port}/health`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok || (await response.json()).status !== 'ok') throw new Error(service + ' health check failed');
  console.log(service + ' health check passed');
})).catch((error) => { console.error(error.message); process.exitCode = 1; });
NODE

node <<'NODE'
const assert = require('node:assert/strict');
(async () => {
  const redirect = await fetch('http://domus.localhost/', {redirect: 'manual', signal: AbortSignal.timeout(5000)});
  assert.equal(redirect.status, 308);
  assert.equal(new URL(redirect.headers.get('location')).href, 'https://domus.localhost/');
  const page = await fetch('https://domus.localhost/', {signal: AbortSignal.timeout(5000)});
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  console.log('HTTPS redirect and frontend passed');
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
NODE

export API_TEST_TARGET=cluster API_TEST_DISPOSABLE=true API_TEST_SEED_PASSWORD="$SEED_PASSWORD"
export API_TEST_CLUSTER_IDENTITY_URL=https://domus.localhost/api/v1
export API_TEST_CLUSTER_PROPERTY_URL=https://domus.localhost/api/property
export API_TEST_CLUSTER_MAINTENANCE_URL=https://domus.localhost/api/maintenance
export API_TEST_CLUSTER_NOTIFICATIONS_URL=https://domus.localhost/api/notifications
export API_TEST_IDENTITY_COMMIT=$(git rev-parse HEAD:backend/identity)
export API_TEST_PROPERTY_COMMIT=$(git rev-parse HEAD:backend/property)
export API_TEST_MAINTENANCE_COMMIT=$(git rev-parse HEAD)
export API_TEST_NOTIFICATIONS_COMMIT=$(git rev-parse HEAD:backend/notification)
npm run test:api
