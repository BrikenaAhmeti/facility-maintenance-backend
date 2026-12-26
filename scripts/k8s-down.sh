#!/usr/bin/env bash
set -euo pipefail

KIND_EXPERIMENTAL_PROVIDER=docker kind delete cluster --name "${KIND_CLUSTER_NAME:-domus}"
