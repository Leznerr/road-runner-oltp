> **[SUPERSEDED HISTORICAL RECORD]** Preserved as the `2026-12-04` PR #39 conflict-freshness snapshot. Superseded on `main` @ `5347fec` by [ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md](ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md).

# PR #39 Sync & Unresolved-Conflict Freshness Validation (`feat/incomplete-data-warning`)

- **Branch:** `feat/incomplete-data-warning` (synchronized with `origin/main` `0d3c3aa`, including merged PR `#36` and PR `#38`)
- **Validation Date:** 2026-12-04 (Asia/Manila)

## Summary of Changes
1. **Merged `origin/main` (`0d3c3aa`) cleanly:** Resolved the `tests/recovery.unit.test.js` `createFakeCluster()` query-stub conflict while retaining every PR `#38` (`already_handled`, partial replay, failed settlement) and PR `#39` (`catchUpStatus`) regression handler and test.
2. **Conflict-aware freshness reporting:**
   - Added `isUnresolvedConflictRow(row)` and updated `catchUpStatus()` in `src/recovery/index.js` so `status = 'skipped_stale'` rows with non-empty `unresolved` fields, conflicting stale `insert`s (`op = 'insert'`), or unannotated `skipped_stale` entries (whether targeting `targetNode` or logged on `source_node = targetNode`) keep `freshness = 'unverified'` even when zero `'pending'` logs remain.
   - Resolved later-change-wins partial/stale replays (`unresolved: []`, e.g., `PARTIAL_REPLAY:` with `superseded` columns) still clear to `'current'` once all `'pending'` backlog entries finish.
   - Updated `readNotice()` in `public/js/orders.mjs` and documented the behavior in `docs/REPLICATION_DESIGN.md`.
3. **Regression coverage added:**
   - `tests/recovery.unit.test.js`: unit coverage for resolved partial conflict vs unexplained update divergence vs conflicting stale insert.
   - `tests/replication.integration.test.js`: live MySQL integration coverage (`freshness: unresolved recovery conflicts keep freshness unverified with zero pending logs`).
   - `tests/http.test.js`: UI `readNotice()` coverage for `unverified` unresolved-conflict copy.
   - `validation/integrated_validation/verify_pr39_pr38_e2e_mysql.mjs`: live 3-container MySQL `8.0.46` + Express HTTP E2E script covering DML-only peers, outages, partial conflicts, target-side and source-side unresolved conflicts, and UI notices.

## Verified Checks
- `npm run build` (`tailwindcss v4.3.5`): **Pass**
- `npm test`: **164/164 passed** (`0` fail, `0` skip)
- `npm run test:integration`: **19/19 passed** (`0` fail, `0` skip)
- `npm run verify:nodes`: **`ALL_THREE_NODES_VERIFIED`**
- `npm run migrate:recovery -- --check-only`: **`CHECK_RECOVERY_OK`**
- `npm run verify:cloud -- --check-migrations`: **`REQUIRED_MIGRATIONS_PRESENT`**, **`ALL_THREE_NODES_VERIFIED`**
- `node validation/integrated_validation/verify_pr38_1b98b2c_mysql.mjs`: **Pass** (`Exit code 0`)
- `node validation/integrated_validation/verify_pr39_pr38_e2e_mysql.mjs`: **Pass** (`Exit code 0`)
