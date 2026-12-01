# Case 2 — one writer with concurrent readers of the same order (local)

Generated 2026-12-01T07:23:17.203Z from commit `f08ffdf` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **test stand-in (Role C replication not yet integrated)**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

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
| SERIALIZABLE | P1 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1007 ± 2 | 5/5 |
| SERIALIZABLE | P2 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1010 ± 1 | 5/5 |
| SERIALIZABLE | P3 | writer's copy | 5 | 0/5 | 0/5 | 5/5 | 5/5 | 307.6 ± 2.1 | 1011 ± 2 | 5/5 |
| SERIALIZABLE | P3 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1011 ± 2 | 5/5 |

## Throughput by isolation level

8 workers × 10 s over 20 orders; 70% reads, 30% writes; 5 trial(s) per level.

| Level | tx/s (mean ± sd) | p95 (ms) | Write p95 (ms) | Retries | Errors | Divergent rows | Blocking per run (ms) | Consistent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 1880.3 ± 100.9 | 13.10 ± 0.88 | 17.22 ± 1.27 | 0 | none | 0 | 0 | no (dirty read observed) |
| READ COMMITTED | 1895.9 ± 40.4 | 12.90 ± 0.30 | 16.87 ± 0.29 | 0 | none | 0 | 0 | yes |
| REPEATABLE READ | 1851.6 ± 36.9 | 13.22 ± 0.34 | 17.29 ± 0.47 | 0 | none | 0 | 0 | yes |
| SERIALIZABLE | 1837.8 ± 31.4 | 13.27 ± 0.43 | 17.33 ± 0.55 | 0 | none | 0 | 1112 | yes |

**Selected level:** READ COMMITTED. READ COMMITTED, REPEATABLE READ, SERIALIZABLE are statistically tied on throughput (within one combined standard deviation of READ COMMITTED), so the one that blocks readers and replication the least is chosen. Mean blocking per run: READ COMMITTED 0 ms, REPEATABLE READ 0 ms, SERIALIZABLE 1112 ms.
