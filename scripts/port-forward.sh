#!/usr/bin/env bash
set -euo pipefail

pids=()

stopForwards() {
  if [[ -n "${pids[0]:-}" ]]; then
    kill "${pids[@]}" 2>/dev/null || true
    wait || true
  fi
}

forward() {
  kubectl --context kind-domus --namespace domus port-forward --address 127.0.0.1 "$@" &
  pids+=("$!")
}

trap stopForwards EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

forward service/grafana 3000:3000
forward service/prometheus 9090:9090
forward service/rabbitmq 15672:15672
forward service/mailpit 8025:8025

while true; do
  for pid in "${pids[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid"
      printf 'A port forward stopped.\n' >&2
      exit 1
    fi
  done
  sleep 1
done
