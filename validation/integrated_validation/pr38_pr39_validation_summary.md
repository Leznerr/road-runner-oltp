> **[SUPERSEDED HISTORICAL RECORD]** Preserved as the `2026-12-04` PR #38 + PR #39 validation snapshot. Superseded on `main` @ `5347fec` by [ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md](ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md).

# PR #38 + PR #39 Validation Summary (`1b98b2c` + `main` -> `252f2d0`, combined with PR #39 `62e4c0d`)

- **Branch (`PR #38`):** `fix/stale-replica-updates` (synced with `origin/main` `d72f0d6`, including merged PR `#36`, at commit `252f2d0b0a3e64c9ebbdfece98ff04697659efd0`)
- **Combined Target (`PR #38` + `PR #39`):** Tested against `origin/feat/incomplete-data-warning` (`62e4c0d681380d1bad17cf0fa6378be417cf5910`) temporarily merged onto `252f2d0` (`96fd088967dfdc5eb0a1ddad41dda2ca117b5246`)
- **Validation Date:** 2026-12-04 (Asia/Manila)
- **Code/Test Integrity:** Zero edits to `src/`, `deploy/`, `scripts/`, `package.json`, or existing `tests/` files on `fix/stale-replica-updates` (`252f2d0`).

## 1. Synced PR #38 Verification (`fix/stale-replica-updates` @ `252f2d0`)

| Check | Result | Notes |
|---|---|---|
| `npm run build` | **Pass** | `tailwindcss v4.3.5` |
| `npm test` | **158/158 passed** (`0` fail, `0` skip) | Includes PR `#36` + PR `#38` unit tests |
| `npm run test:integration` | **16/16 passed** (`0` fail, `0` skip) | Local Compose 3-node MySQL `8.0.46` |
| `npm run verify:nodes` | **`ALL_THREE_NODES_VERIFIED`** | `20,000` / `10,000` / `10,000`, `0` overlap, `20,000/20,000` identical |
| `npm run migrate:recovery -- --check-only` | **`CHECK_RECOVERY_OK`** | All 3 nodes migrated cleanly |
| `npm run verify:cloud -- --check-migrations` | **`REQUIRED_MIGRATIONS_PRESENT`**, **`ALL_THREE_NODES_VERIFIED`** | `RecoveryLog` + `OrderIdAllocator` verified |
| Live isolated 3-container MySQL `8.0.46` verification (DML-only peer `SELECT, INSERT, UPDATE, DELETE`) | **Pass** (`Exit code 0`) | Executed all 6 required scenarios (`pr38_pr39_validation_results.txt`) |

### Verified Invariants on Isolated MySQL `8.0.46`
1. **Concurrent interrupted replay preserves identical copies:** Manager B paused after `readPending()`, Manager A replayed `seq 1..2` (`applied: 2`), Manager B resumed with stale batch -> hit `already_handled` (`attempts` remained `[1, 1]`), simulated `ECONNRESET` before `seq 2` -> `central` and `odd` remained identical (`deliveryRiderId: 1`).
2. **Previously settled entries are never reapplied:** `bReplay` returned `applied: 0, alreadyHandled: 1, failed: 1, status: stopped_on_error`; follow-up replay returned `applied: 0, alreadyHandled: 0`.
3. **Partial conflicts report applied and superseded columns accurately:** Mixed conflict `{ userId: 20, deliveryRiderId: 2 }` vs later `{ deliveryRiderId: 9 }` returned `applied: 0, partiallyApplied: 1`, `outcome: partially_applied`, `appliedColumns: ["userId"]`, `supersededColumns: ["deliveryRiderId"]`, and converged both copies to `{ userId: 20, deliveryRiderId: 9 }` after opposite replay.
4. **Recovery status and persisted log accounting are accurate:** `RecoveryLog` persisted `status = 'skipped_stale'` with `last_error = 'PARTIAL_REPLAY:{"applied":["userId"],"superseded":["deliveryRiderId"],"unresolved":[],"matching":[]}'`, and `getStatus()` counted `partially_applied: 1`.
5. **Failed settlement leaves pending work for safe retry:** Interrupted `UPDATE RecoveryLog SET status ...` left `odd` at `2`, kept both `RecoveryLog` entries `pending` (`attempts: 1, last_error: "ECONNRESET"` on `seq 4`), and subsequent retry settled `seq 4` (`already_applied`) + applied `seq 5` (`applied: 1`) converging `odd` to `3` with `0` pending.
6. **Missing-insert and deleted-row scenarios handled safely:**
   - Missed `insert` + missed `update` (`central -> odd`): `applied: 2`, copies identical.
   - Missed `insert` + missed `delete` (`central -> odd`): `applied: 2`, both `null`.
   - Asymmetric `delete` on `odd` vs missed `update` on `central` (and degraded `update` on `odd` vs `delete` on `central`): stale `update` marks `skipped_stale` (`STALE_REPLAY:...`), never resurrects deleted rows; both copies converge to `null`.
   - Conflicting `insert` against pre-existing modified row: marks `skipped_stale` without overwriting newer row (`99`).

## 2. Combined PR #38 + PR #39 Verification (`96fd088`)

| Check | Result | Notes |
|---|---|---|
| Clean branch compatibility | Auto-merged `src/recovery/index.js` & `docs/REPLICATION_DESIGN.md` | Small 1-hunk conflict only in `tests/recovery.unit.test.js` (`createFakeCluster()` query stub) |
| `npm run build` | **Pass** | `tailwindcss v4.3.5` |
| `npm test` | **163/163 passed** (`0` fail, `0` skip) | Unit + HTTP + UI notice tests |
| `npm run test:integration` | **18/18 passed** (`0` fail, `0` skip) | Includes PR `#39` live MySQL freshness tests |
| Live 3-container MySQL `8.0.46` + Express HTTP E2E | **Pass** (`Exit code 0`) | Verified DML-only peers, outages, partial conflicts, and UI notices |

### Verified Freshness Behavior vs Recovery Status
- Healthy reads from `central` return `X-Read-Source: central`, `X-Read-Freshness: current` (`readNotice` -> `null`).
- `central` down returns `X-Read-Source: fragments`, `X-Read-Freshness: unverified` (`Results may be out of date`).
- `central` + `even` down returns `X-Read-Source: fragments`, `X-Read-Missing: even`, `X-Read-Freshness: unverified` (`Incomplete results: part of the data is unreachable`).
- `central` recovered before replay returns `X-Read-Source: central`, `X-Read-Freshness: catching-up` (`Results may be out of date`).
- Partial replay on `odd` leaves `X-Read-Freshness: catching-up` on `central` until `odd -> central` replay finishes, then transitions to `current` with `/api/recovery/status` showing `partially_applied: 1` (`central`) and `applied: 1` (`odd`).
- Disabling `odd` while `central` is healthy forces `X-Read-Freshness: unverified` (`Could not confirm results are up to date`).

## 3. Remaining Known Limits / Audit Notes (Non-Blocking for Review)
1. **Non-atomic cross-DB target commit + settlement & wall-clock ordering:** Documented in `docs/REPLICATION_DESIGN.md` (`1b98b2c` and `62e4c0d`). Severe backwards clock jumps between writes could still invert `created_at` ordering.
2. **Conservative single-row `catchUpStatus`:** `GET /api/orders/:id` for an even order checks both `odd` and `even` outboxes when `central` answers, so an outage on `odd` conservatively reports `unverified`.
3. **PR #39 branch sync needed after PR #38 merges:** Once PR #38 lands on `main`, PR #39 (`feat/incomplete-data-warning`) needs `main` merged in to pick up PR #36 and resolve the small `tests/recovery.unit.test.js` helper conflict.
