# Case 3 — concurrent writers to the same order (local)

Generated 2026-12-02T19:06:27.851Z from commit `588c897` on MySQL central 8.0.46, odd 8.0.46, even 8.0.46.
Replication during this run: **Role C replication module**. Lock timeout 5 s. Each placement × level was run **5** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Writers (op: served by → wrote ⇒ replicated to) | Trials | Serialized | Lost update | Copies correct | W2 lock wait (ms) | Pass |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 328.7 ± 8.8 | 5/5 |
| READ UNCOMMITTED | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 323.6 ± 5.3 | 5/5 |
| READ UNCOMMITTED | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 322.5 ± 5.9 | 5/5 |
| READ UNCOMMITTED | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 329.8 ± 3.4 | 5/5 |
| READ UNCOMMITTED | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 5 | 5/5 | 0/5 | 5/5 | — | 5/5 |
| READ COMMITTED | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 324.7 ± 3.9 | 5/5 |
| READ COMMITTED | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 324.3 ± 5.4 | 5/5 |
| READ COMMITTED | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 318.8 ± 4.4 | 5/5 |
| READ COMMITTED | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 324.9 ± 8.0 | 5/5 |
| READ COMMITTED | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 5 | 5/5 | 0/5 | 5/5 | — | 5/5 |
| REPEATABLE READ | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 320.9 ± 5.8 | 5/5 |
| REPEATABLE READ | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 325.1 ± 6.7 | 5/5 |
| REPEATABLE READ | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 327.2 ± 7.9 | 5/5 |
| REPEATABLE READ | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 322.7 ± 4.5 | 5/5 |
| REPEATABLE READ | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 5 | 5/5 | 0/5 | 5/5 | — | 5/5 |
| SERIALIZABLE | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 323.5 ± 6.6 | 5/5 |
| SERIALIZABLE | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 327.7 ± 5.7 | 5/5 |
| SERIALIZABLE | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 5 | 5/5 | 0/5 | 5/5 | 324.3 ± 6.1 | 5/5 |
| SERIALIZABLE | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 5 | 5/5 | 0/5 | 5/5 | 326.9 ± 7.1 | 5/5 |
| SERIALIZABLE | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 5 | 5/5 | 0/5 | 5/5 | — | 5/5 |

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
