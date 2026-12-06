# Case 1 — concurrent reads of the same order (local)

Generated 2026-12-06T03:57:37.543Z from commit `5347fec` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Placement | Trials | Valid (all checks) | Overlapped | All 5 fields matched | Placed correctly | Read time (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 2.82 ± 4.53 | 5/5 |
| READ UNCOMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.97 ± 0.55 | 5/5 |
| READ UNCOMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.96 ± 0.83 | 5/5 |
| READ COMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.58 ± 0.08 | 5/5 |
| READ COMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.73 ± 0.14 | 5/5 |
| READ COMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.66 ± 0.09 | 5/5 |
| REPEATABLE READ | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.57 ± 0.07 | 5/5 |
| REPEATABLE READ | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.61 ± 0.08 | 5/5 |
| REPEATABLE READ | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.67 ± 0.17 | 5/5 |
| SERIALIZABLE | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.57 ± 0.08 | 5/5 |
| SERIALIZABLE | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.61 ± 0.11 | 5/5 |
| SERIALIZABLE | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.57 ± 0.08 | 5/5 |
