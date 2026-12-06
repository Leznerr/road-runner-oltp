# Report figures (Mermaid)

Source diagrams for the technical report. Render them at <https://mermaid.live>, then export as PNG or SVG and insert into the paper.

## Figure 1. Road Runner deployment architecture

```mermaid
flowchart TB
    U["Operator<br/>uses any node"]

    subgraph VM1["VM 1: Node 1, central"]
        A1["Road Runner app<br/>node id: central"]
        D1[("roadrunner_central<br/>Orders: all 20,000<br/>RecoveryLog<br/>OrderIdAllocator<br/>Global lock manager")]
    end

    subgraph VM2["VM 2: Node 2, odd fragment"]
        A2["Road Runner app<br/>node id: odd"]
        D2[("roadrunner_shard_odd<br/>Orders: odd IDs, 10,000<br/>RecoveryLog")]
    end

    subgraph VM3["VM 3: Node 3, even fragment"]
        A3["Road Runner app<br/>node id: even"]
        D3[("roadrunner_shard_even<br/>Orders: even IDs, 10,000<br/>RecoveryLog")]
    end

    U --> A1
    U --> A2
    U --> A3

    A1 --> D1
    A2 --> D2
    A3 --> D3

    A1 -.-> D2
    A1 -.-> D3
    A2 -.-> D1
    A2 -.-> D3
    A3 -.-> D1
    A3 -.-> D2

    L["Solid: local loopback connection<br/>Dashed: TLS connection to a peer database<br/>No direct database-to-database links"]
```

## Figure 2. Horizontal fragmentation and allocation of Orders

```mermaid
flowchart TD
    O["Orders<br/>20,000 rows, id 1 to 20,000"]

    O -->|"full copy"| N1["Node 1: roadrunner_central<br/>All orders<br/>20,000 rows"]
    O -->|"σ id MOD 2 = 1"| N2["Node 2: roadrunner_shard_odd<br/>F_odd<br/>10,000 rows"]
    O -->|"σ id MOD 2 = 0"| N3["Node 3: roadrunner_shard_even<br/>F_even<br/>10,000 rows"]

    N1 <-.->|"two-way synchronous replication"| N2
    N1 <-.->|"two-way synchronous replication"| N3

    N2 --> U(("∪"))
    N3 --> U
    U --> R["F_odd ∪ F_even = Orders<br/>0 overlapping IDs, 20,000 rows"]
```

## Figure 3. Schedule used in every concurrency trial

```mermaid
sequenceDiagram
    participant T1 as T1 Writer
    participant L as Lock on Node 1
    participant X as Order X
    participant T2 as T2 Reader or Writer

    T1->>L: Lock X
    T1->>X: Write X, then pause 300 ms
    T2->>X: Case 2: read X
    T2->>L: Case 3: lock X, waits
    T1->>X: COMMIT, replicate to other copy
    T1->>L: Unlock X
    L-->>T2: Case 3: lock granted
    T2->>X: Case 2: read X again
```

## Figure 4. Missed-write logging and replay during a node failure

```mermaid
sequenceDiagram
    participant A as Application
    participant S as Surviving Copy
    participant T as Failed Copy

    Note over T: Node stopped
    A->>S: Lock X, write X, stage log entry, COMMIT
    A-xT: Propagate fails
    Note over S: Entry stays pending in RecoveryLog
    Note over T: Node restarts
    A->>S: Read pending entries in order
    A->>T: Lock X, apply change
    A->>S: Mark entry applied
```
