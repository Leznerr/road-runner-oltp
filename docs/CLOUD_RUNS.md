# Graded concurrency runs on CCS Cloud: runbook

The local results in `validation/concurrency/*_local.*` are **development evidence only**. The rubric places a simulation done "in the localhost only", where the "DB only updates the local nodes", in the lowest tier. The graded runs must therefore come from the **deployed three-node system with Role C's replication live**. This runbook makes that repeatable.

## 1. Preconditions (check them all before running)

| # | Check | Owner | How to confirm |
|---|---|---|---|
| 1 | The app is deployed and running on all three CCS Cloud VMs | A | `curl http://<vm>:<port>/health` on each VM returns `"status":"healthy"`, with `nodeId` `central`, `odd` and `even` respectively. |
| 2 | Each VM's `.env.app` points at the three cloud databases | A | Remote peers use `DB_*_TLS_MODE=verify_identity`, DNS hostnames (not IP literals) and a readable `DB_*_SSL_CA` (see `.env.app.example`). |
| 3 | Role C's replication is live | C | `src/replication` reports `status: 'active'` (merged on `feat/replication`). A write from the console shows replication **Applied to the other copy**, not Pending. |
| 4 | Fragments still reconstruct Node 1 | A | Same checks as `npm run verify:nodes`, run against the cloud databases (20,000 / 10,000 / 10,000 rows, 0 overlap). |
| 5 | Pool size is large enough | — | `DB_POOL_LIMIT` ≥ 6 in the env file used for the runs. The harness refuses to start otherwise. |
| 6 | Node 1 has the order ID allocator | B | `npm run migrate:central -- --allow-remote` (with `APP_ENV_FILE` pointing at the cloud env) prints `MIGRATE_CENTRAL_OK`. It is idempotent, so re-running is safe. If the app user lacks `CREATE` on Node 1, apply `sql/05_order_id_allocator.sql` to Node 1 as an admin instead. Without it, creates return 503 `ID_ALLOCATOR_MISSING`. |

**If #3 is not met, stop.** The harness would fall back to its test stand-in replicator, which reproduces exactly the "local only" flaw the rubric penalizes. Every report states which replicator was used, on the line that begins "Replication during this run".

## 2. Run (from one of the VMs, which can reach all three databases)

```
git pull && npm ci
export APP_ENV_FILE=.env.app            # PowerShell: $env:APP_ENV_FILE = ".env.app"

npm run test:concurrency -- --case 1 --level all --repeat 5 --target cloud --allow-remote
npm run test:concurrency -- --case 2 --level all --repeat 5 --bench --duration 30 --target cloud --allow-remote
npm run test:concurrency -- --case 3 --level all --repeat 3 --baseline --keep-fixtures --target cloud --allow-remote
npm run test:concurrency:verify -- --report validation/concurrency/case3_cloud.json --cleanup --target cloud --allow-remote
npm run test:concurrency:summary -- --target cloud
```

Case 3 details are in §2a.

- **Time:** expect about 25–30 minutes in total. The Case 2 benchmark accounts for most of it: 4 levels × 5 trials × 30 s.
- **What the harness touches:** it only creates and deletes its own `MCO2-TEST-` orders, removes leftovers from an interrupted run at start-up, and refuses `NODE_ENV=production`.
- **When to run:** pick a quiet window. Other users' writes during a run add noise to the timings, though they don't affect correctness.

## 2a. Case 3 (write/write): what each command proves

Run Case 3 in its own time slot. Other members' writes during the run don't make results wrong, but they add noise and lock waits.

1. **Harness run** (`--case 3 ... --repeat 3 --baseline --keep-fixtures`). Every placement runs on an odd and an even order, so each level gets 24 cross-node trials covering update/update, update/delete, delete/update and both replication directions. P3 (both writers on one node) is reported in its own "Same-node control" table, and the `--baseline` runs without the coordinator are in the "Control group" table.

   **Coordinated vs. uncoordinated (`--baseline`) comparison limitations:** The uncoordinated control intentionally isolates *local DBMS concurrency behavior alone* (`SELECT ... UPDATE Orders` adding `+1` then `+10` without global `rr:*` locks or Role C replication), so it differs methodologically from the coordinated path in three respects: (a) cross-copy baseline placements (`P1`, `P2`) omit replication entirely (so copies diverge by design and demonstrate why cross-site coordination is needed), (b) `--baseline` tests only `update/update` (`+1 / +10`) rather than `update/delete` or `delete/update`, and (c) baseline transactions hold plain `SELECT` + `UPDATE` InnoDB row/read-view locks across a `300 ms` hold window (which deadlocks under same-copy `SERIALIZABLE`), whereas coordinated transactions serialize cleanly on user-level `GET_LOCK` (`rr:*`) before beginning local writes. Consequently, the control group proves cross-site lost-update vulnerability rather than providing a direct throughput or lock-latency baseline against coordinated runs.

   For each write, the report records which isolation level MySQL accepted, ISO timestamps, the global commit order, the full five-field row on every copy before and after, and raw errors. A trial passes only if every check holds: the transactions overlapped, they serialized with no lost change, the global commit order matches, the copies were equal before and end equal to the expected five-field row (or absent), the row is not on the other fragment, propagation applied, outcomes match, and the isolation level was confirmed. The coverage table counts trials where both writes committed on different nodes separately from expected rejections (delete then update → NOT_FOUND); the ≥3 column uses only the first. A trial that throws is listed under "Raw failures". Rerun that level as a retest and keep both reports.
2. **Independent check** (`test:concurrency:verify --report ... --cleanup`). It opens fresh connections and reads every trial's order on central, odd and even. Central and the home fragment must hold the expected serial result (or neither may have the row), and the wrong fragment must never have it. It writes `case3_cloud_verify.{md,json}`, then deletes the run's fixtures.
3. **Through the deployed apps** (checkbox "separate deployed app instances"). From a machine that reaches all three apps' HTTP ports:

   ```
   export APP_URL_CENTRAL=http://<central-vm>:<port> APP_URL_ODD=http://<odd-vm>:<port> APP_URL_EVEN=http://<even-vm>:<port>
   npm run test:concurrency:http -- --target cloud --allow-remote --rounds 1
   npm run test:concurrency:verify -- --report validation/concurrency/case3_cloud_http.json --cleanup --target cloud --allow-remote
   ```

   Add `--app-commit <deployed commit>` so the report names both the harness and the app commit. Each trial sends two conflicting writes to two different app processes at the same moment (12 trials per round: odd/even × two app pairs × three op pairs). The URLs are never printed or saved. Each app writes at its own `TX_ISOLATION_LEVEL`, so this run shows the level the apps are deployed with. To show another level, set it on all three apps, restart them and run again. The verify step needs database access (`APP_ENV_FILE`).

4. **Post-run integrity** (`test:concurrency:postcheck -- --target cloud --allow-remote [--apps]`). Read-only. It checks that each fragment holds only its own parity, that central and each fragment hold identical rows (count and a CRC32 checksum over all five fields), that no `MCO2-TEST-` rows are left, that `OrderIdAllocator` is ahead of every id, that the RecoveryLog has nothing unsettled, and (with `--apps` and the `APP_URL_*` variables) that every app's /health answers with its own nodeId.
5. **Re-scoring and targeted retests.** `node scripts/concurrency/rescore.js --report validation/concurrency/case3_cloud.json` re-judges stored trials with the current rules into `case3_cloud_rescored.*` and leaves the originals alone. For a retest, pass `--output-name` (e.g. `case3_cloud_retest`, `case3_cloud_http_retest`, `case3_cloud_postcheck`) to the harness, HTTP and post-check commands so earlier evidence is kept.

## 3. After the run

1. Commit `validation/concurrency/case{1,2,3}_cloud.{json,md}`, `case3_cloud_records.{md,csv}`, `case3_cloud_verify.{md,json}`, `case3_cloud_http*.{md,json}` and `summary_cloud.md` through a PR. Check that no hostname or IP appears in them first.
2. Confirm each report says **"Replication during this run: Role C replication module"**.
3. Re-check precondition #4. There should be no leftover `MCO2-TEST-` rows on any node.
4. Use `summary_cloud.md` and the `--duration 30` benchmark for the isolation-level choice in report §3. If the cloud selection differs from the local one (READ COMMITTED), report the cloud result and explain the difference. Network latency between VMs is the likely cause.

## 4. Optional: live failover demo (recovery criteria)

With the app running on all three VMs:
1. Stop the odd fragment's MySQL.
2. In the odd node's console, edit an odd order. It should succeed, and the result shows **Write node: central** (fragment failover, `meta.failover: true`).
3. Start the fragment again. Show that replication or recovery (C/D) brings its copy up to date.

## 5. FR-1 / FR-2: Node 1 (central) outage with fragment writes

Fragments keep accepting **updates and deletes** of orders they hold while Node 1 is down (degraded mode, `docs/CONCURRENCY_DESIGN.md` §3.8). Creates and `orderNumber` changes return 503 `CENTRAL_UNAVAILABLE` until Node 1 returns.

**Before the run:** set `DB_CONNECT_TIMEOUT_MS` below `LOCK_TIMEOUT_S × 1000` (e.g. 3000 with the 5 s lock timeout) in the env file. Then a write notices a dead Node 1 within its lock budget and switches to degraded mode instead of timing out.

**Scripted run (3 times, from a VM that reaches all three databases):**

```
export APP_ENV_FILE=.env.app
npm run test:recovery:central -- --runs 3 --target cloud --allow-remote --outage manual
```

`--outage manual` prints when to **stop** Node 1's MySQL and when to **start** it again, and it waits until Node 1 is actually unreachable or reachable. Each run writes `validation/recovery/fr1_fr2_cloud_run<N>.txt`. A run passes only if every check passes: fragment commit, failed propagation reported, missed writes logged, concurrent writers serialized, create refused, healthy reads served, Node 1 behind before catch-up, both copies equal after catch-up (read directly), and 0 pending entries.

**Console demo:** stop Node 1's MySQL and edit an odd order in the odd node's console. The result shows **Coordination: Degraded (Node 1 down) · locks on odd** and "saved on odd and will sync to Node 1 when it recovers". Start Node 1 again. Within one recovery interval (15 s), Node 1 shows the new values.
