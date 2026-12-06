# Road Runner — Replication & Transparent Access Design (Role C)

> **Status:** Implemented, unit-tested, integration-tested (`25/25`), deployed on all three CCS Cloud VMs (`b1ad49b`), and cloud-validated across Case 3 (`#22`: `case3_cloud.md` [`72` both-committed cross-node pairs + `24` expected `NOT_FOUND` rejections + `24` same-node controls + `72` uncoordinated baselines], `case3_cloud_retest.md` [`24` both-committed cross-node pairs + `8` expected `NOT_FOUND` rejections + `8` same-node controls], and live multi-app HTTP [`17` both-committed cross-node pairs + `7` expected rejections = `24/24`]), recovery (`#23`), and final `READ COMMITTED` readiness (`#24` / [`summary_cloud.md`](../validation/concurrency/summary_cloud.md)). Historical preliminary local Compose runs (`case3_local.*`) remain preserved below as development baselines.
> **Owner:** Role C (Data Sync + Access).
> **Reviewers:** Role A (Servers + Basic App), Role B (Transactions + Concurrency), Role D (Failure + Recovery).
> **Feeds:** Report §3 (shared with B), together with [CONCURRENCY_DESIGN.md](CONCURRENCY_DESIGN.md).
> **AI disclosure:** This document and the code it describes were AI-generated at the Role C member's request (see [GENAI_USAGE.md](GENAI_USAGE.md)). The submitted report §3 must be written by the students.

---

## 1. Scope and rubric mapping

| MCO2 requirement | How this design covers it |
|---|---|
| Access to **all records from any node** | `GET /api/orders` and `GET /api/orders/:id` work on all three app instances. A read router picks a reachable copy, so the caller never names a database (§5). |
| **Two-way replication** between Node 1 and its fragments | `replicateMutation` propagates central → fragment and fragment → central (§3). |
| Insert, update and delete are all replicated | One apply rule per operation, every rule idempotent (§3.3). |
| Ordering, duplicates and stale events (part of the 6-pt group-authored global update and replication algorithm) | Propagation runs inside B's global per-order lock; redelivery is detected; updates are applied as a column delta (§3.6). |
| **12 write/write tests** (Role C) | Case 3 × 4 isolation levels × 5 node placements (updates and deletes), 5 trials each, plus a control group (§6). |
| **Report §3** | The algorithm, the Case 3 results and the visibility guarantees come from this document and the test output. |

Out of scope for C: global locking, write-node selection and ID allocation (B), recovery and replay of failed propagations (D), and text reports (A). This document states the **contract** C fulfils for B (§4.2) and the hooks it leaves for D (§4.4).

---

## 2. System facts this design relies on

- Three MySQL 8.0 InnoDB nodes.
  - **Node 1 (`central`)** holds all rows.
  - **Node 2 (`odd`)** holds rows with `id % 2 = 1`.
  - **Node 3 (`even`)** holds rows with `id % 2 = 0`.
- Each row therefore exists on exactly **two copies**: Node 1 and its parity fragment (`getRecordPlacement(id)` in `src/db/topology.js`). This is **partial replication**: the fragments are not replicas of each other.
- **Coordinated multi-writer.** Any copy that holds a row can be the one that commits a write to it (B's `resolveWriteNode`). A fragment really does commit writes, and those writes must flow fragment → Node 1. This is not single-primary replication with read-only replicas.
- B's coordinator serializes all writers to an order with one global lock on Node 1 (`GET_LOCK('rr:order:<id>')`), held until the write is committed **and** propagated.
- Every app instance has pools to all three databases (`src/db/pools.js`), so any instance can write the other copy directly.
- `withTransactionOnManager(poolManager, nodeKey, isolationLevel, fn)` in `src/db/transactions.js` provides a transaction-scoped isolation level, a pinned connection and a confirmed rollback. C builds on this helper for both replication and reads.

---

## 3. Replication algorithm

### 3.1 Summary

**Eager propagation of row images, applied inside the writer's global critical section.**

- B's coordinator commits the write on the write node `W` and keeps the row's `before` and `after` images.
- Still holding the global lock, it calls `replicateMutation`.
- Replication opens a local `READ COMMITTED` transaction on the **other copy** and applies the change there idempotently.
- Only after that does B release the lock and answer the client.

Why this design:

- **Both copies see writes in the same order.** Commit and propagation happen under the same per-order lock, so a second writer cannot commit until the first one has propagated. There is no window in which the copies receive two writes in different orders.
- **No conflicting versions in a multi-writer setup.** Writers on different nodes never commit concurrently to the same order, so replication never has to resolve two competing updates.
- **Replication cannot deadlock against the writer.** The global lock is a user-level lock (`GET_LOCK`), not a row lock, so replication can still lock and write the Node 1 row while B holds it. Replication itself never takes `rr:*` locks.
- **Replay is safe.** Every apply rule is idempotent, so recovery (D) can resend a logged change any number of times.

### 3.2 Target selection — `resolveTargetNode(id, sourceNode)`

| Source copy (`W`) | Row parity | Target copy (`T`) | Direction |
|---|---|---|---|
| `central` | odd | `odd` | central → fragment |
| `central` | even | `even` | central → fragment |
| `odd` | odd | `central` | fragment → central |
| `even` | even | `central` | fragment → central |
| `odd` / `even` | the other parity | — | rejected: `REPLICATION_WRONG_FRAGMENT` |

The last row enforces fragment membership: an odd order can never be propagated from, or to, the even fragment.

Combined with B's write-node rules, each kind of write uses this direction:

| Write served by | Row parity | Commits on | Replicated to | Direction |
|---|---|---|---|---|
| central | odd / even | central | odd / even | central → fragment |
| odd | odd | odd | central | fragment → central |
| even | even | even | central | fragment → central |
| odd | even (not held) | central | even | central → fragment |
| any | create, or `orderNumber` change | central | the parity fragment | central → fragment |
| fragment, but the fragment is down | — | central (failover) | fragment: fails, so recovery (D) catches it up | central → fragment |

### 3.3 Apply rules on the target copy

All rules run in one local transaction on the target. Except for delete, they start with `SELECT … FOR UPDATE` on the row, so the check and the write are atomic.

| Operation | Target state | Action | Result |
|---|---|---|---|
| delete | row present | `DELETE` by id | `deleted` |
| delete | row missing | nothing | `already-applied` |
| insert | row missing | `INSERT` the full `after` image | `inserted` |
| update | row missing | nothing; the row was deleted, and ids are never reused (#31), so it must not come back | throws `REPLICATION_TARGET_MISSING` (reported `failed`) |
| insert | row present | set every column that differs from `after` | `updated`, or `already-applied` if none differ |
| update | row present | set only the columns **this write changed** that still differ on the target | `updated`, or `already-applied` if none differ |

**Why a column delta rather than the whole row.** An update copies only the columns that changed between `before` and `after`. Columns the write did not touch keep whatever the target already has. This matters when the **source copy is stale**:

- Example: the odd fragment was down, so an edit of order 7's `userId` failed over to Node 1, and the fragment missed it.
- The fragment comes back, and a user edits order 7's `deliveryRiderId` through Node 2.
- The fragment's `after` image still carries the **old** `userId`. Copying the whole row would roll Node 1's newer `userId` back. That is a lost update.
- With the delta, only `deliveryRiderId` is copied. Node 1 keeps the newer `userId`, and the result reports `divergedColumns: ['userId']` so recovery (D) can bring the fragment up to date.

An insert carries a freshly allocated id (Node 1 is the id authority), so its full image is authoritative.

### 3.4 Update / delete flow

```mermaid
sequenceDiagram
    autonumber
    participant App as App on node N
    participant L as Node 1 (lock manager)
    participant W as Write copy (W)
    participant C as Replication (Role C)
    participant T as Other copy (T)

    App->>L: GET_LOCK('rr:order:<id>', 5)
    App->>W: BEGIN, SELECT … FOR UPDATE, UPDATE, COMMIT
    App->>C: replicateMutation({op, id, before, after, sourceNode: W})
    C->>C: T = resolveTargetNode(id, W)
    C->>T: BEGIN (READ COMMITTED), SELECT … FOR UPDATE
    C->>T: apply delta / insert / delete (or skip if already applied)
    C->>T: COMMIT
    C-->>App: { status: 'applied', targetNode: T, action }
    App->>L: RELEASE_LOCK('rr:order:<id>')
    App-->>App: 200 { order, meta, replication }
```

### 3.5 Pseudocode

```text
function replicateMutation({op, id, before, after, sourceNode, committedAt}):
    validate op ∈ {insert, update, delete}, sourceNode, id
    require after (insert, update) and before (update), each matching id
    T := resolveTargetNode(id, sourceNode)          -- throws REPLICATION_WRONG_FRAGMENT

    try:
        result := transaction(T, READ COMMITTED, conn ->
            SET SESSION innodb_lock_wait_timeout = LOCK_TIMEOUT_S
            if op = delete:
                n := DELETE FROM Orders WHERE id = ?
                return n > 0 ? deleted : already-applied

            row := SELECT … WHERE id = ? FOR UPDATE
            if row is null:
                if op = update: throw REPLICATION_TARGET_MISSING   -- never resurrect a deleted order
                INSERT after                         -- T missed the insert: repair with the full image
                return inserted

            owned   := (op = insert) ? all columns : { c | before[c] ≠ after[c] }
            pending := { c ∈ owned | row[c] ≠ after[c] }
            if pending ≠ ∅: UPDATE Orders SET pending = after values WHERE id = ?
            diverged := { c | merged row[c] ≠ after[c] }   -- reported, never overwritten
            return pending ≠ ∅ ? updated : already-applied)

        log {op, id, sourceNode, T, applied, action, columns, durationMs}
        return {status: 'applied', targetNode: T, action, columns, divergedColumns}
    catch e:
        log {op, id, sourceNode, T, failed, code}
        throw sanitized e                           -- B keeps the commit and reports 'failed'
```

### 3.6 Ordering, duplicates and stale events

| Hazard | What prevents it |
|---|---|
| Two writers to one order propagate in different orders on the two copies | Commit **and** propagation happen inside the same global per-order lock (§3.1). |
| A writer commits on the other copy between a commit and its propagation | Same lock: the window does not exist. |
| A mutation is delivered twice (retry, or recovery replay) | Every rule is idempotent: an identical row, a delta whose values are already present (`already-applied`), or a delete of a missing row. Nothing is written twice. |
| A stale source rolls back a newer value on the target | Column-delta update (§3.3). |
| A replication loop (the target propagates the change back) | The apply runs directly on the target database, not through the coordinator, so it is never re-propagated. |
| Replication deadlocks against the writer's own lock | Replication never calls `GET_LOCK`; the global lock is not a row lock. |

### 3.7 Failure semantics

| Situation | Outcome | Response |
|---|---|---|
| Change applied to the other copy | Both copies hold the write | `replication: { status: 'applied', targetNode, action }` |
| Change already present on the other copy | Nothing written | `applied`, `action: 'already-applied'` |
| Stale source on an update | Only this write's columns applied; newer target values kept | `applied`, with `divergedColumns` in the event log |
| Other copy unreachable, or lock-wait timeout on it | Source commit stands; copies differ until D replays the change | `replication: { status: 'failed', code }` |
| Invalid mutation or wrong fragment | Nothing written on the target | `failed`, code `REPLICATION_INVALID` / `REPLICATION_WRONG_FRAGMENT` |

| Update of a row the other copy no longer has | Nothing written; the order is not brought back | `failed`, code `REPLICATION_TARGET_MISSING` |

Replication never reports `applied` for a change it did not apply. This is **not** atomic commitment (no 2PC): for the time between a source commit and a failed propagation, the copies differ. §5.3 states exactly what readers can see.

### 3.8 Catch-up rules shared with recovery (Issue #15)

Live replication runs under the global lock, so the two copies cannot both change an order while they can reach each other. They can when Node 1 is down: a fragment keeps accepting writes in degraded mode while it may still owe Node 1 earlier changes. Recovery replay (Role D) then reconciles both directions with these rules, agreed between #15 and #16:

| Situation after an outage | Rule | Result on both copies |
|---|---|---|
| Each copy changed **different** fields | Replay applies only the fields a change assigned (`assignedColumns`, falling back to the fields that differ between `before` and `after`) | Both changes kept |
| Both copies changed the **same** field | The later change wins, by the outbox `created_at` time. On a tie, the Node 1 change wins. | Same value; the losing entry is marked `skipped_stale` and reported, never counted as applied |
| A user set a field to the value the stale copy already had | `assignedColumns` records the assignment even though `before` = `after`, so it still competes as a change | The later assignment kept |
| An update reaches a copy that no longer has the row | Nothing is written: an update never re-inserts a row (ids are never reused, #31) | Row stays deleted |
| A missed write names a copy that does not hold the order | `logMissedWrite` rejects it | Nothing logged |

A field is applied when the target still holds the entry's `before` value, or a value written by an older change from the other copy. Otherwise the target holds a value replay cannot place in time, and it is kept. Replay reads the other direction's logged updates for the order (in any status) inside the global lock, so both directions reach the same decision whichever is replayed first. If that outbox cannot be read, replay stops for the target and retries on the next run, so it never decides without the evidence.

`assignedColumns` is stored inside the existing `after_json` value, so no schema change is needed on the DML-only cloud peers.

Concurrent replay treats a fetched batch as candidates, not permission to apply: each record's exact status is rechecked under the shared per-order locks, and settlement occurs before release. A settled candidate is reported `already_handled`, not applied again. A mixed conflict returns `partially_applied` with applied, already-matching, superseded and unresolved columns; the existing `skipped_stale` enum stores a `PARTIAL_REPLAY:` note in `last_error`, and recovery status exposes a separate `partially_applied` count. A partial result is not a full apply. Note the distinction between **source-side transactional outbox staging** (an `in_flight` `RecoveryLog` row is inserted inside the local source `Orders` transaction so a staging failure rolls back the `Orders` write and avoids unlogged committed gaps) and **target-side replay settlement** (remote target apply and source-outbox settlement occur in separate operations — failed settlement stops the batch and leaves the `pending` entry safely idempotently retryable). Unexplained non-assigned `divergedColumns` reported by live `replicateMutation` are treated as `REPLICATION_DIVERGED` failures unless explained by pending recovery targeting `sourceNode`, keeping the `RecoveryLog` divergence record durable across restarts and instances so freshness reports `unverified` instead of `current`. These rules do not establish general two-phase atomic commit or general exactly-once recovery after arbitrary failures.

---

## 4. Interfaces and contracts

### 4.1 Replication manager (Role C) — `src/replication/index.js`

```js
createReplicationManager({ config, poolManager }) → {
  status: 'active',
  replicateMutation(mutation)   → { status: 'applied', targetNode, action, columns, divergedColumns }
  recentEvents(limit = 50)      → newest-first log of this instance's attempts (last 200 kept)
}
// exported helpers: resolveTargetNode, changedColumns, applyMutation, ReplicationError
// action ∈ 'inserted' | 'updated' | 'deleted' | 'already-applied'
```

### 4.2 Contract with Role B (CONCURRENCY_DESIGN §4.2)

| B's requirement | How C meets it |
|---|---|
| Runs while B holds the global lock; must not call `GET_LOCK` on `rr:*` | No `GET_LOCK` anywhere in the module; only local row locks on the target. |
| Target is the other copy (`central` ↔ parity fragment) | `resolveTargetNode` (§3.2). |
| Apply is idempotent | Every rule (§3.3); redelivery returns `already-applied`. |
| Throwing means "not propagated" | Every failure throws a sanitized error; B reports `replication: { status: 'failed', code }`. |
| `status: 'provisional'` makes B skip the call | The module now reports `status: 'active'`. |

One change was made to B's file: the coordinator now passes `action` through in `replication`, alongside `status` and `targetNode` (`src/transactions/index.js`, `REPLICATION_ACTIONS`).

### 4.3 Read router (Role C) — `src/access/index.js`

```js
createReadRouter({ config, poolManager }) → {
  isolationLevel,                    // TX_ISOLATION_LEVEL
  getOrder(id)      → { order | null, source }
  listOrders(query) → { orders, source: 'central' | 'fragments', missing }
}
// exported helpers: isUnreachable, buildFilter, compareRows
```

`src/orders/index.js` takes an optional `readRouter` and delegates `listOrders` and `getOrderById` to it (`404` when no reachable copy has the order).

### 4.4 Hooks for Role D (recovery)

- A failed propagation leaves the full `{ op, id, before, after, sourceNode }` payload with B's response, ready for D's missed-write log.
- Replaying that payload through `replicateMutation` is safe at any time (§3.6).
- `divergedColumns` names the columns where the source copy is behind the target and needs catching up.

### 4.5 HTTP additions

| Route | Change |
|---|---|
| `GET /api/orders` | Returns the bare array of rows. Headers: `X-Read-Source`, `X-Read-Missing` (when a fragment is down), `Cache-Control: no-store`. |
| `GET /api/orders/:id` | Returns the bare row, or `404`. Same headers. |
| `GET /api/replication/events` | New. Returns `{ nodeId, events }`: the last 50 propagations this instance attempted. |
| All copies unreachable | `503 DB_UNAVAILABLE`. |

---

## 5. Transparent access and visibility

### 5.1 Read routing

| Read | Normal operation | Node 1 unreachable |
|---|---|---|
| `GET /api/orders/:id` | Node 1 | The row's parity fragment |
| `GET /api/orders` (search, sort, page) | Node 1 | Same query on **both** fragments, merged in the requested order and paged |
| Node 1 **and** one fragment unreachable | — | The reachable fragment's rows, with `X-Read-Missing` naming the missing one. A lookup of an id on the missing fragment fails with `503`. |

- **Why Node 1 first.** Node 1 is the only copy that receives every acknowledged write: creates, `orderNumber` changes and fragment failovers all commit there.
- **Why the merge is exact.** The fragments are disjoint and their union is Node 1. Each fragment runs the same `ORDER BY` (with `id` as tiebreak) and `LIMIT offset + limit`; the merged list is sorted the same way and sliced. The result equals Node 1's page (verified for every sort column, §6.6).
- **Only connectivity failures trigger a fallback** (`isUnreachable`: connection errors, timeouts, pool closed or exhausted). Any other error is returned as is, so a bug is never hidden by quietly switching copies.
- Which copy answered is reported in `X-Read-Source`; the JSON body does not change with the copy.
- **Freshness.** After each read the router asks recovery whether the copy that answered still has pending missed writes or unresolved recovery conflicts, and reports `X-Read-Freshness`: `current` (every outbox was checked, none is pending, and no unresolved recovery conflict remains), `catching-up` (at least one pending entry targets that copy), or `unverified` (an outbox could not be read — including Node 1's while it is down — or a recovery conflict with unresolved fields / conflicting insert / unannotated `skipped_stale` remains). A failed check or unresolved conflict is never reported as `current`.
- **Console warnings.** The order list and order detail show a warning instead of the normal success line when `X-Read-Missing` is set ("Incomplete results", naming the missing odd/even orders), when the copy is `catching-up`, when the answer came from the fragments, or when freshness is `unverified`. A partial list is never labelled "Showing all orders".

### 5.2 Isolation level for reads

Each read is a short transaction at `TX_ISOLATION_LEVEL` via `withTransactionOnManager`, so the isolation comparison in Cases 1 and 2 covers the real read code. This resolves CONCURRENCY_DESIGN §8 Q3.

### 5.3 What a reader sees

| Situation | What a reader sees |
|---|---|
| After a write returned `applied` | Both copies hold the write. Any read from any node returns it. |
| During a write, before it returns | Depends on the isolation level and the copy read (measured in Case 2). At `READ COMMITTED` and above, no uncommitted value is visible. The other copy shows the old value until propagation commits. |
| A write returned `failed` | Node 1 reads (the default) are current whenever the write committed on Node 1. A fragment-committed write that failed to reach Node 1 is visible only on that fragment until recovery replays it. |
| Node 1 down | Reads come from the fragments. They may lag for any write that failed over to Node 1 earlier and has not yet been caught up. |
| Node 1 back up, replay not finished | Node 1 answers reads but may miss fragment-committed writes. `X-Read-Freshness: catching-up` and the console warns until recovery applies them. |

Supported limits: freshness is checked per copy, not per row, so one pending entry marks the whole result as `catching-up`. The check runs after the read, so a write logged between the two can be missed for that one response. During a Node 1 outage the fragments' backlog lives on Node 1, so fragment reads are always `unverified`.

Under healthy coordination, Node 1 `GET_LOCK` (`rr:*`) together with post-commit Role C propagation provides **global write serialization** with zero lost updates across copies: concurrent acknowledged mutations to the same order follow one serial write order and both copies converge cleanly before lock release. However, this does **not** establish strict cross-site one-copy serializability for interleaved reads: because propagation commits after the source transaction rather than inside an atomic two-phase commit, a concurrent read hitting the peer copy during that post-commit propagation window can briefly observe the prior committed state (temporary replication lag — measured at `1,925` `replicaLagReads` in the `30 s` `READ COMMITTED` cloud benchmark). Single-statement read visibility follows `TX_ISOLATION_LEVEL` (`READ COMMITTED` prevents dirty reads), and outbox-backed freshness metadata (`X-Read-Freshness`) warns whenever pending or unverified recovery state remains.

---

## 6. Concurrency experiments (Case 3 is Role C's 12 runs)

### 6.1 Matrix — 4 levels × 3 placements

| Run | Writer 1 served by | Writer 2 served by | What it shows |
|---|---|---|---|
| P1 | Node 1 | The row's fragment | Both directions in one schedule: central ⇒ fragment and fragment ⇒ central |
| P2 | The row's fragment | The other fragment | A fragment write (fragment ⇒ central) and a non-owning fragment write that fails over to central (central ⇒ fragment) |
| P3 | The row's fragment | The row's fragment | Two fragment writes, both fragment ⇒ central |
| P4 | Update via the row's fragment | Delete via Node 1 | An update and a delete in both directions; the delete must see the update and remove both copies |
| P5 | Delete via the row's fragment | Update via Node 1 | The delete wins; the update must be rejected with `NOT_FOUND` and must not bring the row back |

Each placement runs at READ UNCOMMITTED, READ COMMITTED, REPEATABLE READ and SERIALIZABLE. P1–P3 give the required **12 runs**; P4–P5 add 8 more so deletes are covered. Every run is repeated 5 times.

### 6.2 Deterministic schedule (every run)

```text
W1: lock → BEGIN → UPDATE row ── pause 300 ms (afterWrite hook) ──→ COMMIT → replicate → unlock
W2:                 (started during W1's pause) lock … waits … → BEGIN → UPDATE → COMMIT → replicate → unlock
```

Promise barriers start W2 inside W1's pause, so the two transactions always overlap.

**Expected outcome:** W2 waits for W1's global lock, then sees W1's effect (serialized):

| Ops | W1 | W2 | Final state on **both** copies |
|---|---|---|---|
| update, update | committed | committed, sees W1's value | W2's value |
| update, delete | committed | committed, deletes the row holding W1's value | row absent |
| delete, update | committed | rejected `NOT_FOUND` | row absent |

A run passes only if it is serialized, no acknowledged change is lost, both copies hold the **expected** final state (two equal but wrong rows, or missing rows, fail), each writer's commit/rollback outcome is the expected one, and every committed write was propagated.

### 6.3 Recorded per run

- Isolation level, placement and trial
- Initial value on each copy
- For each writer: operation, serving node, write node, outcome (committed, rejected or failed, with code), replication status and target, value it saw
- Commit order
- Expected and actual final state on each copy
- Serialized, lost update, copies correct, pass/fail, W2's global lock wait

Besides the results table, the harness writes one **test record** per trial in the prescribed software-testing format (Test ID, case/level, run, nodes and initial data, procedure, input, expected output, actual output, pass/fail, remarks/evidence): `validation/concurrency/case3_<target>_records.{md,csv}`.

### 6.4 Historical preliminary local results (development baseline)

- **Command:** `npm run test:concurrency -- --case 3 --level all --repeat 5 --baseline`
- **Run:** 2026-12-03, three local Docker nodes (MySQL 8.0.46), 5 trials per cell: `80` cross-node trials (`60` both-committed cross-node writer pairs across `P1`, `P2`, `P4` + `20` expected `NOT_FOUND` update-after-delete rejections across `P5`) plus `20` same-node controls (`P3`, separate table), all `100/100` passing ([`case3_local_records.md`](../validation/concurrency/case3_local_records.md)). The report header confirms "Replication during this run: **Role C replication module**".
- **Full results:** [`validation/concurrency/case3_local.md`](../validation/concurrency/case3_local.md). These are historical preliminary development runs only; graded validation comes from the CCS Cloud runs (§6.7).

Each cell is **serialized · lost update · copies correct**; every cell also passed 5/5. "→" is the copy the write committed on; "⇒" is where Role C propagated it. Note that `P5` pairs consist of one committed delete followed by one expected `NOT_FOUND` rejection (`central`), rather than two cross-node commits.

| Placement | Writers (served by → wrote ⇒ replicated to) | RU | RC | RR | SER |
|---|---|---|---|---|---|
| P1 | central → central ⇒ odd; odd → odd ⇒ central | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 |
| P2 | odd → odd ⇒ central; even → central ⇒ odd | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 |
| P3 | odd → odd ⇒ central (both) | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 |
| P4 | update: odd → odd ⇒ central; delete: central → central ⇒ odd | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 |
| P5 | delete: odd → odd ⇒ central; update: central → `NOT_FOUND` | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 | 5/5 · 0/5 · 5/5 |

W2 waited 319–330 ms (mean per cell) on the global lock: W1's 300 ms hold plus its commit and propagation.

**Readings:**

- **Both directions run concurrently in the same schedule.** In P1 and P2, one writer's change goes central ⇒ fragment and the other's goes fragment ⇒ central, and the copies match in every trial.
- **The isolation level makes no difference to Case 3 write serialization.** Writers are ordered by the global lock before local isolation applies, so across all four levels the historical preliminary local run passed all `60/60` both-committed cross-node writer pairs (`P1`, `P2`, `P4`), all `20/20` expected `NOT_FOUND` update-after-delete rejections (`P5`), and all `20/20` same-node controls (`P3`) with `0` lost updates and matching copies.
- **Historical preliminary replication microbenchmark (laptop Compose):** A back-to-back A/B run (READ COMMITTED, 8 workers, 8 s, 3 interleaved rounds) measured `754–890` tx/s with the old stand-in replicator and `753–905` tx/s with Role C, with `0` errors and `0` divergent rows in both (~±30% laptop variance). Graded throughput evaluation uses the rotated 30 s CCS Cloud Case 2 benchmarks (`case2_cloud.json`).

### 6.5 Control group: Case 3 without the coordinator (historical preliminary local baseline)

`--baseline` reruns the update/update writer pairs (P1–P3) as plain local transactions with no global lock and no replication. Writer 1 adds 1 and writer 2 adds 10 to the value it read, so the only correct result is +11.

| Writers | RU / RC / RR | SERIALIZABLE | With the coordinator and replication (all levels) |
|---|---|---|---|
| Same copy (P3) | Lost update (only +10 kept), 5/5 | No lost update; one writer aborted (`ER_LOCK_DEADLOCK`), 5/5 | Serialized, no lost update |
| Different copies (P1, P2) | Lost update, and the copies diverge (+1 on one, +10 on the other), 5/5 | **Still a lost update, and still diverged**, 5/5 | Serialized, no lost update, copies match |

Local isolation cannot see the other site. Correctness across copies comes from the global lock plus eager propagation, not from the isolation level.

### 6.6 Integration checks

[`tests/replication.integration.test.js`](../tests/replication.integration.test.js) runs against the three Docker nodes through the real coordinator, using only `MCO2-TEST-REPL-` rows:

- **Both directions and all three operations:** insert central → fragment; update fragment → central; update central → fragment; delete served by the non-owning fragment (central → fragment). The two copies are compared row for row after each step.
- **Redelivery** of the same update returns `already-applied` and writes nothing.
- **Stale source:** a fragment replaying an older row image changes only its own column, and Node 1 keeps its newer `userId`.
- **Transparent search:** for every sort column in both directions, the page from Node 1 equals the page merged from the two fragments, including with a date filter.

[`tests/replication.unit.test.js`](../tests/replication.unit.test.js) covers the same rules on an in-memory cluster, plus target selection, fragment-membership rejection, failure logging and read fallback.

### 6.7 Rubric mapping (Role C)

| Criterion | Evidence |
|---|---|
| Two-way replication: algorithm | §3 (eager propagation under the global lock, target selection, idempotent apply rules, column delta, failure semantics), §4 (contracts with B and D), `src/replication/index.js`, unit and integration tests. |
| Access to all records from any node | §5, `src/access/index.js`, the HTTP test for 503 when every copy is down, and the transparent-search integration test. |
| 12 write/write tests | Graded CCS Cloud Case 3 (`case3_cloud.md`: `72` both-committed cross-node writer pairs [`18/level`] + `24` expected `NOT_FOUND` `P5` rejections [`6/level`] + `24` same-node `P3` controls + `72` uncoordinated `--baseline` controls; `case3_cloud_retest.md`: `24` both-committed cross-node pairs + `8` expected `NOT_FOUND` rejections + `8` same-node controls) plus historical preliminary local baseline (`case3_local.md`: `60` both-committed + `20` `NOT_FOUND` rejections + `20` same-node controls, §6.4–6.5). |
| Matching central/fragment records | Every both-committed trial ends with both copies holding the exact expected serial row and every `NOT_FOUND` / delete trial ends absent from both copies and the non-owning fragment (`96/96` cross-node + `24/24` same-node in `case3_cloud.md`; `32/32` cross-node + `8/8` same-node 5-field check in `case3_cloud_retest.md`; `17` both-committed + `7` expected rejections = `24/24` live multi-app HTTP trials); `verify:cloud` reports `ALL_THREE_NODES_VERIFIED` (`20,000/10,000/10,000` byte-exact parity). |
| CCS Cloud verification | Consolidated into [`summary_cloud.md`](../validation/concurrency/summary_cloud.md) alongside `#23` recovery audit (`14/14` records, `32/32` missed writes reconciled) and final postcheck (`17/17` checks passing, [`cloud_final_postcheck.json`](../validation/cloud/issue24/cloud_final_postcheck.json)). |

---

## 7. UI scope (operations console)

The Replication page replaces the "not implemented" placeholder:

- A short **protocol** list: commit, propagate, apply safely, report.
- A **Recent propagations** table from `GET /api/replication/events`: time, change, order id, direction (source → target), result (including `already-applied` and failures with their code), columns applied, and duration.
- A **Refresh** button; the page refreshes when opened and stops when left.
- A new `replication` message in `public/js/api.mjs` for nodes that do not report replication activity.

---

## 8. Integration decisions (resolved)

1. **D (Outbox & replay):** Implemented via MySQL `RecoveryLog` transactional outbox staging (`in_flight` inserted atomically inside the source transaction, settled post-commit or retained for ordered idempotent replay through `replicateMutation`), closed under `#16` and hardened in PR `#44` (`5347fec`).
2. **D (`divergedColumns`):** Unexplained non-assigned `divergedColumns` from `replicateMutation` trigger `REPLICATION_DIVERGED` handling and durable `RecoveryLog` divergence retention (`skipped_stale` conflict rules), preventing stale replays from overwriting newer target data while reporting `X-Read-Freshness: unverified` until resolved (`#17` / PR `#44`).
3. **A (Read metadata):** Read routes return bare rows and expose `X-Read-Source`, `X-Read-Missing`, and `X-Read-Freshness` headers consumed by `public/js/orders.mjs` for incomplete/stale UI warnings (`#17`).
4. **B (`action` pass-through):** `src/transactions/index.js` passes `action` (`inserted` / `updated` / `deleted` / `already-applied`) and `divergedColumns` through from Role C.

---

## 9. Implementation

| Deliverable | Main files |
|---|---|
| Replication module, events route, coordinator pass-through | `src/replication/index.js`, `src/routes/replication.js`, `src/routes/index.js`, `src/transactions/index.js` |
| Read router and read endpoints | `src/access/index.js`, `src/orders/index.js`, `src/routes/orders.js` |
| Tests | `tests/replication.unit.test.js`, `tests/replication.integration.test.js`, `tests/http.test.js`, `package.json` |
| Replication page | `public/index.html`, `public/js/replication.mjs`, `public/js/app.mjs`, `public/js/api.mjs` |
| Case 3 report column and local results | `scripts/concurrency/cases.js`, `scripts/concurrency/report.js`, `validation/concurrency/case3_local.*` |

Files that stay unchanged: `sql/01_schema.sql`, `datasets/*`, and the recovery internals.

---

## 10. Limitations

- **Cross-VM network latency & in-flight propagation window (observed on CCS Cloud):** Over remote CCS Cloud TLS links (`server0 ↔ server1 ↔ server2`), lock acquisition and Role C post-commit propagation span real network RTTs (unlike loopback Docker runs). Under the `30 s` `READ COMMITTED` cloud benchmark (`8 workers`, `case2_cloud.json`), `1,925` reads hit the peer replica inside the brief post-commit propagation lag window before replication completed (`replicaLagReads`), confirming why `confirmedConsistentTps` distinguishes committed visibility from pre-signal (`48`) or lag observations while durable `in_flight` outbox staging ensures `X-Read-Freshness` never falsely reports `current`.
- **No atomic commitment.** A source commit followed by a failed propagation leaves the copies different until recovery (D) replays the change. 2PC would avoid that window, but a down participant would then block writes, and the project favours availability.
- **The replication log is in memory.** The Replication page shows the last 200 propagations of one app instance, and the log resets on restart. Durable missed-write tracking is Role D's responsibility.
- **Node 1 is a single point of coordination.** Without it there is no global lock, so writes return `503` (CONCURRENCY_DESIGN §8 Q2). Reads keep working from the fragments.
- **Same-field conflicts keep one value.** If both copies changed the same field during an outage, the later change wins (§3.8) and the earlier value is only kept in the outbox entry marked `skipped_stale`.
- **"Later" comes from each node's clock.** Outbox `created_at` is set by the node that logged the change. If the VMs' clocks disagree by more than the gap between two conflicting changes, the earlier change could win; both copies still end up equal.
- **Fallback sorting of `orderNumber`** uses a JavaScript collator that approximates MySQL's `utf8mb4_0900_ai_ci`. It matched Node 1 on the seeded data, but exotic Unicode could order differently.

---

## 11. References

- M. T. Özsu and P. Valduriez. 2020. *Principles of Distributed Database Systems* (4th ed.). Springer. (Eager vs. lazy and partial replication; primary-site locking.)
- J. Gray, P. Helland, P. O'Neil, and D. Shasha. 1996. The Dangers of Replication and a Solution. In *Proc. ACM SIGMOD*, 173–182. (Eager vs. lazy replication, update-anywhere conflicts.)
- P. A. Bernstein, V. Hadzilacos, and N. Goodman. 1987. *Concurrency Control and Recovery in Database Systems*. Addison-Wesley. (Replicated-data concurrency control theory.)
- M. Kleppmann. 2017. *Designing Data-Intensive Applications*. O'Reilly. Ch. 5 (multi-leader replication, idempotent writes, conflict handling).
- Oracle. *MySQL 8.0 Reference Manual*: §15.7.2.1 "Transaction Isolation Levels", §15.7.2.4 "Locking Reads", §14.14 "Locking Functions".
