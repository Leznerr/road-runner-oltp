# Concurrency experiments: all cases × isolation levels (local)

Built from case1_local.json, case2_local.json, case3_local.json.

Each cell is "trials showing the effect / trials". Case 2 columns describe the reader on the **same copy** as the uncommitted writer.

| Level | Case 1: readers agree | Case 2: dirty read | Case 2: non-repeatable read | Case 2: reader blocked | Case 3 with coordinator | Case 3 without coordinator, same copy | Case 3 without coordinator, different copies |
| --- | --- | --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 15/15 | 5/5 | 0/5 | 0/5 | 0/25 lost, 25/25 serialized | 5/5 lost, 0/5 aborted | 10/10 lost |
| READ COMMITTED | 15/15 | 0/5 | 5/5 | 0/5 | 0/25 lost, 25/25 serialized | 5/5 lost, 0/5 aborted | 10/10 lost |
| REPEATABLE READ | 15/15 | 0/5 | 0/5 | 0/5 | 0/25 lost, 25/25 serialized | 5/5 lost, 0/5 aborted | 10/10 lost |
| SERIALIZABLE | 15/15 | 0/5 | 0/5 | 5/5 | 0/25 lost, 25/25 serialized | 0/5 lost, 5/5 aborted | 10/10 lost |

## Isolation level selection (benchmark from Case 2)

| Level | tx/s (mean ± sd) | Blocking per run (ms) | Consistent |
| --- | --- | --- | --- |
| READ UNCOMMITTED | 286.7 ± 72.9 | 0 | no (dirty read observed) |
| READ COMMITTED | 159.3 ± 129.8 | 0 | yes |
| REPEATABLE READ | 246.7 ± 74.3 | 0 | yes |
| SERIALIZABLE | 340.1 ± 78.8 | 1130 | yes |

**Selected level:** REPEATABLE READ. READ COMMITTED, REPEATABLE READ, SERIALIZABLE are statistically tied on throughput (within one combined standard deviation of SERIALIZABLE), so the one that blocks readers and replication the least is chosen. Mean blocking per run: READ COMMITTED 0 ms, REPEATABLE READ 0 ms, SERIALIZABLE 1130 ms.
