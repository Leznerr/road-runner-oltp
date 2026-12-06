# Case 2 — one writer with concurrent readers of the same order (local)

Generated 2026-12-06T03:57:40.524Z from commit `5347fec` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Reader copy | Trials | Dirty read | Non-repeatable read | Sees committed value | Blocked | Blocked (ms) | Replication held back (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 |
| READ UNCOMMITTED | P2 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 |
| READ UNCOMMITTED | P3 | writer's copy | 5 | 5/5 | 0/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 |
| READ UNCOMMITTED | P3 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 |
| READ COMMITTED | P1 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 |
| READ COMMITTED | P2 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 |
| READ COMMITTED | P3 | writer's copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 |
| READ COMMITTED | P3 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 |
| REPEATABLE READ | P1 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 |
| REPEATABLE READ | P2 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 |
| REPEATABLE READ | P3 | writer's copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 |
| REPEATABLE READ | P3 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 |
| SERIALIZABLE | P1 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1038 ± 30 | 5/5 |
| SERIALIZABLE | P2 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1018 ± 3 | 5/5 |
| SERIALIZABLE | P3 | writer's copy | 5 | 0/5 | 0/5 | 5/5 | 5/5 | 314.5 ± 3.7 | 1019 ± 4 | 5/5 |
| SERIALIZABLE | P3 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1019 ± 4 | 5/5 |

## Throughput by isolation level

8 workers × 3 s over 20 orders; 70% reads, 30% writes; 5 trial(s) per level.

| Level | tx/s (mean ± sd) | p95 (ms) | Write p95 (ms) | Retries | Errors | Divergent rows | Blocking per run (ms) | Consistent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 286.7 ± 72.9 | 123.05 ± 47.83 | 162.68 ± 52.02 | 0 | none | 0 | 0 | no (dirty read observed) |
| READ COMMITTED | 159.3 ± 129.8 | 410.04 ± 352.02 | 847.33 ± 1072.87 | 0 | none | 0 | 0 | yes |
| REPEATABLE READ | 246.7 ± 74.3 | 157.62 ± 50.85 | 203.33 ± 67.93 | 0 | none | 0 | 0 | yes |
| SERIALIZABLE | 340.1 ± 78.8 | 100.65 ± 45.62 | 133.52 ± 46.56 | 0 | none | 0 | 1130 | yes |

**Selected level:** REPEATABLE READ. READ COMMITTED, REPEATABLE READ, SERIALIZABLE are statistically tied on throughput (within one combined standard deviation of SERIALIZABLE), so the one that blocks readers and replication the least is chosen. Mean blocking per run: READ COMMITTED 0 ms, REPEATABLE READ 0 ms, SERIALIZABLE 1130 ms.
