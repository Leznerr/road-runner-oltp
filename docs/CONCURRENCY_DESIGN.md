# Road Runner — Transactions & Concurrency Control Design (Role B)

> **Status:** Implemented, unit-tested (`208+` unit tests), integration-tested (`25/25`), deployed on all three CCS Cloud VMs (`b1ad49b`), and validated end-to-end across Cases 1–3 (`#20–#22`), `FR-1..FR-4` cloud recovery (`#23`), and final `READ COMMITTED` readiness (`#24` / `summary_cloud.md`). Preserved local Docker baselines (`5347fec`) remain documented below for reproducibility alongside cloud results.
> **Owner:** Role B (Transactions + Concurrency).
> **Reviewers:** Role A (Servers + Basic App), Role C (Data Sync + Access), Role D (Failure + Recovery).
> **Feeds:** Report §3 (shared with C).

---

## 1. Scope and rubric mapping

| MCO2 requirement | How this design covers it |
|---|---|
| Add / edit / delete from **any node** | `POST`, `PATCH` and `DELETE /api/orders` work on all three app instances (`NODE_ID` = `central`, `odd`, `even`). The record's location stays hidden from the user. |
| **Concurrency control** (part of the 6-pt group-authored global update and replication algorithm) | Strict two-phase locking (2PL), with Node 1 as the global lock manager and local InnoDB row locking (§3). |
| **12 read/write tests** (Role B) | Case 2 × 4 isolation levels × 3 node placements (§6). |
| **Compare all 4 isolation levels with A and C** | One shared test harness runs Case 1 (A, read/read), Case 2 (B, read/write) and Case 3 (C, write/write). All 36 runs share one output format (§6.4). |
| **Choose the highest-throughput consistent level** | A throughput benchmark per level plus consistency checks; selection rule in §5.3. |
| **Report §3** | The algorithm, the results tables and the isolation-level justification come from this document and the test output. |

Out of scope for B: propagating changes between copies (C), recovery and catch-up of missed writes (D), and reads, search and reports (A). This document defines the **contracts** B needs from each of them (§4).

---

## 2. System facts this design relies on

- Three MySQL 8.0 InnoDB nodes.
  - **Node 1 (`central`)** holds all rows.
  - **Node 2 (`odd`)** holds rows with `id % 2 = 1`.
  - **Node 3 (`even`)** holds rows with `id % 2 = 0`.
- Each row therefore exists on exactly **two copies**: Node 1 and its parity fragment (`getRecordPlacement(id)` in `src/db/topology.js`).
- `Orders.id` has **no `AUTO_INCREMENT`**, so ID allocation has to be coordinated across nodes.
- `UNIQUE(orderNumber)` is enforced per node only, so global uniqueness also has to be coordinated.
- Every app instance has pools to all three databases (`src/db/pools.js`).
- `withTransactionOnManager(poolManager, nodeKey, isolationLevel, fn)` in `src/db/transactions.js` already provides:
  - a transaction-scoped isolation level;
  - a pinned connection;
  - a confirmed rollback;
  - an `UNCERTAIN_COMMIT` outcome that is never retried automatically.

  B builds on this helper rather than replacing it.

---

## 3. Global update algorithm

### 3.1 Summary

**Strict 2PL, with Node 1 as the global (primary-site) lock manager.**

- Every write first acquires a global lock for the order on Node 1.
- It then performs a local InnoDB transaction on the **write node** and replicates to the other copy.
- Only after that does it release the global lock.
- All locks are held until the write is both committed **and** propagated. No lock is released before the last one is acquired. This is what makes it *strict* 2PL.

Why this design:

- **Writes on two copies stay ordered.** A row has two copies, and C's replication runs both ways: Node 1 → fragment and fragment → Node 1. If each copy only took its own local lock, two writers on different nodes could both "win". One global lock per order gives a single serialization point for all writers.
- **Named locks avoid self-deadlock.** The global lock is a MySQL *user-level* lock (`GET_LOCK`), not a row lock. C's replication therefore still writes the Node 1 row freely while B holds the global lock. A row lock on Node 1 would block C's replication apply and deadlock against B.
- **Crashed writers don't strand locks.** `GET_LOCK` locks are released automatically when their session ends.

### 3.2 Write-node selection — `resolveWriteNode(servingNode, placement, op)`

| Operation | Serving node `N` | Write node `W` |
|---|---|---|
| `PATCH` / `DELETE` | `N` holds the row (Node 1 always; Node 2/3 when parity matches) | `N` (local write) |
| `PATCH` / `DELETE` | `N` does not hold the row (e.g., Node 2 editing an even id) | `central` |
| `PATCH` that changes `orderNumber` | any | `central` (see §3.4) |
| `POST` (create) | any | `central` (see §3.4) |

`W` commits first. C's replication then brings the other copy up to date. Writes that commit on a fragment flow fragment → Node 1, and writes that commit on Node 1 flow Node 1 → fragment. Both directions of C's replication are therefore used during normal operation.

**When a fragment is down**, the write fails over to Node 1, using `runOnWriteNode` in `src/transactions/index.js`:
- **Trigger:** the chosen write node is a fragment that cannot be reached at all, meaning a connection error before `BEGIN`, so nothing ran there.
- **What happens:** the transaction reruns on Node 1, which holds every row, while the same global lock is still held.
- **What the response says:** `meta.writeNode = 'central'` and `meta.failover = true`.
- **Afterwards:** replication or recovery (C/D) brings the fragment up to date.
- **What never triggers it:** a failure *after* `BEGIN`, or an uncertain commit. In those cases something may already have run on the fragment.

**When Node 1 is down**, updates and deletes of an existing order are written on its fragment under the fragment's lock (degraded mode). Creates and `orderNumber` changes return **503 `CENTRAL_UNAVAILABLE`**. See §3.8.

### 3.3 Lock names and ordering

| Lock | Name | Taken by |
|---|---|---|
| Per-order lock | `rr:order:<id>` | `PATCH` and `DELETE` |
| ID allocator | `rr:alloc` | `POST` |
| Order-number lock | `rr:on:<sha1(orderNumber)>` | `POST`, and `PATCH` that changes `orderNumber` |

- Order numbers are hashed because MySQL lock names are limited to 64 characters, and `orderNumber` can be 50.
- All locks are taken on **Node 1**, on one dedicated pinned connection per operation. The per-order lock `rr:order:<id>` is **also** taken on the order's fragment, on a second pinned connection, after the Node 1 locks (§3.8). The fixed order (Node 1 first, then the fragment) keeps the lock set deadlock-free.
- When an operation needs several locks, it acquires them in **lexicographic order** of name. This fixed global order prevents deadlock between writers.
- MySQL 8 also detects deadlocks among user-level locks (`ER_USER_LOCK_DEADLOCK`) as a safety net.
- `GET_LOCK` results:
  - Returns `1` on success.
  - Returns `0` when `LOCK_TIMEOUT_S` (proposed **5 s**) elapses. This maps to HTTP **409 `LOCK_TIMEOUT`**.
  - Returns `NULL` or throws on error. This maps to **503**.

### 3.4 Creates, global IDs and global `orderNumber` uniqueness

`POST /api/orders`:

1. Acquire `rr:alloc` and `rr:on:<hash>` on Node 1, in sorted order.
2. In a Node 1 transaction:
   - Check that `orderNumber` is not already present; if it is → **409 `CONFLICT`** (no id is consumed).
   - `SELECT nextId FROM OrderIdAllocator WHERE name = 'Orders' FOR UPDATE` and `SELECT MAX(id)` → `newId = max(nextId, MAX(id) + 1)`.
   - `UPDATE OrderIdAllocator SET nextId = newId + 1`.
   - `INSERT` the row.
   - `COMMIT`. The mark and the row commit or roll back together.
3. `replicateMutation(...)` copies the row to the fragment chosen by `newId % 2`.
4. Release the locks.

#### Order identity rule: ids are never reused

**An order id, once handed out, is never handed out again.** The earlier allocator used `MAX(id) + 1`. Deleting the order with the highest id made that id free again, so the next create received it (reproduced on `main@e39cbc6`: create 20001, delete it, next create = 20001). A delayed replication or recovery event for the deleted order, such as a late `delete` from a fragment or a replayed `update`, would then change a different, unrelated order.

`OrderIdAllocator` (Node 1 only, [`sql/05_order_id_allocator.sql`](../sql/05_order_id_allocator.sql)) stores a high-water mark that only moves forward:

| Property | Why it holds |
|---|---|
| Unique ids across app instances | `rr:alloc` (GET_LOCK on Node 1) serializes every allocator in every process; the `FOR UPDATE` row lock is a second guard inside InnoDB. |
| No reuse after deleting the highest id | The mark is never derived from surviving rows alone; a delete never lowers it. |
| Rollback / retry safe | The mark is advanced in the same InnoDB transaction as the `INSERT`. A rollback (including a retried deadlock) undoes both, so no id is half-used. `UNCERTAIN_COMMIT` is never retried (§5), so one create can't receive two ids. |
| Self-correcting seed | `max(nextId, MAX(id) + 1)` handles a mark that was seeded too low or restored from an older backup. |
| Odd/even placement fixed | Placement is `id % 2`, and an id always belongs to the same order, so its fragment never changes. |
| Clear failure if unmigrated | A Node 1 without the table returns **503 `ID_ALLOCATOR_MISSING`** and writes nothing. Past the INT range: **503 `ID_SPACE_EXHAUSTED`**. |

Why not `AUTO_INCREMENT`: `sql/01_schema.sql` and the seeds are fingerprinted and shared by all three nodes, and only Node 1 allocates. A separate central table leaves the canonical schema untouched and keeps the allocation logic our own.

Gaps are allowed (a create whose commit is uncertain may leave an unused id). Ids are unique, not dense.

**Contract for replication (Role C) and recovery (Role D):**

1. Key every event by `id`. Because an id belongs to exactly one order forever, an event can only affect the order it was created for.
2. `insert` may upsert by id.
3. `delete` of a missing row is success (idempotent).
4. Open item for Roles C/D: today `src/replication` and `src/recovery` re-insert the full after-image when an `update` finds no row (this repairs a copy that lost the row). Because ids are never reused, this can only restore the **same** order, never change a different one. But a delayed update that arrives after that order's delete would bring the deleted order back. Roles C/D decide whether to keep this (and disclose it) or skip updates for missing rows.

Evidence: `tests/transactions.unit.test.js` ("order identity: …") and `tests/db.integration.test.js` ("integration (identity): …"); results in [`validation/id_identity_local.txt`](../validation/id_identity_local.txt).

Creates write on **Node 1 (`central`)** rather than the local node because Node 1 has to be the durable authority for global id allocation and `orderNumber`.

- Suppose a create committed on a fragment and its replication to Node 1 failed.
- The next allocation would then read a stale `MAX(id)` and could hand out the same id again.
- An `orderNumber` uniqueness check against Node 1 could miss the duplicate in the same way.

The same reasoning sends `PATCH` requests that change `orderNumber` to Node 1.

### 3.5 Update / delete flow

```mermaid
sequenceDiagram
    autonumber
    participant U as User (any node's UI)
    participant App as App on node N
    participant L as Node 1 (lock manager)
    participant W as Write node W
    participant R as Replication (Role C)
    participant O as Other copy

    U->>App: PATCH /api/orders/:id
    App->>App: validate body, placement = getRecordPlacement(id), W = resolveWriteNode(N, placement)
    App->>L: GET_LOCK('rr:order:<id>', 5)
    L-->>App: 1 (granted)  — growing phase
    App->>W: SET TRANSACTION ISOLATION LEVEL <TX_ISOLATION_LEVEL>; BEGIN
    App->>W: SELECT ... WHERE id=? FOR UPDATE  (404 if missing)
    App->>W: UPDATE Orders SET ... WHERE id=?
    App->>W: COMMIT
    App->>R: replicateMutation({op, id, before, after, sourceNode: W})
    R->>O: idempotent apply (upsert / delete)
    R-->>App: ok | failed
    App->>L: RELEASE_LOCK('rr:order:<id>')  — shrinking phase
    App-->>U: 200 { order, meta, replication }
```

### 3.6 Pseudocode

```text
function write(op, id?, fields, servingNode):
    placement  := id ? getRecordPlacement(id) : null
    W          := resolveWriteNode(servingNode, placement, op, fields)
    lockNames  := sorted(locksFor(op, id, fields))

    deadline := now + LOCK_TIMEOUT_S                  -- one budget for all waiting below
    try:
        for name in lockNames: wait in local FIFO(name) until deadline   -- in memory, no connection
        wait for a lock-session slot until deadline     -- at most poolLimit/2 sessions per instance
        lockConn := acquire Node1 connection
        for name in lockNames:                         -- growing phase
            r := GET_LOCK(name, secondsUntil(deadline)) on lockConn
            if r = 0: throw Conflict(LOCK_TIMEOUT)
            if r is NULL: throw Unavailable

        result := retry(max = 3, on = {ER_LOCK_DEADLOCK, ER_LOCK_WAIT_TIMEOUT}
                        only if err.outcome = ROLLED_BACK):
            txConn := (W = central) ? lockConn            -- GET_LOCK survives COMMIT: reuse the session
                                    : pooled connection on W
            transaction(txConn, TX_ISOLATION_LEVEL, conn ->
                SET SESSION innodb_lock_wait_timeout = 5
                before := SELECT ... FOR UPDATE           -- local row X-lock
                if op != create and before is null: throw NotFound
                apply INSERT / UPDATE / DELETE
                return {before, after})
            -- UNCERTAIN_COMMIT / ROLLBACK_FAILED are never retried

        replication := replicateMutation({op, id, before, after, sourceNode: W})
                       catch e -> {status: 'failed', code: e.code}   -- commit stands; D catches up
        return {order: after, meta, replication}
    finally:
        for name in reverse(lockNames): RELEASE_LOCK(name)          -- shrinking phase
        release lockConn (destroy if tainted -> server drops its locks)
        leave the lock-session slot and the local FIFOs
```

**Connection budget.** A write holds one Node 1 connection: its lock session, which also runs the transaction when `W = central`. While a write committed on a fragment is being replicated back to Node 1, it briefly needs a second one. Two mechanisms keep that safe under load:

- **Local FIFO per lock name.** Writers that are waiting for an order queue in memory, not inside `GET_LOCK` on a pooled connection.
- **Session cap.** No more than half of the central pool may hold lock sessions at once, so the second connection is always available.

A third safeguard covers everything else that uses the pool: readers, replication and tooling.
- **Waiting for a connection is time-limited.** mysql2 pools have no acquire timeout, so `acquireConnection` enforces `DB_ACQUIRE_TIMEOUT_MS` (default 5 s) and returns 503 when it expires.
- **No connection leaks.** A connection that frees up after its caller gave up is released straight back to the pool.
- **One deadline per write.** The lock connection uses whatever remains of the write's `LOCK_TIMEOUT_S` budget.

Without the first two mechanisms, 16 concurrent writers against a pool of 10 deadlocked the pool. Throughput fell to 6–102 tx/s and writes ended in `LOCK_TIMEOUT`. With them, 32 writers ran with no errors (§6.5).

### 3.7 Failure semantics

| Situation | Outcome | HTTP |
|---|---|---|
| Global lock not granted within 5 s | Nothing written | 409 `LOCK_TIMEOUT` |
| Local deadlock or lock-wait timeout, rolled back | Retried at most 3× with jittered backoff, then reported | 409 `CONFLICT` (after retries) |
| Duplicate `orderNumber` | Nothing written | 409 `CONFLICT` |
| Row missing | Nothing written | 404 |
| Fragment (write node) unreachable before `BEGIN` | Written on Node 1 instead, under the same global lock (`meta.failover: true`). The fragment is caught up later by replication/recovery. | 200 / 201 |
| Node 1 unreachable before locking: update/delete of an existing order | Written on the order's fragment under the fragment lock (degraded mode, `meta.coordination.mode = 'degraded'`). Propagation to Node 1 is attempted, fails, and is logged for replay (§3.8) | 200 |
| Node 1 unreachable before locking: create, or `orderNumber` change | Nothing written (Node 1 is the ID allocator and `orderNumber` authority) | 503 `CENTRAL_UNAVAILABLE` |
| Node 1 and the order's fragment both unreachable | Nothing written | 503 `DB_UNAVAILABLE` |
| The copy to be written still has pending missed writes for this order | Written on the other, up-to-date copy (`meta.reroutedFrom`). If the write must use Node 1 (`orderNumber` change), or neither copy is known to be current, nothing is written | 200, or 503 `ORDER_CATCHING_UP` |
| Node 1 lock session lost during a fragment write | The fragment lock still covers the write. It commits, propagation is reported honestly (`applied`, or `failed` + logged) | 200 |
| The lock session that runs the transaction is lost | Outcome reported as `UNCERTAIN_COMMIT` or rolled back; **never** retried on another node; nothing propagated or logged | 500 / 503 |
| Every pooled connection busy past `DB_ACQUIRE_TIMEOUT_MS`, or past the remaining lock budget for the lock connection | Nothing written. Any connection that arrives later goes back to the pool unused. | 503 `DB_UNAVAILABLE` ("busy") |
| Commit acknowledgement lost | `UNCERTAIN_COMMIT`; **not retried**; the UI tells the operator to verify | 500 `UNCERTAIN_COMMIT` + `outcome` |
| Local commit OK, replication failed | Write stands; response carries `replication.status = 'failed'`; D's recovery replays it | 200 / 201 |

### 3.8 Central outage: the lock set, degraded mode and catch-up

**Why.** With Node 1 as the only lock manager, every write had to reach Node 1 first. If Node 1 was down, even an update of a row the fragment holds could not start. That made FR-1 (a fragment write whose propagation to Node 1 fails) and FR-2 (Node 1 catches up) impossible to exercise.

**Rule: lock every reachable copy of the order.** An existing order X has two copies: Node 1 and `fragment(X)`. A write of X takes `rr:order:X` on **every reachable node that holds a copy**, Node 1 first and then the fragment, and needs at least one of them:

| Node 1 | Fragment of X | Locks held | Write goes to | Mode |
|---|---|---|---|---|
| up | up | Node 1 + fragment | the planned copy (§3.2), unless it is behind (below) | normal |
| **down** | up | fragment only | the fragment | **degraded** |
| up | **down** | Node 1 only | Node 1 (`meta.failover`) | normal |
| down | down | none | — (503 `DB_UNAVAILABLE`) | — |

Two writers of the same order always share at least one lock node as long as at most one node is down. So they are serialized even when they run in **different app instances that see different health** (one normal, one degraded). This is the lock-side half of *write-all-available* replica control (Bernstein, Hadzilacos and Goodman 1987, ch. 8).

```mermaid
flowchart TD
    A[Write of order X] --> B{Node 1 reachable?}
    B -- yes --> C[GET_LOCK on Node 1]
    B -- "no (connection error, nothing ran)" --> D{create or orderNumber change?}
    D -- yes --> E[503 CENTRAL_UNAVAILABLE]
    D -- no --> F[degraded mode]
    C --> G{fragment reachable?}
    F --> H{fragment reachable?}
    G -- yes --> I[GET_LOCK on fragment]
    G -- no --> J[Node 1 only: failover write]
    H -- yes --> K[GET_LOCK on fragment]
    H -- no --> L[503 DB_UNAVAILABLE]
    I --> M{planned copy behind?}
    M -- no --> N[write planned copy]
    M -- yes --> O[write the up-to-date copy, or 503 ORDER_CATCHING_UP]
    K --> P[write the fragment]
    N --> Q[propagate, or log behind backlog]
    O --> Q
    P --> Q
    J --> Q
    Q --> R[RELEASE_LOCK: fragment, then Node 1]
```

**Details that make it safe:**

- **One connection is both the lock and the transaction.** On each node, the `GET_LOCK` and that node's InnoDB transaction run on the same pinned connection. If the connection dies, its lock and its uncommitted transaction die together. So **a copy is never committed by a writer that lost its lock on that copy**, and the connection count per write is unchanged. Lock sessions are capped at half of each node's pool (§3.6).
- **Only a real outage switches modes.** Degraded mode starts only on a connection-class error before anything ran. A busy pool (`POOL_ACQUIRE_TIMEOUT`) or a held lock (`GET_LOCK` → 0) never bypasses Node 1; those still return 503/409.
- **Losing the Node 1 session mid-write.** The fragment lock still covers a fragment write, so it commits. Its propagation is reported honestly: `applied` if Node 1 is actually up, otherwise `failed` and logged. A second writer that now gets Node 1's lock still waits on the fragment lock.
- **Losing the session that runs the transaction.** The result is `UNCERTAIN_COMMIT` or a rollback. It is **never** retried on another node, and is neither propagated nor logged as committed.
- **Propagation in degraded mode.** It is attempted, so the failed write into Node 1 is real (FR-1). Then it is logged on the fragment's outbox (`reason: central_unreachable_degraded`).
- **Queue behind.** If the target copy still has pending missed writes for this order, a new write is logged behind them (`replication: { status: 'pending', code: 'QUEUED_BEHIND_PENDING' }`) instead of being replicated past them. Replay applies them in log order.
- **Write the up-to-date copy.** With both copies locked, a planned copy that is still behind (pending entries target it) is not written. Writing it would make replay skip the older entries as stale and leave the copies diverged. The write goes to the other copy (`meta.reroutedFrom`). An `orderNumber` change, which must use Node 1, waits instead: 503 `ORDER_CATCHING_UP`, retryable within one recovery interval. The same rule covers a fragment catching up after FR-3/FR-4.
- **Replay** (Role D) takes the same lock set with `requireCentral`, so it serializes with degraded writers and never runs while Node 1 is down.

**Supported limits** (disclosed, not waived):

1. **At most one node down at a time, and a consistent view of it.** A network partition in which two app instances each see a *different* node down could let them hold disjoint locks. Not supported.
2. **No creates and no `orderNumber` changes while Node 1 is down.** Both need Node 1's ID allocator and uniqueness check. FR-1/FR-2 are exercised with updates (and a delete), which the case wording ("insert / update") allows.
3. **Degraded mode cannot check whether the fragment was itself behind** (pending entries for it live in Node 1's outbox). That needs two failures in a row: a Node 1 → fragment propagation failed, and then Node 1 went down before replay. Replay would then flag the older entry as `skipped_stale` rather than hide it.
4. **Detection time.** A dead Node 1 host is detected when its connection attempt fails. On the cloud, keep `DB_CONNECT_TIMEOUT_MS` below `LOCK_TIMEOUT_S`, so a write can still switch to degraded mode within its lock budget.
5. **Cost.** Normal-mode updates and deletes take one extra `GET_LOCK` round trip on the fragment, and one indexed `RecoveryLog` read per copy. Re-measure the throughput benchmark (§6.5) on the cloud.

**Cloud & Local Recovery Evidence:**
- `tests/transactions.unit.test.js` ("central outage", "lock loss", "queue behind", "catch-up routing")
- `tests/recovery.unit.test.js` (`hasPendingFor`, transactional `in_flight` staging, fail-closed cleanup hardening)
- `tests/db.integration.test.js` and `tests/replication.integration.test.js` (live `KILL` of lock sessions, `in_flight` outbox durability, partial conflict retention)
- Local development baselines: `validation/recovery/fr1_fr2_local_run{1,2,3}.txt` (`npm run test:recovery:central`) and `validation/recovery/fr3_fr4_local_run{1,2,3}.txt` (`npm run test:recovery:fragment`)
- Graded CCS Cloud recovery records (`#23` closed): `14/14` passing records (`FR-1: 3/3`, `FR-2: 3/3`, `FR-3: 4/3 [odd+even]`, `FR-4: 4/3 [odd+even]`, `32/32` missed writes reconciled, `3/3` `LOCK_TIMEOUT` interruption/resumption proofs) in `validation/recovery/fr*_cloud_run*.txt` and `validation/cloud/issue23/ISSUE23_CLOUD_RECOVERY_REPORT.md`.

---

## 4. Interfaces and contracts

### 4.1 Coordinator (Role B) — `src/transactions/index.js`

```js
createTransactionCoordinator({ config, poolManager, replicationManager }) → {
  createOrder(fields, opts?)          → { order, meta, replication }
  updateOrder(id, patch, opts?)       → { order, before, meta, replication }
  deleteOrder(id, opts?)              → { deleted, meta, replication }
  readOrder(id, { nodeKey, isolationLevel })   // used by the test harness
}
// exported helpers: resolveWriteNode, withGlobalLocks, lockNamesFor
// meta = { writeNode, failover, isolationLevel, attempts, lockWaitMs, txMs,
//          coordination: { mode: 'normal' | 'degraded', lockNodes: [...] }, reroutedFrom? }
// withGlobalLocks(names, fn, { requireCentral? }) — fn gets { lockWaitMs, lockSession, fragmentSession, coordination }
// opts.hooks.afterWrite — test-only pause before COMMIT; ignored when NODE_ENV=production
```

`src/orders/index.js`:

- Gains `parseCreateOrderBody` and `parseUpdateOrderPatch`. Allowed fields: `orderNumber` (1–50 characters), `userId` and `deliveryRiderId` (positive INT), and `deliveryDate` (`YYYY-MM-DD`). They reject `id`, unknown keys, and an empty patch.
- Its write methods delegate to the coordinator.

### 4.2 Contract required from Role C (replication)

```js
replicationManager.replicateMutation({
  op: 'insert' | 'update' | 'delete',
  id, before, after,               // full canonical rows (null where not applicable)
  assignedColumns,                 // optional array of client-modified columns for delta protection
  sourceNode: 'central' | 'odd' | 'even',
  committedAt                      // ISO timestamp of the source commit
}) → Promise<{ status: 'applied', targetNode, action, divergedColumns? }>
```

1. The call runs **after the local source commit while B holds the global lock** (`post-commit synchronous propagation`, not atomic 2PC). C must **not** call `GET_LOCK` on `rr:*` names.
2. The target is the *other* copy: `central` ↔ the parity fragment.
3. The apply must be **idempotent**: upsert by `id`, and treat a delete of a missing row as success (`action`: `'inserted' | 'updated' | 'deleted' | 'already-applied'`). Updates apply column deltas guided by `assignedColumns` and surface unexpected non-assigned target divergence via `REPLICATION_DIVERGED` / `divergedColumns` for Role D retention.
4. Throwing means "not propagated". B keeps the source commit and retains the staged/logged outbox entry for Role D replay.
5. While C's module still reports `status: 'provisional'`, B skips the call (and skips `stagePendingInTx`) and returns `replication: { status: 'pending' }`.

> **Implemented (`src/replication/index.js`, integrated in `src/transactions/index.js`).** Meets all five points on both local Compose and CCS Cloud (`b1ad49b`). See [REPLICATION_DESIGN.md](REPLICATION_DESIGN.md).

### 4.3 Hooks for Role D (recovery & transactional outbox)

Role B integrates directly with Role D's durable `RecoveryLog` outbox (`src/transactions/index.js` + `src/recovery/index.js`) around source commit and post-commit propagation:

1. **Pre-commit transactional outbox staging (`stagePendingInTx`):** When active replication is wired (`canStageInTx()`), `stagePendingInTx(conn, { op, id, before, after, assignedColumns?, sourceNode, targetNode, reason: 'in_flight' })` inserts a `pending` `RecoveryLog` row **inside the same InnoDB transaction on `route.writeNode` before `COMMIT`**. If outbox staging fails, the `Orders` mutation rolls back atomically so no committed write lacks recovery visibility; if the instance crashes between commit and post-commit propagation, `in_flight` stays `pending` for replay.
2. **Post-commit outbox resolution (`settleStagedPending` / `updateStagedReason`):** Holding the global locks right after source commit, B checks `hasPendingFor(targetNode, orderId, { exclude: staged })`. If no prior backlog exists (`!mustQueueBehind`), B invokes `replicateMutation`:
   - On clean propagation without failover (`!tx.failover && replication.status !== 'failed'`), `settleStagedPending(staged)` deletes the `in_flight` row (`settled: true`). If `settleStagedPending` fails, the row remains `pending` (`recovery: { ...staged, settled: false }`) rather than hiding an unsettled outbox state.
   - If queued behind older pending entries (`queued_behind_pending`), failover occurred (`fragment_unreachable_failover`), replication diverged (`replication_diverged`), degraded mode failed to reach central (`central_unreachable_degraded`), or propagation failed (`replication_failed`), `updateStagedReason(staged, finalReason)` retains and labels the staged entry in place without creating duplicates.
3. **Fallback & lock-safe replay:** `recordIfMissed({ mutation, failover, replication, reason? })` logs missed writes when in-tx staging is inactive (`provisional` mode). Replay calls `withGlobalLocks([rr:order:<id>], fn, { requireCentral: true })` so catch-up serializes with degraded writers and never runs while Node 1 is down.

### 4.4 HTTP additions — `src/http/errors.js`

- Add status **409** with codes `CONFLICT` and `LOCK_TIMEOUT`.
- `ER_DUP_ENTRY` → 409.
- Connectivity errors stay at 503.
- Existing `UNCERTAIN_COMMIT` and `ROLLBACK_FAILED` outcomes are kept as they are.

---

## 5. Isolation levels

### 5.1 Configuration

- `TX_ISOLATION_LEVEL` in `.env.app` / systemd environment (`READ COMMITTED` active on all three CCS Cloud VMs at `b1ad49b`), validated by `normalizeIsolationLevel`.
- Used identically by Role B write transactions and Role A/C read transactions.

### 5.2 Expected behavior in Case 2 (one writer, concurrent readers)

| Level | Reader on the **same copy** as the uncommitted write | Reader on the **other copy** |
|---|---|---|
| READ UNCOMMITTED | **Dirty read:** sees the uncommitted value | Old value until C replicates (replication lag) |
| READ COMMITTED | Old value before commit, new value after (**non-repeatable read**) | Old value until replicated |
| REPEATABLE READ | Same snapshot for both reads (old value) | Old value until replicated |
| SERIALIZABLE | Plain `SELECT` becomes `FOR SHARE` and **blocks** until the writer commits | Old value, or blocks if C's apply is in progress |

Writers are already serialized by the global lock at every level. The isolation level therefore mostly changes what **readers** observe and how long they wait.

### 5.3 Selection rule

A level is **consistent** when, across all 36 runs:

- no committed result exposes a dirty read;
- no update is lost;
- both copies match after replication.

Among the consistent levels, pick the one with the **highest mean committed transactions/s** in the benchmark (§6.5), which is run several times per level (`--repeat`).

Consistent candidates whose mean throughput falls within one combined standard deviation of that best mean trigger the **one-SD tie-breaking heuristic** (a heuristic preference rule, not a statistical equivalence proof). Within that one-SD heuristic band, select the level that **blocks the least**: the mean per run of reader blocked time plus replication held back. Throughput alone hides this cost: in Case 2, `SERIALIZABLE` readers wait for the writer and their shared locks delay replication. Any remaining selection inside the heuristic band goes to the higher mean throughput.

**Historical preliminary local baseline (Compose development runs, `summary_local.md` — superseded by graded CCS Cloud selection):** `READ COMMITTED` (`1,896 ± 40` tx/s), `REPEATABLE READ` (`1,852 ± 37`), and `SERIALIZABLE` (`1,838 ± 31`) had blocking `0`, `0`, and `1,112 ms`.

**Final Graded CCS Cloud Selection ([`summary_cloud.md`](../validation/concurrency/summary_cloud.md), [`ISSUE24_ISOLATION_AND_READINESS_REPORT.md`](../validation/cloud/issue24/ISSUE24_ISOLATION_AND_READINESS_REPORT.md)):**

Across `236` primary cross-node SQL trials (`Cases 1–3`), `32` cross-node 5-field Case 3 retests (`24` both-committed pairs + `8` expected `P5` `NOT_FOUND` rejections; `8` same-node `P3` controls tracked separately), `68` live HTTP trials (`20` Case 1 + `24` Case 2 + `24` Case 3 [`17` both-committed + `7` expected rejections]), `20` rotated `30 s` benchmarks (`8 workers × 20 fixtures`, `437,673` ops), and `14` verified cloud recovery records:

| Level | Cases 1–3 Consistency Gate | Confirmed tx/s (`mean ± sd`) | Accepted / DB-OK Reads (Excl.) | Blocking / Run | Outcome |
|---|---|---:|---:|---:|---|
| `READ UNCOMMITTED` | Fails (`10/10` same-copy dirty reads) | `714.5 ± 51.4` | `74,381 / 76,808 (2,427)` | `0 ms` | Rejected (inconsistent) |
| **`READ COMMITTED`** | **Pass** (`0` dirty reads; `10/10` NRR) | **`728.4 ± 48.7`** | **`76,789 / 76,837 (48)`** | **`0 ms`** | **Selected** |
| `REPEATABLE READ` | Pass (`40` intra-tx older-replica reads) | `727.7 ± 55.7` | `76,498 / 76,547 (49)` | `0 ms` | Within 1-SD heuristic band (`< RC` mean, stale snapshot pinning) |
| `SERIALIZABLE` | Pass (`10/10` writer-copy reader blocks) | `719.7 ± 51.3` | `75,504 / 76,620 (1,116)` | `1,107 ms` | Highest blocking (`1,007 ms` max repl holdback) |

**Selection rationale & caveats:**
- **`READ COMMITTED`** is retained across all three CCS Cloud VMs (`TX_ISOLATION_LEVEL=READ COMMITTED`): it prevents dirty reads, avoids intra-transaction snapshot pinning across single-statement REST calls (`40` older-replica reads under `REPEATABLE READ`), avoids shared-lock blocking against concurrent writers/replication (`1,107 ms` mean blocking and `1,116` excluded pre-commit reads under `SERIALIZABLE`), and has full cloud recovery compatibility (`14/14` passing `FR-1..FR-4` records).
- **Non-equivalence caveat:** One-standard-deviation overlap (`728.4 ± 48.7` vs `727.7 ± 55.7` tx/s) is only a tie-breaking heuristic under this 8-worker workload, not a formal statistical equivalence proof or universal dominance claim; cross-site write serialization is provided by global `GET_LOCK` (`rr:*`) plus post-commit Role C propagation rather than InnoDB isolation alone.

The rule is implemented in `selectIsolationLevel` (`scripts/concurrency/report.js`), combined with cross-node coverage (`assessCrossNodeCoverage`) and cloud recovery verification (`assessRecoveryReadiness`) in `scripts/concurrency/summary.js`, and unit-tested in `tests/concurrency.report.test.js`.

---

## 6. Concurrency experiments (Case 2 is Role B's 12 runs; the harness covers all 3 cases)

### 6.1 Matrix — 4 levels × 3 placements

| Run | Writer (T1) | Reader(s) | What it shows |
|---|---|---|---|
| P1 | Node 1 | Fragment | Cross-copy read during a Node 1 write (replication lag in the Node 1 → fragment direction) |
| P2 | Fragment (Node 2/3) | Node 1 | Cross-copy read during a fragment write (replication lag in the fragment → Node 1 direction) |
| P3 | Node 1 | Node 1 **and** fragment at the same time | Same-copy isolation effects and cross-copy lag in one schedule |

Each placement runs at READ UNCOMMITTED, READ COMMITTED, REPEATABLE READ and SERIALIZABLE, giving **12 runs**.

### 6.2 Deterministic schedule (every run)

```text
T1 (writer): lock → BEGIN → UPDATE row  ── pause (afterWrite hook) ──→ COMMIT → replicate → unlock
Tr (reader):                 BEGIN → read#1 (during pause)  …  read#2 (after T1 commit + replication) → COMMIT
```

Promise barriers enforce this exact interleaving, so a rerun produces the same schedule.

### 6.3 Recorded per run

- Isolation level and placement
- Values seen by each read, before and after the writer commits
- Anomaly flags: dirty read, non-repeatable read
- Reader block time
- Writer `lockWaitMs` and `txMs`
- Retries, deadlocks and lock timeouts
- Final row on each copy, and whether the copies match
- Total elapsed time

### 6.4 Shared harness (Cases 1–3)

- **Location and command:** `scripts/concurrency/`, run with `npm run test:concurrency -- --case <1|2|3> --level <all|RU|RC|RR|SER> --target <local|cloud>`.
- **Targets:**
  - Local Docker Compose is the default.
  - Cloud requires `--allow-remote`, and the harness refuses to run when `NODE_ENV=production`.
- **Fixture rows only:**
  - Fixture rows carry `orderNumber` prefix `MCO2-TEST-` and are created above the current max id.
  - They are deleted in `finally`.
  - `scripts/verify-nodes.ps1` must still pass afterwards.
- **Case definitions:** Case 1 (A) and Case 3 (C) ship with default placements in `cases.js`, and A and C can adjust them.
- **Output:** `validation/concurrency/case<N>_<target>.{json,md}`. All cases use identical columns, so the 36-run comparison table is a simple merge.
- **Replication during runs:**
  - All local Compose (`5347fec+`) and CCS Cloud runs (`#20–#22`) use Role C's active `src/replication` module directly (confirmed in every report's "Replication during this run: **Role C replication module**" header). The minimal stand-in (`scripts/concurrency/replicator.js`) remains only as an offline test utility fallback.
- **Benchmark flags:** `--bench [--duration <s>] [--workers <n>] [--hot-rows <n>]`. The defaults are 8 workers and 20 orders. `--hot-rows 1` makes every worker contend for one order.
- **Historical preliminary local Case 2 results:** [`validation/concurrency/case2_local.md`](../validation/concurrency/case2_local.md). Local Compose runs are preliminary development baselines only; final readiness and isolation selection use the graded CCS Cloud runs.

### 6.5 Throughput benchmark (per level)

- K workers run a mixed read/write workload against fixture rows for D seconds.
- Proposed values: K = 8, D = 30 s, 70% reads and 30% writes.
- Reported metrics: committed tx/s, p50/p95 latency, retries, lock timeouts, anomalies observed, and a final cross-copy consistency check.

The final runs are recorded on the **deployed CCS Cloud system**, as the spec requires. Local runs are only for development.

#### Historical preliminary local connection-pressure measurement (Compose baseline)

Setup: READ COMMITTED, `DB_POOL_LIMIT=10`, 10 s per cell, 70/30 read/write. Each cell shows tx/s and errors.

| Workers | Before, 20 orders | After, 20 orders | Before, 1 hot order | After, 1 hot order |
|---:|---:|---:|---:|---:|
| 4 | 1,479 / 0 | 1,517 / 0 | 862 / 0 | 821 / 0 |
| 8 | 2,033 / 0 | 1,969 / 0 | 837 / 0 | 815 / 0 |
| 16 | **102 / 6** | 2,006 / 0 | **6.4 / 17 (`LOCK_TIMEOUT`), p95 5 s** | 775 / 0 |
| 32 | (not run) | 1,925 / 0 | (not run) | 787 / 0 |

**Before the fix**, the pool deadlocked once writers outnumbered the connections. An intermediate version without the session cap also hung outright at 32 workers. In that version, every lock holder needed a second Node 1 connection to replicate its fragment write, and the pool had none left.

**After the fix**, throughput stays flat up to 32 workers and no runs fail. Higher concurrency costs latency (p95 grows), not correctness.

---

### 6.6 Control group: Case 3 without the coordinator

**Why it's needed.** With the coordinator, Case 3 looks the same at every isolation level: the global lock serializes writers, so no update is lost. That is correct, but it says nothing about the isolation levels themselves. So `--baseline` reruns the same writer pairs as **plain local transactions with no global lock**:
- each writer reads the order;
- writer 1 adds 1 and writer 2 adds 10 to the value it read;
- the only correct result is therefore +11 on every written copy.

**Historical preliminary local result (5 trials per cell; full table in [`case3_local.md`](../validation/concurrency/case3_local.md)):**

| Writers | RU / RC / RR | SERIALIZABLE | With the coordinator (all levels) |
|---|---|---|---|
| Same copy | Lost update (only +10 kept) | No lost update; one writer aborted (`ER_LOCK_DEADLOCK`) | Serialized, no lost update |
| Different copies | Lost update, and the copies diverge (+1 on one, +10 on the other) | **Still a lost update, and still diverged** | Serialized, no lost update, copies match |

**What this shows:**
- **On one copy, only SERIALIZABLE prevents the lost update**, and it does so by aborting a transaction.
- **Across copies, no isolation level helps.** Each MySQL instance enforces isolation only for its own data. That is the reason for the global lock: it provides global write serialization across sites under coordinated writes, whatever the local isolation level.

### 6.7 Repetitions and reporting

- **Repetitions.** `--repeat <n>` runs every placement × level *n* times and repeats the benchmark *n* times per level. The historical preliminary local baseline used *n* = 5; graded CCS Cloud Case 3 runs used *n* = 3 (`case3_cloud.json`) + `n = 1` five-field retest (`case3_cloud_retest.json`), and graded Case 2 benchmarks used `n = 5` rotated rounds (`case2_cloud.json`).
- **What the reports show:** anomaly rates as *k/n* and timings as mean ± sample sd. Raw per-trial data stays in the JSON files.
- **Combined summary.** `npm run test:concurrency:summary -- --target cloud` merges the three cases into [`summary_cloud.md`](../validation/concurrency/summary_cloud.md), checking cross-node coverage, cloud recovery audit readiness, and the one-SD tie-breaking heuristic.

### 6.8 Rubric mapping (Role B)

| Criterion | Evidence |
|---|---|
| Global concurrency control: algorithm | §3 (strict 2PL with Node 1 as lock manager, write-node rules, global ID and `orderNumber` uniqueness, retry and failure semantics), §4 (contracts with C and D, including `stagePendingInTx` + post-commit settlement), `src/transactions/index.js`, and coordinator unit tests. Measured: Case 3 shows no lost update and matching copies at every level, and the connection-pressure fix is in §6.5. |
| Global concurrency control: simulation, "each of the 3 cases" | Graded CCS Cloud runs in `case1_cloud.md`, `case2_cloud.md`, `case3_cloud.md`, `case3_cloud_retest.md`, and `summary_cloud.md` (with historical preliminary local Compose baselines preserved in `case*_local.md` and `summary_local.md`). Method: deterministic schedules (§6.2), cross-node placements × 4 levels, and the one-SD tie-breaking heuristic (§5.3). |
| Sound testing of isolation levels | Case 2 shows the textbook anomaly at each level (dirty read under RU, non-repeatable read under RC, intra-tx older-replica snapshot reads under RR, blocking under SER). The Case 3 control group shows lost updates under RU/RC/RR, a deadlock abort under SER, and failure of every local level alone across copies. |
| CCS Cloud evidence completed | All graded CCS Cloud experiments completed (`#19–#24` via `b1ad49b`): `case1_cloud.md` (`20/20` cross-node + `40` same-node controls; `15/15` primary P1..P3 matrix), `case2_cloud.md` (`120/120` cross-node SQL + `20` rotated `30 s` benchmarks), `case3_cloud.md` (`72` both-committed cross-node pairs + `24` expected `NOT_FOUND` rejections + `24` same-node controls + `72` uncoordinated baselines) + `case3_cloud_retest.md` (`24` both-committed cross-node pairs + `8` expected `NOT_FOUND` rejections + `8` same-node controls), `68` cross-app HTTP trials (`20` Case 1 + `24` Case 2 + `24` Case 3 [`17` both-committed + `7` expected rejections]), `14/14` verified cloud recovery records (`FR-1..FR-4`), and consolidated [`summary_cloud.md`](../validation/concurrency/summary_cloud.md). |

---

## 7. UI scope (operations console)

The Orders page follows `DESIGN.md`:

- **New Order** form.
- **Edit** and **Delete** in the order detail panel. Delete asks for confirmation. These replace the current "require distributed write coordination" note.
- After each write, the live status region shows the write node, the replication status, and the existing uncertain-commit guidance.
- **New messages** for `CONFLICT` and `LOCK_TIMEOUT` in `public/js/api.mjs`.
- **Dependency:** Edit pre-fills from A's `GET /api/orders/:id`.

---

## 8. Open questions for the team

1. **C:** Do you agree to the write-local model with two-way replication and the `replicateMutation` contract in §4.2, especially the requirement to be idempotent and to run under B's lock? **Resolved: yes, implemented as specified ([REPLICATION_DESIGN.md](REPLICATION_DESIGN.md)).**
2. **D:** When Node 1 is down, the lock manager and the ID allocator are unavailable. Options:
   - **(a)** Reject creates and writes that change `orderNumber`, but allow updates and deletes on fragments using a fallback lock on the fragment.
   - **(b)** Reject all writes until Node 1 recovers.

   **Resolved: (a), implemented as the lock set in §3.8.** Option (b) would make FR-1/FR-2 impossible to exercise.
3. **A:** Will your read and search paths use `TX_ISOLATION_LEVEL` and `withTransactionOnManager`, so the isolation comparison covers the real read code? **Resolved: yes, the read router (`src/access`) does both.**
4. **All:** Is the pool size sufficient? This is resolved in code. Each write holds one Node 1 connection, plus a second one briefly while replicating a fragment write. Waiting writers queue in memory, and lock sessions are capped at `DB_POOL_LIMIT / 2`, so writers can no longer exhaust the pool. A larger `DB_POOL_LIMIT` now raises the ceiling on concurrent writes rather than preventing deadlock (§3.6).

---

## 9. Implementation stages (after this design is approved)

| Stage | Deliverable | Main files |
|---|---|---|
| 1 | Coordinator, write service, wiring, 409 mapping, `TX_ISOLATION_LEVEL` | `src/transactions/index.js`, `src/orders/index.js`, `src/routes/index.js`, `src/http/errors.js`, `src/config/env.js` |
| 2 | Unit and HTTP tests (offline) | `tests/transactions.unit.test.js`, `tests/http.test.js` |
| 3 | Add/edit/delete UI | `public/js/api.mjs`, `public/js/orders.mjs`, `public/index.html` |
| 4 | Shared concurrency harness, Case 2 runs, throughput benchmark | `scripts/concurrency/*`, `validation/concurrency/*`, `package.json` |
| 5 | Report §3 draft, README, GenAI usage entry | `docs/`, `README.md`, `docs/GENAI_USAGE.md` |

Files that stay unchanged: `sql/01_schema.sql`, `datasets/*`, and the replication and recovery internals.

---

## 10. References

- P. A. Bernstein, V. Hadzilacos, and N. Goodman. 1987. *Concurrency Control and Recovery in Database Systems*. Addison-Wesley. (Two-phase locking, strict 2PL.)
- M. T. Özsu and P. Valduriez. 2020. *Principles of Distributed Database Systems* (4th ed.). Springer. (Centralized / primary-site lock managers, replica control.)
- Oracle. *MySQL 8.0 Reference Manual*: §15.7.2.1 "Transaction Isolation Levels", §15.7.1 "InnoDB Locking", §14.14 "Locking Functions" (`GET_LOCK`, `RELEASE_LOCK`).
