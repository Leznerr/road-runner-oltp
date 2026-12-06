# Independent verification of case3_cloud_http_retest.json

Verified 2026-12-06T11:44:30.590Z on fresh connections to central, odd and even (runTag `mxbrx9no-f5s`). Run generated 2026-12-06T11:44:16.970Z from commit `undefined`.
12/12 trials verified. 12/12 compared all five Orders fields (id, orderNumber, userId, deliveryDate, deliveryRiderId) or confirmed the row is absent; the rest predate five-field recording and were checked on deliveryRiderId and orderNumber only.

| Trial | Order | Home fragment | Expected (central / home / wrong) | Actual central / odd / even | Five fields | Result |
| --- | --- | --- | --- | --- | --- | --- |
| C3H-H1-UU-odd-R1 | 21363 | odd | 1100 / 1100 / absent | 1100 / 1100 / absent | yes | Pass |
| C3H-H1-UD-odd-R1 | 21365 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3H-H1-DU-odd-R1 | 21367 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3H-H2-UU-odd-R1 | 21369 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3H-H2-UD-odd-R1 | 21371 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3H-H2-DU-odd-R1 | 21373 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3H-H1-UU-even-R1 | 21364 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3H-H1-UD-even-R1 | 21366 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3H-H1-DU-even-R1 | 21368 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3H-H2-UU-even-R1 | 21370 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3H-H2-UD-even-R1 | 21372 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3H-H2-DU-even-R1 | 21374 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
