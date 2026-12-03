# Case 1 — concurrent reads of the same order (local)

Generated 2026-12-03T15:53:47.524Z from commit `48c1932` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Placement | Trials | All readers saw the committed value | Read time (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + fragment readers | 5 | 5/5 | 0.79 ± 0.38 | 5/5 |
| READ UNCOMMITTED | P2 | two fragment readers | 5 | 5/5 | 0.64 ± 0.16 | 5/5 |
| READ UNCOMMITTED | P3 | two central readers | 5 | 5/5 | 0.61 ± 0.19 | 5/5 |
| READ COMMITTED | P1 | central + fragment readers | 5 | 5/5 | 0.64 ± 0.13 | 5/5 |
| READ COMMITTED | P2 | two fragment readers | 5 | 5/5 | 0.57 ± 0.08 | 5/5 |
| READ COMMITTED | P3 | two central readers | 5 | 5/5 | 1.06 ± 1.05 | 5/5 |
| REPEATABLE READ | P1 | central + fragment readers | 5 | 5/5 | 0.54 ± 0.07 | 5/5 |
| REPEATABLE READ | P2 | two fragment readers | 5 | 5/5 | 0.48 ± 0.06 | 5/5 |
| REPEATABLE READ | P3 | two central readers | 5 | 5/5 | 0.54 ± 0.07 | 5/5 |
| SERIALIZABLE | P1 | central + fragment readers | 5 | 5/5 | 0.59 ± 0.14 | 5/5 |
| SERIALIZABLE | P2 | two fragment readers | 5 | 5/5 | 0.63 ± 0.19 | 5/5 |
| SERIALIZABLE | P3 | two central readers | 5 | 5/5 | 0.54 ± 0.05 | 5/5 |
