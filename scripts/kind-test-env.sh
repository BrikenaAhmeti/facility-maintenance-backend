#!/usr/bin/env bash
set -euo pipefail

if (( $# != 1 )); then
  printf 'Usage: %s <new-test-directory>\n' "$0" >&2
  exit 1
fi

repoDir="$(cd -- "$(dirname -- "$0")/.." && pwd)"
umask 077
mkdir -- "$1"
testDir="$(cd -- "$1" && pwd)"
FACILITY_ENV_DIR="$testDir/env"
KUBECONFIG="$testDir/kubeconfig"
KIND_CLUSTER_NAME="facility-test-$(openssl rand -hex 5)"
KUBE_CONTEXT="kind-$KIND_CLUSTER_NAME"
KUBE_TLS_CERT_FILE="$testDir/tls.pem"
KUBE_TLS_KEY_FILE="$testDir/tls-key.pem"
KUBE_POSTGRES_PASSWORD=$(openssl rand -hex 24)
KUBE_RABBITMQ_PASSWORD=$(openssl rand -hex 24)
GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 24)
S3_ACCESS_KEY_ID=$(openssl rand -hex 12)
S3_SECRET_ACCESS_KEY=$(openssl rand -hex 24)
SEED_PASSWORD="$(openssl rand -hex 20)!Aa"

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -subj /CN=domus.localhost -addext subjectAltName=DNS:domus.localhost \
  -keyout "$KUBE_TLS_KEY_FILE" -out "$KUBE_TLS_CERT_FILE" 2> "$testDir/tls.log"

if [[ -z "${JWT_PUBLIC_KEY:-}" && -z "${JWT_PRIVATE_KEY:-}" ]]; then
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 \
    -out "$testDir/jwt-key.pem" 2> "$testDir/jwt.log"
  JWT_PRIVATE_KEY=$(cat "$testDir/jwt-key.pem")
  JWT_PUBLIC_KEY=$(openssl pkey -in "$testDir/jwt-key.pem" -pubout)
fi
: "${JWT_PUBLIC_KEY:?Provide both JWT keys, or leave both unset for a disposable pair}"
: "${JWT_PRIVATE_KEY:?Provide both JWT keys, or leave both unset for a disposable pair}"
jwtPublicKey="${JWT_PUBLIC_KEY//$'\r'/}"
jwtPrivateKey="${JWT_PRIVATE_KEY//$'\r'/}"
jwtPublicKey="${jwtPublicKey//$'\n'/\\n}"
jwtPrivateKey="${jwtPrivateKey//$'\n'/\\n}"

mkdir -- "$FACILITY_ENV_DIR"
for service in identity property maintenance notification; do
  envFile="$FACILITY_ENV_DIR/$service.env"
  sed -e '/^JWT_PUBLIC_KEY=/d' -e '/^JWT_PRIVATE_KEY=/d' -e '/^SEED_PASSWORD=/d' \
    -e "s|postgresql://postgres:postgres@|postgresql://postgres:$KUBE_POSTGRES_PASSWORD@|" \
    "$repoDir/env/$service.env.example" > "$envFile"
  printf 'JWT_PUBLIC_KEY=%s\n' "$jwtPublicKey" >> "$envFile"
  if [[ "$service" == identity ]]; then
    printf 'JWT_PRIVATE_KEY=%s\nSEED_PASSWORD=%s\n' "$jwtPrivateKey" "$SEED_PASSWORD" >> "$envFile"
  fi
done

if [[ "${DEMO_SERVED_BY:-false}" == true ]]; then
  sed 's/^DEMO_SERVED_BY=false$/DEMO_SERVED_BY=true/' "$FACILITY_ENV_DIR/maintenance.env" > "$testDir/maintenance.env"
  mv "$testDir/maintenance.env" "$FACILITY_ENV_DIR/maintenance.env"
fi

NODE_EXTRA_CA_CERTS="$KUBE_TLS_CERT_FILE"
API_TEST_REPORT_DIR="$testDir/reports"
for variable in FACILITY_ENV_DIR KUBECONFIG KIND_CLUSTER_NAME KUBE_CONTEXT KUBE_TLS_CERT_FILE \
  KUBE_TLS_KEY_FILE KUBE_POSTGRES_PASSWORD KUBE_RABBITMQ_PASSWORD GRAFANA_ADMIN_PASSWORD \
  S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY SEED_PASSWORD NODE_EXTRA_CA_CERTS API_TEST_REPORT_DIR; do
  printf 'export %s=%q\n' "$variable" "${!variable}"
done > "$testDir/runtime.sh"
