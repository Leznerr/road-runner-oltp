# Case 1 HTTP App Verification (local)

- **Generated:** 2026-12-04T12:43:20.305Z | **Commit:** `184af97`
- **Mode:** Overlapping live Express app HTTP `GET /api/orders/:id` reads (separate from SQL harness isolation sweeps)
- **Summary:** 12 pairs (9 cross-app, 12 strictly overlapped in wall-clock window), all matched expected 5-field rows: `true`

| Scenario | Trials | All Match | Strictly Overlapped | Sample Source/Freshness |
|---|---:|---:|---:|---|
| central + odd apps reading odd order (id=1) | 3 | 3/3 | 3/3 | central:central/current, odd:central/current |
| central + even apps reading even order (id=2) | 3 | 3/3 | 3/3 | central:central/current, even:central/current |
| odd + even apps reading odd order (id=1) | 3 | 3/3 | 3/3 | odd:central/current, even:central/current |
| same-app control (central + central) (id=1) | 3 | 3/3 | 3/3 | central:central/current, central:central/current |
