# Issue #22 — Case 3 CCS Cloud Write/Write Validation Report

- **Issue:** `Leznerr/road-runner-oltp#22` (`MCO2-11 [DEV][P0] Run Case 3 cloud tests (write/write)`)
- **Owner:** Sunny (`@pandesaal`)
- **Rubric Alignment:** R02, R03, R09, R11 (`MCO2_EXEMPLARY_RUBRIC.md`)
- **Deployed Production App Commit (3 CCS Cloud VMs):** `b1ad49b` (untouched before, during, and after validation)
- **Original Reviewed Baseline Evidence Commit:** `574e199` / `2093040` (rescored cleanly at `433aeca` / `7888a57`)
- **Targeted Supplemental Retest & Postcheck Harness Commit:** `756dede2ccdc004095e6199e45b3d90d7c3aa512` (PR `#49` merged on `main`)

---

## 1. Executive Summary & Closure-Readiness Verdict

All four acceptance criteria of Issue `#22` and rubric criteria `R02`, `R03`, `R09`, and `R11` are **satisfied** by combining the preserved original Case 3 CCS Cloud experiments (`120` coordinated SQL trials, `72` uncoordinated controls, `12` HTTP trials, all rescored cleanly under strict PR `#49` rules) with the supplemental five-field targeted SQL (`40/40`) and HTTP (`12/12`) retests executed against the live `b1ad49b` three-node cluster using temporary runner `/tmp/rr-c3-runner` (`756dede`):

- **Coordinated SQL Concurrency (Preserved + Retest = `160/160` passing):**
  - Preserved original batch ([case3_cloud.json](../../concurrency/case3_cloud.json), [case3_cloud_rescored.json](../../concurrency/case3_cloud_rescored.json)): `120/120` coordinated trials (`96/96` cross-node = `72` both-committed + `24` expected `NOT_FOUND` rejections + `24/24` same-node `P3` control) across all `4` isolation levels, `0` verdicts changed on rescoring, `192/192` independent verification checks passing ([case3_cloud_verify.md](../../concurrency/case3_cloud_verify.md)).
  - Supplemental five-field SQL retest ([case3_cloud_retest.json](../../concurrency/case3_cloud_retest.json)): `40/40` passing trials (`32/32` cross-node = `24` both-committed + `8` expected rejections, `8/8` same-node `P3`, across all `4` isolation levels × `5` placements × both `odd` & `even` fragments), `40/40` independently verified on all five `Orders` fields (`id`, `orderNumber`, `userId`, `deliveryDate`, `deliveryRiderId`) or absence ([case3_cloud_retest_verify.md](../../concurrency/case3_cloud_retest_verify.md)).
- **Uncoordinated Local-Transaction Control (`72` preserved trials):** Cross-copy `P1`/`P2` (`48/48`) lost updates and diverged (`central +1` vs `fragment +10`); same-copy `P3` lost updates under `RU`/`RC`/`RR` (`18/18`) and hit `ER_LOCK_DEADLOCK` under `SERIALIZABLE` (`6/6`). Methodology differences vs. coordinated runs are documented in Section 4 and [CLOUD_RUNS.md](../../../docs/CLOUD_RUNS.md).
- **Live Deployed-App HTTP Concurrency (Preserved `12/12` + Five-Field Retest `12/12` = `24/24` passing; `17` cross-node both-committed + `7` expected `NOT_FOUND` rejections):**
  - Preserved original HTTP batch ([case3_cloud_http.md](../../concurrency/case3_cloud_http.md)): `12/12` trials passing (`7` cross-node both-committed + `5` expected `NOT_FOUND` rejections across `4 DU` + `H2-UD-even`); replication wording clarified cleanly without altering any recorded trial results.
  - Supplemental HTTP retest ([case3_cloud_http_retest.md](../../concurrency/case3_cloud_http_retest.md)): `12/12` trials (`10` cross-node both-committed + `2` expected `NOT_FOUND` rejections across `central`, `odd`, `even` `b1ad49b` apps at `READ COMMITTED`), `12/12` independently verified on all five fields ([case3_cloud_http_retest_verify.md](../../concurrency/case3_cloud_http_retest_verify.md)), `0` leftover fixtures.
- **Final Cluster Integrity & App Health ([case3_cloud_postcheck.md](../../concurrency/case3_cloud_postcheck.md)):** `10/10` post-cleanup checks passed and `verify:cloud` confirmed `ALL_THREE_NODES_VERIFIED`: `central` = `20,000` rows, `odd` = `10,000` rows (`checksum 2036143353` matching `central` odd), `even` = `10,000` rows (`checksum 2896506645` matching `central` even), `20,000/20,000` byte-exact, `0` misplaced rows, `0` leftover `MCO2-TEST-%` fixtures, `OrderIdAllocator nextId=21375`, `0` unsettled/unresolved `RecoveryLog` entries, and all three deployed `/health` apps healthy.

**Closure-readiness verdict:** **READY FOR SUNNY'S ACCEPTANCE, TEAMMATE REVIEW, AND MERGE** (keep Issue `#22` open until Sunny verifies and the follow-up PR merges).

---

## 2. Provenance, Regression Baseline, and Runner Isolation

| Component / Check | Observed Provenance & Result |
|---|---|
| `main` Baseline Synced | `756dede2ccdc004095e6199e45b3d90d7c3aa512` (PR `#49` merged cleanly onto local `main`) |
| Production CCS Cloud Deployment (`server0..2`) | `/opt/road-runner-oltp` untouched at `b1ad49b`; `0` changes to `src/` |
| Regression Suites at `756dede` | `npm test`: **`204/204` pass** (`tests/concurrency.case3.test.js`, `tests/concurrency.report.test.js`, unit suites); `npm run test:integration`: **`25/25` pass** (local Docker MySQL 8.0.46) |
| Cloud Runner Isolation | Temporary `/tmp/rr-c3-runner` (`756dede` `scripts/concurrency/*` & `package.json`) + `/tmp/rr-c3-runner.env` (`NODE_ENV=development`, `DB_POOL_LIMIT=10`) under `runuser -u roadrunner`, securely deleted afterward |
| Provenance Transparency Note | `case3_cloud_retest.{json,md}` and `case3_cloud_http_retest.{json,md}` record `harnessCommit=756dede` and `deployedAppCommit=b1ad49b`. `case3_cloud_http_retest_verify.md` prints `from commit undefined` because `verify.js` looks up `gitCommit` rather than `harnessCommit`. `case3_cloud_postcheck.{json,md}` prints `Harness commit b1ad49b` because `postcheck.js` read `git rev-parse --short HEAD` from `/tmp/rr-c3-runner`'s `.git` metadata cloned from `/opt/road-runner-oltp`, while executing the `756dede` `postcheck.js` script bytes. |

---

## 3. Preserved Baseline + Targeted Five-Field Retests

### A. Coordinated SQL Write/Write Matrix & Controls (`160` coordinated + `72` uncoordinated total)

| Experiment Batch | Harness / App Commit | Coordinated Cross-Node (`P1,P2,P4,P5`) | Coordinated Same-Node (`P3`) | Uncoordinated Control (`--baseline`) | Independent Verify | Artifacts |
|---|---|---:|---:|---:|---:|---|
| Original Batch (`--repeat 3`, preserved) | `574e199` / `b1ad49b` | `96/96` (`72` both-commit + `24` rejection) | `24/24` | `72` (`48/48` cross-copy lost & diverged; `18/18` same-copy lost RU/RC/RR; `6/6` SER deadlock) | `192/192` (`case3_cloud_verify.md`) | [case3_cloud.json](../../concurrency/case3_cloud.json), [case3_cloud_rescored.md](../../concurrency/case3_cloud_rescored.md) |
| Five-Field Supplemental Retest (`--repeat 1`, `runTag mxbrwj3z-ulg`) | `756dede` / `b1ad49b` | `32/32` (`24` both-commit + `8` rejection; `16` odd + `16` even) | `8/8` (`4` odd + `4` even) | — | **`40/40` all five fields verified** (`Removed 48 fixture rows`) | [case3_cloud_retest.md](../../concurrency/case3_cloud_retest.md), [case3_cloud_retest_verify.md](../../concurrency/case3_cloud_retest_verify.md) |

Raw logs: [case3_retest_raw.txt](case3_retest_raw.txt), [case3_retest_verify_raw.txt](case3_retest_verify_raw.txt), [case3_independent_audit.json](case3_independent_audit.json).

### B. Deployed-App HTTP Write/Write Trials (`24/24` combined)

| Batch | App Commit / Isolation | Cross-Node Both-Committed | Expected `NOT_FOUND` Rejections | Verify & Cleanup | Artifacts |
|---|---|---:|---:|---:|---|
| Original HTTP (`runTag mxbnrggt-u2b`, preserved) | `b1ad49b` / `READ COMMITTED` | `7/7` (`odd`+`even`, `H1`+`H2`) | `5/5` (`4 DU` + `H2-UD-even`) | `12/12` (`case3_cloud_http_verify.md`) | [case3_cloud_http.md](../../concurrency/case3_cloud_http.md) (replication prose clarified cleanly) |
| Supplemental Five-Field HTTP (`756dede`, `runTag mxbrx9no-f5s`) | `756dede` / `b1ad49b` (`READ COMMITTED`) | `10/10` (`odd`+`even`, `H1`+`H2`) | `2/2` (`H1-UD-odd`, `H2-UD-even`) | **`12/12` five fields verified** (`Removed 8 fixture rows`) | [case3_cloud_http_retest.md](../../concurrency/case3_cloud_http_retest.md), [case3_cloud_http_retest_verify.md](../../concurrency/case3_cloud_http_retest_verify.md) |
| **Combined HTTP Total (`24/24` passing)** | **`READ COMMITTED`** | **`17/17`** | **`7/7`** | **`24/24`** | [case3_independent_audit.json](case3_independent_audit.json) |

Raw logs: [case3_http_retest_raw.txt](case3_http_retest_raw.txt), [case3_http_retest_verify_raw.txt](case3_http_retest_verify_raw.txt).

---

## 4. Replication Terminology & Coordinated vs. Uncoordinated Limitations

- **Replication Terminology Clarification:** Consistent with `src/transactions/index.js`, coordinated writes commit locally on the write node first and then attempt synchronous peer propagation under the held `rr:*` global locks before returning the normal response; **propagation is not atomic across both databases** (`pending`/`failed` propagation preserves the local commit and logs catch-up to Role D `RecoveryLog`). Preserved [case3_cloud_http.md](../../concurrency/case3_cloud_http.md) line 4 was corrected from `"eager replication"` to this exact terminology with all `12` trial results preserved verbatim.
- **Coordinated vs. Uncoordinated (`--baseline`) Comparison Limitations (also recorded in [CLOUD_RUNS.md](../../../docs/CLOUD_RUNS.md)):**
  1. Cross-copy baseline placements (`P1`, `P2`) omit Role C replication deliberately (both copies diverge `+1` vs `+10`), demonstrating cross-site coordination failure rather than production failure under replication.
  2. `--baseline` tests only `update/update` (`+1` / `+10`) rather than `update/delete` or `delete/update`.
  3. Baseline transactions hold plain InnoDB row/snapshot locks across a `300 ms` hold window (`SER` `P3` deadlocks `ER_LOCK_DEADLOCK`), whereas coordinated transactions serialize cleanly on user-level `GET_LOCK` (`rr:*`) *before* acquiring local InnoDB row locks (~`311–318 ms` wait on W2 cleanly). Baseline therefore isolates local DBMS isolation limits rather than serving as a like-for-like performance benchmark.

---

## 5. Final Cloud Integrity & App Health Checks

- [case3_cloud_postcheck.md](../../concurrency/case3_cloud_postcheck.md) ([case3_postcheck_raw.txt](case3_postcheck_raw.txt)): **`10/10` passed** (`central 20000`, `odd 10000` checksum `2036143353`, `even 10000` checksum `2896506645`, `0` wrong-parity rows, `0` leftover fixtures across all three nodes, `OrderIdAllocator nextId=21375 > maxId=20000`, `RecoveryLog` `0 unsettled / 0 unresolved conflicts`, and all 3 `/health` apps `central`, `odd`, `even` returning `healthy`).
- `npm run verify:cloud -- --allow-remote --check-migrations` ([case3_verify_cloud_raw.txt](case3_verify_cloud_raw.txt)): `REQUIRED_MIGRATIONS_PRESENT`, `ALL_THREE_NODES_VERIFIED`, `20,000/20,000` byte-exact cross-instance reconstruction.

---

## 6. Acceptance Criteria & Rubric Alignment Matrix

| Criterion | Status | Supporting Evidence |
|---|---|---|
| **#22 AC1:** Overlapping writes across ≥2 cloud nodes; `update/update`, `update/delete`, `delete/update`, both directions, both fragment parities | **PASS** | `96` preserved + `32` retest = `128/128` cross-node SQL trials (`64` odd, `64` even; `central→fragment` & `fragment→central`) |
| **#22 AC2:** All 4 levels × ≥3 valid cross-node reps (`12` min); separate same-node (`P3`) & uncoordinated controls; expected serial & existence checks | **PASS** | `32/32` cross-node trials per level (`24` both-commit + `8` expected `NOT_FOUND` rejection each); `32/32` same-node `P3`; `72` separate `--baseline` controls |
| **#22 AC3:** Representative simultaneous writes through separate deployed apps; verify write origins, global order, commits/aborts, propagation | **PASS** | `12/12` preserved + `12/12` five-field retest = `24/24` HTTP trials across live `central`, `odd`, `even` apps (`17` cross-node both-committed + `7` expected `NOT_FOUND` rejections) |
| **#22 AC4:** Independent five-field verification of final rows/existence and wrong-fragment absence; save scripts, inputs, real isolation, timestamps, commits; handoff to `#24` & `#26` | **PASS** | `40/40` SQL (`case3_cloud_retest_verify.md`) + `12/12` HTTP (`case3_cloud_http_retest_verify.md`) verified on all 5 fields; `10/10` `postcheck` + `verify:cloud` clean |
| **Rubric R02 / R03:** No lost updates under distributed 2PL; strict fragment isolation & byte-exact parity | **PASS** | `160/160` coordinated SQL + `24/24` HTTP serialized without lost updates; checksum parity exact (`2036143353` & `2896506645`) |
| **Rubric R09 / R11:** Genuine 3-VM cloud execution with Role C replication; all original & retest artifacts preserved accurately | **PASS** | Executed against live CCS Cloud `b1ad49b`; originals + rescored + retests + raw logs + provenance gaps all preserved transparently |

---

## 7. Evidence Handoff (`#24` Maxy & `#26` Jose)

- **For Maxy (`#24` — Final Isolation Selection):** Case 3 establishes **all four isolation levels (`RU`, `RC`, `RR`, `SER`) achieve `100%` cross-node and same-node serialization (`160/160` pass, `0` lost updates, W2 lock wait ~`311–318 ms`)** because the global `rr:*` `GET_LOCK` queue serializes conflicting writers *before* local MySQL writes execute. By contrast, uncoordinated local transactions suffer cross-copy lost updates/divergence (`48/48`) and same-copy `RU`/`RC`/`RR` lost updates (`18/18`), proving correctness comes from 2PL global locking + post-commit synchronous propagation rather than transaction isolation strength. Combined with Cases 1 (`#20`) and 2 (`#21`, where `SERIALIZABLE` adds `1,107 ms` blocking and `READ UNCOMMITTED` exposes dirty reads), Case 3 introduces no Case 3 throughput or serialization veto against **`READ COMMITTED`** (still for `#24` to ratify formally across Cases 1–3).
- **For Jose (`#26` — Presentation):** Key proof points ready in [case3_cloud_retest.md](../../concurrency/case3_cloud_retest.md), [case3_cloud_rescored.md](../../concurrency/case3_cloud_rescored.md), and [case3_cloud_http_retest.md](../../concurrency/case3_cloud_http_retest.md): (a) global lock serializes concurrent odd/even writes & deletes across VMs (`central ↔ odd/even`) including cross-copy delete-before-update returning `NOT_FOUND`, and (b) clear coordinated vs. uncoordinated contrast (`0/160` lost updates vs. `48/48` cross-copy lost updates & divergence without coordinator).
