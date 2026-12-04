# Case 1 — concurrent reads of the same order (local)

Generated 2026-12-04T16:55:31.531Z from commit `bae232f` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Placement | Trials | Valid (all checks) | Overlapped | All 5 fields matched | Placed correctly | Read time (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.86 ± 0.27 | 5/5 |
| READ UNCOMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.78 ± 0.24 | 5/5 |
| READ UNCOMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.75 ± 0.34 | 5/5 |
| READ COMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.83 ± 0.53 | 5/5 |
| READ COMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.81 ± 0.26 | 5/5 |
| READ COMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.91 ± 0.43 | 5/5 |
| REPEATABLE READ | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 1.01 ± 0.89 | 5/5 |
| REPEATABLE READ | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.66 ± 0.11 | 5/5 |
| REPEATABLE READ | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.88 ± 0.71 | 5/5 |
| SERIALIZABLE | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 1.20 ± 0.82 | 5/5 |
| SERIALIZABLE | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.58 ± 0.07 | 5/5 |
| SERIALIZABLE | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.67 ± 0.16 | 5/5 |
