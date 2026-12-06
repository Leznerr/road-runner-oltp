# Issue #24 — Final Isolation Level Selection & Technical Readiness Gate

- **Issue:** `Leznerr/road-runner-oltp#24` (`MCO2-13 [DEV][P0] Select final isolation level and verify technical readiness`)
- **Owner:** Max Chavez (`@mbchavez27`, with deployment configuration verification across all three CCS Cloud VMs)
- **Evaluated Repository Baseline:** `dc502fb` (`origin/main` after PR `#53` merge) + hardened `scripts/concurrency/summary.js` recovery readiness gate, regression tests (`tests/concurrency.report.test.js`), and Issue `#24` readiness documentation
- **Deployed CCS Cloud Commit (`server0..2`):** `b1ad49b` (unchanged across all cloud concurrency, recovery experiments, and final health/integrity checks)
- **Rubric Scope:** `R01–R05`, `R09–R11` (`MCO2_EXEMPLARY_RUBRIC.md`)

---

## 1. Executive Verdict: Final Isolation Selection (`READ COMMITTED`) — Technical Readiness **PASS**

- **Selected & Verified Deployed Isolation Level:** **`READ COMMITTED`** (active across all three deployed CCS Cloud VMs `central`, `odd`, `even` at `b1ad49b`; no restart or configuration change needed).
- **Final Technical Readiness Verdict:** **`PASS`** (all technical gates across `#12`–`#24` satisfied; keeping PR `#52` and Issue `#24` **`OPEN`** pending Maxy's `@mbchavez27` acceptance of the final isolation selection and teammate merge approval).
  - **Concurrency Gate (Cases 1–3, `#20`–`#22`):** `236` primary cross-node SQL trials across Cases 1–3 × 4 levels (`≥ 36` minimum, `≥ 3` per cell, `0` invalid) + `32` supplemental Case 3 five-field cross-node retests (`40` total incl. same-node controls) + `68` live deployed-app HTTP trials + `20` rotated 30s benchmarks (`728.42 ± 48.65` confirmed tx/s for `READ COMMITTED`).
  - **Recovery Gate (`FR-1..FR-4`, `#23`):** **`CLOSED`** (`dc502fb`) with **`14/14` passing unique cloud recovery case records across `7` paired runs** (`FR-1: 3/3`, `FR-2: 3/3`, `FR-3: 4/3`, `FR-4: 4/3`), covering both replication directions and both fragments (`even+odd`), **`32/32` reconciled missed writes**, **`3/3` interrupted-recovery proofs**, and `0` active unresolved/failed records (with `2` preserved `initial_attempt_*` diagnostic archives).

---

## 2. Prerequisite & Evidence Inventory Audit (`Issues #12–23`)

| Issue | Title / Scope | GitHub State | Raw Evidence Inspected | Gate Status |
|---|---|---|---|---|
| `#12`–`#18` | Reports, Order ID high-water mark, central/fragment failover, `assignedColumns`, transactional outbox durability, freshness UI, local integrated validation | **`CLOSED`** | `tests/` (`211` unit, `25` integration), `validation/integrated_validation/ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md` | **PASS** |
| `#19` | CCS Cloud 3-VM deployment, TLS peers, additive migrations (`RecoveryLog`, `OrderIdAllocator`), `20,000/10,000/10,000` parity, live CRUD/UI & outage smoke | **`CLOSED`** | `validation/cloud/issue19/ISSUE19_CLOUD_DEPLOYMENT_REPORT.md`, `cloud_phase5_6_results.json` | **PASS** |
| `#20` | Case 1 CCS Cloud (concurrent read/read) | **`CLOSED`** | `validation/concurrency/case1_cloud.json`, `case1_http_cloud.json`, `validation/cloud/issue20/` | **PASS** |
| `#21` | Case 2 CCS Cloud (concurrent read/write + 20 rotated 30s benchmarks) | **`CLOSED`** | `validation/concurrency/case2_cloud.json`, `case2_http_cloud.json`, `validation/cloud/issue21/` | **PASS** |
| `#22` | Case 3 CCS Cloud (concurrent write/write + 5-field SQL/HTTP retests + postcheck) | **`CLOSED`** | `validation/concurrency/case3_cloud.json`, `case3_cloud_retest.json`, `case3_cloud_http*.json`, `case3_cloud_postcheck.json`, `validation/cloud/issue22/` | **PASS** |
| **`#23`** | **Run all four cloud recovery cases (`FR-1`..`FR-4`, 12 min cloud records)** | **`CLOSED`** (`dc502fb`) | `validation/cloud/issue23/recovery_cloud_records.json`, `ISSUE23_CLOUD_RECOVERY_REPORT.md`, `validation/recovery/fr1_fr2_cloud_run1..3.txt`, `fr3_fr4_cloud_run1..4.txt`: **`14/14` unique cloud records across `7` paired runs (`FR-1: 3/3`, `FR-2: 3/3`, `FR-3: 4/3`, `FR-4: 4/3`), `32/32` missed writes reconciled, `3/3` interrupted proofs, `odd+even` fragments covered** | **PASS** |

---

## 3. Traceable Concurrency & Recovery Coverage Ledger (No Double Counting)

All numbers below come directly from [issue24_audit.json](issue24_audit.json) parsing the raw JSON files in `validation/concurrency/`:

| Evidence Category | Case 1 | Case 2 | Case 3 (Orig) | Case 3 (5-Field Retest) | Total | Included in 36+ Primary Gate? |
|---|---:|---:|---:|---:|---:|---|
| **Primary Cross-Node SQL Trials** | `20` (`P1`) | `120` (`P1..P3`, `P1-DEL..P3-DEL`) | `96` (`72` both-commit + `24` rejection) | — | **`236`** (`≥ 36` req.) | **Yes** (`5`/`30`/`24` per level) |
| **Same-Node Controls (`P2/P3`)** | `40` | `0` | `24` | `8` | `72` | Separate control |
| **Uncoordinated Baselines (`--baseline`)** | — | — | `72` (`48` cross-copy lost; `18` same-copy lost; `6` `SER` deadlock) | — | `72` | Separate negative control |
| **Supplemental 5-Field SQL Retest** | — | — | — | `32` cross-node (`24` commit + `8` rej) | `32` (`40` incl. `P3`) | Separate retest (not double-counted) |
| **Deployed-App HTTP Trials** | `20` | `24` | `12` (`7` both-commit + `5` rej) | `12` (`10` both-commit + `2` rej) | `68` | Separate multi-app proof |
| **Throughput Benchmarks (30s Rotated)** | — | `20` (`437,673` ops) + `20` preserved prior | — | — | `20` active (`40` incl. preserved) | Benchmark pool |
| **Graded Cloud Recovery (`FR-1..FR-4`)** | — | — | — | — | **`14 / 12` min (`7` paired runs; `32/32` reconciled writes; `3/3` interrupted proofs)** | **PASS (`#23` closed)** |

> **Anomalies vs. Consistency Guarantees:** Expected weaker-level anomalies (`READ UNCOMMITTED` `10/10` same-copy dirty reads; `READ COMMITTED` `40/40` non-repeatable reads; `REPEATABLE READ` `40/40` intra-tx older-replica MVCC snapshots; `SERIALIZABLE` `10/10` writer-copy reader blocking and `6/6` uncoordinated `P3` deadlocks) confirm experimental sensitivity and are never counted as cross-node consistency guarantees.

---

## 4. Four-Level Isolation Comparison (Cloud Cases 1–3 + Corrected Case 2 Benchmarks)

### A. Cross-Case Behavioral & Corrected Benchmark Matrix (`validation/concurrency/case2_cloud.json`)

| Metric | `READ UNCOMMITTED` | `READ COMMITTED` | `REPEATABLE READ` | `SERIALIZABLE` |
|---|---:|---:|---:|---:|
| **Case 1 Valid (`P1`–`P3`)** | `15/15` | `15/15` | `15/15` | `15/15` |
| **Case 2 Valid (`P1..P3` Upd + Del)** | `30/30` | `30/30` | `30/30` | `30/30` |
| **Case 2 Same-Copy Dirty Reads** | **`10/10` (FAILS gate)** | `0/10` | `0/10` | `0/10` |
| **Case 2 NRR (Same / Cross Copy)** | `0/10` / `30/30` | `10/10` / `30/30` | `0/10` / `0/30` | `0/10` / `0/30` |
| **Case 2 Older-Replica Snapshots** | `0` | `0` | **`40` reader checks** | `0` |
| **Case 2 SQL Blocking (Reader / Repl Max)** | `0` / `0 ms` | `0` / `0 ms` | `0` / `0 ms` | **`10` (~304 ms) / `1,007 ms`** |
| **Case 3 Coordinated Pass (Orig / Retest)** | `30/30` / `10/10` | `30/30` / `10/10` | `30/30` / `10/10` | `30/30` / `10/10` |
| **Bench Runs / Attempted Ops (8w × 30s × 20)** | `5` / `109,718` | `5` / `109,472` | `5` / `109,295` | `5` / `109,188` |
| **Confirmed-Consistent TPS (`mean ± sd`)** | **`714.46 ± 51.42`** | **`728.42 ± 48.65`** | **`727.74 ± 55.65`** | **`719.70 ± 51.32`** |
| **Local-Commit TPS (`mean ± sd`)** | `714.46 ± 51.42` | `728.42 ± 48.65` | `727.74 ± 55.65` | `719.70 ± 51.32` |
| **Per-Trial TPS (`R1`..`R5`)** | `782.7, 746.1, 706.8, 685.8, 650.9` | `779.7, 779.4, 713.4, 695.0, 674.6` | `790.7, 760.6, 746.9, 683.8, 656.7` | `784.5, 741.6, 730.1, 693.9, 648.4` |
| **DB-Successful Reads (No SQL Error)** | `76,808` | `76,837` | `76,547` | `76,620` |
| **Accepted Confirmed Reads (After Exclusions)** | `74,381` | `76,789` | `76,498` | `75,504` |
| **Confirmed Writes / Excluded Reads** | `32,910` / `2,427` | `32,635` / `48` | `32,748` / `49` | `32,568` / `1,116` |
| **Unconfirmed Writes / Failed Tx / Retries / Timeouts** | `0 / 0 / 0 / 0` | `0 / 0 / 0 / 0` | `0 / 0 / 0 / 0` | `0 / 0 / 0 / 0` |
| **Excluded Breakdown (`pre-commit` / `stale`) + In-Flight `replicaLagReads`** | `2,427` / `0` + `532` lag | `48` / `0` + `1,925` lag | `49` / `0` + `1,891` lag | `1,116` / `0` + `200` lag |
| **Mean `p50` / `p95` / `Write p95` (ms)** | `1.73 / 39.00 / 86.49` | `1.66 / 38.99 / 88.62` | `1.67 / 38.86 / 90.07` | `1.75 / 38.60 / 88.38` |
| **Lock Waits >100 ms / Post-Bench Integrity Issues** | `100` / `0` | `113` / `0` | `132` / `0` | `95` / `0` |

### B. Raw Benchmark Math, Comparable Workloads & `summary.js` Remediation
- **Exact Math Verified:** Every `mean ± sd` matches the `5` raw rotated runs in `case2_cloud.json` (e.g., `READ COMMITTED`: `[779.7, 779.4, 713.4, 695.0, 674.6]` -> `mean = 728.42`, sample `sd = 48.6510`; `REPEATABLE READ`: `[790.7, 760.6, 746.9, 683.8, 656.7]` -> `mean = 727.74`, `sd = 55.6513`). Every run executed identically (`8` workers × `30s` × `20` parity-balanced fixtures, `--seed 20261206`, `committedSignals === replicatedSignals === 130,861`, `fallbackCommits = 0`).
- **Why SD ≈ 49–56 tx/s:** Across all four levels, throughput drifted monotonically from Round 1 (~`780–791` tx/s) to Round 5 (~`648–675` tx/s) under sustained VM load; execution-order rotation across `5` rounds balanced that shared drift evenly across isolation levels.
- **DB-Successful Reads vs. Accepted Confirmed Reads (`bench.js` / `report.js` / `summary.js`):** Benchmark reporting now separates **DB-successful reads** (`dbSuccessfulReads`: non-error SQL row responses returned by MySQL — `76,808` `RU`, `76,837` `RC`, `76,547` `RR`, `76,620` `SER`) from **accepted confirmed-consistent benchmark reads** (`acceptedConfirmedReads`: `74,381` `RU`, `76,789` `RC`, `76,498` `RR`, `75,504` `SER`) counted in `confirmedConsistentTps` after excluding `uncommittedOrPreCommitReads` (`2,427` `RU`, `48` `RC`, `49` `RR`, `1,116` `SER`), `staleReads`, `staleBehindFailedReplicationReads`, `failedOrAbortedWriteReads`, and `unknownValueReads`.
- **Strengthened `scripts/concurrency/summary.js`, `audit-cloud-records.js` & `report.js` Gates:** `summary.js` combines Cases 1, 2, and 3 correctness gates in `selectIsolationLevel(...)`, enforces **`assessCrossNodeCoverage`** across all `3` concurrency cases × `4` isolation levels (`>= 3` valid cross-node repetitions per cell, `>= 36` minimum, `0` invalid cross-node runs; CCS Cloud has `236` valid cross-node records), and fails closed in **`assessRecoveryReadiness('cloud')`** by delegating structured verification directly to **`auditCloudRecoveryRecords`** (`scripts/recovery/audit-cloud-records.js`). Cloud readiness rejects text-only false PASS, missing structured 5-field `beforeOutage`/`afterAllRows` snapshots, missing cleanup or rollback checks, mismatched `deployedAppCommit` provenance, duplicate or missing `runId`s, zero interruption traces, single/insufficient missed writes (`< 2`), and missing `even+odd` symmetry, while preserving historical `initial_attempt_*` archives — yielding **`Recovery gate (cloud): PASS`** (`FR-1: 3/3`, `FR-2: 3/3`, `FR-3: 4/3`, `FR-4: 4/3`, `32` reconciled missed writes, `3` interrupted proofs, `0` active unresolved/failed records) — and passes negative regression gates in `tests/concurrency.report.test.js` (`211/211` unit passing).

---

## 5. Final Isolation Decision (`READ COMMITTED`) & Architectural Attribution

1. **Rejected — `READ UNCOMMITTED`:** Violates read consistency by exposing uncommitted modifications (`10/10` same-copy dirty reads in SQL Case 2; `2,427` pre-commit reads excluded during the 30s benchmark).
2. **Consistent Candidates — `READ COMMITTED`, `REPEATABLE READ`, `SERIALIZABLE`:**
   - **Selected Level: `READ COMMITTED`** (`728.42 ± 48.65` confirmed tx/s, `1.66 ms` mean p50, `0 ms` Case 2 reader/replication blocking).
   - **Why `READ COMMITTED` over `REPEATABLE READ` (`727.74 ± 55.65`):** Mean throughput is within `0.68 tx/s` (< 0.02 SD — overlapping SDs do **not** claim formal statistical equivalence, and `READ COMMITTED` is **not** universally superior). Under Road Runner's single-statement REST read/write handlers, `READ COMMITTED` prevents dirty reads while allowing each statement to read freshly committed/replicated values instead of pinning long-lived reader transactions to stale snapshots (`40` `Older replica` reads under `REPEATABLE READ`). Applications requiring multi-statement snapshot repeatability inside a single read transaction would prefer `REPEATABLE READ`.
   - **Why `READ COMMITTED` over `SERIALIZABLE` (`719.70 ± 51.32`):** Under concurrent reads and replication, `SERIALIZABLE` converts plain reads into shared S-locks: same-copy readers block ~`304 ms` behind writers, cross-copy readers delay Role C post-commit replication up to `1,007 ms` (`1,107 ms` mean blocking per Case 2 run), and server-thread lock wakeups at writer commit produced `1,116` pre-signal boundary reads (`vs 48` for `RC`).
3. **Explicit Layer Separation:**
   - **Local MySQL isolation (`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`):** Governs single-node statement visibility (`0` dirty reads, statement-fresh snapshots, non-blocking MVCC reads).
   - **Application-level global locking (`GET_LOCK` `rr:*` on `central` + home fragment):** Sole source of cross-site write serialization (`72` both-committed cross-node pairs + `24` expected `NOT_FOUND` rejections + `24` same-node `P3` controls in `case3_cloud.json`, plus `24` both-committed + `8` expected `NOT_FOUND` + `8` same-node `P3` in `case3_cloud_retest.json` = `160/160` serialized vs `48/48` cross-copy lost updates in uncoordinated baseline).
   - **Pre-commit staging & source transaction commit (`runLocalTx` + `stagePendingInTx`):** Stages an `in_flight` `RecoveryLog` row inside the local InnoDB transaction before `COMMIT` so mutations become durable atomically with their outbox record.
   - **Post-commit synchronous propagation & settlement (`Role C` + `settleStagedPending`):** Runs under the held `rr:*` locks after local commit and before returning HTTP `200`/`201` (not atomic across both databases), settling `in_flight` on clean propagation or retaining labeled recovery state on failure/failover/divergence.
   - **Temporary replica lag & recovery (`Role D`):** Reads hitting the peer copy between source commit and target propagation (`1,925` `replicaLagReads` under `RC`) observe prior committed state briefly (`X-Read-Freshness` / transactional outbox staging); unreachable-peer or diverged writes persist in `RecoveryLog` for catch-up replay and are now verified end-to-end on CCS Cloud under Issue `#23` (`14/14` passing records, `32/32` reconciled missed writes, `3/3` interrupted-recovery proofs across `READ COMMITTED`).

---

## 6. Deployed Cloud Configuration Inspection & Final Targeted Smoke Checks

No configuration change or VM restart was needed because all three deployed CCS Cloud services already run `TX_ISOLATION_LEVEL=READ COMMITTED` at commit `b1ad49b`:

- **Runtime & Behavioral Inspection ([cloud_runtime_inspection.txt](cloud_runtime_inspection.txt), [cloud_runtime_behavioral_iso.txt](cloud_runtime_behavioral_iso.txt)):**
  - `server0` (`central`), `server1` (`odd`), `server2` (`even`): all `systemd active` & `enabled`, git `HEAD = b1ad49b`, `NODE_ENV=production`, `TX_ISOLATION_LEVEL=READ COMMITTED`, `LOCK_TIMEOUT_S=5`, `DB_POOL_LIMIT=10`.
  - MySQL baseline `@@GLOBAL.transaction_isolation = REPEATABLE-READ`, `@@SESSION.transaction_isolation = REPEATABLE-READ` (no session leakage).
  - **Live InnoDB Behavioral Proof (`withTransactionOnManager` at `READ COMMITTED`):** On all three VMs (`central`, `odd`, `even`), reading `rider=100` then committing a sibling update (`201`, `202`, `203`) yielded immediate updated reads inside the same transaction (`nonRepeatableReadObserved = true`), directly confirming per-transaction `SET TRANSACTION ISOLATION LEVEL READ COMMITTED` enforcement on MySQL `8.0.46`.
- **Live Deployed-App Smoke (`cloud_targeted_smoke.json` / [cloud_targeted_smoke_raw.txt](cloud_targeted_smoke_raw.txt)):**
  - Verified `meta.isolationLevel === "READ COMMITTED"` on `POST`, `PATCH` (`central->odd` & `odd->central`), concurrent `PATCH` (`central` vs `even` converged identically to `601`), `DELETE` (`404` on all 3 apps), and transparent `GET` (`X-Read-Source: central`, `X-Read-Freshness: current`) across `:3001`, `:3002`, `:3003`.
- **Final Integrity & Regression Verification (Post-`#23` Merge):**
  - `npm run verify:cloud -- --allow-remote --check-migrations` ([cloud_final_verify_nodes.txt](cloud_final_verify_nodes.txt)): `ALL_THREE_NODES_VERIFIED`, `REQUIRED_MIGRATIONS_PRESENT`, `central` = `20,000`, `odd` = `10,000`, `even` = `10,000`, `0` overlaps, `20,000/20,000` byte-exact, `OrderIdAllocator=PRESENT(nextId=21457)`.
  - Read-only CCS Cloud postcheck + live `/health` + `/api/orders/1` freshness probes ([cloud_final_postcheck.json](cloud_final_postcheck.json)): **`17/17` checks PASS** (`odd`/`even` wrong-parity `0`, CRC32 five-field parity checksums exact at `2036143353` odd and `2896506645` even, `0` `MCO2-TEST-%` leftovers, `nextId=21457 > maxId=20000`, `0` `RecoveryLog` rows across all 3 VMs, `mysql` + `roadrunner` active @ `b1ad49b`, `TX_ISOLATION_LEVEL=READ COMMITTED`, all 3 `/health` endpoints `healthy`, `GET /api/orders/1` `200 OK` with `X-Read-Source` & `X-Read-Freshness`).
  - `npm test` ([local_unit_regression.txt](local_unit_regression.txt)): **`211/211` passing**; `npm run test:integration` ([local_integration_regression.txt](local_integration_regression.txt)): **`25/25` passing**; `npm run test:concurrency:summary -- --target cloud` ([summary_cloud.md](../../concurrency/summary_cloud.md)): **`Readiness verdict (cloud): PASS`**.

---

## 7. Final Technical Readiness Gate (`PASS`)

| Required Behavior (`#12–#24`) | Verdict | Basis / Evidence |
|---|---|---|
| Three separate accessible cloud VMs & live apps at agreed commit (`b1ad49b`) | **PASS** | `server0` (`:3001`), `server1` (`:3002`), `server2` (`:3003`) `active`/`enabled`, `/health` `200`, `b1ad49b` ([cloud_final_postcheck.json](cloud_final_postcheck.json)) |
| Correct 5-col schema, canonical placement, `20,000/10,000/10,000` exact reconstruction | **PASS** | `cloud_final_verify_nodes.txt` + `cloud_final_postcheck.json` (`20,000/20,000` identical, CRC32 parity exact) |
| Zero misplaced records, zero leftover fixtures, monotonic `OrderIdAllocator`, required migrations present | **PASS** | `OrderIdAllocator nextId=21457 > maxId=20000`, `0` wrong-parity rows, `0` `MCO2-TEST-%` leftovers |
| Concurrency matrix (`≥ 36` valid cross-node records across Cases 1–3 × 4 levels) & isolation selection (`READ COMMITTED`) | **PASS** | `236` primary cross-node SQL + `32` Case 3 retest + `68` HTTP + `20` 30s benchmarks (`summary_cloud.md`, `issue24_audit.json`) |
| No silent lost committed writes, false success responses, or wrong placement under healthy operation (`READ COMMITTED`) | **PASS** | Cases 2 & 3 SQL/HTTP + `cloud_targeted_smoke.json` (`96` cross-node + `32` 5-field retest [`96` both-committed + `32` expected `NOT_FOUND`] + `32` same-node controls = `160/160` SQL; `17` both-committed + `7` expected `NOT_FOUND` = `24/24` Case 3 HTTP; `0` lost updates) |
| Unit & multi-node integration regressions passing | **PASS** | `211/211` unit + `25/25` local Docker MySQL integration tests passing after final code edit (including negative gate tests) |
| Zero unresolved missed writes & verified 4-case cloud recovery (`FR-1`..`FR-4`, Issue `#23`) | **PASS** | Issue `#23` closed (`dc502fb`); `14/14` unique cloud records (`FR-1: 3/3`, `FR-2: 3/3`, `FR-3: 4/3 [even+odd]`, `FR-4: 4/3 [even+odd]`), `32/32` reconciled missed writes, `3/3` interrupted proofs, `0` active unresolved/failed rows (`RecoveryLog` currently empty on all 3 VMs) |
| **Overall Issue #24 Technical Readiness Gate (`R01–R05`, `R09–R11`)** | **PASS** | All technical acceptance criteria complete & verified; kept `OPEN` only for human acceptance & PR `#52` merge |

---

## 8. Review Gate & Handoff

- **Human Acceptance Gate Before Closing `#24`:** Technical validation is **complete (`PASS`)** with `READ COMMITTED` already live on `b1ad49b`. Keep **Issue `#24`** and **PR `#52`** **`OPEN`** until Maxy (`@mbchavez27`) accepts the final `READ COMMITTED` isolation selection and teammate review approves/merges PR `#52`.
- **Handoff Notes (`#25` Report / `#26` Tests / `#27` Presentation):**
  - Use [summary_cloud.md](../../concurrency/summary_cloud.md) and Section 4 above for the 4-level comparison (`714.46 ± 51.42`, `728.42 ± 48.65`, `727.74 ± 55.65`, `719.70 ± 51.32` confirmed tx/s) while keeping the non-equivalence caveat and architectural attribution (global locking + post-commit synchronous propagation) intact.
  - Use [ISSUE23_CLOUD_RECOVERY_REPORT.md](../issue23/ISSUE23_CLOUD_RECOVERY_REPORT.md) and `validation/cloud/issue23/recovery_cloud_records.json` for the `14/14` cloud recovery & `32/32` reconciliation metrics.
