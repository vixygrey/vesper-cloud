#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
chmod +x "${REPO_ROOT}/.githooks/pre-commit" "${REPO_ROOT}/scripts/check-privacy.sh"
git -C "${REPO_ROOT}" config core.hooksPath .githooks
echo "Installed git hooksPath -> .githooks"
