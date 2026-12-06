# Case 2 HTTP App Verification (cloud)

- **Generated:** 2026-12-06T06:29:55.849Z | **Commit:** `e7f0c03` | **Timeout:** 10000 ms
- **Evidence Scope:** Exercises concurrent HTTP PATCH/DELETE + GET requests through three separate live Express app instances (verified via /health application.nodeId) in both write/replication directions (central -> fragment and fragment -> central) for odd and even orders. SQL-level uncommitted hold and 4-isolation-level matrix checks are measured separately by scripts/concurrency/run.js (--case 2).
- **Verified App Identities:** `central` (http://127.0.0.1:3001), `odd` (http://127.0.0.1:3002), `even` (http://127.0.0.1:3003)
- **Summary:** 24/24 passed (12 update + 12 delete), writer directions verified 24/24, post-write 3-node convergence 24/24, HTTP wall-clock overlaps 24/24, uncleaned fixtures 0

| Scenario | Op | Direction | Trials | Pass | Writer & Replication Applied | Readers Valid | 3-App Post-Converged | Overlapped |
|---|---|---|---:|---:|---:|---:|---:|---:|
| update odd via central (central -> odd) + concurrent GETs | update | central -> odd | 3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| update odd via odd (odd -> central) + concurrent GETs | update | odd -> central | 3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| delete odd via central (central -> odd) + concurrent GETs | delete | central -> odd | 3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| delete odd via odd (odd -> central) + concurrent GETs | delete | odd -> central | 3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| update even via central (central -> even) + concurrent GETs | update | central -> even | 3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| update even via even (even -> central) + concurrent GETs | update | even -> central | 3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| delete even via central (central -> even) + concurrent GETs | delete | central -> even | 3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| delete even via even (even -> central) + concurrent GETs | delete | even -> central | 3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
