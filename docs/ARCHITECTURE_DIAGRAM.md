# Road Runner — Deployment Architecture Diagram

Figure 1 of the report (§2 Distributed Database Design). Render it on GitHub, or paste the block into <https://mermaid.live> to export a PNG/SVG.

```mermaid
flowchart TB
    U([Operators / Users<br/>Web browser])

    subgraph N1["CCS Cloud VM 1 — Node 1 (Central)"]
        A1["Road Runner App<br/>(Node.js + Express)<br/>NODE_ID = central"]
        D1[("MySQL 8.0.46 · InnoDB<br/>roadrunner_central<br/>Orders: all IDs<br/>OrderIdAllocator · RecoveryLog<br/>Global lock manager (GET_LOCK)")]
    end

    subgraph N2["CCS Cloud VM 2 — Node 2 (Odd Fragment)"]
        A2["Road Runner App<br/>(Node.js + Express)<br/>NODE_ID = odd"]
        D2[("MySQL 8.0.46 · InnoDB<br/>roadrunner_shard_odd<br/>Orders: id MOD 2 = 1<br/>RecoveryLog")]
    end

    subgraph N3["CCS Cloud VM 3 — Node 3 (Even Fragment)"]
        A3["Road Runner App<br/>(Node.js + Express)<br/>NODE_ID = even"]
        D3[("MySQL 8.0.46 · InnoDB<br/>roadrunner_shard_even<br/>Orders: id MOD 2 = 0<br/>RecoveryLog")]
    end

    U -->|HTTP| A1 & A2 & A3
    A1 ---|"3 pools · roadrunner_app · TLS"| D1 & D2 & D3
    A2 --- D1 & D2 & D3
    A3 --- D1 & D2 & D3
```

**Figure 1.** Road Runner deployment architecture. Each CCS Cloud VM hosts one MySQL node and one instance of the Road Runner application. Every application instance connects to all three databases, so any order can be read or written from any node.

## Notes

- There are no database-to-database links: replication is done by the application (`src/replication`) through the same pools, not by MySQL replication.
- `OrderIdAllocator` exists only on Node 1 (`sql/05_order_id_allocator.sql`); `RecoveryLog` exists on all three nodes (`sql/04_recovery_log.sql`).
- Node 1 is the global lock manager: per-order `GET_LOCK` locks under strict 2PL (see [CONCURRENCY_DESIGN.md](CONCURRENCY_DESIGN.md)).
