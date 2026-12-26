#!/usr/bin/env bash
set -euo pipefail

repoDir="$(cd -- "$(dirname -- "$0")/../.." && pwd)"
: "${KIND_CLUSTER_NAME:?Load the disposable Kind environment}"
: "${SEED_PASSWORD:?Load the disposable seed password}"
: "${KUBE_TLS_CERT_FILE:?Load the disposable TLS certificate}"
if [[ "$KIND_CLUSTER_NAME" != facility-test-* ]]; then
  printf 'Use the disposable cluster created by kind-test-env.sh\n' >&2
  exit 1
fi

export K6_DISPOSABLE=true K6_SEED_PASSWORD="$SEED_PASSWORD"
K6_TARGET_IP=$(docker inspect --format '{{(index .NetworkSettings.Networks "kind").IPAddress}}' \
  "$KIND_CLUSTER_NAME-control-plane")
export K6_TARGET_IP
runPrefix=$(openssl rand -hex 6)
reportDir="${K6_REPORT_DIR:-$repoDir/tests/reports}"
mkdir -p -- "$reportDir"
reportDir="$(cd -- "$reportDir" && pwd)"

for run in a b; do
  export K6_RUN_ID="$runPrefix-$run" K6_REPORT_PATH="/reports/k6-run-$run.json"
  docker run --rm --network kind --user "$(id -u):$(id -g)" \
    --env K6_DISPOSABLE --env K6_SEED_PASSWORD --env K6_TARGET_IP --env K6_RUN_ID --env K6_REPORT_PATH \
    --env SSL_CERT_FILE=/ca.pem \
    --volume "$KUBE_TLS_CERT_FILE:/ca.pem:ro" \
    --volume "$repoDir/tests/k6/workload.js:/workload.js:ro" \
    --volume "$reportDir:/reports" \
    grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276 \
    run --no-color /workload.js
done
