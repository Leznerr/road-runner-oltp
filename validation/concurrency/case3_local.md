# Case 3 — concurrent writers to the same order (local)

Generated 2026-12-01T07:21:54.809Z from commit `f08ffdf` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **test stand-in (Role C replication not yet integrated)**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Writers (served by → wrote) | Trials | Serialized | Lost update | Copies match | W2 lock wait (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central → central, odd → odd | 5 | 5/5 | 0/5 | 5/5 | 314.2 ± 1.0 |
| READ UNCOMMITTED | P2 | odd → odd, even → central | 5 | 5/5 | 0/5 | 5/5 | 313.2 ± 2.3 |
| READ UNCOMMITTED | P3 | odd → odd, odd → odd | 5 | 5/5 | 0/5 | 5/5 | 314.2 ± 1.5 |
| READ COMMITTED | P1 | central → central, odd → odd | 5 | 5/5 | 0/5 | 5/5 | 313.0 ± 1.0 |
| READ COMMITTED | P2 | odd → odd, even → central | 5 | 5/5 | 0/5 | 5/5 | 312.9 ± 3.0 |
| READ COMMITTED | P3 | odd → odd, odd → odd | 5 | 5/5 | 0/5 | 5/5 | 312.5 ± 1.0 |
| REPEATABLE READ | P1 | central → central, odd → odd | 5 | 5/5 | 0/5 | 5/5 | 313.2 ± 1.8 |
| REPEATABLE READ | P2 | odd → odd, even → central | 5 | 5/5 | 0/5 | 5/5 | 312.1 ± 1.3 |
| REPEATABLE READ | P3 | odd → odd, odd → odd | 5 | 5/5 | 0/5 | 5/5 | 312.3 ± 3.4 |
| SERIALIZABLE | P1 | central → central, odd → odd | 5 | 5/5 | 0/5 | 5/5 | 314.3 ± 1.0 |
| SERIALIZABLE | P2 | odd → odd, even → central | 5 | 5/5 | 0/5 | 5/5 | 316.4 ± 7.1 |
| SERIALIZABLE | P3 | odd → odd, odd → odd | 5 | 5/5 | 0/5 | 5/5 | 313.8 ± 2.0 |

## Control group: the same writers without the coordinator

These are plain local transactions with no global lock. Each writer reads the order, then writer 1 adds 1 and writer 2 adds 10 to the value it read, so the correct serial result is +11. Two writers on the same copy test what the isolation level alone prevents. Writers on different copies show that local isolation cannot coordinate across sites.

| Level | Run | Writers | Trials | Lost update | Aborted (code) | Copies diverged | Final values (expected +11) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + even (different copies) | 5 | 5/5 | 0/5 | 5/5 | central +1, even +10 |
| READ UNCOMMITTED | P2 | even + central (different copies) | 5 | 5/5 | 0/5 | 5/5 | even +1, central +10 |
| READ UNCOMMITTED | P3 | even + even (same copy) | 5 | 5/5 | 0/5 | n/a (one copy) | even +10 |
| READ COMMITTED | P1 | central + even (different copies) | 5 | 5/5 | 0/5 | 5/5 | central +1, even +10 |
| READ COMMITTED | P2 | even + central (different copies) | 5 | 5/5 | 0/5 | 5/5 | even +1, central +10 |
| READ COMMITTED | P3 | even + even (same copy) | 5 | 5/5 | 0/5 | n/a (one copy) | even +10 |
| REPEATABLE READ | P1 | central + even (different copies) | 5 | 5/5 | 0/5 | 5/5 | central +1, even +10 |
| REPEATABLE READ | P2 | even + central (different copies) | 5 | 5/5 | 0/5 | 5/5 | even +1, central +10 |
| REPEATABLE READ | P3 | even + even (same copy) | 5 | 5/5 | 0/5 | n/a (one copy) | even +10 |
| SERIALIZABLE | P1 | central + even (different copies) | 5 | 5/5 | 0/5 | 5/5 | central +1, even +10 |
| SERIALIZABLE | P2 | even + central (different copies) | 5 | 5/5 | 0/5 | 5/5 | even +1, central +10 |
| SERIALIZABLE | P3 | even + even (same copy) | 5 | 0/5 | 5/5 (ER_LOCK_DEADLOCK) | n/a (one copy) | even +1 |
