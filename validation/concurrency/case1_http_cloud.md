# Case 1 HTTP App Verification (cloud)

- **Generated:** 2026-12-06T04:44:35.954Z | **Commit:** `d0d9a49` | **Timeout:** 10000 ms
- **Evidence Scope:** Verifies concurrent HTTP reads through three separate deployed Express application instances (identified via /health application.nodeId). Under healthy operation, all instances route reads to Node 1 (X-Read-Source: central). Cross-database SQL transaction overlap and @@transaction_isolation checks are measured separately by scripts/concurrency/run.js (--case 1).
- **Verified App Identities:** `central` (http://127.0.0.1:3001), `odd` (http://127.0.0.1:3002), `even` (http://127.0.0.1:3003)
- **Summary:** 20 pairs (15 cross-app, 20 overlapped in wall-clock window), all matched expected 5-field rows: `true`

| Scenario | Trials | All Match | Strictly Overlapped | Sample Source/Freshness |
|---|---:|---:|---:|---|
| central + odd apps reading odd order (id=1) | 5 | 5/5 | 5/5 | central:central/current, odd:central/current |
| central + even apps reading even order (id=2) | 5 | 5/5 | 5/5 | central:central/current, even:central/current |
| odd + even apps reading odd order (id=1) | 5 | 5/5 | 5/5 | odd:central/current, even:central/current |
| same-app control (central + central) (id=1) | 5 | 5/5 | 5/5 | central:central/current, central:central/current |
