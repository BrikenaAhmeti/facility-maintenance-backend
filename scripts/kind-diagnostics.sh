#!/usr/bin/env bash
set -uo pipefail

: "${KUBE_CONTEXT:?Load the disposable Kind test environment}"
if [[ "$KUBE_CONTEXT" != kind-facility-test-* ]]; then
  exit 1
fi

for namespace in domus traefik; do
  args=(--context "$KUBE_CONTEXT" --namespace "$namespace" --request-timeout=10s)
  printf '\n%s workload status\n' "$namespace"
  kubectl "${args[@]}" get pods,pvc --ignore-not-found 2>/dev/null || true
  kubectl "${args[@]}" get events --sort-by=.lastTimestamp \
    -o 'custom-columns=OBJECT:.involvedObject.name,TYPE:.type,REASON:.reason,COUNT:.count' \
    2>/dev/null | tail -25 || true

  pods=$(kubectl "${args[@]}" get pods -o name 2>/dev/null) || continue
  while IFS= read -r pod; do
    [[ -n "$pod" ]] || continue
    printf '\n%s container states and structured failures\n' "$pod"
    kubectl "${args[@]}" get "$pod" -o json 2>/dev/null | jq -c '
      [(.status.initContainerStatuses // [])[], (.status.containerStatuses // [])[]]
      | map({name, ready, restartCount, waiting: .state.waiting.reason,
        terminated: .state.terminated.reason, exitCode: .state.terminated.exitCode,
        lastExitCode: .lastState.terminated.exitCode})' || true
    for previous in false true; do
      kubectl "${args[@]}" logs "$pod" --all-containers --previous="$previous" --tail=60 2>/dev/null |
        jq -Rsc --argjson previous "$previous" '
          [split("\n")[] | fromjson? | objects | select(.level == "error" or .level == "warn")]
          | {previous: $previous, warningOrErrorCount: length,
            httpErrors: [ .[] | select(.context == "HTTP" and (.statusCode | type) == "number")
              | {statusCode, correlationId: (.correlationId | strings
                  | select(test("^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")))} ]}' || true
    done
  done <<< "$pods"
done
