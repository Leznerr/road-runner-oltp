# Road Runner — Project Overview

**Road Runner** is a distributed order and delivery management system developed for **STADVDB MCO2 (Group 2)**.

### Current Implementation Status
- **Database Baseline (Complete):** Canonical 5-column MySQL `8.0.46` (`InnoDB`) schema, verified initial `20,000`-record dataset and odd/even horizontal fragments, reproducible three-node Docker Compose development environment, cross-instance verification tooling, and maintainer source-preparation scripts. Three CCS Cloud MySQL `8.0.46` database containers are provisioned and verified at the database/TLS layer.
- **Application & HTTP Foundation (Implemented Locally):** Private Node.js `24 LTS` (`CommonJS`) manifest, Tailwind CSS v4 static stylesheet pipeline (`src/styles/input.css` → `public/css/styles.css`), validated application environment loader ([src/config/](src/config/)), shared three-pool `mysql2/promise` and pinned-connection transaction layer ([src/db/](src/db/)), Express application factory ([src/app.js](src/app.js)), HTTP server startup/graceful-shutdown entrypoint ([src/server.js](src/server.js)), centralized JSON error handling ([src/http/errors.js](src/http/errors.js)), provisional REST route contracts ([src/routes/](src/routes/)), and domain integration boundaries ([src/orders/](src/orders/), [src/reports/](src/reports/), [src/transactions/](src/transactions/), [src/replication/](src/replication/), [src/recovery/](src/recovery/)).
- **Operations Console:** The Express root serves Overview, Orders, Reports, Node Status, and integration pages for Concurrency, Replication, and Recovery. Orders, Reports, and Node Status display the current API availability. See [PRODUCT.md](PRODUCT.md) and [DESIGN.md](DESIGN.md).
- **Pending (Not Yet Implemented):** Read/search/sort/pagination queries, operational text-report generation, global ID allocation, global `orderNumber` uniqueness, distributed concurrency control, custom bidirectional replication, crash recovery, and CCS Cloud deployment of the Express application.

---

## Developer Setup Guide

Ordinary team members do **not** need the original 40 MB source archive, the 87 MB SQL dump, or a separate host MySQL installation to start developing.

### Prerequisites
- **Git**
- **Node.js `24 LTS`** (`>=24.0.0 <25.0.0`) and **npm `>=10.0.0`**
- **Docker Desktop** (or Docker Engine with Docker Compose v2; tested with Docker Engine `28.4.0` and Docker Compose `v2.39.4`)
- **Windows PowerShell** (for running `.ps1` verification scripts; individual MySQL queries also work with any standard `mysql` client)

### 1. Start the Three Local MySQL Databases (Docker Compose)

1. **Create `.env`** from `.env.example` and replace placeholder passwords:
   ```powershell
   Copy-Item .env.example .env
   ```
   Edit `.env` and set non-placeholder values for `MYSQL_APP_PASSWORD` and `MYSQL_ROOT_PASSWORD`. Never commit `.env`.

2. **Start and initialize all three MySQL 8.0.46 InnoDB nodes:**
   ```powershell
   docker compose up -d --wait
   ```

3. **Verify initialization, schema, and cross-instance data integrity:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\verify-nodes.ps1
   ```
   Expected output ends with `ALL_THREE_NODES_VERIFIED` (`20,000` rows on Central, `10,000` odd IDs on Node 2, `10,000` even IDs on Node 3, `0` overlapping IDs, and `20,000/20,000` byte-exact reconstruction).

### 2. Initialize Dependencies, Configure Environment & Launch HTTP Server

1. **Install exact Node.js dependencies:**
   ```powershell
   npm ci
   ```

2. **Compile Tailwind CSS (`public/css/styles.css`):**
   ```powershell
   npm run build:css
   ```
   *(Use `npm run watch:css` during active frontend work.)*

3. **Run offline unit, config, and HTTP tests** *(works immediately on a fresh checkout without `.env.app` or running MySQL containers)*:
   ```powershell
   npm test
   ```

4. **Configure `.env.app`:**
   ```powershell
   Copy-Item .env.app.example .env.app
   ```
   Edit `.env.app` so `DB_CENTRAL_PASSWORD`, `DB_ODD_PASSWORD`, and `DB_EVEN_PASSWORD` match `MYSQL_APP_PASSWORD` from `.env`, keeping `127.0.0.1` ports `3311`, `3312`, `3313` and `TLS_MODE=disabled` for local Docker Compose. Never commit `.env.app`.

5. **Run local Docker MySQL integration tests or the full suite:**
   ```powershell
   npm run test:integration
   npm run test:all
   ```

6. **Start the Express HTTP application server:**
   ```powershell
   npm start
   ```
   *(Or `npm run dev` for Node `--watch` mode during development.)*
   The server binds to `http://<APP_HOST>:<APP_PORT>` (default `http://127.0.0.1:3001`), serves static assets from `public/`, initializes the lazy database pools without blocking startup on unreachable nodes, and handles `SIGINT`/`SIGTERM` gracefully.
   Open the server root to use the operations console. Node Status checks live database connectivity. Order queries and report generation return HTTP 501 at this checkpoint.

---

## Provisional REST API Contracts

All unimplemented endpoints currently return **`501 Not Implemented`** with `{ "error": { "code", "message", "details" } }` rather than returning fabricated records or fake success responses:

| Method | Endpoint | Intended Responsibility | Provisional Inputs / Notes | Status Codes |
|---|---|---|---|---|
| `GET` | `/health` | Application and per-node database connectivity | Independent authenticated probes using the shared pools | `200`, `503` |
| `GET` | `/api/orders` | List, search, sort & paginate `Orders` | Query: `page` (`1..1000`, default `1`), `limit` (`1..100`, default `25`), `sortBy` (canonical fields), `sortDir` (`ASC\|DESC`), `orderNumber`, `userId`, `deliveryRiderId`, `dateFrom`/`dateTo` (`YYYY-MM-DD`). Fragment/node routing stays behind the service boundary (location transparency). | `400`, `501` *(planned `200`, `503`)* |
| `GET` | `/api/orders/:id` | Retrieve single order by `id` | Path param `:id` (`1..2147483647`); preserves `deliveryDate` as `YYYY-MM-DD` | `400`, `501` *(planned `200`, `404`, `503`)* |
| `GET` | `/api/reports` | Operational `text/plain` reports | Query: `type` (`summary\|integrity\|delivery`, default `summary`) | `400`, `501` *(planned `200`, `503`)* |
| `POST` | `/api/orders` | Create new order | JSON body (`<=64kb`); awaits global ID allocation & write coordination | `400`, `413`, `501` *(planned `201`, `503`)* |
| `PATCH` | `/api/orders/:id` | Update existing order | Path param `:id`, JSON body (`<=64kb`); awaits concurrency & replication protocols | `400`, `413`, `501` *(planned `200`, `404`, `503`)* |
| `DELETE` | `/api/orders/:id` | Delete existing order | Path param `:id`; awaits concurrency & replication protocols | `400`, `501` *(planned `200`, `404`, `503`)* |

Repeated or nested query parameters (such as `?orderNumber=a&orderNumber=b` or `?limit[x]=1`) return `400 BAD_REQUEST`. Invalid JSON returns `400 MALFORMED_JSON`, oversized bodies (`>64kb`) return `413 PAYLOAD_TOO_LARGE`, and unknown routes return `404 NOT_FOUND` without reflecting arbitrary request URLs or internal error metadata. Public error responses only expose allowlisted metadata fields.

> **Signal Handling Note:** `SIGINT` and `SIGTERM` handlers are registered prior to announcing HTTP readiness and enforce a bounded 5,000 ms graceful shutdown deadline (`DEFAULT_SHUTDOWN_TIMEOUT_MS`, configurable programmatically via `startServer({ shutdownTimeoutMs })`). On Linux/POSIX, both signals trigger graceful JS shutdown handlers; on Windows, `SIGTERM` sent externally terminates the process directly at the OS level rather than firing JS signal listeners.

### Database health

Node Status checks connectivity on entry and on **Refresh Status**. Each check returns JSON with `Cache-Control: no-store`. HTTP 200 means all three probes succeeded. HTTP 503 means at least one probe did not succeed and still carries the complete observation.

- `status` is `healthy` for three successes, `degraded` for one or two, and `unavailable` for zero.
- `application` contains `status: "reachable"` and the serving `nodeId`. `checkedAt` is the UTC completion time. `durationMs` measures the current request using a monotonic clock.
- `nodes` lists `central`, `odd`, and `even` in that order. Each entry contains `id`, `status`, `durationMs`, and an optional fixed `reason`. A node is `reachable`, `unavailable` after a failed verification, `timeout` after a deadline, or `unverified` when no probe could complete. A pending acquisition can produce an immediate unverified result with a zero duration on a subsequent request. Timeout reasons are `ACQUIRE_TIMEOUT` and `QUERY_TIMEOUT`. Unverified reasons are `POOL_BUSY`, `POOL_CLOSED`, and `PROBE_PENDING`. Failure reasons are `CONNECTION_FAILED`, `QUERY_FAILED`, and `UNEXPECTED_RESULT`.

Probes run concurrently so a slow node does not delay starting either peer. Each pins a pooled connection for one authenticated read-only query with a 3-second total budget. The queue limit bounds waiter count. The probe deadline bounds how long the HTTP response waits. Overlapping requests share one probe per node. A timed-out acquisition retains its slot until it settles, and its late connection is released without running a query. A timed-out query connection is destroyed. The timeout describes the client's wait and does not confirm server-side cancellation.

To verify locally, start the three Compose nodes and the application, then open Node Status or request `/health`. In an authorized local environment, stop one Compose service, refresh to see the two remaining nodes, start the service again, and refresh once it accepts queries. Run `scripts/verify-nodes.ps1` to verify the canonical datasets separately.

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

> **Note:** Local Compose services are for local development and testing only. The Express web application is not yet deployed to the three CCS Cloud containers.

---

## Shared Modules & Integration Boundaries

* [src/config/](src/config/) — Loads `.env.app` via `process.loadEnvFile` (external env takes precedence; ignores `.env`), validates node ID, ports, pool/queue/timeout bounds, and TLS rules, and exposes `sanitizeConfig()`.
* [src/db/](src/db/) — Exports `createPoolManager`, `initPools`, `getPoolManager`, `closeAllPools` (3 lazy `mysql2/promise` pools with `dateStrings: ['DATE']`, `multipleStatements: false`, bounded `queueLimit`, and distinct query timeout — `queueLimit` bounds waiter count rather than wall-clock duration, so the health service enforces its own acquisition and probe deadline), deterministic modulo-2 placement (`validateOrderId`, `getFragmentNode`, `getRecordPlacement`), `DatabaseError` redaction (`toSafeJSON`), and pinned-connection `withTransaction` / `withTransactionOnManager`.
* [src/app.js](src/app.js) & [src/server.js](src/server.js) — Dependency-injected Express factory (`createApp`) and lifecycle entrypoint (`startServer`) with bounded graceful shutdown.
* [src/http/errors.js](src/http/errors.js) & [src/routes/](src/routes/) — Sanitized HTTP error mapping and thin REST routers.
* **Domain Boundaries Ready for Group Integration:**
  * [src/orders/](src/orders/) — Provisional `createOrderService`, canonical `ORDER_FIELDS`, and input parsers.
  * [src/reports/](src/reports/) — Provisional `createReportService` and `ALLOWED_REPORT_TYPES`.
  * [src/transactions/](src/transactions/) — Provisional `createTransactionCoordinator` (concurrency control).
  * [src/replication/](src/replication/) — Provisional `createReplicationManager` (custom bidirectional replication).
  * [src/recovery/](src/recovery/) — Provisional `createRecoveryManager` (failure recovery & catch-up).

---

## Start, Stop, and Reset Operations (Docker Compose)

- **Stop containers without losing data:** `docker compose stop`
- **Start existing containers again:** `docker compose start` (or `docker compose up -d --wait`; initialized volumes are preserved and seed scripts are **not** re-executed)
- **Remove containers while keeping data volumes:** `docker compose down`
- **Intentional destructive reset** *(deletes all local node data volumes so the initial seeds reload fresh on next startup)*:
  ```powershell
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
- **Unresolved Group Decisions (Required Before Enabling Writes / Distributed Algorithms):**
  1. **Global ID Allocation:** `id` intentionally omits `AUTO_INCREMENT`; globally unique primary-key allocation must be coordinated before enabling `POST /api/orders`.
  2. **Global `orderNumber` Uniqueness & Replication Semantics:** Distributed write authority, cross-node uniqueness, isolation scheduling, conflict resolution, and durable recovery logs remain intentionally open for coordinated group implementation.
