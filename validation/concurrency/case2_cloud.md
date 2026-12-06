# Case 2 — one writer with concurrent readers of the same order (cloud)

Generated 2026-12-06T06:18:51.924Z from commit `b1ad49b` on MySQL central 8.0.46-0ubuntu0.24.04.5, odd 8.0.46-0ubuntu0.24.04.5, even 8.0.46-0ubuntu0.24.04.5.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Reader copy | Trials | Dirty read | Non-repeatable read | Sees committed value | Blocked | Blocked (ms) | Replication held back (ms) | Copies match | Older replica | Valid |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ UNCOMMITTED | P1-DEL | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ UNCOMMITTED | P2 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ UNCOMMITTED | P2-DEL | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ UNCOMMITTED | P3 | writer's copy | 5 | 5/5 | 0/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ UNCOMMITTED | P3 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ UNCOMMITTED | P3-DEL | writer's copy | 5 | 5/5 | 0/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ UNCOMMITTED | P3-DEL | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ COMMITTED | P1 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ COMMITTED | P1-DEL | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ COMMITTED | P2 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ COMMITTED | P2-DEL | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ COMMITTED | P3 | writer's copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ COMMITTED | P3 | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ COMMITTED | P3-DEL | writer's copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| READ COMMITTED | P3-DEL | other copy | 5 | 0/5 | 5/5 | 5/5 | 0/5 | — | 0 ± 0 | 5/5 | 0/5 | 5/5 |
| REPEATABLE READ | P1 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 | 5/5 | 5/5 |
| REPEATABLE READ | P1-DEL | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 | 5/5 | 5/5 |
| REPEATABLE READ | P2 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 | 5/5 | 5/5 |
| REPEATABLE READ | P2-DEL | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 | 5/5 | 5/5 |
| REPEATABLE READ | P3 | writer's copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 | 5/5 | 5/5 |
| REPEATABLE READ | P3 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 | 5/5 | 5/5 |
| REPEATABLE READ | P3-DEL | writer's copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 | 5/5 | 5/5 |
| REPEATABLE READ | P3-DEL | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 0 ± 0 | 5/5 | 5/5 | 5/5 |
| SERIALIZABLE | P1 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1006 ± 1 | 5/5 | 0/5 | 5/5 |
| SERIALIZABLE | P1-DEL | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1006 ± 1 | 5/5 | 0/5 | 5/5 |
| SERIALIZABLE | P2 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1005 ± 0 | 5/5 | 0/5 | 5/5 |
| SERIALIZABLE | P2-DEL | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1004 ± 1 | 5/5 | 0/5 | 5/5 |
| SERIALIZABLE | P3 | writer's copy | 5 | 0/5 | 0/5 | 5/5 | 5/5 | 303.9 ± 0.6 | 1006 ± 1 | 5/5 | 0/5 | 5/5 |
| SERIALIZABLE | P3 | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1006 ± 1 | 5/5 | 0/5 | 5/5 |
| SERIALIZABLE | P3-DEL | writer's copy | 5 | 0/5 | 0/5 | 5/5 | 5/5 | 303.9 ± 0.6 | 1006 ± 1 | 5/5 | 0/5 | 5/5 |
| SERIALIZABLE | P3-DEL | other copy | 5 | 0/5 | 0/5 | 0/5 | 0/5 | — | 1006 ± 1 | 5/5 | 0/5 | 5/5 |

## Throughput by isolation level

8 workers × 30 s over 20 orders; 70% reads, 30% writes; 5 trial(s) per level. Confirmed-consistent tx/s counts only reads plus writes with confirmed replication (`applied`); unconfirmed writes are excluded and reported separately alongside local-commit tx/s.

| Level | Confirmed tx/s (mean ± sd) | Local commit tx/s (mean ± sd) | p50 / p95 (ms) | Write p95 (ms) | Lock timeouts / retries | Errors | Integrity issues (div/miss/mispl/val) | Blocking per run (ms) | Consistent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 736.8 ± 61.7 | 736.8 ± 61.7 | 1.69 ± 0.05 / 39.00 ± 1.69 | 83.42 ± 18.50 | 0 / 0 | none | 0 (0/0/0/0) | 0 | no (dirty read observed) |
| READ COMMITTED | 738.6 ± 53.1 | 738.6 ± 53.1 | 1.66 ± 0.03 / 38.76 ± 1.38 | 85.22 ± 16.76 | 0 / 0 | none | 0 (0/0/0/0) | 0 | yes |
| REPEATABLE READ | 731.8 ± 51.8 | 731.8 ± 51.8 | 1.65 ± 0.03 / 38.76 ± 1.12 | 88.53 ± 16.40 | 0 / 0 | none | 0 (0/0/0/0) | 0 | yes |
| SERIALIZABLE | 728.6 ± 50.5 | 728.6 ± 50.5 | 1.73 ± 0.04 / 38.44 ± 1.63 | 87.38 ± 14.56 | 0 / 0 | none | 0 (0/0/0/0) | 1107 | yes |

**Selected level:** READ COMMITTED. READ COMMITTED, REPEATABLE READ, SERIALIZABLE are statistically tied on throughput (within one combined standard deviation of READ COMMITTED), so the one that blocks readers and replication the least is chosen. Mean blocking per run: READ COMMITTED 0 ms, REPEATABLE READ 0 ms, SERIALIZABLE 1107 ms.

> **Preliminary single-case heuristic only:** Final system-wide isolation-level selection depends on Cases 1, 2, and 3 combined and is deferred to Issue #24.
