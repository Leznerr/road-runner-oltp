'use strict';

const { performance } = require('node:perf_hooks');
const { getRecordPlacement } = require('../../src/db');
const { createFixture, takeFixture, readCopies, copiesConverged } = require('./fixtures');

/**
 * Deterministic concurrency schedules for the three MCO2 cases.
 *   Case 1 (Role A): concurrent reads of the same order.
 *   Case 2 (Role B): one writer and concurrent readers of the same order.
 *   Case 3 (Role C): concurrent writers to the same order.
 * Node roles are symbolic: 'central', 'fragment' (the copy that holds the row),
 * and 'other' (the fragment node that does not hold it).
 */

const BLOCK_THRESHOLD_MS = 300;
const REPLICATION_WAIT_MS = 1000;
const WRITER_HOLD_MS = 300;

const LEVELS = Object.freeze({
  RU: 'READ UNCOMMITTED',
  RC: 'READ COMMITTED',
  RR: 'REPEATABLE READ',
  SER: 'SERIALIZABLE',
});

const PLACEMENTS = Object.freeze({
  1: [
    { id: 'P1', label: 'central + fragment readers', readers: ['central', 'fragment'] },
    { id: 'P2', label: 'two fragment readers', readers: ['fragment', 'fragment'] },
    { id: 'P3', label: 'two central readers', readers: ['central', 'central'] },
  ],
  2: [
    { id: 'P1', label: 'write on central, read on fragment', writer: 'central', readers: ['fragment'] },
    { id: 'P2', label: 'write on fragment, read on central', writer: 'fragment', readers: ['central'] },
    { id: 'P3', label: 'write on central, read on central + fragment', writer: 'central', readers: ['central', 'fragment'] },
  ],
  3: [
    { id: 'P1', label: 'writers served by central and fragment', writers: ['central', 'fragment'] },
    { id: 'P2', label: 'writers served by fragment and other fragment', writers: ['fragment', 'other'] },
    { id: 'P3', label: 'two writers served by fragment', writers: ['fragment', 'fragment'] },
    { id: 'P4', label: 'update on fragment, then delete on central', writers: ['fragment', 'central'], ops: ['update', 'delete'] },
    { id: 'P5', label: 'delete on fragment, then update on central', writers: ['fragment', 'central'], ops: ['delete', 'update'] },
  ],
});

function elapsedMs(startedAt) {
  return Math.round((performance.now() - startedAt) * 100) / 100;
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function resolveNode(role, placement) {
  if (role === 'central') return 'central';
  if (role === 'fragment') return placement.fragmentNode;
  return placement.fragmentNode === 'odd' ? 'even' : 'odd';
}

/** Opens a pinned connection with an explicit isolation level and confirms DB session state. */
async function openReader(poolManager, nodeKey, level) {
  const conn = await poolManager.acquireConnection(nodeKey);
  try {
    await conn.query(`SET SESSION TRANSACTION ISOLATION LEVEL ${level}`);
    await conn.beginTransaction();
    const [[isoRow]] = await conn.query('SELECT @@transaction_isolation AS level');
    const confirmedLevel = String(isoRow && isoRow.level ? isoRow.level : '').replace(/-/g, ' ');
    if (confirmedLevel !== level) {
      throw new Error(`Expected session isolation ${level} on ${nodeKey}, got ${confirmedLevel}`);
    }
    return { nodeKey, conn, confirmedLevel };
  } catch (err) {
    conn.destroy();
    throw err;
  }
}

async function closeReader(reader) {
  try {
    await reader.conn.commit();
    await reader.conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    reader.conn.release();
  } catch {
    reader.conn.destroy();
  }
}

async function timedRead(reader, id) {
  const startedAt = performance.now();
  const [rows] = await reader.conn.execute('SELECT deliveryRiderId FROM Orders WHERE id = ?', [id]);
  return { value: rows[0] ? Number(rows[0].deliveryRiderId) : null, ms: elapsedMs(startedAt) };
}

/** Starts a read and records whether it has finished yet. */
function trackedRead(reader, id) {
  const state = { done: false };
  const promise = timedRead(reader, id).then((r) => {
    state.done = true;
    return r;
  });
  return { state, promise };
}

/** Case 1: concurrent transactions read the same order from different nodes. */
async function runConcurrentReadsCase(ctx, level, placementSpec) {
  const startedAt = performance.now();
  const row = await createFixture(ctx.coordinator, `${ctx.runTag}-c1-${ctx.next()}`);
  const placement = getRecordPlacement(row.id);
  const readers = await Promise.all(
    placementSpec.readers.map((role) => openReader(ctx.poolManager, resolveNode(role, placement), level))
  );
  try {
    const reads = await Promise.all(readers.map((r) => timedRead(r, row.id)));
    const values = reads.map((r) => r.value);
    return {
      case: 1,
      level,
      placement: placementSpec.id,
      placementLabel: placementSpec.label,
      crossNode: new Set(readers.map((r) => r.nodeKey)).size > 1,
      orderId: row.id,
      readers: readers.map((r, i) => ({
        node: r.nodeKey,
        confirmedIsolation: r.confirmedLevel,
        value: values[i],
        readMs: reads[i].ms,
      })),
      consistent: values.every((v) => v === row.deliveryRiderId),
      converged: copiesConverged(await readCopies(ctx.poolManager, placement)),
      totalMs: elapsedMs(startedAt),
    };
  } finally {
    await Promise.all(readers.map(closeReader));
  }
}

/**
 * Case 2: one transaction updates an order while concurrent transactions read it.
 * The writer pauses before COMMIT so each reader's first read happens while the
 * write is uncommitted; the second read happens after commit + replication.
 */
async function runReadsDuringWriteCase(ctx, level, placementSpec) {
  const startedAt = performance.now();
  const row = await createFixture(ctx.coordinator, `${ctx.runTag}-c2-${ctx.next()}`);
  const placement = getRecordPlacement(row.id);
  const writerNode = resolveNode(placementSpec.writer, placement);
  const oldValue = row.deliveryRiderId;
  const newValue = oldValue + 1000;

  const readers = await Promise.all(
    placementSpec.readers.map((role) => openReader(ctx.poolManager, resolveNode(role, placement), level))
  );
  const written = deferred();
  const release = deferred();
  const committed = ctx.signals.waitFor('committed', row.id);
  const replicated = ctx.signals.waitFor('replicated', row.id);

  const writer = ctx.coordinator
    .updateOrder(row.id, { deliveryRiderId: newValue }, {
      servingNode: writerNode,
      isolationLevel: level,
      hooks: {
        afterWrite: async () => {
          written.resolve();
          await release.promise;
        },
      },
    })
    .then((value) => ({ value }), (error) => ({ error }));

  let observations;
  try {
    await written.promise;
    // Read #1 while the writer's transaction is open and uncommitted.
    const first = readers.map((r) => trackedRead(r, row.id));
    await Promise.race([Promise.all(first.map((f) => f.promise)), delay(BLOCK_THRESHOLD_MS)]);
    const blocked = first.map((f) => !f.state.done);
    release.resolve();
    const read1 = await Promise.all(first.map((f) => f.promise));

    // Read #2 after the commit has been replicated (or after a bounded wait if
    // the reader's own shared lock is holding the replication apply back).
    const committedAt = (await committed).at;
    const replicatedInTime = await Promise.race([
      replicated.then(() => true),
      delay(REPLICATION_WAIT_MS).then(() => false),
    ]);
    const read2 = await Promise.all(readers.map((r) => timedRead(r, row.id)));
    observations = { blocked, read1, read2, replicatedInTime, committedAt };
  } finally {
    release.resolve();
    await Promise.all(readers.map(closeReader));
  }

  const outcome = await writer;
  if (outcome.error) throw outcome.error;
  const replicatedAt = (await replicated).at;
  const copies = await readCopies(ctx.poolManager, placement);
  const { meta } = outcome.value;

  return {
    case: 2,
    level,
    placement: placementSpec.id,
    placementLabel: placementSpec.label,
    crossNode: readers.some((r) => r.nodeKey !== meta.writeNode),
    orderId: row.id,
    writer: {
      node: meta.writeNode,
      oldValue,
      newValue,
      lockWaitMs: meta.lockWaitMs,
      txMs: meta.txMs,
      attempts: meta.attempts,
    },
    readers: readers.map((r, i) => {
      const read1 = observations.read1[i];
      const read2 = observations.read2[i];
      const blocked = observations.blocked[i];
      return {
        node: r.nodeKey,
        confirmedIsolation: r.confirmedLevel,
        sameCopyAsWriter: r.nodeKey === meta.writeNode,
        read1: read1.value,
        read2: read2.value,
        blocked,
        blockedMs: blocked ? read1.ms : 0,
        dirtyRead: !blocked && read1.value === newValue,
        nonRepeatableRead: read1.value !== read2.value,
        sawCommittedValue: read2.value === newValue,
      };
    }),
    replicationBlockedMs: observations.replicatedInTime
      ? 0
      : Math.round(replicatedAt - observations.committedAt),
    converged: copiesConverged(copies) && copies.central.deliveryRiderId === newValue,
    totalMs: elapsedMs(startedAt),
  };
}

/**
 * Case 3: two transactions served by different nodes write the same order.
 * W1 holds its transaction open so W2 must wait on the global lock. A placement
 * may pair an update with a delete (`ops`); the default is two updates.
 */
function expectedCase3(ops, initial, values) {
  if (ops[0] === 'update' && ops[1] === 'update') {
    return {
      exists: true,
      deliveryRiderId: values[1],
      outcomes: ['committed', 'committed'],
      text: `both commit in order; both copies hold deliveryRiderId ${values[1]}`,
    };
  }
  if (ops[0] === 'update') {
    return {
      exists: false,
      outcomes: ['committed', 'committed'],
      text: `both commit in order; the delete sees ${values[0]}; the row is gone from both copies`,
    };
  }
  return {
    exists: false,
    outcomes: ['committed', 'rejected'],
    text: 'the delete commits; the update is rejected with NOT_FOUND; the row is gone from both copies',
  };
}

function checkCopies(copies, expected) {
  return Object.values(copies).every((row) =>
    expected.exists ? row !== null && Number(row.deliveryRiderId) === expected.deliveryRiderId : row === null
  );
}

function writeCall(ctx, op, id, value, opts) {
  return op === 'delete'
    ? ctx.coordinator.deleteOrder(id, opts)
    : ctx.coordinator.updateOrder(id, { deliveryRiderId: value }, opts);
}

function describeWriter(spec, settled, op, value, placement) {
  const r = settled.ok ? settled.value : null;
  return {
    op,
    servedBy: resolveNode(spec, placement),
    writeNode: r ? r.meta.writeNode : null,
    outcome: settled.ok ? 'committed' : settled.code === 'NOT_FOUND' ? 'rejected' : 'failed',
    code: settled.ok ? null : settled.code,
    replication: r ? r.replication.status : null,
    replicatedTo: r ? r.replication.targetNode || null : null,
    value: op === 'delete' ? null : value,
    sawBefore: r ? Number((r.before || r.deleted).deliveryRiderId) : null,
    lockWaitMs: r ? r.meta.lockWaitMs : null,
    attempts: r ? r.meta.attempts : null,
    error: settled.ok ? null : settled.message || null,
  };
}

function fixtureFor(ctx, parity, prefix) {
  return takeFixture(ctx.coordinator, (ctx.spares ||= {}), parity, () => `${ctx.runTag}-${prefix}-${ctx.next()}`);
}

/** The isolation level MySQL accepted for the transaction that just wrote, read from the probe. */
function confirmedIsolation(ctx, writeNode, id) {
  const write = ctx.probe ? ctx.probe.lastWrite(writeNode, id) : null;
  return write ? { level: write.isolationLevel, threadId: write.threadId } : null;
}

async function runConcurrentWritesCase(ctx, level, placementSpec, parity = null) {
  const row = await fixtureFor(ctx, parity, 'c3');
  const startedAt = performance.now();
  const startedAtIso = new Date().toISOString();
  const placement = getRecordPlacement(row.id);
  const ops = placementSpec.ops || ['update', 'update'];
  const values = [row.deliveryRiderId + 1000, row.deliveryRiderId + 2000];
  const initialCopies = await readCopies(ctx.poolManager, placement);
  const written = deferred();
  const commitOrder = [];
  const isolation = [null, null];
  const commits = ctx.signals.collectCommits ? ctx.signals.collectCommits(row.id) : { commits: [], stop: () => {} };

  const timed = (index, promise) => {
    const startedMs = elapsedMs(startedAt);
    const startedIso = new Date().toISOString();
    return settle(promise).then((r) => {
      if (index === 0) written.resolve();
      commitOrder.push(`W${index + 1}`);
      return { ...r, startedMs, endedMs: elapsedMs(startedAt), startedAt: startedIso, endedAt: new Date().toISOString() };
    });
  };
  const first = timed(
    0,
    writeCall(ctx, ops[0], row.id, values[0], {
      servingNode: resolveNode(placementSpec.writers[0], placement),
      isolationLevel: level,
      hooks: {
        afterWrite: async ({ writeNode }) => {
          isolation[0] = confirmedIsolation(ctx, writeNode, row.id);
          written.resolve();
          await delay(WRITER_HOLD_MS);
        },
      },
    })
  );
  await written.promise;
  const second = timed(
    1,
    writeCall(ctx, ops[1], row.id, values[1], {
      servingNode: resolveNode(placementSpec.writers[1], placement),
      isolationLevel: level,
      hooks: {
        afterWrite: async ({ writeNode }) => {
          isolation[1] = confirmedIsolation(ctx, writeNode, row.id);
        },
      },
    })
  );

  const settled = await Promise.all([first, second]);
  commits.stop();
  const writers = settled.map((r, i) => ({
    ...describeWriter(placementSpec.writers[i], r, ops[i], values[i], placement),
    confirmedIsolation: isolation[i] ? isolation[i].level : null,
    threadId: isolation[i] ? isolation[i].threadId : null,
    startedMs: r.startedMs,
    endedMs: r.endedMs,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
  }));
  const overlapped = writers[0].startedMs < writers[1].endedMs && writers[1].startedMs < writers[0].endedMs;
  const copies = await readCopies(ctx.poolManager, placement);
  const otherFragment = placement.fragmentNode === 'odd' ? 'even' : 'odd';
  const [otherRows] = await ctx.poolManager.execute(otherFragment, 'SELECT id FROM Orders WHERE id = ?', [row.id]);
  const placedCorrectly = otherRows.length === 0;
  const expected = expectedCase3(ops, row, values);
  const finalCopies = Object.fromEntries(
    Object.entries(copies).map(([node, r]) => [node, r ? Number(r.deliveryRiderId) : null])
  );

  // W2 must observe W1's committed effect: its value, or the row already deleted.
  const serialized =
    ops[0] === 'delete' ? writers[1].code === 'NOT_FOUND' : writers[1].outcome === 'committed' && writers[1].sawBefore === values[0];
  const outcomesAsExpected = writers.every((w, i) => w.outcome === expected.outcomes[i]);
  const replicationApplied = writers.every((w) => w.outcome !== 'committed' || w.replication === 'applied');
  // An acknowledged change missing from the final state, or a deleted row that came back.
  const lostUpdate = expected.exists
    ? Object.values(finalCopies).some((v) => v !== null && v !== expected.deliveryRiderId) ||
      (writers[1].outcome === 'committed' && finalCopies.central !== values[1])
    : Object.values(finalCopies).some((v) => v !== null);
  const correctCopies = checkCopies(copies, expected);

  const isolationConfirmed = writers.every((w) => w.outcome !== 'committed' || w.confirmedIsolation === level);

  return {
    case: 3,
    level,
    placement: placementSpec.id,
    placementLabel: placementSpec.label,
    fragment: placement.fragmentNode,
    startedAt: startedAtIso,
    crossNode: new Set(writers.map((w) => w.servedBy)).size > 1,
    overlapped,
    placedCorrectly,
    isolationConfirmed,
    globalCommits: commits.commits,
    orderId: row.id,
    ops,
    initial: {
      deliveryRiderId: row.deliveryRiderId,
      copies: Object.fromEntries(
        Object.entries(initialCopies).map(([node, r]) => [node, r ? Number(r.deliveryRiderId) : null])
      ),
    },
    writers,
    commitOrder,
    expected: { exists: expected.exists, deliveryRiderId: expected.deliveryRiderId ?? null, text: expected.text },
    finalCopies,
    serialized,
    lostUpdate,
    copiesEqual: copiesConverged(copies),
    converged: correctCopies,
    outcomesAsExpected,
    replicationApplied,
    pass:
      serialized && !lostUpdate && correctCopies && placedCorrectly && outcomesAsExpected && replicationApplied &&
      isolationConfirmed,
    totalMs: elapsedMs(startedAt),
  };
}

const INCREMENTS = Object.freeze([1, 10]);

/** Resolves to { ok, value } or { ok: false, code } without throwing. */
function settle(promise) {
  return promise.then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, code: (err && err.code) || 'UNKNOWN', message: err && err.message })
  );
}

/**
 * Case 3 BASELINE (control group): the same two writers, but as plain local
 * transactions with no global lock, i.e. what each node would do on its own.
 * Writer 1 adds 1 and writer 2 adds 10 to the deliveryRiderId it read, so the
 * only correct serial outcome is +11 on every copy that was written.
 *   - Same copy: the classic lost-update test for the isolation level
 *     (RU/RC/RR keep only one increment; SERIALIZABLE deadlocks and aborts one).
 *   - Different copies: no lock ever conflicts, so both commit, each copy keeps
 *     only its own increment and the copies diverge; local isolation levels
 *     cannot see across sites.
 */
async function runUncoordinatedWritesCase(ctx, level, placementSpec, parity = null) {
  const row = await fixtureFor(ctx, parity, 'c3b');
  const startedAt = performance.now();
  const startedAtIso = new Date().toISOString();
  const placement = getRecordPlacement(row.id);
  const writeNodes = placementSpec.writers.map((role) => {
    const served = resolveNode(role, placement);
    return placement.nodes.includes(served) ? served : 'central';
  });
  const sameCopy = writeNodes[0] === writeNodes[1];
  const writers = await Promise.all(writeNodes.map((node) => openReader(ctx.poolManager, node, level)));
  const update = (writer, value) =>
    writer.conn.execute('UPDATE Orders SET deliveryRiderId = ? WHERE id = ?', [value, row.id]);

  let outcomes;
  try {
    for (const writer of writers) {
      await writer.conn.query('SET SESSION innodb_lock_wait_timeout = 3');
    }
    const [read1, read2] = [await timedRead(writers[0], row.id), await timedRead(writers[1], row.id)];

    const first = settle(update(writers[0], read1.value + INCREMENTS[0]));
    await Promise.race([first, delay(BLOCK_THRESHOLD_MS)]);
    const second = settle(update(writers[1], read2.value + INCREMENTS[1]));

    const firstResult = await first;
    if (firstResult.ok) await writers[0].conn.commit();
    else await writers[0].conn.rollback();
    const secondResult = await second;
    if (secondResult.ok) await writers[1].conn.commit();
    else await writers[1].conn.rollback();

    outcomes = [firstResult, secondResult].map((r, i) => ({
      node: writeNodes[i],
      read: i === 0 ? read1.value : read2.value,
      committed: r.ok,
      code: r.ok ? null : r.code,
    }));
  } finally {
    await Promise.all(
      writers.map(async (writer) => {
        try {
          await writer.conn.rollback();
          await writer.conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          writer.conn.release();
        } catch {
          writer.conn.destroy();
        }
      })
    );
  }

  const copies = await readCopies(ctx.poolManager, placement);
  const committed = outcomes.filter((o) => o.committed).length;
  const expected = row.deliveryRiderId + INCREMENTS[0] + INCREMENTS[1];
  const writtenValues = [...new Set(writeNodes)].map((node) => copies[node].deliveryRiderId);
  return {
    case: 3,
    mode: 'uncoordinated',
    level,
    placement: placementSpec.id,
    placementLabel: placementSpec.label,
    fragment: placement.fragmentNode,
    startedAt: startedAtIso,
    orderId: row.id,
    sameCopy,
    writers: outcomes,
    original: row.deliveryRiderId,
    expected,
    finalValues: Object.fromEntries(Object.entries(copies).map(([node, r]) => [node, r.deliveryRiderId])),
    // Both writers were told they committed, yet a written copy lacks one increment.
    lostUpdate: committed === 2 && writtenValues.some((v) => v !== expected),
    aborted: outcomes.filter((o) => !o.committed).map((o) => o.code),
    // Only meaningful when the writers used different copies (the baseline never replicates).
    diverged: sameCopy ? null : copies[writeNodes[0]].deliveryRiderId !== copies[writeNodes[1]].deliveryRiderId,
    totalMs: elapsedMs(startedAt),
  };
}

const CASE_RUNNERS = Object.freeze({
  1: runConcurrentReadsCase,
  2: runReadsDuringWriteCase,
  3: runConcurrentWritesCase,
});

module.exports = {
  LEVELS,
  PLACEMENTS,
  CASE_RUNNERS,
  BLOCK_THRESHOLD_MS,
  REPLICATION_WAIT_MS,
  runConcurrentReadsCase,
  runReadsDuringWriteCase,
  runConcurrentWritesCase,
  runUncoordinatedWritesCase,
  expectedCase3,
  checkCopies,
  delay,
  elapsedMs,
};
