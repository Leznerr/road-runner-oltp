# Case 3 — concurrent writers to the same order (local)

Generated 2026-12-03T15:58:36.262Z from commit `48c1932` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Writers (op: served by → wrote ⇒ replicated to) | Trials | Serialized | Lost update | Copies correct | W2 lock wait (ms) | Pass |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 376.5 ± 75.4 | 5/5 |
| READ UNCOMMITTED | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 5 | 5/5 | 0/5 | 5/5 | 375.6 ± 74.2 | 5/5 |
| READ UNCOMMITTED | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 330.1 ± 10.5 | 5/5 |
| READ UNCOMMITTED | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 5 | 5/5 | 0/5 | 5/5 | 328.4 ± 7.2 | 5/5 |
| READ UNCOMMITTED | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 5 | 5/5 | 0/5 | 5/5 | — | 5/5 |
| READ COMMITTED | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 330.5 ± 6.3 | 5/5 |
| READ COMMITTED | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 5 | 5/5 | 0/5 | 5/5 | 326.5 ± 3.7 | 5/5 |
| READ COMMITTED | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 333.3 ± 8.1 | 5/5 |
| READ COMMITTED | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 5 | 5/5 | 0/5 | 5/5 | 332.0 ± 4.5 | 5/5 |
| READ COMMITTED | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 5 | 5/5 | 0/5 | 5/5 | — | 5/5 |
| REPEATABLE READ | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 348.8 ± 40.3 | 5/5 |
| REPEATABLE READ | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 5 | 5/5 | 0/5 | 5/5 | 336.1 ± 8.4 | 5/5 |
| REPEATABLE READ | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 340.0 ± 17.0 | 5/5 |
| REPEATABLE READ | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 5 | 5/5 | 0/5 | 5/5 | 330.9 ± 9.4 | 5/5 |
| REPEATABLE READ | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 5 | 5/5 | 0/5 | 5/5 | — | 5/5 |
| SERIALIZABLE | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 328.9 ± 6.6 | 5/5 |
| SERIALIZABLE | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 5 | 5/5 | 0/5 | 5/5 | 339.5 ± 27.2 | 5/5 |
| SERIALIZABLE | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 331.6 ± 7.4 | 5/5 |
| SERIALIZABLE | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 5 | 5/5 | 0/5 | 5/5 | 333.1 ± 5.7 | 5/5 |
| SERIALIZABLE | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 5 | 5/5 | 0/5 | 5/5 | — | 5/5 |

## Control group: the same writers without the coordinator

These are plain local transactions with no global lock. Each writer reads the order, then writer 1 adds 1 and writer 2 adds 10 to the value it read, so the correct serial result is +11. Two writers on the same copy test what the isolation level alone prevents. Writers on different copies show that local isolation cannot coordinate across sites.

| Level | Run | Writers | Trials | Lost update | Aborted (code) | Copies diverged | Final values (expected +11) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + odd (different copies) | 5 | 5/5 | 0/5 | 5/5 | central +1, odd +10 |
| READ UNCOMMITTED | P2 | odd + central (different copies) | 5 | 5/5 | 0/5 | 5/5 | odd +1, central +10 |
| READ UNCOMMITTED | P3 | odd + odd (same copy) | 5 | 5/5 | 0/5 | n/a (one copy) | odd +10 |
| READ COMMITTED | P1 | central + odd (different copies) | 5 | 5/5 | 0/5 | 5/5 | central +1, odd +10 |
| READ COMMITTED | P2 | odd + central (different copies) | 5 | 5/5 | 0/5 | 5/5 | odd +1, central +10 |
| READ COMMITTED | P3 | odd + odd (same copy) | 5 | 5/5 | 0/5 | n/a (one copy) | odd +10 |
| REPEATABLE READ | P1 | central + odd (different copies) | 5 | 5/5 | 0/5 | 5/5 | central +1, odd +10 |
| REPEATABLE READ | P2 | odd + central (different copies) | 5 | 5/5 | 0/5 | 5/5 | odd +1, central +10 |
| REPEATABLE READ | P3 | odd + odd (same copy) | 5 | 5/5 | 0/5 | n/a (one copy) | odd +10 |
| SERIALIZABLE | P1 | central + odd (different copies) | 5 | 5/5 | 0/5 | 5/5 | central +1, odd +10 |
| SERIALIZABLE | P2 | odd + central (different copies) | 5 | 5/5 | 0/5 | 5/5 | odd +1, central +10 |
| SERIALIZABLE | P3 | odd + odd (same copy) | 5 | 0/5 | 5/5 (ER_LOCK_DEADLOCK) | n/a (one copy) | odd +1 |
