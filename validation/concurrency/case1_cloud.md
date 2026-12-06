# Case 1 — concurrent reads of the same order (cloud)

Generated 2026-12-06T04:44:18.075Z from commit `b1ad49b` on MySQL central 8.0.46-0ubuntu0.24.04.5, odd 8.0.46-0ubuntu0.24.04.5, even 8.0.46-0ubuntu0.24.04.5.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Placement | Trials | Valid (all checks) | Overlapped | All 5 fields matched | Placed correctly | Read time (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.57 ± 0.32 | 5/5 |
| READ UNCOMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.48 ± 0.21 | 5/5 |
| READ UNCOMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.61 ± 0.35 | 5/5 |
| READ COMMITTED | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.35 ± 0.23 | 5/5 |
| READ COMMITTED | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.40 ± 0.10 | 5/5 |
| READ COMMITTED | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.31 ± 0.22 | 5/5 |
| REPEATABLE READ | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.26 ± 0.11 | 5/5 |
| REPEATABLE READ | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.33 ± 0.05 | 5/5 |
| REPEATABLE READ | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.13 ± 0.02 | 5/5 |
| SERIALIZABLE | P1 | central + fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.29 ± 0.09 | 5/5 |
| SERIALIZABLE | P2 | two fragment readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.34 ± 0.03 | 5/5 |
| SERIALIZABLE | P3 | two central readers | 5 | 5/5 | 5/5 | 5/5 | 5/5 | 0.14 ± 0.03 | 5/5 |
