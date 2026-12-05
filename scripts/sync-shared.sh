#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")/.."

sourceDir=backend/identity/src/shared
if [[ ! -d "$sourceDir" ]]; then
  printf 'Shared source not found at %s. Initialize the identity submodule first.\n' "$sourceDir" >&2
  exit 1
fi

for targetDir in src backend/property/src backend/notification/src; do
  if [[ ! -d "$targetDir" ]]; then
    printf 'Source directory not found at %s. Initialize the backend submodules first.\n' "$targetDir" >&2
    exit 1
  fi
done

for targetDir in src backend/property/src backend/notification/src; do
  rsync -a --checksum "$sourceDir/" "$targetDir/shared/"
done
