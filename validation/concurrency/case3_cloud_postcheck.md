# Post-run integrity check (cloud)

Checked 2026-12-06T11:44:46.341Z, read-only, on fresh connections. Harness commit `b1ad49b`.
Orders rows: central 20000, odd 10000, even 10000.
10/10 checks passed.

| Check | Result | Detail |
| --- | --- | --- |
| odd fragment holds only odd ids | Pass | 0 wrong-parity rows |
| central odd rows = odd fragment rows (all five fields) | Pass | central 10000 rows / checksum 2036143353; odd 10000 rows / checksum 2036143353 |
| even fragment holds only even ids | Pass | 0 wrong-parity rows |
| central even rows = even fragment rows (all five fields) | Pass | central 10000 rows / checksum 2896506645; even 10000 rows / checksum 2896506645 |
| no test fixtures left | Pass | central 0, odd 0, even 0 |
| OrderIdAllocator ahead of every id | Pass | nextId 21375, max id 20000 |
| RecoveryLog settled | Pass | 0 unsettled, 0 unresolved conflicts, 0 unreachable logs, 0 catching up |
| central app healthy | Pass | status healthy, nodeId central |
| odd app healthy | Pass | status healthy, nodeId odd |
| even app healthy | Pass | status healthy, nodeId even |
