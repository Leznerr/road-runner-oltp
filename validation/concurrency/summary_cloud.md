# Concurrency experiments: all cases × isolation levels (cloud)

Built from case1_cloud.json, case2_cloud.json, case3_cloud.json.

Each cell is "trials showing the effect / trials". Case 2 columns describe the reader on the **same copy** as the uncommitted writer.

| Level | Case 1: readers agree | Case 2: dirty read | Case 2: non-repeatable read | Case 2: reader blocked | Case 3 with coordinator | Case 3 without coordinator, same copy | Case 3 without coordinator, different copies |
| --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 15/15 | 10/10 | 0/10 | 0/10 | 0/30 lost, 30/30 serialized | 6/6 lost, 0/6 aborted | 12/12 lost |
| READ COMMITTED | 15/15 | 0/10 | 10/10 | 0/10 | 0/30 lost, 30/30 serialized | 6/6 lost, 0/6 aborted | 12/12 lost |
| REPEATABLE READ | 15/15 | 0/10 | 0/10 | 0/10 | 0/30 lost, 30/30 serialized | 6/6 lost, 0/6 aborted | 12/12 lost |
| SERIALIZABLE | 15/15 | 0/10 | 0/10 | 10/10 | 0/30 lost, 30/30 serialized | 0/6 lost, 6/6 aborted | 12/12 lost |

## Isolation level evaluation (Cases 1, 2, 3 correctness gates + Case 2 benchmark)

| Level | Confirmed tx/s (mean ± sd) | Local commit tx/s (mean ± sd) | Accepted / DB-OK reads (excl.) | Blocking per run (ms) | Consistent (Cases 1–3) |
| --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 714.5 ± 51.4 | 714.5 ± 51.4 | 74381 / 76808 (2427) | 0 | no (dirty read observed) |
| READ COMMITTED | 728.4 ± 48.7 | 728.4 ± 48.7 | 76789 / 76837 (48) | 0 | yes |
| REPEATABLE READ | 727.7 ± 55.7 | 727.7 ± 55.7 | 76498 / 76547 (49) | 0 | yes |
| SERIALIZABLE | 719.7 ± 51.3 | 719.7 ± 51.3 | 75504 / 76620 (1116) | 1107 | yes |

**Selected level:** READ COMMITTED. READ COMMITTED, REPEATABLE READ, SERIALIZABLE fall within one combined standard deviation of the highest mean throughput (READ COMMITTED), so the heuristic prefers the level that blocks readers and replication the least. Mean blocking per run: READ COMMITTED 0 ms, REPEATABLE READ 0 ms, SERIALIZABLE 1107 ms.

- **Statistical caution:** One-standard-deviation overlap is a tie-breaking heuristic only, not a formal statistical equivalence proof, and does not imply universal superiority outside this workload.
- **Coverage gate (Cases 1–3):** PASS (236 valid cross-node trials across Cases 1–3 × 4 levels, min 3/cell, >= 36 required, 0 invalid)
- **Recovery gate (cloud):** PASS (14 unique cloud case records across 7 run(s); 32 reconciled missed writes; 3 interrupted-recovery proof(s); FR-3/4 fragments: even+odd; 2 historical initial-attempt archive(s) preserved; FR-1: 3/3, FR-2: 3/3, FR-3: 4/3, FR-4: 4/3; 0 active unresolved/failed records).
- **Readiness verdict (cloud):** PASS
