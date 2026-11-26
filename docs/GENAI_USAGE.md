# Generative AI Usage Record

## Tools Used
- **Antigravity (Google DeepMind coding assistant)** used interactively in the workspace for SQL authoring, PowerShell automation, Docker Compose setup, regression testing, and technical documentation drafting.

## Tasks Assisted & Significant Prompts
1. **A05 — Dataset Preparation:** Initial implementation, execution, and verification of source extraction (`MCO1_dataset_ecommerce.zip` -> `faker_Orders.sql`), strict `deliveryDate` normalization, 5-column InnoDB schema creation, odd/even horizontal fragmentation, and validation evidence.
2. **A05–A06 Audit Hardening (F01–F07):** Addressing independent audit findings covering byte-exact `CAST(... AS BINARY)` reconstruction checks, canonical per-node schema/index checks, unconditional source/staging SHA-256 and 128-bit row-content verification, destructive-operation safeguards, stdin-provisioned credential handling, and positive/negative regression testing.
3. **Repository Polish & Onboarding Standardization:** Restructuring the workspace into a self-contained, GitHub-ready team repository with `compose.yaml`, `scripts/verify-nodes.ps1`, `.gitattributes`, standardized filenames (`MCO1_dataset_ecommerce.zip`, `scripts/prepare-datasets.ps1`), separated developer vs. maintainer workflows, and fresh-checkout onboarding verification.

## Human Design Decisions & Oversight
- Approved project baseline: MySQL `InnoDB`, `utf8mb4` / `utf8mb4_0900_ai_ci`, first `20,000` records ordered by `id ASC`, five-column `Orders` table without `createdAt`/`updatedAt` or `AUTO_INCREMENT`, and odd/even horizontal fragmentation.
- Directed the use of an isolated Docker MySQL `8.0` environment after local host MySQL credentials were unavailable, and freed local disk space to resolve initial Docker virtual-disk capacity errors.
- Directed all audit-driven security/validation hardenings and repository onboarding separation prior to team handoff.

## Implementation, Verification & Supporting Evidence
- **Canonical Schema & Unchanged Verified Seeds:** [../sql/01_schema.sql](../sql/01_schema.sql), [../datasets/node1_orders.sql](../datasets/node1_orders.sql), [../datasets/node2_orders_odd.sql](../datasets/node2_orders_odd.sql), [../datasets/node3_orders_even.sql](../datasets/node3_orders_even.sql).
- **Retained Initial Validation Outputs:** [../validation/primary_validation.txt](../validation/primary_validation.txt), [../validation/reproducibility_validation.txt](../validation/reproducibility_validation.txt).
- **Post-Audit Positive & Clean-Room Validation:** [../validation/primary_validation_v2.txt](../validation/primary_validation_v2.txt), [../validation/reproducibility_validation_v2.txt](../validation/reproducibility_validation_v2.txt).
- **Negative Regression Suite (11 Failure Modes):** [../validation/negative_regression_v2.txt](../validation/negative_regression_v2.txt).
- **Fresh-Checkout Compose Onboarding & Cross-Instance Verification:** [../compose.yaml](../compose.yaml) and [../scripts/verify-nodes.ps1](../scripts/verify-nodes.ps1) tested end-to-end on a clean temporary repository copy on Windows (`PowerShell 5.1`, Docker Engine `28.4.0`, Docker Compose `v2.39.4`, `mysql:8.0.46`).

## Limitations, Course Policy Note & Remaining Verification
- **Section GenAI Policy:** Reported section-specific permission for AI-assisted implementation and documentation is recorded here as stated by the team; no separate written instructor approval artifact is attached in this repository.
- **Unverified Environments:** Tested on Windows with Docker Desktop (`mysql:8.0.46`). macOS, Linux, native host MySQL execution, and the assigned CCS Cloud servers have not yet been executed/verified directly.
- **Future Milestones:** Application backend, global ID allocation, transaction management, concurrency control, replication, and crash recovery remain unimplemented future work.
