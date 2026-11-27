# Road Runner — Project Overview

**Road Runner** is a distributed order and delivery management system developed for **STADVDB MCO2 (Group 2)**.

### Current Implementation Status
- **Database Baseline (Complete):** Canonical 5-column MySQL `8.0.46` (`InnoDB`) schema, verified initial `20,000`-record dataset and odd/even horizontal fragments, reproducible three-node Docker Compose development environment, cross-instance verification tooling, and maintainer source-preparation scripts. Three CCS Cloud MySQL `8.0.46` database containers are provisioned and verified at the database/TLS layer.
- **Application Foundation (Implemented Locally):** Private Node.js 24 LTS (`CommonJS`) package manifest, Tailwind CSS v4 static stylesheet pipeline (`src/styles/input.css` → `public/css/styles.css`), validated application environment loader ([src/config/](src/config/)), and shared `mysql2/promise` connection pool, modulo-2 topology, and pinned-connection local transaction primitives ([src/db/](src/db/)).
- **Pending (Not Yet Implemented):** Express HTTP entrypoint (`src/server.js`, `src/app.js` — `npm start` and `npm run dev` do not run yet), REST endpoints, web UI (`public/index.html`), global ID allocation, distributed concurrency control, custom bidirectional replication, crash recovery, and CCS Cloud deployment of the web application.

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

### 2. Initialize the Application Foundation & Run Tests

1. **Install exact Node.js dependencies:**
   ```powershell
   npm ci
   ```

2. **Compile Tailwind CSS (`public/css/styles.css`):**
   ```powershell
   npm run build:css
   ```
   *(Use `npm run watch:css` during active frontend work.)*

3. **Run offline unit and configuration tests** *(works immediately on a fresh checkout without `.env.app` or running MySQL containers)*:
   ```powershell
   npm test
   ```

4. **Configure `.env.app` for live local database integration tests:**
   ```powershell
   Copy-Item .env.app.example .env.app
   ```
   Edit `.env.app` so `DB_CENTRAL_PASSWORD`, `DB_ODD_PASSWORD`, and `DB_EVEN_PASSWORD` match `MYSQL_APP_PASSWORD` from `.env`, keeping `127.0.0.1` ports `3311`, `3312`, `3313` and `TLS_MODE=disabled` for local Docker Compose. Never commit `.env.app`.

5. **Run local Docker MySQL integration tests or the full suite:**
   ```powershell
   npm run test:integration
   npm run test:all
   ```

> **Note:** `npm start` and `npm run dev` require `src/server.js`, which is intentionally not implemented yet in the foundation stage.

---

## Node Connection Configuration

All three local Compose nodes bind strictly to `127.0.0.1` and share the canonical `Orders` table (`InnoDB`, `utf8mb4`, `utf8mb4_0900_ai_ci`):

| Logical Node | Compose Service | Database Name | Default Host Port | Fragmentation Criterion | Expected Rows |
|---|---|---|---:|---|---:|
| Node 1 (Central) | `node1-central` | `roadrunner_central` | `3311` (`NODE1_PORT`) | Complete working set (`id` `1..20,000`) | `20,000` |
| Node 2 (Odd Fragment) | `node2-odd` | `roadrunner_shard_odd` | `3312` (`NODE2_PORT`) | Odd primary keys (`MOD(id, 2) = 1`) | `10,000` |
| Node 3 (Even Fragment) | `node3-even` | `roadrunner_shard_even` | `3313` (`NODE3_PORT`) | Even primary keys (`MOD(id, 2) = 0`) | `10,000` |

Connect applications using the scoped non-root account `MYSQL_APP_USER` (default: `roadrunner_app`) configured per pool in `.env.app`. For remote CCS Cloud peer connections using `verify_identity`, use SAN-compatible DNS hostnames rather than IP literals so `mysql2` enforces server identity verification.

> **Note:** Local Compose services are for local development and testing only. The web application is not yet deployed to the three CCS Cloud containers.

---

## Shared Application Foundation Modules

- [src/config/](src/config/) — Loads `.env.app` via Node.js `process.loadEnvFile` (preserving external environment variable precedence without touching `.env`), validates node ID, ports, pool/queue/timeout bounds, TLS CA readability, and fail-closed `verify_identity` hostnames, and provides `sanitizeConfig()` for password redaction.
- [src/db/](src/db/) — Exports `createPoolManager`, `initPools`, `getPoolManager`, `closeAllPools` (3 lazy `mysql2/promise` pools with `dateStrings: ['DATE']`, `multipleStatements: false`, bounded `queueLimit` waiter count, and distinct query timeout — note `queueLimit` does not bound wall-clock wait duration, which must be handled by upcoming HTTP health/request timeouts), deterministic modulo-2 placement (`validateOrderId`, `getFragmentNode`, `getRecordPlacement`), `DatabaseError` redaction (`toSafeJSON`), and pinned-connection `withTransaction` / `withTransactionOnManager` across all four InnoDB isolation levels.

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

## Repository Structure

- [compose.yaml](compose.yaml) — Local 3-node MySQL `8.0.46` Compose environment with automatic initial seeding.
- [.env.example](.env.example) & [.env.app.example](.env.app.example) — Safe templates for Compose (`.env`) and the Node.js application (`.env.app`).
- [.gitignore](.gitignore) & [.gitattributes](.gitattributes) — Exclusions for secrets/dependencies/archives and LF line-ending preservation.
- [package.json](package.json) & [package-lock.json](package-lock.json) — Private Node.js 24 LTS package manifest (`express`, `mysql2`, `@tailwindcss/cli`, `tailwindcss`) and lockfile.
- [src/config/](src/config/) — Validated application environment loader and credential redactor.
- [src/db/](src/db/) — Shared database pools, topology placement helper, sanitized error wrapper, and pinned-connection local transaction primitives.
- [src/styles/input.css](src/styles/input.css) & [public/css/styles.css](public/css/styles.css) — Tailwind v4 input and compiled static CSS output.
- [tests/](tests/) — Offline unit/config suites (`config.test.js`, `db.unit.test.js`) and local Compose integration suite (`db.integration.test.js`).
- [sql/](sql/), [datasets/](datasets/), [scripts/](scripts/), [validation/](validation/) — Canonical schema, verified seeds, automation/verification scripts, and recorded validation logs.
- [docs/MAINTAINER_GUIDE.md](docs/MAINTAINER_GUIDE.md), [docs/TECHNICAL_DEFENSE.md](docs/TECHNICAL_DEFENSE.md), [docs/GENAI_USAGE.md](docs/GENAI_USAGE.md) — Documentation and AI attribution records.

---

## Collaboration Conventions & Open Integration Decisions

- **Do not commit secrets or raw archives:** `.env`, `.env.app`, credentials, private keys, `node_modules/`, `MCO1_dataset_ecommerce.zip`, and `source_data/` are excluded by `.gitignore`.
- **Do not edit verified seeds or `sql/01_schema.sql` directly:** Their SHA-256 fingerprints are tracked for data integrity across all nodes.
- **Unresolved Group Decisions (Required Before Application Writes):**
  1. **Global ID Allocation:** `id` intentionally omits `AUTO_INCREMENT`. Globally unique primary-key allocation must be finalized before concurrent inserts are enabled.
  2. **Global `orderNumber` Uniqueness:** Local `UNIQUE KEY (orderNumber)` enforces uniqueness per node only under `utf8mb4_0900_ai_ci`; distributed coordination is required to prevent cross-node collisions during concurrent writes.
