'use strict';

const { performance } = require('node:perf_hooks');
const { getRecordPlacement } = require('../../src/db');
const { createFixture, readCopies, copiesConverged } = require('./fixtures');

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
async function openReader(poolManager, nodeKey, level, refMs = null) {
  const conn = await poolManager.acquireConnection(nodeKey);
  try {
    const txOpenedAt = new Date().toISOString();
    await conn.query(`SET SESSION TRANSACTION ISOLATION LEVEL ${level}`);
    await conn.beginTransaction();
    const txStartedRelMs = refMs !== null ? elapsedMs(refMs) : null;
    const [[isoRow]] = await conn.query(
      'SELECT @@transaction_isolation AS level, DATABASE() AS dbName, CONNECTION_ID() AS connectionId'
    );
    const confirmedLevel = String(isoRow && isoRow.level ? isoRow.level : '').replace(/-/g, ' ');
    if (confirmedLevel !== level) {
      throw new Error(`Expected session isolation ${level} on ${nodeKey}, got ${confirmedLevel}`);
    }
    return {
      nodeKey,
      conn,
      confirmedLevel,
      dbName: isoRow && isoRow.dbName ? isoRow.dbName : null,
      connectionId: isoRow && isoRow.connectionId ? Number(isoRow.connectionId) : null,
      txOpenedAt,
      txStartedRelMs,
    };
  } catch (err) {
    conn.destroy();
    throw err;
  }
}

async function closeReader(reader, refMsOrOpts = null) {
  const opts = refMsOrOpts && typeof refMsOrOpts === 'object' ? refMsOrOpts : {};
  const refMs = typeof refMsOrOpts === 'number' ? refMsOrOpts : opts.refMs;
  const txEndedRelMs = typeof refMs === 'number' ? elapsedMs(refMs) : null;
  const rollback = Boolean(opts.rollback);
  try {
    if (rollback) {
      await reader.conn.rollback();
    } else {
      await reader.conn.commit();
    }
    await reader.conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    reader.conn.release();
    return { txEndedRelMs, committed: !rollback, rolledBack: rollback, commitError: null };
  } catch (err) {
    reader.conn.destroy();
    return {
      txEndedRelMs,
      committed: false,
      rolledBack: rollback,
      commitError: (err && (err.code || err.message)) || 'CLOSE_FAILED',
    };
  }
}

async function timedRead(reader, id) {
  const startedAt = performance.now();
  const [rows] = await reader.conn.execute('SELECT deliveryRiderId FROM Orders WHERE id = ?', [id]);
  return { value: rows[0] ? Number(rows[0].deliveryRiderId) : null, ms: elapsedMs(startedAt) };
}

async function timedFullRead(reader, id, refMs) {
  const readStartedRelMs = elapsedMs(refMs);
  const startedAt = performance.now();
  const [rows] = await reader.conn.execute(
    'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
    [id]
  );
  const readEndedRelMs = elapsedMs(refMs);
  const raw = rows[0];
  const row = raw
    ? {
        id: Number(raw.id),
        orderNumber: raw.orderNumber,
        userId: Number(raw.userId),
        deliveryDate: raw.deliveryDate,
        deliveryRiderId: Number(raw.deliveryRiderId),
      }
    : null;
  return {
    row,
    value: row ? row.deliveryRiderId : null,
    ms: elapsedMs(startedAt),
    readStartedRelMs,
    readEndedRelMs,
  };
}

function sameOrderRow(a, b) {
  return (
    Boolean(a && b) &&
    Number(a.id) === Number(b.id) &&
    a.orderNumber === b.orderNumber &&
    Number(a.userId) === Number(b.userId) &&
    a.deliveryDate === b.deliveryDate &&
    Number(a.deliveryRiderId) === Number(b.deliveryRiderId)
  );
}

function measureTxOverlap(windows) {
  if (!Array.isArray(windows) || windows.length < 2) {
    return { maxStartRelMs: null, minEndRelMs: null, overlapWindowMs: 0, overlapped: false };
  }
  if (windows.some((w) => typeof w.startRelMs !== 'number' || typeof w.endRelMs !== 'number')) {
    return { maxStartRelMs: null, minEndRelMs: null, overlapWindowMs: 0, overlapped: false };
  }
  const maxStartRelMs = Math.round(Math.max(...windows.map((w) => w.startRelMs)) * 100) / 100;
  const minEndRelMs = Math.round(Math.min(...windows.map((w) => w.endRelMs)) * 100) / 100;
  const overlapWindowMs = Math.round((minEndRelMs - maxStartRelMs) * 100) / 100;
  return {
    maxStartRelMs,
    minEndRelMs,
    overlapWindowMs,
    overlapped: maxStartRelMs < minEndRelMs,
  };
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
  const trialStartedAt = new Date().toISOString();
  const startedAt = performance.now();
  const targetNodes = placementSpec.readers.map((role) =>
    role === 'central' ? 'central' : null
  );
  let row = null;
  let expected = null;
  let placement = null;
  let resolvedNodes = targetNodes;
  let readers = [];
  let reads = [];
  let closeResults = [];
  let error = null;

  try {
    row = await createFixture(ctx.coordinator, `${ctx.runTag}-c1-${ctx.next()}`);
    expected = {
      id: row.id,
      orderNumber: row.orderNumber,
      userId: row.userId,
      deliveryDate: row.deliveryDate,
      deliveryRiderId: row.deliveryRiderId,
    };
    placement = getRecordPlacement(row.id);
    resolvedNodes = placementSpec.readers.map((role) => resolveNode(role, placement));

    const settledReaders = await Promise.allSettled(
      resolvedNodes.map((nodeKey) => openReader(ctx.poolManager, nodeKey, level, startedAt))
    );
    readers = settledReaders.filter((s) => s.status === 'fulfilled').map((s) => s.value);
    const rejectedReader = settledReaders.find((s) => s.status === 'rejected');
    if (rejectedReader) {
      const err = rejectedReader.reason;
      error = (err && (err.code || err.message)) || 'CASE1_ACQUIRE_ERROR';
    } else {
      reads = await Promise.all(readers.map((r) => timedFullRead(r, row.id, startedAt)));
    }
  } catch (err) {
    error = (err && (err.code || err.message)) || 'CASE1_READ_ERROR';
  } finally {
    if (readers.length) {
      closeResults = await Promise.all(
        readers.map((r) => closeReader(r, { refMs: startedAt, rollback: Boolean(error) }))
      );
    }
  }

  const commitFailure = closeResults.find((c) => c && c.commitError);
  if (!error && commitFailure) {
    error = commitFailure.commitError;
  } else if (!error && readers.length > 0 && closeResults.some((c) => !c || !c.committed)) {
    error = 'CASE1_COMMIT_INCOMPLETE';
  }

  const readerRecords = readers.map((r, i) => {
    const rd = reads[i];
    const closed = closeResults[i] || {};
    const txEndedRelMs = typeof closed.txEndedRelMs === 'number' ? closed.txEndedRelMs : null;
    const matchesExpected = rd ? sameOrderRow(rd.row, expected) : false;
    return {
      node: r.nodeKey,
      dbName: r.dbName,
      connectionId: r.connectionId,
      confirmedIsolation: r.confirmedLevel,
      txOpenedAt: r.txOpenedAt,
      txStartedRelMs: r.txStartedRelMs,
      readStartedRelMs: rd ? rd.readStartedRelMs : null,
      readEndedRelMs: rd ? rd.readEndedRelMs : null,
      txEndedRelMs,
      committed: Boolean(closed.committed),
      ...(closed.commitError ? { commitError: closed.commitError } : {}),
      value: rd ? rd.value : null,
      row: rd ? rd.row : null,
      matchesExpected,
      readMs: rd ? rd.ms : null,
    };
  });

  const overlap = measureTxOverlap(
    readerRecords.map((r) => ({ startRelMs: r.txStartedRelMs, endRelMs: r.txEndedRelMs }))
  );

  let placedCorrectly = false;
  let converged = false;
  if (placement && expected) {
    try {
      const copies = await readCopies(ctx.poolManager, placement);
      const otherFragment = placement.fragmentNode === 'odd' ? 'even' : 'odd';
      const [otherRows] = await ctx.poolManager.execute(otherFragment, 'SELECT id FROM Orders WHERE id = ?', [row.id]);
      placedCorrectly = otherRows.length === 0;
      converged =
        copiesConverged(copies) && Object.values(copies).every((c) => sameOrderRow(c, expected));
    } catch (err) {
      if (!error) error = (err && (err.code || err.message)) || 'CASE1_VERIFY_ERROR';
    }
  }

  const consistent =
    !error &&
    expected !== null &&
    readerRecords.length === resolvedNodes.length &&
    readerRecords.every((r) => r.matchesExpected && r.confirmedIsolation === level && r.committed);
  const valid = Boolean(!error && consistent && converged && placedCorrectly && overlap.overlapped);

  return {
    case: 1,
    startedAt: trialStartedAt,
    endedAt: new Date().toISOString(),
    level,
    placement: placementSpec.id,
    placementLabel: placementSpec.label,
    crossNode: new Set(resolvedNodes.filter(Boolean)).size > 1,
    orderId: row ? row.id : null,
    expected,
    readers: readerRecords,
    overlapped: overlap.overlapped,
    overlapWindowMs: overlap.overlapWindowMs,
    consistent,
    converged,
    placedCorrectly,
    valid,
    ...(error ? { error } : {}),
    totalMs: elapsedMs(startedAt),
  };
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
  };
}

async function runConcurrentWritesCase(ctx, level, placementSpec) {
  const startedAt = performance.now();
  const row = await createFixture(ctx.coordinator, `${ctx.runTag}-c3-${ctx.next()}`);
  const placement = getRecordPlacement(row.id);
  const ops = placementSpec.ops || ['update', 'update'];
  const values = [row.deliveryRiderId + 1000, row.deliveryRiderId + 2000];
  const initialCopies = await readCopies(ctx.poolManager, placement);
  const written = deferred();
  const commitOrder = [];

  const w1StartedMs = elapsedMs(startedAt);
  const first = settle(
    writeCall(ctx, ops[0], row.id, values[0], {
      servingNode: resolveNode(placementSpec.writers[0], placement),
      isolationLevel: level,
      hooks: {
        afterWrite: async () => {
          written.resolve();
          await delay(WRITER_HOLD_MS);
        },
      },
    })
  ).then((r) => {
    written.resolve();
    commitOrder.push('W1');
    return { ...r, startedMs: w1StartedMs, endedMs: elapsedMs(startedAt) };
  });
  await written.promise;
  const w2StartedMs = elapsedMs(startedAt);
  const second = settle(
    writeCall(ctx, ops[1], row.id, values[1], {
      servingNode: resolveNode(placementSpec.writers[1], placement),
      isolationLevel: level,
    })
  ).then((r) => {
    commitOrder.push('W2');
    return { ...r, startedMs: w2StartedMs, endedMs: elapsedMs(startedAt) };
  });

  const settled = await Promise.all([first, second]);
  const writers = settled.map((r, i) => ({
    ...describeWriter(placementSpec.writers[i], r, ops[i], values[i], placement),
    startedMs: r.startedMs,
    endedMs: r.endedMs,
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

  return {
    case: 3,
    level,
    placement: placementSpec.id,
    placementLabel: placementSpec.label,
    crossNode: new Set(writers.map((w) => w.servedBy)).size > 1,
    overlapped,
    placedCorrectly,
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
    pass: serialized && !lostUpdate && correctCopies && placedCorrectly && outcomesAsExpected && replicationApplied,
    totalMs: elapsedMs(startedAt),
  };
}

const INCREMENTS = Object.freeze([1, 10]);

/** Resolves to { ok, value } or { ok: false, code } without throwing. */
function settle(promise) {
  return promise.then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, code: (err && err.code) || 'UNKNOWN' })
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
async function runUncoordinatedWritesCase(ctx, level, placementSpec) {
  const startedAt = performance.now();
  const row = await createFixture(ctx.coordinator, `${ctx.runTag}-c3b-${ctx.next()}`);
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
  sameOrderRow,
  measureTxOverlap,
  delay,
  elapsedMs,
};
