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
    { id: 'P1', op: 'update', label: 'update on central, read on fragment', writer: 'central', readers: ['fragment'] },
    { id: 'P2', op: 'update', label: 'update on fragment, read on central', writer: 'fragment', readers: ['central'] },
    { id: 'P3', op: 'update', label: 'update on central, read on central + fragment', writer: 'central', readers: ['central', 'fragment'] },
    { id: 'P1-DEL', op: 'delete', label: 'delete on central, read on fragment', writer: 'central', readers: ['fragment'] },
    { id: 'P2-DEL', op: 'delete', label: 'delete on fragment, read on central', writer: 'fragment', readers: ['central'] },
    { id: 'P3-DEL', op: 'delete', label: 'delete on central, read on central + fragment', writer: 'central', readers: ['central', 'fragment'] },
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
 * Bounded full-row read helper for Case 2: explicitly distinguishes 'present',
 * 'absent', 'timeout', and 'error' states without masking lock timeouts as absent rows.
 */
async function timedFullReadResult(reader, id, refMs, timeoutMs = 15000) {
  let timer = null;
  let timedOut = false;
  try {
    const res = await Promise.race([
      timedFullRead(reader, id, refMs),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const err = new Error(`Case 2 read timed out after ${timeoutMs} ms`);
          err.code = 'READ_WAIT_TIMEOUT';
          reject(err);
        }, timeoutMs);
      }),
    ]);
    return {
      ...res,
      state: res.row ? 'present' : 'absent',
      error: null,
    };
  } catch (err) {
    return {
      row: null,
      value: null,
      ms: null,
      readStartedRelMs: null,
      readEndedRelMs: elapsedMs(refMs),
      state: timedOut ? 'timeout' : 'error',
      error: (err && (err.code || err.message)) || 'READ_ERROR',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function trackedFullRead(reader, id, refMs, timeoutMs = 15000) {
  const state = { done: false };
  const promise = timedFullReadResult(reader, id, refMs, timeoutMs).then((r) => {
    state.done = true;
    return r;
  });
  return { state, promise };
}

/**
 * Case 2: one transaction updates or deletes an order while concurrent
 * transactions read it. The writer pauses before COMMIT so each reader's first
 * read happens while the write is uncommitted; the second read happens after
 * commit + replication.
 */
async function runReadsDuringWriteCase(ctx, level, placementSpec) {
  const SYNC_WAIT_MS = 15000;
  const trialStartedAt = new Date().toISOString();
  const startedAt = performance.now();
  const op = placementSpec.op || 'update';
  const row = await createFixture(
    ctx.coordinator,
    `${ctx.runTag}-c2-${op === 'delete' ? 'del-' : ''}${ctx.next()}`
  );
  const placement = getRecordPlacement(row.id);
  const writerNode = resolveNode(placementSpec.writer, placement);
  const resolvedReaders = placementSpec.readers.map((role) => resolveNode(role, placement));
  const oldValue = row.deliveryRiderId;
  const newValue = op === 'update' ? oldValue + 1000 : null;
  const expectedBefore = {
    id: row.id,
    orderNumber: row.orderNumber,
    userId: row.userId,
    deliveryDate: row.deliveryDate,
    deliveryRiderId: oldValue,
  };
  const expectedAfter =
    op === 'update' ? { ...expectedBefore, deliveryRiderId: newValue } : null;

  if (ctx.telemetry && typeof ctx.telemetry.clearWriterTx === 'function') {
    ctx.telemetry.clearWriterTx(row.id);
  }

  let readers = [];
  let error = null;
  let writerEarlyError = null;
  const written = deferred();
  const release = deferred();
  const committedWait = ctx.signals.waitFor('committed', row.id, { timeoutMs: SYNC_WAIT_MS });
  const replicatedWait = ctx.signals.waitFor('replicated', row.id, { timeoutMs: SYNC_WAIT_MS });

  const writeOpts = {
    servingNode: writerNode,
    isolationLevel: level,
    hooks: {
      afterWrite: async () => {
        written.resolve(true);
        await Promise.race([release.promise, delay(SYNC_WAIT_MS)]);
      },
    },
  };
  const writerCall =
    op === 'delete'
      ? ctx.coordinator.deleteOrder(row.id, writeOpts)
      : ctx.coordinator.updateOrder(row.id, { deliveryRiderId: newValue }, writeOpts);

  const writer = writerCall.then(
    (value) => ({ value, error: null }),
    (err) => {
      writerEarlyError = err;
      written.resolve(false);
      return { value: null, error: err };
    }
  );

  let read1Results = [];
  let read2Results = [];
  let blockedFlags = [];
  let closeResults = [];
  let committedAt = null;
  let replicatedInTime = false;
  let replicatedAt = null;

  try {
    const settledReaders = await Promise.allSettled(
      resolvedReaders.map((nodeKey) => openReader(ctx.poolManager, nodeKey, level, startedAt))
    );
    readers = settledReaders.filter((s) => s.status === 'fulfilled').map((s) => s.value);
    const rejectedReader = settledReaders.find((s) => s.status === 'rejected');
    if (rejectedReader) {
      const err = rejectedReader.reason;
      error = (err && (err.code || err.message)) || 'CASE2_READER_ACQUIRE_ERROR';
    } else {
      const pauseArrived = await Promise.race([
        written.promise,
        delay(SYNC_WAIT_MS).then(() => 'timeout'),
      ]);
      if (pauseArrived === 'timeout') {
        error = 'CASE2_WRITER_PAUSE_TIMEOUT';
      } else if (writerEarlyError) {
        error = (writerEarlyError && (writerEarlyError.code || writerEarlyError.message)) || 'CASE2_WRITER_ERROR';
      } else {
        const first = readers.map((r) => trackedFullRead(r, row.id, startedAt));
        await Promise.race([Promise.all(first.map((f) => f.promise)), delay(BLOCK_THRESHOLD_MS)]);
        blockedFlags = first.map((f) => !f.state.done);
        release.resolve();
        read1Results = await Promise.all(first.map((f) => f.promise));

        const commitSignal = await committedWait.catch((err) => ({ error: err }));
        if (commitSignal && commitSignal.error) {
          error =
            error ||
            (commitSignal.error.code || commitSignal.error.message || 'CASE2_COMMIT_SIGNAL_TIMEOUT');
        } else if (commitSignal) {
          committedAt = commitSignal.at;
        }

        const replRace = await Promise.race([
          replicatedWait.then(
            (ev) => ({ status: 'applied', event: ev }),
            (err) => ({ status: 'error', error: err })
          ),
          delay(REPLICATION_WAIT_MS).then(() => ({ status: 'delayed' })),
        ]);
        replicatedInTime = replRace.status === 'applied';
        if (replRace.status === 'applied' && replRace.event) {
          replicatedAt = replRace.event.at;
        } else if (replRace.status === 'error' && replRace.error) {
          error =
            error ||
            (replRace.error.code || replRace.error.message || 'CASE2_REPLICATION_SIGNAL_ERROR');
        }

        read2Results = await Promise.all(
          readers.map((r) => timedFullReadResult(r, row.id, startedAt))
        );
      }
    }
  } catch (err) {
    error = error || (err && (err.code || err.message)) || 'CASE2_EXECUTION_ERROR';
  } finally {
    release.resolve();
    if (readers.length > 0) {
      closeResults = await Promise.all(
        readers.map((r) => closeReader(r, { refMs: startedAt, rollback: Boolean(error) }))
      );
    }
  }

  const outcome = await Promise.race([
    writer,
    delay(SYNC_WAIT_MS).then(() => ({
      value: null,
      error: Object.assign(new Error('Writer did not finish within bounded timeout'), {
        code: 'CASE2_WRITER_FINISH_TIMEOUT',
      }),
    })),
  ]);
  if (outcome.error && !error) {
    error = (outcome.error && (outcome.error.code || outcome.error.message)) || 'CASE2_WRITER_FAILED';
  }

  if (!replicatedAt) {
    const lateRepl = await replicatedWait.catch((err) => ({ error: err }));
    if (lateRepl && lateRepl.error) {
      const replCode = lateRepl.error.code || lateRepl.error.message;
      // Only treat replication signal failure as run error if writer actually committed.
      if (!outcome.error && replCode && !error) {
        error = replCode;
      }
    } else if (lateRepl) {
      replicatedAt = lateRepl.at;
    }
  }
  committedWait.cancel();
  replicatedWait.cancel();

  const closeFailure = closeResults.find((c) => c && c.commitError);
  if (!error && closeFailure) {
    error = closeFailure.commitError;
  } else if (!error && readers.length > 0 && closeResults.some((c) => !c || !c.committed)) {
    error = 'CASE2_READER_COMMIT_INCOMPLETE';
  }

  const writerVal = outcome.value;
  const meta = writerVal && writerVal.meta ? writerVal.meta : null;
  const actualWriteNode = meta && meta.writeNode ? meta.writeNode : writerNode;
  const replicationInfo = writerVal && writerVal.replication ? writerVal.replication : null;
  const replicationStatus = replicationInfo ? replicationInfo.status : null;
  if (!error && !outcome.error && replicationStatus !== 'applied') {
    error = `CASE2_REPLICATION_${String(replicationStatus || 'MISSING').toUpperCase()}`;
  }

  const writerTx =
    ctx.telemetry && typeof ctx.telemetry.getWriterTx === 'function'
      ? ctx.telemetry.getWriterTx(row.id, actualWriteNode)
      : null;
  const telemetryExpected = Boolean(ctx.telemetry);
  const writerIsolationConfirmed = writerTx
    ? Boolean(
        writerTx.isolationSqlExecuted &&
          writerTx.requestedIsolation === level &&
          writerTx.outcome === 'committed'
      )
    : !telemetryExpected;
  if (!error && telemetryExpected && !writerIsolationConfirmed) {
    error = writerTx
      ? `CASE2_WRITER_ISOLATION_MISMATCH_${writerTx.requestedIsolation || 'NONE'}`
      : 'CASE2_MISSING_WRITER_TELEMETRY';
  }

  const writerStartedRelMs =
    writerTx && typeof writerTx.txStartedMs === 'number'
      ? Math.round((writerTx.txStartedMs - startedAt) * 100) / 100
      : null;
  const writerEndedRelMs =
    writerTx && typeof writerTx.txEndedMs === 'number'
      ? Math.round((writerTx.txEndedMs - startedAt) * 100) / 100
      : null;

  const readerRecords = readers.map((r, i) => {
    const read1 = read1Results[i] || {
      row: null,
      value: null,
      ms: null,
      readStartedRelMs: null,
      readEndedRelMs: null,
      state: 'error',
      error: 'MISSING_READ1',
    };
    const read2 = read2Results[i] || {
      row: null,
      value: null,
      ms: null,
      readStartedRelMs: null,
      readEndedRelMs: null,
      state: 'error',
      error: 'MISSING_READ2',
    };
    const closed = closeResults[i] || {};
    const blocked = Boolean(blockedFlags[i]);
    const txEndedRelMs = typeof closed.txEndedRelMs === 'number' ? closed.txEndedRelMs : null;

    const dirtyRead =
      !blocked &&
      (op === 'update'
        ? read1.state === 'present' && read1.value === newValue
        : read1.state === 'absent');

    const sawCommittedValue =
      op === 'update'
        ? read2.state === 'present' && sameOrderRow(read2.row, expectedAfter)
        : read2.state === 'absent';

    const read1MatchesAfter =
      op === 'update'
        ? read1.state === 'present' && sameOrderRow(read1.row, expectedAfter)
        : read1.state === 'absent';
    const read1MatchesBefore =
      read1.state === 'present' && sameOrderRow(read1.row, expectedBefore);
    const read2MatchesBefore =
      read2.state === 'present' && sameOrderRow(read2.row, expectedBefore);

    const nonRepeatableRead =
      read1.state !== 'error' &&
      read1.state !== 'timeout' &&
      read2.state !== 'error' &&
      read2.state !== 'timeout' &&
      (read1.state !== read2.state ||
        (read1.state === 'present' && !sameOrderRow(read1.row, read2.row)));

    const sawOlderCommittedReplica =
      op === 'update' || op === 'delete'
        ? Boolean(read1MatchesBefore && read2MatchesBefore && replicatedInTime)
        : false;

    return {
      node: r.nodeKey,
      dbName: r.dbName,
      connectionId: r.connectionId,
      confirmedIsolation: r.confirmedLevel,
      txOpenedAt: r.txOpenedAt,
      txStartedRelMs: r.txStartedRelMs,
      txEndedRelMs,
      committed: Boolean(closed.committed),
      ...(closed.commitError ? { commitError: closed.commitError } : {}),
      sameCopyAsWriter: r.nodeKey === actualWriteNode,
      read1: op === 'update' ? read1.value : read1.state,
      read2: op === 'update' ? read2.value : read2.state,
      read1State: read1.state,
      read2State: read2.state,
      read1Row: read1.row,
      read2Row: read2.row,
      read1Ms: read1.ms,
      read2Ms: read2.ms,
      read1StartedRelMs: read1.readStartedRelMs,
      read1EndedRelMs: read1.readEndedRelMs,
      read2StartedRelMs: read2.readStartedRelMs,
      read2EndedRelMs: read2.readEndedRelMs,
      ...(read1.error ? { read1Error: read1.error } : {}),
      ...(read2.error ? { read2Error: read2.error } : {}),
      blocked,
      blockedMs: blocked && typeof read1.ms === 'number' ? read1.ms : 0,
      dirtyRead,
      localDirtyRead: dirtyRead,
      nonRepeatableRead,
      sawCommittedValue,
      sawOlderCommittedReplica,
      read1MatchedUncommittedTarget: read1MatchesAfter,
    };
  });

  const overlapWindows = [];
  if (typeof writerStartedRelMs === 'number' && typeof writerEndedRelMs === 'number') {
    overlapWindows.push({ startRelMs: writerStartedRelMs, endRelMs: writerEndedRelMs });
  }
  for (const r of readerRecords) {
    if (typeof r.txStartedRelMs === 'number' && typeof r.txEndedRelMs === 'number') {
      overlapWindows.push({ startRelMs: r.txStartedRelMs, endRelMs: r.txEndedRelMs });
    }
  }
  const overlap =
    overlapWindows.length >= 2
      ? measureTxOverlap(overlapWindows)
      : { maxStartRelMs: null, minEndRelMs: null, overlapWindowMs: 0, overlapped: false };

  let placedCorrectly = false;
  let converged = false;
  let finalCopies = null;
  try {
    const copies = await readCopies(ctx.poolManager, placement);
    finalCopies = copies;
    const otherFragment = placement.fragmentNode === 'odd' ? 'even' : 'odd';
    const [otherRows] = await ctx.poolManager.execute(otherFragment, 'SELECT id FROM Orders WHERE id = ?', [
      row.id,
    ]);
    placedCorrectly = otherRows.length === 0;
    if (op === 'update') {
      converged =
        copiesConverged(copies) &&
        Object.values(copies).every((c) => sameOrderRow(c, expectedAfter));
    } else {
      converged = copies.central === null && copies[placement.fragmentNode] === null;
    }
  } catch (err) {
    error = error || (err && (err.code || err.message)) || 'CASE2_FINAL_VERIFY_ERROR';
  }

  const allReadsOk =
    readerRecords.length === resolvedReaders.length &&
    readerRecords.every(
      (r) =>
        r.committed &&
        r.confirmedIsolation === level &&
        r.read1State !== 'error' &&
        r.read1State !== 'timeout' &&
        r.read2State !== 'error' &&
        r.read2State !== 'timeout'
    );
  const valid = Boolean(
    !error &&
      !outcome.error &&
      replicationStatus === 'applied' &&
      writerIsolationConfirmed &&
      allReadsOk &&
      converged &&
      placedCorrectly &&
      overlap.overlapped
  );

  return {
    case: 2,
    op,
    startedAt: trialStartedAt,
    endedAt: new Date().toISOString(),
    level,
    placement: placementSpec.id,
    placementLabel: placementSpec.label,
    crossNode: readers.some((r) => r.nodeKey !== actualWriteNode),
    orderId: row.id,
    initialRow: expectedBefore,
    expectedAfter,
    writer: {
      node: actualWriteNode,
      op,
      oldValue,
      newValue,
      lockWaitMs: meta ? meta.lockWaitMs : null,
      txMs: meta ? meta.txMs : null,
      attempts: meta ? meta.attempts : null,
      replicationStatus,
      replicatedTo: replicationInfo ? replicationInfo.targetNode || null : null,
      dbName: writerTx ? writerTx.dbName : null,
      connectionId: writerTx ? writerTx.connectionId : null,
      requestedIsolation: writerTx ? writerTx.requestedIsolation : null,
      isolationSqlExecuted: writerTx ? writerTx.isolationSqlExecuted : false,
      sessionBaselineIsolation: writerTx ? writerTx.sessionBaselineIsolation : null,
      txOpenedAt: writerTx ? writerTx.txOpenedAt : null,
      txStartedRelMs: writerStartedRelMs,
      txEndedRelMs: writerEndedRelMs,
      outcome: writerTx ? writerTx.outcome : outcome.error ? 'failed' : 'committed',
    },
    readers: readerRecords,
    overlapped: overlap.overlapped,
    overlapWindowMs: overlap.overlapWindowMs,
    replicationBlockedMs:
      replicatedInTime || replicatedAt === null || committedAt === null
        ? 0
        : Math.max(0, Math.round(replicatedAt - committedAt)),
    finalCopies,
    placedCorrectly,
    converged,
    valid,
    ...(error ? { error } : {}),
    totalMs: elapsedMs(startedAt),
  };
}

/**
 * Case 3: two transactions served by different nodes write the same order.
 * W1 holds its transaction open so W2 must wait on the global lock. A placement
 * may pair an update with a delete (`ops`); the default is two updates.
 */
/** The five Orders fields in a comparable form; null for a missing (or partial) row. */
function orderRow(r) {
  if (!r || r.id === undefined || r.id === null) return null;
  return {
    id: Number(r.id),
    orderNumber: String(r.orderNumber),
    userId: Number(r.userId),
    deliveryDate: String(r.deliveryDate).slice(0, 10),
    deliveryRiderId: Number(r.deliveryRiderId),
  };
}

function sameOrderRow(a, b) {
  return JSON.stringify(orderRow(a)) === JSON.stringify(orderRow(b));
}

function expectedCase3(ops, initial, values) {
  if (ops[0] === 'update' && ops[1] === 'update') {
    const base = orderRow(initial);
    return {
      exists: true,
      deliveryRiderId: values[1],
      row: base ? { ...base, deliveryRiderId: values[1] } : null,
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

/** Every copy must equal the expected row in all five fields (or be absent when the row should not exist). */
function checkCopies(copies, expected) {
  return Object.values(copies).every((row) => {
    if (!expected.exists) return row === null;
    if (row === null) return false;
    return expected.row ? sameOrderRow(row, expected.row) : Number(row.deliveryRiderId) === expected.deliveryRiderId;
  });
}

/**
 * Re-derives a Case 3 trial's verdict from its recorded fields, so stored runs can be
 * re-scored. PASS needs every check, including overlap, equal copies and commit order.
 */
function judgeCase3Trial(r) {
  const writers = Array.isArray(r.writers) ? r.writers : [];
  const committed = writers.filter((w) => w.outcome === 'committed');
  const kind =
    committed.length === 2
      ? 'both-committed'
      : committed.length === 1 && writers.some((w) => w.outcome === 'rejected')
        ? 'expected-rejection'
        : 'failed';
  const crossNodeCommit = kind === 'both-committed' && committed[0].writeNode !== committed[1].writeNode;
  const commits = Array.isArray(r.globalCommits) ? r.globalCommits : [];
  const commitTimes = commits.map((c) => Date.parse(c.committedAt));
  const commitOrderCorrect =
    Array.isArray(r.commitOrder) &&
    r.commitOrder.join('>') === 'W1>W2' &&
    JSON.stringify(commits.map((c) => `${c.op}@${c.sourceNode}`)) ===
      JSON.stringify(committed.map((w) => `${w.op}@${w.writeNode}`)) &&
    commitTimes.every((t, i) => i === 0 || t >= commitTimes[i - 1]);
  const checks = {
    serialized: r.serialized === true,
    noLostUpdate: r.lostUpdate === false,
    copiesCorrect: r.converged === true,
    copiesEqual: r.copiesEqual === true,
    placedCorrectly: r.placedCorrectly === true,
    outcomesAsExpected: r.outcomesAsExpected === true,
    replicationApplied: r.replicationApplied === true,
    isolationConfirmed: r.isolationConfirmed === true,
    overlapped: r.overlapped === true,
    commitOrderCorrect,
    initialCopiesEqual: !(r.initial && r.initial.copiesEqual === false),
  };
  const failedChecks = Object.keys(checks).filter((k) => !checks[k]);
  return {
    kind,
    crossNodeCommit,
    commitOrderCorrect,
    fiveFieldsChecked: Boolean(r.expected && r.expected.row !== undefined && r.finalRows),
    checks,
    failedChecks,
    pass: failedChecks.length === 0,
  };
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
  const initialRow = orderRow(initialCopies.central) || orderRow(row);
  const expected = expectedCase3(ops, initialRow, values);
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
  const initialCopiesEqual = Object.values(initialCopies).every((c) => sameOrderRow(c, initialRow));

  const result = {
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
      row: initialRow,
      copiesEqual: initialCopiesEqual,
      copies: Object.fromEntries(
        Object.entries(initialCopies).map(([node, r]) => [node, r ? Number(r.deliveryRiderId) : null])
      ),
    },
    writers,
    commitOrder,
    expected: {
      exists: expected.exists,
      deliveryRiderId: expected.deliveryRiderId ?? null,
      row: expected.row ?? null,
      text: expected.text,
    },
    finalCopies,
    finalRows: Object.fromEntries(Object.entries(copies).map(([node, r]) => [node, orderRow(r)])),
    serialized,
    lostUpdate,
    copiesEqual: copiesConverged(copies),
    converged: correctCopies,
    outcomesAsExpected,
    replicationApplied,
    totalMs: elapsedMs(startedAt),
  };
  return { ...result, ...judgeCase3Trial(result) };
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
  judgeCase3Trial,
  orderRow,
  sameOrderRow,
  measureTxOverlap,
  delay,
  elapsedMs,
};
