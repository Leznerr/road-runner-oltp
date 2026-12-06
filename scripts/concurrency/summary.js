#!/usr/bin/env node
'use strict';

/**
 * Merges validation/concurrency/case{1,2,3}_<target>.json into one comparison of
 * all three cases across the four isolation levels and checks Cases 1-3 +
 * recovery readiness gates before summarizing the isolation-level selection.
 *
 *   npm run test:concurrency:summary [-- --target local|cloud]
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const {
  OUTPUT_DIR,
  formatMeanSd,
  selectIsolationLevel,
  formatRate,
  isValidCase1Run,
  markdownTable,
  selectionSentence,
} = require('./report');

const LEVELS = Object.freeze(['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
const RECOVERY_DIR = path.resolve(__dirname, '../../validation/recovery');
const CLOUD_RECOVERY_DIR = path.resolve(__dirname, '../../validation/cloud/issue23');

function loadCaseResults(target, outDir = OUTPUT_DIR) {
  const results = {};
  for (const caseNumber of [1, 2, 3]) {
    const file = path.join(outDir, `case${caseNumber}_${target}.json`);
    if (fs.existsSync(file)) results[caseNumber] = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return results;
}

function assessRecoveryReadiness(target, { recoveryDir = RECOVERY_DIR, cloudIssue23Dir = CLOUD_RECOVERY_DIR } = {}) {
  const files = fs.existsSync(recoveryDir) ? fs.readdirSync(recoveryDir) : [];
  if (target === 'cloud') {
    const fr12 = files.filter((f) => /^fr1_fr2_cloud_run\d+\.txt$/.test(f));
    const fr34 = files.filter((f) => /^fr3_fr4_cloud_run\d+\.txt$/.test(f));
    const issue23Files = fs.existsSync(cloudIssue23Dir)
      ? fs.readdirSync(cloudIssue23Dir).filter((f) => !f.startsWith('.'))
      : [];
    const complete = fr12.length >= 3 && fr34.length >= 3 && issue23Files.length > 0;
    return {
      target,
      complete,
      fr12Count: fr12.length,
      fr34Count: fr34.length,
      detail: complete
        ? `Cloud recovery verified (${fr12.length} FR-1/FR-2 + ${fr34.length} FR-3/FR-4 runs; Issue #23 artifacts present).`
        : `BLOCKED: Cloud recovery evidence missing or incomplete (${fr12.length}/3 FR-1/FR-2, ${fr34.length}/3 FR-3/FR-4 cloud runs; Issue #23 still open).`,
    };
  }
  const fr12 = files.filter((f) => /^fr1_fr2_local_run\d+\.txt$/.test(f));
  const fr34 = files.filter((f) => /^fr3_fr4_local_run\d+\.txt$/.test(f));
  const complete = fr12.length >= 3 && fr34.length >= 3;
  return {
    target,
    complete,
    fr12Count: fr12.length,
    fr34Count: fr34.length,
    detail: complete
      ? `Local recovery baseline present (${fr12.length} FR-1/FR-2 + ${fr34.length} FR-3/FR-4 runs).`
      : `Incomplete local recovery records (${fr12.length}/3 FR-1/FR-2, ${fr34.length}/3 FR-3/FR-4).`,
  };
}

function summarizeLevel(results, level) {
  const forLevel = (caseNumber, key = 'runs') =>
    (results[caseNumber]?.[key] || []).filter((r) => r.level === level && !r.error);

  const case1 = forLevel(1);
  const case2Readers = forLevel(2).flatMap((r) => (Array.isArray(r.readers) ? r.readers : []).map((x) => ({ ...x, run: r })));
  const sameCopy = case2Readers.filter((x) => x.sameCopyAsWriter);
  const case3 = forLevel(3);
  const baseline = forLevel(3, 'baselineRuns');
  const baselineSame = baseline.filter((r) => r.sameCopy);
  const baselineCross = baseline.filter((r) => !r.sameCopy);

  return [
    level,
    case1.length ? formatRate(case1.map(isValidCase1Run)) : '—',
    sameCopy.length ? formatRate(sameCopy.map((x) => Boolean(x.dirtyRead))) : '—',
    sameCopy.length ? formatRate(sameCopy.map((x) => Boolean(x.nonRepeatableRead))) : '—',
    sameCopy.length ? formatRate(sameCopy.map((x) => Boolean(x.blocked))) : '—',
    case3.length
      ? `${formatRate(case3.map((r) => Boolean(r.lostUpdate)))} lost, ${formatRate(case3.map((r) => Boolean(r.serialized)))} serialized`
      : '—',
    baselineSame.length
      ? `${formatRate(baselineSame.map((r) => Boolean(r.lostUpdate)))} lost, ${formatRate(baselineSame.map((r) => Array.isArray(r.aborted) && r.aborted.length > 0))} aborted`
      : '—',
    baselineCross.length ? `${formatRate(baselineCross.map((r) => Boolean(r.lostUpdate)))} lost` : '—',
  ];
}

function buildSummary(target, options = {}) {
  const outDir = options.outDir || OUTPUT_DIR;
  const results = loadCaseResults(target, outDir);
  const present = Object.keys(results).map(Number);
  if (present.length === 0) {
    throw new Error(`No case results found for target "${target}" in ${outDir}. Run npm run test:concurrency first.`);
  }

  const lines = [
    `# Concurrency experiments: all cases × isolation levels (${target})`,
    '',
    `Built from ${present.map((n) => `case${n}_${target}.json`).join(', ')}.` +
      (present.length < 3 ? ` **Missing: ${[1, 2, 3].filter((n) => !present.includes(n)).map((n) => `Case ${n}`).join(', ')}.**` : ''),
    '',
    'Each cell is "trials showing the effect / trials". Case 2 columns describe the reader on the **same copy** as the uncommitted writer.',
    '',
    markdownTable(
      [
        'Level',
        'Case 1: readers agree',
        'Case 2: dirty read',
        'Case 2: non-repeatable read',
        'Case 2: reader blocked',
        'Case 3 with coordinator',
        'Case 3 without coordinator, same copy',
        'Case 3 without coordinator, different copies',
      ],
      LEVELS.map((level) => summarizeLevel(results, level))
    ),
  ];

  const withBench = present.find((n) => (results[n].benchmarkSummaries || []).length);
  const recoveryGate = options.recoveryGate || assessRecoveryReadiness(target, options);
  const allCasesPresent = present.length === 3 && [1, 2, 3].every((n) => present.includes(n));

  if (withBench) {
    // Evaluate combined coordinated runs across all present cases (not just the benchmarked case).
    const { benchmarkSummaries } = results[withBench];
    const combinedRuns = present.flatMap((n) => results[n].runs || []);
    const selection = selectIsolationLevel(combinedRuns, benchmarkSummaries);
    lines.push(
      '',
      `## Isolation level evaluation (Cases ${present.join(', ')} correctness gates + Case ${withBench} benchmark)`,
      '',
      markdownTable(
        ['Level', 'Confirmed tx/s (mean ± sd)', 'Local commit tx/s (mean ± sd)', 'Blocking per run (ms)', 'Consistent (Cases 1–3)'],
        benchmarkSummaries.map((b) => {
          const verdict = selection.verdicts.find((v) => v.level === b.level);
          return [
            b.level,
            formatMeanSd(b.confirmedTps || b.tx),
            formatMeanSd(b.localCommitTps || b.tx),
            Math.round(verdict.blockingMs),
            verdict.consistent ? 'yes' : `no (${verdict.reasons.join('; ')})`,
          ];
        })
      ),
      '',
      selectionSentence(selection),
      '',
      `- **Statistical caution:** One-standard-deviation overlap is a tie-breaking heuristic only, not a formal statistical equivalence proof, and does not imply universal superiority outside this workload.`,
      `- **Coverage gate (Cases 1–3):** ${allCasesPresent ? 'PASS (Cases 1, 2, and 3 combined)' : 'INCOMPLETE (missing one or more cases)'}`,
      `- **Recovery gate (${target}):** ${recoveryGate.detail}`
    );
    if (!allCasesPresent || !recoveryGate.complete) {
      lines.push(
        '',
        `> **Provisional heuristic only:** Final system sign-off is **BLOCKED** until all three concurrency cases and all four ${target} recovery cases (` +
          `${target === 'cloud' ? 'FR-1 through FR-4 / Issue #23' : 'FR-1 through FR-4'}) are complete and verified.`
      );
    }
  }

  const outFile = path.join(outDir, `summary_${target}.md`);
  fs.writeFileSync(outFile, lines.join('\n') + '\n');
  return outFile;
}

if (require.main === module) {
  const { values } = parseArgs({ options: { target: { type: 'string', default: 'local' } } });
  try {
    console.log(`Summary written to ${buildSummary(values.target)}`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = { buildSummary, summarizeLevel, assessRecoveryReadiness };
