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
  isValidCase2Run,
  getAcceptedConfirmedReads,
  getDbSuccessfulReads,
  markdownTable,
  selectionSentence,
} = require('./report');

const LEVELS = Object.freeze(['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
const RECOVERY_CASES = Object.freeze(['FR-1', 'FR-2', 'FR-3', 'FR-4']);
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

function inferCasesFromFilename(filename) {
  if (/^fr1_fr2_/i.test(filename)) return ['FR-1', 'FR-2'];
  if (/^fr3_fr4_/i.test(filename)) return ['FR-3', 'FR-4'];
  const single = filename.match(/^fr([1-4])(?:_|\b)/i);
  if (single) return [`FR-${single[1]}`];
  return [];
}

function inferCasesFromText(text, filename) {
  const fromName = inferCasesFromFilename(filename);
  const mentioned = RECOVERY_CASES.filter((c) => new RegExp(`\\b${c}\\b`, 'i').test(text));
  if (fromName.length > 0) {
    return fromName.every((c) => mentioned.includes(c)) ? fromName : [];
  }
  return mentioned;
}

function parseRecoveryTextRecord(filePath, target) {
  const filename = path.basename(filePath);
  const text = fs.readFileSync(filePath, 'utf8');
  const reasons = [];

  if (target === 'cloud' && /(?:not cloud evidence|\bLOCAL\s*,\s*Docker\s*Compose\b)/i.test(text)) {
    reasons.push('marked as local/non-cloud evidence');
  }

  const cases = inferCasesFromText(text, filename);
  if (cases.length === 0) {
    reasons.push('missing FR-1..FR-4 case identification');
  }

  const passMatch = text.match(/^\s*(?:#\s*)?Result:\s*PASS(?:\s*\((\d+)\/(\d+)\s*checks?\))?/im);
  const failResult = /^\s*(?:#\s*)?Result:\s*FAIL\b/im.test(text);
  if (failResult) reasons.push('Result: FAIL');
  if (!passMatch) {
    reasons.push('missing explicit Result: PASS header');
  } else if (passMatch[1] !== undefined && passMatch[2] !== undefined) {
    const passed = Number(passMatch[1]);
    const total = Number(passMatch[2]);
    if (total <= 0 || passed !== total) {
      reasons.push(`incomplete check ratio ${passed}/${total}`);
    }
  }

  const failLines = text.match(/^\s*(?:[-*]\s*)?\[FAIL\]/gim);
  if (failLines && failLines.length > 0) {
    reasons.push(`${failLines.length} [FAIL] check(s)`);
  }

  const pendingLines = text.match(/^\s*(?:[-*]\s*)?\[(?:PENDING|SKIP(?:PED)?)\]/gim);
  if (pendingLines && pendingLines.length > 0) {
    reasons.push(`${pendingLines.length} unresolved/skipped check(s)`);
  }

  if (/\bfailed\s*=\s*[1-9]\d*/i.test(text) || /"failed"\s*:\s*[1-9]\d*/i.test(text)) {
    reasons.push('non-zero replay failure count');
  }
  if (/"remaining"\s*:\s*[1-9]\d*/i.test(text) || /^\s*actual:\s*[1-9]\d*\s+pending\b/im.test(text)) {
    reasons.push('unresolved pending entries after replay');
  }
  if (/\bskipped(?:Stale)?\s*(?:=|:)\s*[1-9]\d*/i.test(text) || /"skippedStale"\s*:\s*[1-9]\d*/i.test(text)) {
    reasons.push('non-zero skipped stale entries');
  }
  if (/\bstatus\s*=\s*failed\b/i.test(text) || /"status"\s*:\s*"failed"/i.test(text)) {
    reasons.push('replay status failed');
  }

  return {
    file: filename,
    valid: reasons.length === 0,
    cases,
    reasons,
  };
}

function parseRecoveryJsonRecords(filePath, target) {
  const filename = path.basename(filePath);
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const items = Array.isArray(raw) ? raw : Array.isArray(raw.runs) ? raw.runs : Array.isArray(raw.records) ? raw.records : [raw];
  const parsed = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') {
      parsed.push({ file: `${filename}#${i + 1}`, valid: false, cases: [], reasons: ['invalid record object'] });
      continue;
    }
    const reasons = [];
    if (target === 'cloud' && item.target && item.target !== 'cloud') {
      reasons.push(`non-cloud target "${item.target}"`);
    }
    const rawCases = Array.isArray(item.cases)
      ? item.cases
      : item.case
        ? [item.case]
        : item.caseId
          ? [item.caseId]
          : [];
    const cases = rawCases.filter((c) => RECOVERY_CASES.includes(String(c).toUpperCase())).map((c) => String(c).toUpperCase());
    if (cases.length === 0) reasons.push('missing FR-1..FR-4 case field');
    if (item.pass !== true) reasons.push('pass !== true');
    if (item.error) reasons.push(`error: ${item.error}`);
    if ((item.failed || 0) > 0) reasons.push(`failed=${item.failed}`);
    if ((item.remainingPending ?? item.remaining ?? 0) > 0) {
      reasons.push(`remaining=${item.remainingPending ?? item.remaining}`);
    }
    if ((item.skippedStale || 0) > 0) reasons.push(`skippedStale=${item.skippedStale}`);
    parsed.push({ file: `${filename}#${i + 1}`, valid: reasons.length === 0, cases, reasons });
  }
  return parsed;
}

function assessRecoveryReadiness(
  target,
  { recoveryDir = RECOVERY_DIR, cloudIssue23Dir = CLOUD_RECOVERY_DIR, minPerCase = 3 } = {}
) {
  const casePassCounts = { 'FR-1': 0, 'FR-2': 0, 'FR-3': 0, 'FR-4': 0 };
  const evaluated = [];

  if (fs.existsSync(recoveryDir)) {
    const targetRe = target === 'cloud' ? /^fr(?:1_fr2|3_fr4|[1-4])_cloud_run\d+\.txt$/i : /^fr(?:1_fr2|3_fr4|[1-4])_local_run\d+\.txt$/i;
    for (const f of fs.readdirSync(recoveryDir).sort()) {
      if (targetRe.test(f)) {
        evaluated.push(parseRecoveryTextRecord(path.join(recoveryDir, f), target));
      }
    }
  }

  if (target === 'cloud' && fs.existsSync(cloudIssue23Dir)) {
    for (const f of fs.readdirSync(cloudIssue23Dir).sort()) {
      if (f.startsWith('.')) continue;
      const full = path.join(cloudIssue23Dir, f);
      if (fs.statSync(full).isDirectory()) continue;
      if (/^(?:fr|recovery|central_outage|fragment_outage).*\.txt$/i.test(f)) {
        evaluated.push(parseRecoveryTextRecord(full, target));
      } else if (/recovery.*\.json$/i.test(f) || /^fr.*\.json$/i.test(f)) {
        try {
          evaluated.push(...parseRecoveryJsonRecords(full, target));
        } catch (err) {
          evaluated.push({ file: f, valid: false, cases: [], reasons: [`invalid JSON: ${err.message}`] });
        }
      }
    }
  }

  const failedRecords = evaluated.filter((r) => !r.valid);
  const validRecords = evaluated.filter((r) => r.valid);
  for (const r of validRecords) {
    for (const c of new Set(r.cases)) {
      if (Object.hasOwn(casePassCounts, c)) casePassCounts[c] += 1;
    }
  }

  const missingCases = RECOVERY_CASES.filter((c) => casePassCounts[c] < minPerCase);
  const totalCaseRecords = Object.values(casePassCounts).reduce((a, b) => a + b, 0);
  const complete = failedRecords.length === 0 && missingCases.length === 0;
  const countsSummary = RECOVERY_CASES.map((c) => `${c}: ${casePassCounts[c]}/${minPerCase}`).join(', ');

  let detail;
  if (complete) {
    detail = `PASS (${totalCaseRecords} verified ${target} case records; ${countsSummary}; 0 failed/unresolved records).`;
  } else {
    const issueParts = [];
    if (missingCases.length) issueParts.push(`incomplete cases (${countsSummary})`);
    if (failedRecords.length) {
      issueParts.push(
        `failed/invalid record(s): ${failedRecords.map((r) => `${r.file} [${r.reasons.join('; ')}]`).join(', ')}`
      );
    }
    if (target === 'cloud' && evaluated.length === 0) {
      issueParts.push('Issue #23 cloud recovery evidence missing');
    }
    detail = `${target === 'cloud' ? 'BLOCKED' : 'INCOMPLETE'}: ${issueParts.join('; ')}.`;
  }

  return {
    target,
    complete,
    casePassCounts,
    totalCaseRecords,
    validRecords: validRecords.length,
    failedRecords,
    missingCases,
    detail,
  };
}

function isValidCrossNodeTrial(caseNumber, run) {
  if (!run || run.error || run.mode === 'uncoordinated' || run.crossNode !== true) return false;
  if (caseNumber === 1) return isValidCase1Run(run);
  if (caseNumber === 2) return isValidCase2Run(run);
  if (caseNumber === 3) return run.pass === true && run.placedCorrectly !== false;
  return false;
}

function assessCrossNodeCoverage(results, { minPerCell = 3 } = {}) {
  const cells = [];
  const gaps = [];
  let totalValid = 0;
  let totalInvalid = 0;

  for (const caseNumber of [1, 2, 3]) {
    const runs = (results[caseNumber]?.runs || []).filter((r) => r && r.mode !== 'uncoordinated');
    for (const level of LEVELS) {
      const levelRuns = runs.filter((r) => r.level === level);
      const crossNodeRuns = levelRuns.filter((r) => r.crossNode === true || Boolean(r.error && r.crossNode !== false));
      const validCount = levelRuns.filter((r) => isValidCrossNodeTrial(caseNumber, r)).length;
      const invalidCount = crossNodeRuns.filter((r) => !isValidCrossNodeTrial(caseNumber, r)).length;
      totalValid += validCount;
      totalInvalid += invalidCount;
      cells.push({ caseNumber, level, validCount, invalidCount });
      if (validCount < minPerCell) {
        gaps.push(`Case ${caseNumber} / ${level}: ${validCount}/${minPerCell} valid cross-node`);
      }
      if (invalidCount > 0) {
        gaps.push(`Case ${caseNumber} / ${level}: ${invalidCount} failed/invalid cross-node`);
      }
    }
  }

  const requiredMinimum = 3 * LEVELS.length * minPerCell;
  const complete = gaps.length === 0 && totalValid >= requiredMinimum && totalInvalid === 0;
  return {
    complete,
    minPerCell,
    requiredMinimum,
    totalValid,
    totalInvalid,
    cells,
    gaps,
    detail: complete
      ? `PASS (${totalValid} valid cross-node trials across Cases 1–3 × 4 levels, min ${minPerCell}/cell, >= ${requiredMinimum} required, 0 invalid)`
      : `FAIL (${totalValid} valid cross-node, ${totalInvalid} invalid; gaps: ${gaps.slice(0, 6).join('; ')}${gaps.length > 6 ? `; +${gaps.length - 6} more` : ''})`,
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
  const coverageGate = options.coverageGate || assessCrossNodeCoverage(results, options);

  if (withBench) {
    // Evaluate combined coordinated runs across all present cases (not just the benchmarked case).
    const { benchmarkSummaries } = results[withBench];
    const combinedRuns = present.flatMap((n) => results[n].runs || []);
    const selection = selectIsolationLevel(combinedRuns, benchmarkSummaries);
    const allLevelsBenchmarked = LEVELS.every((lv) => benchmarkSummaries.some((b) => b.level === lv));
    const readyToShip =
      Boolean(selection.selected) && allLevelsBenchmarked && coverageGate.complete && recoveryGate.complete;
    lines.push(
      '',
      `## Isolation level evaluation (Cases ${present.join(', ')} correctness gates + Case ${withBench} benchmark)`,
      '',
      markdownTable(
        [
          'Level',
          'Confirmed tx/s (mean ± sd)',
          'Local commit tx/s (mean ± sd)',
          'Accepted / DB-OK reads (excl.)',
          'Blocking per run (ms)',
          'Consistent (Cases 1–3)',
        ],
        benchmarkSummaries.map((b) => {
          const verdict = selection.verdicts.find((v) => v.level === b.level);
          const accepted = getAcceptedConfirmedReads(b);
          const dbOk = getDbSuccessfulReads(b);
          const excluded = Math.max(0, dbOk - accepted);
          return [
            b.level,
            formatMeanSd(b.confirmedTps || b.tx),
            formatMeanSd(b.localCommitTps || b.tx),
            `${accepted} / ${dbOk} (${excluded})`,
            Math.round(verdict.blockingMs),
            verdict.consistent ? 'yes' : `no (${verdict.reasons.join('; ')})`,
          ];
        })
      ),
      '',
      readyToShip || (coverageGate.complete && allLevelsBenchmarked)
        ? selectionSentence(selection)
        : `**Selected level (blocked):** incomplete cross-node/benchmark coverage (${selectionSentence(selection).replace(/^\*\*Selected level:\*\*\s*/, '')})`,
      '',
      `- **Statistical caution:** One-standard-deviation overlap is a tie-breaking heuristic only, not a formal statistical equivalence proof, and does not imply universal superiority outside this workload.`,
      `- **Coverage gate (Cases 1–3):** ${coverageGate.detail}`,
      `- **Recovery gate (${target}):** ${recoveryGate.detail}`,
      `- **Readiness verdict (${target}):** ${readyToShip ? 'PASS' : 'BLOCKED'}`
    );
    if (!readyToShip) {
      lines.push(
        '',
        `> **Provisional heuristic only:** Final system sign-off is **BLOCKED** until all three concurrency cases (≥ 3 valid cross-node repetitions per case × 4 isolation levels) and all four ${target} recovery cases (` +
          `${target === 'cloud' ? 'FR-1 through FR-4 / Issue #23' : 'FR-1 through FR-4'}) are complete and verified.`
      );
    }
  } else {
    lines.push(
      '',
      `- **Coverage gate (Cases 1–3):** ${coverageGate.detail}`,
      `- **Recovery gate (${target}):** ${recoveryGate.detail}`,
      `- **Readiness verdict (${target}):** BLOCKED (missing throughput benchmark matrix)`
    );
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

module.exports = {
  buildSummary,
  summarizeLevel,
  assessRecoveryReadiness,
  assessCrossNodeCoverage,
  isValidCrossNodeTrial,
};
