#!/usr/bin/env bash
set -euo pipefail

repoDir="$(cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$repoDir"

mode="${1-}"
if (( $# > 1 )) || [[ -n "$mode" && "$mode" != --reviewed && "$mode" != --reviewed-local ]]; then
  printf 'Usage: %s [--reviewed|--reviewed-local]\n' "$0" >&2
  exit 1
fi

export KIND_EXPERIMENTAL_PROVIDER=docker
clusterName="${KIND_CLUSTER_NAME:-domus}"
export KUBE_CONTEXT="kind-$clusterName"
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
if [[ -z "$mode" ]]; then
  for buildContext in "${buildContexts[@]}"; do
    if [[ ! -f "$buildContext/Dockerfile" ]]; then
      printf 'Missing %s/Dockerfile. Initialize the submodules.\n' "$buildContext" >&2
      exit 1
    fi
  done
fi

taggedImages=()
imageTags=()
for index in "${!images[@]}"; do
  buildContext="${buildContexts[$index]}"
  imageTag=local
  if [[ -n "$mode" ]]; then
    imageTag=$(git rev-parse HEAD)
    if [[ "$buildContext" != . ]]; then
      imageTag=$(git rev-parse "HEAD:$buildContext")
      if [[ "$(git -C "$buildContext" rev-parse HEAD)" != "$imageTag" ]]; then
        printf 'Checkout does not match the reviewed pin for %s\n' "$buildContext" >&2
        exit 1
      fi
    fi
  fi
  image="${images[$index]}:$imageTag"
  taggedImages+=("$image")
  imageTags+=("$imageTag")
  if [[ -n "$mode" ]]; then
    if [[ "$mode" == --reviewed ]]; then
      docker pull "$image"
    fi
    revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
    source=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.source"}}' "$image" | tr '[:upper:]' '[:lower:]')
    if [[ "$revision" != "$imageTag" || "$source" != "https://github.com/${images[$index]#ghcr.io/}" ]]; then
      printf 'OCI source or revision does not match the reviewed commit for %s\n' "${images[$index]}" >&2
      exit 1
    fi
    if [[ "$mode" == --reviewed ]]; then
      digest=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image" | awk -F@ -v name="${images[$index]}" '$1 == name && $2 ~ /^sha256:[0-9a-f]+$/ && length($2) == 71 { print $2; exit }')
      if [[ -z "$digest" ]]; then
        printf 'Registry digest missing for %s\n' "$image" >&2
        exit 1
      fi
    else
      digest=$(docker image inspect --format '{{.Id}}' "$image")
    fi
    printf 'Verified %s (%s)\n' "$image" "$digest"
  elif [[ "$buildContext" == frontend ]]; then
    docker build --tag "$image" \
      --build-arg "VITE_IDENTITY_URL=${VITE_IDENTITY_URL:-/api/v1}" \
      --build-arg "VITE_PROPERTY_URL=${VITE_PROPERTY_URL:-/api/property}" \
      --build-arg "VITE_MAINTENANCE_URL=${VITE_MAINTENANCE_URL:-/api/maintenance}" \
      --build-arg "VITE_NOTIFICATIONS_URL=${VITE_NOTIFICATIONS_URL:-/api/notifications}" \
      frontend
  else
    docker build --tag "$image" "$buildContext"
  fi
done

clusters=$(kind get clusters)
if grep -Fxq "$clusterName" <<< "$clusters"; then
  kind export kubeconfig --name "$clusterName"
else
  kind create cluster --name "$clusterName" --config infra/kind.yaml --wait 5m
fi

scripts/kubernetes-gateway.sh
scripts/kubernetes-bootstrap.sh "${bootstrapArgs[@]}"
kind load docker-image --name "$clusterName" "${taggedImages[@]}"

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
  for index in "${!images[@]}"; do
    printf "  - name: %s\n    newTag: '%s'\n" "${images[$index]}" "${imageTags[$index]}"
  done
  if [[ -n "$mode" ]]; then
    cat <<'YAML'
patches:
  - target:
      kind: Deployment
      name: (identity|property|maintenance|notification|frontend)
    patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/imagePullPolicy
        value: Never
  - target:
      kind: Deployment
      name: identity
    patch: |-
      - op: replace
        path: /spec/template/spec/initContainers/0/imagePullPolicy
        value: Never
  - target:
      kind: Deployment
      name: maintenance
    patch: |-
      - op: replace
        path: /spec/template/spec/initContainers/0/imagePullPolicy
        value: Never
      - op: replace
        path: /spec/template/spec/initContainers/1/imagePullPolicy
        value: Never
YAML
  fi
} > "$overlayDir/kustomization.yaml"

kubectlArgs=(--context "$KUBE_CONTEXT" --namespace domus)
existingDeployment=$(kubectl "${kubectlArgs[@]}" get deployment maintenance --ignore-not-found -o name)
kubectl "${kubectlArgs[@]}" apply -k "$overlayDir"
if [[ -n "$existingDeployment" ]]; then
  kubectl "${kubectlArgs[@]}" rollout restart deployment "${services[@]}" frontend
fi
kubectl "${kubectlArgs[@]}" rollout status deployments,statefulsets --timeout=5m
kubectl "${kubectlArgs[@]}" wait gateway/domus --for=condition=Programmed --timeout=2m
