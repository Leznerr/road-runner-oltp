> **[SUPERSEDED HISTORICAL RECORD]** Preserved as the `2026-12-04` PR #36 baseline validation record (`7b1abfe`). Superseded on `main` @ `5347fec` by [ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md](ISSUE17_AND_18_CONSOLIDATED_VALIDATION_REPORT.md).

# PR #36 Final Validation Evidence (Code Baseline `7b1abfe`)

- **Branch:** `ops/issue19-cloud-deploy-prep`
- **Verified Code Baseline Commit:** `7b1abfe65bb129faf3678ee01a67898d04fc1c87` (includes strict DML-only `roadrunner_peer` verification `42af70d` + `a681b1a` + latest `main` / PR `#37` `4d70c88`)
- **Validation Date:** 2026-12-04 (Asia/Manila)
- **Status:** **READY FOR PEER APPROVAL & MERGE** (zero edits to `src/`, `deploy/`, `scripts/`, `tests/`, or `package.json` after `7b1abfe`; CCS Cloud deployment execution remains held pending `#14–#18`, `#28`, and PR approval).

## Summary of Executed Checks (`pr36_final_7b1abfe_validation.txt`)

| Verification Check | Observed Result |
|---|---|
| `npm run build` | Passed (`tailwindcss v4.3.5`) |
| `npm test` | **145/145 passed** (`0` fail, `0` skip) |
| `npm run test:integration` | **16/16 passed** (`0` fail, `0` skip) |
| `npm run verify:nodes` | **`ALL_THREE_NODES_VERIFIED`** (`20,000` / `10,000` / `10,000`, `0` overlap, `20,000/20,000` match) |
| `npm run migrate:recovery -- --check-only` | **`CHECK_RECOVERY_OK`** (all 3 nodes: `13` cols, `InnoDB`, `utf8mb4_0900_ai_ci`) |
| `npm run verify:cloud -- --check-migrations` | **`REQUIRED_MIGRATIONS_PRESENT`** and **`ALL_THREE_NODES_VERIFIED`** |
| `npm audit` | **`0` vulnerabilities** |
| `verify_dml_recovery_e2e.mjs` (3-container MySQL `8.0.46`, DML-only `SELECT, INSERT, UPDATE, DELETE` peers) | **`PASS`** (`healthyAllReachable: true`, failover replay into DML-only `odd` `applied: 1`, degraded replay from DML-only `odd` to `central` `applied: 1`, `ERROR 1142` missing-table reject & retry pass) |
| `verify_deploy_dryrun.mjs` (fresh install + prune + special-char passwords + local-DB-stopped live app + malformed `RecoveryLog`) | **`PASS`** (`25,145` B CSS, `tailwindcss` pruned, `GET /` `200`, `/health` `503` `central: unavailable` / `odd,even: reachable`, `/api/orders` `200` `X-Read-Source: fragments`, `/api/reports` `200`, `PATCH /api/orders/1` `200` degraded on `odd` with `recovery: { logged: true, logNode: "odd", seq: 1, targetNode: "central" }`, malformed `RecoveryLog` rejected) |
| Canonical SHA-256 Fingerprints | Verified unchanged (`sql/01_schema.sql`, `datasets/node*.sql`) |
