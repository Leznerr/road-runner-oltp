# Case 2 — one writer with concurrent readers of the same order (local)

Generated 2026-12-01T05:24:10.596Z from commit `a07c05e` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **test stand-in (Role C replication not yet integrated)**. Lock timeout 5 s.

## Runs

| Level | Run | Writer node | Reader node | Read #1 | Read #2 | Blocked (ms) | Dirty read | Non-repeatable | Sees committed value | Replication blocked (ms) | Writer lock wait (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central | odd | 100 | 1100 | 0 | no | yes | yes | 0 | 0.33 | yes |
| READ UNCOMMITTED | P2 | even | central | 100 | 1100 | 0 | no | yes | yes | 0 | 1.3 | yes |
| READ UNCOMMITTED | P3 | central | central (same copy) | 1100 | 1100 | 0 | yes | no | yes | 0 | 0.26 | yes |
| READ UNCOMMITTED | P3 | central | odd | 100 | 1100 | 0 | no | yes | yes | 0 | 0.26 | yes |
| READ COMMITTED | P1 | central | even | 100 | 1100 | 0 | no | yes | yes | 0 | 0.21 | yes |
| READ COMMITTED | P2 | odd | central | 100 | 1100 | 0 | no | yes | yes | 0 | 0.2 | yes |
| READ COMMITTED | P3 | central | central (same copy) | 100 | 1100 | 0 | no | yes | yes | 0 | 0.22 | yes |
| READ COMMITTED | P3 | central | even | 100 | 1100 | 0 | no | yes | yes | 0 | 0.22 | yes |
| REPEATABLE READ | P1 | central | odd | 100 | 100 | 0 | no | no | no | 0 | 0.23 | yes |
| REPEATABLE READ | P2 | even | central | 100 | 100 | 0 | no | no | no | 0 | 0.2 | yes |
| REPEATABLE READ | P3 | central | central (same copy) | 100 | 100 | 0 | no | no | no | 0 | 0.24 | yes |
| REPEATABLE READ | P3 | central | odd | 100 | 100 | 0 | no | no | no | 0 | 0.24 | yes |
| SERIALIZABLE | P1 | central | even | 100 | 100 | 0 | no | no | no | 1010 | 0.23 | yes |
| SERIALIZABLE | P2 | odd | central | 100 | 100 | 0 | no | no | no | 1010 | 0.64 | yes |
| SERIALIZABLE | P3 | central | central (same copy) | 1100 | 1100 | 304.66 | no | no | yes | 1007 | 0.61 | yes |
| SERIALIZABLE | P3 | central | even | 100 | 100 | 0 | no | no | no | 1007 | 0.61 | yes |

## Throughput by isolation level

8 workers × 10 s over 20 orders; 70% reads, 30% writes.

| Level | tx/s | Writes/s | p50 (ms) | p95 (ms) | Write p95 (ms) | Retries | Errors | Divergent rows | Consistent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 2015.1 | 596.1 | 1.61 | 12.13 | 15.73 | 0 | none | 0 | no (dirty read observed) |
| READ COMMITTED | 1887.4 | 581.4 | 1.68 | 12.83 | 16.86 | 0 | none | 0 | yes |
| REPEATABLE READ | 1871.7 | 556.7 | 1.72 | 13.05 | 17.29 | 0 | none | 0 | yes |
| SERIALIZABLE | 1875.3 | 568.6 | 1.74 | 12.65 | 16.35 | 0 | none | 0 | yes |

**Selected level:** READ COMMITTED — the highest-throughput level with no dirty reads, lost updates, or diverged copies.
