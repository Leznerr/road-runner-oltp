# Case 2 — one writer with concurrent readers of the same order (cloud)

Generated 2026-12-06T06:44:49.379Z using harness commit `c1045d5` against deployed app commit `b1ad49b` on MySQL central 8.0.46-0ubuntu0.24.04.5, odd 8.0.46-0ubuntu0.24.04.5, even 8.0.46-0ubuntu0.24.04.5.
Replication during this run: **Role C replication module** (post-commit synchronous propagation attempted before returning the normal response; not atomic across both databases). Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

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

8 workers × 30 s over 20 orders; 70% reads, 30% writes; 5 trial(s) per level. Confirmed-consistent tx/s counts only reads whose observed values come from committed non-superseded ledger entries plus writes with confirmed propagation (`applied`); uncommitted/pre-commit, stale, or unconfirmed observations are excluded and classified separately.

| Level | Confirmed tx/s (mean ± sd) | Local commit tx/s (mean ± sd) | p50 / p95 (ms) | Write p95 (ms) | Ambiguous reads (pre-commit / stale / lag) | Lock timeouts / retries | Errors | Integrity issues (div/miss/mispl/val) | Blocking per run (ms) | Consistent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 714.5 ± 51.4 | 714.5 ± 51.4 | 1.73 ± 0.04 / 39.00 ± 1.44 | 86.49 ± 17.96 | 2427 / 0 / 532 | 0 / 0 | none | 0 (0/0/0/0) | 0 | no (dirty read observed) |
| READ COMMITTED | 728.4 ± 48.7 | 728.4 ± 48.7 | 1.66 ± 0.04 / 38.99 ± 1.25 | 88.62 ± 16.76 | 48 / 0 / 1925 | 0 / 0 | none | 0 (0/0/0/0) | 0 | yes |
| REPEATABLE READ | 727.7 ± 55.7 | 727.7 ± 55.7 | 1.67 ± 0.05 / 38.86 ± 1.38 | 90.07 ± 15.92 | 49 / 0 / 1891 | 0 / 0 | none | 0 (0/0/0/0) | 0 | yes |
| SERIALIZABLE | 719.7 ± 51.3 | 719.7 ± 51.3 | 1.75 ± 0.04 / 38.60 ± 2.27 | 88.38 ± 13.97 | 1116 / 0 / 200 | 0 / 0 | none | 0 (0/0/0/0) | 1107 | yes |

**Selected level:** READ COMMITTED. READ COMMITTED, REPEATABLE READ, SERIALIZABLE fall within one combined standard deviation of the highest mean throughput (READ COMMITTED), so the heuristic prefers the level that blocks readers and replication the least. Mean blocking per run: READ COMMITTED 0 ms, REPEATABLE READ 0 ms, SERIALIZABLE 1107 ms.

> **Preliminary single-case heuristic only:** Final system-wide isolation-level selection depends on Cases 1, 2, and 3 combined and is deferred to Issue #24.

> **Preserved prior benchmarks:** 1 prior benchmark batch(es) remain archived in `case2_cloud.json` (`preservedBenchmarks`).
