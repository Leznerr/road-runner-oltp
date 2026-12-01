# Case 1 — concurrent reads of the same order (local)

Generated 2026-12-01T07:21:54.166Z from commit `f08ffdf` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **test stand-in (Role C replication not yet integrated)**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Placement | Trials | All readers saw the committed value | Read time (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + fragment readers | 5 | 5/5 | 0.36 ± 0.17 | 5/5 |
| READ UNCOMMITTED | P2 | two fragment readers | 5 | 5/5 | 0.30 ± 0.09 | 5/5 |
| READ UNCOMMITTED | P3 | two central readers | 5 | 5/5 | 0.26 ± 0.06 | 5/5 |
| READ COMMITTED | P1 | central + fragment readers | 5 | 5/5 | 0.24 ± 0.02 | 5/5 |
| READ COMMITTED | P2 | two fragment readers | 5 | 5/5 | 0.26 ± 0.04 | 5/5 |
| READ COMMITTED | P3 | two central readers | 5 | 5/5 | 0.23 ± 0.02 | 5/5 |
| REPEATABLE READ | P1 | central + fragment readers | 5 | 5/5 | 0.22 ± 0.04 | 5/5 |
| REPEATABLE READ | P2 | two fragment readers | 5 | 5/5 | 0.23 ± 0.03 | 5/5 |
| REPEATABLE READ | P3 | two central readers | 5 | 5/5 | 0.23 ± 0.02 | 5/5 |
| SERIALIZABLE | P1 | central + fragment readers | 5 | 5/5 | 0.24 ± 0.04 | 5/5 |
| SERIALIZABLE | P2 | two fragment readers | 5 | 5/5 | 0.22 ± 0.01 | 5/5 |
| SERIALIZABLE | P3 | two central readers | 5 | 5/5 | 0.23 ± 0.02 | 5/5 |
