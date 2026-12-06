# Issue #19 — CCS Cloud Deployment, Migration, HTTP & Rollback Runbook

## 1. Pre-Deployment Release Gates (Verify ALL Before Running)
Do **not** run deployment or database migrations until every mandatory release blocker is closed and authorized:
- Issues `#12–#16` are closed and PRs `#43`–`#44` (`main` @ `5347fec`) are merged and locally validated (including transactional outbox staging, `REPLICATION_DIVERGED` divergence retention, cross-instance freshness persistence, `#recovery` UI, and DML-only `ensureTable` `SELECT 1` probing). Remaining pre-deployment gates: formal peer acceptance/closure of `#17` and `#18`, and `#28` (AI rules compliance & instructor authorization/remediation).
- Do **not** reset, truncate, or drop existing `Orders` tables (`20,000` / `10,000` / `10,000` canonical baseline).

### Critical Compatibility Note: `roadrunner_peer` & `RecoveryLog` (`Error 1142`)
- On CCS Cloud, `roadrunner_peer` grants are `SELECT, INSERT, UPDATE, DELETE` (no `CREATE` privilege), while `roadrunner_app` has `CREATE, INDEX, ALTER` on its local node.
- Because MySQL `8.0.46` requires `CREATE` even when running `CREATE TABLE IF NOT EXISTS` on an existing table (`ERROR 1142`), `src/recovery/index.js` (`ensureTable`) must verify `SELECT 1 FROM RecoveryLog LIMIT 1` before issuing DDL (Issue `#16`), **and** each VM must run `npm run migrate:recovery` locally against its own database before starting the service.

---

## 2. Prepared Infrastructure Inventory (Already Completed on VMs)
All three CCS Cloud VMs run Ubuntu 24.04 LTS (`x86_64`) with MySQL `8.0.46`, shared CA `/etc/mysql/tls/ca.pem` (`RoadRunner-MCO2-Internal-CA`), `Node.js v24.23.0`, `npm 11.21.3`, `git 2.43.0`, `/etc/hosts` entries for `stadvdb-s01-02-server0..2`, service account `roadrunner`, `/opt/road-runner-oltp` (`0750 roadrunner:roadrunner`), and `/etc/roadrunner` (`0750 root:roadrunner`):

| VM Hostname | Logical Node | Local MySQL DB | App Port |
|---|---|---|---|
| `stadvdb-s01-02-server0` | `central` | `roadrunner_central` (`20,000` rows) | `3001` |
| `stadvdb-s01-02-server1` | `odd` | `roadrunner_shard_odd` (`10,000` rows) | `3002` |
| `stadvdb-s01-02-server2` | `even` | `roadrunner_shard_even` (`10,000` rows) | `3003` |

---

## 3. Authorized Deployment Steps (Run on All 3 VMs)

### Step A — Deploy Reviewed Commit & Dependencies (`/opt/road-runner-oltp`)
On each VM as `root`:
```bash
chown -R roadrunner:roadrunner /opt/road-runner-oltp
su -s /bin/bash roadrunner -c "cd /opt/road-runner-oltp && ([ -d .git ] || git clone https://github.com/Leznerr/road-runner-oltp.git .) && git fetch origin --prune && git checkout --detach <APPROVED_MAIN_COMMIT_SHA> && env HOME=/tmp npm_config_cache=/tmp/rr-npm-cache npm ci && npm run build && env HOME=/tmp npm_config_cache=/tmp/rr-npm-cache npm prune --omit=dev && rm -rf /tmp/rr-npm-cache"
```
*(Run `git` and `npm` as `roadrunner` to avoid root-owned `.git` ownership errors, and set `HOME=/tmp npm_config_cache=/tmp/rr-npm-cache` because `roadrunner` is a `--no-create-home` service account. Install full dependencies first so `tailwindcss` is available for `npm run build`, then prune `devDependencies`.)*

### Step B — Generate Secure Per-Node Configuration (`/etc/roadrunner/roadrunner.env`)
Run `deploy/prepare-node-env.sh` locally on each VM so passwords are copied directly from `/root/.roadrunner_*.cnf` with `chmod 0640 root:roadrunner` and zero stdout secret exposure:
```bash
cd /opt/road-runner-oltp
bash deploy/prepare-node-env.sh --node-env production --app-host 127.0.0.1
APP_ENV_FILE=/etc/roadrunner/roadrunner.env node -e "require('./src/config').loadConfig(); console.log('CONFIG_OK')"
```
*(If `test:concurrency` or `test:recovery:central` will later be run on the VM, remember both scripts intentionally refuse `NODE_ENV=production`; temporarily test with `--node-env development` on an authorized non-production window and switch back to `production` afterward.)*

### Step C — Run Additive Migrations & Verify Integrity Before Boot
1. On **all three VMs** (`central`, `odd`, `even` — each using its local `roadrunner_app` user):
   ```bash
   cd /opt/road-runner-oltp
   APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run migrate:recovery -- --node "$(grep '^NODE_ID=' /etc/roadrunner/roadrunner.env | cut -d= -f2)" --allow-remote
   ```
2. On **`stadvdb-s01-02-server0` (`central`) ONLY**:
   ```bash
   cd /opt/road-runner-oltp
   APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run migrate:central -- --allow-remote
   ```
3. Verify read-only dataset integrity, parity, reconstruction (`20,000/20,000`), and migration presence from any VM:
   ```bash
   APP_ENV_FILE=/etc/roadrunner/roadrunner.env npm run verify:cloud -- --allow-remote --check-migrations
   ```

### Step D — Install & Start Persistent `systemd` Service
On each VM:
```bash
cp /opt/road-runner-oltp/deploy/roadrunner.service /etc/systemd/system/roadrunner.service
systemctl daemon-reload
systemctl enable --now roadrunner
systemctl status roadrunner --no-pager
journalctl -u roadrunner -n 30 --no-pager
```
*(Note: `roadrunner.service` intentionally avoids `Requires=mysql.service` so stopping local MySQL keeps the Express application running and able to serve surviving peer databases.)*

---

## 4. HTTP Accessibility & Firewall Options
Currently UFW allows only `22/tcp` and peer MySQL `3306/tcp`. Two safe access patterns exist:

1. **Zero-Exposure SSH Tunneling (Recommended Default with `--app-host 127.0.0.1`):**
   - `AllowTcpForwarding` is enabled on all three VMs.
   - Forward all three live web apps directly to your workstation over existing SSH ports:
     ```powershell
     ssh -N -L 3001:127.0.0.1:3001 -p <SERVER0_SSH_PORT> root@<CCS_SSH_GATEWAY>
     ssh -N -L 3002:127.0.0.1:3002 -p <SERVER1_SSH_PORT> root@<CCS_SSH_GATEWAY>
     ssh -N -L 3003:127.0.0.1:3003 -p <SERVER2_SSH_PORT> root@<CCS_SSH_GATEWAY>
     ```
   - Browse `http://127.0.0.1:3001`, `http://127.0.0.1:3002`, and `http://127.0.0.1:3003`, or verify health locally on each VM via `curl -sSf http://127.0.0.1:<port>/health`.

2. **Direct VPC / Reverse-Proxy HTTP (If External/Peer HTTP URLs Are Required):**
   - Bind `--app-host 0.0.0.0` (or place Nginx/Caddy TLS on `:80`/`:443` proxying to `127.0.0.1:3001..3003`) and allow only required subnet/proxy ports in `ufw` (e.g., `ufw allow from 10.20.0.0/16 to any port 3001 proto tcp`). Note gateway NAT forwarding rules on CCS Cloud outside the VM must match any external URL shared for grading.

---

## 5. Application Code Rollback (Preserving Database Tables)
Code rollback cannot guarantee zero data loss for in-flight requests or cross-version schema changes. Before rolling back:
1. Quiesce incoming write traffic, inspect `GET /api/recovery/status`, and replay or record any pending `RecoveryLog` entries before taking nodes offline (in-flight writes interrupted during `systemctl stop` may return `UNCERTAIN_COMMIT` and require manual verification).
2. Confirm the target rollback commit is compatible with the existing `Orders`, `OrderIdAllocator`, and `RecoveryLog` schemas; take a logical backup if any state transition is uncertain.
3. Stop the service cleanly without dropping MySQL tables: `systemctl stop roadrunner`.
4. Check out the prior verified commit in `/opt/road-runner-oltp`, run `su -s /bin/bash roadrunner -c "cd /opt/road-runner-oltp && npm ci && npm run build && npm prune --omit=dev"`, and start `systemctl start roadrunner`.
5. Preserve `Orders`, `OrderIdAllocator`, and `RecoveryLog`:
   - `OrderIdAllocator` and `RecoveryLog` are additive infrastructure tables; rolling back application code leaves existing rows in place without creating or restoring a snapshot.
   - Never lower `OrderIdAllocator.nextId` below `MAX(Orders.id) + 1`.
