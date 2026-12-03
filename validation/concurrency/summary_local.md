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
| READ UNCOMMITTED | 199.1 ± 144.0 | 0 | no (dirty read observed) |
| READ COMMITTED | 69.0 ± 15.5 | 0 | yes |
| REPEATABLE READ | 116.4 ± 30.7 | 0 | yes |
| SERIALIZABLE | 370.7 ± 94.2 | 1130 | yes |

**Selected level:** SERIALIZABLE. It has the highest mean throughput of the consistent levels, and no other level is within one standard deviation.
