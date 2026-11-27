# Generative AI Usage Record

**Project:** Road Runner — STADVDB MCO2, Group 2  
**Recording period:** November 26–27, 2026  
**Status:** Living development record

## 1\. Generative AI Tools Used

*   **ChatGPT (OpenAI):** Used for conceptual learning, architectural guidance, design trade-off evaluation, implementation prompt preparation, source-code review, security analysis, test evaluation, and development planning.
*   **Google Antigravity:** Used for environment configuration, development tooling, SQL and application code generation, automation, test preparation and execution, implementation corrections, and repository documentation.

## 2\. Tasks Assisted by Generative AI

### Database Design and Architecture

*   **AI assistance:** Explained distributed database concepts, evaluated schema alternatives, horizontal fragmentation strategies, record placement, replication considerations, and architectural trade-offs.
*   **Human contribution:** Selected and approved the five-column Orders schema, 20,000-record dataset, odd/even fragmentation strategy, and homogeneous three-node database architecture with AI guidance.
*   **Verification:** Reviewed proposed designs against project requirements, schema definitions, fragmentation completeness, disjointness, and reconstruction checks.
*   **Policy classification:** Conceptual guidance and design critique are permitted. AI generation of the actual schema and fragmentation solution code exceeds the original written restrictions.

### Database Preparation and Validation

*   **AI assistance:** Generated SQL and PowerShell code for dataset extraction, delivery date normalization, schema creation, horizontal fragmentation, validation, and reproducibility.
*   **Human contribution:** Approved the dataset selection, preparation requirements, validation criteria, and execution scope.
*   **Verification evidence:** Reported execution results confirmed 20,000 central records, 10,000 odd-ID records, 10,000 even-ID records, zero overlap, and byte-exact reconstruction of the central dataset.
*   **Policy classification:** Test preparation and validation guidance are permitted. AI-generated database solution code requires instructor authorization or appropriate remediation under the original policy.

### Development Environment and Cloud Infrastructure

*   **AI assistance:** Provided guidance and automation for Docker Compose configuration, SSH access, native MySQL installation, database account configuration, firewall restrictions, TLS certificates, and database deployment.
*   **Human contribution:** Authorized infrastructure operations, established access to the assigned cloud machines, and approved deployment and security configurations.
*   **Verification evidence:** Reported local and cloud database validation, authenticated connectivity, node-specific record counts, firewall restrictions, TLS checks, and dataset integrity.
*   **Policy classification:** Environment installation and configuration assistance are permitted. Any associated generation of database solution code remains separately subject to the code authorship restrictions.

### Application Design and Technology Configuration

*   **AI assistance:** Evaluated application architecture and technology alternatives, initialized Node.js dependencies, configured Tailwind CSS compilation, and assisted with environment configuration.
*   **Human contribution:** Approved the modular monolith architecture using HTML, Vanilla JavaScript, Tailwind CSS, Node.js, Express, and MySQL.
*   **Verification evidence:** Dependency installation, lockfile reproducibility, CSS compilation, configuration tests, and dependency security checks.
*   **Policy classification:** Design critique, dependency installation, and environment configuration are permitted. Generation of application solution code requires separate authorization.

### Application Implementation

*   **AI assistance:** Generated application configuration modules, database connection pools, topology helpers, error-handling modules, local transaction primitives, and subsequent implementation corrections.
*   **Human contribution:** Defined implementation requirements, approved design decisions, authorized execution, reviewed reported results, and directed corrective actions.
*   **Verification evidence:** Configuration tests, database connectivity tests, transaction isolation tests, commit and rollback tests, TLS validation, and source-code audits.
*   **Policy classification:** This work includes substantial AI-generated solution code and exceeds the original written code authorship restrictions. It is explicitly disclosed and must not be represented as independently student-authored.

### Testing and Experimental Preparation

*   **AI assistance:** Generated test scripts, suggested test scenarios, reviewed assertions, identified edge cases, and assisted with regression test execution.
*   **Human contribution:** Approved validation requirements and reviewed reported test outcomes. Additional student-performed verification and interpretation must be documented as completed.
*   **Verification evidence:** At the November 27 checkpoint, agent execution reports recorded 15 passing offline tests, seven passing integration tests, and 22 passing combined tests.
*   **Limitations:** These results concern the local application foundation and do not constitute the final distributed concurrency, replication, or failure recovery experiments.
*   **Policy classification:** AI-assisted test preparation is permitted. Students remain responsible for conducting the required experiments, interpreting the results, and explaining their findings.

### Technical Documentation and Presentation Preparation

*   **AI assistance:** Assisted with repository documentation, onboarding instructions, technical explanations, report planning, and preliminary presentation organization.
*   **Human responsibility:** Students must independently author the academic report, determine presentation content, evaluate experimental findings, and prepare their technical explanations.
*   **Policy classification:** Grammar, clarity, and formatting assistance are permitted. AI authorship of the academic report and determination of presentation content are prohibited under the original written policy.

## 3\. Significant Prompts

Actual significant prompts must be retained in the supplementary AI usage submission.

Representative prompts from the development record include:

*   “Establish a secure, minimal, validated and reproducible environment configuration compatible with both the existing local Docker Compose environment and future native CCS Cloud deployment.”
*   “Establish a secure, reusable, minimal and testable MySQL connection infrastructure for all application modules without prematurely implementing distributed algorithms assigned to Roles B, C and D.”
*   “Perform a comprehensive, evidence-based, non-destructive audit of the entire current Road Runner OLTP repository before its accumulated application foundation changes are organized into Git commits.”

These excerpts are not substitutes for the complete significant prompts. The original prompt records, associated tasks, generated contributions, and verification evidence must be compiled for the supplementary submission.

Missing prompt records must be identified rather than reconstructed or fabricated.

## 4\. Verification and Supporting Evidence

The following repository artifacts support the recorded implementation and validation activities:

*   [Canonical database schema](../sql/01_schema.sql)
*   [Central dataset](../datasets/node1_orders.sql)
*   [Odd-ID fragment](../datasets/node2_orders_odd.sql)
*   [Even-ID fragment](../datasets/node3_orders_even.sql)
*   [Database validation records](../validation/)
*   [Configuration and database tests](../tests/)
*   [Database verification script](../scripts/verify-nodes.ps1)
*   [Development and onboarding instructions](../README.md)

Recorded verification methods include:

*   Schema and dataset fingerprint verification.
*   Fragmentation completeness, disjointness, and reconstruction checks.
*   Database connectivity and authentication tests.
*   Configuration validation.
*   Local transaction isolation, commit, and rollback tests.
*   TLS certificate authority verification and rejection tests.
*   Dependency security checks.
*   Source-code review and regression testing.

Agent-executed validation, AI-assisted review, and student-performed verification must be distinguished in the supporting evidence. AI-generated acceptance reports alone do not establish independent student verification.

## 5\. Course Policy and Compliance Status

The original MCO2 Generative AI Usage Guidelines and Human and AI Responsibility Matrix assign solution design, solution code authorship, experiment interpretation, academic report writing, and presentation content to students.

Previous development activities included AI-generated database and application solution code. These contributions are explicitly disclosed and are not represented as independently student-authored.

A section-specific verbal exception was previously reported by a student. Its precise scope has not been independently confirmed in writing.

For strict adherence to the original written policy, the team will not rely on this reported exception without clarification from the instructor.

Previously generated solution code must be identified and addressed through instructor-approved remediation or independently student-authored replacement before being represented as compliant with the original requirements.

## 6\. Generative AI Usage Going Forward

To comply with the original written MCO2 policy, AI assistance will be limited to:

*   Conceptual explanations and learning support.
*   Evaluation of design alternatives and trade-offs.
*   Critique of student-authored designs and implementations.
*   Environment installation and configuration.
*   Test script and scenario preparation.
*   Challenges to student-generated interpretations.
*   Grammar, clarity, and formatting improvements.

Students will independently perform:

*   Final schema and fragmentation design.
*   Application solution code authorship.
*   Global concurrency control implementation.
*   Replication and recovery algorithm implementation.
*   Required experiment execution and interpretation.
*   Technical report authorship.
*   Presentation content preparation and technical defense.

All subsequent AI assistance must be documented accurately, including significant prompts, human contributions, verification methods, and limitations.

## 7\. Remaining Verification and Academic Deliverables

At the recorded application foundation checkpoint, the HTTP application, frontend interface, distributed concurrency control, replication, and recovery algorithms remained pending.

Cloud application deployment and live MySQL driver-level server identity verification also remained pending.

The team must complete the required academic documentation:

*   Section 9.1 — Declaration of Generative AI Usage.
*   Section 9.2 — Statement of Accountability using the prescribed course wording.
*   Section 9.3 — Record of Contribution.
*   Supplementary AI usage submission containing significant prompts.

All group members remain responsible for the correctness, originality, understanding, and defensibility of their submitted work.