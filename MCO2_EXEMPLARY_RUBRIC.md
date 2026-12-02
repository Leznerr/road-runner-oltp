# STADVDB MCO2 — Exemplary Rubric and Acceptance Criteria

**Assignment:** MCO2: Transaction Management Technical Report  
**Official rubric:** Rubric - MCO2 Transactions  
**Assignment instructions updated:** 08 November 2026  
**Target:** 100/100 points; Exemplary in every criterion — non-negotiable team quality objective  
**Source verification:** 02 December 2026; original Canvas/AnimoSpace screenshots, not the group masterfile.  
**Purpose:** Internal rubric reference, human review checklist, and constraints for permitted AI-assisted review. This is not submission-ready report or slide content and does not certify that the system already meets any criterion.

## 0. Rules of use

- **Part I is the source transcription.** All 12 criteria and all displayed rating bands are included. Wording is transcribed from the screenshots, including original grammar; only line breaks, heading layout, and dash typography are normalized for Markdown. Repeated rows across overlapping screenshots are included once. The linked screenshots control in case of a discrepancy.
- **Part II summarizes official assignment requirements** that define how the rubric must be applied. These are separate from the verbatim rubric.
- **Part III is an analytical acceptance checklist**, not additional professor-issued criteria. The evidence gates operationalize the rubric; they do not mandate a particular implementation unless Canvas does. Alternative student-designed mechanisms are acceptable if the required behavior is demonstrated.
- **Part IV is the internal release gate.** Do not mark a criterion as verified without evidence. Full marks remain the instructor's decision, not the result of checking boxes.
- Do not interpret this document as permission for AI to author the project. Respect the Canvas GenAI restrictions in Part II, even if an AI agent is otherwise capable of generating application code, a report, or slide content. Students must make and justify their own decisions.
- Do not fabricate test results, citations, contributions, deployment status, timestamps, or AI declarations. Distinguish planned, implemented, locally tested, and cloud-verified behavior. Do not expose credentials in evidence or commits.

## I. Official Canvas rubric — complete transcription

Source screenshots: [10 — Database Setup and Concurrency Strategy][s10], [11 — Simulations, Recovery and Presentation][s11], [12 — Presentation and Report Method][s12], [13 — Report Strategies, Analysis and Declaration][s13].

### Scoring index

Canvas displays score ranges using `to >` (for example, `6 to >4 pts` means more than 4 and at most 6 points). Preserve the original bands rather than assuming a score at the boundary is Exemplary. Aim for each maximum, not merely the lower boundary of the Exemplary band.

| # | Official criterion | Maximum | Exemplary band |
|---|---|---:|---|
| 1 | Building a Distributed Database | 6 | 6 to >4 pts |
| 2 | Global Concurrency Control - Algorithm / Strategy | 6 | 6 to >3 pts |
| 3 | Global Concurrency Control - Simulation | 10 | 10 to >7 pts |
| 4 | Global Failure Recovery - Algorithm / Strategy | 6 | 6 to >3 pts |
| 5 | Global Failure Recovery - Simulation | 10 | 10 to >7 pts |
| 6 | Presentation - Setup and Method | 6 | 6 to >4 pts |
| 7 | Presentation - Organization | 6 | 6 to >4 pts |
| 8 | Technical Report - Method | 10 | 10 to >7 pts |
| 9 | Technical Report - Concurrency Control & Replication Strategy | 10 | 10 to >7 pts |
| 10 | Technical Report - Recovery Strategy | 10 | 10 to >7 pts |
| 11 | Technical Report - Analysis, Results and Discussion | 10 | 10 to >7 pts |
| 12 | Technical Report - Language, Format, and Declaration | 10 | 10 to >7 pts |
| | **Total** | **100** | **Target: all 12 Exemplary; 100/100** |

### 1. Building a Distributed Database — 6 points

**EXEMPLARY — 6 to >4 pts**

> Setup and deployed 3 accessible nodes for the DDB on separate cloud machines; Each node contains the indicated instance of the DB, applying appropriate fragmentation and replication; A web app is loaded into each node to manage the accessibility of the DDB across multiple sites.

**SATISFACTORY — 4 to >2 pts**

> Setup 3 accessible nodes for the DDB on a single machine; Each node contains the indicated instance of the DB; but flaw in the fragmentation and replication approach; Flawed design of the web app to manage the accessibility of the DDB.

**BEGINNING — 2 to >0 pts**

> The entire system runs on a single node or deployed in localhost; Brute force approach in the design of the web app to manage the DDB.

### 2. Global Concurrency Control - Algorithm / Strategy — 6 points

**EXEMPLARY — 6 to >3 pts**

> Sound global update and replication strategies to transparently support concurrency and maintain consistency across the entire cluster

**SATISFACTORY — 3 to >0 pts**

> Flaws in update and replication strategies employed to transparently support concurrency and maintain consistency across the entire cluster

**BEGINNING — 0 pts**

> Did not develop own update and replication strategies; Students relied on 3rd party tool(s); Cannot explain how it works and the rationale for the choice

### 3. Global Concurrency Control - Simulation — 10 points

**EXEMPLARY — 10 to >7 pts**

> For each of the 3 cases, clear method is employed in designing and executing the experiment; and sound testing of isolation levels.

**SATISFACTORY — 7 to >4 pts**

> Minor flaw in simulating 1-2 test cases; Partial testing of isolation levels

**DEVELOPING — 4 to >2 pts**

> Major flaw in simulating 1-2 test cases; No experiment to support choice of isolation levels

**BEGINNING — 2 to >0 pts**

> Concurrency simulation in the localhost only; DB only updates the local nodes and does not keep the entire cluster updated

### 4. Global Failure Recovery - Algorithm / Strategy — 6 points

**EXEMPLARY — 6 to >3 pts**

> Proper facilities in place to support the continued availability of the DDB; Sound error recovery strategy

**SATISFACTORY — 3 to >0 pts**

> Does not properly recover from any form of failure; Web app cannot function properly when a node fails

**BEGINNING — 0 pts**

> Did not develop own recovery strategy; Students relied on 3rd party tool(s); Cannot explain how it works and the rationale for the choice

### 5. Global Failure Recovery - Simulation — 10 points

**EXEMPLARY — 10 to >7 pts**

> For each of the 4 cases, clear method is employed in designing and executing the experiment; and sound testing of error recovery

**SATISFACTORY — 7 to >4 pts**

> No flaws in cases #1 and #3; Minor flaws during error recovery for cases #2 and #4

**DEVELOPING — 4 to >2 pts**

> Minor flaws in all cases, OR Major flaw in 1-2 cases

**BEGINNING — 2 to >0 pts**

> Recovery simulation in the localhost only; DB cannot transparently function during and recover from failure

### 6. Presentation - Setup and Method — 6 points

**EXEMPLARY — 6 to >4 pts**

> Concise presentation of setup and simulation method, and challenges (a) DB Schema, Web apps; (b) Update and Replication strategy; (c) Recovery strategy

**SATISFACTORY — 4 to >2 pts**

> Explains system setup and strategies (update, replication, recovery), but some parts of the discussion lack details

**BEGINNING — 2 to >0 pts**

> Vague discussion of the system setup, algorithm design, justification for the strategies, and limitations

### 7. Presentation - Organization — 6 points

**EXEMPLARY — 6 to >4 pts**

> Concise presentation of the results and insights gained directly from the outcome of the experiments

**SATISFACTORY — 4 to >2 pts**

> Explains the simulation methods, results and insights but some parts of the discussion lack details and are not fully evident from the experiments

**BEGINNING — 2 to >0 pts**

> Vague discussion of the simulation methods, results and insights that are not supported by the experiments

### 8. Technical Report - Method — 10 points

**EXEMPLARY — 10 to >7 pts**

> Clear, concise and thorough discussion of (1) the DDB setup, including fragmentation and replication decisions, with supporting related work; (2) the web application to manage the access to the distributed database; and (3) the experiment or how the global concurrency, replication, and recovery were simulated, showing evidence of critical and reflective thinking

**SATISFACTORY — 7 to >4 pts**

> Description of the decisions made for the DDB setup, fragmentation and replication decisions; web application for data access; experiment are insufficient (missing important details) and not properly supported by relevant literature.

**BEGINNING — 4 to >0 pts**

> Superficial, vague and/or incomplete discussion of the DDB setup, the web application, and the conduct of the experiments and decisions that were made, lacking evidence of critical thinking and supporting related work

### 9. Technical Report - Concurrency Control & Replication Strategy — 10 points

**EXEMPLARY — 10 to >7 pts**

> Appropriate isolation level to support the highest volume of concurrent transactions; as well as update and replication strategies were employed covering all concurrency cases and justified based on relevant theories and evaluation method

**SATISFACTORY — 7 to >4 pts**

> Employed isolation level as well as update and replication strategies properly addresses at least one case of concurrent read+update; demonstration and discussion is sufficient but not thorough

**BEGINNING — 4 to >0 pts**

> Vague description of update and replication; insufficient demonstration of how concurrency control is enforced and how the system maintains consistency.

### 10. Technical Report - Recovery Strategy — 10 points

**EXEMPLARY — 10 to >7 pts**

> Employed strategies properly recover from transaction failures and node failures, and are able to perform replication after node recovers; demonstration and discussion sufficiently describes the situation

**SATISFACTORY — 7 to >4 pts**

> Presence of flaws in the employed recovery strategies; discussion of how the recovery strategies were implemented is not thorough

**BEGINNING — 4 to >0 pts**

> Vague description of global failure recovery; insufficient demonstration of how global failure recovery is enforced and how the system recovers from failure

### 11. Technical Report - Analysis, Results and Discussion — 10 points

**EXEMPLARY — 10 to >7 pts**

> Careful thought and reflection are evident in presenting the analysis and the insights gained from the test results;  
> Findings and limitations are supported by sound experiments and analysis of results without exaggerated claims

**SATISFACTORY — 7 to >4 pts**

> Can be further enriched by sharing insights and lessons learned from the conduct of the activity;  
> Test results, analysis and limitations are insufficient and cannot fully support the claims / findings

**DEVELOPING — 4 to >2 pts**

> Incomplete test results; Analysis and insights are ambiguous and cannot be fully derived from the test results and analysis;  
> Limitations of the strategies are not indicated

**BEGINNING — 2 to >0 pts**

> Claims are exaggerated and not supported by the test results and analysis

### 12. Technical Report - Language, Format, and Declaration — 10 points

**EXEMPLARY — 10 to >7 pts**

> Careful choice of words and use of correct grammar;  
> Proper citations and references;  
> Compliance with prescribed format;  
> Evident care in preparing the report, with appropriate diagrams, tables, and listings;  
> Honest and detailed description of GenAI use

**SATISFACTORY — 7 to >4 pts**

> Flaws in the choice of words and/or grammar, compliance with prescribed template including references to tables, listings, figures, citations, and references;  
> Insufficient description of GenAI use

**BEGINNING — 4 to >0 pts**

> Major issues in choice of words and grammar, and compliance with prescribed template;  
> Missing important references and citations; General and trivial statements of AI use

**NO MARKS — 0 pts**

> Overall writing appears to be AI-generated, with evident misalignment between the documented design and software presentation

### Official warning immediately above the rubric

> Plagiarized works - works copied from others and AI generated content - will automatically be given a grade of 0.0 for the course. Violation of allowable GenAI usage will be given a grade of 0.0 for the course.

## II. Official Canvas requirements that govern the rubric

This section is a source-derived requirements digest, not an extension of the official scoring bands. The assignment screenshots, not the team masterfile or this analysis, are authoritative.

### A. Project and methodology

Sources: [Project Description][s01], [Methodology Steps 1–3][s02], [Methodology Steps 4–6][s03].

- Team of 3–4 students under the same instructor; use the MCO1 dataset. The final output includes a deployed, tested web application and a technical report.
- Step 1: Use Exercise 5 Distributed Databases as the guide for design and conceptual decisions.
- Step 2: Three separate communicating computers/cloud nodes with their own homogeneous database instances and identical schemas. Node 1 contains all rows; Nodes 2 and 3 contain disjoint partitions that reconstruct Node 1. Only one table with a limited number of columns (approximately five) is needed. Load a web application into each node; deploy it during presentation. Students develop the database- and application-layer sharding code themselves.
- Step 3: Simulate two or more concurrently executing transactions in two or more nodes; the database must be left consistent. Select and justify the isolation level supporting the highest volume of concurrent transactions while maintaining consistency. Explain transparency.
- Step 4: Simulate global crash and recovery, including concurrent transactions and both directions of failed propagation. Students code their own recovery strategy. Explain user shielding, continued availability, and recovery operation. Deploy on CCS Cloud or other third-party servers.
- Step 5: Write a test script for each case in Steps 3 and 4, execute each case **at least 3 times**, log results, and submit the test script as an appendix/supplementary deliverable. Tests should be efficient and effective.
- Step 6: Document all design decisions, global concurrency, replication and recovery strategies, test methods and results.

**Exact Step 3 replication note:**

> You must code your own replication and update strategies. Updates in either Node 2 or Node 3 should be replicated in the central node. Any updates in the central node should be replicated in either Node 2 or Node 3. Refer to Exercise 5.

**Exact Step 4 recovery note:**

> You are required to code your own recovery strategy.

**Architecture choice:** Technical Report Section 3 asks whether the setup is master-slave, multi-master, or some other setup, and requires justification. The professor mandates both propagation directions and correct behavior, not a particular topology label. A conventional single-primary/read-only-replica setup alone does not fulfill fragment-originated replication. A coordinated multi-writer/multi-leader design can satisfy the requirement, subject to correctness and evidence. Neither asynchronous replication nor a particular locking or logging mechanism is required by name.

### B. Exact seven required simulation cases

The following case wording is transcribed from Steps 3 and 4, with whitespace normalized. Use separate namespaces `CC-1..3` and `FR-1..4` for traceability; those identifiers are internal labels.

**Concurrency and replication (Step 3):**

- **CC-1 / Case #1:** Concurrent transactions in two or more nodes are reading the same data item.
- **CC-2 / Case #2:** At least one transaction in the three nodes is writing (update / delete) and the other concurrent transactions are reading the same data item.
- **CC-3 / Case #3:** Concurrent transactions in two or more nodes are writing (update / delete) the same data item.

**Global failure and recovery (Step 4):**

- **FR-1 / Case #1:** When attempting to replicate the transaction from Node 2 or Node 3 to the central node, the transaction fails in writing (insert / update) to the central node.
- **FR-2 / Case #2:** The central node eventually recovers from failure (i.e., comes back online) and missed certain write (insert / update) transactions.
- **FR-3 / Case #3:** When attempting to replicate the transaction from central node to either Node 2 or Node 3, the transaction fails in writing (insert / update) to Node 2 or Node 3.
- **FR-4 / Case #4:** Node 2 or Node 3 is eventually recovers from failure (i.e., comes back online) and missed certain write (insert / update) transactions.

The awkward wording of FR-4 is retained from Canvas. The intended behavior is restoration of missed writes when a fragment returns online.

### C. Technical report requirements

Sources: [Sections 1–3][s06], [Sections 3–5][s07], [Sections 6–10][s08]. Use the supplied ACM Word/LaTeX template. **4–10 pages, excluding References and Appendix.** Students author the report themselves.

| Official section | Required content to review |
|---|---|
| 1. Introduction | DDB overview and usage; concurrency, replication and recovery; specific use case and rationale; access across 3 nodes; related literature for terms. |
| 2. Distributed Database Design | Setup, data at each node, functionalities, homogeneous/heterogeneous classification, replication and fragmentation, overview of update/recovery mechanisms, relevant diagrams and literature supporting design. |
| 3. Concurrency Control and Consistency | Global concurrency control; two-way replication; justify architecture; illustrate algorithm (not source code); compare read uncommitted, read committed, repeatable read and serializable; justify highest-volume consistent isolation level with experiments; transparency; setup, concurrent transactions, validation, results, analysis, tables/diagrams and literature-backed discussion. |
| 4. Global Failure and Recovery | Need for recovery; recovery facilities and operation; algorithm (not source code); experimental setup and all four cases; correctness validation; results, analysis, tables/diagrams and related literature. |
| 5. Discussion | Findings and lessons; importance of DDBs, isolation levels, fragmentation, replication, consistency, recovery, benefits during node failure, transparency and recovery facilities; cite relevant references. |
| 6. Limitations | DDB design; update/replication including locks and logs; recovery strategy. |
| 7. Conclusion | Short recap, key strategies and relevant findings, focused on concurrency, replication and recovery. |
| 8. References | Literature on DDBs, concurrency control and recovery supporting actual work. |
| 9. Declarations | 9.1 GenAI usage (tool, when/how used, significant prompts, verification; one bullet per task); 9.2 prescribed Statement of Accountability; 9.3 Record of Contribution per member for design, development and paper writing. |
| 10. Appendix (Supplementary Materials) | Test script; align with separate test-script/results submission. |

Check the original Section 9.2 screenshot for the instructor-provided accountability language; team members must verify each assertion before affirming it. The supplied template controls any additional formatting requirements.

### D. Submission and live presentation

Sources: [Project Description][s01], [Final Deliverables][s09].

- Assignment screenshot shows due **Saturday, 5 December 2026, 8:00 AM**; availability ends 10 December 2026 at 12:00 PM. Check the live assignment and supplementary assignment for any changed deadlines or instructor-specific times. Deliverables text states instructor-specified date/time within December 05–10, 2026. Do not treat that week as an extension of the displayed due date.
- Submit report and presentation slides to the main assignment (Turnitin); submit the other three items through MCO2 - Supplementary Materials.

| Required file | Official naming convention | Group 2 example |
|---|---|---|
| ACM technical report | `STADVDB-MCO2-GroupN-Report.pdf` | `STADVDB-MCO2-Group2-Report.pdf` |
| Presentation slides | `STADVDB-MCO2-GroupN-Slides.pdf` | `STADVDB-MCO2-Group2-Slides.pdf` |
| Source code | `STADVDB-MCO2-GroupN-Code.xxx` | `STADVDB-MCO2-Group2-Code.xxx` |
| Test script with results | `STADVDB-MCO2-GroupN-Test.pdf` | `STADVDB-MCO2-Group2-Test.pdf` |
| AI prompts | `STADVDB-MCO2-GroupN-AI.xxx` | `STADVDB-MCO2-Group2-AI.xxx` |

`xxx` stands for the applicable extension; test-script format follows CSSWENG / STSWENG / SOFENGG / INTROSE. If submitting an archived file, name it `STADVDB-MCO2-GroupN.zip`; RAR not accepted. Incomplete requirements receive deductions; missing supplementary files incur 10 points per required deliverable; late submissions incur 10 points per day. No submission accepted after 10 December 2026.

Prepare a **20-minute live presentation** (do not exceed the indicated time); present setup, update/replication and recovery algorithms, results from each case, proof through live software demonstration, and insights. Presentation dates: December 05–10; specific schedule supplied by instructor. Have cloud application and DB deployed; be ready to show schema, SQL statements and source code. Absent members receive 0; members may be graded individually according to contribution and ability to answer questions.

### E. Mandatory academic integrity and AI boundaries

Sources: [Generative AI Usage Guidelines][s04], [Human and AI Responsibility Matrix][s05], [Declarations][s08], [Rubric warning][s10].

| Task | Students must do | Permitted AI assistance |
|---|---|---|
| Setup/configuration | Check node communication and ports | Install/configure necessary environment software |
| Build DDB | Design schema/sharding and develop solution code in DB/application layers; deploy web app | Canvas matrix marks AI **BANNED** for building the DDB solution; general guidelines permit conceptual pros/cons discussion, not coding it |
| Concurrent update and replication | Author update/replication strategy code, conduct simulations, report setup/results | Generate test scripts/scenarios; explain theory, critique choices and trade-offs |
| Failure and recovery | Author recovery code, conduct crash/recovery simulations, report setup/results | Generate test scripts/scenarios; discuss trade-offs and challenge interpretations |
| Technical report | Write full report, justify with evidence, validate correctness | Spelling/grammar check and edit recommendations for clarity |
| Presentation slides | Determine outline and content, validate slides | Formatting assistance |

Do not use an AI agent to generate or modify solution code for the DDB, sharding, concurrent update, replication, or recovery algorithms, or to author the submitted report/slide content. Do not delegate diagnosis or final interpretation to AI. For allowed assistance, validate suggestions and explicitly declare actual use, prompts, affected tasks, and verification. Do not conceal prior AI use or sign a false declaration. All members must understand and explain their work. Misuse risks a 0.0 course grade.

## III. Exemplary alignment analysis — internal acceptance gates

The following is an interpretation of the rubric and methodology, not a second rubric, a solution design, or an assertion of completed work. Apply these checks to the students' actual implementation. The suggested evidence is an efficient way to substantiate the official criteria; equivalent evidence is acceptable. A failure of any mandatory official requirement blocks internal approval. A suggested check that is inapplicable must have a documented reason, not be quietly ignored.

### R01 — Distributed database setup (6/6 target)

**Intent:** A real distributed database on three separate cloud machines, not a local simulation or three processes on one machine. Correct data placement and transparent application access must coexist.

**Acceptance checks**

- [ ] Three independently accessible cloud nodes, each hosting its own database instance and deployed web application; verify network connectivity and the three application URLs.
- [ ] Same schema across all three DB instances. Verify actual schema metadata and required table/column definitions against the student-authored design.
- [ ] Node 1 contains the full logical dataset; Node 2 and Node 3 partition the rows without overlap. Verify disjointness, exact union/reconstruction, and equality of corresponding replicated row contents, not just counts.
- [ ] Confirm each app provides transparent access to data stored across the distributed system; users need not manually select the physical DB hosting a record.
- [ ] Demonstrate cross-node access and correct fragment placement after writes, not just after initial seeding. Verify relevant inserts, updates and deletes as implemented.
- [ ] Show that the deployed system, not a localhost-only or test-double version, is the system being evaluated.

**Evidence:** redacted node inventory, three live URLs, schema output, initial and post-test row counts, partition membership and union checks, comparison of corresponding record values, screenshots/logs from each deployed app.

**Downgrade risks:** single host, wrong or overlapping fragments, missing records, mismatched schemas, app deployed on only one node, users needing manual site selection, or a mock rather than an integrated distributed system.

### R02 — Global concurrency control: algorithm / strategy (6/6 target)

**Intent:** Student-developed update and replication strategies keep the distributed data consistent while allowing concurrent transactions and hiding physical placement.

**Acceptance checks**

- [ ] Students can explain the actual write authority, data placement, replication topology, propagation timing and mechanism; the architecture label matches the implementation.
- [ ] Custom update and replication behavior is demonstrated in both required directions: fragment → central and central → the corresponding fragment. Native database features may support the solution but must not substitute for the required student-developed strategies.
- [ ] Demonstrate actual transactions on multiple nodes, including writes originating at a fragment, rather than merely forwarding every user request to a single primary and calling that two-way replication.
- [ ] Demonstrate how conflicting writes to the same logical item are coordinated across nodes; show that the resulting committed values satisfy the declared consistency requirements.
- [ ] Verify correct propagation of changes, including handling concurrent operations and avoiding unintended repeated propagation or stale overwrites where applicable. Validate row identity and fragment membership.
- [ ] Explain when a transaction is committed, when its corresponding copies become consistent, what happens if propagation fails, and what guarantees the strategy actually provides. Do not confuse independent local commits with distributed atomic commit.
- [ ] Verify transparent access under the supported normal operation and explicitly state the visibility guarantees during replication lag or recovery.
- [ ] Explain and justify the selected isolation level, locking or other synchronization facilities, and actual trade-offs; link evidence from R03 and R09.

**Evidence:** student-authored algorithm description, relevant source paths and commit identifiers, trace of transactions and propagation in both directions, actual final row states, validation results, and oral explanation by members.

**Downgrade risks:** only one direction works, local DB locks mistaken for global coordination, lost updates, divergent copies, replication loops, unsupported strong-consistency claims, third-party-only replication, or inability to explain code.

### R03 — Global concurrency control: simulation (10/10 target)

**Intent:** All three specified concurrency cases are correctly designed, executed and analyzed, with sound isolation-level testing on the real cloud system.

- [ ] Execute CC-1, CC-2 and CC-3 with genuinely overlapping transactions across at least two nodes; use the same logical data item as specified in each case.
- [ ] Record the test setup, participating nodes, initial values, transaction operations and order, isolation level, expected behavior and actual observed outcome.
- [ ] Compare the four isolation levels named in the report instructions, with a comparable workload and measurement method. Verify the isolation level on the actual transaction/session, not merely the UI label or environment configuration.
- [ ] Execute each required case at least three times and retain logs (official Step 5). The team's stricter recommended test matrix is described below.
- [ ] Record overlap evidence such as timestamps or transaction traces; distinguish waiting, blocking, abort, retry, successful commit and replication completion.
- [ ] Independently verify the relevant rows on central and fragment nodes after each run; classify actual anomalies and failed consistency checks instead of assuming all completed HTTP requests were correct.
- [ ] Measure transaction volume/throughput consistently, disclose workload size and timing boundaries, and compare correctness as well as performance. Do not use an isolation level that fails required correctness simply because it is faster.
- [ ] Preserve raw results, failed attempts, corrections and re-tests; make test reproduction possible without exposing secrets.

**Evidence:** scripts, run IDs, cloud/node identifiers, timestamps, actual SQL/session isolation, expected/actual values, per-node results and throughput summary. Record relevant commit and configuration for reproducibility.

**Downgrade risks:** missing cases, serial instead of concurrent execution, testing only one isolation level, unfair performance comparisons, local-only tests, stand-in replication counted as real integration, or verification of only the originating node.

### R04 — Global failure recovery: algorithm / strategy (6/6 target)

**Intent:** Student-developed recovery facilities maintain useful access to the DDB during failure and restore correct data after recovery.

- [ ] Describe failure detection and the actual behavior of the application when central or a fragment becomes unavailable; demonstrate access to records available on healthy nodes.
- [ ] Explain how transaction failure is distinguished from a failed replication attempt or uncertain commit; validate actual transaction outcomes before claiming success or retrying.
- [ ] Explain how committed changes not yet propagated are tracked reliably across failures, including the failure model actually tested; distinguish durable evidence from in-memory state.
- [ ] Verify safe restoration of missed insert/update operations after the destination recovers, with correct ordering and protection against duplicate or stale changes where applicable.
- [ ] Check what happens when recovery itself is interrupted, and whether recovery can safely resume; identify limitations if not tested or supported.
- [ ] Demonstrate recovery from both required directions and transparent access wherever supported; disclose restrictions when the central coordination or relevant data is unavailable.
- [ ] Students authored and can justify the actual recovery algorithm. Do not equate InnoDB's local crash recovery with cross-node recovery of missed replication.

**Evidence:** student-authored recovery algorithm, failure and recovery traces, records of missed changes, evidence of availability during outage, and per-node verification after catch-up. Use an equivalent mechanism if the students can prove the required properties.

**Downgrade risks:** app becomes unusable on any node failure, missing updates, silent loss, duplicate reapplication, reliance on a third-party-only recovery mechanism, or claiming automatic failover that does not work.

### R05 — Global failure recovery: simulation (10/10 target)

**Intent:** All four exact failure/recovery cases are independently observable and reproducibly tested on the integrated cloud system.

- [ ] **FR-1:** Cause a failure of fragment-to-central propagation for an insert/update. Verify the source outcome, failed destination write and expected application response, and record the missed change.
- [ ] **FR-2:** Restore the central node after missed writes. Show actual catch-up, correct final central/fragment values and evidence of recovery.
- [ ] **FR-3:** Cause a failure of central-to-fragment propagation for an insert/update. Verify the source outcome, failed destination write and expected application response, and record the missed change.
- [ ] **FR-4:** Restore the fragment node after missed writes. Show actual catch-up, correct final central/fragment values and evidence of recovery.
- [ ] Conduct the cases in the context of concurrent transaction processing as instructed. Show access to available data during outage; distinguish real failure injection from a merely simulated UI status change.
- [ ] Execute every required case at least three times and log results. Failure and its corresponding recovery may share a scenario run if each case has separately traceable evidence and repeat counts.
- [ ] Check final values and missed-write accounting independently of the recovery mechanism's own success message.
- [ ] Capture failures and corrections honestly; record the scope of failure types tested and avoid claims beyond that scope.

**Evidence:** test scripts, outage injection method, run IDs and timestamps, real node status, source/destination states before outage/during outage/after recovery, transaction outcomes and missed-write records, independent reconciliation results.

**Downgrade risks:** FR-1/FR-3 shown but FR-2/FR-4 incomplete, failed propagation not reproduced, no missed-write restoration, no cloud proof, or app unable to operate on healthy nodes.

### R06 — Presentation: setup and method (6/6 target)

**Intent:** Concise, technically understandable, accurate presentation of setup, method, algorithms and challenges, backed by an actual live system.

- [ ] Students prepare their own presentation outline and slide content.
- [ ] Cover all three required areas: (a) DB schema and web apps, (b) update and replication strategy, and (c) recovery strategy.
- [ ] Explain the deployment topology, data placement, test setup, design choices and meaningful challenges/limitations, without unnecessary source-code walkthroughs.
- [ ] Demonstrate the actual deployed system and the implemented algorithms; have the schema, SQL statements and source code available for questions.
- [ ] Verify demo and report match the same integrated system and configuration. Rehearse within 20 minutes; assign participation and responsibilities to every member.

**Evidence:** student-authored slides, timed rehearsal, demo checklist, accessible cloud URLs, actual system output and member readiness.

**Downgrade risks:** missing algorithm, vague explanation, inconsistent diagram versus code, localhost demo, unsupported claims, or time overrun.

### R07 — Presentation: organization (6/6 target)

**Intent:** Clear and concise evidence-led presentation of experimental results and insights.

- [ ] Present results for all three concurrency cases and four recovery cases with traceability to underlying logs.
- [ ] Distinguish experimental method, observation, interpretation and limitation. Each major insight must follow from actual results.
- [ ] Use concise tables or diagrams that make expected/actual behavior, isolation comparisons and recovery outcomes understandable.
- [ ] End with key findings and lessons; ensure statements agree with the report, scripts, observed demonstration and measured results.

**Evidence:** slides, linked results, rehearsal/Q&A checklist, and student-authored interpretation.

**Downgrade risks:** excessive detail obscuring results, unexplained numbers, incomplete case coverage, conclusions unsupported by experiments, or contradictions between slides and software.

### R08 — Technical report: method (10/10 target)

**Intent:** Reproducible and justified methods, with relevant literature and visible critical reflection rather than a generic description.

- [ ] Students describe the actual DDB topology, schema, fragmentation, replication and web-app access mechanism, including rationale and trade-offs.
- [ ] Show how all required concurrency, replication and recovery experiments were designed and conducted: environment, workload, variables, steps, expected outcomes, validation and result collection.
- [ ] Explain and justify the chosen method with relevant, verified literature. Relate literature to the design rather than merely listing citations.
- [ ] Use appropriate diagrams/tables to aid understanding and cross-reference actual experiments. Explain why the methods test the intended behavior.
- [ ] Include critical reflection on relevant design choices, test limitations and observed challenges. Ensure method can be reproduced from documented conditions and supplementary scripts.

**Evidence:** student-authored report Sections 1–4, diagrams, references, test procedures, raw logs and supporting materials.

**Downgrade risks:** generic DDB overview, missing design rationale, insufficient procedure detail, unsupported related work, omitted web-app access explanation, or undocumented simulation method.

### R09 — Technical report: concurrency control & replication strategy (10/10 target)

**Intent:** Justified strategy covering all concurrency cases, with the isolation level selected using measured throughput and demonstrated consistency.

- [ ] Explain and justify actual topology, write authority, both propagation directions and synchronization mechanism. Illustrate the actual algorithm, not source code, as required by Section 3.
- [ ] Compare read uncommitted, read committed, repeatable read and serializable, using consistent measurement boundaries and actual database behavior.
- [ ] Demonstrate that chosen update and replication strategies cover CC-1, CC-2 and CC-3. Relate the observed anomalies and results to relevant transaction/concurrency theory.
- [ ] Select and apply the highest-volume isolation level that meets the required consistency behavior in the evaluated workload; explain why faster but incorrect alternatives are rejected, if any.
- [ ] Explain how the app provides transparency and what visibility guarantees hold while writes are propagating. Avoid confusing standard SQL isolation behavior with implementation-specific behavior of MySQL/InnoDB.
- [ ] Justify conclusions with actual experiment data, clear evaluation method, and verified literature. State limitations of generalizing from the tested workload.

**Evidence:** student-authored Section 3, algorithm diagram, complete isolation comparison, correctness checks, test data and applied runtime configuration.

**Downgrade risks:** default isolation chosen without comparison, only read/write case discussed, claims of global consistency based solely on local InnoDB behavior, or use of a strategy name without evidence.

### R10 — Technical report: recovery strategy (10/10 target)

**Intent:** Complete explanation and proof of recovery from transaction/node failures and replication after nodes recover.

- [ ] Explain why the recovery facilities are needed, failure detection, outage behavior, recovery operation and actual supported failure model; illustrate the student-designed algorithm, not source code.
- [ ] Describe setup and results for all four required cases; explain how correctness is validated.
- [ ] Demonstrate actual recovery from missed writes in both directions and continued access to available data. Show final reconciled state rather than merely indicating that a node is online.
- [ ] Explain transaction failure behavior and distinguish local crash recovery from global replication recovery.
- [ ] Support interpretation with relevant literature and experimental evidence. Acknowledge coordination, availability and recovery limitations without promising untested guarantees.

**Evidence:** student-authored Section 4, recovery algorithm diagram, case-by-case results, outage and catch-up traces, validation data and citations.

**Downgrade risks:** only theoretical recovery discussion, missing central recovery, missing fragment recovery, unsupported automatic catch-up claim, or incomplete explanation of how recovery works.

### R11 — Technical report: analysis, results and discussion (10/10 target)

**Intent:** Honest, reflective and evidence-supported interpretation of results and limitations.

- [ ] All case results are present, including failed runs/retests and actual observed anomalies where relevant.
- [ ] Explain what the measured results imply about concurrency, throughput, consistency, fragmentation, replication, transparency and recovery; avoid merely repeating tables.
- [ ] Compare outcomes with expectations and relevant literature. Explain differences where evidence supports doing so; label unresolved issues.
- [ ] Discuss limitations of the DDB design, update/replication strategy (including locks/logs as applicable) and recovery strategy; make clear what was not tested.
- [ ] Ensure claims are proportional to experimental evidence. Do not extrapolate a small workload into guaranteed high availability, zero data loss or universal correctness.
- [ ] Provide a concise conclusion tied to actual findings and student learning.

**Evidence:** student-authored Sections 3–7, complete logs, consistent summary tables, literature-backed analysis and explicit limitations.

**Downgrade risks:** cherry-picking, missing negative results, vague reflections, exaggerated claims, or unsupported findings.

### R12 — Technical report: language, format and declaration (10/10 target)

**Intent:** Well-prepared student-authored technical report with accurate language, valid references, prescribed format and honest AI declaration.

- [ ] Use the provided ACM template and 4–10 page limit excluding references and appendix; include all prescribed sections.
- [ ] Check grammar, clarity, terminology and consistency of node labels, strategy names, configurations and result values throughout.
- [ ] Verify all references exist, substantiate the claims and appear in the reference list; verify in-text citations and cross-references to figures, tables and listings.
- [ ] Use legible diagrams, tables and listings supporting actual design and evidence, not decorative or invented content.
- [ ] Document actual GenAI use in Section 9.1 with significant prompts and verification, one bullet per task; submit the AI prompts deliverable. Include the use of this rubric reference if applicable.
- [ ] Include the prescribed Section 9.2 Statement of Accountability and accurate Section 9.3 Record of Contribution.
- [ ] Confirm authorship and permitted AI use. Ensure every member can explain the report and actual software in their own words.
- [ ] Check final PDF, slides, source code, test script/results and AI prompts for consistency and correct filenames; submit to the designated assignment locations on time.

**Evidence:** final student-authored report PDF, formatting/citation audit, actual AI usage records and prompts, contribution matrix, accountability statement and submission receipts.

**Downgrade risks:** AI-authored submission, false declaration, missing references, mismatched software/report, page limit or format violations, and missing supplementary files.

## IV. Non-negotiable release and evidence gate (team standard)

### A. Minimum experimental coverage and stronger internal target

Official Step 5 requires at least three executions per required case. It also requires sound isolation-level testing and justification of the highest-volume consistent isolation level. The following cross-product is a **recommended internal coverage plan**, not an explicit Canvas mandate of exactly 48 runs.

| Test group | Coverage | Repeat target | Planned runs |
|---|---|---:|---:|
| Concurrency | CC-1, CC-2, CC-3 × RU, RC, RR, SERIALIZABLE | 3 per case/level | 36 |
| Failure/recovery | FR-1, FR-2, FR-3, FR-4 | 3 per case | 12 |
| Total | Case-level records | | 48 |

A paired failure/recovery experiment can provide two separately identifiable case records. Additional runs may be necessary to measure transaction volume reliably, exercise update/delete and insert/update variants, cover relevant failure directions and both fragments, or verify fixes. Do not present a planned run as an executed run. The 36/12 matrix is not proof of correctness by itself.

### B. Evidence record (one row per actual test run)

Recommended internal fields; students fill them from actual observed data.

| Field | Required content for review |
|---|---|
| Traceability | Run ID, case ID, repeat index, date/time, commit/configuration |
| Environment | Cloud nodes involved, verified session isolation, workload and test script |
| Initial condition | Logical item(s), source and destination values, node availability |
| Procedure | Transaction operations, overlap evidence, failure injection if applicable |
| Expected outcome | Student-defined expected values/allowed outcomes and consistency invariant |
| Observed outcome | Actual commits, aborts, errors, ordering, replica values, recovery status |
| Measurements | Duration, transaction count/volume, throughput and relevant latency under defined conditions |
| Validation | Independent check of all affected copies, missed-write accounting where applicable |
| Verdict | PASS / FAIL / BLOCKED with explanation and raw artifact location |
| Follow-up | Defect, correction, retest ID and unresolved limitations |

A test verdict should follow its actual correctness criteria, not a successful HTTP response or the absence of an exception. A failed or blocked run must remain visible in the record.

### C. Architecture review questions specific to Road Runner

These are discussion and review questions, not mandated design decisions or code. Answer from the group's actual implementation and evidence.

- Does the selected multi-writer/multi-leader (or alternative) architecture demonstrate both Canvas-required replication directions? Is the chosen name accurate for partial replication rather than identical full replicas?
- Does the initial full/odd/even allocation (the team's horizontal fragmentation choice) remain correct after all supported writes and recovery? The group's initial 20,000/10,000/10,000 row targets are internal dataset choices, not numbers prescribed by the official rubric.
- Does the centralized per-order locking design coordinate actual conflicting writes across nodes, including during replication lag? What happens to write availability if the central lock coordinator fails? If FR-1/FR-2 cannot be exercised due to central dependency, the implementation is not yet ready for those mandatory cases; investigate rather than claim a pass.
- If local transactions commit before propagation (lazy/asynchronous), how does the group prove that an acknowledged committed change will not be silently lost when a node or process fails? How does it handle stale replicas and subsequent writes? What guarantees are genuinely demonstrated?
- Is the same integrated implementation used in real cloud tests, the report, the slides and live demo? Do not replace production replication or recovery with a test-only stand-in and present it as final proof.
- Has the team independently selected and justified the actual isolation level based on observed correctness and comparable transaction volume? Do not select a level simply because the current configuration defaults to it.
- Can each member explain the chosen approach, its trade-offs and its limitations? Can the student authors point to their own implementation and verification work?

### D. Rubric sign-off register

Initial status for every row is **UNVERIFIED**. This file does not audit the current repo or certify a grade. Students should update statuses only after examining actual evidence. A suggested internal status vocabulary: `UNVERIFIED`, `BLOCKED`, `FAIL`, `VERIFIED`. Do not use `VERIFIED` if the evidence is incomplete or contradictory.

| Gate | Max | Status | Evidence / responsible student sign-off |
|---|---:|---|---|
| R01 — Distributed database | 6 | UNVERIFIED | |
| R02 — Global concurrency strategy | 6 | UNVERIFIED | |
| R03 — Concurrency simulation | 10 | UNVERIFIED | |
| R04 — Recovery strategy | 6 | UNVERIFIED | |
| R05 — Recovery simulation | 10 | UNVERIFIED | |
| R06 — Presentation setup and method | 6 | UNVERIFIED | |
| R07 — Presentation organization | 6 | UNVERIFIED | |
| R08 — Report method | 10 | UNVERIFIED | |
| R09 — Report concurrency and replication | 10 | UNVERIFIED | |
| R10 — Report recovery | 10 | UNVERIFIED | |
| R11 — Report analysis, results and discussion | 10 | UNVERIFIED | |
| R12 — Report language, format and declaration | 10 | UNVERIFIED | |
| **Total target** | **100** | **Not yet assessed** | |

**Release blockers:** missing mandatory case, failed cross-node consistency check, inability to demonstrate both replication directions or required recovery, localhost-only final evidence, missing live deployment, missing deliverable, inconsistent report/software, or prohibited/undeclared AI use. Resolve or honestly disclose unresolved issues; never disguise a blocker as a pass. Use the 12 exact rubric rows to determine what needs verification, not a subjective impression that the app looks finished.

### E. Instructions for AI-assisted review (within Canvas limits)

When this file is provided to a permitted AI assistant:

1. Treat the original rubric and assignment requirements as constraints, and the acceptance checks as review questions. Separate direct source wording from derived recommendations.
2. For any proposed student decision, critique its fit against relevant rubric IDs and the exact required cases. Identify evidence gaps and trade-offs; do not impose a topology, isolation level or specific locking/logging mechanism without proof that it is required.
3. Limit assistance to allowed learning, critique, environment configuration, test scripts/scenarios, grammar/clarity recommendations and slide formatting. Do not author or edit solution code, write the report, or create slide content. Students own decisions, code, testing, interpretation and deliverables.
4. When reviewing an artifact, return criterion ID, source requirement, observed evidence, unresolved gap and what the students should verify. Do not invent results, certify marks, or treat proposed features as implemented.
5. If a request conflicts with the instructor's rules, explain the conflict and limit assistance to permitted alternatives. The student's academic integrity obligations take precedence over the desire to maximize the grade.

## Source register — original Canvas screenshots

All links below refer to the instructor-assignment screenshots saved in the team's [2026 MCO2 - Official Assignment Screenshots and Dataset folder](https://drive.google.com/drive/folders/1JDKwd9EIA6N7FRlQ3bHma-M8pqmLj87r). The four rubric screenshots were visually inspected to transcribe every row and rating band; the accompanying methodology, report, AI and deliverables screenshots were inspected for Part II. This file preserves rubric text but is not a pixel-identical reproduction of the Canvas UI. No official score or instructor endorsement is implied. The live Canvas assignment was not independently accessed; the screenshots are the source available for this reference.

- [01 — Project Description][s01]
- [02 — Methodology Steps 1–3][s02]
- [03 — Methodology Steps 4–6][s03]
- [04 — Generative AI Usage Guidelines][s04]
- [05 — Human and AI Responsibility Matrix][s05]
- [06 — Technical Report Sections 1–3][s06]
- [07 — Technical Report Sections 3–5][s07]
- [08 — Technical Report Sections 6–10][s08]
- [09 — Final Deliverables][s09]
- [10 — Rubric Database Setup and Concurrency Strategy][s10] (criteria 1–2)
- [11 — Rubric Simulations Recovery and Presentation][s11] (criteria 3–7)
- [12 — Rubric Presentation and Report Method][s12] (criteria 6–9; overlapping rows)
- [13 — Rubric Report Strategies Analysis and Declaration][s13] (criteria 7–12; overlapping rows)

[s01]: https://drive.google.com/file/d/1OwizPSS3YBk3GNJulC5M8T0mYf6gfA_o/view
[s02]: https://drive.google.com/file/d/1cG7-5kxs6m3dcX8BdpWpGYYRo0tCOTFx/view
[s03]: https://drive.google.com/file/d/1ruAzE5zsWAiFG3meDPGK7LIPl2Lds6fs/view
[s04]: https://drive.google.com/file/d/1h0qDGQeXfabzPl8ILvIpYOSV3rWmsc0z/view
[s05]: https://drive.google.com/file/d/1MrY2zssO23mz0vMc9vSr4Lddf5Q3Uhuh/view
[s06]: https://drive.google.com/file/d/10NehFTC6rQ24aFdJHS8T1BJXFlBNEVYL/view
[s07]: https://drive.google.com/file/d/1a9YKuWnPUGoKJ6-et-Lns07VYCtBFHSQ/view
[s08]: https://drive.google.com/file/d/1qBxKVh7rxBxqlElBSWw3A94lzbm2abDE/view
[s09]: https://drive.google.com/file/d/1pz3L5Zm1g_-p2qhsXj-rdY5eMD7SDi6v/view
[s10]: https://drive.google.com/file/d/1I7VJB1StGYUyHc_3K2pg4op2cOzCSrtn/view
[s11]: https://drive.google.com/file/d/1ukGJ8B9yPiZ3hL8pZYfbJT3xry_OreUF/view
[s12]: https://drive.google.com/file/d/1FOaA16aDrghJTiexv1XGQBBzjEdtJSWw/view
[s13]: https://drive.google.com/file/d/1nw45GE6b0055HaTq1qE_2IX8GR6PjaSg/view
