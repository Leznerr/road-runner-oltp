# Issue #23 — CCS Cloud Recovery Validation (`FR-1` through `FR-4`)

- **Issue:** `Leznerr/road-runner-oltp#23` (`MCO2-12 [DEV][P0] Run all four cloud recovery cases`)
- **Owners / Coordination:** Jose Simbillo (`@GithubSim13`), Jomi (execution & evidence package targeting R04, R05, R10, R11)
- **Evaluated Repository & Execution Commit Provenance:**
  - **Deployed CCS Cloud Applications (`server0..2`):** `b1ad49ba1ef29d60a3c9099272024ea932adb8df` (`b1ad49b`, clean working tree on all three VMs; `TX_ISOLATION_LEVEL=READ COMMITTED`, `LOCK_TIMEOUT_S=5`, `DB_CONNECT_TIMEOUT_MS=3000`, TLS peer `verify_identity`).
  - **Execution-Time Harness Provenance:** During the `2026-12-06T14:45Z–14:46Z` cloud outage experiments, the checked-out local repository `HEAD` was `c1e4c2b` (`origin/main`) running the newly authored uncommitted working-tree harness scripts (`scripts/recovery/cloud-recovery.js`, `scripts/recovery/central-outage.js`, `scripts/recovery/fragment-outage.js`). Consequently, `recovery_cloud_records.json` and `fr*_cloud_run*.txt` preserve `c1e4c2b` untouched as historical execution provenance. Those scripts and logs were subsequently committed on PR #53 (`350eb0b`), followed by cleanup hardening (`scripts/recovery/cleanup.js`), supplemental auditing (`scripts/recovery/audit-cloud-records.js`), and fresh read-only cloud verification without altering the original experiment records.
- **Outage Method:** Real MySQL database service outages (`systemctl stop mysql` / `systemctl start mysql`) across all three CCS Cloud VMs (`server0` central, `server1` odd fragment, `server2` even fragment) while leaving `roadrunner.service` web applications running on all three nodes.
- **Fixture Safety & Cleanup:** Exclusively temporary fixtures prefixed `MCO2-I23-`; all fixture rows and fixture `RecoveryLog` rows removed cleanly after each run (`OrderIdAllocator nextId = 21457 > maxId = 20000`).

---

## 1. Executive Summary (`14 / 14` Cloud Case Records Verified)

| Case | Description | Executions | Fragments / Nodes Covered | Outcome | Raw Logs & Structured Trace |
|---|---|---:|---|---|---|
| **FR-1** | Fragment -> Central propagation failure after source commit | **3** (`Run 1..3`) | `central` down; writes via `odd` & `even` live apps (`:3002`, `:3003`) & coordinator | **3 / 3 PASS** | [fr1_fr2_cloud_run1.txt](../../recovery/fr1_fr2_cloud_run1.txt) .. [run3](../../recovery/fr1_fr2_cloud_run3.txt) |
| **FR-2** | Central recovery and replay of missed writes | **3** (`Run 1..3`) | `central` restored; HTTP `/api/recovery/replay?target=central` + Run 2 `LOCK_TIMEOUT` interruption/resumption | **3 / 3 PASS** | [recovery_cloud_records.json](recovery_cloud_records.json) |
| **FR-3** | Central -> Fragment propagation failure after source commit | **4** (`Run 1,3 odd`; `Run 2,4 even`) | `odd` & `even` down (2 runs each); `INSERT`, failover `PATCH`/`DELETE` via down fragment app (`:3002`/`:3003`) | **4 / 4 PASS** | [fr3_fr4_cloud_run1.txt](../../recovery/fr3_fr4_cloud_run1.txt) .. [run4](../../recovery/fr3_fr4_cloud_run4.txt) |
| **FR-4** | Fragment recovery and replay of missed writes | **4** (`Run 1,3 odd`; `Run 2,4 even`) | `odd` & `even` restored; HTTP replay + Runs 2 & 3 `LOCK_TIMEOUT` interruption/resumption | **4 / 4 PASS** | [cloud_recovery_raw_log.txt](cloud_recovery_raw_log.txt) |

**Total Passing Cloud Case Records:** **`14`** (`>= 12` required; `0` unresolved missed writes, `0` skipped entries, `0` failed entries).

---

## 2. Preserved Initial Attempt & Root-Cause Retest

Per audit rigor requirements, the initial run prior to fixing the test harness expectations is preserved verbatim in [initial_attempt_records.json](initial_attempt_records.json) and [initial_attempt_raw_log.txt](initial_attempt_raw_log.txt):

1. **Freshness Header Finding (`FR-3`):** The initial harness expected `X-Read-Freshness: catching-up` during a live fragment DB outage. Inspecting `src/access/index.js` (`withFreshness`) and `src/recovery/index.js` (`catchUpStatus(['central'])`) showed that when a fragment database is unreachable, `central` cannot read the down fragment's `RecoveryLog` outbox (`unknown = true`), so the deployed system accurately emits **`X-Read-Freshness: unverified`** while the fragment DB is unreachable, returning **`current`** once recovered.
2. **Periodic Auto-Loop Timing Finding (`FR-3 / FR-4 Run 1`):** `roadrunner.service` executes automatic recovery ticks every `15 s` (`DEFAULT_INTERVAL_MS = 15000`), and `server0` replayed Entry 1 (`id=21409` insert) mid-boot while `odd` returned online (`server0 journalctl: [recovery] odd: applied=5 ... status=completed` at `14:43:24`), causing a race in the naive pre-replay row assertion (`ins=present` with `applied=5`). The harness was updated to inspect each entry's outbox `status` alongside the pre-replay snapshot and verify the actual behavior without modifying `b1ad49b`.

All `3 + 4` paired runs were re-executed cleanly afterward and passed every check (`14/14` case records).

---

## 3. Coverage Against Every Issue #23 Requirement

| Requirement | Cloud Proof Observed in `recovery_cloud_records.json` & `.txt` Logs |
|---|---|
| **FR-1: Fragment -> Central failure** | Degraded fragment writes commit cleanly on `odd` & `even` (`meta.coordination.mode = degraded`), replication fails (`failed/ECONNREFUSED` or `pending/QUEUED_BEHIND_PENDING`), durable `RecoveryLog` entries written on `odd` & `even` targeting `central`. |
| **FR-2: Central recovery & replay** | `central` retains stale pre-outage values after MySQL restarts; HTTP `POST /api/recovery/replay?target=central` (plus live 15s loop) replays updates + deletes to 5-field parity (`central == odd == even`). |
| **FR-3: Central -> Fragment failure (`odd` & `even`)** | Real `POST /api/orders` (`201`) allocating parity onto down fragment (`odd` in Runs 1/3; `even` in Runs 2/4), live `PATCH`/`DELETE` through down fragment's own web app (`meta.failover = true`, `writeNode = central`), replication fails & durable `RecoveryLog` entries stored on `central`. |
| **FR-4: Fragment recovery & replay (`odd` & `even`)** | Restored fragment lacks missed insert, keeps old values on updated row, and retains deleted row before replay; `POST /api/recovery/replay?target=<frag>` applies `insert`, `update`s, and `delete` cleanly. |
| **Multiple missed writes & overlap** | Every FR-1/2 run queues `4` operations (`2` serialized updates to same order waiting `~425 ms` on fragment lock + `1` update on peer fragment + `1` delete); every FR-3/4 run queues `>= 5` operations (`insert` + `3` overlapping updates waiting `~415 ms` + `delete`). |
| **Continued app usability & warnings** | Creates & `orderNumber` changes return `503 CENTRAL_UNAVAILABLE` during central outage; fragment & merged reads stay online (`200`) with `X-Read-Freshness: unverified` during node/outbox outages and return `X-Read-Freshness: current` once settled; `/api/recovery/status` reports unreachable DB and pending counts cleanly. |
| **Transaction rollback / abort** | Invalid creates (`409 CONFLICT`) and coordinator `INJECTED_ROLLBACK` write `0` `Orders` changes and `logsBeforeCount === logsAfterCount` (`0` extra `RecoveryLog` rows); rider `9999` never appears anywhere. |
| **Recovery interruption & resumption** | Demonstrated deterministically in `FR-2 Run 2` and `FR-4 Runs 2 & 3`: holding `GET_LOCK('rr:order:<id>')` forces real `LOCK_TIMEOUT`, returning `status = "stopped_on_error"`, `failed = 1`, `remaining >= 1`, incrementing `attempts = 1` on the pending entry while already-applied earlier entries remain settled; releasing the lock and re-running `POST /api/recovery/replay` completes cleanly with `failed = 0`, `remaining = 0`. |
| **5-field verification, placement & accounting** | Every run independently reads all 5 columns (`id, orderNumber, userId, deliveryDate, deliveryRiderId`), confirms `null` on wrong fragment and on deleted orders, and verifies `0` `pending`, `0` `skipped_stale`, and `100%` `applied` entries. |

---

## 4. Supported Limits (Accurate Attribution — R04, R05, R10, R11)

- **Asynchronous / Post-Commit Replay Window:** Because Role D is a store-and-forward transactional outbox (`RecoveryLog`), a restarted node briefly holds pre-outage values between `mysqld` startup and replay completion (mitigated cleanly by the `15 s` automatic background loop and explicit `/api/recovery/replay`).
- **Central Availability Requirement for IDs & Replay Locks:** As designed (`src/transactions/index.js`, `src/recovery/index.js`), order creation (`OrderIdAllocator`), `orderNumber` changes, and serialized recovery replay (`requireCentral: true`) require central reachability; while `central` is offline, fragment updates/deletes continue in degraded mode and creates fail cleanly with `503 CENTRAL_UNAVAILABLE`.
- **Single-Host Coordinator Verification vs. Multi-VM Live Traffic:** HTTP operations hit all three live `roadrunner.service` instances (`:3001`, `:3002`, `:3003`), while low-level 5-column checks and forced rollback hooks ran from a temporary script on `server0` over TLS `verify_identity` pools without modifying deployed `b1ad49b`.

---

## 5. Supplemental Independent Audit (`7` Pairs, `32` Missed Writes, `3` Interruptions)

Without modifying `recovery_cloud_records.json` or `validation/recovery/fr*_cloud_run*.txt`, [scripts/recovery/audit-cloud-records.js](../../../scripts/recovery/audit-cloud-records.js) independently audited every preserved outage/recovery pair ([supplemental_audit.json](supplemental_audit.json)):

- **Reconstructed 5-Field Verification (`7 / 7` pairs, `14 / 14` case records):** Reconstructed expected `{id, orderNumber, userId, deliveryDate, deliveryRiderId}` states from `beforeOutage` baselines and test inputs (`501/502`, `601`, `insert` `{100, 2026-12-10, 10}`, `703/704`, and `null` deletions), matching `afterAllRows` across `central`, `odd`, and `even` with `null` on opposite fragments and deleted records.
- **Six-Field Missed-Write Outbox Matching (`32 / 32` matched):** Every pending entry in `duringPendingOutbox` (`12` in FR-1/FR-2 + `20` in FR-3/FR-4) matched its exact settled `status = "applied"` record in `afterAllLogs` across `(logNode, seq, op, orderId, sourceNode, targetNode)`, with `0` remaining `pending`, `skipped_stale`, or failed entries.
- **Interrupted Recovery Verification (`3 / 3` confirmed):** `FR12-CLOUD-RUN2`, `FR34-CLOUD-RUN2`, and `FR34-CLOUD-RUN3` each recorded `stopped_on_error` (`failed = 1`, `remaining >= 1`, `attempts = 1` persisted on `pending` rows) followed by clean resumption (`status = "completed"`, `failed = 0`, `remaining = 0`).
- **Fail-Closed Cleanup Hardening (`PR #53` follow-up):** [scripts/recovery/cleanup.js](../../../scripts/recovery/cleanup.js), `central-outage.js`, `fragment-outage.js`, and `cloud-recovery.js` scope deletes strictly to the current run's verified `ids` + unique `runTag`, refuse deletion if any check failed, restoration failed, or unresolved `RecoveryLog` rows remain, preserve failed diagnostic snapshots before exiting, and are regression-tested in `tests/recovery.unit.test.js`.

---

## 6. Fresh Read-Only Cloud Verification, Integrity, Health & Regressions

- **Fresh 3-VM Cluster & Service Snapshot ([fresh_cloud_verification.json](fresh_cloud_verification.json)):**
  - All 3 CCS Cloud VMs (`central`, `odd`, `even`) verified clean at deployed commit `b1ad49ba1ef29d60a3c9099272024ea932adb8df` (`b1ad49b`), `mysql = active`, `roadrunner = active`.
  - Live `/health` on `:3001`, `:3002`, `:3003`: `"status": "healthy"` (`central`, `odd`, `even` all `reachable`); `/api/recovery/status`: `0` pending/unresolved backlog.
  - Direct DB query across all 3 nodes: `central = 20,000`, `odd = 10,000`, `even = 10,000`; `0` remaining Issue `#23` fixtures (`MCO2-I23-%`, `MCO2-FR12-%`, `MCO2-FR34-%`); `0` `RecoveryLog` unresolved rows (`pending`/`skipped_stale`/`failed`); `OrderIdAllocator nextId = 21457 > 20000`.
- **`npm run verify:cloud -- --allow-remote --check-migrations`** ([cloud_post_verify.txt](cloud_post_verify.txt)): `ALL_THREE_NODES_VERIFIED` — `20,000 / 10,000 / 10,000`, `0` overlapping IDs, `20,000/20,000` byte-exact reconstruction, `REQUIRED_MIGRATIONS_PRESENT`.
- **Local Regressions:** `npm test` ([local_unit_regression.txt](local_unit_regression.txt)) and `npm run test:integration` ([local_integration_regression.txt](local_integration_regression.txt)) passing after final edits (`git diff --check` clean).
