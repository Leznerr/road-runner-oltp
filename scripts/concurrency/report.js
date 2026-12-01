'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OUTPUT_DIR = path.resolve(__dirname, '../../validation/concurrency');
const INCONSISTENT_ERROR_CODES = new Set(['UNCERTAIN_COMMIT', 'ROLLBACK_FAILED', 'REPLICATION_FAILED']);

const yesNo = (value) => (value ? 'yes' : 'no');

function caseRunRows(caseNumber, runs) {
  if (caseNumber === 1) {
    return {
      header: ['Level', 'Run', 'Placement', 'Readers (node = value, ms)', 'Consistent', 'Copies match'],
      rows: runs.map((r) => [
        r.level,
        r.placement,
        r.placementLabel,
        r.readers.map((x) => `${x.node} = ${x.value} (${x.readMs})`).join('; '),
        yesNo(r.consistent),
        yesNo(r.converged),
      ]),
    };
  }
  if (caseNumber === 2) {
    return {
      header: [
        'Level', 'Run', 'Writer node', 'Reader node', 'Read #1', 'Read #2', 'Blocked (ms)',
        'Dirty read', 'Non-repeatable', 'Sees committed value', 'Replication blocked (ms)',
        'Writer lock wait (ms)', 'Copies match',
      ],
      rows: runs.flatMap((r) =>
        r.readers.map((x) => [
          r.level,
          r.placement,
          r.writer.node,
          x.node + (x.sameCopyAsWriter ? ' (same copy)' : ''),
          x.read1,
          x.read2,
          x.blockedMs,
          yesNo(x.dirtyRead),
          yesNo(x.nonRepeatableRead),
          yesNo(x.sawCommittedValue),
          r.replicationBlockedMs,
          r.writer.lockWaitMs,
          yesNo(r.converged),
        ])
      ),
    };
  }
  return {
    header: [
      'Level', 'Run', 'W1 served by / wrote', 'W2 served by / wrote', 'W2 lock wait (ms)',
      'Commit order', 'Serialized', 'Lost update', 'Copies match',
    ],
    rows: runs.map((r) => [
      r.level,
      r.placement,
      `${r.writers[0].servedBy} / ${r.writers[0].writeNode}`,
      `${r.writers[1].servedBy} / ${r.writers[1].writeNode}`,
      r.writers[1].lockWaitMs,
      r.commitOrder.join(' → '),
      yesNo(r.serialized),
      yesNo(r.lostUpdate),
      yesNo(r.converged),
    ]),
  };
}

function markdownTable(header, rows) {
  const line = (cells) => `| ${cells.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

/**
 * A level is consistent when its case runs show no dirty read, no lost update and
 * matching copies, and its benchmark ends with matching copies and no ambiguous or
 * failed writes. The selected level is the consistent one with the highest tx/s.
 */
function selectIsolationLevel(runs, benchmarks) {
  const verdicts = benchmarks.map((bench) => {
    const levelRuns = runs.filter((r) => r.level === bench.level);
    const reasons = [];
    if (levelRuns.some((r) => (r.readers || []).some((x) => x.dirtyRead))) reasons.push('dirty read observed');
    if (levelRuns.some((r) => r.lostUpdate)) reasons.push('lost update observed');
    if (levelRuns.some((r) => r.converged === false)) reasons.push('copies diverged in a case run');
    if (bench.divergentRows > 0) reasons.push(`${bench.divergentRows} divergent rows after benchmark`);
    const badErrors = Object.keys(bench.errors).filter((code) => INCONSISTENT_ERROR_CODES.has(code));
    if (badErrors.length) reasons.push(`benchmark errors: ${badErrors.join(', ')}`);
    return { level: bench.level, txPerSecond: bench.txPerSecond, consistent: reasons.length === 0, reasons };
  });
  const best = verdicts
    .filter((v) => v.consistent)
    .sort((a, b) => b.txPerSecond - a.txPerSecond)[0];
  return { verdicts, selected: best ? best.level : null };
}

function writeCaseReport({ caseNumber, target, environment, runs, benchmarks }) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const base = path.join(OUTPUT_DIR, `case${caseNumber}_${target}`);
  const selection = benchmarks.length ? selectIsolationLevel(runs, benchmarks) : null;

  fs.writeFileSync(
    `${base}.json`,
    JSON.stringify({ caseNumber, target, environment, runs, benchmarks, selection }, null, 2) + '\n'
  );

  const titles = {
    1: 'Case 1 — concurrent reads of the same order',
    2: 'Case 2 — one writer with concurrent readers of the same order',
    3: 'Case 3 — concurrent writers to the same order',
  };
  const { header, rows } = caseRunRows(caseNumber, runs);
  const parts = [
    `# ${titles[caseNumber]} (${target})`,
    '',
    `Generated ${environment.generatedAt} from commit \`${environment.gitCommit}\` on MySQL ${environment.mysqlVersions.join(', ')}.`,
    `Replication during this run: **${environment.replication}**. Lock timeout ${environment.lockTimeoutS} s.`,
    '',
    '## Runs',
    '',
    markdownTable(header, rows),
  ];
  if (benchmarks.length) {
    parts.push(
      '',
      '## Throughput by isolation level',
      '',
      `${benchmarks[0].workers} workers × ${benchmarks[0].durationS} s over ${benchmarks[0].rows} orders; 70% reads, 30% writes.`,
      '',
      markdownTable(
        ['Level', 'tx/s', 'Writes/s', 'p50 (ms)', 'p95 (ms)', 'Write p95 (ms)', 'Retries', 'Errors', 'Divergent rows', 'Consistent'],
        benchmarks.map((b) => {
          const verdict = selection.verdicts.find((v) => v.level === b.level);
          return [
            b.level,
            b.txPerSecond,
            b.writesPerSecond,
            b.p50Ms,
            b.p95Ms,
            b.writeP95Ms,
            b.retries,
            Object.entries(b.errors).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none',
            b.divergentRows,
            verdict.consistent ? 'yes' : `no (${verdict.reasons.join('; ')})`,
          ];
        })
      ),
      '',
      `**Selected level:** ${selection.selected || 'none met the consistency rule'} — the highest-throughput level with no dirty reads, lost updates, or diverged copies.`
    );
  }
  fs.writeFileSync(`${base}.md`, parts.join('\n') + '\n');
  return { jsonPath: `${base}.json`, markdownPath: `${base}.md`, selection };
}

module.exports = {
  OUTPUT_DIR,
  selectIsolationLevel,
  writeCaseReport,
};
