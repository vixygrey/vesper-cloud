#!/usr/bin/env bash
set -euo pipefail

# Verify every (N)FR-* requirement ID referenced under specs/ is defined
# (either active or retired) in specs/requirements.md.

REQ_FILE="specs/requirements.md"
if [[ ! -f "${REQ_FILE}" ]]; then
  echo "ERROR: ${REQ_FILE} not found." >&2
  exit 1
fi

mapfile -t DEFINED_IDS < <(
  grep -oE '\bN?FR-[A-Z]+-[0-9]{3}\b' "${REQ_FILE}" | sort -u
)

is_defined() {
  local id="$1"
  local d
  for d in "${DEFINED_IDS[@]}"; do
    if [[ "${d}" == "${id}" ]]; then
      return 0
    fi
  done
  return 1
}

FAILED=0
while IFS= read -r id; do
  if ! is_defined "${id}"; then
    echo "ERROR: Undefined requirement ID referenced in specs/: ${id}" >&2
    grep -rnE "\b${id}\b" specs/ >&2 || true
    FAILED=1
  fi
done < <(
  grep -rhoE '\bN?FR-[A-Z]+-[0-9]{3}\b' specs/ | sort -u
)

if [[ "${FAILED}" -ne 0 ]]; then
  exit 1
fi

echo "check-req-ids: OK (${#DEFINED_IDS[@]} defined requirement IDs verified across specs/)."
