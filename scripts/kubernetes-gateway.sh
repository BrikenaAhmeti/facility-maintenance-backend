#!/usr/bin/env bash
set -euo pipefail

repoDir="$(cd -- "$(dirname -- "$0")/.." && pwd)"
context="${KUBE_CONTEXT:-kind-domus}"

kubectl --context "$context" apply --server-side \
  -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.7.0/standard-install.yaml \
  -f https://raw.githubusercontent.com/traefik/traefik/v3.8.2/docs/content/reference/dynamic-configuration/kubernetes-crd-definition-v1.yml

kubectl --context "$context" wait --for=condition=Established --timeout=2m \
  crd/gatewayclasses.gateway.networking.k8s.io \
  crd/gateways.gateway.networking.k8s.io \
  crd/httproutes.gateway.networking.k8s.io \
  crd/middlewares.traefik.io

helm upgrade --install traefik traefik \
  --repo https://traefik.github.io/charts \
  --version 43.2.0 \
  --kube-context "$context" \
  --namespace traefik --create-namespace \
  --values "$repoDir/infra/local/traefik-values.yaml" \
  --skip-crds --wait
