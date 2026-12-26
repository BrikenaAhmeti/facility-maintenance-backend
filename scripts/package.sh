#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")/.."

python3 - <<'PY'
import json
import os
import re
import subprocess
import sys
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

root = Path.cwd()
submodules = {
    "backend/identity": "facility-maintenance-backend-identity",
    "backend/property": "facility-maintenance-backend-property",
    "backend/notification": "facility-maintenance-backend-notifications",
    "frontend": "facility-maintenance-frontend",
}
parent_additions = (
    "docs/architecture.md",
    "docs/operations.md",
    "docs/work-orders.md",
    "docs/demo.md",
    "docs/facility-maintenance-demo.pptx",
    "tests/reports/rehearsal-kind.json",
)
service_docs = ("README.md", "docs/demo.md", "docs/presentation.md")
excluded = {
    ".git", ".ds_store", ".cache", ".envrc", ".npm", ".vite", ".turbo", "node_modules",
    "dist", "coverage", "playwright-report", "test-results", "__pycache__", "certs",
    "id_dsa", "id_ecdsa", "id_ed25519", "id_rsa",
}
excluded_suffixes = {
    ".cer", ".crt", ".der", ".env", ".jks", ".key", ".keystore", ".log", ".p12",
    ".pem", ".pfx", ".pub", ".zip",
}
secret_pattern = re.compile(
    rb"-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|CERTIFICATE)-----"
    rb"|\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255})\b"
    rb"|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"
)


def git(directory, *args):
    return subprocess.check_output(["git", "-C", directory, *args]).decode()


def allowed(name):
    path = Path(name)
    if path.is_absolute() or ".." in path.parts or "\\" in name:
        return False
    if any(part.lower() in excluded for part in path.parts):
        return False
    filename = path.name.lower()
    if filename == ".env.example" or filename.endswith(".env.example"):
        return True
    return (
        filename != ".env"
        and not filename.startswith(".env.")
        and path.suffix.lower() not in excluded_suffixes
    )


def tracked_files(directory, prefix=Path()):
    for name in git(directory, "ls-files", "--cached", "-z").split("\0"):
        if name and name not in submodules and allowed(name):
            yield str(prefix / name), directory / name


def ensure_checkout(directory, revision):
    if git(directory, "rev-parse", "--show-toplevel").strip() != str(directory.resolve()):
        raise ValueError(f"Initialize the checkout at {directory}.")
    if git(directory, "rev-parse", "HEAD").strip() != revision:
        raise ValueError(f"{directory} is not at the pinned revision {revision}.")


def scan(archive, files):
    with ZipFile(archive) as bundle:
        if bundle.testzip() is not None or set(bundle.namelist()) != files:
            raise ValueError("The ZIP is corrupt or does not match the reviewed file list.")
        for name in bundle.namelist():
            if not allowed(name):
                raise ValueError(f"Excluded file in ZIP: {name}")
            content = bundle.read(name)
            if secret_pattern.search(content):
                raise ValueError(f"Possible credential or certificate in ZIP: {name}")
            if name.endswith(".pptx"):
                with ZipFile(BytesIO(content)) as deck:
                    for entry in deck.namelist():
                        if not allowed(entry) or secret_pattern.search(deck.read(entry)):
                            raise ValueError(f"Excluded content in {name}: {entry}")


def package():
    files = dict(tracked_files(root))
    files.update((name, root / name) for name in parent_additions)
    revisions = {
        "parentBase": git(root, "rev-parse", "HEAD").strip(),
        "parentSource": "working-tree",
        "submodules": {},
    }
    sibling_path = os.environ.get("PACKAGE_SIBLING_DOCS_DIR")
    sibling_root = Path(sibling_path).expanduser().resolve() if sibling_path else None
    overlays = []

    for name, sibling in submodules.items():
        directory = root / name
        entry = git(root, "ls-tree", "HEAD", "--", name).split()
        if entry[:2] != ["160000", "commit"]:
            raise ValueError(f"No committed submodule pin for {name}.")
        revision = entry[2]
        ensure_checkout(directory, revision)
        if git(directory, "status", "--porcelain", "--untracked-files=no"):
            raise ValueError(f"Tracked changes in {name}. Keep a clean checkout of the pinned revision.")
        revisions["submodules"][name] = revision
        files.update(tracked_files(directory, Path(name)))
        if sibling_root is not None:
            docs_repo = sibling_root / sibling
            ensure_checkout(docs_repo, revision)
            for document in service_docs:
                destination = f"{name}/{document}"
                files[destination] = docs_repo / document
                overlays.append(destination)

    revisions["documentOverlays"] = overlays
    manifest = "submission-revisions.json"
    archive = root / "facility-maintenance-submission.zip"
    with TemporaryDirectory(dir=root, prefix=".facility-package-") as temporary:
        draft = Path(temporary) / archive.name
        with ZipFile(draft, "w", ZIP_DEFLATED, compresslevel=6) as bundle:
            for name, path in sorted(files.items()):
                if path.resolve() != path or not path.is_file():
                    raise ValueError(f"Missing or linked source file: {name}")
                bundle.write(path, name)
            bundle.writestr(manifest, json.dumps(revisions, indent=2) + "\n")
        scan(draft, files.keys() | {manifest})
        os.replace(draft, archive)

    print(archive)


try:
    package()
except (OSError, ValueError, BadZipFile, subprocess.CalledProcessError) as error:
    sys.exit(str(error))
PY
