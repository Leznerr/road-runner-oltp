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
npm run test:concurrency -- --case 3 --level all --repeat 5 --baseline --target cloud --allow-remote
npm run test:concurrency:summary -- --target cloud
```

- **Time:** expect about 25–30 minutes in total. The Case 2 benchmark accounts for most of it: 4 levels × 5 trials × 30 s.
- **What the harness touches:** it only creates and deletes its own `MCO2-TEST-` orders, removes leftovers from an interrupted run at start-up, and refuses `NODE_ENV=production`.
- **When to run:** pick a quiet window. Other users' writes during a run add noise to the timings, though they don't affect correctness.

## 3. After the run

1. Commit `validation/concurrency/case{1,2,3}_cloud.{json,md}` and `summary_cloud.md` through a PR.
2. Confirm each report says **"Replication during this run: Role C replication module"**.
3. Re-check precondition #4. There should be no leftover `MCO2-TEST-` rows on any node.
4. Use `summary_cloud.md` and the `--duration 30` benchmark for the isolation-level choice in report §3. If the cloud selection differs from the local one (READ COMMITTED), report the cloud result and explain the difference. Network latency between VMs is the likely cause.

## 4. Optional: live failover demo (recovery criteria)

With the app running on all three VMs:
1. Stop the odd fragment's MySQL.
2. In the odd node's console, edit an odd order. It should succeed, and the result shows **Write node: central** (fragment failover, `meta.failover: true`).
3. Start the fragment again. Show that replication or recovery (C/D) brings its copy up to date.
