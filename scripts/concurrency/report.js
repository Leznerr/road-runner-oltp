'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OUTPUT_DIR = path.resolve(__dirname, '../../validation/concurrency');
const INCONSISTENT_ERROR_CODES = new Set([
  'UNCERTAIN_COMMIT',
  'ROLLBACK_FAILED',
  'REPLICATION_FAILED',
  'STALE_READ',
  'UNCOMMITTED_OR_ABORTED_READ',
  'INVALID_READ_VALUE',
  'INVALID_READ_ROW',
  'STALE_AFTER_FAILED_REPLICATION',
]);
const LEVEL_STRENGTH = Object.freeze(['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
const CASE_TITLES = Object.freeze({
  1: 'Case 1 — concurrent reads of the same order',
  2: 'Case 2 — one writer with concurrent readers of the same order',
  3: 'Case 3 — concurrent writers to the same order',
});

function mean(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

/** Sample standard deviation (n − 1); 0 for fewer than two values. */
function standardDeviation(values) {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(values.reduce((acc, v) => acc + (v - m) ** 2, 0) / (values.length - 1));
}

function formatMeanSd(values, digits = 1) {
  if (values.length === 0) return '—';
  if (values.length === 1) return values[0].toFixed(digits);
  return `${mean(values).toFixed(digits)} ± ${standardDeviation(values).toFixed(digits)}`;
}

function formatRate(flags) {
  return `${flags.filter(Boolean).length}/${flags.length}`;
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function levelOrder(level) {
  return LEVEL_STRENGTH.indexOf(level);
}

function sortedGroups(groups) {
  return [...groups.entries()].sort(([a], [b]) => {
    const [la, ...ra] = a.split('|');
    const [lb, ...rb] = b.split('|');
    return levelOrder(la) - levelOrder(lb) || ra.join('|').localeCompare(rb.join('|'));
  });
}

function isCase3Coordinated(r) {
  return r.mode !== 'uncoordinated' && !r.error;
}

function isValidCase1Run(run) {
  return Boolean(
    run &&
      run.valid === true &&
      run.overlapped === true &&
      run.consistent === true &&
      run.converged === true &&
      run.placedCorrectly === true
  );
}

function isValidCase2Run(run) {
  if (!run || run.error || run.converged === false) return false;
  if (run.valid === false || run.placedCorrectly === false) return false;
  return Array.isArray(run.readers) && run.readers.length > 0;
}

/** One aggregated row per level × placement (× reader node for Case 2). */
function aggregateCaseRuns(caseNumber, runs) {
  if (caseNumber === 1) {
    const groups = groupBy(runs, (r) => `${r.level}|${r.placement}`);
    return {
      header: [
        'Level', 'Run', 'Placement', 'Trials', 'Valid (all checks)',
        'Overlapped', 'All 5 fields matched', 'Placed correctly', 'Read time (ms)', 'Copies match',
      ],
      rows: sortedGroups(groups).map(([, g]) => [
        g[0].level,
        g[0].placement,
        g[0].placementLabel,
        g.length,
        formatRate(g.map(isValidCase1Run)),
        formatRate(g.map((r) => Boolean(r && r.overlapped === true))),
        formatRate(g.map((r) => Boolean(r && r.consistent === true))),
        formatRate(g.map((r) => Boolean(r && r.placedCorrectly === true))),
        formatMeanSd(g.flatMap((r) => (r.readers || []).map((x) => x.readMs).filter((v) => typeof v === 'number')), 2),
        formatRate(g.map((r) => Boolean(r && r.converged === true))),
      ]),
    };
  }

  if (caseNumber === 2) {
    const readerRows = runs.flatMap((r) =>
      (Array.isArray(r.readers) ? r.readers : []).map((x) => ({
        ...x,
        run: r,
        key: `${r.level}|${r.placement}|${x.sameCopyAsWriter ? 'same' : 'other'}`,
      }))
    );
    const groups = groupBy(readerRows, (x) => x.key);
    return {
      header: [
        'Level', 'Run', 'Reader copy', 'Trials', 'Dirty read', 'Non-repeatable read', 'Sees committed value',
        'Blocked', 'Blocked (ms)', 'Replication held back (ms)', 'Copies match', 'Older replica', 'Valid',
      ],
      rows: sortedGroups(groups).map(([, g]) => [
        g[0].run.level,
        g[0].run.placement,
        g[0].sameCopyAsWriter ? "writer's copy" : 'other copy',
        g.length,
        formatRate(g.map((x) => x.dirtyRead)),
        formatRate(g.map((x) => x.nonRepeatableRead)),
        formatRate(g.map((x) => x.sawCommittedValue)),
        formatRate(g.map((x) => x.blocked)),
        formatMeanSd(g.filter((x) => x.blocked).map((x) => x.blockedMs)),
        formatMeanSd(g.map((x) => x.run.replicationBlockedMs).filter((v) => typeof v === 'number'), 0),
        formatRate(g.map((x) => x.run.converged)),
        formatRate(g.map((x) => Boolean(x.sawOlderCommittedReplica))),
        formatRate(g.map((x) => isValidCase2Run(x.run))),
      ]),
    };
  }

  return case3Table(runs.filter((r) => r.mode !== 'uncoordinated' && r.crossNode !== false));
}

/** Writers served by the same node: a control, kept out of the cross-node counts. */
function aggregateSameNodeRuns(runs) {
  return case3Table(runs.filter((r) => r.mode !== 'uncoordinated' && r.crossNode === false));
}

function case3Table(coordinated) {
  const groups = groupBy(coordinated, (r) => `${r.level}|${r.placement}|${r.fragment || ''}`);
  return {
    header: [
      'Level', 'Run', 'Writers (op: served by → wrote ⇒ replicated to)', 'Trials', 'Serialized', 'Lost update',
      'Copies correct', 'W2 lock wait (ms)', 'Pass',
    ],
    rows: sortedGroups(groups).map(([, g]) => {
      const sampleWithWriters = g.find((r) => Array.isArray(r.writers) && r.writers.length > 0);
      const failureLabel = g.find((r) => r.error)?.error;
      return [
        g[0].level,
        g[0].placement,
        sampleWithWriters
          ? sampleWithWriters.writers.map(describeCase3Writer).join(', ')
          : (failureLabel ? `error: ${failureLabel}` : 'no writers'),
        g.length,
        formatRate(g.map((r) => Boolean(r.serialized))),
        formatRate(g.map((r) => Boolean(r.lostUpdate))),
        formatRate(g.map((r) => Boolean(r.converged))),
        formatMeanSd(
          g.map((r) => (Array.isArray(r.writers) && r.writers[1] ? r.writers[1].lockWaitMs : null)).filter((v) => typeof v === 'number')
        ),
        formatRate(g.map((r) => r.pass !== false)),
      ];
    }),
  };
}

const OP_PAIRS = Object.freeze(['update/update', 'update/delete', 'delete/update']);
const REPLICATION_SEMANTICS =
  'post-commit synchronous propagation, attempted before the normal response returns; not atomic across both databases';

function replicationDirections(run) {
  return run.writers
    .filter((w) => w.outcome === 'committed' && w.writeNode && w.replicatedTo)
    .map((w) => (w.writeNode === 'central' ? 'central→fragment' : 'fragment→central'));
}

/** Per level: passing cross-node trials and which fragments, op pairs and directions they covered. */
function case3Coverage(runs, minimum = 3) {
  const levels = [...new Set(runs.filter((r) => r.mode !== 'uncoordinated').map((r) => r.level))].sort(
    (a, b) => levelOrder(a) - levelOrder(b)
  );
  return {
    header: [
      'Level', 'Cross-node trials passed', 'Both committed on different nodes', 'Expected rejection',
      'Odd', 'Even', ...OP_PAIRS, 'Directions', 'Errored trials', `≥${minimum} cross-node commits`,
    ],
    rows: levels.map((level) => {
      const levelRuns = runs.filter((r) => r.level === level && r.mode !== 'uncoordinated');
      const cross = levelRuns.filter((r) => !r.error && r.crossNode !== false);
      const passed = cross.filter((r) => r.pass);
      const count = (pred) => passed.filter(pred).length;
      const directions = [...new Set(passed.flatMap(replicationDirections))].sort();
      const crossCommits = count((r) => r.crossNodeCommit === true);
      return [
        level,
        `${passed.length}/${cross.length}`,
        crossCommits,
        count((r) => r.kind === 'expected-rejection'),
        count((r) => r.fragment === 'odd'),
        count((r) => r.fragment === 'even'),
        ...OP_PAIRS.map((pair) => count((r) => (r.ops || ['update', 'update']).join('/') === pair)),
        directions.join(', ') || '—',
        levelRuns.filter((r) => r.error).length,
        crossCommits >= minimum ? 'yes' : 'no',
      ];
    }),
  };
}

function describeCase3Writer(w) {
  const op = w.op || 'update';
  if (!w.writeNode) return `${op}: ${w.servedBy} → ${w.code || w.outcome}`;
  return `${op}: ${w.servedBy} → ${w.writeNode}${w.replicatedTo ? ` ⇒ ${w.replicatedTo}` : ''}`;
}

const LEVEL_CODES = Object.freeze({
  'READ UNCOMMITTED': 'RU',
  'READ COMMITTED': 'RC',
  'REPEATABLE READ': 'RR',
  SERIALIZABLE: 'SER',
});
const TEST_RECORD_HEADER = Object.freeze([
  'Test ID', 'Case / level', 'Run', 'Nodes and initial data', 'Procedure', 'Input', 'Expected output',
  'Actual output', 'Pass/fail', 'Remarks / evidence',
]);

function describeOutcome(w) {
  if (w.outcome === 'committed') {
    const saw = w.sawBefore === null ? '' : `, saw ${w.sawBefore}`;
    const repl = w.replication === 'applied' ? `replicated to ${w.replicatedTo}` : `replication ${w.replication}`;
    return `${w.op} committed on ${w.writeNode}${saw}, ${repl}`;
  }
  return `${w.op} ${w.outcome} (${w.code})`;
}

/** Case 3 runs in the prescribed software-testing record format, one record per trial. */
const CHECK_LABELS = Object.freeze({
  serialized: 'not serialized',
  noLostUpdate: 'lost update',
  copiesCorrect: 'final copies differ from the expected row',
  copiesEqual: 'copies differ from each other',
  placedCorrectly: 'row found on the wrong fragment',
  outcomesAsExpected: 'unexpected commit/rollback outcome',
  replicationApplied: 'propagation failed',
  isolationConfirmed: 'isolation level not confirmed',
  overlapped: 'transactions did not overlap',
  commitOrderCorrect: 'global commit order wrong',
  initialCopiesEqual: 'copies differed before the trial',
});
const KIND_LABELS = Object.freeze({
  'both-committed': 'both writes committed',
  'expected-rejection': 'one write committed, the other was rejected as expected (NOT_FOUND)',
});

/** Failure reasons for runs recorded before judgeCase3Trial itemized its checks. */
function legacyFailures(r) {
  const failed = [];
  if (!r.serialized) failed.push('not serialized');
  if (r.lostUpdate) failed.push('lost update');
  if (!r.converged) failed.push('final copies wrong');
  if (r.outcomesAsExpected === false) failed.push('unexpected commit/rollback outcome');
  if (r.replicationApplied === false) failed.push('propagation failed');
  if (r.placedCorrectly === false) failed.push('row found on the wrong fragment');
  if (r.isolationConfirmed === false) failed.push('isolation level not confirmed');
  return failed;
}

function formatOrderRow(row) {
  return `{${row.orderNumber}, user ${row.userId}, ${row.deliveryDate}, rider ${row.deliveryRiderId}}`;
}

function buildCase3TestRecords(runs, environment) {
  return runs
    .filter(
      (r) =>
        isCase3Coordinated(r) &&
        Array.isArray(r.writers) &&
        r.writers.length >= 2 &&
        r.initial &&
        r.initial.copies &&
        r.finalCopies &&
        Array.isArray(r.commitOrder) &&
        r.expected
    )
    .map((r) => {
      const [w1, w2] = r.writers;
      const input = r.writers
        .map((w, i) => `W${i + 1} ${w.op}${w.value === null ? '' : ` deliveryRiderId=${w.value}`} via ${w.servedBy}`)
        .join('; ');
      const finals = Object.entries(r.finalRows || r.finalCopies)
        .map(([node, v]) => `${node}=${v === null ? 'absent' : typeof v === 'object' ? formatOrderRow(v) : v}`)
        .join(', ');
      const failed = r.failedChecks ? r.failedChecks.map((k) => CHECK_LABELS[k] || k) : legacyFailures(r);
      const isolation = r.writers
        .map((w, i) => (w.confirmedIsolation ? `W${i + 1} ran at ${w.confirmedIsolation}` : null))
        .filter(Boolean)
        .join(', ');
      const times = r.writers
        .map((w, i) => (w.startedAt ? `W${i + 1} ${w.startedAt} → ${w.endedAt}` : null))
        .filter(Boolean)
        .join(', ');
      return [
        `C3-${LEVEL_CODES[r.level] || r.level}-${r.placement}${r.fragment ? `-${r.fragment}` : ''}-T${r.trial}`,
        `Case 3 (write/write) / ${r.level}`,
        r.trial,
        `Order ${r.orderId} (${Object.keys(r.initial.copies).join(' + ')}), initial ` +
          (r.initial.row
            ? `${formatOrderRow(r.initial.row)} on every copy${r.initial.copiesEqual === false ? ' (copies differed)' : ''}`
            : `deliveryRiderId ${Object.entries(r.initial.copies).map(([node, v]) => `${node}=${v}`).join(', ')}`),
        `${r.placementLabel}. W1 pauses 300 ms after its write; W2 starts inside that pause.`,
        input,
        r.expected.text,
        `${describeOutcome(w1)}; ${describeOutcome(w2)}; commit order ${r.commitOrder.join(' → ')}; final ${finals}`,
        r.pass ? 'Pass' : 'Fail',
        [
          failed.length
            ? `failed: ${failed.join(', ')}`
            : r.failedChecks
              ? `all ${Object.keys(CHECK_LABELS).length} checks passed`
              : 'serialized, no lost change, copies correct',
          KIND_LABELS[r.kind] || null,
          r.finalRows ? 'five fields compared' : 'deliveryRiderId compared (five fields not recorded)',
          r.crossNode === false ? 'same-node control (not counted as cross-node)' : null,
          w2.lockWaitMs === null ? null : `W2 lock wait ${w2.lockWaitMs} ms`,
          isolation || null,
          times || null,
          `harness ${environment.gitCommit}`,
          environment.deployedAppCommit ? `app ${environment.deployedAppCommit}` : null,
          environment.replication,
        ].filter(Boolean).join('; '),
      ];
    });
}

function csvCell(value) {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function aggregateBaselineRuns(baselineRuns) {
  const groups = groupBy(baselineRuns, (r) => `${r.level}|${r.placement}|${r.fragment || ''}`);
  return {
    header: ['Level', 'Run', 'Writers', 'Trials', 'Lost update', 'Aborted (code)', 'Copies diverged', 'Final values (expected +11)'],
    rows: sortedGroups(groups).map(([, g]) => {
      const aborts = g.flatMap((r) => (Array.isArray(r.aborted) ? r.aborted : []));
      const codes = [...new Set(aborts)].join(', ');
      const sampleWriters = g.find((r) => Array.isArray(r.writers) && r.writers.length > 0);
      const failureLabel = g.find((r) => r.error)?.error;
      const finalDeltaText = [
        ...new Set(
          g
            .map((r) => {
              const writers = Array.isArray(r.writers) ? r.writers : [];
              if (!writers.length || !r.finalValues || typeof r.original !== 'number') {
                return r.error ? `error: ${r.error}` : null;
              }
              return [...new Set(writers.map((w) => w.node))]
                .map((node) => `${node} +${r.finalValues[node] - r.original}`)
                .join(', ');
            })
            .filter(Boolean)
        ),
      ].join('; ');
      return [
        g[0].level,
        g[0].placement,
        sampleWriters
          ? `${sampleWriters.writers.map((w) => w.node).join(' + ')} (${g[0].sameCopy ? 'same copy' : 'different copies'})`
          : (failureLabel ? `error: ${failureLabel}` : 'no writers'),
        g.length,
        formatRate(g.map((r) => Boolean(r.lostUpdate))),
        `${g.filter((r) => Array.isArray(r.aborted) && r.aborted.length > 0).length}/${g.length}${codes ? ` (${codes})` : ''}`,
        g[0].sameCopy ? 'n/a (one copy)' : formatRate(g.map((r) => Boolean(r.diverged))),
        finalDeltaText || 'n/a',
      ];
    }),
  };
}

function excludedReadTotal(ambiguousObservations = {}) {
  return (
    (ambiguousObservations.uncommittedOrPreCommitReads || 0) +
    (ambiguousObservations.staleReads || 0) +
    (ambiguousObservations.staleBehindFailedReplicationReads || 0) +
    (ambiguousObservations.failedOrAbortedWriteReads || 0) +
    (ambiguousObservations.unknownValueReads || 0)
  );
}

function getAcceptedConfirmedReads(b) {
  return b.acceptedConfirmedReads ?? b.successfulReads ?? b.reads ?? 0;
}

function getDbSuccessfulReads(b) {
  if (typeof b.dbSuccessfulReads === 'number') return b.dbSuccessfulReads;
  return getAcceptedConfirmedReads(b) + excludedReadTotal(b.ambiguousObservations);
}

function aggregateBenchmarks(benchmarks) {
  const groups = groupBy(benchmarks, (b) => b.level);
  return [...groups.entries()]
    .sort(([a], [b]) => levelOrder(a) - levelOrder(b))
    .map(([level, g]) => {
      const confirmedTps = g.map((b) =>
        typeof b.confirmedConsistentTps === 'number' ? b.confirmedConsistentTps : b.txPerSecond
      );
      const localTps = g.map((b) =>
        typeof b.localCommitTps === 'number' ? b.localCommitTps : b.txPerSecond
      );
      const errors = {};
      for (const b of g) {
        for (const [code, count] of Object.entries(b.errors || {})) {
          errors[code] = (errors[code] || 0) + count;
        }
      }
      return {
        level,
        trials: g.length,
        workers: g[0].workers,
        durationS: g[0].durationS,
        rows: g[0].rows,
        txPerSecondMean: mean(confirmedTps),
        txPerSecondSd: standardDeviation(confirmedTps),
        tx: confirmedTps,
        confirmedConsistentTpsMean: mean(confirmedTps),
        confirmedConsistentTpsSd: standardDeviation(confirmedTps),
        confirmedTps,
        localCommitTpsMean: mean(localTps),
        localCommitTpsSd: standardDeviation(localTps),
        localCommitTps: localTps,
        p50Ms: g.map((b) => (typeof b.p50Ms === 'number' ? b.p50Ms : b.p95Ms)),
        p95Ms: g.map((b) => b.p95Ms),
        maxMs: g.map((b) => (typeof b.maxMs === 'number' ? b.maxMs : b.p95Ms)),
        writeP95Ms: g.map((b) => b.writeP95Ms),
        lockWaitP95Ms: g.map((b) => (b.lockWaitMs && typeof b.lockWaitMs.p95Ms === 'number' ? b.lockWaitMs.p95Ms : 0)),
        attemptedOps: g.reduce((a, b) => a + (b.attemptedOps || 0), 0),
        attemptedReads: g.reduce((a, b) => a + (typeof b.attemptedReads === 'number' ? b.attemptedReads : getDbSuccessfulReads(b)), 0),
        dbSuccessfulReads: g.reduce((a, b) => a + getDbSuccessfulReads(b), 0),
        acceptedConfirmedReads: g.reduce((a, b) => a + getAcceptedConfirmedReads(b), 0),
        successfulReads: g.reduce((a, b) => a + getAcceptedConfirmedReads(b), 0),
        excludedReadsTotal: g.reduce(
          (a, b) => a + (typeof b.excludedReadsTotal === 'number' ? b.excludedReadsTotal : excludedReadTotal(b.ambiguousObservations)),
          0
        ),
        failedReads: g.reduce((a, b) => a + (b.failedReads || 0), 0),
        localCommittedWrites: g.reduce((a, b) => a + (b.localCommittedWrites ?? b.writes ?? 0), 0),
        confirmedReplicatedWrites: g.reduce((a, b) => a + (b.confirmedReplicatedWrites ?? b.writes ?? 0), 0),
        unconfirmedPropagationWrites: g.reduce((a, b) => a + (b.unconfirmedPropagationWrites || 0), 0),
        failedWrites: g.reduce((a, b) => a + (b.failedWrites || 0), 0),
        failedTransactions: g.reduce((a, b) => a + (b.failedTransactions || 0), 0),
        blockingCount: g.reduce((a, b) => a + (b.blockingCount || 0), 0),
        lockTimeouts: g.reduce((a, b) => a + (b.lockTimeouts || 0), 0),
        retries: g.reduce((a, b) => a + b.retries, 0),
        errors,
        divergentRows: g.reduce((a, b) => a + b.divergentRows, 0),
        missingRows: g.reduce((a, b) => a + (b.missingRows || 0), 0),
        misplacedRows: g.reduce((a, b) => a + (b.misplacedRows || 0), 0),
        valueMismatchRows: g.reduce((a, b) => a + (b.valueMismatchRows || 0), 0),
        ambiguousObservations: {
          uncommittedOrPreCommitReads: g.reduce(
            (a, b) => a + ((b.ambiguousObservations && b.ambiguousObservations.uncommittedOrPreCommitReads) || 0),
            0
          ),
          staleReads: g.reduce(
            (a, b) => a + ((b.ambiguousObservations && b.ambiguousObservations.staleReads) || 0),
            0
          ),
          replicaLagReads: g.reduce(
            (a, b) => a + ((b.ambiguousObservations && b.ambiguousObservations.replicaLagReads) || 0),
            0
          ),
          staleBehindFailedReplicationReads: g.reduce(
            (a, b) => a + ((b.ambiguousObservations && b.ambiguousObservations.staleBehindFailedReplicationReads) || 0),
            0
          ),
          failedOrAbortedWriteReads: g.reduce(
            (a, b) => a + ((b.ambiguousObservations && b.ambiguousObservations.failedOrAbortedWriteReads) || 0),
            0
          ),
          unknownValueReads: g.reduce(
            (a, b) => a + ((b.ambiguousObservations && b.ambiguousObservations.unknownValueReads) || 0),
            0
          ),
        },
      };
    });
}

/**
 * Selection rule (report §3):
 *  1. A level is *consistent* when no dirty read, lost update or diverged copy was
 *     observed in its coordinated case runs, and its benchmark ended with matching
 *     copies and no ambiguous or failed writes.
 *  2. Among consistent levels, take the highest mean tx/s.
 *  3. Levels whose mean lies within one combined standard deviation of that best
 *     mean are statistically tied with it. Among tied levels, select the one whose
 *     case runs blocked the least: mean (reader blocked ms + replication held back
 *     ms) per run. Throughput alone hides this cost: SERIALIZABLE readers wait for
 *     writers and their shared locks delay replication. Remaining ties go to the
 *     higher mean throughput.
 */
function meanBlockingMs(levelRuns) {
  const perRun = levelRuns
    .filter((r) => Array.isArray(r.readers) && r.readers.some((x) => 'blockedMs' in x))
    .map((r) => r.readers.reduce((sum, x) => sum + (x.blockedMs || 0), 0) + (r.replicationBlockedMs || 0));
  return perRun.length ? mean(perRun) : 0;
}

function selectIsolationLevel(runs, benchmarkSummaries) {
  const coordinated = runs.filter((r) => r.mode !== 'uncoordinated');
  const verdicts = benchmarkSummaries.map((bench) => {
    const levelRuns = coordinated.filter((r) => r.level === bench.level);
    const reasons = [];
    if (levelRuns.some((r) => (r.readers || []).some((x) => x.dirtyRead))) reasons.push('dirty read observed');
    if (levelRuns.some((r) => r.lostUpdate)) reasons.push('lost update observed');
    if (levelRuns.some((r) => r.converged === false)) reasons.push('copies diverged in a case run');
    if (levelRuns.some((r) => r.valid === false)) reasons.push('invalid case trial');
    if (levelRuns.some((r) => r.consistent === false)) reasons.push('consistency check failed');
    if (levelRuns.some((r) => r.placedCorrectly === false)) reasons.push('misplaced copy observed');
    if (levelRuns.some((r) => r.pass === false)) reasons.push('case pass gate failed');
    const errored = levelRuns.filter((r) => r.error).length;
    if (errored) reasons.push(`${errored} case trial(s) errored`);
    if (bench.divergentRows > 0) reasons.push(`${bench.divergentRows} divergent rows after benchmark`);
    if ((bench.missingRows || 0) > 0) reasons.push(`${bench.missingRows} missing rows after benchmark`);
    if ((bench.misplacedRows || 0) > 0) reasons.push(`${bench.misplacedRows} misplaced rows after benchmark`);
    if ((bench.valueMismatchRows || 0) > 0) reasons.push(`${bench.valueMismatchRows} value mismatch rows after benchmark`);
    if ((bench.unconfirmedPropagationWrites || 0) > 0) {
      reasons.push(`${bench.unconfirmedPropagationWrites} write(s) lacked confirmed replication`);
    }
    const badErrors = Object.keys(bench.errors).filter((code) => INCONSISTENT_ERROR_CODES.has(code));
    if (badErrors.length) reasons.push(`benchmark errors: ${badErrors.join(', ')}`);
    return {
      level: bench.level,
      txPerSecondMean: bench.txPerSecondMean,
      txPerSecondSd: bench.txPerSecondSd,
      blockingMs: meanBlockingMs(levelRuns),
      consistent: reasons.length === 0,
      reasons,
    };
  });

  const consistent = verdicts.filter((v) => v.consistent);
  if (consistent.length === 0) return { verdicts, best: null, tied: [], selected: null };
  const best = consistent.reduce((a, b) => (b.txPerSecondMean > a.txPerSecondMean ? b : a));
  const tied = consistent.filter(
    (v) => best.txPerSecondMean - v.txPerSecondMean <= best.txPerSecondSd + v.txPerSecondSd
  );
  const selected = tied.reduce((a, b) => {
    if (b.blockingMs !== a.blockingMs) return b.blockingMs < a.blockingMs ? b : a;
    return b.txPerSecondMean > a.txPerSecondMean ? b : a;
  }).level;
  return { verdicts, best: best.level, tied: tied.map((v) => v.level), selected };
}

function markdownTable(header, rows) {
  const line = (cells) => `| ${cells.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

function selectionSentence(selection) {
  if (!selection.selected) return '**Selected level:** none met the consistency rule.';
  const tiedOthers = selection.tied.filter((l) => l !== selection.best);
  if (selection.selected === selection.best && tiedOthers.length === 0) {
    return `**Selected level:** ${selection.selected}. It has the highest mean throughput of the consistent levels, and no other level is within one standard deviation.`;
  }
  const blocking = selection.verdicts
    .filter((v) => selection.tied.includes(v.level))
    .map((v) => `${v.level} ${Math.round(v.blockingMs)} ms`)
    .join(', ');
  return (
    `**Selected level:** ${selection.selected}. ${selection.tied.join(', ')} fall within one combined standard deviation ` +
    `of the highest mean throughput (${selection.best}), so the heuristic prefers the level that blocks readers and ` +
    `replication the least. Mean blocking per run: ${blocking}.`
  );
}

function isFailedRun(caseNumber, run) {
  if (!run) return true;
  if (caseNumber === 1) return !isValidCase1Run(run);
  if (caseNumber === 2) return !isValidCase2Run(run);
  return Boolean(run.pass === false || run.error);
}

function loadPreservedFailures(jsonPath, caseNumber) {
  if (!fs.existsSync(jsonPath)) return [];
  try {
    const prev = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const preserved = Array.isArray(prev.preservedFailures) ? [...prev.preservedFailures] : [];
    const prevFailed = Array.isArray(prev.runs) ? prev.runs.filter((r) => isFailedRun(caseNumber, r)) : [];
    if (prevFailed.length > 0) {
      preserved.push({
        archivedAt: new Date().toISOString(),
        environment: prev.environment || null,
        failedRuns: prevFailed,
      });
    }
    return preserved;
  } catch {
    return [];
  }
}

function buildCaseMarkdown({
  caseNumber, target, environment, runs, baselineRuns, benchmarkSummaries, selection, repeat, preservedFailures = [], preservedBenchmarks = [],
}) {
  const { header, rows } = aggregateCaseRuns(caseNumber, runs);
  const harnessCommit = environment.harnessCommit || environment.gitCommit || 'unknown';
  const deployedAppCommit = environment.deployedAppCommit || environment.gitCommit || 'unknown';
  const commitDesc =
    harnessCommit === deployedAppCommit
      ? `from commit \`${harnessCommit}\``
      : `using harness commit \`${harnessCommit}\` against deployed app commit \`${deployedAppCommit}\``;
  const parts = [
    `# ${CASE_TITLES[caseNumber]} (${target})`,
    '',
    `Generated ${environment.generatedAt} ${commitDesc} on MySQL ${environment.mysqlVersions.join(', ')}.`,
    `Replication during this run: **${environment.replication}** (post-commit synchronous propagation attempted before returning the normal response; not atomic across both databases). Lock timeout ${environment.lockTimeoutS} s. ` +
      `Each placement × level was run **${repeat}** time(s); rates show how many trials showed the effect, timings are mean ± sd.`,
    '',
    '## Runs (with the transaction coordinator)',
    '',
    markdownTable(header, rows),
  ];
  const archivedFailedCount = preservedFailures.reduce((sum, entry) => sum + (entry.failedRuns ? entry.failedRuns.length : 0), 0);
  if (archivedFailedCount > 0) {
    parts.push('', `> **Preserved prior failures:** ${archivedFailedCount} failed trial(s) from previous run(s) remain archived in \`case${caseNumber}_${target}.json\` (\`preservedFailures\`).`);
  }

  if (caseNumber === 3) {
    const sameNode = aggregateSameNodeRuns(runs);
    const coverage = case3Coverage(runs);
    parts.push(
      '',
      '## Cross-node coverage per level',
      '',
      'Counts only passing trials whose two writers were served by different nodes. A trial passes only when every ' +
        'check holds: the two transactions overlapped in time, they serialized and no change was lost, the global commit ' +
        'order matches the order the writers finished, the copies were equal before the trial and every copy ends equal ' +
        'to the expected serial row (or the row is gone from all of them), the row is absent from the other fragment, ' +
        'each committed write propagated, the commit/rollback outcomes match the serial expectation, and MySQL accepted ' +
        'the requested isolation level for each write. "Both committed on different nodes" counts trials where the two ' +
        'writes really committed on two databases; "Expected rejection" counts delete/update trials where the update ' +
        `was correctly rejected with NOT_FOUND. The ≥3 column uses only the first. Replication: ${REPLICATION_SEMANTICS}.`,
      '',
      markdownTable(coverage.header, coverage.rows)
    );
    if (sameNode.rows.length) {
      parts.push(
        '',
        '## Same-node control (with the coordinator, both writers served by one node)',
        '',
        markdownTable(sameNode.header, sameNode.rows)
      );
    }
  }

  const failures = [...runs, ...baselineRuns].filter((r) => r.error);
  if (failures.length) {
    parts.push(
      '',
      '## Raw failures (trials that threw; rerun these levels as retests)',
      '',
      markdownTable(
        ['Level', 'Run', 'Fragment', 'Trial', 'Mode', 'At', 'Code', 'Message'],
        failures.map((r) => [
          r.level,
          r.placement,
          r.fragment || '—',
          r.trial,
          r.mode || 'coordinated',
          r.failedAt || r.startedAt || '—',
          typeof r.error === 'string' ? r.error : r.error.code,
          r.errorMessage || (r.error && r.error.message) || '—',
        ])
      )
    );
  }

  if (baselineRuns.length) {
    const baseline = aggregateBaselineRuns(baselineRuns);
    parts.push(
      '',
      '## Control group: the same writers without the coordinator',
      '',
      'These are plain local transactions with no global lock. Each writer reads the order, then writer 1 adds 1 and writer 2 adds 10 to the value it read, so the correct serial result is +11. ' +
        'Two writers on the same copy test what the isolation level alone prevents. Writers on different copies show that ' +
        'local isolation cannot coordinate across sites.',
      '',
      markdownTable(baseline.header, baseline.rows)
    );
  }

  if (benchmarkSummaries.length) {
    const b0 = benchmarkSummaries[0];
    parts.push(
      '',
      '## Throughput by isolation level',
      '',
      `${b0.workers} workers × ${b0.durationS} s over ${b0.rows} orders; 70% reads, 30% writes; ${b0.trials} trial(s) per level. ` +
        'Confirmed-consistent tx/s counts only reads whose observed values come from committed non-superseded ledger entries plus writes with confirmed propagation (`applied`); uncommitted/pre-commit, stale, or unconfirmed observations are excluded and classified separately.',
      '',
      markdownTable(
        [
          'Level',
          'Confirmed tx/s (mean ± sd)',
          'Local commit tx/s (mean ± sd)',
          'p50 / p95 (ms)',
          'Write p95 (ms)',
          'Accepted / DB-OK reads (excl.)',
          'Ambiguous reads (pre-commit / stale / lag)',
          'Lock timeouts / retries',
          'Errors',
          'Integrity issues (div/miss/mispl/val)',
          'Blocking per run (ms)',
          'Consistent',
        ],
        benchmarkSummaries.map((b) => {
          const verdict = selection.verdicts.find((v) => v.level === b.level);
          const amb = b.ambiguousObservations || {};
          const accepted = getAcceptedConfirmedReads(b);
          const dbOk = getDbSuccessfulReads(b);
          const excluded = typeof b.excludedReadsTotal === 'number' ? b.excludedReadsTotal : excludedReadTotal(amb);
          const integrityIssues =
            (b.divergentRows || 0) +
            (b.missingRows || 0) +
            (b.misplacedRows || 0) +
            (b.valueMismatchRows || 0);
          return [
            b.level,
            formatMeanSd(b.confirmedTps || b.tx),
            formatMeanSd(b.localCommitTps || b.tx),
            `${formatMeanSd(b.p50Ms || b.p95Ms, 2)} / ${formatMeanSd(b.p95Ms, 2)}`,
            formatMeanSd(b.writeP95Ms, 2),
            `${accepted} / ${dbOk} (${excluded})`,
            `${amb.uncommittedOrPreCommitReads || 0} / ${amb.staleReads || 0} / ${amb.replicaLagReads || 0}`,
            `${b.lockTimeouts || 0} / ${b.retries}`,
            Object.entries(b.errors).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none',
            `${integrityIssues} (${b.divergentRows || 0}/${b.missingRows || 0}/${b.misplacedRows || 0}/${b.valueMismatchRows || 0})`,
            Math.round(verdict.blockingMs),
            verdict.consistent ? 'yes' : `no (${verdict.reasons.join('; ')})`,
          ];
        })
      ),
      '',
      selectionSentence(selection),
      '',
      '> **Preliminary single-case heuristic only:** Final system-wide isolation-level selection depends on Cases 1, 2, and 3 combined and is deferred to Issue #24.'
    );
    if (preservedBenchmarks.length > 0) {
      parts.push(
        '',
        `> **Preserved prior benchmarks:** ${preservedBenchmarks.length} prior benchmark batch(es) remain archived in \`case${caseNumber}_${target}.json\` (\`preservedBenchmarks\`).`
      );
    }
  }
  return parts.join('\n') + '\n';
}

function writeCaseReport({
  caseNumber, target, environment, runs, baselineRuns = [], benchmarks = [], preservedBenchmarks = [], repeat = 1, outDir = OUTPUT_DIR,
  basename = null,
}) {
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, basename || `case${caseNumber}_${target}`);
  const preservedFailures = loadPreservedFailures(`${base}.json`, caseNumber);
  const benchmarkSummaries = aggregateBenchmarks(benchmarks);
  const selection = benchmarkSummaries.length ? selectIsolationLevel(runs, benchmarkSummaries) : null;

  fs.writeFileSync(
    `${base}.json`,
    JSON.stringify(
      {
        caseNumber,
        target,
        repeat,
        environment,
        runs,
        baselineRuns,
        benchmarks,
        benchmarkSummaries,
        selection,
        ...(preservedFailures.length ? { preservedFailures } : {}),
        ...(preservedBenchmarks.length ? { preservedBenchmarks } : {}),
      },
      null,
      2
    ) + '\n'
  );
  fs.writeFileSync(
    `${base}.md`,
    buildCaseMarkdown({
      caseNumber,
      target,
      environment,
      runs,
      baselineRuns,
      benchmarkSummaries,
      selection,
      repeat,
      preservedFailures,
      preservedBenchmarks,
    })
  );
  let recordsPath = null;
  if (caseNumber === 3) {
    const records = buildCase3TestRecords(runs, environment);
    recordsPath = `${base}_records.md`;
    fs.writeFileSync(
      recordsPath,
      [
        `# ${CASE_TITLES[3]}: test records (${target})`,
        '',
        `Generated ${environment.generatedAt} from harness commit \`${environment.gitCommit}\`` +
          `${environment.deployedAppCommit ? ` against deployed app commit \`${environment.deployedAppCommit}\`` : ''}. ` +
          `Replication: **${environment.replication}** (${REPLICATION_SEMANTICS}).`,
        `${records.filter((r) => r[8] === 'Pass').length}/${records.length} passed. ` +
          `runTag \`${environment.runTag || 'unknown'}\`${environment.keepFixtures ? ' (fixtures kept for verify.js)' : ''}.`,
        '',
        markdownTable(TEST_RECORD_HEADER, records),
        '',
      ].join('\n')
    );
    fs.writeFileSync(
      `${base}_records.csv`,
      [TEST_RECORD_HEADER, ...records].map((row) => row.map(csvCell).join(',')).join('\n') + '\n'
    );
  }
  return { jsonPath: `${base}.json`, markdownPath: `${base}.md`, recordsPath, selection };
}

module.exports = {
  OUTPUT_DIR,
  CASE_TITLES,
  mean,
  standardDeviation,
  formatMeanSd,
  formatRate,
  aggregateCaseRuns,
  aggregateSameNodeRuns,
  case3Coverage,
  isValidCase1Run,
  isValidCase2Run,
  aggregateBaselineRuns,
  aggregateBenchmarks,
  excludedReadTotal,
  getAcceptedConfirmedReads,
  getDbSuccessfulReads,
  buildCase3TestRecords,
  formatOrderRow,
  REPLICATION_SEMANTICS,
  TEST_RECORD_HEADER,
  LEVEL_CODES,
  selectIsolationLevel,
  markdownTable,
  selectionSentence,
  writeCaseReport,
};
