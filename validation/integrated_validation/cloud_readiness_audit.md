> **[SUPERSEDED HISTORICAL RECORD]** Preserved as the `2026-12-04` cloud-readiness snapshot (`b5b86f6`). Superseded on `main` @ `5347fec` by [ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md](ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md) and [ISSUE19_MCO1_PROVENANCE_AND_DEPLOY_RUNBOOK.md](ISSUE19_MCO1_PROVENANCE_AND_DEPLOY_RUNBOOK.md).

# CCS Cloud Environment Audit & Readiness Preparation (Issue #19)

- **Audit Date:** 2026-12-04 (Asia/Manila)
- **Associated Validation Branch / Commit:** `test/mco2-integrated-validation` (synchronized with `origin/main` @ `b5b86f6b9b4dd32ff0f40c5af9f4dbeef4b3099d`)
- **Release Gate Status:** **PREPARED ONLY — NOT DEPLOYED** (Blocked until Issues `#14–#18` and `#28` + PR `#35` peer review clear)

## 1. Audited & Verified VM Inventory

| Node Role | Hostname (SAN DNS) | OS & Resources | Database & Row Baseline | TLS & Auth |
|---|---|---|---|---|
| **Central (`central`)** | `stadvdb-s01-02-server0` | Ubuntu 24.04 LTS (`x86_64`), 1 vCPU, 4096 MiB RAM, 18G free disk | MySQL `8.0.46-0ubuntu0.24.04.5`, `roadrunner_central`, `Orders` (`20,000` rows, `id 1..20000`, `10,000` odd / `10,000` even, `InnoDB`, `utf8mb4_0900_ai_ci`) | Shared `RoadRunner-MCO2-Internal-CA` (`sha256: d312d780...911354c7`), `roadrunner_app` (loopback) & `roadrunner_peer` (`ssl_type=ANY`) |
| **Odd Shard (`odd`)** | `stadvdb-s01-02-server1` | Ubuntu 24.04 LTS (`x86_64`), 1 vCPU, 4096 MiB RAM, 17G free disk | MySQL `8.0.46-0ubuntu0.24.04.5`, `roadrunner_shard_odd`, `Orders` (`10,000` rows, `id 1..19999`, `10,000` odd / `0` even, `InnoDB`, `utf8mb4_0900_ai_ci`) | Shared `RoadRunner-MCO2-Internal-CA`, `roadrunner_app` & `roadrunner_peer` (`TLS_AES_256_GCM_SHA384`) |
| **Even Shard (`even`)** | `stadvdb-s01-02-server2` | Ubuntu 24.04 LTS (`x86_64`), 1 vCPU, 4096 MiB RAM, 18G free disk | MySQL `8.0.46-0ubuntu0.24.04.5`, `roadrunner_shard_even`, `Orders` (`10,000` rows, `id 2..20000`, `0` odd / `10,000` even, `InnoDB`, `utf8mb4_0900_ai_ci`) | Shared `RoadRunner-MCO2-Internal-CA`, `roadrunner_app` & `roadrunner_peer` (`TLS_AES_256_GCM_SHA384`) |

- **Dataset Integrity Verified (Read-Only):**
  - Central 128-bit content XOR checksum (`xor_hi=7800471693360492624`, `xor_lo=7635721775960522218`, `20,000` rows) equals the bitwise XOR of Odd (`11983646924491440887`, `12239191173187524359`, `10,000` rows) and Even (`14559751460200788647`, `13847970691856935661`, `10,000` rows) AND matches the local Docker canonical `roadrunner_central` database identically.
  - Global `max_connections = 151`, `transaction_isolation = REPEATABLE-READ` (overridden per session by app), `innodb_lock_wait_timeout = 50` (overridden per session by `LOCK_TIMEOUT_S`), `sql_mode = ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`.

## 2. OS & Network Preparation Completed on All 3 VMs
1. **Installed Missing Node/Tooling Prerequisites:** Installed **Node.js `v24.23.0`** (`>=24.0.0 <25.0.0`), **`npm 11.21.3`**, **`git 2.43.0`**, and **`curl 8.5.0`** across all three VMs (`server0`, `server1`, `server2`).
2. **Resolved `/etc/hosts` SAN DNS Gap:** Previously each VM resolved only its own hostname (`server0..2`), which would break `src/config/env.js`'s mandatory DNS-hostname requirement under `DB_*_TLS_MODE=verify_identity`. Added all three peer hostname entries in `/etc/hosts` on all three VMs and verified `getent hosts stadvdb-s01-02-server0 stadvdb-s01-02-server1 stadvdb-s01-02-server2`.
3. **Verified Cross-Node `VERIFY_IDENTITY` TLS + `GET_LOCK`:** Verified all 6 cross-node peer connections (`mysql --host=stadvdb-s01-02-serverX --ssl-mode=VERIFY_IDENTITY`) negotiate `TLS_AES_256_GCM_SHA384` and acquire/release `GET_LOCK('rr:audit_check', 1)` cleanly (`1`, `1`), alongside local `roadrunner_app` sessions.

## 3. Deliberately Deferred Actions (No Premature Release)
Per Issue `#19` and `#28`, no unapproved application code, `.env.app` secrets, systemd units, HTTP firewall openings, or schema migrations were pushed onto the cloud VMs yet:
- `/opt`, `/srv`, and `/var/www` remain empty (zero app code deployed).
- Existing UFW rules remain restricted to SSH (`22/tcp`) and peer MySQL (`3306/tcp`); application HTTP port policy (external ingress / NAT mapping vs SSH tunnel / reverse proxy) must be finalized with deployment.
- **Schema prerequisites still pending approved release:**
  - `RecoveryLog` (`sql/04_recovery_log.sql`) does **not** exist on any of the three cloud databases yet (`SHOW TABLES` currently shows only `Orders`). Because `roadrunner_peer` only holds `SELECT, INSERT, UPDATE, DELETE` (no `CREATE` grant), each local app instance (`roadrunner_app`, which holds `CREATE, INDEX, ALTER`) or an explicit pre-flight migration must initialize `RecoveryLog` locally on all three VMs before peer recovery queries run.
  - `OrderIdAllocator` (`sql/05_order_id_allocator.sql`) does **not** exist on `roadrunner_central` yet; run `npm run migrate:central -- --allow-remote` once the approved release is deployed (otherwise `POST /api/orders` returns `503 ID_ALLOCATOR_MISSING`).
  - Set `DB_CONNECT_TIMEOUT_MS < LOCK_TIMEOUT_S * 1000` (e.g., `3000` ms with `5` s lock timeout) and `DB_POOL_LIMIT >= 6` in each VM's production/staging env configuration before concurrency/recovery runs (`docs/CLOUD_RUNS.md`).
