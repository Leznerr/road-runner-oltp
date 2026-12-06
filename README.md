# Road Runner — Project Overview

**Road Runner** is a distributed order and delivery management system developed for **STADVDB MCO2 (Group 2)**.

### Current Implementation Status
*Last updated: 2026-12-06 (`PR #52` synced on `main` @ `dc502fb`; deployed cloud apps verified at `b1ad49b`).*

| Area | Owner | Status |
|---|---|---|
| Database baseline: schema, 20,000-row dataset, odd/even fragments, three-node Docker Compose, verification tooling | A | **Complete.** Three CCS Cloud MySQL `8.0.46` nodes provisioned and verified (`Orders` baseline `20,000` / `10,000` / `10,000`, `0` overlaps). |
| Application & HTTP foundation: config, three shared pools, transactions, Express app, error handling, graceful shutdown | A | **Complete.** |
| Operations console: Overview, Orders, Reports, Node Status, Concurrency, Replication, Recovery | A / B / C / D | **Complete.** Node Status runs live health checks; Orders supports CRUD, search, sort, pagination, and partial/freshness warnings; Replication shows recent propagations; Recovery shows per-node outbox counts and manual replay; Concurrency shows the write protocol and session log. |
| Add / edit / delete orders (`POST`/`PATCH`/`DELETE /api/orders`) | B | **Complete.** Writes work from any node. Node 1 allocates global IDs (`OrderIdAllocator`) and enforces global `orderNumber` uniqueness. If a fragment database is unreachable, edits and deletes fail over to Node 1; if Node 1 is unreachable, updates and deletes of existing orders run in degraded fragment-lock mode and log missed writes. |
| Concurrency control: strict 2PL with Node 1 as the global lock manager | B | **Complete (`READ COMMITTED` selected & verified on CCS Cloud).** Per-order `GET_LOCK` locks are taken in a fixed order, deadlocks are retried only after a confirmed rollback, and uncertain commits are never retried. Local FIFO queues and session caps bound Node 1 connection pressure. See [docs/CONCURRENCY_DESIGN.md](docs/CONCURRENCY_DESIGN.md). |
| Concurrency experiments: Cases 1–3 × 4 isolation levels | A / B / C / Maxy | **Complete on CCS Cloud (`#20–#22` closed; `#24` verified; historical preliminary Compose runs retained in `*_local.md`).** CCS Cloud results across active Role C replication: `236` primary cross-node SQL trials (Case 1 `20`; Case 2 `120`; Case 3 `72` both-committed + `24` expected `NOT_FOUND` rejections) + `72` same-node controls + `72` uncoordinated baselines + `40` Case 3 5-field retests (`24` both-committed + `8` expected `NOT_FOUND` + `8` same-node controls) + `68` live HTTP trials (`20` Case 1 + `24` Case 2 + `24` Case 3 [`17` both-committed + `7` expected rejections]) + `20` rotated `30 s` benchmarks (`437,673` ops). Consolidated in [validation/concurrency/summary_cloud.md](validation/concurrency/summary_cloud.md); **`READ COMMITTED`** retained (`728.4 ± 48.7` confirmed tx/s, `0 ms` Case 2 blocking). |
| Read, search, sort and pagination (`GET /api/orders`, `GET /api/orders/:id`) | A / C | **Complete (`#17`, `#19` closed).** Reads route to Node 1 first and fall back to fragments on connection failure, exposing `X-Read-Source`, `X-Read-Missing`, and `X-Read-Freshness` (`current` \| `catching-up` \| `unverified`). Per-order transactional outbox staging and `RecoveryLog` checks ensure missing/diverged outboxes report truthful warnings. See [docs/REPLICATION_DESIGN.md](docs/REPLICATION_DESIGN.md) §4–§5. |
| Text reports (`GET /api/reports`) | A | **Complete (`#12` closed).** Summary, integrity, and delivery `text/plain` reports deduplicate logical orders, verify placement/replicas, and warn cleanly on partial/unavailable nodes (`200`, `400`, `503`). |
| Two-way replication (`replicateMutation`) | C | **Complete (`#15`, `#22` closed).** Every committed insert, update and delete propagates post-commit inside the writer's global lock (`central ↔ parity fragment`), honors `assignedColumns`, detects unexplained `divergedColumns` (`REPLICATION_DIVERGED`) without overwriting newer values, and prevents stale replay overwrites. See [docs/REPLICATION_DESIGN.md](docs/REPLICATION_DESIGN.md). |
| Failure recovery and catch-up of missed writes | D | **Complete & cloud-verified (`#16`, `#23` closed).** `RecoveryLog` outbox (`sql/04_recovery_log.sql`) stages `in_flight` mutations transactionally inside the source transaction, replays missed/degraded/failover writes via ordered `GET_LOCK` catch-up (`GET /api/recovery/status`, `POST /api/recovery/replay`, `15 s` loop), handles `partially_applied`/`skipped_stale` conflicts, and passed **`14/14` CCS Cloud recovery case records** (`FR-1: 3/3`, `FR-2: 3/3`, `FR-3: 4/3 [odd+even]`, `FR-4: 4/3 [odd+even]`, `32/32` missed writes reconciled, `3/3` interruption proofs). |
| CCS Cloud deployment across three VMs | All | **Deployed & verified on CCS Cloud (`b1ad49b`).** All three VMs (`central`, `odd`, `even`) run hardened `roadrunner.service` (`TX_ISOLATION_LEVEL=READ COMMITTED`, TLS peer `verify_identity`) with `20,000` / `10,000` / `10,000` byte-exact reconstruction ([ISSUE19_CLOUD_DEPLOYMENT_REPORT.md](validation/cloud/issue19/ISSUE19_CLOUD_DEPLOYMENT_REPORT.md), [ISSUE24_ISOLATION_AND_READINESS_REPORT.md](validation/cloud/issue24/ISSUE24_ISOLATION_AND_READINESS_REPORT.md)). |

---

## Developer Setup Guide

The same steps work on **Linux, macOS and Windows**. Every project command is an `npm` script, so no PowerShell, Bash or host MySQL client is required. Commands in code blocks work in Bash, zsh, PowerShell and Windows Command Prompt unless marked otherwise.

Ordinary team members do **not** need the original 40 MB source archive or the 87 MB SQL dump.

### Prerequisites

| Tool | Version | Linux | macOS | Windows |
|---|---|---|---|---|
| Git | any recent | distro package (`apt install git`, `dnf install git`) | `xcode-select --install` or Homebrew | [Git for Windows](https://git-scm.com/download/win) |
| Node.js + npm | Node `24 LTS` (`>=24.0.0 <25.0.0`), npm `>=10` | [nodejs.org](https://nodejs.org/), `nvm`, or `fnm` | [nodejs.org](https://nodejs.org/), Homebrew, `nvm`, or `fnm` | [nodejs.org](https://nodejs.org/) installer, `nvm-windows`, or `fnm` |
| Docker with Compose v2 | Engine `28.x` / Compose `v2.39+` tested | Docker Engine + Compose plugin. To run `docker` without `sudo`, add yourself to the `docker` group (`sudo usermod -aG docker $USER`, then log out and in). | Docker Desktop, or Colima (`brew install colima docker docker-compose`, then `colima start`) | Docker Desktop with the WSL 2 backend |

Check your setup:
```
node --version
npm --version
docker compose version
```

### 1. Install dependencies and create your local env files
```
git clone https://github.com/Leznerr/road-runner-oltp.git
cd road-runner-oltp
npm ci
npm run setup:env
```
`npm run setup:env` creates two git-ignored files from the templates, with a freshly generated local database password that matches in both:
- `.env`, used by Docker Compose;
- `.env.app`, used by the Node app.

It never overwrites existing files. `npm run setup:env -- --force` regenerates them; after that, run `docker compose down -v` so the databases pick up the new password.

> To edit the files yourself, copy `.env.example` to `.env` and `.env.app.example` to `.env.app`. Then set the same value for `MYSQL_APP_PASSWORD` in `.env` and for `DB_CENTRAL_PASSWORD`, `DB_ODD_PASSWORD` and `DB_EVEN_PASSWORD` in `.env.app`. Never commit either file.

### 2. Start and verify the three local MySQL nodes
```
docker compose up -d --wait
npm run verify:nodes
```
The first start loads the seed data, which takes about a minute. The check ends with `ALL_THREE_NODES_VERIFIED`, which means:
- Central has `20,000` rows;
- Node 2 has `10,000` odd IDs and Node 3 has `10,000` even IDs;
- `0` IDs overlap between Node 2 and Node 3;
- the two fragments reconstruct Central byte for byte (`20,000/20,000`).

`npm run verify:nodes` checks the original seeded data. If you have added or deleted orders, run it after a reset (`docker compose down -v`). On Windows, the original `scripts/verify-nodes.ps1` still works and gives the same result.

Node 1 also needs the global order ID allocator (`OrderIdAllocator`). Fresh volumes create it automatically; for volumes created before it existed, run once:
```
npm run migrate:central
```
It is idempotent and prints `MIGRATE_CENTRAL_OK`. Order ids are never reused, even after deleting the highest order (see `docs/CONCURRENCY_DESIGN.md` §3.4).

### 3. Build, test, and run the app
```
npm run build:css
npm test
npm run test:integration
npm start
```
- `npm test` runs the unit, config and HTTP tests. It needs neither `.env.app` nor Docker.
- `npm run test:integration` runs against the local Docker nodes. `npm run test:all` runs both.
- `npm start` serves the console at http://127.0.0.1:3001 as Node 1 (`central`). `npm run dev` restarts on file changes.
- Use `npm run watch:css` while editing styles.

**Run all three nodes locally.** Use one terminal per node:
```
npm run start:central
npm run start:odd
npm run start:even
```
These start on ports `3001`, `3002` and `3003`, with no OS-specific environment variable syntax needed. Every instance reaches all three databases, so you can add, edit or delete orders from any of them.

**Concurrency experiments (Cases 1–3):**
```
npm run test:concurrency -- --case 1 --level all --repeat 5
npm run test:concurrency -- --case 2 --level all --repeat 5 --bench
npm run test:concurrency -- --case 3 --level all --repeat 5 --baseline
npm run test:concurrency:summary
```
- `--repeat 5` runs each placement × level five times, and the reports show rates and mean ± sd.
- `--baseline` adds a Case 3 control group: the same writers without the coordinator.
- The summary command merges all three cases into `validation/concurrency/summary_local.md`.
- The **graded runs** must use the deployed cloud system with real replication. See [docs/CLOUD_RUNS.md](docs/CLOUD_RUNS.md).
- Use `--case 1` for Role A and `--case 3` for Role C.
- The harness only creates and removes its own `MCO2-TEST-` orders.
- Against CCS Cloud, point `APP_ENV_FILE` at the cloud env and add `--target cloud --allow-remote`.
- See [§6 of the design doc](docs/CONCURRENCY_DESIGN.md) for details.

### Troubleshooting
| Symptom | Fix |
|---|---|
| `Cannot connect to the Docker daemon` / `docker.sock` errors | Start Docker Desktop. On macOS with Colima, run `colima start`. On Linux, run `sudo systemctl start docker`. |
| `permission denied` on `docker` (Linux) | Add yourself to the `docker` group (see Prerequisites) or prefix the commands with `sudo`. |
| `Ports are not available` / port `3311`–`3313` already in use | Another MySQL is using the port. Change `NODE1_PORT`, `NODE2_PORT` and `NODE3_PORT` in `.env` **and** the matching `DB_*_PORT` values in `.env.app`. |
| Requests return `503 DB_UNAVAILABLE` "The database is busy" under heavy load | Every pooled connection stayed busy past `DB_ACQUIRE_TIMEOUT_MS`. Raise `DB_POOL_LIMIT`, or raise `DB_ACQUIRE_TIMEOUT_MS` if waiting longer is acceptable. |
| `Access denied for user 'roadrunner_app'` | The volumes were created with a different password. Run `docker compose down -v`, then `docker compose up -d --wait`. |
| `Unsupported engine` on `npm ci` | Install Node `24` (`nvm install 24`, or `fnm install 24`). |
| Line-ending warnings on Windows | Already handled: `.gitattributes` keeps the SQL seeds and scripts at LF on every OS. |
| `EADDRINUSE` on `3001` | Another app instance is already running. Stop it, or use `npm run start:odd` / `npm run start:even`. |

> **Shutdown note:** Ctrl+C stops the app gracefully on every OS, within a 5,000 ms deadline. On Linux and macOS, `SIGTERM` does the same. On Windows, an external `SIGTERM` ends the process immediately without running the shutdown handlers.

---

## REST API

Errors always use `{ "error": { "code", "message", "details" } }`. Routes that are not implemented yet return **`501 Not Implemented`** rather than fabricated data.

| Method | Endpoint | Responsibility | Inputs / notes | Status codes |
|---|---|---|---|---|
| `GET` | `/health` | Application and per-node database connectivity | Independent authenticated probes using the shared pools | `200`, `503` |
| `GET` | `/api/orders` | List, search, sort and paginate `Orders` | Query: `page` (`1..1000`, default `1`), `limit` (`1..100`, default `25`), `sortBy` (canonical fields), `sortDir` (`ASC\|DESC`), `orderNumber` (prefix match), `userId`, `deliveryRiderId`, `dateFrom`/`dateTo` (`YYYY-MM-DD`). Returns a JSON array of orders. Headers: `X-Read-Source`, `X-Read-Missing` (when a fragment is down), `X-Read-Freshness` (`current\|catching-up\|unverified`). | `200`, `400`, `503` |
| `GET` | `/api/orders/:id` | Retrieve one order by `id` | Path param `:id` (`1..2147483647`). Reads Node 1, or the row's fragment if Node 1 is unreachable, with `X-Read-Source` and `X-Read-Freshness`. | `200`, `400`, `404`, `503` |
| `GET` | `/api/replication/events` | Recent propagations made by this app instance (in memory, newest first) | — | `200` |
| `GET` | `/api/recovery/status` | Outbox pending/applied/partially_applied/skipped_stale counts across reachable nodes (`RecoveryLog`) | Returns per-node reachability and status counts | `200` |
| `POST` | `/api/recovery/replay` | Trigger ordered catch-up replay of pending missed writes | Optional query: `target` (`central\|odd\|even`) | `200`, `400`, `503` |
| `GET` | `/api/reports` | Operational `text/plain` reports *(Summary, Integrity, Delivery)* | Query: `type` (`summary\|integrity\|delivery`, default `summary`); checks all reachable nodes and warns on partial coverage | `200`, `400`, `503` |
| `POST` | `/api/orders` | Create an order | JSON body with `orderNumber` (1–50 characters), `userId`, `deliveryRiderId` (positive integers) and `deliveryDate` (`YYYY-MM-DD`). `id` is assigned globally and rejected if sent. | `201`, `400`, `409`, `413`, `503` |
| `PATCH` | `/api/orders/:id` | Update an order | JSON body with at least one of the four fields above | `200`, `400`, `404`, `409`, `413`, `503` |
| `DELETE` | `/api/orders/:id` | Delete an order | Path param `:id` | `200`, `400`, `404`, `409`, `503` |

**What a successful write returns:**
- `order` (or `deleted`), and `placement`;
- `meta`: `writeNode`, `isolationLevel`, `attempts`, `lockWaitMs`, `txMs`;
- `replication`: `{ status: "applied", targetNode, action }` once the other copy holds the change (`action` is `inserted`, `updated`, `deleted` or `already-applied`), `{ status: "pending", code: "QUEUED_BEHIND_PENDING" }` when older missed writes are already pending for the order, or `{ status: "failed", code }` when the commit stands but live propagation failed;
- `recovery` (when staged work stays pending, queued behind pending work, diverged, or unsettled): `{ logged: true, logNode, seq, targetNode }` (or `{ ...staged, settled: false }` if post-commit settlement of an `in_flight` outbox entry fails, leaving the staged entry for safe idempotent replay). In standard wired operation, transactional outbox staging failures roll back the source transaction before commit (`500`/`503`), preventing unlogged committed gaps.

**Status `409`:**
- `CONFLICT`: a duplicate `orderNumber`, or a lock conflict that still failed after the bounded retries.
- `LOCK_TIMEOUT`: another transaction held the order's lock for longer than `LOCK_TIMEOUT_S`.

**Commit outcome unknown:** if the database connection drops during commit, the request returns `500 UNCERTAIN_COMMIT` and is never retried automatically. Verify the order before resubmitting.

**Other errors:**
- Repeated or nested query parameters (`?orderNumber=a&orderNumber=b`, `?limit[x]=1`) return `400 BAD_REQUEST`.
- Invalid JSON returns `400 MALFORMED_JSON`.
- Bodies over `64kb` return `413 PAYLOAD_TOO_LARGE`.
- Unknown routes return `404 NOT_FOUND`.

Error responses never echo arbitrary request URLs or internal details; only allowlisted metadata fields are exposed.

**Transaction and pool settings in `.env.app`** (all optional):

| Setting | Default | Allowed values |
|---|---|---|
| `TX_ISOLATION_LEVEL` | `READ COMMITTED` | `READ UNCOMMITTED`, `READ COMMITTED`, `REPEATABLE READ`, `SERIALIZABLE` |
| `LOCK_TIMEOUT_S` | `5` | `1`–`30` seconds |
| `DB_ACQUIRE_TIMEOUT_MS` | `5000` | `100`–`60000` ms. Longest wait for a free pooled connection before returning `503 DB_UNAVAILABLE` |

### Database health

Node Status checks connectivity on entry and on **Refresh Status**. Each check returns JSON with `Cache-Control: no-store`. HTTP 200 means all three probes succeeded. HTTP 503 means at least one probe did not succeed and still carries the complete observation.

- `status` is `healthy` for three successes, `degraded` for one or two, and `unavailable` for zero.
- `application` contains `status: "reachable"` and the serving `nodeId`. `checkedAt` is the UTC completion time. `durationMs` measures the current request using a monotonic clock.
- `nodes` lists `central`, `odd`, and `even` in that order. Each entry contains `id`, `status`, `durationMs`, and an optional fixed `reason`. A node is `reachable`, `unavailable` after a failed verification, `timeout` after a deadline, or `unverified` when no probe could complete. A pending acquisition can produce an immediate unverified result with a zero duration on a subsequent request. Timeout reasons are `ACQUIRE_TIMEOUT` and `QUERY_TIMEOUT`. Unverified reasons are `POOL_BUSY`, `POOL_CLOSED`, and `PROBE_PENDING`. Failure reasons are `CONNECTION_FAILED`, `QUERY_FAILED`, and `UNEXPECTED_RESULT`.

Probes run concurrently so a slow node does not delay starting either peer. Each pins a pooled connection for one authenticated read-only query with a 3-second total budget. The queue limit bounds waiter count. The probe deadline bounds how long the HTTP response waits. Overlapping requests share one probe per node. A timed-out acquisition retains its slot until it settles, and its late connection is released without running a query. A timed-out query connection is destroyed. The timeout describes the client's wait and does not confirm server-side cancellation.

To verify locally, start the three Compose nodes and the application, then open Node Status or request `/health`. In an authorized local environment, stop one Compose service, refresh to see the two remaining nodes, start the service again, and refresh once it accepts queries. Run `npm run verify:nodes` to verify the canonical datasets separately.

Health observations measure authenticated query connectivity from the serving application node at a specific time. They do not verify schema completeness, data consistency, replication freshness, global write availability, or recovery. InnoDB crash recovery handles the local database's durable state. Missed remote updates require a distributed recovery mechanism.

---

## Node Connection Configuration

All three local Compose nodes bind strictly to `127.0.0.1` and share the canonical `Orders` table (`InnoDB`, `utf8mb4`, `utf8mb4_0900_ai_ci`):

| Logical Node | Compose Service | Database Name | Default Host Port | Fragmentation Criterion | Expected Rows |
|---|---|---|---:|---|---:|
| Node 1 (Central) | `node1-central` | `roadrunner_central` | `3311` (`NODE1_PORT`) | Complete working set (`id` `1..20,000`) | `20,000` |
| Node 2 (Odd Fragment) | `node2-odd` | `roadrunner_shard_odd` | `3312` (`NODE2_PORT`) | Odd primary keys (`MOD(id, 2) = 1`) | `10,000` |
| Node 3 (Even Fragment) | `node3-even` | `roadrunner_shard_even` | `3313` (`NODE3_PORT`) | Even primary keys (`MOD(id, 2) = 0`) | `10,000` |

Connect applications using the scoped non-root account `MYSQL_APP_USER` (default: `roadrunner_app`) configured per pool in `.env.app`. For remote CCS Cloud peer connections using `verify_identity`, use SAN-compatible DNS hostnames rather than IP literals so `mysql2` enforces server identity verification.

> **Note:** Local Compose services are for local development and testing only. Production CCS Cloud VMs (`central`, `odd`, `even`) run the Express app (`b1ad49b`) under `roadrunner.service` configured with `TX_ISOLATION_LEVEL=READ COMMITTED` and `verify_identity` peer TLS.

---

## Shared Modules & Integration Boundaries

* [src/config/](src/config/) — Loads `.env.app` via `process.loadEnvFile` (external env takes precedence; ignores `.env`), validates node ID, ports, pool/queue/timeout bounds, and TLS rules, and exposes `sanitizeConfig()`.
* [src/db/](src/db/) — Exports `createPoolManager`, `initPools`, `getPoolManager`, `closeAllPools` (3 lazy `mysql2/promise` pools with `dateStrings: ['DATE']`, `multipleStatements: false`, bounded `queueLimit`, and distinct query timeout — `queueLimit` bounds waiter count rather than wall-clock duration, so the health service enforces its own acquisition and probe deadline), deterministic modulo-2 placement (`validateOrderId`, `getFragmentNode`, `getRecordPlacement`), `DatabaseError` redaction (`toSafeJSON`), and pinned-connection `withTransaction` / `withTransactionOnManager` / `withTransactionOnConnection`.
* [src/app.js](src/app.js) & [src/server.js](src/server.js) — Dependency-injected Express factory (`createApp`) and lifecycle entrypoint (`startServer`) with bounded graceful shutdown.
* [src/http/errors.js](src/http/errors.js) & [src/routes/](src/routes/) — Sanitized HTTP error mapping and thin REST routers.
* **Domain modules:**
  * [src/orders/](src/orders/): `createOrderService`, canonical `ORDER_FIELDS`, and request parsers (`parseCreateOrderBody`, `parseUpdateOrderPatch`). Both reads and writes are implemented.
  * [src/transactions/](src/transactions/): `createTransactionCoordinator`. Strict 2PL with Node 1 as the global lock manager, degraded fragment-lock fallback on Node 1 outage, write-node selection (`resolveWriteNode`), global monotonic ID allocation (`OrderIdAllocator`), and bounded retries (B).
  * [src/reports/](src/reports/): `createReportService` and `ALLOWED_REPORT_TYPES` (`summary`, `integrity`, `delivery`) (A).
  * [src/replication/](src/replication/): `createReplicationManager` with `replicateMutation` (two-way, idempotent, column-delta apply) and `recentEvents` (C).
  * [src/access/](src/access/): `createReadRouter`, transparent reads by id and search with fragment fallback (C, with A).
  * [src/recovery/](src/recovery/): `createRecoveryManager` with `RecoveryLog` missed-write persistence, ordered replay (`replayPendingOperations`), and `getStatus` (D).
* **Tooling ([scripts/](scripts/)):**
  * `setup-env.js` (`npm run setup:env`);
  * `verify-nodes.js` (`npm run verify:nodes`) and `verify-cloud-nodes.js` (`npm run verify:cloud`);
  * `start-node.js` (`npm run start:<node>`);
  * `concurrency/` (`npm run test:concurrency`, `test:concurrency:summary`, `test:concurrency:postcheck`);
  * `recovery/` (`npm run test:recovery:central`, `npm run test:recovery:fragment`, `scripts/recovery/cloud-recovery.js`).

---

## Start, Stop, and Reset Operations (Docker Compose)

- **Stop containers without losing data:** `docker compose stop`
- **Start existing containers again:** `docker compose start` (or `docker compose up -d --wait`; initialized volumes are preserved and seed scripts are **not** re-executed)
- **Remove containers while keeping data volumes:** `docker compose down`
- **Intentional destructive reset** *(deletes all local node data volumes so the initial seeds reload fresh on next startup)*:
  ```
  docker compose down -v
  ```

---

## Database Architecture

- **Engine & Charset:** MySQL `8.0.46` (`InnoDB`, `utf8mb4`, `utf8mb4_0900_ai_ci`).
- **Canonical Table (`Orders`):** Five columns (`id INT PRIMARY KEY`, `orderNumber VARCHAR(50) UNIQUE NOT NULL`, `userId INT NOT NULL`, `deliveryDate DATE NOT NULL`, `deliveryRiderId INT NOT NULL`).
- **Fragmentation:** Deterministic horizontal fragmentation by `MOD(id, 2)` across `node2-odd` and `node3-even`, with full working replica on `node1-central`.

See [docs/TECHNICAL_DEFENSE.md](docs/TECHNICAL_DEFENSE.md) for the complete database design rationale and verification details.

---

## Collaboration Conventions & Open Integration Decisions

- **Do not commit secrets or raw archives:** `.env`, `.env.app`, credentials, private keys, `node_modules/`, `MCO1_dataset_ecommerce.zip`, and `source_data/` are excluded by `.gitignore`.
- **Do not edit verified seeds or `sql/01_schema.sql` directly:** Their SHA-256 fingerprints are tracked for data integrity across all nodes.
- **Maintainer-only dataset regeneration:** `scripts/prepare-datasets.ps1` ([docs/MAINTAINER_GUIDE.md](docs/MAINTAINER_GUIDE.md)) is still a Windows PowerShell script that uses Windows-style paths. Ordinary development never needs it; the committed seeds under `datasets/` are what every OS uses.
- **Resolved group decisions:**
  - **Global ID allocation:** `MAX(id)+1` on Node 1, under a global lock.
  - **Global `orderNumber` uniqueness:** checked on Node 1 under a per-number lock.
  - **Write authority and concurrency control:** strict 2PL with Node 1 as the lock manager.

  See [docs/CONCURRENCY_DESIGN.md](docs/CONCURRENCY_DESIGN.md) §3.
- **Current post-cloud-validation status & remaining work:**
  - Issues `#12–#23` are closed on GitHub; CCS Cloud deployment (`b1ad49b`, `#19`), Cases 1–3 concurrency/benchmark runs (`#20–#22`), and 4-case cloud recovery validation (`14/14` records, `#23`) are verified in [validation/cloud/](validation/cloud/issue24/ISSUE24_ISOLATION_AND_READINESS_REPORT.md) and [summary_cloud.md](validation/concurrency/summary_cloud.md);
  - Issue `#24` (`READ COMMITTED` final isolation selection and technical readiness) is awaiting final teammate acceptance/merge (`PR #52`);
  - remaining deliverables are compliance documentation under `#28`, final student report/slides (`#25–#27`), and submission/presentation (`#29–#30`).
- **Resolved by C (2026-12-02):** replication semantics (see [docs/REPLICATION_DESIGN.md](docs/REPLICATION_DESIGN.md)), and reads use `TX_ISOLATION_LEVEL`.
