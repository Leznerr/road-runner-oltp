# Generative AI Usage Record

## Tools Used
- **ChatGPT (OpenAI):** Used for independent architecture review, source-code audit, security/edge-case evaluation, and milestone planning assistance.
- **Antigravity (Google DeepMind coding assistant):** Used interactively in the workspace for SQL authoring, PowerShell automation, Docker Compose setup, Node.js application foundation scaffolding, regression testing, code audit hardening, and technical documentation drafting.

## Tasks Assisted & Significant Prompts
1. **Dataset Extraction, Normalization, and Fragmentation:** Initial implementation, execution, and verification of source extraction (`MCO1_dataset_ecommerce.zip` -> `faker_Orders.sql`), strict `deliveryDate` normalization, 5-column InnoDB schema creation, odd/even horizontal fragmentation, and validation evidence.
2. **Validation and Security Audit Hardening:** Addressing independent audit findings covering byte-exact `CAST(... AS BINARY)` reconstruction checks, canonical per-node schema/index checks, unconditional source/staging SHA-256 and 128-bit row-content verification, destructive-operation safeguards, stdin-provisioned credential handling, and positive/negative regression testing.
3. **Repository Polish & Onboarding Standardization:** Restructuring the workspace into a self-contained, GitHub-ready team repository with `compose.yaml`, `scripts/verify-nodes.ps1`, `.gitattributes`, standardized filenames (`MCO1_dataset_ecommerce.zip`, `scripts/prepare-datasets.ps1`), separated developer vs. maintainer workflows, and fresh-checkout onboarding verification.
4. **Application Stack & Build Pipeline Initialization:** Initializing the private Node.js 24 LTS (`CommonJS`) manifest (`package.json`, `package-lock.json`) with minimal dependencies (`express`, `mysql2`) and Tailwind CSS v4 CLI compilation (`src/styles/input.css` -> `public/css/styles.css`), plus extending `.gitignore` cleanly.
5. **Application Environment Configuration & Validation:** Implementing `src/config/` using Node.js built-in `process.loadEnvFile` with `.env.app.example` separation from Compose `.env`, range/enum validation, remote TLS enforcement, fail-closed `verify_identity` hostname checks, and secret redaction (`tests/config.test.js`).
6. **Shared Database Connection Layer & Pre-Commit Security Hardening:** Implementing `src/db/` (three lazy `mysql2/promise` pools, modulo-2 topology helper, sanitized `DatabaseError`, and pinned-connection `withTransaction`) and resolving independent review findings:
   - Distinguishing current-transaction commit uncertainty from callback-propagated `UNCERTAIN_COMMIT` errors so outer transactions still roll back cleanly and preserve both unresolved outcomes if outer rollback also fails.
   - Replacing `Object.freeze(new Map(...))` with a genuinely immutable read-only isolation allowlist facade.
   - Re-applying secret redaction when sanitizing pre-constructed `DatabaseError` objects and adding `toSafeJSON()`.
   - Reusing config TLS validation directly inside pool construction so `verify_identity` DNS-hostname and remote TLS rules cannot be bypassed.
   - Separating connection establishment timeout from query timeout (`PROTOCOL_SEQUENCE_TIMEOUT` connection destruction) and enforcing bounded pool queues.
   - Separating offline unit tests (`npm test`) from guarded live Compose integration tests (`npm run test:integration`, enforcing exact `3311`/`3312`/`3313` ports and safe unique fixtures).

## Human Design Decisions & Oversight
- Approved database baseline: MySQL `InnoDB`, `utf8mb4` / `utf8mb4_0900_ai_ci`, first `20,000` records ordered by `id ASC`, five-column `Orders` table without `createdAt`/`updatedAt` or `AUTO_INCREMENT`, and odd/even horizontal fragmentation.
- Approved application foundation architecture: modular monolith using HTML, Vanilla JavaScript, Tailwind CSS, Node.js 24 LTS (`CommonJS`), Express, and `mysql2/promise`, keeping concurrency, replication, global ID allocation, and crash recovery algorithms decoupled and open for assigned group members.
- Directed all audit-driven correctness, TLS fail-closed, secret-redaction, test-safety, and documentation fixes prior to committing `feature/app-foundation`, and personally reviewed/authorized test execution against local Compose containers.

## Implementation, Verification & Supporting Evidence
- **Canonical Schema & Unchanged Verified Seeds:** [../sql/01_schema.sql](../sql/01_schema.sql), [../datasets/node1_orders.sql](../datasets/node1_orders.sql), [../datasets/node2_orders_odd.sql](../datasets/node2_orders_odd.sql), [../datasets/node3_orders_even.sql](../datasets/node3_orders_even.sql).
- **Retained Database Validation Outputs:** [../validation/primary_validation.txt](../validation/primary_validation.txt), [../validation/reproducibility_validation.txt](../validation/reproducibility_validation.txt), [../validation/primary_validation_v2.txt](../validation/primary_validation_v2.txt), [../validation/reproducibility_validation_v2.txt](../validation/reproducibility_validation_v2.txt), [../validation/negative_regression_v2.txt](../validation/negative_regression_v2.txt).
- **Local Compose & Application Foundation Verification:** Verified locally on Windows (`Node.js v24.16.0`, `npm 11.13.0`, Docker `mysql:8.0.46`) via `npm test` (offline unit/config tests), `npm run test:integration` (three-pool connectivity, all four live InnoDB isolation levels, fixture commit/rollback, client query timeout recovery, and driver-level CA verification/rejection), `npm run build:css`, `npm audit`, and `scripts/verify-nodes.ps1`.

## Limitations, Course Policy Note & Remaining Verification
- **Section GenAI Policy:** Reported section-specific permission for AI-assisted implementation and documentation is recorded here as stated by the team; no separate written instructor approval artifact is attached in this repository.
- **Unverified / Deferred Scope:** Live multi-node `verify_identity` over CCS Cloud SAN hostnames and production deployment of the Node.js application remain unverified until cloud runtime provisioning and deployment.
- **Future Milestones:** Express HTTP server (`src/server.js`, `src/app.js`), REST routes, web UI (`public/index.html`), global ID allocation, distributed concurrency control, custom bidirectional replication, and crash recovery remain unimplemented future work.
