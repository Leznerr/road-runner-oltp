> **[SUPERSEDED HISTORICAL RECORD]** Preserved as the `2026-12-04` pre-deployment release-gate snapshot (`d8670a8`). Superseded on `main` @ `5347fec` by [ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md](ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md) and the updated [ISSUE19_MCO1_PROVENANCE_AND_DEPLOY_RUNBOOK.md](ISSUE19_MCO1_PROVENANCE_AND_DEPLOY_RUNBOOK.md).

# Issue #19 — CCS Cloud Deployment Preparation & Release-Gate Audit

- **Validated `main` Commit:** `d8670a80caa3fc10061c4442e7507d0cbf5dfcf0` (PR `#35` merged)
- **Preparation Branch:** `ops/issue19-cloud-deploy-prep`
- **Audit Date:** 2026-12-04 (Asia/Manila)
- **Deployment Execution Verdict:** **HOLD / BLOCKED ON RELEASE GATES** — All VM OS prerequisites, deployment scripts, systemd unit, migration scripts, and verification tooling are prepared and validated, **and live CCS Cloud deployment + cloud schema migrations were deliberately held** so an unapproved implementation is not released while mandatory blockers remain open.

---

## 1. Release-Gate Audit (`Issues #14–#18` & `#28`)

| Issue | State | Blocking Finding & Required Action |
|---|---|---|
| **#14** | `OPEN` (`0` comments) | Central lock failure tests pass locally (`tests/db.integration.test.js`), but ticket lacks owner verification & formal closure. |
| **#15** | `OPEN` (`0` comments) | Replication tests pass locally, but ticket lacks owner edge-case sign-off & formal closure. |
| **#16** | `OPEN` (`0` comments) | **Two blockers:** (1) `#recovery` UI in `public/index.html` still displays *"Crash recovery is not implemented"*; (2) **`src/recovery/index.js:128-132` (`ensureTable`) incompatibility with CCS Cloud `roadrunner_peer` grants** (see §2). |
| **#17** | `OPEN` (`0` comments) | Backend `X-Read-Missing` header works, but `public/js/orders.mjs` still lacks the user-facing partial-data warning banner. |
| **#18** | `OPEN` (`2` comments) | Remains open until `#14–#17`, `#28`, UI gaps, and **genuine independent peer review** of validation evidence (note PR `#35` merged with `reviews: []`) are completed. |
| **#28** | `OPEN` (`0` comments) | AI rules audit, complete significant-prompt records, and instructor authorization/remediation for prior out-of-scope solution code remain unresolved. |

---

## 2. Critical Cloud Runtime Defect Discovered (`Error 1142` in `src/recovery/index.js`)
- On all three CCS Cloud databases (`roadrunner_central`, `roadrunner_shard_odd`, `roadrunner_shard_even`), `SHOW GRANTS` confirms:
  - Local `roadrunner_app@127.0.0.1`: `SELECT, INSERT, UPDATE, DELETE, CREATE, INDEX, ALTER`.
  - Remote `roadrunner_peer@10.20.200.*`: **`SELECT, INSERT, UPDATE, DELETE` only (no `CREATE` privilege)**.
- Empirical test on MySQL `8.0.46` confirms that running `CREATE TABLE IF NOT EXISTS RecoveryLog (...)` as a non-`CREATE` user fails immediately with **`ERROR 1142 (42000): CREATE command denied ... for table 'RecoveryLog'`**, even when `RecoveryLog` already exists.
- **Impact:** In `src/recovery/index.js:128-132`, `ensureTable(nodeKey)` runs `CREATE TABLE IF NOT EXISTS RecoveryLog` unconditionally over remote peer pools inside `hasPendingFor()` (`:240`), `readPending()` (`:259`), and `logMissedWrite()` (`:181`). On CCS Cloud this will cause `hasPendingFor()` to throw `ER_TABLEACCESS_DENIED_ERROR` and `readPending()` (`/api/recovery/status`, `/api/recovery/replay`) to treat remote peer outboxes as unreachable.
- **Required Fix (Owner #16 — Jose/Jomi):** Probe read-only `SELECT 1 FROM RecoveryLog LIMIT 1` before calling `CREATE TABLE IF NOT EXISTS` (after local migrations ensure `RecoveryLog` exists on all three nodes).

---

## 3. Baseline & Cloud VM State Verification

### Merged `main` (`d8670a80caa3fc10061c4442e7507d0cbf5dfcf0`) Baseline
- `npm test`: **138/138 passed** (including `tests/deploy.scripts.test.js` offline suite).
- `npm run test:integration`: **16/16 passed** (`0` fail, `0` skip).
- `npm run verify:nodes` & `npm run verify:cloud -- --check-migrations`: **`ALL_THREE_NODES_VERIFIED`** (`20,000` / `10,000` / `10,000`, `0` overlap, `20,000/20,000` byte-exact match).
- Canonical SHA-256 fingerprints (`sql/01_schema.sql`, `datasets/node*.sql`) verified unchanged.

### CCS Cloud VM OS Preparation Added (Zero App Code Deployed / Zero DB Mutations)
Building on prior runtime (`Node v24.23.0`, `npm 11.21.3`, `git 2.43.0`, `curl 8.5.0`) and `/etc/hosts` SAN DNS setup (`stadvdb-s01-02-server0..2`):
- Created unprivileged service account `roadrunner` (`uid=999, gid=990, --shell /usr/sbin/nologin`) on all three VMs.
- Created `/opt/road-runner-oltp` (`0750 roadrunner:roadrunner`, empty) and `/etc/roadrunner` (`0750 root:roadrunner`, empty).
- Confirmed `roadrunner` user read access to `/etc/mysql/tls/ca.pem` (`CA_READABLE_BY_ROADRUNNER=YES`).
- Verified `AllowTcpForwarding` defaults to `yes` on all three VMs while UFW remains restricted to `22/tcp` and peer `3306/tcp`.
- Verified existing cloud databases remain untouched (`SHOW TABLES` = `Orders` only; `20,000` / `10,000` / `10,000` rows intact).

---

## 4. Prepared & Validated Deployment Tooling (Branch `ops/issue19-cloud-deploy-prep`)

| Artifact | Purpose | Validation Performed |
|---|---|---|
| [scripts/migrate-recovery.js](../../scripts/migrate-recovery.js) | Idempotent `sql/04_recovery_log.sql` applier + `--check-only` schema inspector & `--allow-remote` guard | Unit tested (`tests/deploy.scripts.test.js`) + end-to-end disposable `mysql:8.0.46` test (`--check-only` pre-fail, apply `MIGRATE_RECOVERY_OK`, idempotent re-run, `--check-only` `CHECK_RECOVERY_OK`, `Orders` untouched). |
| [scripts/migrate-central.js](../../scripts/migrate-central.js) | `OrderIdAllocator` Node 1 migration (`npm run migrate:central`) | End-to-end disposable `mysql:8.0.46` apply (`nextId: (missing) -> 3`) + idempotent re-run (`3 -> 3`, `MIGRATE_CENTRAL_OK`). |
| [scripts/verify-cloud-nodes.js](../../scripts/verify-cloud-nodes.js) | Direct `mysql2`/TLS remote dataset integrity, scoped grants, disjointness, reconstruction & `--check-migrations` audit (`npm run verify:cloud`) | Unit tested (`--allow-remote` & grant checks) + live run against local Compose (`20,000/20,000`, `ALL_THREE_NODES_VERIFIED`). |
| [deploy/prepare-node-env.sh](../../deploy/prepare-node-env.sh) | On-VM secret-safe `/etc/roadrunner/roadrunner.env` generator from `/root/.roadrunner_*.cnf` (`chmod 0640 root:roadrunner`, peer DNS + `verify_identity`, `DB_CONNECT_TIMEOUT_MS=3000`, `LOCK_TIMEOUT_S=5`, `DB_POOL_LIMIT=10`) | Passed `bash -n` directly on `stadvdb-s01-02-server0` + unit regex assertions (`0` hardcoded secrets). |
| [deploy/roadrunner.service](../../deploy/roadrunner.service) | Hardened `systemd` service unit (`User=roadrunner`, `ProtectSystem=strict`, `NoNewPrivileges=yes`) | Passed `systemd-analyze verify` cleanly on `stadvdb-s01-02-server0` + unit structural checks. |
| [deploy/README.md](../../deploy/README.md) | Release-gate, deployment, SSH tunnel / ingress HTTP, verification, and zero-data-loss rollback runbook | Reviewed against all prepared files and VM layout. |
