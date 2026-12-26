#!/usr/bin/env bash
set -euo pipefail

repoDir="$(cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$repoDir"

imageTag="${1-local}"
if (( $# > 1 )) || [[ ! "$imageTag" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ ]]; then
  printf 'Usage: %s [image-tag]\n' "$0" >&2
  exit 1
fi

export KIND_EXPERIMENTAL_PROVIDER=docker
export KUBE_CONTEXT=kind-domus
export KUBE_POSTGRES_PASSWORD="${KUBE_POSTGRES_PASSWORD:-postgres}"
export KUBE_RABBITMQ_PASSWORD="${KUBE_RABBITMQ_PASSWORD:-facility}"
export KUBE_TLS_CERT_FILE="${KUBE_TLS_CERT_FILE:-$repoDir/infra/nginx/certs/domus.localhost.pem}"
export KUBE_TLS_KEY_FILE="${KUBE_TLS_KEY_FILE:-$repoDir/infra/nginx/certs/domus.localhost-key.pem}"
: "${GRAFANA_ADMIN_PASSWORD:?Set GRAFANA_ADMIN_PASSWORD}"
: "${S3_ACCESS_KEY_ID:?Set S3_ACCESS_KEY_ID}"
: "${S3_SECRET_ACCESS_KEY:?Set S3_SECRET_ACCESS_KEY}"

services=(identity property maintenance notification)
bootstrapArgs=()
for service in "${services[@]}"; do
  bootstrapArgs+=("$service=${FACILITY_ENV_DIR:-$repoDir/env}/$service.env")
done
for file in "$KUBE_TLS_CERT_FILE" "$KUBE_TLS_KEY_FILE" "${bootstrapArgs[@]#*=}"; do
  if [[ ! -f "$file" || ! -r "$file" ]]; then
    printf 'Expected a readable file at %s\n' "$file" >&2
    exit 1
  fi
done

images=(
  ghcr.io/brikenaahmeti/facility-maintenance-backend
  ghcr.io/brikenaahmeti/facility-maintenance-backend-identity
  ghcr.io/brikenaahmeti/facility-maintenance-backend-property
  ghcr.io/brikenaahmeti/facility-maintenance-backend-notifications
  ghcr.io/brikenaahmeti/facility-maintenance-frontend
)
buildContexts=(. backend/identity backend/property backend/notification frontend)
if (( $# == 0 )); then
  for buildContext in "${buildContexts[@]}"; do
    if [[ ! -f "$buildContext/Dockerfile" ]]; then
      printf 'Missing %s/Dockerfile. Initialize the submodules.\n' "$buildContext" >&2
      exit 1
    fi
  done
fi

clusters=$(kind get clusters)
if grep -Fxq domus <<< "$clusters"; then
  kind export kubeconfig --name domus
else
  kind create cluster --config infra/kind.yaml --wait 5m
fi

scripts/kubernetes-gateway.sh
scripts/kubernetes-bootstrap.sh "${bootstrapArgs[@]}"

taggedImages=()
for index in "${!images[@]}"; do
  image="${images[$index]}:$imageTag"
  taggedImages+=("$image")
  if (( $# != 0 )); then
    docker pull "$image"
  elif [[ "${buildContexts[$index]}" == frontend ]]; then
    docker build --tag "$image" \
      --build-arg "VITE_IDENTITY_URL=${VITE_IDENTITY_URL:-/api/v1}" \
      --build-arg "VITE_PROPERTY_URL=${VITE_PROPERTY_URL:-/api/property}" \
      --build-arg "VITE_MAINTENANCE_URL=${VITE_MAINTENANCE_URL:-/api/maintenance}" \
      --build-arg "VITE_NOTIFICATIONS_URL=${VITE_NOTIFICATIONS_URL:-/api/notifications}" \
      frontend
  else
    docker build --tag "$image" "${buildContexts[$index]}"
  fi
done
kind load docker-image --name domus "${taggedImages[@]}"

overlayDir=$(mktemp -d)
trap 'rm -rf -- "$overlayDir"' EXIT
ln -s "$repoDir/infra" "$overlayDir/infra"
{
  cat <<'YAML'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - infra
images:
YAML
  for image in "${images[@]}"; do
    printf "  - name: %s\n    newTag: '%s'\n" "$image" "$imageTag"
  done
} > "$overlayDir/kustomization.yaml"

kubectlArgs=(--context "$KUBE_CONTEXT" --namespace domus)
existingDeployment=$(kubectl "${kubectlArgs[@]}" get deployment maintenance --ignore-not-found -o name)
kubectl "${kubectlArgs[@]}" apply -k "$overlayDir"
if [[ -n "$existingDeployment" ]]; then
  kubectl "${kubectlArgs[@]}" rollout restart deployment "${services[@]}" frontend
fi
kubectl "${kubectlArgs[@]}" rollout status deployments,statefulsets --timeout=5m
kubectl "${kubectlArgs[@]}" wait gateway/domus --for=condition=Programmed --timeout=2m
