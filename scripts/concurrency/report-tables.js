#!/usr/bin/env node
'use strict';

/**
 * Builds the report's Chapter 3 and 4 tables (Tables 4–10) and the numbers quoted in
 * its prose directly from the cloud result files, so the paper never carries a
 * hand-copied figure. Re-run after any new cloud run:
 *
 *   npm run report:tables
 *   npm run report:tables -- --case3 case3_cloud_rescored.json --out docs/REPORT_TABLES.md
 *
 * Read-only: it only reads validation/concurrency/*.json and validation/recovery/*_cloud_run*.txt
 * and writes one Markdown file.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { OUTPUT_DIR, mean, standardDeviation, markdownTable } = require('./report');

const LEVELS = Object.freeze(['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
const REPO_ROOT = path.resolve(__dirname, '../..');

const DEFAULT_SOURCES = Object.freeze({
  case1: 'case1_cloud.json',
  case2: 'case2_cloud.json',
  case3: 'case3_cloud_rescored.json,case3_cloud_retest.json',
  case1Http: 'case1_http_cloud.json',
  case2Http: 'case2_http_cloud.json',
  case3Http: 'case3_cloud_http.json,case3_cloud_http_retest.json',
  out: 'docs/REPORT_TABLES.md',
});

function readResultFile(fileName) {
  const file = path.join(OUTPUT_DIR, fileName);
  if (!fs.existsSync(file)) throw new Error(`Missing result file: ${path.relative(REPO_ROOT, file)}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readResultFiles(commaSeparatedNames) {
  return commaSeparatedNames.split(',').map((name) => name.trim()).filter(Boolean).map((name) => ({
    name,
    data: readResultFile(name),
  }));
}

function countOf(items, predicate) {
  return items.filter(predicate).length;
}

function ratio(items, predicate) {
  return `${countOf(items, predicate)}/${items.length}`;
}

function formatMs(value) {
  return Math.round(value).toLocaleString('en-US');
}

function formatMeanSdFixed(values, digits) {
  return `${mean(values).toFixed(digits)} ± ${standardDeviation(values).toFixed(digits)}`;
}

function forLevel(items, level) {
  return items.filter((item) => item.level === level && !item.error);
}

// ---------- Table 4: test cases ----------

function buildTestCasesTable(case1Runs, case2Runs, case3Runs, case3Baseline) {
  const perLevel = (items) => forLevel(items, LEVELS[0]).length;
  const distinctPlacements = (items) => new Set(items.map((r) => String(r.placement).replace(/-DEL$/, ''))).size;
  const rows = [
    ['1. Read–read', 'T1, T2 read X', distinctPlacements(case1Runs), perLevel(case1Runs), 'Same committed row'],
    ['2. Write–read', 'T1 writes X, T2 reads X', distinctPlacements(case2Runs), perLevel(case2Runs), 'Dirty read, non-repeatable read, blocking'],
    ['3. Write–write', 'T1, T2 write X', distinctPlacements(case3Runs), perLevel(case3Runs), 'Lost update, matching copies'],
    ['3b. Control', 'T1, T2 write X, no coordinator', distinctPlacements(case3Baseline), perLevel(case3Baseline), 'Lost update'],
  ];
  return markdownTable(['Case', 'Transactions', 'Placements', 'Trials per level', 'Checked for'], rows);
}

// ---------- Table 5: Cases 1–2 ----------

function case2ReaderObservations(case2Runs, level) {
  return forLevel(case2Runs, level).flatMap((run) => run.readers || []);
}

function buildReadResultsTable(case1Runs, case2Runs) {
  const rows = LEVELS.map((level) => {
    const readers = case2ReaderObservations(case2Runs, level);
    const blocked = readers.filter((r) => r.blocked);
    const blockedCell = blocked.length
      ? `${blocked.length}/${readers.length}, ~${formatMs(mean(blocked.map((r) => r.blockedMs)))} ms`
      : `0/${readers.length}`;
    const heldBack = mean(forLevel(case2Runs, level).map((run) => run.replicationBlockedMs || 0));
    return [
      level,
      ratio(forLevel(case1Runs, level), (run) => run.valid),
      ratio(readers, (r) => r.dirtyRead),
      ratio(readers, (r) => r.nonRepeatableRead),
      blockedCell,
      heldBack > 0 ? `~${formatMs(heldBack)} ms` : '0 ms',
    ];
  });
  return markdownTable(['Level', 'Case 1: readers agree', 'Case 2: dirty read', 'Case 2: non-repeatable read', 'Case 2: reader blocked', 'Propagation delayed'], rows);
}

// ---------- Table 6: Case 3 ----------

function buildWriteResultsTable(case3Runs, case3Baseline) {
  const rows = LEVELS.map((level) => {
    const coordinated = forLevel(case3Runs, level);
    const baseline = forLevel(case3Baseline, level);
    const sameCopy = baseline.filter((run) => run.sameCopy);
    const differentCopies = baseline.filter((run) => !run.sameCopy);
    const aborted = countOf(sameCopy, (run) => (run.aborted || []).length > 0);
    const sameCopyCell = `${ratio(sameCopy, (run) => run.lostUpdate)} lost` + (aborted ? `, ${aborted}/${sameCopy.length} aborted` : '');
    const diverged = countOf(differentCopies, (run) => run.diverged);
    return [
      level,
      `${ratio(coordinated, (run) => run.lostUpdate)} lost`,
      sameCopyCell,
      `${ratio(differentCopies, (run) => run.lostUpdate)} lost, ${diverged}/${differentCopies.length} diverged`,
    ];
  });
  return markdownTable(['Level', 'With coordinator', 'Without, same copy', 'Without, different copies'], rows);
}

// ---------- Table 7: throughput ----------

function buildThroughputTable(case2) {
  const verdicts = new Map((case2.selection?.verdicts || []).map((v) => [v.level, v]));
  const rows = LEVELS.map((level) => {
    const summary = (case2.benchmarkSummaries || []).find((s) => s.level === level);
    if (!summary) return [level, '—', '—', '—', '—', '—'];
    const verdict = verdicts.get(level) || {};
    const integrityIssues = summary.divergentRows + summary.missingRows + summary.misplacedRows + summary.valueMismatchRows;
    const consistent = verdict.consistent ? 'Yes' : `No${verdict.reasons?.length ? `, ${verdict.reasons.join('; ')}` : ''}`;
    return [
      level,
      formatMeanSdFixed(summary.confirmedTps, 1),
      mean(summary.p95Ms).toFixed(2),
      formatMs(verdict.blockingMs || 0),
      integrityIssues,
      consistent,
    ];
  });
  return markdownTable(['Level', 'tx/s (mean ± sd)', 'P95 latency (ms)', 'Blocking per run (ms)', 'Integrity issues', 'Consistent'], rows);
}

// ---------- Numbers quoted in the prose ----------

function secondWriterWaits(case3Runs) {
  return case3Runs
    .filter((run) => (run.writers || []).every((w) => w.outcome === 'committed'))
    .map((run) => Math.max(...run.writers.map((w) => w.lockWaitMs || 0)));
}

function httpPassCount(files) {
  const runs = files.flatMap((f) => f.data.runs || []);
  return `${countOf(runs, (run) => run.pass === true || run.passed === true)}/${runs.length}`;
}

function buildQuotedNumbers(context) {
  const { case1Http, case2Http, case3Http, case2, case2Runs, case3Runs, case3Baseline } = context;
  const readersAt = (level) => case2ReaderObservations(case2Runs, level);
  const writersCopy = (level) => readersAt(level).filter((r) => r.sameCopyAsWriter);
  const serBlocked = readersAt('SERIALIZABLE').filter((r) => r.blocked);
  const summaries = case2.benchmarkSummaries || [];
  const allP50 = summaries.flatMap((s) => s.p50Ms);
  const allWriteP95 = summaries.flatMap((s) => s.writeP95Ms);
  const bestTps = summaries.reduce((best, s) => (!best || s.confirmedConsistentTpsMean > best.confirmedConsistentTpsMean ? s : best), null);
  const minTps = Math.min(...summaries.map((s) => s.confirmedConsistentTpsMean));
  const coordinatedTotal = LEVELS.reduce((n, level) => n + forLevel(case3Runs, level).length, 0);
  const coordinatedLost = countOf(case3Runs, (run) => run.lostUpdate);
  const rrSameCopy = forLevel(case3Baseline, 'REPEATABLE READ').filter((run) => run.sameCopy);
  const bench = summaries[0] || {};

  const facts = [
    ['§3.3 Dirty reads, READ UNCOMMITTED, writer\'s copy', ratio(writersCopy('READ UNCOMMITTED'), (r) => r.dirtyRead)],
    ['§3.3 REPEATABLE READ readers that saw the committed value', ratio(readersAt('REPEATABLE READ'), (r) => r.sawCommittedValue)],
    ['§3.3 SERIALIZABLE reader block, mean', `${formatMs(mean(serBlocked.map((r) => r.blockedMs)))} ms`],
    ['§3.3 SERIALIZABLE propagation held back, mean per trial', `${formatMs(mean(forLevel(case2Runs, 'SERIALIZABLE').map((r) => r.replicationBlockedMs || 0)))} ms`],
    ['§3.3 Highest mean throughput', bestTps ? `${bestTps.level}, ${bestTps.confirmedConsistentTpsMean.toFixed(1)} tx/s` : '—'],
    ['§3.5 Benchmark setup', `${bench.workers} workers × ${bench.durationS} s over ${bench.rows} orders, ${bench.trials} trials per level`],
    ['§3.6 Coordinated write–write trials, lost updates', `${coordinatedLost}/${coordinatedTotal}`],
    ['§3.6 Second writer lock wait, mean', `${formatMs(mean(secondWriterWaits(case3Runs)))} ms`],
    ['§3.6 HTTP Case 1 pairs matched', case1Http.summary ? `${case1Http.summary.allMatched ? case1Http.summary.totalRuns : 0}/${case1Http.summary.totalRuns}` : '—'],
    ['§3.6 HTTP Case 2 trials passed', case2Http.summary ? `${case2Http.summary.passedRuns}/${case2Http.summary.totalRuns}` : '—'],
    ['§3.6 HTTP Case 3 trials passed', httpPassCount(case3Http)],
    ['§3.7 REPEATABLE READ same-copy control, lost updates', ratio(rrSameCopy, (run) => run.lostUpdate)],
    ['§3.7 Write p95, mean over all levels', `${mean(allWriteP95).toFixed(0)} ms`],
    ['§3.7 Median latency, mean over all levels', `${mean(allP50).toFixed(1)} ms`],
    ['§3.7 Lowest mean throughput of any level', `${minTps.toFixed(1)} tx/s`],
  ];
  return markdownTable(['Where it is quoted', 'Value'], facts);
}

// ---------- Chapter 4: failure and recovery (Tables 8–9) ----------

const RECOVERY_DIR = path.resolve(REPO_ROOT, 'validation/recovery');
const RECOVERY_RUN_FILE = /^(fr1_fr2|fr3_fr4)_cloud_run(\d+)\.txt$/;

function matchNumber(text, pattern) {
  const match = text.match(pattern);
  return match ? Number(match[1]) : null;
}

function parseRecoveryRun(fileName) {
  const [, pair, runNumber] = fileName.match(RECOVERY_RUN_FILE);
  const text = fs.readFileSync(path.join(RECOVERY_DIR, fileName), 'utf8');
  const result = text.match(/^# Result: (PASS|FAIL) \((\d+)\/(\d+) checks\)/m);
  const fragment = (text.match(/\| Fragment: (\w+)/) || [])[1];
  const stoppedAt = (text.match(/^\[([^\]]+)\] \w+ mysql stopped/m) || [])[1];
  const restartedAt = (text.match(/^\[([^\]]+)\]\s+\[PASS\] \w+ restarted/m) || [])[1];
  const isCentralOutage = pair === 'fr1_fr2';
  return {
    fileName,
    cases: isCentralOutage ? 'FR-1, FR-2' : 'FR-3, FR-4',
    run: Number(runNumber),
    failedNode: isCentralOutage ? 'Node 1' : fragment === 'odd' ? 'Node 2' : fragment === 'even' ? 'Node 3' : '—',
    passed: result ? Number(result[2]) : 0,
    total: result ? Number(result[3]) : 0,
    pass: Boolean(result && result[1] === 'PASS'),
    logged: matchNumber(text, /actual:\s+(\d+) pending/),
    applied: matchNumber(text, /unsettled=\d+; applied=(\d+)/),
    unsettled: matchNumber(text, /unsettled=(\d+);/),
    waitMs: matchNumber(text, /wait=([\d.]+)ms/),
    interrupted: /recovery interruption/.test(text),
    refusedCleanly: /create=503\/CENTRAL_UNAVAILABLE, rename=503\/CENTRAL_UNAVAILABLE/.test(text) || /dup=409\/CONFLICT/.test(text),
    rollbackLeftNoTrace: (() => {
      const m = text.match(/INJECTED_ROLLBACK[^\n]*logs=(\d+)->(\d+)/);
      return Boolean(m && m[1] === m[2]);
    })(),
    outageS: stoppedAt && restartedAt ? (Date.parse(restartedAt) - Date.parse(stoppedAt)) / 1000 : null,
  };
}

function readRecoveryRuns() {
  if (!fs.existsSync(RECOVERY_DIR)) return [];
  return fs.readdirSync(RECOVERY_DIR)
    .filter((name) => RECOVERY_RUN_FILE.test(name))
    .map(parseRecoveryRun)
    .sort((a, b) => a.cases.localeCompare(b.cases) || a.run - b.run);
}

function buildRecoveryCasesTable(recoveryRuns) {
  const runsOf = (cases) => recoveryRuns.filter((r) => r.cases === cases).length;
  const rows = [
    ['FR-1', 'Node 1', 'Fragment write cannot reach Node 1', runsOf('FR-1, FR-2'), 'Write commits, change logged'],
    ['FR-2', 'Node 1', 'Node 1 returns, missed writes replayed', runsOf('FR-1, FR-2'), 'Copies match, log empty'],
    ['FR-3', 'Node 2 or 3', 'Node 1 write cannot reach fragment', runsOf('FR-3, FR-4'), 'Write commits, change logged'],
    ['FR-4', 'Node 2 or 3', 'Fragment returns, missed writes replayed', runsOf('FR-3, FR-4'), 'Copies match, log empty'],
  ];
  return markdownTable(['Case', 'Failed node', 'Scenario', 'Runs', 'Checked for'], rows);
}

function runsForPair(recoveryRuns, cases) {
  return recoveryRuns.filter((r) => r.cases === cases);
}

function rangeMs(values) {
  const present = values.filter((v) => v !== null);
  if (!present.length) return '—';
  const lo = Math.min(...present).toFixed(0);
  const hi = Math.max(...present).toFixed(0);
  return lo === hi ? lo : `${lo}–${hi}`;
}

function sumOf(runs, key) {
  return runs.reduce((n, r) => n + (r[key] || 0), 0);
}

function buildOutageResultsTable(recoveryRuns) {
  const rows = [
    ['FR-1', 'FR-1, FR-2', 'Create, rename (503)'],
    ['FR-3', 'FR-3, FR-4', 'Duplicate order (409)'],
  ].map(([label, cases, refusal]) => {
    const runs = runsForPair(recoveryRuns, cases);
    return [
      label,
      runs.length,
      sumOf(runs, 'logged'),
      rangeMs(runs.map((r) => r.waitMs)),
      `${refusal}, ${countOf(runs, (r) => r.refusedCleanly)}/${runs.length}`,
      `${countOf(runs, (r) => r.rollbackLeftNoTrace)}/${runs.length}`,
    ];
  });
  return markdownTable(['Case', 'Runs', 'Writes logged', 'Writer wait (ms)', 'Refused cleanly', 'Rollback left no trace'], rows);
}

function buildCatchUpResultsTable(recoveryRuns) {
  const rows = [
    ['FR-2', 'FR-1, FR-2'],
    ['FR-4', 'FR-3, FR-4'],
  ].map(([label, cases]) => {
    const runs = runsForPair(recoveryRuns, cases);
    return [
      label,
      runs.length,
      `${sumOf(runs, 'applied')}/${sumOf(runs, 'logged')}`,
      sumOf(runs, 'unsettled'),
      `${countOf(runs, (r) => r.interrupted)}/${runs.length}`,
      `${sumOf(runs, 'passed')}/${sumOf(runs, 'total')}`,
    ];
  });
  return markdownTable(['Case', 'Runs', 'Entries applied', 'Pending after', 'Interrupted and resumed', 'Checks passed'], rows);
}

function buildRecoveryQuotedNumbers(recoveryRuns) {
  const sum = (key) => recoveryRuns.reduce((n, r) => n + (r[key] || 0), 0);
  const waits = recoveryRuns.map((r) => r.waitMs).filter((v) => v !== null);
  const outages = recoveryRuns.map((r) => r.outageS).filter((v) => v !== null);
  const facts = [
    ['§4 Cloud recovery runs, all checks passed', `${countOf(recoveryRuns, (r) => r.pass)}/${recoveryRuns.length} runs, ${sum('passed')}/${sum('total')} checks`],
    ['§4 Missed writes logged, total', sum('logged')],
    ['§4 Entries applied after the node returned, total', sum('applied')],
    ['§4 Entries left pending after recovery, total', sum('unsettled')],
    ['§4 Runs with an interrupted replay that resumed', countOf(recoveryRuns, (r) => r.interrupted)],
    ['§4 Overlapping writer wait during the outage', waits.length ? `${Math.min(...waits).toFixed(0)}–${Math.max(...waits).toFixed(0)} ms` : '—'],
    ['§4 Time from stop to restart check', outages.length ? `${Math.min(...outages).toFixed(1)}–${Math.max(...outages).toFixed(1)} s` : '—'],
  ];
  return markdownTable(['Where it is quoted', 'Value'], facts);
}

function describeSources(entries) {
  return entries.map(({ label, name, data }) => {
    const generatedAt = data.environment?.generatedAt || data.generatedAt || data.runs?.[0]?.startedAt || 'unknown';
    return `- ${label}: \`validation/concurrency/${name}\` (first run ${generatedAt})`;
  }).join('\n');
}

function main() {
  const { values } = parseArgs({
    options: Object.fromEntries(Object.keys(DEFAULT_SOURCES).map((key) => [key, { type: 'string', default: DEFAULT_SOURCES[key] }])),
  });

  const [case1File] = readResultFiles(values.case1);
  const [case2File] = readResultFiles(values.case2);
  const case3Files = readResultFiles(values.case3);
  const [case1HttpFile] = readResultFiles(values.case1Http);
  const [case2HttpFile] = readResultFiles(values.case2Http);
  const case3HttpFiles = readResultFiles(values.case3Http);

  const case1Runs = case1File.data.runs || [];
  const case2Runs = case2File.data.runs || [];
  const case3Runs = case3Files.flatMap((f) => f.data.runs || []);
  const case3Baseline = case3Files.flatMap((f) => f.data.baselineRuns || []);

  const recoveryRuns = readRecoveryRuns();

  const sources = describeSources([
    { label: 'Case 1', ...case1File },
    { label: 'Case 2 and benchmark', ...case2File },
    ...case3Files.map((f) => ({ label: 'Case 3', ...f })),
    { label: 'Case 1 HTTP', ...case1HttpFile },
    { label: 'Case 2 HTTP', ...case2HttpFile },
    ...case3HttpFiles.map((f) => ({ label: 'Case 3 HTTP', ...f })),
  ]) + '\n' + recoveryRuns.map((r) => `- ${r.cases} run ${r.run}: \`validation/recovery/${r.fileName}\``).join('\n');

  const document = [
    '# Report tables, Chapters 3 and 4 (generated)',
    '',
    'Generated by `npm run report:tables` from the files listed below. Do not edit by hand: re-run the script after any new cloud run and copy the tables into the paper.',
    '',
    '## Sources',
    '',
    sources,
    '',
    '## Table 4. Test cases',
    '',
    buildTestCasesTable(case1Runs, case2Runs, case3Runs, case3Baseline),
    '',
    '## Table 5. Read–read and write–read results',
    '',
    'Case 2 counts one observation per reader, so a trial with readers on both copies counts twice.',
    '',
    buildReadResultsTable(case1Runs, case2Runs),
    '',
    '## Table 6. Write–write results, with and without the coordinator',
    '',
    buildWriteResultsTable(case3Runs, case3Baseline),
    '',
    '## Table 7. Throughput by isolation level',
    '',
    buildThroughputTable(case2File.data),
    '',
    '## Numbers quoted in the text',
    '',
    buildQuotedNumbers({
      case1Http: case1HttpFile.data,
      case2Http: case2HttpFile.data,
      case3Http: case3HttpFiles,
      case2: case2File.data,
      case2Runs,
      case3Runs,
      case3Baseline,
    }),
    '',
    '## Table 8. Failure and recovery test cases',
    '',
    buildRecoveryCasesTable(recoveryRuns),
    '',
    '## Table 9. Results during the outage',
    '',
    buildOutageResultsTable(recoveryRuns),
    '',
    '## Table 10. Results after the failed node returned',
    '',
    'Checks passed counts every check of the run, covering both the outage and the catch-up.',
    '',
    buildCatchUpResultsTable(recoveryRuns),
    '',
    '## Numbers quoted in Chapter 4',
    '',
    buildRecoveryQuotedNumbers(recoveryRuns),
    '',
  ].join('\n');

  const outFile = path.resolve(REPO_ROOT, values.out);
  fs.writeFileSync(outFile, document);
  console.log(`Wrote ${path.relative(REPO_ROOT, outFile)}`);
}

main();
