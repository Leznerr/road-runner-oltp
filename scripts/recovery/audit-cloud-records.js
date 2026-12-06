#!/usr/bin/env node
'use strict';

/**
 * Supplemental independent audit of existing Issue #23 CCS Cloud recovery
 * records (validation/cloud/issue23/recovery_cloud_records.json and
 * validation/recovery/fr*_cloud_run*.txt) without mutating source evidence.
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIVE_FIELDS = Object.freeze(['id', 'orderNumber', 'userId', 'deliveryDate', 'deliveryRiderId']);
const VALID_COMMIT_RE = /^[0-9a-f]{7,40}$/i;

function sameFiveFields(a, b) {
  if (!a || !b) return a === b;
  return FIVE_FIELDS.every((f) => a[f] === b[f]);
}

function commitsMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (!VALID_COMMIT_RE.test(left) || !VALID_COMMIT_RE.test(right)) return false;
  return left.startsWith(right) || right.startsWith(left);
}

function reconstructFr12Expected(rec) {
  const { oddId, evenId, delId } = rec.extra.ids;
  const baseOdd = rec.extra.beforeOutage.central[String(oddId)];
  const baseEven = rec.extra.beforeOutage.central[String(evenId)];
  if (!baseOdd || !baseEven) throw new Error(`${rec.runId}: missing beforeOutage snapshot`);
  return {
    [oddId]: { home: 'odd', wrong: 'even', expected: { ...baseOdd, deliveryRiderId: 501, userId: 502 } },
    [evenId]: { home: 'even', wrong: 'odd', expected: { ...baseEven, deliveryRiderId: 601 } },
    [delId]: { home: 'odd', wrong: 'even', expected: null },
  };
}

function reconstructFr34Expected(rec) {
  const frag = rec.fragment;
  const wrongFrag = frag === 'odd' ? 'even' : 'odd';
  const { insId, updId, delId } = rec.extra.ids;
  const baseUpd = rec.extra.beforeOutage.central[String(updId)];
  if (!baseUpd) throw new Error(`${rec.runId}: missing beforeOutage snapshot for ${updId}`);
  const afterIns = rec.extra.afterAllRows.central[String(insId)];
  if (!afterIns || !afterIns.orderNumber) throw new Error(`${rec.runId}: missing orderNumber for inserted ${insId}`);
  return {
    [insId]: {
      home: frag,
      wrong: wrongFrag,
      expected: {
        id: Number(insId),
        orderNumber: afterIns.orderNumber,
        userId: 100,
        deliveryDate: '2026-12-10',
        deliveryRiderId: 10,
      },
    },
    [updId]: {
      home: frag,
      wrong: wrongFrag,
      expected: { ...baseUpd, deliveryRiderId: 703, userId: 704 },
    },
    [delId]: { home: frag, wrong: wrongFrag, expected: null },
  };
}

function auditCloudRecoveryRecords({
  recordsPath = path.join(REPO_ROOT, 'validation', 'cloud', 'issue23', 'recovery_cloud_records.json'),
  recoveryDir = path.join(REPO_ROOT, 'validation', 'recovery'),
  expectedDeployedAppCommit = null,
} = {}) {
  const data = JSON.parse(fs.readFileSync(recordsPath, 'utf8'));
  const records = Array.isArray(data && data.records) ? data.records : [];
  const pairAudits = [];
  const missedWriteLedger = [];
  const interruptedAudits = [];
  const failures = [];
  const casePassCounts = { 'FR-1': 0, 'FR-2': 0, 'FR-3': 0, 'FR-4': 0 };
  const fr34FragmentsCovered = new Set();
  const seenRunIds = new Set();
  const pairedTextFiles = [];
  let cleanupVerifiedCount = 0;
  let rollbackVerifiedCount = 0;

  if (!data || data.target !== 'cloud') {
    failures.push(`top-level target must be "cloud" (got "${data ? data.target : 'undefined'}")`);
  }
  const containerCommit = data && data.deployedAppCommit;
  if (!VALID_COMMIT_RE.test(String(containerCommit || ''))) {
    failures.push('missing or invalid top-level deployedAppCommit provenance');
  } else if (expectedDeployedAppCommit && !commitsMatch(containerCommit, expectedDeployedAppCommit)) {
    failures.push(`deployedAppCommit mismatch: expected ${expectedDeployedAppCommit}, found ${containerCommit}`);
  }
  if (records.length === 0) {
    failures.push('missing or empty records array');
  }

  for (let idx = 0; idx < records.length; idx += 1) {
    const rec = records[idx];
    const recFailures = [];
    const runIdRaw = rec && typeof rec.runId === 'string' ? rec.runId.trim() : '';
    const runId = runIdRaw ? runIdRaw.toUpperCase() : `RECORD#${idx + 1}`;
    if (!runIdRaw) {
      recFailures.push(`${runId}: missing explicit runId`);
    } else if (seenRunIds.has(runId)) {
      recFailures.push(`${runId}: duplicate runId "${runId}"`);
    }
    if (runIdRaw) seenRunIds.add(runId);

    const cases = Array.isArray(rec && rec.cases)
      ? [...new Set(rec.cases.map((c) => String(c).toUpperCase()))].filter((c) => /^FR-[1-4]$/.test(c))
      : [];
    if (cases.length === 0) {
      recFailures.push(`${runId}: missing FR-1..FR-4 case identifiers`);
    }

    const recTarget = (rec && rec.target) || (data && data.target);
    if (recTarget !== 'cloud') {
      recFailures.push(`${runId}: non-cloud target "${recTarget || 'undefined'}"`);
    }
    const recCommit = (rec && rec.deployedAppCommit) || containerCommit;
    if (!VALID_COMMIT_RE.test(String(recCommit || ''))) {
      recFailures.push(`${runId}: missing deployedAppCommit provenance`);
    } else if (VALID_COMMIT_RE.test(String(containerCommit || '')) && !commitsMatch(recCommit, containerCommit)) {
      recFailures.push(`${runId}: record deployedAppCommit (${recCommit}) mismatches container (${containerCommit})`);
    } else if (expectedDeployedAppCommit && !commitsMatch(recCommit, expectedDeployedAppCommit)) {
      recFailures.push(`${runId}: deployedAppCommit (${recCommit}) mismatches expected (${expectedDeployedAppCommit})`);
    }

    const didPass = Boolean(rec && (rec.passed === true || rec.pass === true));
    if (!didPass) recFailures.push(`${runId}: passed/pass !== true`);
    if (rec && rec.error) recFailures.push(`${runId}: error ${rec.error}`);
    if (rec && (rec.failed || 0) > 0) recFailures.push(`${runId}: failed=${rec.failed}`);
    if (rec && (rec.remainingPending ?? rec.remaining ?? 0) > 0) {
      recFailures.push(`${runId}: remaining=${rec.remainingPending ?? rec.remaining}`);
    }
    if (rec && (rec.skippedStale || 0) > 0) recFailures.push(`${runId}: skippedStale=${rec.skippedStale}`);

    const checks = Array.isArray(rec && rec.checks) ? rec.checks : [];
    if (checks.length === 0 || checks.some((c) => !c || c.pass !== true)) {
      recFailures.push(`${runId}: one or more checks failed or missing`);
    }
    const rollbackOk = checks.some((c) => /roll(?:ed[- ]?back|back)/i.test((c && c.name) || '') && c.pass === true);
    if (!rollbackOk) {
      recFailures.push(`${runId}: missing passing rollback verification check`);
    } else {
      rollbackVerifiedCount += 1;
    }

    const is12 = cases.includes('FR-1') || cases.includes('FR-2');
    const is34 = cases.includes('FR-3') || cases.includes('FR-4');
    const fragRaw = (rec && (rec.fragment || (rec.extra && rec.extra.fragment))) || '';
    const frag = String(fragRaw).toLowerCase();
    if (is34 && !['odd', 'even'].includes(frag)) {
      recFailures.push(`${runId}: FR-3/FR-4 record missing odd/even fragment attribution`);
    }

    const txtName =
      rec && rec.textRecord
        ? path.basename(rec.textRecord)
        : Number.isInteger(rec && rec.runNo)
          ? is12
            ? `fr1_fr2_cloud_run${rec.runNo}.txt`
            : `fr3_fr4_cloud_run${rec.runNo}.txt`
          : null;
    const txtPath = txtName ? path.join(recoveryDir, txtName) : null;
    const txtContent = txtPath && fs.existsSync(txtPath) ? fs.readFileSync(txtPath, 'utf8') : '';
    const txtLocalSpoof = /(?:not cloud evidence|\bLOCAL\s*,\s*Docker\s*Compose\b)/i.test(txtContent);
    const txtPass = Boolean(txtContent) && /^# Result: PASS\b/m.test(txtContent) && !txtLocalSpoof;
    if (!txtName || !txtPass) {
      recFailures.push(`${runId}: missing or non-passing text record ${txtName || '(unnamed)'}`);
    } else {
      pairedTextFiles.push(txtName);
      const txtCommitMatch = txtContent.match(/Deployed app commit:\s*([0-9a-f]{7,40})/im);
      if (txtCommitMatch && VALID_COMMIT_RE.test(String(recCommit || '')) && !commitsMatch(txtCommitMatch[1], recCommit)) {
        recFailures.push(`${runId}: text commit (${txtCommitMatch[1]}) mismatches record (${recCommit})`);
      }
    }

    // 1. Reconstruct expected 5-field state & verify placement/deletions across all 3 DBs
    const extra = rec && rec.extra && typeof rec.extra === 'object' ? rec.extra : null;
    const rowChecks = [];
    if (!extra || !extra.ids || !extra.beforeOutage || !extra.beforeOutage.central || !extra.afterAllRows) {
      recFailures.push(`${runId}: missing structured five-field reconciliation data (extra.ids/beforeOutage/afterAllRows)`);
    } else {
      let expectedMap = null;
      try {
        expectedMap = is12 ? reconstructFr12Expected(rec) : reconstructFr34Expected({ ...rec, fragment: frag });
      } catch (err) {
        recFailures.push(`${err.message}`);
      }
      if (expectedMap) {
        for (const [idStr, spec] of Object.entries(expectedMap)) {
          const centralRows = extra.afterAllRows.central || {};
          const homeRows = extra.afterAllRows[spec.home] || {};
          const wrongRows = extra.afterAllRows[spec.wrong] || {};
          const hasAllKeys =
            Object.hasOwn(centralRows, idStr) && Object.hasOwn(homeRows, idStr) && Object.hasOwn(wrongRows, idStr);
          const centralMatch = hasAllKeys && sameFiveFields(centralRows[idStr], spec.expected);
          const homeMatch = hasAllKeys && sameFiveFields(homeRows[idStr], spec.expected);
          const wrongEmpty = hasAllKeys && wrongRows[idStr] === null;
          const ok = centralMatch && homeMatch && wrongEmpty;
          if (!ok) {
            recFailures.push(`${runId} order ${idStr}: five-field or placement mismatch`);
          }
          rowChecks.push({
            orderId: Number(idStr),
            homeFragment: spec.home,
            expected: spec.expected,
            centralMatch,
            homeMatch,
            wrongEmpty,
            ok,
          });
        }
      }
    }

    // 2. Match every pending missed write 1-to-1 to an applied entry using 6 key fields
    const pendingList = extra && Array.isArray(extra.duringPendingOutbox) ? extra.duringPendingOutbox : [];
    const afterLogs = extra && Array.isArray(extra.afterAllLogs) ? extra.afterAllLogs : [];
    const matchedEntries = [];
    if (pendingList.length === 0) {
      recFailures.push(`${runId}: missing extra.duringPendingOutbox missed-write entries`);
    }
    if (afterLogs.length === 0) {
      recFailures.push(`${runId}: missing extra.afterAllLogs accounting`);
    }
    for (const p of pendingList) {
      const matches = afterLogs.filter(
        (a) =>
          a.logNode === p.logNode &&
          a.seq === p.seq &&
          a.op === p.op &&
          a.id === p.id &&
          a.sourceNode === p.sourceNode &&
          a.targetNode === p.targetNode
      );
      const appliedExact = matches.length === 1 && matches[0].status === 'applied';
      if (!appliedExact) {
        recFailures.push(`${runId}: pending entry ${p.logNode}#${p.seq} (${p.op} order ${p.id}) lacked unique applied match`);
      }
      const entryRecord = {
        runId,
        logNode: p.logNode,
        seq: p.seq,
        op: p.op,
        orderId: p.id,
        sourceNode: p.sourceNode,
        targetNode: p.targetNode,
        duringStatus: p.status,
        afterStatus: matches[0] ? matches[0].status : 'MISSING',
        matchedExact: appliedExact,
      };
      matchedEntries.push(entryRecord);
      missedWriteLedger.push(entryRecord);
    }

    const unsettledCount = afterLogs.filter((l) => l.status !== 'applied').length;
    if (unsettledCount > 0) {
      recFailures.push(`${runId}: ${unsettledCount} non-applied entries remained in afterAllLogs`);
    }

    // 3. Verify post-run cleanup confirmation
    const cleanupOk = Boolean(extra && extra.cleanup && extra.cleanup.cleaned === true && extra.cleanup.ok !== false);
    if (!cleanupOk) {
      recFailures.push(`${runId}: missing or failed post-run cleanup verification (extra.cleanup.cleaned !== true)`);
    } else {
      cleanupVerifiedCount += 1;
    }

    // 4. Verify interrupted recovery runs
    let interruptionOk = null;
    if (extra && extra.interruptionTrace) {
      const it = extra.interruptionTrace;
      const dur = it.duringInterruptLogs || [];
      const durAttemptedPending = dur.some((l) => l.attempts >= 1 && l.status === 'pending');
      const ok =
        Boolean(it.interrupted) &&
        it.interrupted.status === 'stopped_on_error' &&
        it.interrupted.failed === 1 &&
        it.interrupted.remaining >= 1 &&
        durAttemptedPending &&
        Boolean(it.resumed) &&
        it.resumed.status === 'completed' &&
        it.resumed.failed === 0 &&
        it.resumed.remaining === 0 &&
        unsettledCount === 0;
      if (!ok) recFailures.push(`${runId}: interrupted recovery audit failed`);
      interruptionOk = ok;
      interruptedAudits.push({
        runId,
        interruptedStatus: it.interrupted ? it.interrupted.status : null,
        interruptedAppliedBeforeStop: it.interrupted ? it.interrupted.applied : null,
        interruptedFailed: it.interrupted ? it.interrupted.failed : null,
        interruptedRemaining: it.interrupted ? it.interrupted.remaining : null,
        durableAttemptsRecorded: dur.length ? Math.max(...dur.map((d) => d.attempts || 0)) : 0,
        resumedStatus: it.resumed ? it.resumed.status : null,
        resumedApplied: it.resumed ? it.resumed.applied : null,
        resumedRemaining: it.resumed ? it.resumed.remaining : null,
        ok,
      });
    }

    const pairPass =
      recFailures.length === 0 &&
      txtPass &&
      rowChecks.length > 0 &&
      rowChecks.every((c) => c.ok) &&
      matchedEntries.length > 0 &&
      matchedEntries.every((m) => m.matchedExact) &&
      unsettledCount === 0 &&
      cleanupOk &&
      rollbackOk &&
      interruptionOk !== false;

    failures.push(...recFailures);

    if (pairPass) {
      for (const c of cases) {
        if (Object.hasOwn(casePassCounts, c)) casePassCounts[c] += 1;
      }
      if (is34 && frag) fr34FragmentsCovered.add(frag);
    }

    pairAudits.push({
      runId,
      cases,
      fragment: rec && rec.fragment ? rec.fragment : 'odd+even',
      textRecord: txtName,
      textPass: txtPass,
      rowChecks,
      missedWriteCount: matchedEntries.length,
      allMatchedApplied: matchedEntries.length > 0 && matchedEntries.every((m) => m.matchedExact),
      unsettledAfterCount: unsettledCount,
      cleanupVerified: cleanupOk,
      rollbackVerified: rollbackOk,
      interruptedRecoveryVerified: interruptionOk,
      pairPass,
      failures: recFailures,
    });
  }

  return {
    auditedAt: new Date().toISOString(),
    sourceFile: path.relative(REPO_ROOT, recordsPath),
    executionHeadCommit: (data && data.harnessCommit) || null,
    deployedAppCommit: (data && data.deployedAppCommit) || null,
    pairCount: pairAudits.length,
    caseRecordCount: pairAudits.reduce((sum, p) => sum + p.cases.length, 0),
    casePassCounts,
    fr34FragmentsCovered: [...fr34FragmentsCovered].sort(),
    uniqueRunIds: [...seenRunIds],
    pairedTextFiles,
    cleanupVerifiedCount,
    rollbackVerifiedCount,
    missedWriteMatchedCount: missedWriteLedger.filter((m) => m.matchedExact).length,
    missedWriteTotalCount: missedWriteLedger.length,
    interruptedExperimentsVerified: interruptedAudits.filter((i) => i.ok).length,
    interruptedExperimentsTotal: interruptedAudits.length,
    allChecksPass: failures.length === 0 && pairAudits.length > 0 && pairAudits.every((p) => p.pairPass),
    failures,
    pairAudits,
    interruptedAudits,
    missedWriteLedger,
  };
}

if (require.main === module) {
  const report = auditCloudRecoveryRecords();
  const outPath = path.join(REPO_ROOT, 'validation', 'cloud', 'issue23', 'supplemental_audit.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({
    allChecksPass: report.allChecksPass,
    pairCount: report.pairCount,
    caseRecordCount: report.caseRecordCount,
    missedWriteMatched: `${report.missedWriteMatchedCount}/${report.missedWriteTotalCount}`,
    interruptedVerified: `${report.interruptedExperimentsVerified}/${report.interruptedExperimentsTotal}`,
    failures: report.failures,
  }));
  if (!report.allChecksPass) process.exitCode = 1;
}

module.exports = { auditCloudRecoveryRecords, sameFiveFields, commitsMatch };
