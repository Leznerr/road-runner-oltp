#!/usr/bin/env node
'use strict';

/**
 * Merges validation/concurrency/case{1,2,3}_<target>.json into one comparison of
 * all three cases across the four isolation levels (the 36 planned runs), for
 * report §3.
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

function loadCaseResults(target) {
  const results = {};
  for (const caseNumber of [1, 2, 3]) {
    const file = path.join(OUTPUT_DIR, `case${caseNumber}_${target}.json`);
    if (fs.existsSync(file)) results[caseNumber] = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return results;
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

function buildSummary(target) {
  const results = loadCaseResults(target);
  const present = Object.keys(results).map(Number);
  if (present.length === 0) {
    throw new Error(`No case results found for target "${target}" in ${OUTPUT_DIR}. Run npm run test:concurrency first.`);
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
  if (withBench) {
    // Recompute from the raw data so the summary always reflects the current rule.
    const { benchmarkSummaries, runs } = results[withBench];
    const selection = selectIsolationLevel(runs, benchmarkSummaries);
    lines.push(
      '',
      `## Isolation level selection (benchmark from Case ${withBench})`,
      '',
      markdownTable(
        ['Level', 'tx/s (mean ± sd)', 'Blocking per run (ms)', 'Consistent'],
        benchmarkSummaries.map((b) => {
          const verdict = selection.verdicts.find((v) => v.level === b.level);
          return [
            b.level,
            formatMeanSd(b.tx),
            Math.round(verdict.blockingMs),
            verdict.consistent ? 'yes' : `no (${verdict.reasons.join('; ')})`,
          ];
        })
      ),
      '',
      selectionSentence(selection)
    );
  }

  const outFile = path.join(OUTPUT_DIR, `summary_${target}.md`);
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

module.exports = { buildSummary, summarizeLevel };
