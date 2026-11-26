# Road Runner — Project Overview

**Road Runner** is a distributed order and delivery management system developed for **STADVDB MCO2 (Group 2)**.

### Current Implementation Status
- **Implemented:** Canonical 5-column MySQL InnoDB schema, verified initial 20,000-record dataset and odd/even horizontal fragments, reproducible three-node Docker Compose development environment, cross-instance verification tooling, and maintainer source-preparation scripts.
- **Planned (Not Yet Implemented):** Web application/API, global ID allocation service, distributed transaction management, concurrency control, replication, crash recovery algorithms, and deployment to the three CCS Cloud machines.

---

## Developer Setup Guide

Ordinary team members do **not** need the original 40 MB source archive, the 87 MB SQL dump, or a separate host MySQL installation to start developing.

### Prerequisites
- **Git**
- **Docker Desktop** (or Docker Engine with Docker Compose v2; tested with Docker Engine `28.4.0` and Docker Compose `v2.39.4`)
- Windows PowerShell (for running the provided `.ps1` verification script; individual MySQL queries also work with any standard `mysql` client)

### Quick Start (3 Steps)

1. **Create your local environment file** from the template and replace both placeholder passwords:
   ```powershell
   Copy-Item .env.example .env
   ```
   Edit `.env` and set non-placeholder values for `MYSQL_APP_PASSWORD` and `MYSQL_ROOT_PASSWORD`. Never commit `.env`.

2. **Start and initialize all three MySQL 8.0.46 InnoDB nodes:**
   ```powershell
   docker compose up -d --wait
   ```
   *(If your Compose version does not support `--wait`, run `docker compose up -d` and wait until `docker compose ps` reports `healthy` for all three services.)*

3. **Verify initialization, schema, and cross-instance data integrity:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\verify-nodes.ps1
   ```
   Expected output ends with `ALL_THREE_NODES_VERIFIED` (`20,000` rows on Central, `10,000` odd IDs on Node 2, `10,000` even IDs on Node 3, `0` overlapping IDs, and `20,000/20,000` byte-exact reconstruction).

---

## Node Connection Configuration

All three nodes bind strictly to `127.0.0.1` and share the canonical `Orders` table (`InnoDB`, `utf8mb4`, `utf8mb4_0900_ai_ci`):

| Logical Node | Compose Service | Database Name | Default Host Port | Fragmentation Criterion | Expected Rows |
|---|---|---|---:|---|---:|
| Node 1 (Central) | `node1-central` | `roadrunner_central` | `3311` (`NODE1_PORT`) | Complete working set (`id` `1..20,000`) | `20,000` |
| Node 2 (Odd Fragment) | `node2-odd` | `roadrunner_shard_odd` | `3312` (`NODE2_PORT`) | Odd primary keys (`MOD(id, 2) = 1`) | `10,000` |
| Node 3 (Even Fragment) | `node3-even` | `roadrunner_shard_even` | `3313` (`NODE3_PORT`) | Even primary keys (`MOD(id, 2) = 0`) | `10,000` |

Connect applications using the scoped non-root account `MYSQL_APP_USER` (default: `roadrunner_app`) and `MYSQL_APP_PASSWORD` from `.env`. Each service's application account holds privileges **only** on its own node database (`roadrunner_*`).

> **Note:** Local Compose services are for local development and testing only. They do not replace the three separate CCS Cloud machines required for final deployment.

---

## Start, Stop, and Reset Operations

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

See [docs/TECHNICAL_DEFENSE.md](docs/TECHNICAL_DEFENSE.md) for the complete architecture rationale and verification details.

---

## Repository Structure

- [compose.yaml](compose.yaml) — Local 3-node MySQL `8.0.46` Compose environment with automatic initial seeding.
- [.env.example](.env.example) — Safe environment configuration template (copy to `.env`).
- [.gitignore](.gitignore) & [.gitattributes](.gitattributes) — Exclusions for secrets/archives and LF line-ending preservation for SQL artifacts.
- [sql/01_schema.sql](sql/01_schema.sql) — Canonical shared 5-column InnoDB `Orders` schema.
- [sql/02_prepare_datasets.sql](sql/02_prepare_datasets.sql) — Maintainer staging validation, date normalization, and fragmentation SQL.
- [sql/03_validate_datasets.sql](sql/03_validate_datasets.sql) — Maintainer single-instance validation suite.
- [datasets/node1_orders.sql](datasets/node1_orders.sql) — Node 1 seed (`20,000` rows).
- [datasets/node2_orders_odd.sql](datasets/node2_orders_odd.sql) — Node 2 seed (`10,000` odd-ID rows).
- [datasets/node3_orders_even.sql](datasets/node3_orders_even.sql) — Node 3 seed (`10,000` even-ID rows).
- [scripts/verify-nodes.ps1](scripts/verify-nodes.ps1) — Cross-instance verification script for the 3-node Compose setup.
- [scripts/prepare-datasets.ps1](scripts/prepare-datasets.ps1) — Maintainer source-to-seed preparation and validation pipeline.
- [validation/](validation/) — Recorded primary, clean-room reproducibility, and negative regression validation outputs.
- [docs/MAINTAINER_GUIDE.md](docs/MAINTAINER_GUIDE.md) — Source-data preparation and maintainer validation guide.
- [docs/TECHNICAL_DEFENSE.md](docs/TECHNICAL_DEFENSE.md) — Technical defense notes and design rationale.
- [docs/GENAI_USAGE.md](docs/GENAI_USAGE.md) — Generative AI usage record.

---

## Collaboration Conventions & Open Integration Decisions

- **Do not commit secrets or raw archives:** `.env`, credentials, SSH keys, `MCO1_dataset_ecommerce.zip`, and `source_data/` are excluded by `.gitignore`.
- **Do not edit verified seeds or `sql/01_schema.sql` directly:** Their SHA-256 fingerprints are tracked for data integrity across all nodes.
- **Unresolved Group Decisions (Required Before Application Writes):**
  1. **Global ID Allocation:** `id` intentionally omits `AUTO_INCREMENT`. Roles B and C must finalize how globally unique primary keys are allocated before concurrent inserts are enabled.
  2. **Global `orderNumber` Uniqueness:** Local `UNIQUE KEY (orderNumber)` enforces uniqueness per node only under `utf8mb4_0900_ai_ci`; distributed coordination is required to prevent cross-node collisions during concurrent writes.
