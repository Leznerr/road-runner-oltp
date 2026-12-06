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

function sameFiveFields(a, b) {
  if (!a || !b) return a === b;
  return FIVE_FIELDS.every((f) => a[f] === b[f]);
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
} = {}) {
  const data = JSON.parse(fs.readFileSync(recordsPath, 'utf8'));
  const pairAudits = [];
  const missedWriteLedger = [];
  const interruptedAudits = [];
  const failures = [];

  for (const rec of data.records) {
    const is12 = rec.cases.includes('FR-1');
    const txtName = is12 ? `fr1_fr2_cloud_run${rec.runNo}.txt` : `fr3_fr4_cloud_run${rec.runNo}.txt`;
    const txtPath = path.join(recoveryDir, txtName);
    const txtExists = fs.existsSync(txtPath);
    const txtPass = txtExists && /^# Result: PASS\b/m.test(fs.readFileSync(txtPath, 'utf8'));
    if (!txtPass) failures.push(`${rec.runId}: missing or non-passing text record ${txtName}`);

    // 1. Reconstruct expected 5-field state & verify placement/deletions across all 3 DBs
    const expectedMap = is12 ? reconstructFr12Expected(rec) : reconstructFr34Expected(rec);
    const rowChecks = [];
    for (const [idStr, spec] of Object.entries(expectedMap)) {
      const centralActual = rec.extra.afterAllRows.central[idStr];
      const homeActual = rec.extra.afterAllRows[spec.home][idStr];
      const wrongActual = rec.extra.afterAllRows[spec.wrong][idStr];
      const centralMatch = sameFiveFields(centralActual, spec.expected);
      const homeMatch = sameFiveFields(homeActual, spec.expected);
      const wrongEmpty = wrongActual === null;
      const ok = centralMatch && homeMatch && wrongEmpty;
      if (!ok) {
        failures.push(`${rec.runId} order ${idStr}: five-field or placement mismatch`);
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

    // 2. Match every pending missed write 1-to-1 to an applied entry using 6 key fields
    const pendingList = rec.extra.duringPendingOutbox || [];
    const afterLogs = rec.extra.afterAllLogs || [];
    const matchedEntries = [];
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
        failures.push(`${rec.runId}: pending entry ${p.logNode}#${p.seq} (${p.op} order ${p.id}) lacked unique applied match`);
      }
      const entryRecord = {
        runId: rec.runId,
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
      failures.push(`${rec.runId}: ${unsettledCount} non-applied entries remained in afterAllLogs`);
    }

    // 3. Verify interrupted recovery runs
    let interruptionOk = null;
    if (rec.extra.interruptionTrace) {
      const it = rec.extra.interruptionTrace;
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
      if (!ok) failures.push(`${rec.runId}: interrupted recovery audit failed`);
      interruptionOk = ok;
      interruptedAudits.push({
        runId: rec.runId,
        interruptedStatus: it.interrupted.status,
        interruptedAppliedBeforeStop: it.interrupted.applied,
        interruptedFailed: it.interrupted.failed,
        interruptedRemaining: it.interrupted.remaining,
        durableAttemptsRecorded: Math.max(...dur.map((d) => d.attempts || 0)),
        resumedStatus: it.resumed.status,
        resumedApplied: it.resumed.applied,
        resumedRemaining: it.resumed.remaining,
        ok,
      });
    }

    pairAudits.push({
      runId: rec.runId,
      cases: rec.cases,
      fragment: rec.fragment || 'odd+even',
      textRecord: txtName,
      textPass: txtPass,
      rowChecks,
      missedWriteCount: matchedEntries.length,
      allMatchedApplied: matchedEntries.every((m) => m.matchedExact),
      unsettledAfterCount: unsettledCount,
      interruptedRecoveryVerified: interruptionOk,
      pairPass: txtPass && rowChecks.every((c) => c.ok) && matchedEntries.every((m) => m.matchedExact) && unsettledCount === 0 && interruptionOk !== false,
    });
  }

  return {
    auditedAt: new Date().toISOString(),
    sourceFile: path.relative(REPO_ROOT, recordsPath),
    executionHeadCommit: data.harnessCommit,
    deployedAppCommit: data.deployedAppCommit,
    pairCount: pairAudits.length,
    caseRecordCount: pairAudits.reduce((sum, p) => sum + p.cases.length, 0),
    missedWriteMatchedCount: missedWriteLedger.filter((m) => m.matchedExact).length,
    missedWriteTotalCount: missedWriteLedger.length,
    interruptedExperimentsVerified: interruptedAudits.filter((i) => i.ok).length,
    interruptedExperimentsTotal: interruptedAudits.length,
    allChecksPass: failures.length === 0 && pairAudits.every((p) => p.pairPass),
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

module.exports = { auditCloudRecoveryRecords, sameFiveFields };
