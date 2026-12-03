# Case 2 — one writer with concurrent readers of the same order (local)

Generated 2026-12-03T15:53:50.063Z from commit `48c1932` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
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
| SERIALIZABLE | P1 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1019 ± 8 | 5/5 |
| SERIALIZABLE | P2 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1028 ± 10 | 5/5 |
| SERIALIZABLE | P3 | writer's copy | 5 | 0/5 | 0/5 | 5/5 | 5/5 | 320.6 ± 11.5 | 1021 ± 4 | 5/5 |
| SERIALIZABLE | P3 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1021 ± 4 | 5/5 |

## Throughput by isolation level

8 workers × 10 s over 20 orders; 70% reads, 30% writes; 5 trial(s) per level.

| Level | tx/s (mean ± sd) | p95 (ms) | Write p95 (ms) | Retries | Errors | Divergent rows | Blocking per run (ms) | Consistent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 199.1 ± 144.0 | 282.28 ± 173.99 | 386.29 ± 237.42 | 0 | none | 0 | 0 | no (dirty read observed) |
| READ COMMITTED | 69.0 ± 15.5 | 509.79 ± 105.36 | 666.78 ± 116.96 | 0 | none | 0 | 0 | yes |
| REPEATABLE READ | 116.4 ± 30.7 | 295.11 ± 25.55 | 408.27 ± 62.92 | 0 | none | 0 | 0 | yes |
| SERIALIZABLE | 370.7 ± 94.2 | 122.38 ± 38.25 | 149.07 ± 42.72 | 0 | none | 0 | 1130 | yes |

**Selected level:** SERIALIZABLE. It has the highest mean throughput of the consistent levels, and no other level is within one standard deviation.
