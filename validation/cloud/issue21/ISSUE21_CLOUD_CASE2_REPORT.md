# Issue #21 — Case 2 CCS Cloud Concurrency & Throughput Validation Report

- **Issue:** `Leznerr/road-runner-oltp#21` (`MCO2-10 [DEV][P0] Run Case 2 cloud tests (read/write) and throughput`)
- **Owner:** Max Chavez (`@mbchavez27`)
- **Rubric Alignment:** R03, R08, R09, R11 (`MCO2_EXEMPLARY_RUBRIC.md`)
- **Deployed Production App Commit (3 CCS Cloud VMs):** `b1ad49b` (untouched during and after execution)
- **Harness & Evidence Baseline:** `e7f0c03` (`origin/main`) + Issue `#21` harness-only validation additions (`src/` untouched)

---

## 1. Executive Summary & Closure-Readiness Verdict

All five acceptance criteria of Issue `#21` are **satisfied** against the live 3-node CCS Cloud deployment (`stadvdb-s01-02-server0`, `server1`, `server2`) using real Role C synchronous peer replication and Role D recovery management:

- **SQL Matrix (`validation/concurrency/case2_cloud.json` / `.md`):** **120/120 valid trials** (`60 update` across `P1`–`P3` + `60 delete` across `P1-DEL`–`P3-DEL`, `5` repetitions × `4` isolation levels, `60` odd + `60` even `orderId`s), strictly overlapping (`1.98–307.02 ms`), verified via distinct MySQL server `CONNECTION_ID()` values, exact `SET TRANSACTION ISOLATION LEVEL` execution on writers, `@@transaction_isolation` confirmation on pinned readers, `120/120` `replication.status = applied`, `120/120` post-trial convergence, and `120/120` zero-misplacement checks on the non-owning fragment.
- **Mixed Read/Write Throughput Benchmarks (`validation/concurrency/case2_cloud.json` / `.md`):** **20/20 rotated 30-second benchmarks** (`8` workers, `20` parity-balanced fixtures per run = `200` odd + `200` even total, `70%` reads / `30%` coordinator updates, seeded PRNG, rotated isolation execution order across rounds `1–5`). Across **440,913** total attempted operations (`309,056` reads + `131,857` writes), confirmed-consistent writes equaled local committed writes (`131,857/131,857`), with `0` unconfirmed propagation writes, `0` failed transactions, `0` retries, `0` lock timeouts, and `0` divergent/missing/misplaced/value-mismatch rows.
- **Live Deployed-App HTTP Verification (`validation/concurrency/case2_http_cloud.json` / `.md`):** **24/24 passed scenarios** (`12 update` + `12 delete`, `12 central -> fragment` + `12 fragment -> central`, `12` odd + `12` even) executed concurrently against the three live `/health`-verified `b1ad49b` Express app instances (`central`, `odd`, `even`), confirming wall-clock request overlap (`24/24`), expected `meta.writeNode` direction (`24/24`), synchronous replication (`24/24`), valid concurrent reader responses (`0` 5xx or torn rows), and 3-app post-write convergence (`24/24`).
- **Cluster Integrity & Isolation Deferral:** Post-run checks verified `20,000` / `10,000` / `10,000` canonical `Orders` rows (`0` overlapping IDs, `20,000/20,000` byte-exact match), `0` leftover `MCO2-TEST-%` fixtures, `0` `RecoveryLog` rows across all three VMs, monotonic `OrderIdAllocator` high-water mark (`20076` -> `20643`), and live `:3001..:3003` app health. **Final system-wide isolation-level selection is explicitly deferred to Issue `#24`.**

**Closure-readiness verdict:** **READY FOR PEER REVIEW & CLOSURE** (do not close automatically prior to peer review).

---

## 2. Provenance, Isolation Boundary, and Execution Methodology

| Item | Observed Value |
|---|---|
| CCS Cloud Deployment Baseline | `b1ad49b` (`/opt/road-runner-oltp` on `server0`, `server1`, `server2`; unchanged before/after run) |
| Harness Starting Branch | `e7f0c03` (`PR #47` merged on `origin/main`; Issues `#18`, `#19`, `#20` confirmed `CLOSED`) |
| Production `src/` Changes | **None** (`0` files under `src/` modified) |
| MySQL Versions | `central 8.0.46-0ubuntu0.24.04.5`, `odd 8.0.46-0ubuntu0.24.04.5`, `even 8.0.46-0ubuntu0.24.04.5` |
| Cloud Runner Isolation | Temporary copy `/tmp/rr-c2-runner` on `server0` with temporary `/tmp/rr-c2-runner.env` (`NODE_ENV=development`, `DB_POOL_LIMIT=10`), executed via `runuser -u roadrunner`, securely removed immediately after artifact copy |
| Replication & Lock Budget | Role C replication module (`sync`), lock timeout `5 s` |

### Harness Improvements Implemented (`scripts/concurrency/*` & `tests/`)
1. **`scripts/concurrency/cases.js` (`PLACEMENTS[2]`, `runReadsDuringWriteCase`)**: Expanded Case 2 to execute both **update** (`P1`–`P3`) and **delete** (`P1-DEL`–`P3-DEL`) across both write directions (`central` vs `fragment`) and both reader placements (`sameCopyAsWriter` vs `other`), using full 5-column row comparisons (`present` / `absent` / `timeout` / `error` distinction), bounded listener timeouts + `.cancel()` cleanup, transaction overlap verification (`measureTxOverlap`), writer telemetry checks, and independent post-trial placement/convergence checks across all 3 nodes.
2. **`scripts/concurrency/telemetry.js`**: Non-invasive `poolManager` wrapper capturing `SET TRANSACTION ISOLATION LEVEL` execution, MySQL `CONNECTION_ID()`, `DATABASE()`, `@@transaction_isolation`, monotonic timestamps, and writer transaction outcome without touching `src/db/transactions.js` or `src/transactions/index.js`.
3. **`scripts/concurrency/replicator.js`**: Bounded `waitFor(eventName, id, { timeoutMs })` with `SIGNAL_WAIT_TIMEOUT` and explicit `.cancel()` deregistration.
4. **`scripts/concurrency/bench.js` & `scripts/concurrency/run.js`**: Fixed benchmark accounting so failed or unconfirmed replication writes are excluded from `confirmedConsistentTps` (`txPerSecond`) while tracked separately in `localCommitTps` and `unconfirmedPropagationWrites`; added deterministic seeded workload streams (`--seed`), parity-balanced fixture counts (`initialParity`), per-op latency/lock-wait stats, and round-by-round isolation-level rotation across repeat rounds `1..repeat`.
5. **`scripts/concurrency/report.js`**: Added delete-aware Case 2 aggregation (`Older replica`, `Valid`), separated `Confirmed tx/s` from `Local commit tx/s`, disqualified benchmarks with unconfirmed writes or missing/misplaced/value-mismatch rows, preserved failed run archival (`preservedFailures`), and labeled the Case 2 heuristic as preliminary pending Issue `#24`.
6. **`scripts/concurrency/case2-http.js`**: Live HTTP concurrency verifier validating `/health` app identities (`central`, `odd`, `even`), executing overlapping `PATCH`/`DELETE` + `GET` requests across both directions and parities, checking 3-app post-write convergence, and cleaning temporary fixtures safely.

### MySQL Privilege Boundary Note (Verified Empirical Finding)
Live probing against MySQL 8.0.46 confirmed that the scoped application users (`roadrunner_app`, `roadrunner_peer`) lack `PROCESS` privilege (`ER_SPECIFIC_ACCESS_DENIED_ERROR` 1227 on `information_schema.INNODB_TRX`) and lack `SELECT` on `performance_schema.events_transactions_current`. Rather than broadening production DB privileges, writer isolation enforcement is verified non-invasively via `telemetry.js` intercepting the actual pinned writer connection (`SET TRANSACTION ISOLATION LEVEL`, `BEGIN`, `CONNECTION_ID()`, `DATABASE()`, commit outcome) alongside observable InnoDB lock/snapshot behaviors (`dirtyRead`, `nonRepeatableRead`, `blockedMs`, `replicationBlockedMs`), while pinned readers additionally run direct `SELECT @@transaction_isolation, DATABASE(), CONNECTION_ID()`.

---

## 3. Case 2 SQL Concurrency Results (120 Cloud Trials)

Command executed on `server0` inside `/tmp/rr-c2-runner`:
```bash
APP_ENV_FILE=/tmp/rr-c2-runner.env node scripts/concurrency/run.js \
  --case 2 --level all --repeat 5 --bench --duration 30 --workers 8 \
  --hot-rows 20 --target cloud --allow-remote
```
- Raw output log: [case2_cloud_sql_raw.txt](case2_cloud_sql_raw.txt)
- Full artifact JSON/MD: [case2_cloud.json](../../concurrency/case2_cloud.json) and [case2_cloud.md](../../concurrency/case2_cloud.md)

### Independent SQL Audit Metrics ([case2_independent_audit.json](case2_independent_audit.json))
- **Total SQL trials:** `120` (`60` update + `60` delete; `60` odd IDs + `60` even IDs)
- **Valid / overlapped / converged / placedCorrectly:** `120/120` across every single check (`0` errors, `0` preserved failures)
- **Overlap window range:** `1.98 ms` to `307.02 ms` (`120/120` distinct server `CONNECTION_ID()` values per concurrent session)
- **Writer isolation SQL confirmed & replication applied:** `120/120`

### Update vs. Delete Behavior Summary (`5` trials per cell)

| Level | Run | Op | Reader Copy | Dirty Read | Non-Repeatable Read | Sees Committed (in tx) | Reader Blocked (ms) | Repl Held Back (ms) | Older Replica | Copies Match | Valid |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `READ UNCOMMITTED` | `P1`, `P2`, `P3` (other) | `update` | other copy | `0/5` | `5/5` | `5/5` | `0/5` (—) | `0 ± 0` | `0/5` | `5/5` | `5/5` |
| `READ UNCOMMITTED` | `P3` (same) | `update` | writer's copy | **`5/5`** | `0/5` | `5/5` | `0/5` (—) | `0 ± 0` | `0/5` | `5/5` | `5/5` |
| `READ UNCOMMITTED` | `P1-DEL`, `P2-DEL`, `P3-DEL` (other) | `delete` | other copy | `0/5` | `5/5` | `5/5` | `0/5` (—) | `0 ± 0` | `0/5` | `5/5` | `5/5` |
| `READ UNCOMMITTED` | `P3-DEL` (same) | `delete` | writer's copy | **`5/5`** | `0/5` | `5/5` | `0/5` (—) | `0 ± 0` | `0/5` | `5/5` | `5/5` |
| `READ COMMITTED` | `P1`–`P3` (both copies) | `update` | same & other | `0/5` | **`5/5`** | `5/5` | `0/5` (—) | `0 ± 0` | `0/5` | `5/5` | `5/5` |
| `READ COMMITTED` | `P1-DEL`–`P3-DEL` (both) | `delete` | same & other | `0/5` | **`5/5`** | `5/5` | `0/5` (—) | `0 ± 0` | `0/5` | `5/5` | `5/5` |
| `REPEATABLE READ` | `P1`–`P3` (both copies) | `update` | same & other | `0/5` | `0/5` | `0/5` | `0/5` (—) | `0 ± 0` | **`5/5`** | `5/5` | `5/5` |
| `REPEATABLE READ` | `P1-DEL`–`P3-DEL` (both) | `delete` | same & other | `0/5` | `0/5` | `0/5` | `0/5` (—) | `0 ± 0` | **`5/5`** | `5/5` | `5/5` |
| `SERIALIZABLE` | `P1`, `P2`, `P3` (other) | `update` | other copy | `0/5` | `0/5` | `0/5` | `0/5` (—) | **`1005–1006`** | `0/5` | `5/5` | `5/5` |
| `SERIALIZABLE` | `P3` (same) | `update` | writer's copy | `0/5` | `0/5` | `5/5` | **`5/5` (`303.9 ± 0.6`)** | **`1006 ± 1`** | `0/5` | `5/5` | `5/5` |
| `SERIALIZABLE` | `P1-DEL`, `P2-DEL`, `P3-DEL` (other) | `delete` | other copy | `0/5` | `0/5` | `0/5` | `0/5` (—) | **`1004–1006`** | `0/5` | `5/5` | `5/5` |
| `SERIALIZABLE` | `P3-DEL` (same) | `delete` | writer's copy | `0/5` | `0/5` | `5/5` | **`5/5` (`303.9 ± 0.6`)** | **`1006 ± 1`** | `0/5` | `5/5` | `5/5` |

### Architectural Findings Observed
1. **Uncommitted Update & Delete Dirty Reads (`READ UNCOMMITTED`):** Both `UPDATE` (`new riderId`) and `DELETE` (`absent row`) are exposed before `COMMIT` to concurrent same-copy readers (`5/5` dirty reads on `P3` and `P3-DEL`). Cross-copy readers still see pre-commit state on `read1` because synchronous replication only starts after local `COMMIT`, producing `5/5` non-repeatable reads between `read1` and `read2`.
2. **Fresh Post-Commit Visibility without Locking Reads (`READ COMMITTED`):** Suppresses dirty reads (`0/5`) and transitions cleanly to committed/replicated values or deletions once committed (`5/5` non-repeatable reads, `0 ms` reader or replication blocking).
3. **MVCC Snapshot Stability vs. Staleness (`REPEATABLE READ`):** Prevents both dirty reads (`0/5`) and intra-transaction changes (`0/5`), with zero blocking (`0 ms`) — at the cost that a long-lived reader transaction keeps seeing the pre-write committed snapshot (`5/5` `Older replica`) until a new transaction starts (`Copies match = 5/5` verified post-close).
4. **Shared-Lock Blocking Across Nodes (`SERIALIZABLE`):** Same-copy readers block on the writer's X lock (`303.9 ± 0.6 ms`), and open `SERIALIZABLE` readers on the *other* copy hold shared S locks that delay Role C replication until the reader transaction finishes (`1,004–1,006 ms` per trial, `1,107 ms` mean blocking per Case 2 run).

---

## 4. Rotated Mixed Workload Throughput Benchmarks (20 Cloud Runs)

Workload: `8` concurrent workers × `30 s` × `20` parity-balanced fixture orders (`70%` read, `30%` coordinator update, seeded PRNG), rotated across `5` rounds (`RU->RC->RR->SER`, `RC->RR->SER->RU`, `RR->SER->RU->RC`, `SER->RU->RC->RR`, `RU->RC->RR->SER`).

### Aggregated Results by Isolation Level

| Level | Confirmed tx/s (`mean ± sd`) | Local Commit tx/s (`mean ± sd`) | Reads / Confirmed Writes | Unconfirmed Writes / Failed Tx | `p50` / `p95` Latency (ms) | Write `p95` (ms) | Lock Waits >100 ms | Timeouts / Retries | Integrity Issues | Consistent |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `READ UNCOMMITTED` | `736.8 ± 61.7` | `736.8 ± 61.7` | `77,449 / 33,200` | `0 / 0` | `1.69±0.05 / 39.00±1.69` | `83.42 ± 18.50` | `93` | `0 / 0` | `0` | **no** (`dirty read observed`) |
| `READ COMMITTED` | `738.6 ± 53.1` | `738.6 ± 53.1` | `77,877 / 33,091` | `0 / 0` | `1.66±0.03 / 38.76±1.38` | `85.22 ± 16.76` | `87` | `0 / 0` | `0` | **yes** |
| `REPEATABLE READ` | `731.8 ± 51.8` | `731.8 ± 51.8` | `76,952 / 32,934` | `0 / 0` | `1.65±0.03 / 38.76±1.12` | `88.53 ± 16.40` | `127` | `0 / 0` | `0` | **yes** |
| `SERIALIZABLE` | `728.6 ± 50.5` | `728.6 ± 50.5` | `76,778 / 32,632` | `0 / 0` | `1.73±0.04 / 38.44±1.63` | `87.38 ± 14.56` | `131` | `0 / 0` | `0` | **yes** (`1107 ms` SQL blocking) |
| **Combined Totals** | — | — | **`309,056 / 131,857`** | **`0 / 0`** | — | — | **`438`** | **`0 / 0`** | **`0`** | `440,913` total ops |

### Benchmark Observations
- Rotating the isolation execution order across rounds controlled a systematic time-drift effect (all levels ran ~`792–824` tx/s in Round 1 and drifted to ~`660–677` tx/s in Round 5 over the continuous 10-minute test window). Without rotation, `READ UNCOMMITTED` would appear falsely faster simply by running first when unthrottled.
- `READ COMMITTED`, `REPEATABLE READ`, and `SERIALIZABLE` sit within `10 tx/s` (`< 1 SD`) of one another on steady-state throughput because the coordinator's global lock queue governs write serialization across sites, while plain `70%` reads run lock-free except under `SERIALIZABLE` (`131` >100 ms waits vs `87` under `READ COMMITTED`, and `1,107 ms` vs `0 ms` SQL blocking in synchronized reader/writer/replication scenarios).
- **Preliminary heuristic note:** Single-case automatic selection picks `READ COMMITTED` (`738.6 ± 53.1` tx/s, consistent, `0 ms` reader/replication blocking). **Final isolation selection belongs to Issue `#24` once Cases 1, 2, and 3 are combined.**

---

## 5. Live Deployed-App HTTP Verification (`case2_http_cloud`)

Command executed locally via SSH tunnels against the untouched `b1ad49b` production services (`http://127.0.0.1:3001`, `:3002`, `:3003`):
```bash
node scripts/concurrency/case2-http.js --target cloud \
  --central-url http://127.0.0.1:3001 --odd-url http://127.0.0.1:3002 --even-url http://127.0.0.1:3003 --repeat 3
```
- Raw output: [case2_http_cloud_raw.txt](case2_http_cloud_raw.txt)
- Artifacts: [case2_http_cloud.json](../../concurrency/case2_http_cloud.json) and [case2_http_cloud.md](../../concurrency/case2_http_cloud.md)

| Scenario | Op | Direction Verified | Pass | Readers Valid | 3-App Post-Converged | Strictly Overlapped |
|---|---|---|---:|---:|---:|---:|
| `update odd via central` + concurrent GETs | `update` | `central -> odd` (`3/3`) | `3/3` | `3/3` | `3/3` | `3/3` |
| `update odd via odd` + concurrent GETs | `update` | `odd -> central` (`3/3`) | `3/3` | `3/3` | `3/3` | `3/3` |
| `delete odd via central` + concurrent GETs | `delete` | `central -> odd` (`3/3`) | `3/3` | `3/3` | `3/3` | `3/3` |
| `delete odd via odd` + concurrent GETs | `delete` | `odd -> central` (`3/3`) | `3/3` | `3/3` | `3/3` | `3/3` |
| `update even via central` + concurrent GETs | `update` | `central -> even` (`3/3`) | `3/3` | `3/3` | `3/3` | `3/3` |
| `update even via even` + concurrent GETs | `update` | `even -> central` (`3/3`) | `3/3` | `3/3` | `3/3` | `3/3` |
| `delete even via central` + concurrent GETs | `delete` | `central -> even` (`3/3`) | `3/3` | `3/3` | `3/3` | `3/3` |
| `delete even via even` + concurrent GETs | `delete` | `even -> central` (`3/3`) | `3/3` | `3/3` | `3/3` | `3/3` |
| **Total (`24` runs)** | `12 upd / 12 del` | **`24/24`** | **`24/24`** | **`24/24`** | **`24/24`** | **`24/24`** |

**Evidence scope distinction:** `case2-http.js` proves real multi-app HTTP routing, bi-directional replication (`meta.writeNode` verified `24/24`), concurrent HTTP read consistency (`6` `new`, `36` `old`, `6` `absent` `404` responses, `0` partial/5xx), and 3-app post-write convergence (`X-Read-Source: central`, `X-Read-Freshness: current`), while `scripts/concurrency/run.js` proves SQL-level transaction overlap and all 4 isolation levels.

---

## 6. Pre-Cloud Development Failures Caught & Fixed (Preserved Trace)

1. **Unit test mock signal defect (caught locally before cloud execution):** Initial `Case 2 runner rejects missing writer telemetry...` unit test invoked `sig.emit(...)` directly instead of `sig.replicateMutation(...)`, triggering the new bounded 15s `SIGNAL_WAIT_TIMEOUT`. Corrected the mock to call `sig.replicateMutation(...)`; verified `186/186` unit tests and `25/25` Docker MySQL integration tests passing.
2. **Absent-row repeatability edge case (caught in local Docker MySQL smoke run):** During local `--case 2 --repeat 1` smoke execution on `SERIALIZABLE P3-DEL`, `read1` blocked until delete commit and returned `absent` (`null`), and `read2` also returned `absent` (`null`). Because `sameOrderRow(null, null)` returns `false`, `nonRepeatableRead` initially misclassified `absent -> absent` as `1/1`. Fixed `cases.js` (`read1.state !== read2.state || (read1.state === 'present' && !sameOrderRow(...))`), added a regression assertion in `tests/concurrency.report.test.js`, restored `case2_local.*`, and re-ran `npm test` (`186/186` pass) prior to running on CCS Cloud.

---

## 7. Post-Run Cluster Integrity & Recovery Checks

Raw verification outputs: [post_run_verify.txt](post_run_verify.txt) and [post_run_sql_recovery_check.txt](post_run_sql_recovery_check.txt).

- **Cleanup verification:** Temporary `/tmp/rr-c2-runner` and `/tmp/rr-c2-runner.env` removed from `server0`; `/opt/road-runner-oltp` verified clean at `b1ad49b`.
- **Canonical row & fragment integrity:** `central` = `20,000` rows, `odd` = `10,000` rows, `even` = `10,000` rows, `0` overlapping IDs, `20,000/20,000` byte-exact match (`ALL_THREE_NODES_VERIFIED`).
- **Fixtures & RecoveryLog:** `0` leftover `MCO2-TEST-%` fixture rows on any node; `0` `RecoveryLog` entries across `central`, `odd`, `even`.
- **OrderIdAllocator:** Monotonic high-water mark preserved (`nextId=20643`, up from pre-run `nextId=20076`).
- **Live HTTP apps (`:3001`, `:3002`, `:3003`):** All 3 healthy with all 3 database connections reachable.

---

## 8. Issue #21 Acceptance Criteria Matrix & Handoff

| # | Issue #21 Criterion | Status | Evidence |
|---|---|---|---|
| 1 | Overlapping reader(s) and update/delete transaction(s) across ≥2 cloud nodes; both write directions, same-copy & cross-copy reads, update/read & delete/read | **PASS** | `120` SQL trials (`60 update` + `60 delete`, `P1..P3` & `P1-DEL..P3-DEL`, `60 odd` + `60 even`) in [case2_cloud.json](../../concurrency/case2_cloud.json) |
| 2 | All 4 isolation levels × ≥3 valid cross-node repetitions (12 min); prove isolation/overlap, dirty/non-repeatable reads, blocking, commits, expected vs actual, final row/placement checks | **PASS** | `5` repeats × `6` schedules × `4` levels (`120/120` valid, distinct `CONNECTION_ID()`, `SET TRANSACTION ISOLATION LEVEL` telemetry, overlap `1.98–307.02 ms`, `0` wrong-fragment rows) |
| 3 | Equal benchmark workload per level with real replication; record confirmed consistent TPS, local commits, propagation failures, latency, blocking, errors, retries separately | **PASS** | `20` rotated 30s benchmarks (`440,913` ops; `confirmedConsistentTps` vs `localCommitTps`, `unconfirmedPropagationWrites: 0`, `p50/p95/writeP95`, `blockingCount`, `0` retries/errors/integrity issues) |
| 4 | Representative overlapping HTTP requests through separate deployed apps; distinguish harness vs HTTP; comparable data; safe fixture reset | **PASS** | `24/24` scenarios in [case2_http_cloud.json](../../concurrency/case2_http_cloud.json) across `:3001`, `:3002`, `:3003`, `0` uncleaned fixtures |
| 5 | Save scripts, session evidence, inputs, timestamps, commit, failed runs/retests; prepare handoff to `#26` and `#24` without prematurely selecting isolation level | **PASS** | All harness scripts, tests (`186/186` unit, `25/25` local integration), raw logs, audit JSON, and report archived; `#24` isolation decision deferred |

### Handoff Notes for Issue `#26` (Presentation / Jose) and Issue `#24` (Final Isolation Decision)
- **For `#26`:** Key visuals/figures ready in [case2_cloud.md](../../concurrency/case2_cloud.md): (a) update + delete isolation anomaly matrix (`RU` exposes both dirty updates and dirty deletes `5/5`; `RR` prevents intra-tx drift via MVCC snapshots `5/5` older-replica; `SER` blocks readers `303.9 ms` on writer's copy and delays cross-node replication `1004–1006 ms`); (b) rotated 30s benchmark comparison showing why execution-order rotation prevents ~`130 tx/s` time-drift bias (`RC 738.6 ± 53.1`, `RU 736.8 ± 61.7`, `RR 731.8 ± 51.8`, `SER 728.6 ± 50.5` confirmed tx/s over `440,913` ops).
- **For `#24`:** Case 2 confirms **all three consistent levels** (`RC`, `RR`, `SER`) achieve virtually identical steady-state mixed TPS under coordinator locking, while differing sharply on staleness (`RR` pins readers to pre-commit snapshots) and cross-node replication blocking (`SER` adds ~`1.1 s` blocking overhead per contested trial). Final system-wide selection awaits combining Case 2 with Case 3 (`#22`) before locking the production isolation configuration in `#24`.

---

## 9. Proposed Issue #21 Closure Comment

> Completed Issue `#21` Case 2 concurrency & throughput validation against the live 3-node CCS Cloud deployment (`b1ad49b`) in PR `<PR_URL>` (harness commit `<COMMIT_HASH>`, zero `src/` production modifications):
>
> - **SQL Case 2 Matrix (`validation/concurrency/case2_cloud.md`):** `120/120` valid trials (`60` update `P1..P3` + `60` delete `P1-DEL..P3-DEL`, `5` repeats × `4` isolation levels, `60` odd + `60` even `orderId`s), verified concurrent overlap (`1.98–307.02 ms`), distinct MySQL `CONNECTION_ID()`s, writer `SET TRANSACTION ISOLATION LEVEL` telemetry, `120/120` synchronous Role C `applied` replication, and `120/120` convergence + zero-misplacement checks.
> - **Rotated 30s Mixed Workload Benchmarks:** `20/20` runs (`8` workers × `30 s` × `20` parity-balanced fixtures, `5` rotated rounds, `440,913` total ops) with `0` unconfirmed writes (`confirmedConsistentTps === localCommitTps`), `0` errors/retries/lock timeouts, and `0` divergent/missing/misplaced rows: `READ COMMITTED` `738.6 ± 53.1` tx/s (`0 ms` SQL blocking), `READ UNCOMMITTED` `736.8 ± 61.7` tx/s (disqualified by `10/10` same-copy dirty reads), `REPEATABLE READ` `731.8 ± 51.8` tx/s (`5/5` older-replica snapshots), `SERIALIZABLE` `728.6 ± 50.5` tx/s (`1,107 ms` SQL blocking / `1,004–1,006 ms` replication holdback). Final system-wide isolation selection remains deferred to `#24`.
> - **Live App HTTP Concurrency (`validation/concurrency/case2_http_cloud.md`):** `24/24` scenarios (`12` update + `12` delete; `12` `central -> fragment` + `12` `fragment -> central`) verified concurrent HTTP overlap, `meta.writeNode` direction, and 3-app convergence across the live `central`, `odd`, and `even` apps.
> - **Post-Run Integrity:** `verify-cloud-nodes.js` verified `20,000 / 10,000 / 10,000` canonical rows (`0` overlaps, `20,000/20,000` byte-exact), `0` leftover `MCO2-TEST-%` fixtures, `0` `RecoveryLog` rows across all 3 VMs, monotonic `OrderIdAllocator` (`nextId=20643`), and live `/health` across all 3 apps ready for `#22`.
