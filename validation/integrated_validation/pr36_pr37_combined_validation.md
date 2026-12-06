> **[SUPERSEDED HISTORICAL RECORD]** Preserved as the `2026-12-04` PR #36 + PR #37 combined validation snapshot. Superseded on `main` @ `5347fec` by [ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md](ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md).

# PR #36 & PR #37 Individual and Combined Validation Record

- **Audit Date:** 2026-12-04 (Asia/Manila)
- **PR #36 Tested Commit:** `1b900d5b8ff145e8a39325cb691816c425b43234` (`ops/issue19-cloud-deploy-prep`)
- **PR #37 Tested Commit:** `a6a7cb670769bcacf17ae086b2f8b8e07cec8754` (`fix/recovery-peer-schema-probe`)
- **Isolated Combined Merge Commit (ephemeral local validation):** `7334da4ba6ab4f5f8345d8f19078b3b28f785796` (0 merge conflicts)
- **Release Gate Verdict for Issue #19 Cloud Deployment:** **HELD / BLOCKED** (Both PR #36 and PR #37 passed individual and combined isolated verification, but `#14–#18`, `#28`, and independent peer reviews remain open.)

---

## 1. Individual Branch Validation

### PR #36 (`1b900d5b8ff145e8a39325cb691816c425b43234`)
- `npm test`: **139/139 passed** (`0` fail, `0` skip)
- `npm run test:integration`: **16/16 passed** (`0` fail, `0` skip)
- `npm run verify:nodes`: `ALL_THREE_NODES_VERIFIED` (`20,000` / `10,000` / `10,000`, `0` overlap, `20,000/20,000` match)
- `npm run verify:cloud -- --check-migrations`: **`REQUIRED_MIGRATIONS_PRESENT`** and **`ALL_THREE_NODES_VERIFIED`**
- **Disposable MySQL `8.0.46` Migration Failure/Pass Matrix (`Cases A–E`, 20k/10k/10k canonical dataset):**
  - Case A (both migrations missing): Failed loudly (`RecoveryLog missing on central`).
  - Case B (`RecoveryLog` missing on `even` only): Failed loudly (`RecoveryLog missing on even`).
  - Case C (`OrderIdAllocator` missing on `central`): Failed loudly (`OrderIdAllocator missing on central`).
  - Case D (`OrderIdAllocator.nextId = 20000 <= MAX(Orders.id) = 20000`): Failed loudly (`Central OrderIdAllocator has a missing or invalid Orders high-water mark`).
  - Case E (repaired via idempotent `migrate:central` + `migrate:recovery --check-only`): Passed (`CHECK_RECOVERY_OK`, `REQUIRED_MIGRATIONS_PRESENT`, `ALL_THREE_NODES_VERIFIED`).

### PR #37 (`a6a7cb670769bcacf17ae086b2f8b8e07cec8754`)
- `npm test`: **137/137 passed** (`0` fail, `0` skip)
- `npm run test:integration`: **16/16 passed** (`0` fail, `0` skip)
- **Isolated Three-Container MySQL `8.0.46` Recovery Validation with DML-Only Accounts ([verify_dml_recovery_e2e.mjs](verify_dml_recovery_e2e.mjs)):**
  - Verified peer account grants contain strictly `SELECT, INSERT, UPDATE, DELETE` (`CREATE`, `ALTER`, `DROP`, `ALL PRIVILEGES` absent).
  - Verified healthy `getStatus()` (`all reachable = true`) and `hasPendingFor()` over DML-only peer pools without Error `1142`.
  - Verified real `odd` container stop -> fragment failover (`meta.failover = true`) -> `odd` container start -> replay into DML-only `odd` (`applied: 1`, `deliveryRiderId: 303`, `central == odd`).
  - Verified real `central` container stop -> degraded write on `odd` -> `central` container start -> DML-only peer `getStatus()`, `hasPendingFor()`, and `replayPendingOperations({ targetNode: 'central' })` (`applied: 1`, `userId: 404`, `deliveryRiderId: 505`, `central == odd`, `hasPendingFor = false`).
  - Verified missing `RecoveryLog` on DML-only peer rejects explicitly with `ER_TABLEACCESS_DENIED_ERROR` (`errno 1142`), caches nothing stale, and succeeds on the same manager instance once migrated.

---

## 2. Combined Validation (`PR #36 + PR #37`, Clean `--no-ff` Merge `7334da4`)

- **Merge Check:** Zero conflicts (`src/recovery/index.js` + `tests/recovery.unit.test.js` merged cleanly alongside `deploy/`, `scripts/`, `package.json`, `tests/deploy.scripts.test.js`, and `validation/`).
- **Run 1 Observation (`tests/db.integration.test.js:939` intermittent timing race):** `npm run build` passed, `npm test` **143/143** passed, and `15/16` integration tests passed; `integration (lock loss)` failed intermittently at line `939` (`assert.equal(await lockHolder('central', 'rr:alloc'), null)` received `846`) because MySQL `KILL` connection teardown released user-level lock `rr:alloc` asynchronously after client socket error propagation.
- **Complete Re-Run ([pr36_pr37_combined_rerun.txt](pr36_pr37_combined_rerun.txt)):**
  - `npm run build`: Passed (`tailwindcss v4.3.5`)
  - `npm test`: **143/143 passed** (`0` fail, `0` skip)
  - `npm run test:integration`: **16/16 passed** (`0` fail, `0` skip)
  - `npm run verify:nodes`: **`ALL_THREE_NODES_VERIFIED`**
  - `npm run verify:cloud -- --check-migrations`: **`REQUIRED_MIGRATIONS_PRESENT`** and **`ALL_THREE_NODES_VERIFIED`**
  - `npm audit`: **`0` vulnerabilities**
  - `verify_dml_recovery_e2e.mjs` (3-container MySQL `8.0.46` DML-only outage/recovery): **`PASS`**

---

## 3. Reassessment of Remaining Release Blockers (`Issues #14–#19`, `#28`)

| Issue | State | Status & Remaining Action Before CCS Cloud Deployment |
|---|---|---|
| **#14** | `OPEN` | Central lock failure tests pass locally; pending owner sign-off and formal closure. |
| **#15** | `OPEN` | Bidirectional replication tests pass locally; pending owner sign-off and formal closure. |
| **#16** | `OPEN` | Backend DML-only recovery fix in PR `#37` passed isolated validation and awaits peer review/merge; **`#recovery` in `public/index.html` still displays `"Crash recovery is not implemented"`**. |
| **#17** | `OPEN` | Backend `X-Read-Missing` header works; **`public/js/orders.mjs` still lacks UI partial-data warning banner**. |
| **#18** | `OPEN` | Requires closure of `#14–#17`, `#28`, UI fixes, and genuine independent peer review. |
| **#28** | `OPEN` | Requires complete AI records, verification of reported exception/authorization (including PR `#37` ChatGPT recovery probe patch), and instructor clearance. |
| **PR #36 / #37** | `OPEN` | Both PRs have `0` peer reviews and await independent teammate review & merge before Issue `#19` execution. |
