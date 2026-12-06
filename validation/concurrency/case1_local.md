# Case 1 — concurrent reads of the same order (local)

Generated 2026-12-06T03:22:48.132Z from commit `755c881` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Placement | Trials | Valid (all checks) | Overlapped | All 5 fields matched | Placed correctly | Read time (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 1.30 ± 0.89 | 5/5 |
| READ UNCOMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 1.10 ± 0.40 | 5/5 |
| READ UNCOMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 1.12 ± 0.48 | 5/5 |
| READ COMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.61 ± 0.11 | 5/5 |
| READ COMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.68 ± 0.28 | 5/5 |
| READ COMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 1.29 ± 1.37 | 5/5 |
| REPEATABLE READ | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.53 ± 0.05 | 5/5 |
| REPEATABLE READ | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.71 ± 0.38 | 5/5 |
| REPEATABLE READ | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.53 ± 0.05 | 5/5 |
| SERIALIZABLE | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.82 ± 0.23 | 5/5 |
| SERIALIZABLE | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.60 ± 0.09 | 5/5 |
| SERIALIZABLE | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.65 ± 0.16 | 5/5 |
