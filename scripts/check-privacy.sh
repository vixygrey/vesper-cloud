#!/usr/bin/env bash
set -euo pipefail

# Scans tracked or staged repository files for secrets and environment-identifying
# metadata that must never enter this public repository (AGENTS.md §2).

MODE="tracked"
if [[ "${1:-}" == "--staged" ]]; then
  MODE="staged"
elif [[ -n "${1:-}" ]]; then
  echo "Usage: $0 [--staged]" >&2
  exit 2
fi

FILES=()
if [[ "${MODE}" == "staged" ]]; then
  while IFS= read -r line; do
    [[ -n "${line}" ]] && FILES+=("${line}")
  done < <(git diff --cached --name-only --diff-filter=ACMR)
else
  while IFS= read -r line; do
    [[ -n "${line}" ]] && FILES+=("${line}")
  done < <(git ls-files)
fi

if [[ "${#FILES[@]}" -eq 0 ]]; then
  echo "check-privacy: no files to inspect."
  exit 0
fi

FAILURES=0

report_violation() {
  local rule="$1"
  local file="$2"
  local detail="$3"
  echo "PRIVACY/SECURITY VIOLATION [${rule}] in ${file}: ${detail}" >&2
  FAILURES=$((FAILURES + 1))
}

# 1. Forbidden file paths (real configs, keys, secret staging dirs)
for f in "${FILES[@]}"; do
  case "${f}" in
    cdk/config.json | cdk/cdk.context.json | cdk.context.json | .secrets/* | secrets/* | *.key | *.pem | *.priv | *.p12 | *.pfx | *restic*password*)
      report_violation "FORBIDDEN_PATH" "${f}" "environment-specific or secret file must never be tracked"
      ;;
    cdk/config.*.json)
      if [[ "${f}" != "cdk/config.example.json" ]]; then
        report_violation "FORBIDDEN_CONFIG" "${f}" "only cdk/config.example.json may be tracked"
      fi
      ;;
    clients/*.conf)
      report_violation "FORBIDDEN_CLIENT_CONF" "${f}" "rendered client profiles must stay in gitignored .secrets/clients/"
      ;;
  esac
done

# 2. Content checks across text files
for f in "${FILES[@]}"; do
  [[ -f "${f}" ]] || continue
  # Skip self so regex patterns in this script do not self-trigger
  [[ "${f}" == "scripts/check-privacy.sh" ]] && continue
  # Skip binary files
  if ! grep -Iq . "${f}" 2>/dev/null; then
    continue
  fi

  # 2a. Private key headers
  if grep -En -- '-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----' "${f}" >/dev/null 2>&1; then
    report_violation "PRIVATE_KEY" "${f}" "contains PEM/OpenSSH private key header"
  fi

  # 2b. AWS access key IDs
  if grep -En -- '\b(AKIA|ASIA)[0-9A-Z]{16}\b' "${f}" >/dev/null 2>&1; then
    report_violation "AWS_ACCESS_KEY" "${f}" "contains AWS access key ID"
  fi

  # 2c. Non-placeholder 12-digit AWS account IDs in ARN or accountId contexts
  while IFS= read -r match; do
    if [[ "${match}" =~ ([0-9]{12}) ]]; then
      acct="${BASH_REMATCH[1]}"
      if [[ "${acct}" != "123456789012" && "${acct}" != "000000000000" ]]; then
        report_violation "AWS_ACCOUNT_ID" "${f}" "non-placeholder AWS account ID detected (${acct})"
      fi
    fi
  done < <(grep -En -- '(arn:aws:[a-z0-9-]+:[a-z0-9-]*:[0-9]{12}:|"(account|accountId)"[[:space:]]*:[[:space:]]*"[0-9]{12}")' "${f}" || true)

  # 2d. Non-placeholder Route 53 Hosted Zone IDs
  while IFS= read -r match; do
    if [[ "${match}" =~ (Z[A-Z0-9]{10,32}) ]]; then
      zid="${BASH_REMATCH[1]}"
      if [[ "${zid}" != "Z00000000000000000000" && "${zid}" != "Z1234567890ABC" ]]; then
        report_violation "HOSTED_ZONE_ID" "${f}" "non-placeholder Route 53 hosted zone ID detected (${zid})"
      fi
    fi
  done < <(grep -En -- '(hostedzone/Z[A-Z0-9]{10,32}|"(hostedZoneId|zoneId)"[[:space:]]*:[[:space:]]*"Z[A-Z0-9]{10,32}")' "${f}" || true)

  # 2e. Literal WireGuard private keys (44-char base64 ending in '=')
  if grep -En -- '^[[:space:]]*PrivateKey[[:space:]]*=[[:space:]]*[A-Za-z0-9+/]{42,43}=[[:space:]]*$' "${f}" >/dev/null 2>&1; then
    report_violation "WIREGUARD_PRIVATE_KEY" "${f}" "contains literal WireGuard PrivateKey"
  fi

  # 2f. Non-example domainName or alertEmail values in JSON/YAML configs
  while IFS= read -r match; do
    if ! grep -Eq 'example\.(com|org|net)|<domain>|\$\{' <<<"${match}"; then
      report_violation "REAL_DOMAIN_OR_EMAIL" "${f}" "config field uses non-placeholder domain/email: ${match}"
    fi
  done < <(grep -En -- '"(domainName|alertEmail)"[[:space:]]*:[[:space:]]*"[^"]+"' "${f}" || true)
done

if [[ "${FAILURES}" -gt 0 ]]; then
  echo "check-privacy: FAILED with ${FAILURES} violation(s)." >&2
  exit 1
fi

echo "check-privacy: OK (${#FILES[@]} files scanned in ${MODE} mode)."
