> **[SUPERSEDED HISTORICAL RECORD]** Preserved as the `2026-12-04` validation snapshot (`48c1932` -> `b5b86f6`). Superseded on `main` @ `5347fec` by [ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md](ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md).

# MCO2-07 (Issue #18) — Integrated Local Application Validation Report

- **Repository:** `https://github.com/Leznerr/road-runner-oltp`
- **Validated `main` History:** `48c193279c987f23259c6189252cd281fbabd7dd` -> merged latest `origin/main` **`b5b86f6b9b4dd32ff0f40c5af9f4dbeef4b3099d`** (PR #34 `feat/select-all-orders`)
- **Validation Branch:** `test/mco2-integrated-validation`
- **Runtime Environment:** Node.js `v24.16.0`, npm `11.13.0`, Docker `28.4.0`, MySQL `8.0.46` (`InnoDB`, `utf8mb4_0900_ai_ci`)
- **Final Verdict for Issue #18:** **BLOCKED** (local integrated validation, PR #34 sync, 3-node Orders UI verification, and harness recovery wiring completed cleanly, but Issue #18 must remain `OPEN` until mandatory prerequisite tickets `#14–#17` and `#28` + UI recovery/partial-read gaps are closed and peer-reviewed).

---

## 1. Correction of Earlier Harness Diagnosis
An earlier draft report incorrectly claimed `src/replication/index.js` was still returning `status: 'provisional'`. Direct inspection of commit `48c193279c987f23259c6189252cd281fbabd7dd` confirms:
1. `src/replication/index.js` exports `createReplicationManager` returning **`status: 'active'`** (Role C's real idempotent column-delta replication manager).
2. `scripts/concurrency/run.js` falls back to `createStandInReplicator` only when `roleC.status === 'provisional'`, so **Role C's real replication module was already active at `48c1932`**.
3. The prior committed `validation/concurrency/case1_local.json` and `case2_local.json` logs were historical artifacts from commit `f08ffdf` (`"replication": "test stand-in (Role C replication not yet integrated)"`), whereas `case3_local.json` was from `588c897` (`"replication": "Role C replication module"`).
4. **Confirmed genuine defect fixed on `test/mco2-integrated-validation`:** `scripts/concurrency/run.js` omitted `recoveryManager` when instantiating `createTransactionCoordinator(...)` and skipped `recoveryManager.attachCoordinator(...)` (unlike production wiring in `src/routes/index.js`). All three cases have now been re-run on `48c1932` with both Role C replication and wired Role D recovery (`"recovery": "Role D recovery manager (wired)"`).

---

## 2. Prerequisite Ticket Audit (Issues #12–#17 & #28)

| Issue | Owner | GitHub State | Verification Status | Observed Evidence & Remaining Gaps |
|---|---|---|---|---|
| **#12** | Renzel | `CLOSED` (`48c1932`) | **Passed** | `GET /api/reports?type=summary\|integrity\|delivery` passes across all 3 instances (`200`), handles isolated empty datasets (`9/9`), partial/central outage (`INCONCLUSIVE` / `PARTIAL KEYSPACE`), and all-down (`503 DB_UNAVAILABLE`). |
| **#13** | Max | `CLOSED` (`05027be`) | **Passed** | `OrderIdAllocator` enforces monotonic IDs without reuse across concurrent creates (`20064..20066`), delete-highest (`20056 -> 20057` in integration tests), rollback, and `409` duplicate `orderNumber`. |
| **#14** | Max | `OPEN` | **Partially verified** | Central-outage degraded fragment locking & lock-loss integration tests pass (`tests/db.integration.test.js`, `verify_replication_recovery_reports.mjs`), but ticket #14 remains `OPEN` awaiting owner/peer sign-off. |
| **#15** | Sunny | `OPEN` | **Partially verified** | Bidirectional live replication (`central <-> odd/even`), idempotency, stale-column protection, and `/api/replication/events` pass in tests and live runs, but ticket #15 remains `OPEN` pending owner review of edge cases & formal closure. |
| **#16** | Jose / Jomi | `OPEN` | **Partially verified** | Backend `RecoveryLog`, missed-write logging, periodic/manual ordered replay (`/api/recovery/status`, `/api/recovery/replay`), and outage convergence pass; however, `#recovery` in `public/index.html` still displays *"Crash recovery is not implemented"*. |
| **#17** | Sunny | `OPEN` | **Partially verified** | Backend `src/access/` transparent read fallback (`X-Read-Source`, `X-Read-Missing: odd`) passes across all 3 nodes; however, `public/js/orders.mjs` does not display a dedicated UI warning when `X-Read-Missing` is present. |
| **#28** | Team | `OPEN` | **Blocked** | AI rules verification, full supplementary prompt collection, and required instructor clearance/remediation under Issue #28 remain open. |

---

## 3. Automated & Integration Test Summary

| Check | Result | Scope & Notes |
|---|---|---|
| `npm ci` | **Passed** | Clean install on `48c1932` (`103` packages, `0` audit vulnerabilities; `package-lock.json` unchanged through `b5b86f6`). |
| `npm test` | **133/133 Passed** | Post-PR #34 merge: includes PR #34 filterless `orderQuery`/`parseListOrdersQuery`/`hasFilters` checks and `removeFixtures(..., runTag)` isolation regression test. |
| `npm run test:integration` | **16/16 Passed** | Live MySQL `8.0.46` pools, TLS CA rejection/verification, all 4 isolation levels, global 2PL, identity monotonicity, central outage, lock loss, replication, and transparent search. |
| `npm run build` | **Passed** | Tailwind CSS `v4.3.5` compiled `public/css/styles.css` cleanly post-merge (`91ms`). |
| `npm run verify:nodes` | **ALL_THREE_NODES_VERIFIED** | Central: `20,000` rows, Odd: `10,000`, Even: `10,000`, `0` overlapping IDs, `20,000/20,000` byte-exact match. |
| `git diff --check` | **Passed** | Zero whitespace/conflict markers. |

---

## 4. End-to-End, Updated Orders UI (PR #34) & Concurrency Harness Summary
- **PR #34 Synchronization & Review (`b5b86f6`):**
  - Clean `--no-ff` merge of `origin/main` (`public/index.html`, `public/js/app.mjs`, `public/js/orders.mjs`, `tests/http.test.js`) with zero conflicts against `scripts/concurrency/`, `tests/concurrency.report.test.js`, or `README.md`.
  - Concurrency harness improvements verified intact via diff inspection and `npm test` (`tests/concurrency.report.test.js`).
  - Documented PR #34 limit behavior: default `10` rows per page with `MAX_PAGE = 1000` reaches orders `1..10,000`; selecting `25`, `50`, or `100` rows per page reaches all `20,000` records.
- **3-Node Live App Matrix (`http://127.0.0.1:3001` Central, `:3002` Odd, `:3003` Even):**
  - `verify_ui_screens.mjs`: Headless Chrome verified PR #34 Orders UI across **all three instances** (`central`, `odd`, `even`) — first-visit auto-load (`defaultLimit: "10"`, `10` rows, `"Showing all orders · 10 orders on this page"`, `Page 1`), filtered search (`"1 order on this page"`), `Clear Filters` (`"No orders loaded"`, `0` rows), `View All Orders` (clears filter inputs, preserves `limit: "25"`, loads `25` rows with `"Showing all orders · 25 orders on this page"`), pagination (`Page 2` starting at `id=26`, back to `Page 1`), plus `#reports` (`Total logical orders: 20000`), `#node-status`, `#concurrency`, `#replication`, and open `#recovery` placeholder (`"Crash recovery is not implemented"`) with `0` console/page/HTTP errors.
  - `e2e_issue18.mjs` (post-merge): Verified `/health` (`200` on all 3), unique cross-app `POST`/`GET`/`PATCH`/`DELETE` CRUD (`20771..20773`), `409` duplicate `orderNumber`, `400` validation, `404` nonexistent order, transparent search across all 3 instances, all 9 `200 text/plain` reports, concurrent cross-node `PATCH` on `20772` without lost updates, and clean deletion (`404` verified).
  - `verify_replication_recovery_reports.mjs`: Verified live bidirectional propagation (`odd->central` & `central->even`), `/api/replication/events`, `node2-odd` outage -> central failover + `RecoveryLog` pending tracking + replay convergence, `node1-central` outage -> degraded fragment write + `X-Read-Source: fragments` + `X-Read-Missing: odd` partial read header + `PARTIAL KEYSPACE` report, all-3-down `503 DB_UNAVAILABLE`, and restoration with `0` pending/failed `RecoveryLog` entries.
  - `verify_empty_reports.mjs`: Verified all 9 empty-dataset report combinations (`summary`, `integrity`, `delivery` × `central`, `odd`, `even`) against an isolated disposable `mysql:8.0.46` stack (`rrempty18`) returning `Total logical orders: 0` / `Physical rows: 0`, `Integrity status: MATCH OBSERVED`, and `No orders in selected source`.
- **Concurrency Harness Audit & Re-Run (`scripts/concurrency/`):**
  - Wired `recoveryManager` + `attachCoordinator(coordinator)` cleanly to match `src/routes/index.js`.
  - Added live MySQL `SELECT @@transaction_isolation` session confirmation, `crossNode` flagging, writer overlap timestamps (`overlapped`), `placedCorrectly` other-fragment absence verification, and `runTag`-scoped fixture cleanup (`removeFixtures(poolManager, runTag)`) + pre/post `RecoveryLog` unsettled-entry reporting.
  - Re-ran Case 1 (`60` trials), Case 2 (`60` trials + `20` benchmark trials), and Case 3 (`100` trials + `60` uncoordinated baseline trials) + `summary_local.md` (`0` unsettled `RecoveryLog` entries, `ALL_THREE_NODES_VERIFIED`).
  - *Note on local benchmark selection:* Local Case 2 benchmarks experience Docker host scheduling noise and reported `SERIALIZABLE` locally; graded isolation-level selection must come from CCS Cloud (`docs/CLOUD_RUNS.md`).

---

## 5. Issue #18 Acceptance Criterion Matrix

| ID | Criterion | Status | Evidence / Blocker |
|---|---|---|---|
| **C1** | Baseline (`npm ci`, `npm test`, `npm run test:integration`, `npm run build`, `npm run verify:nodes`) on reviewed commit | **Passed** | `baseline_regression_48c1932.log` + post-PR #34 (`b5b86f6`) `final_regression.log` (`133/133`, `16/16`, `0` vulnerabilities). |
| **C2** | 3-instance CRUD, identity, placement, transparent reads, reports, health, rollback/uncertain-commit | **Partially verified** | Backend APIs, reports (incl. isolated empty DB), rollback & uncertain-commit tests pass; UI still lacks `X-Read-Missing` partial-data warning (`#17`). |
| **C3** | Bidirectional replication & real recovery wiring across instances | **Partially verified** | Real Role C replication & Role D `/api/recovery/*` replay pass end-to-end; UI `#recovery` screen still shows `"Crash recovery is not implemented"` (`#16`). |
| **C4** | Concurrency harness audit & real-module re-execution (overlap, session isolation, cross-node vs control, placement, cleanup) | **Passed (Local)** | Fixed `recoveryManager` wiring, `runTag` fixture isolation, `@@transaction_isolation` confirmation, and reran Cases 1–3 (`validation/concurrency/*_local.*`). *(Graded cloud runs #19–#24 remain out of scope.)* |
| **C5** | Dataset integrity & safe cleanup | **Passed** | `npm run verify:nodes` (`20,000` / `10,000` / `10,000`, `0` overlaps, `20,000/20,000` byte-exact match), all 4 canonical SHA-256 checksums unchanged. |
| **C6** | Documentation (`README.md`) & test provenance accuracy | **Passed** | Updated `README.md` to match implemented reports, `/api/recovery/*`, `test:concurrency` real replication/recovery provenance, and UI gaps (`#16`, `#17`). |
| **C7** | Prerequisite Issues #12–#17 closure | **Blocked** | `#12` and `#13` closed; **`#14`, `#15`, `#16`, `#17` remain `OPEN`**. |
| **C8** | Issue #28 AI rules & instructor clearance + genuine peer review | **Blocked** | **`#28` remains `OPEN`**; peer review of validation PR pending. |

---

## 6. Canonical SHA-256 Fingerprints (Verified Unchanged)
- `sql/01_schema.sql`: `D59A74AE9807E1C36E8B11D13E235BE55587C84B9EC828A23490E0A380DAAB6B`
- `datasets/node1_orders.sql`: `F4612A656230A9986D0A26F01B1D521EA0F609BAABFF25474282575E0973807C`
- `datasets/node2_orders_odd.sql`: `2F90B2AD4F41216247C7EBEA40942ED41B069AE60DFD1855643069D3C093DFDC`
- `datasets/node3_orders_even.sql`: `75C0E50ECE045DEE7959530C78E77E87BF58EDB85B1F58D18425B276EEC4E0EE`

---

## 7. Remaining Actions & Owners Before Closing Issue #18
1. **Issue #14 (Max):** Peer review & close central-lock failure ticket once verified on branch/PR history.
2. **Issue #15 (Sunny):** Complete remaining review/edge-case sign-off on replication & close #15.
3. **Issue #16 (Jose / Jomi):** Connect `#recovery` UI in `public/index.html` / `public/js/` to `/api/recovery/status` & `/api/recovery/replay` (replacing the stale `"Crash recovery is not implemented"` placeholder) and close #16.
4. **Issue #17 (Sunny):** Display an explicit UI warning banner in `public/js/orders.mjs` when `X-Read-Missing` is present and close #17.
5. **Issue #28 (All):** Complete required AI compliance / supplementary prompt submission and obtain instructor clearance.
6. **Team Peer Review:** Review and merge the `test/mco2-integrated-validation` PR, then re-verify UI `#recovery` & `#orders` warnings once #16 and #17 land before closing Issue #18.
