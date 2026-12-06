# Issues #17 and #18 — Consolidated Integrated Local Validation & Acceptance Report

- **Repository:** `Leznerr/road-runner-oltp`
- **Validated `main` Commit:** `5347fec11ae17502e2a3fb3dab0a7f23bbb1039e` (`5347fec`)
- **Included Merged PRs:**
  - PR `#43` (`test: strengthen Case 1 concurrency validation`) — merged `2026-12-06T03:26:55Z` (`5eded7f9a69a6d0df75b465792fab982566a6c88`, head `87ffcd5f9cd89c0121783a3b54126b49e64f7c00`)
  - PR `#44` (`fix: resolve remaining replication freshness inconsistencies`) — merged `2026-12-06T03:39:54Z` (`5347fec11ae17502e2a3fb3dab0a7f23bbb1039e`, head `083fabe5a1ad316e0e69b8e489140806f95a4728`)
- **Runtime Provenance:** Node.js `v24.16.0` (matches `engines` `>=24.0.0 <25.0.0`), Docker MySQL `8.0.46` (`node1-central` `127.0.0.1:3311`, `node2-odd` `127.0.0.1:3312`, `node3-even` `127.0.0.1:3313`), headless Google Chrome (CDP)
- **Scope Boundary:** Complete **local integrated verification** against isolated Docker MySQL `8.0.46` containers and three local Node Express instances (`:3001`, `:3002`, `:3003`). Live CCS Cloud deployment (`#19`) and graded cloud runs (`#20–#24`) were **not** executed and remain gated on `#17`/`#18` peer acceptance and `#28` compliance clearance.

---

## 1. Consolidated Closure-Readiness Verdicts

| Target | Technical Verdict | Release / Governance Gate |
|---|---|---|
| **Issue `#17`** *(Transparent access & incomplete/stale warnings)* | **GO — Technical Criteria Satisfied** | Ready to close after Sunny/team peer review confirms the `5347fec` evidence below. |
| **Issue `#18`** *(Local integrated verification)* | **GO (Local Validation) — Technical Criteria Satisfied** | Ready to close once team accepts this consolidated report (`5347fec` checks, concurrency suite, doc refresh); `#28` clearance and `#19–#24` cloud execution stay tracked on their own tickets before cloud release. |
| **Issue `#19`** *(CCS Cloud deployment)* | **HOLD / DO NOT DEPLOY YET** | Local app code is validated at `5347fec`, but cloud deployment remains blocked until `#17`, `#18`, and `#28` clear. |

---

## 2. Issue #17 Acceptance Mapping (`main` @ `5347fec`)

| Criterion | Expected | Actual Observed Result (`5347fec`) | Supporting Evidence |
|---|---|---|---|
| **Transparent access across all 3 app instances (`central` `:3001`, `odd` `:3002`, `even` `:3003`)** | Users query orders without selecting a physical database; odd & even records resolve transparently on every instance. | **PASS.** `GET /api/orders/1` (odd) and `GET /api/orders/2` (even) matched `central` SQL across `:3001..:3003` (`X-Read-Source: central`, `X-Read-Freshness: current`). Auto-load (`limit=10`), View All (`limit=25`), filter, Clear Filters, and Page 1 -> Page 2 passed on all 3 instances in headless Chrome (`0` console/page/HTTP errors). | [issue17_live_5347fec.json](issue17_live_5347fec.json), [ui_screens_smoke.json](ui_screens_smoke.json) |
| **View, search, sorting & pagination including ties** | Multi-instance search, sort (`ASC`/`DESC`), deterministic tie-breaking (`id`), and pagination match full central dataset. | **PASS.** `deliveryDate ASC` (pages 1–2, limit 25), `userId DESC` (pages 1–2, limit 25), `deliveryRiderId ASC` (pages 1–2, limit 10), and prefix search (`orderNumber=ORD`) across `:3001..:3003` returned byte-identical JSON to `node1-central` SQL. | [issue17_live_5347fec.json](issue17_live_5347fec.json) |
| **`central` unavailable + both fragments available** | Falls back cleanly to `odd` + `even`, keeps full sorted/tied results, never reports `current`, warns in UI. | **PASS.** With `node1-central` stopped, `GET /api/orders` fallback matched central sorted/tied pages 1–2 (`X-Read-Source: fragments`, `X-Read-Freshness: unverified`), `GET /api/orders/1` returned `X-Read-Source: odd`, `/2` returned `even` (`unverified`). Chrome `#orders` showed `"Results may be out of date"` (`tone: warning`). `POST /api/orders` rejected with `503 CENTRAL_UNAVAILABLE`. | [issue17_live_5347fec.json](issue17_live_5347fec.json) |
| **`central` unavailable + one fragment missing (`node3-even` down)** | Partial dataset served with `X-Read-Missing: even`, `X-Read-Freshness: unverified`; incomplete UI banner shown; never labelled complete. | **PASS.** `GET /api/orders?limit=25` returned odd rows only with `X-Read-Source: fragments`, `X-Read-Missing: even`, `X-Read-Freshness: unverified`. Chrome `#orders` showed `"Incomplete results: part of the data is unreachable"` naming `even`. | [issue17_live_5347fec.json](issue17_live_5347fec.json), [replication_recovery_reports_e2e.json](replication_recovery_reports_e2e.json) |
| **Relevant record copy unavailable** | Single-order read for missing copy fails closed (`503`); available copy stays readable (`200`). | **PASS.** With `central` and `even` stopped, `GET /api/orders/2` returned `503` on `:3001..:3003` while `GET /api/orders/1` returned `200` (`X-Read-Source: odd`, `X-Read-Freshness: unverified`). | [issue17_live_5347fec.json](issue17_live_5347fec.json) |
| **Reachable stale replicas during propagation & catch-up (both directions)** | Stale reads never report `current`; catch-up returns `catching-up` / `unverified` with UI warning; recovery restores `current`. | **PASS.** (`odd -> central`): degraded `PATCH` (`riderId=777`, order `21967`) while central down; once central restarted pre-replay, `:3001..:3003` returned stale value with `X-Read-Freshness: catching-up` and Chrome `"Results may be out of date"`; after `POST /api/recovery/replay?target=central` (`applied: 1`), reads returned `777` + `current`. (`central -> even`): `PATCH` (`userId=888`, order `21968`) while `even` down; central served `888` (`current`) while `even` held stale `101`; under central outage stale `even` returned `unverified` + Chrome warning; after replay (`applied: 1`), `even` converged to `888` + `current`. | [issue17_live_5347fec.json](issue17_live_5347fec.json), [final_regression_5347fec.txt](final_regression_5347fec.txt) |
| **Unresolved divergence & PR #44 hardening** | Divergent targets preserve newer values, remain `unverified` across instances/restarts, and atomic transactional outbox prevents non-staged gaps. | **PASS.** `REPLICATION_DIVERGED` replay (`order 21968`, `even` holding `999` vs pending `555`) settled `skipped_stale` (`unresolvedColumns: ["deliveryRiderId"]`), preserved `999`, returned `X-Read-Freshness: unverified` across `:3001..:3003`, and rendered `"Could not confirm results are up to date"` in Chrome `#orders`. Integration (`25/25`) and unit (`180/180`) tests verify transactional `in_flight` staging/rollback, lock-verified concurrent replay, mixed partial conflict accounting, cross-restart DB persistence (independent of `/tmp` / `PrivateTmp=yes`), and `assignedColumns` metadata preservation. | [issue17_live_5347fec.json](issue17_live_5347fec.json), [final_regression_5347fec.txt](final_regression_5347fec.txt) |

---

## 3. Issue #18 Acceptance Mapping (`main` @ `5347fec`)

| Criterion | Expected | Actual Observed Result (`5347fec`) | Supporting Evidence |
|---|---|---|---|
| **Baseline suite on reviewed commit (`5347fec`)** | `npm ci`, `npm test`, `npm run test:integration`, `npm run build`, `verify-nodes` pass with Node `24`. | **PASS.** `npm ci` (`103` packages, `0` vulnerabilities), `npm test` (`180/180` pass), `npm run build` (`tailwindcss v4.3.5`, `51 ms`), `npm run test:integration` (`25/25` pass sequentially against Docker MySQL `8.0.46`), `node scripts/verify-nodes.js` (`ALL_THREE_NODES_VERIFIED`). | [final_regression_5347fec.txt](final_regression_5347fec.txt) |
| **All required screens & APIs across 3 apps** | `/health`, CRUD, search/view, `/api/reports`, `/api/replication/events`, `/api/recovery/*`, `#recovery` & `#orders` UI verified on `:3001..:3003`. | **PASS.** `e2e_issue18.mjs` (`MCO2-VAL18-mxbaqy3d`), `verify_ui_screens.mjs`, and `verify_replication_recovery_reports.mjs` (`MCO2-VAL18C-mxbb7olg`) all passed (`0` UI errors). Includes 9 operational report calls (`summary`/`integrity`/`delivery` × 3 nodes), `503 DB_UNAVAILABLE` on full outage, and live `#recovery` replay button. | [e2e_issue18_5347fec.json](e2e_issue18_5347fec.json), [ui_screens_smoke.json](ui_screens_smoke.json), [replication_recovery_reports_e2e.json](replication_recovery_reports_e2e.json) |
| **Cross-app overlap, recovery wiring, rollback & uncertain commit, #13–#17 regressions** | Concurrent writers serialize cleanly; rollback/uncertain commit behave safely; prior regressions pass. | **PASS.** Overlapping cross-app `PATCH` writes serialized (`e2e_issue18.mjs`). Live MySQL integration suite (`25/25`) passed for `OrderIdAllocator` monotonicity, rollback of `Orders` + transactional `in_flight` `RecoveryLog` outbox, killed lock sessions (`UNCERTAIN_COMMIT`, no unsafe retry), central-outage degraded fragment locking, and `#13–#17` checks. | [e2e_issue18_5347fec.json](e2e_issue18_5347fec.json), [final_regression_5347fec.txt](final_regression_5347fec.txt) |
| **Concurrency harness Cases 1–3 using actual Role C & D modules** | Cases 1–3 × 4 levels verified with Role C replicator, RecoveryLog cleanliness check, `@@transaction_isolation`, overlap, value/placement checks, and Case 3 controls. | **PASS (Local).** Refreshed full 5-repeat suite at `5347fec`: Case 1 (`60` trials + `20` HTTP checks), Case 2 (`60` trials + `3s` throughput benchmark selecting `REPEATABLE READ` locally), and Case 3 (`100` coordinated + `60` `--baseline` controls distinguishing same-copy vs cross-copy behavior). Every run used **Role C replication module** with `0` unsettled/conflicted/unreachable RecoveryLog entries post-run. | [summary_local.md](../concurrency/summary_local.md), [case1_local.md](../concurrency/case1_local.md), [case1_http_local.md](../concurrency/case1_http_local.md), [case2_local.md](../concurrency/case2_local.md), [case3_local.md](../concurrency/case3_local.md) |
| **Isolated fixtures, cleanup, dataset integrity, docs & governance boundaries** | Zero leftover test rows, zero stranded recovery items, exact `20,000`/`10,000`/`10,000` reconstruction, and synchronized docs. | **PASS.** Post-suite check confirmed `0` `MCO2-%` rows, `20,000`/`10,000`/`10,000` rows, `0` overlapping IDs, `20,000/20,000` byte-exact match, and all 3 `RecoveryLog` tables `reachable: true` with `0` pending/failed/unresolved entries. Docs synchronized (`README.md`, `deploy/README.md`, `ISSUE19_MCO1_PROVENANCE_AND_DEPLOY_RUNBOOK.md`, `docs/*`, `PRODUCT.md`). | [final_regression_5347fec.txt](final_regression_5347fec.txt), [README.md](../../README.md), [deploy/README.md](../../deploy/README.md) |

---

## 4. Architecture Behavior, Guarantees, Failures & Retests

### Implemented Behavior & Guarantees (`5347fec`)
1. **Transactional outbox staging vs. settlement (`src/transactions/index.js`, `src/recovery/index.js`):** When `recoveryManager.stagePendingInTx` and active `replicationManager` are wired, every write inserts a `pending` `RecoveryLog` entry (`reason = 'in_flight'`) **inside the source InnoDB transaction**. If outbox staging fails, the `Orders` write rolls back cleanly so committed mutations never lack recovery tracking. After commit, healthy replication deletes the `in_flight` entry (`settleStagedPending`); if settlement fails, the entry stays `pending` (`recovery: { ...staged, settled: false }`) for safe idempotent replay.
2. **Bidirectional replication & divergence protection (`src/replication/index.js`, `src/transactions/index.js`):** Writes replicate eagerly inside the global `GET_LOCK` critical section (`central <-> parity fragment`) with column-delta updates (`assignedColumns`) so stale replays cannot overwrite newer target columns. Unexplained `divergedColumns` surface `REPLICATION_DIVERGED` (`failed`) and preserve durable conflict records in `RecoveryLog` across instances and restarts (`X-Read-Freshness: unverified`).
3. **Read freshness guarantees & limits (`src/access/index.js`, `src/recovery/index.js`):** Reads query `central` first (which holds all acknowledged writes unless degraded on a fragment), returning `current`, `catching-up` (pending target outbox entries or `in_flight` staging), or `unverified` (central down / missing fragment / unreadable outbox / unresolved `skipped_stale` conflict). `catching-up` applies while a target copy is behind (`fragment -> central` pending when reading central, or `central -> fragment` backlog when falling back to fragments -> `unverified` during central outage).
4. **Recovery & deployment limits:** Replay requires `central` (`requireCentral: true`); `POST` creates and `orderNumber` edits return `503 CENTRAL_UNAVAILABLE` during central outages; at most one dead node with consistent client health views is supported; CCS Cloud deployment (`#19`) and graded cloud experiments (`#20–#24`) remain pending release-gate clearance.

### Failed Test-Harness Runs & Retests Recorded During `5347fec` Validation
During initial scripting of the ad-hoc Issue #17 live verification harness (`validate_issue17_18_live.mjs`), three harness-authoring failures occurred before achieving the clean `PASS` (`issue17_live_5347fec.json`), with zero failures in application code:
1. **Harness selector mismatch (`task-3517`):** Initial script waited on `#orders-status` (the rendered page uses `#order-status`, `#order-rows`, `#order-search`); corrected selectors -> retested.
2. **Header value mismatch (`task-3534` cleanup + header check):** Initial script asserted `X-Read-Source === 'fragment:odd'` and `replay.body.summary`, whereas actual API contracts emit `X-Read-Source: odd` and `replay.body.results` -> corrected harness assertions -> retested.
3. **Direction-2 freshness assertion (`task-3548`):** Initial script asserted `central` reads would report `catching-up` while `central -> even` was pending (`even` behind); source inspection (`src/access/index.js:158-163`, `src/recovery/index.js:454-499`) confirmed `central` itself is `current` in that direction while stale fragment reads during `central` outage report `unverified`. Adjusted the test to assert healthy `central` (`current`) vs stale `even` under outage (`unverified`) + recovery convergence (`current`), yielding full `PASS` in the clean retest ([issue17_live_5347fec.json](issue17_live_5347fec.json)).

*(Historical validation files from earlier commits — `ISSUE18_VALIDATION_REPORT.md`, `ISSUE19_CLOUD_PREP_AUDIT.md`, `cloud_readiness_audit.md`, `pr36_*`, `pr38_*`, and `pr39_*` — are preserved verbatim with `[SUPERSEDED HISTORICAL RECORD]` headers referencing this document.)*

---

## 5. Final Database & Recovery State Snapshot (`5347fec`)

| Node / Check | Verified Result After All Tests |
|---|---|
| `node1-central` (`roadrunner_central`) | `20,000` rows, `0` `MCO2-%` fixtures, `RecoveryLog` reachable (`applied: 8`, `0` pending/failed/unresolved) |
| `node2-odd` (`roadrunner_shard_odd`) | `10,000` rows, `0` `MCO2-%` fixtures, `RecoveryLog` reachable (`applied: 17`, `0` pending/failed/unresolved) |
| `node3-even` (`roadrunner_shard_even`) | `10,000` rows, `0` `MCO2-%` fixtures, `RecoveryLog` reachable (`applied: 13`, `0` pending/failed/unresolved) |
| Integrity (`node scripts/verify-nodes.js`) | `ALL_THREE_NODES_VERIFIED` (`0` overlapping IDs, `20,000/20,000` byte-exact match) |

---

## 6. Ready-to-Post GitHub Closure Comments (Drafts Only — Issues Left Open)

### Proposed Comment for Issue `#17`
```markdown
Integrated local verification for #17 on `main` @ `5347fec` (Node `v24.16.0`, Docker MySQL `8.0.46`, PRs #43 & #44 merged) has passed across all three instances (`:3001`, `:3002`, `:3003`) and headless Chrome:

- **Transparent search, sort & ties:** `GET /api/orders` (`deliveryDate`, `userId`, `deliveryRiderId`, `orderNumber` prefix) and `GET /api/orders/:id` (`1`, `2`) match `node1-central` SQL across all three apps (`X-Read-Source: central`, `X-Read-Freshness: current`).
- **Central & partial-fragment outages:** Central down + both fragments preserves full sorted/tied results (`X-Read-Source: fragments`, `X-Read-Freshness: unverified`, UI `"Results may be out of date"`). Central down + `even` missing sets `X-Read-Missing: even`, returns `503` on missing even ID `2`, keeps `200` on odd ID `1`, and shows Chrome `#orders` `"Incomplete results: part of the data is unreachable"`.
- **Stale catch-up & unresolved divergence:** Both `odd -> central` (`catching-up` pre-replay -> `current` post-replay) and `central -> even` recovery paths preserve stale protection and converge cleanly; `REPLICATION_DIVERGED` keeps target data untouched and keeps `X-Read-Freshness: unverified` across instances and restarts with Chrome `"Could not confirm results are up to date"`.
- **Evidence:** `validation/integrated_validation/ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md`, `validation/integrated_validation/issue17_live_5347fec.json`, `validation/integrated_validation/ui_screens_smoke.json`, `validation/integrated_validation/final_regression_5347fec.txt`.

Pending Sunny/team review sign-off to close #17.
```

### Proposed Comment for Issue `#18`
```markdown
Final local integrated verification on `main` @ `5347fec` (PRs #43 & #44 merged) is complete with zero local technical blockers:

- **Regression & build (`Node v24.16.0`, `MySQL 8.0.46`):** `npm ci` (`0` vulnerabilities), `npm test` (`180/180` pass), `npm run build` (`51 ms`), `npm run test:integration` (`25/25` pass), `node scripts/verify-nodes.js` (`ALL_THREE_NODES_VERIFIED`: `20,000` / `10,000` / `10,000`, `0` overlap, `20,000/20,000` byte-exact match).
- **3-app E2E, Chrome UI & recovery:** `e2e_issue18.mjs`, `verify_ui_screens.mjs`, `verify_replication_recovery_reports.mjs`, and targeted Issue #17 outage/freshness/UI checks passed across `:3001`–`:3003`.
- **Concurrency suite on `5347fec`:** Refreshed Cases 1–3 (`--repeat 5`, Case 2 `--bench`, Case 3 `--baseline`, plus 20-run `case1-http`) with Role C replication + Role D RecoveryLog verification (`0` unsettled/conflicted/unreachable log entries; `0` leftover `MCO2-%` fixtures).
- **Consolidated evidence & doc sync:** `validation/integrated_validation/ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md`, `validation/concurrency/summary_local.md`, `validation/integrated_validation/final_regression_5347fec.txt`, and updated status in `README.md`, `deploy/README.md`, `docs/*`, and `validation/integrated_validation/ISSUE19_MCO1_PROVENANCE_AND_DEPLOY_RUNBOOK.md`.

Note: these are verified local results only. Remaining non-local gates before closing / #19 deployment are peer review acceptance of #17 and #18 evidence, #28 AI-rules/instructor clearance, and live CCS Cloud runs (#19–#24).
```
