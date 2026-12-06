# Case 3 — concurrent writers to the same order (cloud)

Re-scored 2026-12-06T11:03:42.294Z from `case3_cloud.json` with the current PASS rules; no trial was re-run and the original files are unchanged. 0 verdict(s) changed. These trials predate five-field capture, so their copies were compared row-for-row with each other but against the expected deliveryRiderId only.

Generated 2026-12-06T09:19:34.435Z using harness commit `574e199` against deployed app commit `b1ad49b` on MySQL central 8.0.46-0ubuntu0.24.04.5, odd 8.0.46-0ubuntu0.24.04.5, even 8.0.46-0ubuntu0.24.04.5.
Replication during this run: **Role C replication module** (post-commit synchronous propagation attempted before returning the normal response; not atomic across both databases). Lock timeout 5 s. Each placement × level was run **3** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Writers (op: served by → wrote ⇒ replicated to) | Trials | Serialized | Lost update | Copies correct | W2 lock wait (ms) | Pass |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 314.0 ± 1.5 | 3/3 |
| READ UNCOMMITTED | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 315.1 ± 2.1 | 3/3 |
| READ UNCOMMITTED | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 3 | 3/3 | 0/3 | 3/3 | 312.3 ± 0.2 | 3/3 |
| READ UNCOMMITTED | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 3 | 3/3 | 0/3 | 3/3 | 313.3 ± 1.3 | 3/3 |
| READ UNCOMMITTED | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 3 | 3/3 | 0/3 | 3/3 | 311.8 ± 0.5 | 3/3 |
| READ UNCOMMITTED | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 3 | 3/3 | 0/3 | 3/3 | 311.8 ± 1.0 | 3/3 |
| READ UNCOMMITTED | P5 | delete: even → even ⇒ central, update: central → NOT_FOUND | 3 | 3/3 | 0/3 | 3/3 | — | 3/3 |
| READ UNCOMMITTED | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 3 | 3/3 | 0/3 | 3/3 | — | 3/3 |
| READ COMMITTED | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 312.6 ± 0.5 | 3/3 |
| READ COMMITTED | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 312.1 ± 0.7 | 3/3 |
| READ COMMITTED | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 3 | 3/3 | 0/3 | 3/3 | 311.5 ± 1.3 | 3/3 |
| READ COMMITTED | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 3 | 3/3 | 0/3 | 3/3 | 311.3 ± 0.8 | 3/3 |
| READ COMMITTED | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 3 | 3/3 | 0/3 | 3/3 | 311.8 ± 0.2 | 3/3 |
| READ COMMITTED | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 3 | 3/3 | 0/3 | 3/3 | 312.2 ± 0.2 | 3/3 |
| READ COMMITTED | P5 | delete: even → even ⇒ central, update: central → NOT_FOUND | 3 | 3/3 | 0/3 | 3/3 | — | 3/3 |
| READ COMMITTED | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 3 | 3/3 | 0/3 | 3/3 | — | 3/3 |
| REPEATABLE READ | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 312.7 ± 1.0 | 3/3 |
| REPEATABLE READ | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 312.3 ± 1.4 | 3/3 |
| REPEATABLE READ | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 3 | 3/3 | 0/3 | 3/3 | 312.1 ± 2.3 | 3/3 |
| REPEATABLE READ | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 3 | 3/3 | 0/3 | 3/3 | 310.9 ± 0.8 | 3/3 |
| REPEATABLE READ | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 3 | 3/3 | 0/3 | 3/3 | 312.3 ± 0.2 | 3/3 |
| REPEATABLE READ | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 3 | 3/3 | 0/3 | 3/3 | 310.1 ± 1.4 | 3/3 |
| REPEATABLE READ | P5 | delete: even → even ⇒ central, update: central → NOT_FOUND | 3 | 3/3 | 0/3 | 3/3 | — | 3/3 |
| REPEATABLE READ | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 3 | 3/3 | 0/3 | 3/3 | — | 3/3 |
| SERIALIZABLE | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 312.7 ± 1.0 | 3/3 |
| SERIALIZABLE | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 311.6 ± 0.6 | 3/3 |
| SERIALIZABLE | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 3 | 3/3 | 0/3 | 3/3 | 313.2 ± 1.6 | 3/3 |
| SERIALIZABLE | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 3 | 3/3 | 0/3 | 3/3 | 311.2 ± 0.6 | 3/3 |
| SERIALIZABLE | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 3 | 3/3 | 0/3 | 3/3 | 311.6 ± 0.5 | 3/3 |
| SERIALIZABLE | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 3 | 3/3 | 0/3 | 3/3 | 311.9 ± 1.0 | 3/3 |
| SERIALIZABLE | P5 | delete: even → even ⇒ central, update: central → NOT_FOUND | 3 | 3/3 | 0/3 | 3/3 | — | 3/3 |
| SERIALIZABLE | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 3 | 3/3 | 0/3 | 3/3 | — | 3/3 |

## Cross-node coverage per level

Counts only passing trials whose two writers were served by different nodes. A trial passes only when every check holds: the two transactions overlapped in time, they serialized and no change was lost, the global commit order matches the order the writers finished, the copies were equal before the trial and every copy ends equal to the expected serial row (or the row is gone from all of them), the row is absent from the other fragment, each committed write propagated, the commit/rollback outcomes match the serial expectation, and MySQL accepted the requested isolation level for each write. "Both committed on different nodes" counts trials where the two writes really committed on two databases; "Expected rejection" counts delete/update trials where the update was correctly rejected with NOT_FOUND. The ≥3 column uses only the first. Replication: post-commit synchronous propagation, attempted before the normal response returns; not atomic across both databases.

| Level | Cross-node trials passed | Both committed on different nodes | Expected rejection | Odd | Even | update/update | update/delete | delete/update | Directions | Errored trials | ≥3 cross-node commits |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 24/24 | 18 | 6 | 12 | 12 | 12 | 6 | 6 | central→fragment, fragment→central | 0 | yes |
| READ COMMITTED | 24/24 | 18 | 6 | 12 | 12 | 12 | 6 | 6 | central→fragment, fragment→central | 0 | yes |
| REPEATABLE READ | 24/24 | 18 | 6 | 12 | 12 | 12 | 6 | 6 | central→fragment, fragment→central | 0 | yes |
| SERIALIZABLE | 24/24 | 18 | 6 | 12 | 12 | 12 | 6 | 6 | central→fragment, fragment→central | 0 | yes |

## Same-node control (with the coordinator, both writers served by one node)

| Level | Run | Writers (op: served by → wrote ⇒ replicated to) | Trials | Serialized | Lost update | Copies correct | W2 lock wait (ms) | Pass |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 312.3 ± 1.3 | 3/3 |
| READ UNCOMMITTED | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 311.8 ± 0.5 | 3/3 |
| READ COMMITTED | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 311.5 ± 0.9 | 3/3 |
| READ COMMITTED | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 311.7 ± 0.3 | 3/3 |
| REPEATABLE READ | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 311.7 ± 1.0 | 3/3 |
| REPEATABLE READ | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 311.7 ± 1.4 | 3/3 |
| SERIALIZABLE | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 311.8 ± 0.4 | 3/3 |
| SERIALIZABLE | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 3 | 3/3 | 0/3 | 3/3 | 311.2 ± 0.5 | 3/3 |

## Control group: the same writers without the coordinator

These are plain local transactions with no global lock. Each writer reads the order, then writer 1 adds 1 and writer 2 adds 10 to the value it read, so the correct serial result is +11. Two writers on the same copy test what the isolation level alone prevents. Writers on different copies show that local isolation cannot coordinate across sites.

| Level | Run | Writers | Trials | Lost update | Aborted (code) | Copies diverged | Final values (expected +11) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | central + even (different copies) | 3 | 3/3 | 0/3 | 3/3 | central +1, even +10 |
| READ UNCOMMITTED | P1 | central + odd (different copies) | 3 | 3/3 | 0/3 | 3/3 | central +1, odd +10 |
| READ UNCOMMITTED | P2 | even + central (different copies) | 3 | 3/3 | 0/3 | 3/3 | even +1, central +10 |
| READ UNCOMMITTED | P2 | odd + central (different copies) | 3 | 3/3 | 0/3 | 3/3 | odd +1, central +10 |
| READ UNCOMMITTED | P3 | even + even (same copy) | 3 | 3/3 | 0/3 | n/a (one copy) | even +10 |
| READ UNCOMMITTED | P3 | odd + odd (same copy) | 3 | 3/3 | 0/3 | n/a (one copy) | odd +10 |
| READ COMMITTED | P1 | central + even (different copies) | 3 | 3/3 | 0/3 | 3/3 | central +1, even +10 |
| READ COMMITTED | P1 | central + odd (different copies) | 3 | 3/3 | 0/3 | 3/3 | central +1, odd +10 |
| READ COMMITTED | P2 | even + central (different copies) | 3 | 3/3 | 0/3 | 3/3 | even +1, central +10 |
| READ COMMITTED | P2 | odd + central (different copies) | 3 | 3/3 | 0/3 | 3/3 | odd +1, central +10 |
| READ COMMITTED | P3 | even + even (same copy) | 3 | 3/3 | 0/3 | n/a (one copy) | even +10 |
| READ COMMITTED | P3 | odd + odd (same copy) | 3 | 3/3 | 0/3 | n/a (one copy) | odd +10 |
| REPEATABLE READ | P1 | central + even (different copies) | 3 | 3/3 | 0/3 | 3/3 | central +1, even +10 |
| REPEATABLE READ | P1 | central + odd (different copies) | 3 | 3/3 | 0/3 | 3/3 | central +1, odd +10 |
| REPEATABLE READ | P2 | even + central (different copies) | 3 | 3/3 | 0/3 | 3/3 | even +1, central +10 |
| REPEATABLE READ | P2 | odd + central (different copies) | 3 | 3/3 | 0/3 | 3/3 | odd +1, central +10 |
| REPEATABLE READ | P3 | even + even (same copy) | 3 | 3/3 | 0/3 | n/a (one copy) | even +10 |
| REPEATABLE READ | P3 | odd + odd (same copy) | 3 | 3/3 | 0/3 | n/a (one copy) | odd +10 |
| SERIALIZABLE | P1 | central + even (different copies) | 3 | 3/3 | 0/3 | 3/3 | central +1, even +10 |
| SERIALIZABLE | P1 | central + odd (different copies) | 3 | 3/3 | 0/3 | 3/3 | central +1, odd +10 |
| SERIALIZABLE | P2 | even + central (different copies) | 3 | 3/3 | 0/3 | 3/3 | even +1, central +10 |
| SERIALIZABLE | P2 | odd + central (different copies) | 3 | 3/3 | 0/3 | 3/3 | odd +1, central +10 |
| SERIALIZABLE | P3 | even + even (same copy) | 3 | 0/3 | 3/3 (ER_LOCK_DEADLOCK) | n/a (one copy) | even +1 |
| SERIALIZABLE | P3 | odd + odd (same copy) | 3 | 0/3 | 3/3 (ER_LOCK_DEADLOCK) | n/a (one copy) | odd +1 |
