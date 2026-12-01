# Case 2 — one writer with concurrent readers of the same order (local)

Generated 2026-12-01T05:01:13.918Z from commit `71a9277` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **test stand-in (Role C replication not yet integrated)**. Lock timeout 5 s.

## Runs

| Level | Run | Writer node | Reader node | Read #1 | Read #2 | Blocked (ms) | Dirty read | Non-repeatable | Sees committed value | Replication blocked (ms) | Writer lock wait (ms) | Copies match |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central | odd | 100 | 1100 | 0 | no | yes | yes | 0 | 0.38 | yes |
| READ UNCOMMITTED | P2 | even | central | 100 | 1100 | 0 | no | yes | yes | 0 | 0.23 | yes |
| READ UNCOMMITTED | P3 | central | central (same copy) | 1100 | 1100 | 0 | yes | no | yes | 0 | 0.22 | yes |
| READ UNCOMMITTED | P3 | central | odd | 100 | 1100 | 0 | no | yes | yes | 0 | 0.22 | yes |
| READ COMMITTED | P1 | central | even | 100 | 1100 | 0 | no | yes | yes | 0 | 0.19 | yes |
| READ COMMITTED | P2 | odd | central | 100 | 1100 | 0 | no | yes | yes | 0 | 0.18 | yes |
| READ COMMITTED | P3 | central | central (same copy) | 100 | 1100 | 0 | no | yes | yes | 0 | 0.18 | yes |
| READ COMMITTED | P3 | central | even | 100 | 1100 | 0 | no | yes | yes | 0 | 0.18 | yes |
| REPEATABLE READ | P1 | central | odd | 100 | 100 | 0 | no | no | no | 0 | 0.21 | yes |
| REPEATABLE READ | P2 | even | central | 100 | 100 | 0 | no | no | no | 0 | 0.18 | yes |
| REPEATABLE READ | P3 | central | central (same copy) | 100 | 100 | 0 | no | no | no | 0 | 0.18 | yes |
| REPEATABLE READ | P3 | central | odd | 100 | 100 | 0 | no | no | no | 0 | 0.18 | yes |
| SERIALIZABLE | P1 | central | even | 100 | 100 | 0 | no | no | no | 1009 | 0.22 | yes |
| SERIALIZABLE | P2 | odd | central | 100 | 100 | 0 | no | no | no | 1009 | 0.35 | yes |
| SERIALIZABLE | P3 | central | central (same copy) | 1100 | 1100 | 305.42 | no | no | yes | 1007 | 0.54 | yes |
| SERIALIZABLE | P3 | central | even | 100 | 100 | 0 | no | no | no | 1007 | 0.54 | yes |

## Throughput by isolation level

4 workers × 10 s over 20 orders; 70% reads, 30% writes.

| Level | tx/s | Writes/s | p50 (ms) | p95 (ms) | Write p95 (ms) | Retries | Errors | Divergent rows | Consistent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 1487.5 | 452.2 | 1.18 | 6.71 | 9.12 | 0 | none | 0 | no (dirty read observed) |
| READ COMMITTED | 1537.7 | 459.4 | 1.16 | 6.48 | 8.45 | 0 | none | 0 | yes |
| REPEATABLE READ | 1507.9 | 451.2 | 1.19 | 6.56 | 8.72 | 0 | none | 0 | yes |
| SERIALIZABLE | 1516.5 | 451.8 | 1.19 | 6.53 | 8.34 | 0 | none | 0 | yes |

**Selected level:** READ COMMITTED — the highest-throughput level with no dirty reads, lost updates, or diverged copies.
