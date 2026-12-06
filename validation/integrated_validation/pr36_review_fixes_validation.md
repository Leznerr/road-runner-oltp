> **[SUPERSEDED HISTORICAL RECORD]** Preserved as the `2026-12-04` PR #36 code-review fixes snapshot. Superseded on `main` @ `5347fec` by [ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md](ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md).

# PR #36 Code-Review Fixes & Dry-Run Validation Record

- **Branch:** `ops/issue19-cloud-deploy-prep`
- **Audit Date:** 2026-12-04 (Asia/Manila)

## 1. Review Findings Resolved

1. **Build before prune (`deploy/README.md`):**
   - Replaced `npm ci --omit=dev && npm run build` across deploy, update, and rollback instructions with `npm ci && npm run build && npm prune --omit=dev` so `@tailwindcss/cli` / `tailwindcss` are present for `npm run build` and pruned afterwards.
2. **Removed hard `Requires=mysql.service` dependency (`deploy/roadrunner.service`, `deploy/README.md`):**
   - Kept startup ordering (`After=network-online.target mysql.service`) while removing `Requires=mysql.service` so stopping local MySQL leaves the web app available to serve surviving peers. Verified `systemd-analyze verify` on `stadvdb-s01-02-server0`.
3. **Strict `checkScopedGrants()` (`scripts/verify-cloud-nodes.js` & `tests/deploy.scripts.test.js`):**
   - Replaced whole-string regex checks with line-by-line parsing: rejects mixed `GRANT USAGE ON *.*` + global privileges (`ALL PRIVILEGES`/`SELECT ON *.*`), rejects `WITH GRANT OPTION`, rejects unrelated database/table scopes, and requires all four DML privileges (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) on `<database>.*`.
4. **Safe special-character env-file serialization (`deploy/prepare-node-env.js`, `deploy/prepare-node-env.sh`, `tests/deploy.scripts.test.js`):**
   - Extracts `[client]` `.cnf` values without inline-comment truncation and serializes values in `'...'` (verbatim in both systemd `EnvironmentFile=` and Node `process.loadEnvFile()`) or `"..."` (when single quote is present without `"\`$`), rejecting control/newline characters and ambiguous combinations without echoing secrets. Verified `bash -n` on `stadvdb-s01-02-server0`.
5. **Strengthened `RecoveryLog` validation & corrected rollback claims (`scripts/migrate-recovery.js`, `scripts/verify-cloud-nodes.js`, `deploy/README.md`):**
   - `inspectRecoveryTable` and `assertValidRecoverySchema` verify exact ordinal position, `COLUMN_TYPE`, `IS_NULLABLE`, `COLUMN_DEFAULT`, `auto_increment` on `seq`, and exact `NON_UNIQUE` + ordered index columns for `PRIMARY`, `ix_recovery_pending`, and `ix_recovery_order`; `verify-cloud-nodes.js --check-migrations` reuses the same check.
   - Removed unsupported "Zero Data Loss" rollback claims in `deploy/README.md` §5; documented write quiescing, pending-recovery reconciliation, and cross-version compatibility checks.
6. **Resolved intermittent `KILL` lock-loss race (`tests/db.integration.test.js`):**
   - Updated `killConnection()` to await thread exit in `information_schema.PROCESSLIST` (`ALIVE === 0`, 2000ms bounded wait) right after `KILL <id>` while keeping `assert.equal(await lockHolder(...), null)` intact with zero retry/weakening on lock assertions.

## 2. Isolated Verification Executed After Final Edits

- **Fresh-install, pruned-runtime & local-DB-stopped dry-run (`verify_deploy_dryrun.mjs`):**
  - Fresh copy without `node_modules` or `public/css/styles.css` ran `npm ci -> npm run build` (`25,145` bytes CSS) `-> npm prune --omit=dev` (`tailwindcss` removed; `express` & `mysql2` preserved).
  - `deploy/prepare-node-env.sh` executed via Git Bash with special-character passwords (`#`, `$`, `\`, `"`, `'`, `=`, `;`, trailing space) and zero credential leakage; MySQL `8.0.46` authenticated all three accounts.
  - Stopping local `central` MySQL left the pruned app running (`GET /` `200`, `/health` `503` with `central: unavailable`, `odd/even: reachable`, `/api/orders` `200` `X-Read-Source: fragments`, `/api/reports?type=summary` `200`, `PATCH /api/orders/1` `200` degraded on `odd`).
  - Live malformed `RecoveryLog` (`DROP INDEX ix_recovery_pending`) rejected loudly by `scripts/migrate-recovery.js --check-only`.
- **Integration stability check:** `npm run test:integration` passed **3/3 consecutive runs** (`16/16` each).
- **Complete final regression log:** [`pr36_review_fixes_regression.txt`](pr36_review_fixes_regression.txt) (`npm run build`, `npm test`, `npm run test:integration`, `npm run verify:nodes`, `npm run verify:cloud -- --check-migrations`, `npm audit`, and canonical SHA-256 verification).
