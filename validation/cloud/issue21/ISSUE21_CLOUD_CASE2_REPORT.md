# Issue #21 — Case 2 CCS Cloud Concurrency & Throughput Validation Report

- **Issue:** `Leznerr/road-runner-oltp#21` (`MCO2-10 [DEV][P0] Run Case 2 cloud tests (read/write) and throughput`)
- **Owner:** Max Chavez (`@mbchavez27`)
- **Rubric Alignment:** R03, R08, R09, R11 (`MCO2_EXEMPLARY_RUBRIC.md`)
- **Deployed Production App Commit (3 CCS Cloud VMs):** `b1ad49b` (untouched during and after execution)
- **Validated SQL & HTTP Run Commit Baseline:** `e7f0c03` (`origin/main`) + PR `#48` initial harness (`892db11`)
- **Remediated Benchmark & Verification Harness Commit:** `c1045d5` (`c1045d5304d655786fa37788727597dfa24921ca`, `0` changes to `src/`)

---

## 1. Executive Summary & Closure-Readiness Verdict

All five acceptance criteria of Issue `#21` and all five final PR `#48` remediation findings are **satisfied** against the live 3-node CCS Cloud deployment (`stadvdb-s01-02-server0`, `server1`, `server2`) using real Role C post-commit synchronous peer propagation and Role D recovery management:

- **Preserved Case 2 SQL Matrix ([case2_cloud.json](../../concurrency/case2_cloud.json) / [case2_cloud.md](../../concurrency/case2_cloud.md)):** **120/120 valid trials** preserved untouched (`60 update` across `P1`–`P3` + `60 delete` across `P1-DEL`–`P3-DEL`, `5` repetitions × `4` isolation levels, `60` odd + `60` even `orderId`s), strictly overlapping (`1.98–307.02 ms`), verified via distinct MySQL server `CONNECTION_ID()` values, exact `SET TRANSACTION ISOLATION LEVEL` execution on writers, `@@transaction_isolation` confirmation on pinned readers, `120/120` post-commit synchronous propagation (`applied`), `120/120` post-trial convergence, and `120/120` zero-misplacement checks.
- **Remediated Mixed Read/Write Throughput Benchmarks (`c1045d5`):** **20/20 rotated 30-second benchmarks** rerun under identical parameters (`8` workers, `20` parity-balanced fixtures per run = `200` odd + `200` even total, `70%` reads / `30%` coordinator updates, seeded PRNG `--seed 20261206`, rotated isolation order across rounds `1–5`). Across **437,673** attempted operations (`306,812` attempted reads + `130,861` confirmed writes), **all `130,861/130,861` commits and propagations were tracked via `SignalingReplicator` events (`committedSignals = 130,861`, `replicatedSignals = 130,861`, `fallbackCommits = 0`, `listenerCount = 0` post-run)**, with `0` unconfirmed propagation writes, `0` failed transactions, `0` stale/aborted/unknown read leaks, and `0` divergent/missing/misplaced/value-mismatch rows against actual committed mutation order. All `3,640` uncommitted/pre-commit read observations (`2,427` under `READ UNCOMMITTED`, `48` under `READ COMMITTED`, `49` under `REPEATABLE READ`, `1,116` under `SERIALIZABLE`) were excluded from `confirmedConsistentTps` and classified separately.
- **Preserved Prior Benchmark Batch:** The original `20`-run benchmark batch (`440,913` ops) remains preserved verbatim inside `case2_cloud.json` under `preservedBenchmarks`, alongside a quantitative comparison and root-cause explanation in Section 4.
- **Preserved Live Deployed-App HTTP Verification ([case2_http_cloud.json](../../concurrency/case2_http_cloud.json) / [case2_http_cloud.md](../../concurrency/case2_http_cloud.md)):** **24/24 passed scenarios** (`12 update` + `12 delete`, `12 central -> fragment` + `12 fragment -> central`, `12` odd + `12` even) preserved untouched across live `/health`-verified `b1ad49b` Express app instances (`central`, `odd`, `even`).
- **Cluster Integrity & Isolation Deferral:** Post-run verification (`post_run_verify.txt`, `post_run_sql_recovery_check.txt`) confirmed `20,000` / `10,000` / `10,000` canonical `Orders` rows (`0` overlaps, `20,000/20,000` byte-exact match), `0` leftover `MCO2-TEST-%` fixtures, `0` `RecoveryLog` entries across all three VMs, monotonic `OrderIdAllocator` (`nextId=21043`), and live `:3001..:3003` app health. **Final system-wide isolation-level selection remains explicitly deferred to Issue `#24`.**

**Closure-readiness verdict:** **READY FOR PEER REVIEW, TEAMMATE ACCEPTANCE, AND MERGE** (keep Issue `#21` open until `@mbchavez27`, teammate reviewer, and merge complete).

---

## 2. Provenance, Propagation Semantics, and Measurement Model

| Item | Observed Value |
|---|---|
| Deployed CCS Cloud App Commit (`server0`, `server1`, `server2`) | `b1ad49b` (`/opt/road-runner-oltp` unchanged before, during, and after validation) |
| Remediated Harness Revision | `c1045d5` (`c1045d5304d655786fa37788727597dfa24921ca`) |
| Production `src/` Changes | **None** (`0` files under `src/` modified) |
| MySQL Versions | `central 8.0.46-0ubuntu0.24.04.5`, `odd 8.0.46-0ubuntu0.24.04.5`, `even 8.0.46-0ubuntu0.24.04.5` |
| Cloud Runner Isolation | Temporary copy `/tmp/rr-c2-runner` on `server0` with temporary `/tmp/rr-c2-runner.env` (`NODE_ENV=development`, `DB_POOL_LIMIT=10`), executed via `runuser -u roadrunner`, securely removed immediately after artifact collection |
| Replication Semantics | Role C post-commit synchronous propagation: source transaction commits locally first, then synchronous peer propagation is attempted under the held global locks before returning the normal response. **It is not atomic eager replication across both databases** (`pending`/`failed` propagation leaves the local commit standing and delegates catch-up to Role D `RecoveryLog`). |

### Visibility Guarantees & Limitations (`bench.js` / `VISIBILITY_MODEL`)
- **Commit-before-admit guarantee:** Candidate write values (`candidateRider`) are **never** inserted into readable validity sets before the corresponding transaction commits. Each order tracks a strictly ordered per-order commit ledger updated by `SignalingReplicator` (`committed`, `replicated`, `replicationFailed`) with fallback capture for queued-pending or mock runs.
- **No-op, failure, and stale rejection:** No-op writes (`beforeRider === afterRider`) append cleanly and match `action: 'already-applied'`. Reads returning a value matching a failed/aborted write (`UNCOMMITTED_OR_ABORTED_READ`), an unknown value (`INVALID_READ_VALUE`), or a value strictly superseded on the target copy before `tReadStart` (`STALE_READ`) are rejected from `confirmedConsistentTps` and fail consistency.
- **Measurement boundary limitation:** The benchmark subscribes at the Node coordinator / `SignalingReplicator` boundary without altering production `src/` SQL code. Consequently, a read on the write node can overlap the sub-millisecond window between InnoDB completing `COMMIT` inside MySQL and Node receiving `COMMIT OK` and emitting `committed` (especially when `SERIALIZABLE` shared-lock readers unblock inside InnoDB immediately upon writer commit). Reads completing before the `committed` signal (`uncommittedOrPreCommitReads`) and dirty reads under `READ UNCOMMITTED` are both excluded from `confirmedConsistentTps` and classified separately under `ambiguousObservations`. Concurrent cross-copy reads starting while post-commit propagation is still in flight are tracked separately as `replicaLagReads` (rejected if propagation failed: `staleBehindFailedReplicationReads`).

### Remediations Implemented (`c1045d5`)
1. **`scripts/concurrency/replicator.js`**: Exposed `on`, `off`, `once`, `removeListener`, `listenerCount` on `createSignalingReplicator` and emitted `replicationFailed` whenever `divergedColumns.length > 0` even without a thrown exception.
2. **`scripts/concurrency/bench.js`**: Replaced pre-commit `validRidersById` with the per-order commit ledger (`recordLedgerEntry`, `isSupersededBeforeReadStart`, `deferredUncommittedReads` post-drain reconciliation), wrapped signal listeners in `try / finally`, tracked `noopCommits` / `fallbackCommits`, and validated post-run copies strictly against committed mutation ordering (`expectedCommittedEntry` & `expectedReplicatedEntry`).
3. **`scripts/concurrency/run.js` & `scripts/concurrency/report.js`**: Separated `harnessCommit` (`c1045d5`) from `deployedAppCommit` (`b1ad49b`), added `--bench-only` + `--preserve-case-runs` (`preservedBenchmarks` archival), removed `"statistically tied"` / statistical-equivalence wording in `selectionSentence`, and corrected propagation terminology in reports.
4. **`tests/concurrency.report.test.js`**: Strengthened unit regression coverage (`189/189` unit tests + `25/25` live Docker MySQL integration tests + live Docker 1s bench smoke verification).

---

## 3. Preserved Case 2 SQL Concurrency Results (120 Cloud Trials)

Preserved untouched from initial validated Case 2 run (`e7f0c03` + `892db11` harness against `b1ad49b` cluster):
- Raw output log: [case2_cloud_sql_raw.txt](case2_cloud_sql_raw.txt)
- Full artifact JSON/MD: [case2_cloud.json](../../concurrency/case2_cloud.json) and [case2_cloud.md](../../concurrency/case2_cloud.md)
- Independent SQL Audit ([case2_independent_audit.json](case2_independent_audit.json)): `120/120` valid trials (`60` update `P1..P3` + `60` delete `P1-DEL..P3-DEL`; `60` odd + `60` even `orderId`s), strictly overlapping (`1.98–307.02 ms`), distinct server `CONNECTION_ID()` per concurrent session, `120/120` writer isolation SQL confirmed & replication `applied`, `120/120` converged with `0` wrong-fragment rows.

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

---

## 4. Remediated Mixed Workload Benchmarks & Comparison with Preserved Original Runs

Command executed on `server0` (`harnessCommit: c1045d5`, `deployedAppCommit: b1ad49b`):
```bash
APP_ENV_FILE=/tmp/rr-c2-runner.env node /tmp/rr-c2-runner/scripts/concurrency/run.js \
  --case 2 --level all --repeat 5 --bench --bench-only \
  --preserve-case-runs /tmp/rr-c2-runner/prior_case2_cloud.json \
  --harness-commit c1045d5304d655786fa37788727597dfa24921ca \
  --app-commit b1ad49b --duration 30 --workers 8 --hot-rows 20 \
  --seed 20261206 --target cloud --allow-remote
```
- Raw output log: [case2_bench_rerun_raw.txt](case2_bench_rerun_raw.txt)
- Workload: `8` concurrent workers × `30 s` × `20` parity-balanced fixture orders (`70%` read, `30%` coordinator update, seeded PRNG), rotated across `5` rounds (`RU->RC->RR->SER`, `RC->RR->SER->RU`, `RR->SER->RU->RC`, `SER->RU->RC->RR`, `RU->RC->RR->SER`).

### Remediated Results by Isolation Level (`20` runs, `437,673` attempted ops)

| Level | Confirmed tx/s (`mean ± sd`) | Local Commit tx/s (`mean ± sd`) | Confirmed Reads / Confirmed Writes | Ambiguous: Pre-Commit / Stale / Replica-Lag | `p50` / `p95` (ms) | Write `p95` (ms) | Waits >100 ms / Timeouts / Retries | Integrity Issues | Consistent |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `READ UNCOMMITTED` | `714.5 ± 51.4` | `714.5 ± 51.4` | `74,381 / 32,910` | `2,427 / 0 / 532` | `1.73±0.04 / 39.00±1.44` | `86.49 ± 17.96` | `100 / 0 / 0` | `0` | **no** (`dirty read observed`) |
| `READ COMMITTED` | `728.4 ± 48.7` | `728.4 ± 48.7` | `76,789 / 32,635` | `48 / 0 / 1,925` | `1.66±0.04 / 38.99±1.25` | `88.62 ± 16.76` | `113 / 0 / 0` | `0` | **yes** |
| `REPEATABLE READ` | `727.7 ± 55.7` | `727.7 ± 55.7` | `76,498 / 32,748` | `49 / 0 / 1,891` | `1.67±0.05 / 38.86±1.38` | `90.07 ± 15.92` | `132 / 0 / 0` | `0` | **yes** |
| `SERIALIZABLE` | `719.7 ± 51.3` | `719.7 ± 51.3` | `75,504 / 32,568` | `1,116 / 0 / 200` | `1.75±0.04 / 38.60±2.27` | `88.38 ± 13.97` | `95 / 0 / 0` | `0` | **yes** (`1107 ms` SQL blocking) |
| **Combined Totals** | — | — | **`303,172 / 130,861`** | **`3,640 / 0 / 4,548`** | — | — | **`440 / 0 / 0`** | **`0`** | `committed=replicated=130,861` (`fallback=0`) |

### Comparison Against Preserved Original Benchmark Batch (`preservedBenchmarks[0]`) & Difference Explanation

| Level | Original Mean ± SD (`tx/s`, pre-fix) | Remediated Mean ± SD (`tx/s`, `c1045d5`) | Delta (`tx/s`) | Excluded `preCommit` Reads | Measured Drivers of Difference |
|---|---:|---:|---:|---:|---|
| `READ UNCOMMITTED` | `736.8 ± 61.7` | `714.5 ± 51.4` | **`-22.3`** | `2,427` | Under `READ UNCOMMITTED`, InnoDB exposes uncommitted writes (`dirty reads`) to concurrent readers. The prior bug pre-registered `candidateRider` in `validRidersById` before commit, letting `2,427` uncommitted dirty reads (~`16.2 tx/s` across `150 s`) inflate confirmed throughput. Excluding them places `READ UNCOMMITTED` below `READ COMMITTED` and `REPEATABLE READ`. |
| `READ COMMITTED` | `738.6 ± 53.1` | `728.4 ± 48.7` | `-10.2` | `48` | Only `48` out of `76,837` reads (~`0.06%`, `0.3 tx/s`) landed in the sub-ms window between MySQL InnoDB `COMMIT` and client receipt of `committed`; the remaining ~`10 tx/s` delta reflects normal run-to-run cloud VM contention variance. |
| `REPEATABLE READ` | `731.8 ± 51.8` | `727.7 ± 55.7` | `-4.0` | `49` | `49` sub-ms `COMMIT OK` boundary reads (`0.3 tx/s`) excluded plus minor run-to-run variance. Notice `1,925` (`RC`) and `1,891` (`RR`) reads hit a peer copy during in-flight post-commit propagation (`replicaLagReads`), confirming replication happens post-commit rather than atomically. |
| `SERIALIZABLE` | `728.6 ± 50.5` | `719.7 ± 51.3` | `-8.9` | `1,116` | Under `SERIALIZABLE`, readers acquire shared S-locks and block behind a writer's X-lock inside MySQL. At `COMMIT`, InnoDB wakes blocked readers on the server thread microseconds before returning the writer's `COMMIT OK` packet to Node, producing `1,116` (`~7.4 tx/s`) pre-signal wakeup reads excluded from confirmed TPS under the strict coordinator visibility boundary. Also `replicaLagReads` dropped to `200` because S-locks stall replication until readers finish. |

- **Heuristics & Statistical Caution:** On this 5-round Case 2 sample, mean confirmed throughputs for `READ COMMITTED` (`728.4 ± 48.7`), `REPEATABLE READ` (`727.7 ± 55.7`), and `SERIALIZABLE` (`719.7 ± 51.3`) sit close together and fall within one combined standard deviation of `728.4` (`SD ≈ 49–56 tx/s` driven largely by shared round-1-to-round-5 time drift from ~`785` to ~`658 tx/s` — see raw rounds in [case2_bench_rerun_raw.txt](case2_bench_rerun_raw.txt)). Overlapping standard deviations do **not** establish statistical equivalence; rather, the single-case heuristic prefers `READ COMMITTED` (`0 ms` SQL blocking vs `1,107 ms` for `SERIALIZABLE`, without intra-tx `REPEATABLE READ` snapshot pinning). **Final isolation selection belongs strictly to Issue `#24` across Cases 1, 2, and 3.**

---

## 5. Preserved Live Deployed-App HTTP Verification (`case2_http_cloud`)

Preserved untouched from verified live-app run:
- Raw output: [case2_http_cloud_raw.txt](case2_http_cloud_raw.txt)
- Artifacts: [case2_http_cloud.json](../../concurrency/case2_http_cloud.json) and [case2_http_cloud.md](../../concurrency/case2_http_cloud.md)
- Result: **24/24 scenarios passed** (`12` update + `12` delete; `12` `central -> fragment` + `12` `fragment -> central`; `12` odd + `12` even), `24/24` writer directions confirmed via `meta.writeNode`, `24/24` synchronous post-commit propagation (`applied`), `24/24` valid concurrent reader HTTP responses (`0` 5xx/torn rows), `24/24` 3-app post-write convergence (`central`, `odd`, `even`), `0` leftover fixtures.

---

## 6. Post-Run Cluster Integrity & Regression Verification

- **Focused Local Verification (`c1045d5`):**
  - `npm test`: `189/189` unit tests passed (including new `SignalingReplicator` event/failure/no-op tests, uncommitted/aborted/stale read rejection & listener cleanup tests, and `--bench-only` preservation tests).
  - `npm run test:integration`: `25/25` live Docker MySQL integration tests passed.
  - Live Docker 1s `bench.js` smoke test: confirmed `committedSignals === replicatedSignals === 71`, `fallbackCommits: 0`, `uncommittedOrPreCommitReads: 1`, `replicaLagReads: 11`, `staleReads: 0`, `listenerCount === 0`.
- **Post-Rerun Cloud Integrity (`post_run_verify.txt`, `post_run_sql_recovery_check.txt`):**
  - `/tmp/rr-c2-runner` and `/tmp/rr-c2-runner.env` removed from `server0`; `/opt/road-runner-oltp` verified untouched at `b1ad49b`.
  - `verify-cloud-nodes.js --allow-remote --check-migrations`: `central` = `20,000`, `odd` = `10,000`, `even` = `10,000`, `0` overlapping IDs, `20,000/20,000` byte-exact (`ALL_THREE_NODES_VERIFIED`), `OrderIdAllocator=PRESENT(nextId=21043)`.
  - `0` leftover `MCO2-TEST-%` fixtures and `0` `RecoveryLog` entries on all three VMs; `:3001..:3003` `/health` returning HTTP `200` `healthy`.

---

## 7. Issue #21 Acceptance Matrix & Final Verdict

| # | Requirement / Remediation | Status | Evidence |
|---|---|---|---|
| 1 | Candidate write values never pre-admitted before commit; attempted/uncommitted/failed/stale reads rejected from confirmed TPS; visibility guarantees & limitations documented; ambiguous observations classified separately | **PASS** | `scripts/concurrency/bench.js` (`VISIBILITY_MODEL`, `ambiguousObservations`), `2,427` RU dirty & `1,116` SER pre-signal reads excluded in [case2_cloud.md](../../concurrency/case2_cloud.md) |
| 2 | `createSignalingReplicator` exposes `on`/`off`/`once`/`removeListener`/`listenerCount`; no-op writes, failed propagation, listener cleanup & commit-ordered final expected values tested & verified | **PASS** | `scripts/concurrency/replicator.js`, `tests/concurrency.report.test.js` (`189/189`), `committed=replicated=130,861`, `fallback=0` on CCS Cloud |
| 3 | Strengthened regression coverage; exact harness revision (`c1045d5`) recorded separately from deployed app commit (`b1ad49b`) | **PASS** | [tests/concurrency.report.test.js](../../../tests/concurrency.report.test.js), [case2_cloud.json](../../concurrency/case2_cloud.json) `environment.harnessCommit` vs `deployedAppCommit` |
| 4 | Affected benchmark experiments rerun across all 4 isolation levels under identical workload; original 120 SQL runs, 24 HTTP runs, and prior 20 benchmarks preserved and differences explained | **PASS** | `case2_cloud.json` (`runs`: `120`, `preservedBenchmarks`: `1`, current `benchmarks`: `20`), [case2_independent_audit.json](case2_independent_audit.json), Section 4 |
| 5 | Accurate post-commit replication terminology & no claim of statistical equivalence from overlapping SDs | **PASS** | `scripts/concurrency/report.js`, [case2_cloud.md](../../concurrency/case2_cloud.md), Section 2 & Section 4 |

**Final Verdict:** PR `#48` remediation is **COMPLETE AND VERIFIED**. Case 2 evidence is ready for `@mbchavez27`'s Issue `#21` review, teammate sign-off, PR `#48` merge, and downstream handoff to `#26` (Jose) and `#24` (final isolation decision).
