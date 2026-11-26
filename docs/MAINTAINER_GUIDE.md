# Database Setup and Validation

This guide is for **maintainers** who need to reproduce the original dataset extraction, date normalization, horizontal fragmentation, and staging validation from the raw source archive. Ordinary team developers should follow the Compose quick start in [../README.md](../README.md) instead.

## Prerequisites

- Original archive `MCO1_dataset_ecommerce.zip` in the repository root with SHA-256:
  `a10f11865ef05253672090e4d73d15a3d7fad96adffe6dbc6fb8c09c8037e862`
- Extracted `source_data/faker_Orders.sql` (created automatically from the ZIP if absent) with SHA-256:
  `4e59b06a591fc41252c51caf6ad7dabd99824c79baf98cdeac40bd87ad734cc7`
- **MySQL `8.0+`** (uses `utf8mb4` and `utf8mb4_0900_ai_ci`). All validation SQL in [../sql/03_validate_datasets.sql](../sql/03_validate_datasets.sql) uses portable `JOIN` syntax compatible across all MySQL `8.0` point releases.
  - *Note:* Compatibility with the assigned CCS Cloud servers is **not** claimed until those servers are inspected and tested directly.

## Option 1 — Maintainer Docker Environment (`mco2-mysql`)

1. Copy `.env.example` to `.env` and configure the `MCO2_MYSQL_*` maintainer variables (`MCO2_MYSQL_HOST=127.0.0.1`, `MCO2_DOCKER_CONTAINER=mco2-mysql`).
2. Start the isolated maintainer MySQL `8.0.46` container on port `3307` (separate from team Compose ports `3311..3313`).
3. Run non-destructive validation:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\prepare-datasets.ps1 -ValidateOnly
   ```

## Option 2 — Existing Native MySQL 8.0 Installation

1. Configure an encrypted local login-path using `mysql_config_editor` (only `localhost`, `127.0.0.1`, or `::1` hosts are permitted):
   ```powershell
   mysql_config_editor set --login-path=mco2 --host=localhost --user=root --password
   ```
2. Run the pipeline (uses `mysql`, `mysqldump`, and `mysql_config_editor` from `PATH`, or pass `-MySqlBinDir <path>`):
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\prepare-datasets.ps1 -LoginPath mco2 -ValidateOnly
   ```

## Maintainer Databases & Safe Cleanup

- The single-server maintainer pipeline uses four local databases:
  - `mco2_staging` (unmodified `1,000,000`-row reference table, verified by 7-column schema and 128-bit content hash)
  - `mco2_node1` (`20,000` central rows), `mco2_node2` (`10,000` odd-ID rows), `mco2_node3` (`10,000` even-ID rows)
- These maintainer schemas exist solely for single-instance source preparation and validation; team development uses the three separate Compose services (`roadrunner_central`, `roadrunner_shard_odd`, `roadrunner_shard_even`).
- **Authorized Clean Rebuild:**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\prepare-datasets.ps1 -CleanNodes -ConfirmClean
  ```
  - **Deletes:** **Only** `mco2_node1`, `mco2_node2`, and `mco2_node3`.
  - **Preserves:** `mco2_staging`, `MCO1_dataset_ecommerce.zip`, `source_data/faker_Orders.sql`, existing verified `datasets/node*.sql` files (unless `-RegenerateSeeds` is also passed), and all unrelated databases.

## Importing Seed Files into Clean Target Databases

Each seed file in `datasets/` contains no `CREATE DATABASE`, `USE`, `DROP`, `TRUNCATE`, or `DELETE` statements and can be imported directly into an empty database:

```bash
mysql -u <user> -p <target_db> < datasets/node1_orders.sql
mysql -u <user> -p <target_db> < datasets/node2_orders_odd.sql
mysql -u <user> -p <target_db> < datasets/node3_orders_even.sql
```
