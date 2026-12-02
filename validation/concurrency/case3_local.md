# Case 3 — concurrent writers to the same order (local)

Generated 2026-12-02T14:14:49.648Z from commit `e39cbc6` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Writers (served by → wrote ⇒ replicated to) | Trials | Serialized | Lost update | Copies match | W2 lock wait (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central → central ⇒ odd, odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 334.0 ± 10.1 |
| READ UNCOMMITTED | P2 | odd → odd ⇒ central, even → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 326.4 ± 6.0 |
| READ UNCOMMITTED | P3 | odd → odd ⇒ central, odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 327.8 ± 13.5 |
| READ COMMITTED | P1 | central → central ⇒ odd, odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 329.4 ± 6.7 |
| READ COMMITTED | P2 | odd → odd ⇒ central, even → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 323.3 ± 4.1 |
| READ COMMITTED | P3 | odd → odd ⇒ central, odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 325.4 ± 7.9 |
| REPEATABLE READ | P1 | central → central ⇒ odd, odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 322.6 ± 5.8 |
| REPEATABLE READ | P2 | odd → odd ⇒ central, even → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 322.5 ± 3.3 |
| REPEATABLE READ | P3 | odd → odd ⇒ central, odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 326.7 ± 2.1 |
| SERIALIZABLE | P1 | central → central ⇒ odd, odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 328.7 ± 12.5 |
| SERIALIZABLE | P2 | odd → odd ⇒ central, even → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 326.8 ± 4.5 |
| SERIALIZABLE | P3 | odd → odd ⇒ central, odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 326.7 ± 3.6 |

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
