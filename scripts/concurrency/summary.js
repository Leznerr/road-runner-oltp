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

function inferRunIdFromFilename(filename, target) {
  const m12 = filename.match(/^fr1_fr2_([a-z]+)_run(\d+)\.txt$/i);
  if (m12) return `FR12-${m12[1].toUpperCase()}-RUN${m12[2]}`;
  const m34 = filename.match(/^fr3_fr4_([a-z]+)_run(\d+)\.txt$/i);
  if (m34) return `FR34-${m34[1].toUpperCase()}-RUN${m34[2]}`;
  const mSingle = filename.match(/^fr([1-4])_([a-z]+)_run(\d+)\.txt$/i);
  if (mSingle) return `FR${mSingle[1]}-${mSingle[2].toUpperCase()}-RUN${mSingle[3]}`;
  return `${target.toUpperCase()}-${filename}`;
}

function parseRecoveryTextRecord(filePath, target) {
  const filename = path.basename(filePath);
  const text = fs.readFileSync(filePath, 'utf8');
  const reasons = [];

  if (target === 'cloud' && /(?:not cloud evidence|\bLOCAL\s*,\s*Docker\s*Compose\b)/i.test(text)) {
    reasons.push('marked as local/non-cloud evidence');
  }

  const runIdMatch = text.match(/^\s*#\s*Run ID:\s*([A-Za-z0-9_-]+)/im);
  const runId = runIdMatch ? runIdMatch[1].trim().toUpperCase() : inferRunIdFromFilename(filename, target);

  const fragmentMatch = text.match(/^\s*#\s*[^\n]*\bFragment:\s*(odd|even)\b/im);
  const fragments = new Set();
  if (fragmentMatch) fragments.add(fragmentMatch[1].toLowerCase());
  else if (/^fr1_fr2_/i.test(filename) && /\bodd\b/i.test(text) && /\beven\b/i.test(text)) {
    fragments.add('odd');
    fragments.add('even');
  }

  const deployedCommitMatch = text.match(/Deployed app commit:\s*([0-9a-f]{7,40})/im);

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

  // Ignore mid-outage pending assertions and intentional recovery-interruption checks that explicitly resolved to completed with failed=0.
  const lines = text.split(/\r?\n/);
  const postReplayLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const prev = i > 0 ? lines[i - 1] : '';
    const prev2 = i > 1 ? lines[i - 2] : '';
    const isInterruptionContext =
      /stopped_on_error/i.test(line) &&
      (/resumed=completed.*failed=0/i.test(line) || /(?:then|resumed)\s+completed\s*\(failed=0/i.test(line));
    const isMidOutagePending =
      /^\s*actual:\s*\d+\s+pending/i.test(line) &&
      /(?:during the outage|durabl[ey]\s+(?:RecoveryLog outbox )?(?:holds|recorded)|pending entries targeting)/i.test(`${prev}\n${prev2}`);
    if (!isInterruptionContext && !isMidOutagePending) {
      postReplayLines.push(line);
    }
  }
  const normalizedText = postReplayLines.join('\n');

  if (/\bfailed\s*=\s*[1-9]\d*/i.test(normalizedText) || /"failed"\s*:\s*[1-9]\d*/i.test(normalizedText)) {
    reasons.push('non-zero replay failure count');
  }
  if (
    /\bunsettled\s*=\s*[1-9]\d*/i.test(normalizedText) ||
    /"remaining"\s*:\s*[1-9]\d*/i.test(normalizedText) ||
    /^\s*actual:\s*[1-9]\d*\s+pending\b/im.test(normalizedText)
  ) {
    reasons.push('unresolved pending entries after replay');
  }
  if (/\bskipped(?:Stale)?\s*(?:=|:)\s*[1-9]\d*/i.test(normalizedText) || /"skippedStale"\s*:\s*[1-9]\d*/i.test(normalizedText)) {
    reasons.push('non-zero skipped stale entries');
  }
  if (/\bstatus\s*=\s*failed\b/i.test(normalizedText) || /"status"\s*:\s*"failed"/i.test(normalizedText)) {
    reasons.push('replay status failed');
  }

  return {
    sourceType: 'txt',
    file: filename,
    runId,
    deployedAppCommit: deployedCommitMatch ? deployedCommitMatch[1] : null,
    fragments: [...fragments],
    valid: reasons.length === 0,
    cases,
    reasons,
  };
}

function validateStructuredRecoveryExtra(item, cases) {
  const reasons = [];
  const extra = item.extra;
  if (!extra || typeof extra !== 'object') return reasons;

  const afterLogs = Array.isArray(extra.afterAllLogs) ? extra.afterAllLogs : [];
  if (afterLogs.length === 0) {
    reasons.push('missing extra.afterAllLogs accounting');
  } else {
    const unsettled = afterLogs.filter((l) => l.status !== 'applied');
    if (unsettled.length > 0) {
      reasons.push(`${unsettled.length} unsettled extra.afterAllLogs entry(s)`);
    }
  }

  const pendingDuring = Array.isArray(extra.duringPendingOutbox) ? extra.duringPendingOutbox : [];
  if (pendingDuring.length === 0) {
    reasons.push('missing extra.duringPendingOutbox');
  } else {
    for (const p of pendingDuring) {
      const matched = afterLogs.filter(
        (a) =>
          a.logNode === p.logNode &&
          a.seq === p.seq &&
          a.op === p.op &&
          a.id === p.id &&
          a.sourceNode === p.sourceNode &&
          a.targetNode === p.targetNode &&
          a.status === 'applied'
      );
      if (matched.length !== 1) {
        reasons.push(`missed write ${p.logNode}#${p.seq} (${p.op} ${p.id}) lacked unique applied reconciliation`);
      }
    }
  }

  if (extra.interruptionTrace) {
    const it = extra.interruptionTrace;
    const dur = Array.isArray(it.duringInterruptLogs) ? it.duringInterruptLogs : [];
    const ok =
      it.interrupted &&
      it.interrupted.status === 'stopped_on_error' &&
      it.interrupted.failed === 1 &&
      (it.interrupted.remaining || 0) >= 1 &&
      dur.some((l) => (l.attempts || 0) >= 1 && l.status === 'pending') &&
      it.resumed &&
      it.resumed.status === 'completed' &&
      it.resumed.failed === 0 &&
      it.resumed.remaining === 0;
    if (!ok) reasons.push('invalid nested extra.interruptionTrace');
  }

  if (extra.cleanup && (extra.cleanup.ok === false || extra.cleanup.cleaned !== true)) {
    reasons.push('post-run cleanup not verified clean');
  }

  if (cases.some((c) => c === 'FR-3' || c === 'FR-4') && !item.fragment && !extra.fragment) {
    reasons.push('FR-3/FR-4 record missing fragment attribution');
  }

  return reasons;
}

function parseRecoveryJsonRecords(filePath, target) {
  const filename = path.basename(filePath);
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const items = Array.isArray(raw) ? raw : Array.isArray(raw.runs) ? raw.runs : Array.isArray(raw.records) ? raw.records : [raw];
  const parsed = [];
  const seenInFile = new Set();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') {
      parsed.push({ sourceType: 'json', file: `${filename}#${i + 1}`, runId: `${filename}#${i + 1}`, valid: false, cases: [], fragments: [], reasons: ['invalid record object'] });
      continue;
    }
    const reasons = [];
    const itemTarget = item.target || (!Array.isArray(raw) ? raw.target : undefined);
    const deployedAppCommit = item.deployedAppCommit || (!Array.isArray(raw) ? raw.deployedAppCommit : undefined) || null;
    if (target === 'cloud') {
      if (itemTarget !== 'cloud') reasons.push(`non-cloud or missing cloud target "${itemTarget || 'undefined'}"`);
      if (!deployedAppCommit) reasons.push('missing deployedAppCommit provenance');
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

    const didPass = item.passed === true || item.pass === true;
    if (!didPass) reasons.push('passed/pass !== true');
    if (Array.isArray(item.checks)) {
      if (item.checks.length === 0 || item.checks.some((c) => !c || c.pass !== true)) {
        reasons.push('one or more checks failed or missing');
      }
    }
    if (item.error) reasons.push(`error: ${item.error}`);
    if ((item.failed || 0) > 0) reasons.push(`failed=${item.failed}`);
    if ((item.remainingPending ?? item.remaining ?? 0) > 0) {
      reasons.push(`remaining=${item.remainingPending ?? item.remaining}`);
    }
    if ((item.skippedStale || 0) > 0) reasons.push(`skippedStale=${item.skippedStale}`);

    reasons.push(...validateStructuredRecoveryExtra(item, cases));

    const runId = item.runId ? String(item.runId).trim().toUpperCase() : `${filename}#${i + 1}`;
    if (seenInFile.has(runId)) {
      reasons.push(`duplicate runId "${runId}" in ${filename}`);
    }
    seenInFile.add(runId);

    const fragments = [];
    const frag = item.fragment || (item.extra && item.extra.fragment);
    if (frag && ['odd', 'even'].includes(String(frag).toLowerCase())) {
      fragments.push(String(frag).toLowerCase());
    } else if (cases.some((c) => c === 'FR-1' || c === 'FR-2') && item.extra && item.extra.ids && item.extra.ids.oddId && item.extra.ids.evenId) {
      fragments.push('odd', 'even');
    }

    parsed.push({
      sourceType: 'json',
      file: `${filename}#${runId}`,
      runId,
      deployedAppCommit,
      fragments,
      hasInterruptionTrace: Boolean(item.extra && item.extra.interruptionTrace),
      reconciledMissedWrites: item.extra && Array.isArray(item.extra.duringPendingOutbox) ? item.extra.duringPendingOutbox.length : 0,
      valid: reasons.length === 0,
      cases,
      reasons,
    });
  }
  return parsed;
}

function assessRecoveryReadiness(
  target,
  { recoveryDir = RECOVERY_DIR, cloudIssue23Dir = CLOUD_RECOVERY_DIR, minPerCase = 3 } = {}
) {
  const casePassCounts = { 'FR-1': 0, 'FR-2': 0, 'FR-3': 0, 'FR-4': 0 };
  const evaluated = [];
  const historicalFailures = [];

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
      if (/^initial_attempt_.*\.(?:json|txt)$/i.test(f)) {
        historicalFailures.push(f);
        continue;
      }
      if (/^(?:fr(?:1|2|3|4|_).*|recovery.*|central_outage.*|fragment_outage.*)\.txt$/i.test(f)) {
        evaluated.push(parseRecoveryTextRecord(full, target));
      } else if (/^(?:recovery.*|fr(?:1|2|3|4|_).*)\.json$/i.test(f)) {
        try {
          evaluated.push(...parseRecoveryJsonRecords(full, target));
        } catch (err) {
          evaluated.push({ sourceType: 'json', file: f, runId: f, valid: false, cases: [], fragments: [], reasons: [`invalid JSON: ${err.message}`] });
        }
      }
    }
  }

  // Group by unique runId so matching JSON + .txt pairs are cross-checked and counted once.
  const byRunId = new Map();
  const duplicateErrors = [];
  for (const rec of evaluated) {
    if (!byRunId.has(rec.runId)) {
      byRunId.set(rec.runId, [rec]);
    } else {
      const existing = byRunId.get(rec.runId);
      if (existing.some((e) => e.sourceType === rec.sourceType)) {
        duplicateErrors.push({
          file: rec.file,
          runId: rec.runId,
          valid: false,
          cases: rec.cases,
          reasons: [`duplicate ${rec.sourceType} record for runId "${rec.runId}"`],
        });
      }
      existing.push(rec);
    }
  }

  const failedRecords = [...evaluated.filter((r) => !r.valid), ...duplicateErrors];
  const uniqueValidRuns = [];
  const fragmentsCovered = new Set();
  const fr34FragmentsCovered = new Set();
  let interruptedRunsVerified = 0;
  let totalReconciledMissedWrites = 0;

  for (const [runId, group] of byRunId.entries()) {
    const hasDupErr = duplicateErrors.some((d) => d.runId === runId);
    if (hasDupErr || group.some((r) => !r.valid)) continue;
    const cases = [...new Set(group[0].cases)];
    const mismatch = group.some(
      (r) => JSON.stringify([...new Set(r.cases)].sort()) !== JSON.stringify([...cases].sort())
    );
    if (mismatch) {
      failedRecords.push({ file: runId, runId, valid: false, cases, reasons: ['case mismatch across JSON/text artifacts'] });
      continue;
    }
    const frags = new Set(group.flatMap((r) => r.fragments || []));
    for (const fg of frags) {
      fragmentsCovered.add(fg);
      if (cases.some((c) => c === 'FR-3' || c === 'FR-4')) fr34FragmentsCovered.add(fg);
    }
    if (group.some((r) => r.hasInterruptionTrace)) interruptedRunsVerified += 1;
    totalReconciledMissedWrites += Math.max(0, ...group.map((r) => r.reconciledMissedWrites || 0));
    uniqueValidRuns.push({ runId, cases, sources: group.map((g) => g.file), fragments: [...frags] });
    for (const c of cases) {
      if (Object.hasOwn(casePassCounts, c)) casePassCounts[c] += 1;
    }
  }

  const missingCases = RECOVERY_CASES.filter((c) => casePassCounts[c] < minPerCase);
  const missingFragments =
    target === 'cloud' && uniqueValidRuns.length > 0 && ['FR-3', 'FR-4'].every((c) => casePassCounts[c] >= minPerCase)
      ? ['odd', 'even'].filter((fg) => !fr34FragmentsCovered.has(fg))
      : [];
  const totalCaseRecords = Object.values(casePassCounts).reduce((a, b) => a + b, 0);
  const complete = failedRecords.length === 0 && missingCases.length === 0 && missingFragments.length === 0;
  const countsSummary = RECOVERY_CASES.map((c) => `${c}: ${casePassCounts[c]}/${minPerCase}`).join(', ');

  let detail;
  if (complete) {
    const extraParts = [`${totalCaseRecords} unique ${target} case records across ${uniqueValidRuns.length} run(s)`];
    if (totalReconciledMissedWrites > 0) extraParts.push(`${totalReconciledMissedWrites} reconciled missed writes`);
    if (interruptedRunsVerified > 0) extraParts.push(`${interruptedRunsVerified} interrupted-recovery proof(s)`);
    if (fr34FragmentsCovered.size > 0) extraParts.push(`FR-3/4 fragments: ${[...fr34FragmentsCovered].sort().join('+')}`);
    if (historicalFailures.length > 0) extraParts.push(`${historicalFailures.length} historical initial-attempt archive(s) preserved`);
    detail = `PASS (${extraParts.join('; ')}; ${countsSummary}; 0 active unresolved/failed records).`;
  } else {
    const issueParts = [];
    if (missingCases.length) issueParts.push(`incomplete cases (${countsSummary})`);
    if (missingFragments.length) issueParts.push(`missing FR-3/FR-4 fragment coverage: ${missingFragments.join(', ')}`);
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
    uniqueRuns: uniqueValidRuns.length,
    validRecords: uniqueValidRuns.length,
    totalReconciledMissedWrites,
    interruptedRunsVerified,
    fragmentsCovered: [...fragmentsCovered].sort(),
    fr34FragmentsCovered: [...fr34FragmentsCovered].sort(),
    historicalFailures,
    failedRecords,
    missingCases,
    missingFragments,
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
