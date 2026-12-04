# Case 1 HTTP App Verification (local)

- **Generated:** 2026-12-04T13:20:22.483Z | **Commit:** `7b6490f` | **Timeout:** 10000 ms
- **Evidence Scope:** Verifies concurrent HTTP reads through three separate deployed Express application instances (identified via /health application.nodeId). Under healthy operation, all instances route reads to Node 1 (X-Read-Source: central). Cross-database SQL transaction overlap and @@transaction_isolation checks are measured separately by scripts/concurrency/run.js (--case 1).
- **Verified App Identities:** `central` (http://127.0.0.1:57338), `odd` (http://127.0.0.1:57339), `even` (http://127.0.0.1:57340)
- **Summary:** 12 pairs (9 cross-app, 12 overlapped in wall-clock window), all matched expected 5-field rows: `true`

| Scenario | Trials | All Match | Strictly Overlapped | Sample Source/Freshness |
|---|---:|---:|---:|---|
| central + odd apps reading odd order (id=1) | 3 | 3/3 | 3/3 | central:central/current, odd:central/current |
| central + even apps reading even order (id=2) | 3 | 3/3 | 3/3 | central:central/current, even:central/current |
| odd + even apps reading odd order (id=1) | 3 | 3/3 | 3/3 | odd:central/current, even:central/current |
| same-app control (central + central) (id=1) | 3 | 3/3 | 3/3 | central:central/current, central:central/current |
