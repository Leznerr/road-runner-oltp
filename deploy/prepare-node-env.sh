#!/usr/bin/env bash
set -euo pipefail

# Generates /etc/roadrunner/roadrunner.env directly on a CCS Cloud VM by reading
# the existing local /root/.roadrunner_*.cnf files without echoing secrets.
#
# Usage (as root on the target VM after release gates clear):
#   bash deploy/prepare-node-env.sh [--node central|odd|even] [--node-env production|development] [--app-host 127.0.0.1] [--out /etc/roadrunner/roadrunner.env]

NODE_ID_ARG=""
NODE_ENV_VAL="production"
APP_HOST_VAL="127.0.0.1"
OUT_FILE="/etc/roadrunner/roadrunner.env"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --node)
      NODE_ID_ARG="${2:-}"
      shift 2
      ;;
    --node-env)
      NODE_ENV_VAL="${2:-}"
      shift 2
      ;;
    --app-host)
      APP_HOST_VAL="${2:-}"
      shift 2
      ;;
    --out)
      OUT_FILE="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ ! -f /root/.roadrunner_app.cnf ]]; then
  echo "Missing /root/.roadrunner_app.cnf on this VM." >&2
  exit 1
fi

export NODE_ID_ARG NODE_ENV_VAL APP_HOST_VAL OUT_FILE

umask 077
python3 - <<'PY'
import configparser
import os
from pathlib import Path

NODE_MAP = {
    "central": {
        "server_num": 0,
        "port": 3001,
        "db_name": "roadrunner_central",
        "prefix": "DB_CENTRAL",
    },
    "odd": {
        "server_num": 1,
        "port": 3002,
        "db_name": "roadrunner_shard_odd",
        "prefix": "DB_ODD",
    },
    "even": {
        "server_num": 2,
        "port": 3003,
        "db_name": "roadrunner_shard_even",
        "prefix": "DB_EVEN",
    },
}

def read_cnf(path: Path) -> dict[str, str]:
    cp = configparser.ConfigParser(interpolation=None)
    cp.read(path, encoding="utf-8")
    if "client" not in cp:
        raise RuntimeError(f"Missing [client] section in {path}")
    return dict(cp["client"])

app_cnf = read_cnf(Path("/root/.roadrunner_app.cnf"))
detected_db = app_cnf.get("database", "").strip()
node_id = os.environ.get("NODE_ID_ARG", "").strip()
if not node_id:
    for candidate, meta in NODE_MAP.items():
        if meta["db_name"] == detected_db:
            node_id = candidate
            break
if node_id not in NODE_MAP:
    raise RuntimeError(f"Could not map database '{detected_db}' to central|odd|even; pass --node.")

node_env = os.environ["NODE_ENV_VAL"].strip()
if node_env not in {"development", "production", "test"}:
    raise RuntimeError(f"Unsupported NODE_ENV '{node_env}'.")

app_host = os.environ["APP_HOST_VAL"].strip()
app_port = NODE_MAP[node_id]["port"]
ca_path = "/etc/mysql/tls/ca.pem"
if not Path(ca_path).is_file():
    raise RuntimeError(f"Missing TLS CA file at {ca_path}")

lines = [
    "# Generated on-VM from /root/.roadrunner_*.cnf — do not commit.",
    f"NODE_ENV={node_env}",
    f"NODE_ID={node_id}",
    f"APP_HOST={app_host}",
    f"APP_PORT={app_port}",
    "DB_POOL_LIMIT=10",
    "DB_QUEUE_LIMIT=50",
    "DB_CONNECT_TIMEOUT_MS=3000",
    "DB_QUERY_TIMEOUT_MS=10000",
    "DB_ACQUIRE_TIMEOUT_MS=5000",
    "TX_ISOLATION_LEVEL=READ COMMITTED",
    "LOCK_TIMEOUT_S=5",
]

for target_key, meta in NODE_MAP.items():
    prefix = meta["prefix"]
    if target_key == node_id:
        user = app_cnf["user"].strip()
        password = app_cnf["password"]
        host = "127.0.0.1"
        port = "3306"
        tls_mode = "disabled"
        ssl_ca = ""
    else:
        peer_cnf = read_cnf(Path(f"/root/.roadrunner_peer_to_server{meta['server_num']}.cnf"))
        user = peer_cnf["user"].strip()
        password = peer_cnf["password"]
        # src/config/env.js requires SAN-compatible DNS hostnames under verify_identity.
        host = f"stadvdb-s01-02-server{meta['server_num']}"
        port = peer_cnf.get("port", "3306").strip()
        tls_mode = "verify_identity"
        ssl_ca = ca_path

    if not password:
        raise RuntimeError(f"Empty password for {target_key}")

    lines.extend([
        f"{prefix}_HOST={host}",
        f"{prefix}_PORT={port}",
        f"{prefix}_NAME={meta['db_name']}",
        f"{prefix}_USER={user}",
        f"{prefix}_PASSWORD={password}",
        f"{prefix}_TLS_MODE={tls_mode}",
        f"{prefix}_SSL_CA={ssl_ca}",
    ])

out_path = Path(os.environ["OUT_FILE"])
out_path.parent.mkdir(parents=True, exist_ok=True)
out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
os.chmod(out_path, 0o640)
PY

if id roadrunner >/dev/null 2>&1; then
  chown root:roadrunner "$OUT_FILE"
fi
chmod 0640 "$OUT_FILE"
echo "Wrote $(basename "$OUT_FILE") cleanly (permissions 0640, secrets redacted)."
