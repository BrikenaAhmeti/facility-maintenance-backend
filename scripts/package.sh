#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")/.."

for directory in . backend/{identity,property,notification} frontend; do
  if [[ ! -f "$directory/package.json" ]]; then
    printf 'Source files not found at %s. Initialize the submodule first.\n' "$directory" >&2
    exit 1
  fi
done

archive="$PWD/facility-maintenance-submission.zip"
packageDir=$(mktemp -d)
trap 'rm -rf -- "$packageDir"' EXIT

rsync -a \
  --include='.env.example' \
  --exclude='.git' \
  --exclude='node_modules' \
  --exclude='dist' \
  --exclude='coverage' \
  --exclude='*.env' \
  --exclude='.env.*' \
  --exclude='.DS_Store' \
  --exclude='/infra/nginx/certs/' \
  --exclude='/facility-maintenance-submission.zip' \
  ./ "$packageDir/source/"

(cd -- "$packageDir/source" && zip -qry "$packageDir/submission.zip" .)
mv -- "$packageDir/submission.zip" "$archive"
printf '%s\n' "$archive"
