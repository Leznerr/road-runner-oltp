# Technical Defense Notes

## Database Architecture

- **Engine & Collation:** All three Road Runner nodes run **MySQL `8.0.46` (`InnoDB`)** with `utf8mb4` and `utf8mb4_0900_ai_ci`. InnoDB provides ACID transactions, row-level locking, crash recovery, and full isolation-level support needed for future concurrency control and recovery milestones.
- **Canonical Five-Column Schema ([../sql/01_schema.sql](../sql/01_schema.sql)):**
  - `id INT NOT NULL PRIMARY KEY` (no `AUTO_INCREMENT`)
  - `orderNumber VARCHAR(50) NOT NULL UNIQUE` (`utf8mb4_0900_ai_ci`)
  - `userId INT NOT NULL`
  - `deliveryDate DATE NOT NULL`
  - `deliveryRiderId INT NOT NULL`
- **Why Five Columns:** `createdAt` and `updatedAt` are excluded per group design, no foreign keys or secondary tables are added for the distributed `Orders` scope, and source `orderNumber` maximum length is `10` characters (well within `VARCHAR(50)`).

---

## Key Implementation Decisions

### 1. Purpose of Repository Artifacts
- [../compose.yaml](../compose.yaml) — Defines the 3-node local MySQL `8.0.46` development environment (`node1-central`, `node2-odd`, `node3-even`) seeded automatically from `datasets/`.
- [../sql/01_schema.sql](../sql/01_schema.sql) — Canonical DDL embedded verbatim in all three seed files to prevent schema drift.
- [../sql/02_prepare_datasets.sql](../sql/02_prepare_datasets.sql) — Stored procedure (`sp_prepare_orders_datasets`) that checks staging integrity, validates `deliveryDate`, and atomically populates the three node fragments.
- [../sql/03_validate_datasets.sql](../sql/03_validate_datasets.sql) — Single-server validation suite checking source integrity, canonical 5-column/2-index structure, parity, disjointness, byte-exact reconstruction, and staging fidelity.
- [../scripts/verify-nodes.ps1](../scripts/verify-nodes.ps1) — Cross-instance verification script connecting as the scoped non-root user across the three separate Compose containers.
- [../scripts/prepare-datasets.ps1](../scripts/prepare-datasets.ps1) — Maintainer automation script verifying archive/dump SHA-256 fingerprints, managing safe staging/node preparation, and executing clean-room seed reproducibility checks.

### 2. Deterministic Selection of 20,000 Records
- The unmodified `Dump20250923/faker_Orders.sql` (`1,000,000` rows, `id` `1..1,000,000`) is loaded into `mco2_staging.Orders`.
- The working set is selected via `ORDER BY id ASC LIMIT 20000`, yielding exact source IDs `1` through `20,000` with zero synthetic records or gaps.

### 3. Strict `deliveryDate` Normalization
- In the source dump, `deliveryDate` is `VARCHAR(255)` mixing `YYYY-MM-DD` (`10,054` rows) and `MM/DD/YYYY` (`9,946` rows) across the first `20,000` records (`0` other formats).
- Under strict SQL mode (`STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE`), `sp_prepare_orders_datasets` matches each value with an explicit regex (`^[0-9]{4}-[0-9]{2}-[0-9]{2}$` or `^[0-9]{2}/[0-9]{2}/[0-9]{4}$`), parses via `STR_TO_DATE`, and verifies round-trip calendar equality (`DATE_FORMAT(STR_TO_DATE(...), fmt) = deliveryDate`). Malformed or impossible calendar dates abort the transaction via `SIGNAL SQLSTATE '45000'` without timezone conversion or silent defaults.

### 4. Odd/Even Horizontal Fragmentation
- **Node 1 (`roadrunner_central`):** All `20,000` normalized records (`id` `1..20,000`).
- **Node 2 (`roadrunner_shard_odd`):** Odd primary keys (`MOD(id, 2) = 1`, `10,000` rows, `id` `1..19,999`).
- **Node 3 (`roadrunner_shard_even`):** Even primary keys (`MOD(id, 2) = 0`, `10,000` rows, `id` `2..20,000`).

### 5. Completeness, Disjointness, Reconstruction & Integrity Verification
- **Source & Staging Integrity:** `MCO1_dataset_ecommerce.zip` and `faker_Orders.sql` are verified by SHA-256, and `mco2_staging.Orders` is verified against its 7 source columns and 128-bit `BIT_XOR(SHA2(...))` row-content fingerprint.
- **Canonical Schema & Indexes:** Every node is verified independently against the exact 5-column, 2-index (`PRIMARY` + single-column `UNIQUE(orderNumber)`), `InnoDB`, `utf8mb4_0900_ai_ci`, no-`AUTO_INCREMENT` specification.
- **Disjointness & Byte-Exact Reconstruction:** Verified both in single-server SQL ([../validation/primary_validation_v2.txt](../validation/primary_validation_v2.txt), [../validation/reproducibility_validation_v2.txt](../validation/reproducibility_validation_v2.txt)) using `CAST(orderNumber AS BINARY)` bidirectional `JOIN`s, and cross-instance across the three Compose containers via [../scripts/verify-nodes.ps1](../scripts/verify-nodes.ps1) (`0` overlapping IDs, `20,000/20,000` ordinal-exact row matches).
- **Negative Regression Evidence:** Verified detection of case-only `orderNumber` edits, field modifications, missing/extra records, wrong fragment placement, extra/altered columns, dropped unique index, equally wrong schemas across all three nodes, tampered source dump, tampered staging data, impossible dates, and unsafe re-runs ([../validation/negative_regression_v2.txt](../validation/negative_regression_v2.txt)).

### 6. Downstream Team Usage & Remaining Decisions
- **Downstream Usage:** Application and distributed-systems developers connect to `roadrunner_central`, `roadrunner_shard_odd`, and `roadrunner_shard_even` via `compose.yaml` locally, or import `datasets/node*.sql` onto the three CCS Cloud nodes once provisioned.
- **Decided — Global ID allocation and `orderNumber` uniqueness:** `id` still omits `AUTO_INCREMENT`. Creates allocate ids on Node 1 from a persistent, forward-only high-water mark (`OrderIdAllocator`, `sql/05_order_id_allocator.sql`) under the `rr:alloc` global lock, so an id is never reused, even after the highest order is deleted. `orderNumber` uniqueness is enforced on Node 1 under the `rr:on:<hash>` lock. See `docs/CONCURRENCY_DESIGN.md` §3.4.
- **Cloud Database Provisioning & Final System Validation:** All three CCS Cloud VMs (`server0` central, `server1` odd, `server2` even) are deployed at `b1ad49ba1ef29d60a3c9099272024ea932adb8df` (`b1ad49b`) with MySQL `8.0.46` (`InnoDB`, `TX_ISOLATION_LEVEL=READ COMMITTED`, `verify_identity` peer TLS), additive migrations (`RecoveryLog`, `OrderIdAllocator`), and verified to retain canonical `20,000` / `10,000` / `10,000` reconstruction with zero overlaps (`20,000/20,000` byte-exact, `OrderIdAllocator nextId = 21457 > 20000`) after `#19` deployment, `#20–#22` concurrency runs, `#23` `FR-1..FR-4` recovery validation, and `#24` final readiness verification ([ISSUE24_ISOLATION_AND_READINESS_REPORT.md](../validation/cloud/issue24/ISSUE24_ISOLATION_AND_READINESS_REPORT.md)).
