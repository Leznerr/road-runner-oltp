# Case 3 through the deployed apps (cloud)

Generated 2026-12-06T09:47:47.357Z; runTag `mxbnrggt-u2b`. Apps answered /health as central → nodeId central (healthy), odd → nodeId odd (healthy), even → nodeId even (healthy).
Both writes of a trial leave the client together, to two different app processes; each app runs the real write path (global lock on Node 1, local transaction at its own TX_ISOLATION_LEVEL, eager replication). The serial order is derived from what each write saw. "Reads" are GET /api/orders/:id through each app afterwards.
12/12 trials passed.

| Trial | Order | Initial | W1 | W2 | Serial order | Expected | Reads central / odd / even | Pass |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C3H-H1-UU-odd-R1 | 21235 | 100 | update 1100 via central app: committed on central at READ COMMITTED, saw 2100, lock wait 15.54 ms, ⇒ odd | update 2100 via odd app: committed on odd at READ COMMITTED, saw 100, lock wait 0.77 ms, ⇒ central | W2 → W1 | 1100 | 1100 / 1100 / 1100 | Pass |
| C3H-H1-UD-odd-R1 | 21237 | 100 | update 1100 via central app: committed on central at READ COMMITTED, saw 100, lock wait 0.68 ms, ⇒ odd | delete via odd app: committed on odd at READ COMMITTED, saw 1100, lock wait 12.65 ms, ⇒ central | W1 → W2 | absent | absent / absent / absent | Pass |
| C3H-H1-DU-odd-R1 | 21239 | 100 | delete via central app: committed on central at READ COMMITTED, saw 100, lock wait 1.48 ms, ⇒ odd | update 2100 via odd app: rejected (NOT_FOUND) | W1 → W2 | absent | absent / absent / absent | Pass |
| C3H-H2-UU-odd-R1 | 21241 | 100 | update 1100 via odd app: committed on odd at READ COMMITTED, saw 100, lock wait 0.66 ms, ⇒ central | update 2100 via even app: committed on central at READ COMMITTED, saw 1100, lock wait 13.5 ms, ⇒ odd | W1 → W2 | 2100 | 2100 / 2100 / 2100 | Pass |
| C3H-H2-UD-odd-R1 | 21243 | 100 | update 1100 via odd app: committed on odd at READ COMMITTED, saw 100, lock wait 0.58 ms, ⇒ central | delete via even app: committed on central at READ COMMITTED, saw 1100, lock wait 11.32 ms, ⇒ odd | W1 → W2 | absent | absent / absent / absent | Pass |
| C3H-H2-DU-odd-R1 | 21245 | 100 | delete via odd app: committed on odd at READ COMMITTED, saw 100, lock wait 0.73 ms, ⇒ central | update 2100 via even app: rejected (NOT_FOUND) | W1 → W2 | absent | absent / absent / absent | Pass |
| C3H-H1-UU-even-R1 | 21236 | 100 | update 1100 via central app: committed on central at READ COMMITTED, saw 100, lock wait 0.76 ms, ⇒ even | update 2100 via even app: committed on even at READ COMMITTED, saw 1100, lock wait 12.13 ms, ⇒ central | W1 → W2 | 2100 | 2100 / 2100 / 2100 | Pass |
| C3H-H1-UD-even-R1 | 21238 | 100 | update 1100 via central app: committed on central at READ COMMITTED, saw 100, lock wait 0.9 ms, ⇒ even | delete via even app: committed on even at READ COMMITTED, saw 1100, lock wait 11.6 ms, ⇒ central | W1 → W2 | absent | absent / absent / absent | Pass |
| C3H-H1-DU-even-R1 | 21240 | 100 | delete via central app: committed on central at READ COMMITTED, saw 100, lock wait 0.85 ms, ⇒ even | update 2100 via even app: rejected (NOT_FOUND) | W1 → W2 | absent | absent / absent / absent | Pass |
| C3H-H2-UU-even-R1 | 21242 | 100 | update 1100 via even app: committed on even at READ COMMITTED, saw 100, lock wait 0.62 ms, ⇒ central | update 2100 via odd app: committed on central at READ COMMITTED, saw 1100, lock wait 12.61 ms, ⇒ even | W1 → W2 | 2100 | 2100 / 2100 / 2100 | Pass |
| C3H-H2-UD-even-R1 | 21244 | 100 | update 1100 via even app: rejected (NOT_FOUND) | delete via odd app: committed on central at READ COMMITTED, saw 100, lock wait 0.98 ms, ⇒ even | W2 → W1 | absent | absent / absent / absent | Pass |
| C3H-H2-DU-even-R1 | 21246 | 100 | delete via even app: committed on even at READ COMMITTED, saw 100, lock wait 0.6 ms, ⇒ central | update 2100 via odd app: rejected (NOT_FOUND) | W1 → W2 | absent | absent / absent / absent | Pass |
