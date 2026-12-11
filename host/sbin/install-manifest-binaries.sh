#!/usr/bin/env bash
set -Eeuo pipefail

# Fail-closed installer for pinned non-apt ARM64 host binaries (NFR-SEC-005, ADR-0018).
# Parses host/manifest/binaries.toml using Python 3 stdlib tomllib, verifies exact
# SHA-256 digests before extraction/placement, and installs atomically with 0755 mode.

MANIFEST="/opt/vixygrey-server/host/manifest/binaries.toml"
DEST_PREFIX=""
ONLY_NAME=""
DRY_RUN=0
ALLOW_FILE_URL=0

usage() {
  cat <<'EOF'
Usage: install-manifest-binaries.sh [options]

Options:
  --manifest <path>   Path to binaries.toml (default: /opt/vixygrey-server/host/manifest/binaries.toml)
  --dest-prefix <dir> Prefix directory for install_path (for isolated testing)
  --only <name>       Install only the single named binary entry
  --dry-run           Validate manifest and print actions without downloading
  --allow-file-url    Allow file:// URLs (strictly for offline negative/positive tests)
  -h, --help          Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --manifest)
      MANIFEST="$2"
      shift 2
      ;;
    --dest-prefix)
      DEST_PREFIX="$2"
      shift 2
      ;;
    --only)
      ONLY_NAME="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --allow-file-url)
      ALLOW_FILE_URL=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "${MANIFEST}" ]]; then
  echo "ERROR: Binary manifest not found: ${MANIFEST}" >&2
  exit 1
fi

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/vixygrey-manifest.XXXXXX")"
chmod 700 "${TMP_ROOT}"
cleanup() {
  rm -rf "${TMP_ROOT}"
}
trap cleanup EXIT

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}'
  else
    echo "ERROR: Neither sha256sum nor shasum is installed." >&2
    exit 1
  fi
}

# Parse and strictly validate manifest entries via Python 3 stdlib tomllib.
PARSED_TSV="${TMP_ROOT}/entries.tsv"
python3 - "${MANIFEST}" "${ALLOW_FILE_URL}" "${ONLY_NAME}" >"${PARSED_TSV}" <<'PY'
import re
import sys
import tomllib
from pathlib import Path

manifest_path = Path(sys.argv[1])
allow_file_url = sys.argv[2] == "1"
only_name = sys.argv[3]

with manifest_path.open("rb") as fh:
    data = tomllib.load(fh)

entries = data.get("binary")
if not isinstance(entries, list) or not entries:
    sys.exit("ERROR: Manifest must define a non-empty [[binary]] list.")

sha_re = re.compile(r"^[0-9a-f]{64}$")
name_re = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
seen = set()
matched = 0

for idx, item in enumerate(entries):
    if not isinstance(item, dict):
        sys.exit(f"ERROR: Manifest entry #{idx} is not a table.")
    for field in ("name", "version", "target", "url", "sha256", "install_path"):
        val = item.get(field)
        if not isinstance(val, str) or not val.strip():
            sys.exit(f"ERROR: Manifest entry #{idx} missing required string field '{field}'.")
    name = item["name"].strip()
    if not name_re.match(name):
        sys.exit(f"ERROR: Invalid binary name '{name}'.")
    if name in seen:
        sys.exit(f"ERROR: Duplicate binary name '{name}' in manifest.")
    seen.add(name)

    url = item["url"].strip()
    if allow_file_url:
        if not (url.startswith("https://") or url.startswith("file://")):
            sys.exit(f"ERROR: URL for '{name}' must use https:// or file://.")
    elif not url.startswith("https://"):
        sys.exit(f"ERROR: URL for '{name}' must use https:// (got: {url}).")

    sha256 = item["sha256"].strip()
    if not sha_re.match(sha256):
        sys.exit(f"ERROR: Invalid 64-hex lowercase sha256 for '{name}'.")

    install_path = item["install_path"].strip()
    if not install_path.startswith("/") or ".." in install_path.split("/"):
        sys.exit(f"ERROR: Invalid absolute install_path '{install_path}' for '{name}'.")

    member = item.get("archive_member", "")
    if not isinstance(member, str) or ".." in member.split("/") or member.startswith("/"):
        sys.exit(f"ERROR: Invalid archive_member '{member}' for '{name}'.")

    if only_name and name != only_name:
        continue
    matched += 1
    fields = [
        name,
        item["version"].strip(),
        item["target"].strip(),
        url,
        sha256,
        member.strip(),
        install_path,
    ]
    if any("\t" in f or "\n" in f for f in fields):
        sys.exit(f"ERROR: Manifest entry '{name}' contains control characters.")
    print("\t".join(fields))

if only_name and matched == 0:
    sys.exit(f"ERROR: Requested binary '{only_name}' not found in manifest.")
PY

while IFS=$'\t' read -r name version target url expected_sha archive_member install_path; do
  dest_path="${DEST_PREFIX}${install_path}"
  stamp_path="${dest_path}.manifest-sha256"
  expected_stamp="${expected_sha}  ${name}-${version}-${target}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] ${name} ${version} (${target}) -> ${dest_path} [sha256:${expected_sha}]"
    continue
  fi

  if [[ -x "${dest_path}" && -f "${stamp_path}" ]] && [[ "$(cat "${stamp_path}")" == "${expected_stamp}" ]]; then
    echo "==> ${name} ${version} already installed and verified at ${dest_path}; skipping."
    continue
  fi

  echo "==> Downloading ${name} ${version} (${target})..."
  work_dir="${TMP_ROOT}/${name}"
  mkdir -p "${work_dir}/extract"
  download_file="${work_dir}/artifact"
  curl -fsSL --proto '=https,file' --tlsv1.2 "${url}" -o "${download_file}"

  actual_sha="$(compute_sha256 "${download_file}")"
  if [[ "${actual_sha}" != "${expected_sha}" ]]; then
    echo "ERROR: SHA-256 mismatch for ${name} ${version}!" >&2
    echo "  expected: ${expected_sha}" >&2
    echo "  actual:   ${actual_sha}" >&2
    exit 1
  fi

  src_bin=""
  if [[ -n "${archive_member}" ]]; then
    tar -xzf "${download_file}" -C "${work_dir}/extract" "${archive_member}"
    src_bin="${work_dir}/extract/${archive_member}"
  else
    src_bin="${download_file}"
  fi

  if [[ ! -f "${src_bin}" || -L "${src_bin}" ]]; then
    echo "ERROR: Extracted binary for ${name} is missing or a symlink: ${src_bin}" >&2
    exit 1
  fi

  dest_dir="$(dirname "${dest_path}")"
  mkdir -p "${dest_dir}"
  staged_bin="${dest_path}.new.$$"
  install -m 0755 "${src_bin}" "${staged_bin}"
  mv -f "${staged_bin}" "${dest_path}"
  printf '%s\n' "${expected_stamp}" >"${stamp_path}"
  chmod 0644 "${stamp_path}"
  echo "==> Installed verified ${name} ${version} -> ${dest_path}"
done <"${PARSED_TSV}"
