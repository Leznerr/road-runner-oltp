# Case 1 — concurrent reads of the same order (local)

Generated 2026-12-04T16:47:57.754Z from commit `701cc41` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Placement | Trials | Valid (all checks) | Overlapped | All 5 fields matched | Placed correctly | Read time (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.80 ± 0.25 | 5/5 |
| READ UNCOMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.70 ± 0.20 | 5/5 |
| READ UNCOMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.80 ± 0.30 | 5/5 |
| READ COMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.77 ± 0.21 | 5/5 |
| READ COMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 9.54 ± 18.70 | 5/5 |
| READ COMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.58 ± 0.08 | 5/5 |
| REPEATABLE READ | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.51 ± 0.04 | 5/5 |
| REPEATABLE READ | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.55 ± 0.08 | 5/5 |
| REPEATABLE READ | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.57 ± 0.13 | 5/5 |
| SERIALIZABLE | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.55 ± 0.10 | 5/5 |
| SERIALIZABLE | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.50 ± 0.04 | 5/5 |
| SERIALIZABLE | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.54 ± 0.06 | 5/5 |
