# Issue #19 — Final CCS Cloud Deployment & Acceptance Verification Report

- **Repository:** `Leznerr/road-runner-oltp`
- **Deployed & Verified Commit:** `b1ad49ba1ef29d60a3c9099272024ea932adb8df` (`b1ad49b`, identical application/DB/test code to validated `5347fec`)
- **Verification Date:** 2026-12-06 (UTC `04:20`–`04:25`)
- **Runtime Provenance (All 3 VMs):** Ubuntu `24.04 LTS` (`6.17.9-1-pve`), Node.js `v24.23.0`, npm `11.21.3`, MySQL `8.0.46-0ubuntu0.24.04.5` (`InnoDB`, `utf8mb4_0900_ai_ci`), `tailwindcss v4.3.5` (built on VM then `devDependencies` pruned)
- **Raw Evidence Files:** [cloud_deploy_and_integrity_log.txt](cloud_deploy_and_integrity_log.txt), [cloud_e2e_issue18.json](cloud_e2e_issue18.json), [cloud_phase5_6_results.json](cloud_phase5_6_results.json), [screenshots/](screenshots) (`12` PNG screenshots across all three deployed applications)

---

## 1. Closure-Readiness & Execution Verdicts

| Scope | Verdict | Basis |
|---|---|---|
| **Issue `#19` Technical Completion** | **GO — Complete** | All 3 CCS Cloud VMs run `b1ad49b` under hardened `systemd` (`active`/`enabled`), migrations succeeded cleanly, `20,000` / `10,000` / `10,000` canonical parity held before and after tests, and all 3 live URLs passed CRUD, sorting/ties, reports, UI checks, and bidirectional outage recovery smoke tests. |
| **Issue `#19` Formal Closure Readiness** | **GO — Ready for Peer Review & Closure** | All technical acceptance gates for `#19` are satisfied and documented cleanly; ready for owner/teammate verification and closure (note `#28` compliance records remain tracked separately on Issue `#28`). |
| **Readiness for Issues `#20–#23` (Cloud Experiments)** | **GO (With Env-Window Procedure)** | Live 3-VM DB + app cluster is healthy and verified; as required by [docs/CLOUD_RUNS.md](../../../docs/CLOUD_RUNS.md) and [deploy/README.md](../../../deploy/README.md), temporarily set `NODE_ENV=development` (e.g., `--node-env development` on test runner / env) only during authorized `test:concurrency` / `test:recovery` execution windows, then restore `--node-env production`. |

---

## 2. Three-VM Inventory, Configuration & Working Application URLs

| Node Role | Hostname & SAN DNS (`10.20.200.*`) | SSH Port (`103.231.240.136`) | Distinct Identities (`machine-id` / `@@server_uuid`) | Local DB & App Port | Service User & Dirs |
|---|---|---|---|---|---|
| **Central (`central`)** | `stadvdb-s01-02-server0` (`10.20.200.247`) | `20247` | `cbcd39366b7b4068abe5dd86ec30cc2b` / `9e4d79d1-e9ae-11f1-9561-bc2411fce50e` | `roadrunner_central`, `127.0.0.1:3001` | `roadrunner` (`uid=999`), `/opt/road-runner-oltp`, `/etc/roadrunner/roadrunner.env` (`0640`) |
| **Odd Shard (`odd`)** | `stadvdb-s01-02-server1` (`10.20.200.248`) | `20248` | `27f757c6b4634b858bd7cd00f9adca31` / `be008518-e9ae-11f1-8d6a-bc24110dc3ed` | `roadrunner_shard_odd`, `127.0.0.1:3002` | `roadrunner` (`uid=999`), `/opt/road-runner-oltp`, `/etc/roadrunner/roadrunner.env` (`0640`) |
| **Even Shard (`even`)** | `stadvdb-s01-02-server2` (`10.20.200.249`) | `20249` | `b051f401f301495598c816c4c03da0fe` / `cebf6c35-e9ae-11f1-8b47-bc2411615cb2` | `roadrunner_shard_even`, `127.0.0.1:3003` | `roadrunner` (`uid=999`), `/opt/road-runner-oltp`, `/etc/roadrunner/roadrunner.env` (`0640`) |

### Working Application URLs (Loopback-Bound + Authorized SSH Tunnels)
Applications run in `NODE_ENV=production` bound strictly to `127.0.0.1` behind VM firewalls (`ufw`: `22/tcp`, peer `3306/tcp`). Establish workstation access with:

```powershell
ssh -N -L 3001:127.0.0.1:3001 -p 20247 root@103.231.240.136
ssh -N -L 3002:127.0.0.1:3002 -p 20248 root@103.231.240.136
ssh -N -L 3003:127.0.0.1:3003 -p 20249 root@103.231.240.136
```

- **Central Console URL:** `http://127.0.0.1:3001` (`application.nodeId = "central"`, verified active `roadrunner.service`)
- **Odd Fragment Console URL:** `http://127.0.0.1:3002` (`application.nodeId = "odd"`, verified active `roadrunner.service`)
- **Even Fragment Console URL:** `http://127.0.0.1:3003` (`application.nodeId = "even"`, verified active `roadrunner.service`)

Redacted runtime configuration (`sanitizeConfig`) verified on all three VMs:
- `DB_POOL_LIMIT=10`, `DB_QUEUE_LIMIT=50`, `DB_CONNECT_TIMEOUT_MS=3000`, `DB_QUERY_TIMEOUT_MS=10000`, `DB_ACQUIRE_TIMEOUT_MS=5000`, `TX_ISOLATION_LEVEL=READ COMMITTED`, `LOCK_TIMEOUT_S=5`.
- Local DB connections use `127.0.0.1:3306` (`roadrunner_app`, `tlsMode=disabled`); remote peer connections use SAN DNS `stadvdb-s01-02-server0..2:3306` (`roadrunner_peer`, `tlsMode=verify_identity`, `sslCa=/etc/mysql/tls/ca.pem`). Zero secrets committed or echoed.

---

## 3. Preflight, Migrations, Service Hardening & Dataset Integrity

### TLS & Scoped Account Verification
- CA `/etc/mysql/tls/ca.pem` (`CN = RoadRunner-MCO2-Internal-CA`, valid `Nov 26 2026` to `Nov 23 2036 GMT`) verified `CA_READABLE=YES` by `roadrunner`.
- All 6 cross-node links (`roadrunner_peer@10.20.200.247..249`) verified over `--ssl-mode=VERIFY_IDENTITY` with `TLS_AES_256_GCM_SHA384` and strict DML-only grants (`SELECT, INSERT, UPDATE, DELETE` only). Local `roadrunner_app@localhost` accounts hold `SELECT, INSERT, UPDATE, DELETE, CREATE, INDEX, ALTER` scoped strictly to each VM's own database.

### Additive Migrations & `systemd` Results
- `APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run migrate:recovery -- --node central --allow-remote` -> `[OK] central (roadrunner_central): RecoveryLog created, 13 cols, InnoDB utf8mb4_0900_ai_ci, rows=0 (pending=0)` (`MIGRATE_RECOVERY_OK`)
- `APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run migrate:recovery -- --node odd --allow-remote` -> `MIGRATE_RECOVERY_OK`
- `APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run migrate:recovery -- --node even --allow-remote` -> `MIGRATE_RECOVERY_OK`
- `APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run migrate:central -- --allow-remote` -> `OrderIdAllocator.nextId before: (missing) -> after: 20001`, `MAX(Orders.id): 20000` (`MIGRATE_CENTRAL_OK`)
- `/etc/systemd/system/roadrunner.service` installed, enabled (`enabled`), active (`running`), and verified across `systemctl restart roadrunner` on all 3 VMs (post-Phase 7 PIDs: `37327` central, `35747` odd, `35751` even).

### Canonical Dataset Integrity (Initial & Post-Test Final)
Both before testing and after Phase 5/6 cleanup, running `APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run verify:cloud -- --allow-remote --check-migrations` from **all three VMs** produced:
- `central`: `20,000` rows, `InnoDB`, `utf8mb4_0900_ai_ci`, canonical 5 columns, 2 unique indexes (`PRIMARY(id)`, `uq_orders_orderNumber(orderNumber)`), `RecoveryLog=PRESENT`, `OrderIdAllocator=PRESENT(nextId=20016)` (preserved monotonic high-water mark, never reset), 128-bit XOR `(14628727983363952100, 7476483303632200697)` matching canonical MCO1 local seed verbatim.
- `odd`: `10,000` odd-ID rows (`1..19,999`), `RecoveryLog=PRESENT`, XOR `(227192826073339975, 11152599404065491853)`.
- `even`: `10,000` even-ID rows (`2..20,000`), `RecoveryLog=PRESENT`, XOR `(14421801663023535523, 18231754239198914676)`.
- Cross-node checks: `0` overlapping IDs, `20,000/20,000` byte-exact reconstruction (`odd ^ even == central`), `0` leftover `MCO2-%` or `id > 20000` rows, and `0` rows in `RecoveryLog` across all 3 nodes (`ALL_THREE_NODES_VERIFIED`).

---

## 4. Expected vs. Actual Cloud Functionality, UI & Bidirectional Outage Smoke Tests

| Area Tested (`cloud_e2e_issue18.json` & `cloud_phase5_6_results.json`) | Expected Behavior | Actual Observed Result |
|---|---|---|
| **3-App Health & Remote Proof** | `:3001..:3003` return `healthy` with matching `nodeId` and live TLS peer probes. | **PASS.** `central`, `odd`, `even` returned `200` (`durationMs` `1..12 ms`), matching remote VM PIDs & journald startup logs. |
| **Transparent View, Search, Ties, Pagination** | Odd (`id=1`), even (`id=2`), sorted/tied pages (`deliveryDate ASC`, `userId DESC`, `deliveryRiderId ASC`) identical across all 3 apps. | **PASS.** Byte-identical JSON returned from `:3001..:3003` vs direct `roadrunner_central` SQL (`X-Read-Source: central`, `X-Read-Freshness: current`). |
| **Multi-Node CRUD & Wrong-Fragment Absence** | `POST` from all 3 apps targeting both odd (`20011`, `20013`, `20015`) & even (`20010`, `20012`, `20014`) fragments, plus `PATCH` & `DELETE` replicate & preserve disjointness. | **PASS.** Direct 3-VM SSH MySQL queries confirmed rows present on `central` + parity fragment, `0` rows on wrong fragment, and `null`/404 across all 3 VMs after `DELETE` of `20011`. |
| **Operational Reports & UI Screens Across All 3 Apps** | All 9 `summary`/`integrity`/`delivery` reports return `200`; Chrome UI renders all views on `central`, `odd`, `even` cleanly. | **PASS.** All 9 reports succeeded (`e2e_issue18`); headless Chrome verified `central_*`, `odd_*`, `even_*` (`12` screenshots saved, `0` console/page/HTTP errors). |
| **Normal Bidirectional Replication** | Updates propagate cleanly in all 4 directions (`central->odd`, `central->even`, `odd->central`, `even->central`). | **PASS.** All 4 updates returned `status: "applied"` with matching 3-VM SQL values (`id` `20011`, `20010`, `20013`, `20014`). |
| **`central` MySQL Outage + Replay (`odd->central`, `even->central`)** | Stopping `mysql` on `server0` blocks `POST` (`503 CENTRAL_UNAVAILABLE`), lets `PATCH` commit degraded (`odd` & `even`), warns in `#orders` UI, shows pending logs on surviving instances, and converges on restart. | **PASS.** `503 CENTRAL_UNAVAILABLE`, degraded writes committed (`riderId=901`, `902`), Chrome `#orders` rendered `"Results may be out of date"`, `/api/recovery/status` on `:3003` surfaced pending entries, and post-restart `POST /api/recovery/replay?target=central` applied `2` entries cleanly (`central === odd === even`). |
| **Fragment MySQL Outage + Recovery (`central->odd`, `central->even`)** | Stopping `mysql` on `server1`/`server2` lets `central` commit (`failed` replication), surfaces pending `target='odd'|'even'` from peer instance `:3003`/`:3002`, and converges on restoration. | **PASS.** Cross-instance pending state observed (`central` -> `odd` from `:3003`; `central` -> `even` from `:3002`); after `systemctl start mysql`, automatic periodic recovery (`15s` timer) converged `odd` (`userId=911`) & `even` (`userId=912`) cleanly before manual `/api/recovery/replay` verified `failed: 0, remaining: 0`. |

---

## 5. Deployment Operational Findings, Retests & Runbook Notes

Three deployment/verification issues occurred during execution and were resolved without modifying application code:
1. **`git` dubious ownership when cloning as `root` inside `roadrunner`-owned `/opt/road-runner-oltp`:** Running `git fetch`/`checkout` via `chown -R roadrunner:roadrunner /opt/road-runner-oltp` followed by `su -s /bin/bash roadrunner` keeps repository files cleanly owned by `roadrunner`.
2. **`npm ci` cache `EACCES` on `/home/roadrunner` (`--no-create-home` service account):** Running `npm ci` / `npm prune --omit=dev` as `roadrunner` failed trying to create `/home/roadrunner/.npm`. Resolved cleanly using `env HOME=/tmp npm_config_cache=/tmp/rr-npm-cache` (cleaned afterward) and documented in [deploy/README.md](../../../deploy/README.md).
3. **Verification script DOM selector (`#node-status`):** Initial Chrome wait condition targeted nonexistent card classes; updated script to `#health-observation` (`!hidden`) & `[data-health-node="central"]` matching [public/index.html](../../../public/index.html) and re-ran cleanly (`EXIT_CLOUD56=0`).

### Safe Operational & Rollback Procedure
- Restart any instance without DB mutation: `systemctl restart roadrunner` (service omits `Requires=mysql.service`, so stopping local `mysql` keeps the Express server available for surviving peers).
- Roll back code safely per [deploy/README.md §5](../../../deploy/README.md#L94): quiesce writes & replay pending `RecoveryLog` entries first, `systemctl stop roadrunner`, check out target reviewed SHA as `roadrunner`, rebuild (`env HOME=/tmp npm_config_cache=/tmp/rr-npm-cache npm ci && npm run build && npm prune --omit=dev`), and `systemctl start roadrunner` without dropping `Orders`, `RecoveryLog`, or lowering `OrderIdAllocator.nextId`.

---

## 6. Issue #19 Acceptance & Exemplary Rubric Traceability Matrix

| Issue #19 Acceptance Item | Rubric Alignment | Evidence / Status |
|---|---|---|
| Three VMs deployed at same reviewed commit (`b1ad49b`), hardened env/service | `R01`, `R06` | `b1ad49b` on `server0..2`, `roadrunner.service` active & restarted, redacted env (`0640`), verified `/health` (`200`) |
| Additive migrations applied & verified (`RecoveryLog`, `OrderIdAllocator`) without touching `Orders` | `R01`, `R04` | `MIGRATE_RECOVERY_OK` ×3, `MIGRATE_CENTRAL_OK` (`20001`), `verify:cloud --check-migrations` (`REQUIRED_MIGRATIONS_PRESENT`) |
| Exact `20,000` / `10,000` / `10,000` dataset integrity, schema, disjointness & MCO1 provenance | `R01`, `R08` | `ALL_THREE_NODES_VERIFIED` pre- & post-test across all 3 VMs; exact 128-bit XOR parity vs local MCO1 seed |
| Three live URLs operational across all UI views, transparent read/sort/ties, CRUD, reports | `R01`, `R06` | `http://127.0.0.1:3001..3003` over SSH tunnels; `cloud_e2e_issue18.json`, `cloud_phase5_6_results.json`, `12` screenshots |
| Bidirectional replication (`central<->odd`, `central<->even`) & remote MySQL outage recovery smoke tests | `R02`, `R04`, `R05` (smoke) | Remote `systemctl stop/start mysql` tests in all 4 directions (`applied: 2` manual replay for `central`, auto periodic replay verified by direct SQL for `odd`/`even`) |

---

## 7. Proposed Issue #19 Closure Comment (Draft Only)

```markdown
Completed Issue #19 cloud deployment and acceptance verification on `main` @ `b1ad49b` (`5347fec` application baseline):

- **Deployed 3 VMs (Ubuntu 24.04, Node `v24.23.0`, MySQL `8.0.46`):** `stadvdb-s01-02-server0` (`central`, `:3001`), `stadvdb-s01-02-server1` (`odd`, `:3002`), and `stadvdb-s01-02-server2` (`even`, `:3003`) running hardened `roadrunner.service` (`enabled`/`active`, graceful restart verified) over strict TLS `verify_identity` peer connections and DML-only peer accounts.
- **Additive migrations & integrity:** `RecoveryLog` initialized on all 3 DBs (`MIGRATE_RECOVERY_OK`) and `OrderIdAllocator` initialized on `central` (`MIGRATE_CENTRAL_OK`, monotonic mark `20016` preserved post-test). `verify:cloud -- --allow-remote --check-migrations` passed from all 3 VMs (`20,000` / `10,000` / `10,000`, `0` overlaps, `20,000/20,000` byte-exact match, 128-bit XOR parity unchanged).
- **Working URLs (via SSH tunnel):** `http://127.0.0.1:3001` (`central`), `http://127.0.0.1:3002` (`odd`), `http://127.0.0.1:3003` (`even`).
- **Functional & outage smoke validation:** Multi-node CRUD from all 3 apps targeting odd & even destinations (verified via direct 3-VM SQL including wrong-fragment absence), tied sorting/pagination, 9 operational reports, all Chrome console views (`12` screenshots), and bidirectional `systemctl stop/start mysql` outage recovery across `central`, `odd`, and `even` passed with `0` leftover fixtures or pending recovery entries.
- **Evidence:** `validation/cloud/issue19/ISSUE19_CLOUD_DEPLOYMENT_REPORT.md`, `validation/cloud/issue19/cloud_deploy_and_integrity_log.txt`, `validation/cloud/issue19/cloud_e2e_issue18.json`, `validation/cloud/issue19/cloud_phase5_6_results.json`, `validation/cloud/issue19/screenshots/`.

Ready for teammate verification to close #19 and begin graded cloud runs under #20–24 (tracking `#28` compliance records separately).
```
