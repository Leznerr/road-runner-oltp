#!/usr/bin/env bash
set -euo pipefail

# Generates /etc/roadrunner/roadrunner.env directly on a CCS Cloud VM by reading
# local .roadrunner_*.cnf files without echoing credentials.
#
# Usage (as root on the target VM after release gates clear):
#   bash deploy/prepare-node-env.sh [--node central|odd|even] [--node-env production|development] [--app-host 127.0.0.1] [--cnf-dir /root] [--ca-path /etc/mysql/tls/ca.pem] [--out /etc/roadrunner/roadrunner.env]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_FILE="/etc/roadrunner/roadrunner.env"

args=("$@")
for ((i=0; i<${#args[@]}; i++)); do
  if [[ "${args[$i]}" == "--out" && $((i + 1)) -lt ${#args[@]} ]]; then
    OUT_FILE="${args[$((i + 1))]}"
  fi
done

umask 077
node "${SCRIPT_DIR}/prepare-node-env.js" "${args[@]}"

if [[ "$(id -u)" -eq 0 ]] && id roadrunner >/dev/null 2>&1; then
  chown root:roadrunner "$OUT_FILE"
fi
chmod 0640 "$OUT_FILE"
