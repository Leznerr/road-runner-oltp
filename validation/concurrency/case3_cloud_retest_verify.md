# Independent verification of case3_cloud_retest.json

Verified 2026-12-06T11:44:08.353Z on fresh connections to central, odd and even (runTag `mxbrwj3z-ulg`). Run generated 2026-12-06T11:43:42.598Z from commit `756dede`.
40/40 trials verified. 40/40 compared all five Orders fields (id, orderNumber, userId, deliveryDate, deliveryRiderId) or confirmed the row is absent; the rest predate five-field recording and were checked on deliveryRiderId and orderNumber only.

| Trial | Order | Home fragment | Expected (central / home / wrong) | Actual central / odd / even | Five fields | Result |
| --- | --- | --- | --- | --- | --- | --- |
| C3-RU-P1-odd-T1 | 21323 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-RU-P1-even-T1 | 21324 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-RU-P2-odd-T1 | 21325 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-RU-P2-even-T1 | 21326 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-RU-P3-odd-T1 | 21327 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-RU-P3-even-T1 | 21328 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-RU-P4-odd-T1 | 21329 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RU-P4-even-T1 | 21330 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RU-P5-odd-T1 | 21331 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RU-P5-even-T1 | 21332 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RC-P1-odd-T1 | 21333 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-RC-P1-even-T1 | 21334 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-RC-P2-odd-T1 | 21335 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-RC-P2-even-T1 | 21336 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-RC-P3-odd-T1 | 21337 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-RC-P3-even-T1 | 21338 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-RC-P4-odd-T1 | 21339 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RC-P4-even-T1 | 21340 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RC-P5-odd-T1 | 21341 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RC-P5-even-T1 | 21342 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RR-P1-odd-T1 | 21343 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-RR-P1-even-T1 | 21344 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-RR-P2-odd-T1 | 21345 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-RR-P2-even-T1 | 21346 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-RR-P3-odd-T1 | 21347 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-RR-P3-even-T1 | 21348 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-RR-P4-odd-T1 | 21349 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RR-P4-even-T1 | 21350 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RR-P5-odd-T1 | 21351 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-RR-P5-even-T1 | 21352 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-SER-P1-odd-T1 | 21353 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-SER-P1-even-T1 | 21354 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-SER-P2-odd-T1 | 21355 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-SER-P2-even-T1 | 21356 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-SER-P3-odd-T1 | 21357 | odd | 2100 / 2100 / absent | 2100 / 2100 / absent | yes | Pass |
| C3-SER-P3-even-T1 | 21358 | even | 2100 / 2100 / absent | 2100 / absent / 2100 | yes | Pass |
| C3-SER-P4-odd-T1 | 21359 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-SER-P4-even-T1 | 21360 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-SER-P5-odd-T1 | 21361 | odd | absent / absent / absent | absent / absent / absent | yes | Pass |
| C3-SER-P5-even-T1 | 21362 | even | absent / absent / absent | absent / absent / absent | yes | Pass |
