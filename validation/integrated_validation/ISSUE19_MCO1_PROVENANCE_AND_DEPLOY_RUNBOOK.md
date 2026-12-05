# Issue #19 — MCO1 Dataset Traceability & CCS Cloud Deployment Execution Sheet

## 1. MCO1 -> CCS Cloud Dataset Provenance (`Orders` `1..20,000`)

| Stage | Artifact / Source | Method & Deterministic Guarantees | Verified Evidence |
|---|---|---|---|
| **Source archive** | `MCO1_dataset_ecommerce.zip` / `source_data/faker_Orders.sql` | Unmodified 1,000,000-row MCO1 e-commerce dump (`id 1..1,000,000`) | SHA-256 `a10f1186...c8037e862` (zip), `4e59b06a...8ad734cc7` (dump); `SOURCE_INTEGRITY` `PASS`, 128-bit staging XOR `(15624891315769029473, 17462702430818651746)` (`validation/primary_validation_v3.txt`) |
| **Extraction & Normalization** | [scripts/prepare-datasets.ps1](../../scripts/prepare-datasets.ps1), [sql/02_prepare_datasets.sql](../../sql/02_prepare_datasets.sql) | Selects `ORDER BY id ASC LIMIT 20000`; verifies non-null 5 columns & calendar validity; normalizes `deliveryDate` (`%Y-%m-%d` and `%m/%d/%Y` -> `DATE`); writes all 20,000 rows to `central`, `MOD(id, 2) = 1` to `odd`, `MOD(id, 2) = 0` to `even` inside a transaction. | `STAGING_FIDELITY_CHECK` `PASS` (`20,000` selected, `0` mismatched/missing); canonical SHA-256 unchanged (`sql/01_schema.sql` `D59A74AE...`, `datasets/node*.sql`) |
| **Canonical Schema** | [sql/01_schema.sql](../../sql/01_schema.sql) | 5 columns (`id INT PK`, `orderNumber VARCHAR(50) UNIQUE`, `userId INT`, `deliveryDate DATE`, `deliveryRiderId INT`), `InnoDB`, `utf8mb4_0900_ai_ci` | Local (`npm run verify:nodes`) and CCS Cloud (`20247`/`20248`/`20249`) verified identical (`InnoDB`, `utf8mb4_0900_ai_ci`) |
| **Live CCS Cloud Parity (`2026-12-04`)** | `roadrunner_central`, `roadrunner_shard_odd`, `roadrunner_shard_even` | Read-only 128-bit content XOR across `(id, orderNumber, userId, DATE_FORMAT(deliveryDate,'%Y-%m-%d'), deliveryRiderId)` | **Central:** `20,000` rows (`1..20000`, `10k` odd / `10k` even), XOR `(3629039007578785580, 15517693662732792289)` matches local `Orders` `1..20000` verbatim.<br>**Odd:** `10,000` rows (`1..19999`), XOR `(13835231348736137841, 13295059985066158084)`.<br>**Even:** `10,000` rows (`2..20000`), XOR `(17463958953913294173, 8059304466020850149)`.<br>**Parity:** `odd ^ even == central` (`true` / `true`). |

## 2. Release Blockers Preventing Immediate Issue #19 Execution
Do **not** deploy to `stadvdb-s01-02-server0..2` until these remaining dependencies clear (`#14` and `#15` are closed on GitHub; `#recovery` UI and DML-only `ensureTable` compatibility are merged in `main` @ `2c6eff4`):
1. **`#16` Recovery Validation Sign-off (Jose / Jomi):** Review and merge permanent live MySQL durability regression coverage (rollback, uncertain/killed session, post-commit interruption, restart recovery, settlement failure, and `skipped_stale` accounting) and close `#16`.
2. **`#17` Consistency & Freshness Fixes (Sunny):** Surface/retain residual `divergedColumns` (including `REPLICATION_DIVERGED` replay), replace process-local `unloggedTargets` so freshness stays consistent across all 3 instances and restarts, and close `#17`.
3. **`#18` & `#28` Release Gates (Renzel / Team + Instructor):** Re-run full `#18` validation against the final merged commit, obtain instructor authorization/remediation under `#28`, and close `#18`.

## 3. Exact Copy-Paste Execution Sequence Once Blockers Clear

### Step A — Deploy on All Three CCS Cloud VMs (`20247` -> `server0`, `20248` -> `server1`, `20249` -> `server2`)
Replace `<APPROVED_COMMIT>` with the final merged `main` SHA after `#16` UI + `#18` close:
```bash
git clone https://github.com/Leznerr/road-runner-oltp.git /opt/road-runner-oltp
cd /opt/road-runner-oltp
git checkout <APPROVED_COMMIT>
chown -R roadrunner:roadrunner /opt/road-runner-oltp
su -s /bin/bash roadrunner -c "cd /opt/road-runner-oltp && npm ci && npm run build && npm prune --omit=dev"

bash deploy/prepare-node-env.sh --node-env production --app-host 127.0.0.1
APP_ENV_FILE=/etc/roadrunner/roadrunner.env node -e "require('./src/config').loadConfig(); console.log('CONFIG_OK')"
APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run migrate:recovery -- --node "$(grep '^NODE_ID=' /etc/roadrunner/roadrunner.env | cut -d= -f2)" --allow-remote
```
On **`stadvdb-s01-02-server0` (`central`) ONLY**, run:
```bash
APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run migrate:central -- --allow-remote
APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run verify:cloud -- --allow-remote --check-migrations
```
Then on **all three VMs**:
```bash
cp /opt/roadrunner-oltp/deploy/roadrunner.service /etc/systemd/system/roadrunner.service 2>/dev/null || cp /opt/road-runner-oltp/deploy/roadrunner.service /etc/systemd/system/roadrunner.service
systemctl daemon-reload
systemctl enable --now roadrunner
curl -sSf http://127.0.0.1:$(grep '^APP_PORT=' /etc/roadrunner/roadrunner.env | cut -d= -f2)/health
```

### Step B — Open Local SSH Tunnels & Run `#19` / `#20` Cloud Verification
```powershell
# In 3 terminals (or backgrounded) from workstation:
ssh -N -L 3001:127.0.0.1:3001 -p 20247 root@103.231.240.136
ssh -N -L 3002:127.0.0.1:3002 -p 20248 root@103.231.240.136
ssh -N -L 3003:127.0.0.1:3003 -p 20249 root@103.231.240.136

# Case 1 deployed-app HTTP check (#20 bullet 3, read-only & non-destructive):
node scripts/concurrency/case1-http.js --target cloud --central-url http://127.0.0.1:3001 --odd-url http://127.0.0.1:3002 --even-url http://127.0.0.1:3003 --repeat 5
```
For the SQL concurrency harness (`npm run test:concurrency -- --case 1 --level all --repeat 5 --target cloud --allow-remote`), temporarily generate `/etc/roadrunner/roadrunner.env` with `--node-env development` on the test VM (with `DB_CONNECT_TIMEOUT_MS=3000`, `LOCK_TIMEOUT_S=5`, `DB_POOL_LIMIT=10`), execute the runs, then restore `--node-env production` and restart `systemd`.
