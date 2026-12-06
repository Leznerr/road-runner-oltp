# Case 3 — concurrent writers to the same order (cloud)

Generated 2026-12-06T11:43:42.598Z using harness commit `756dede` against deployed app commit `b1ad49b` on MySQL central 8.0.46-0ubuntu0.24.04.5, odd 8.0.46-0ubuntu0.24.04.5, even 8.0.46-0ubuntu0.24.04.5.
Replication during this run: **Role C replication module** (post-commit synchronous propagation attempted before returning the normal response; not atomic across both databases). Lock timeout 5 s. Each placement × level was run **1** time(s); rates show how many trials showed the effect, timings are mean ± sd.

## Runs (with the transaction coordinator)

| Level | Run | Writers (op: served by → wrote ⇒ replicated to) | Trials | Serialized | Lost update | Copies correct | W2 lock wait (ms) | Pass |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 314.2 | 1/1 |
| READ UNCOMMITTED | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 318.0 | 1/1 |
| READ UNCOMMITTED | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 1 | 1/1 | 0/1 | 1/1 | 310.9 | 1/1 |
| READ UNCOMMITTED | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 1 | 1/1 | 0/1 | 1/1 | 311.9 | 1/1 |
| READ UNCOMMITTED | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 1 | 1/1 | 0/1 | 1/1 | 310.9 | 1/1 |
| READ UNCOMMITTED | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 1 | 1/1 | 0/1 | 1/1 | 314.0 | 1/1 |
| READ UNCOMMITTED | P5 | delete: even → even ⇒ central, update: central → NOT_FOUND | 1 | 1/1 | 0/1 | 1/1 | — | 1/1 |
| READ UNCOMMITTED | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 1 | 1/1 | 0/1 | 1/1 | — | 1/1 |
| READ COMMITTED | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 314.5 | 1/1 |
| READ COMMITTED | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 313.3 | 1/1 |
| READ COMMITTED | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 1 | 1/1 | 0/1 | 1/1 | 314.6 | 1/1 |
| READ COMMITTED | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 1 | 1/1 | 0/1 | 1/1 | 313.6 | 1/1 |
| READ COMMITTED | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 1 | 1/1 | 0/1 | 1/1 | 311.1 | 1/1 |
| READ COMMITTED | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 1 | 1/1 | 0/1 | 1/1 | 310.9 | 1/1 |
| READ COMMITTED | P5 | delete: even → even ⇒ central, update: central → NOT_FOUND | 1 | 1/1 | 0/1 | 1/1 | — | 1/1 |
| READ COMMITTED | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 1 | 1/1 | 0/1 | 1/1 | — | 1/1 |
| REPEATABLE READ | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 313.6 | 1/1 |
| REPEATABLE READ | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 312.2 | 1/1 |
| REPEATABLE READ | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 1 | 1/1 | 0/1 | 1/1 | 312.4 | 1/1 |
| REPEATABLE READ | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 1 | 1/1 | 0/1 | 1/1 | 315.4 | 1/1 |
| REPEATABLE READ | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 1 | 1/1 | 0/1 | 1/1 | 313.1 | 1/1 |
| REPEATABLE READ | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 1 | 1/1 | 0/1 | 1/1 | 314.1 | 1/1 |
| REPEATABLE READ | P5 | delete: even → even ⇒ central, update: central → NOT_FOUND | 1 | 1/1 | 0/1 | 1/1 | — | 1/1 |
| REPEATABLE READ | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 1 | 1/1 | 0/1 | 1/1 | — | 1/1 |
| SERIALIZABLE | P1 | update: central → central ⇒ even, update: even → even ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 314.9 | 1/1 |
| SERIALIZABLE | P1 | update: central → central ⇒ odd, update: odd → odd ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 314.0 | 1/1 |
| SERIALIZABLE | P2 | update: even → even ⇒ central, update: odd → central ⇒ even | 1 | 1/1 | 0/1 | 1/1 | 310.9 | 1/1 |
| SERIALIZABLE | P2 | update: odd → odd ⇒ central, update: even → central ⇒ odd | 1 | 1/1 | 0/1 | 1/1 | 310.9 | 1/1 |
| SERIALIZABLE | P4 | update: even → even ⇒ central, delete: central → central ⇒ even | 1 | 1/1 | 0/1 | 1/1 | 311.7 | 1/1 |
| SERIALIZABLE | P4 | update: odd → odd ⇒ central, delete: central → central ⇒ odd | 1 | 1/1 | 0/1 | 1/1 | 310.8 | 1/1 |
| SERIALIZABLE | P5 | delete: even → even ⇒ central, update: central → NOT_FOUND | 1 | 1/1 | 0/1 | 1/1 | — | 1/1 |
| SERIALIZABLE | P5 | delete: odd → odd ⇒ central, update: central → NOT_FOUND | 1 | 1/1 | 0/1 | 1/1 | — | 1/1 |

## Cross-node coverage per level

Counts only passing trials whose two writers were served by different nodes. A trial passes only when every check holds: the two transactions overlapped in time, they serialized and no change was lost, the global commit order matches the order the writers finished, the copies were equal before the trial and every copy ends equal to the expected serial row (or the row is gone from all of them), the row is absent from the other fragment, each committed write propagated, the commit/rollback outcomes match the serial expectation, and MySQL accepted the requested isolation level for each write. "Both committed on different nodes" counts trials where the two writes really committed on two databases; "Expected rejection" counts delete/update trials where the update was correctly rejected with NOT_FOUND. The ≥3 column uses only the first. Replication: post-commit synchronous propagation, attempted before the normal response returns; not atomic across both databases.

| Level | Cross-node trials passed | Both committed on different nodes | Expected rejection | Odd | Even | update/update | update/delete | delete/update | Directions | Errored trials | ≥3 cross-node commits |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 8/8 | 6 | 2 | 4 | 4 | 4 | 2 | 2 | central→fragment, fragment→central | 0 | yes |
| READ COMMITTED | 8/8 | 6 | 2 | 4 | 4 | 4 | 2 | 2 | central→fragment, fragment→central | 0 | yes |
| REPEATABLE READ | 8/8 | 6 | 2 | 4 | 4 | 4 | 2 | 2 | central→fragment, fragment→central | 0 | yes |
| SERIALIZABLE | 8/8 | 6 | 2 | 4 | 4 | 4 | 2 | 2 | central→fragment, fragment→central | 0 | yes |

## Same-node control (with the coordinator, both writers served by one node)

| Level | Run | Writers (op: served by → wrote ⇒ replicated to) | Trials | Serialized | Lost update | Copies correct | W2 lock wait (ms) | Pass |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 315.2 | 1/1 |
| READ UNCOMMITTED | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 312.9 | 1/1 |
| READ COMMITTED | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 312.9 | 1/1 |
| READ COMMITTED | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 310.9 | 1/1 |
| REPEATABLE READ | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 312.6 | 1/1 |
| REPEATABLE READ | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 311.1 | 1/1 |
| SERIALIZABLE | P3 | update: even → even ⇒ central, update: even → even ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 312.0 | 1/1 |
| SERIALIZABLE | P3 | update: odd → odd ⇒ central, update: odd → odd ⇒ central | 1 | 1/1 | 0/1 | 1/1 | 310.9 | 1/1 |
