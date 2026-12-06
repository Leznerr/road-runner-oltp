#!/usr/bin/env node
'use strict';

/**
 * Shared concurrency test harness for MCO2 (Cases 1–3 × 4 isolation levels).
 *
 *   npm run test:concurrency -- --case 2 --level all --target local --bench
 *
 * Options:
 *   --case <1|2|3>             Case to run (required). 1 = A, 2 = B, 3 = C.
 *   --level <all|RU|RC|RR|SER> Isolation level(s) (default: all).
 *   --target <local|cloud>     local = Docker Compose nodes (default); cloud needs --allow-remote.
 *   --allow-remote             Permit non-loopback database hosts (CCS Cloud).
 *   --bench                    Also measure throughput per level.
 *   --duration <seconds>       Benchmark duration per level (default 10).
 *   --workers <n>              Benchmark concurrency (default 8).
 *   --hot-rows <n>             Orders the benchmark spreads its load over (default 20;
 *                              1 = every worker contends for the same order).
 *   --repeat <n>               Trials per placement × level, and benchmark runs per level
 *                              (default 1). Reports show rates (k/n) and mean ± sd.
 *   --baseline                 Case 3 only: also run the same writers WITHOUT the coordinator
 *                              (plain local transactions) as a control group.
 *   --keep-fixtures            Leave this run's fixtures in place so verify.js can re-check
 *                              them independently (verify.js --cleanup removes them).
 *
 * Case 3 runs every placement on an odd and an even order. Every run uses fixture
 * orders prefixed `MCO2-TEST-` above the current max id; they are removed from all
 * three nodes when the harness exits unless --keep-fixtures is given.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { isLoopbackHost, loadConfig } = require('../../src/config');
const { createPoolManager } = require('../../src/db');
const { createRecoveryManager } = require('../../src/recovery');
const { createReplicationManager } = require('../../src/replication');
const { createTransactionCoordinator } = require('../../src/transactions');
const { LEVELS, PLACEMENTS, CASE_RUNNERS, runUncoordinatedWritesCase } = require('./cases');
const { measureIsolationLevelThroughput } = require('./bench');
const { removeFixtures } = require('./fixtures');
const { createIsolationProbe } = require('./probe');
const { createSignalingReplicator, createStandInReplicator } = require('./replicator');
const { createTelemetryPoolManager } = require('./telemetry');
const { writeCaseReport } = require('./report');

const LOCAL_TARGETS = Object.freeze({
  central: { database: 'roadrunner_central', port: 3311 },
  odd: { database: 'roadrunner_shard_odd', port: 3312 },
  even: { database: 'roadrunner_shard_even', port: 3313 },
});
const MIN_POOL_LIMIT = 6;

function parseHarnessOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      case: { type: 'string' },
      level: { type: 'string', default: 'all' },
      target: { type: 'string', default: 'local' },
      'allow-remote': { type: 'boolean', default: false },
      bench: { type: 'boolean', default: false },
      duration: { type: 'string', default: '10' },
      workers: { type: 'string', default: '8' },
      'hot-rows': { type: 'string', default: '20' },
      repeat: { type: 'string', default: '1' },
      seed: { type: 'string', default: '20261206' },
      'bench-only': { type: 'boolean', default: false },
      'preserve-case-runs': { type: 'string', default: '' },
      'harness-commit': { type: 'string', default: '' },
      'app-commit': { type: 'string', default: '' },
      baseline: { type: 'boolean', default: false },
      'keep-fixtures': { type: 'boolean', default: false },
      'output-name': { type: 'string', default: '' },
    },
    strict: true,
  });

  const caseNumber = Number(values.case);
  if (![1, 2, 3].includes(caseNumber)) throw new Error('--case must be 1, 2, or 3');
  const levelKeys = values.level === 'all' ? Object.keys(LEVELS) : [values.level.toUpperCase()];
  for (const key of levelKeys) {
    if (!LEVELS[key]) throw new Error('--level must be all, RU, RC, RR, or SER');
  }
  if (!['local', 'cloud'].includes(values.target)) throw new Error('--target must be local or cloud');
  const durationS = Number(values.duration);
  const workers = Number(values.workers);
  if (!Number.isInteger(durationS) || durationS < 1 || durationS > 600) throw new Error('--duration must be 1..600');
  if (!Number.isInteger(workers) || workers < 1 || workers > 32) throw new Error('--workers must be 1..32');
  const hotRows = Number(values['hot-rows']);
  if (!Number.isInteger(hotRows) || hotRows < 1 || hotRows > 100) throw new Error('--hot-rows must be 1..100');
  const repeat = Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new Error('--repeat must be 1..20');
  const seed = Number(values.seed);
  if (!Number.isInteger(seed) || seed < 1) throw new Error('--seed must be a positive integer');
  if (values['bench-only'] && !values.bench) throw new Error('--bench-only requires --bench');
  if (values.baseline && caseNumber !== 3) throw new Error('--baseline applies to --case 3 only');
  if (values['output-name'] && !/^[a-z0-9_]{1,60}$/.test(values['output-name'])) {
    throw new Error('--output-name must be 1..60 of a-z, 0-9 and _');
  }

  return {
    caseNumber,
    levels: levelKeys.map((k) => LEVELS[k]),
    target: values.target,
    allowRemote: values['allow-remote'],
    bench: values.bench,
    benchOnly: values['bench-only'],
    preserveCaseRuns: values['preserve-case-runs'],
    harnessCommit: values['harness-commit'] || '',
    appCommit: values['app-commit'] || '',
    durationS,
    workers,
    hotRows,
    repeat,
    seed,
    baseline: values.baseline,
    keepFixtures: values['keep-fixtures'],
    outputName: values['output-name'] || null,
  };
}

function rotateLevelsForRound(levels, round) {
  if (!Array.isArray(levels) || levels.length <= 1) return levels ? [...levels] : [];
  const offset = (round - 1) % levels.length;
  return [...levels.slice(offset), ...levels.slice(0, offset)];
}

/** Refuses to mutate anything other than the intended, authorized databases. */
function assertAuthorizedTarget(config, options) {
  if (config.env === 'production') {
    throw new Error('Refusing to run the concurrency harness with NODE_ENV=production.');
  }
  if (config.pool.connectionLimit < MIN_POOL_LIMIT) {
    throw new Error(`The harness needs DB_POOL_LIMIT >= ${MIN_POOL_LIMIT} (got ${config.pool.connectionLimit}).`);
  }
  if (options.target === 'cloud') {
    if (!options.allowRemote) {
      throw new Error('--target cloud requires --allow-remote (and APP_ENV_FILE pointing at the cloud env).');
    }
    return;
  }
  for (const [nodeKey, expected] of Object.entries(LOCAL_TARGETS)) {
    const db = config.databases[nodeKey];
    if (!isLoopbackHost(db.host) || db.port !== expected.port || db.database !== expected.database) {
      throw new Error(
        `--target local expects ${nodeKey} at 127.0.0.1:${expected.port}/${expected.database}; ` +
          'use --target cloud --allow-remote for remote nodes.'
      );
    }
  }
}

const RECOVERY_NODES = Object.freeze(['central', 'odd', 'even']);

function summarizeRecoveryStatus(status, catchUp = null) {
  let pendingOrFailed = 0;
  let conflictEntries = 0;
  const unreachableLogs = [];

  for (const log of (status && status.logs) || []) {
    if (log && log.reachable === false) {
      unreachableLogs.push(log.logNode || 'unknown');
    }
    for (const c of (log && log.counts) || []) {
      const count = Number(c.count) || 0;
      if (count <= 0) continue;
      if (c.status === 'pending' || c.status === 'failed') {
        pendingOrFailed += count;
      } else if (c.status === 'skipped_stale' || c.status === 'partially_applied') {
        conflictEntries += count;
      }
    }
  }

  const unverifiedNodes = catchUp && Array.isArray(catchUp.unverified) ? catchUp.unverified : [];
  const catchingUpNodes = catchUp && Array.isArray(catchUp.catchingUp) ? catchUp.catchingUp : [];
  const unresolvedConflicts = catchUp ? unverifiedNodes.length : conflictEntries;

  return {
    pendingOrFailed,
    conflictEntries,
    unresolvedConflicts,
    unreachableLogs,
    unverifiedNodes,
    catchingUpNodes,
    hasFailure:
      pendingOrFailed > 0 ||
      unreachableLogs.length > 0 ||
      unresolvedConflicts > 0 ||
      catchingUpNodes.length > 0,
  };
}

function describeRecoveryFailure(summary, prefix = 'Post-run RecoveryLog verification failed') {
  const parts = [];
  if (summary.pendingOrFailed > 0) {
    parts.push(`${summary.pendingOrFailed} unsettled entries`);
  }
  if (summary.unreachableLogs.length > 0) {
    parts.push(`unreachable RecoveryLog on ${summary.unreachableLogs.join(', ')}`);
  }
  if (summary.unresolvedConflicts > 0) {
    const scope = summary.unverifiedNodes.length > 0 ? ` on ${summary.unverifiedNodes.join(', ')}` : '';
    parts.push(`${summary.unresolvedConflicts} unresolved recovery conflict(s)${scope}`);
  }
  if (summary.catchingUpNodes.length > 0) {
    parts.push(`nodes still catching up: ${summary.catchingUpNodes.join(', ')}`);
  }
  return new Error(`${prefix}: ${parts.join('; ')}.`);
}

async function describeEnvironment(
  poolManager,
  config,
  replicationLabel,
  recoveryLabel,
  { harnessCommitOverride = '', appCommitOverride = '' } = {}
) {
  const versions = [];
  for (const nodeKey of ['central', 'odd', 'even']) {
    const [rows] = await poolManager.execute(nodeKey, 'SELECT VERSION() AS version');
    versions.push(`${nodeKey} ${rows[0].version}`);
  }
  let gitCommit = 'unknown';
  let gitCommitFull = 'unknown';
  try {
    gitCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
    gitCommitFull = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    // Not a git checkout (e.g. a deployed copy); leave as unknown.
  }
  const harnessCommitFull = harnessCommitOverride || process.env.HARNESS_COMMIT || gitCommitFull;
  const harnessCommit =
    harnessCommitFull && harnessCommitFull !== 'unknown'
      ? harnessCommitFull.slice(0, 7)
      : gitCommit;
  const deployedAppCommit =
    appCommitOverride || process.env.DEPLOYED_APP_COMMIT || gitCommit;

  return {
    generatedAt: new Date().toISOString(),
    gitCommit: harnessCommit,
    gitCommitFull: harnessCommitFull,
    harnessCommit,
    harnessCommitFull,
    deployedAppCommit,
    servingNodeId: config.nodeId,
    mysqlVersions: versions,
    lockTimeoutS: config.transactions.lockTimeoutS,
    replication: replicationLabel,
    recovery: recoveryLabel,
  };
}

async function runHarness(options, deps = {}) {
  const {
    loadConfig: loadConfigFn = loadConfig,
    createPoolManager: createPoolManagerFn = createPoolManager,
    createReplicationManager: createReplicationManagerFn = createReplicationManager,
    createRecoveryManager: createRecoveryManagerFn = createRecoveryManager,
    runners = CASE_RUNNERS,
    measureThroughput = measureIsolationLevelThroughput,
    removeFixtures: removeFixturesFn = removeFixtures,
    writeCaseReport: writeCaseReportFn = writeCaseReport,
    runUncoordinatedWritesCase: runUncoordinatedWritesCaseFn = runUncoordinatedWritesCase,
  } = deps;
  const config = loadConfigFn();
  assertAuthorizedTarget(config, options);
  const rawPoolManager = createPoolManagerFn(config);
  const poolManager = createTelemetryPoolManager(rawPoolManager);

  const roleC = createReplicationManagerFn({ config, poolManager });
  const recoveryManager = createRecoveryManagerFn({
    config,
    poolManager,
    logger: { log: () => {}, error: console.error },
  });
  const useStandIn = roleC.status === 'provisional';
  const inner = useStandIn
    ? createStandInReplicator({ poolManager, lockTimeoutS: config.transactions.lockTimeoutS })
    : roleC;
  const signals = createSignalingReplicator(inner);
  const probe = createIsolationProbe(poolManager);
  const coordinator = createTransactionCoordinator({
    config,
    poolManager: probe.poolManager,
    replicationManager: signals,
    recoveryManager,
  });
  if (
    typeof recoveryManager.attachCoordinator === 'function' &&
    typeof coordinator.withGlobalLocks === 'function'
  ) {
    recoveryManager.attachCoordinator(coordinator);
  }

  let sequence = 0;
  const ctx = {
    poolManager,
    telemetry: poolManager.telemetry || null,
    coordinator,
    signals,
    probe,
    runTag: `${Date.now().toString(36)}-${process.pid.toString(36)}`,
    next: () => {
      sequence += 1;
      return sequence;
    },
  };

  const runs = [];
  const baselineRuns = [];
  const benchmarks = [];
  const preservedBenchmarks = [];
  let environment = null;
  let runError = null;
  try {
    const preRecoveryStatus = await recoveryManager.getStatus();
    const preCatchUp =
      typeof recoveryManager.catchUpStatus === 'function'
        ? await recoveryManager.catchUpStatus(RECOVERY_NODES)
        : null;
    const preSummary = summarizeRecoveryStatus(preRecoveryStatus, preCatchUp);
    if (preSummary.hasFailure) {
      console.log(`Warning: ${describeRecoveryFailure(preSummary, 'Pre-run recovery state is not clean').message}`);
    }
    environment = await describeEnvironment(
      poolManager,
      config,
      useStandIn ? 'test stand-in (Role C replication not yet integrated)' : 'Role C replication module',
      recoveryManager.status === 'active' ? 'Role D recovery manager (wired)' : 'provisional recovery manager',
      {
        harnessCommitOverride: options.harnessCommit || '',
        appCommitOverride: options.appCommit || '',
      }
    );

    environment.runTag = ctx.runTag;
    environment.keepFixtures = options.keepFixtures;

    if (options.preserveCaseRuns) {
      const prior = JSON.parse(fs.readFileSync(options.preserveCaseRuns, 'utf8'));
      if (prior.caseNumber !== options.caseNumber || prior.target !== options.target) {
        throw new Error(
          `--preserve-case-runs file ${options.preserveCaseRuns} belongs to case ${prior.caseNumber} (${prior.target}), expected case ${options.caseNumber} (${options.target})`
        );
      }
      if (Array.isArray(prior.runs)) runs.push(...prior.runs);
      if (Array.isArray(prior.baselineRuns)) baselineRuns.push(...prior.baselineRuns);
      if (Array.isArray(prior.preservedBenchmarks)) {
        preservedBenchmarks.push(...prior.preservedBenchmarks);
      }
      if (Array.isArray(prior.benchmarks) && prior.benchmarks.length > 0) {
        preservedBenchmarks.push({
          archivedAt: new Date().toISOString(),
          environment: prior.environment || null,
          benchmarkSummaries: prior.benchmarkSummaries || null,
          selection: prior.selection || null,
          benchmarks: prior.benchmarks,
        });
      }
      console.log(
        `Preserved ${runs.length} existing SQL run(s) and ${preservedBenchmarks.length} prior benchmark archive(s) from ${options.preserveCaseRuns}.`
      );
    }

    if (!options.benchOnly) {
      const runner = runners[options.caseNumber];
      const parities = options.caseNumber === 3 ? ['odd', 'even'] : [null];
      for (const level of options.levels) {
        for (const placement of PLACEMENTS[options.caseNumber]) {
          for (let trial = 1; trial <= options.repeat; trial += 1) {
            for (const parity of parities) {
              try {
                const result = await runner(ctx, level, placement, parity);
                runs.push({ ...result, trial });
              } catch (err) {
                const errorCode = (err && (err.code || err.message)) || 'RUNNER_ERROR';
                const now = new Date().toISOString();
                runs.push({
                  case: options.caseNumber,
                  startedAt: now,
                  endedAt: now,
                  level,
                  placement: placement.id,
                  placementLabel: placement.label,
                  ...(parity ? { fragment: parity } : {}),
                  trial,
                  errorMessage: err && err.message,
                  overlapped: false,
                  consistent: false,
                  converged: false,
                  placedCorrectly: false,
                  valid: false,
                  error: errorCode,
                  ...(options.caseNumber === 2 ? { readers: [] } : {}),
                  ...(options.caseNumber === 3
                    ? { writers: [], serialized: false, lostUpdate: false, pass: false }
                    : {}),
                });
                runError = runError || err;
              }
              if (options.baseline && !placement.ops) {
                try {
                  baselineRuns.push({ ...(await runUncoordinatedWritesCaseFn(ctx, level, placement, parity)), trial });
                } catch (err) {
                  const errorCode = (err && (err.code || err.message)) || 'BASELINE_RUNNER_ERROR';
                  baselineRuns.push({
                    case: 3,
                    mode: 'uncoordinated',
                    level,
                    placement: placement.id,
                    placementLabel: placement.label,
                    ...(parity ? { fragment: parity } : {}),
                    trial,
                    errorMessage: err && err.message,
                    sameCopy: false,
                    aborted: [errorCode],
                    lostUpdate: false,
                    diverged: null,
                    writers: [],
                    finalValues: {},
                    error: errorCode,
                  });
                  runError = runError || err;
                }
              }
            }
          }
          console.log(
            `case ${options.caseNumber} ${level.padEnd(16)} ${placement.id} ${placement.label}: ${options.repeat} trial(s) done`
          );
        }
      }
    }
    if (options.bench) {
      const baseSeed = Number.isInteger(options.seed) ? options.seed : 20261206;
      for (let round = 1; round <= options.repeat; round += 1) {
        const rotatedLevels = rotateLevelsForRound(options.levels, round);
        for (let orderIdx = 0; orderIdx < rotatedLevels.length; orderIdx += 1) {
          const level = rotatedLevels[orderIdx];
          const runSeed = baseSeed + (round - 1) * 100 + orderIdx;
          const bench = await measureThroughput(ctx, level, {
            workers: options.workers,
            durationS: options.durationS,
            rows: options.hotRows,
            seed: runSeed,
            round,
            executionOrder: orderIdx + 1,
          });
          benchmarks.push({ ...bench, trial: round });
          console.log(
            `bench  round ${round} (#${orderIdx + 1}) ${level.padEnd(16)}: ` +
              `${bench.confirmedConsistentTps} confirmed tx/s (${bench.localCommitTps} local tx/s), ` +
              `p95 ${bench.p95Ms} ms, unconfirmed ${bench.unconfirmedPropagationWrites}, errors ${bench.errorTotal}`
          );
        }
      }
    }
    if (runError) throw runError;
  } catch (err) {
    runError = err;
    throw err;
  } finally {
    let cleanupError = null;
    let recoveryCheckError = null;
    let closeError = null;
    let reportError = null;

    try {
      if (options.keepFixtures) {
        console.log(`Kept fixtures for runTag ${ctx.runTag}; verify, then clean up with verify.js --cleanup.`);
      } else {
        const removed = await removeFixturesFn(poolManager, ctx.runTag);
        console.log(`Cleaned up ${removed} fixture rows for runTag ${ctx.runTag}.`);
      }
    } catch (err) {
      cleanupError = err;
      console.error(`Failed to clean up fixtures for runTag ${ctx.runTag}:`, err);
    }

    try {
      const postRecoveryStatus = await recoveryManager.getStatus();
      const postCatchUp =
        typeof recoveryManager.catchUpStatus === 'function'
          ? await recoveryManager.catchUpStatus(RECOVERY_NODES)
          : null;
      const postSummary = summarizeRecoveryStatus(postRecoveryStatus, postCatchUp);
      console.log(
        `Post-run RecoveryLog check: ${postSummary.pendingOrFailed} unsettled, ` +
          `${postSummary.unresolvedConflicts} unresolved conflict(s), ` +
          `${postSummary.unreachableLogs.length} unreachable log(s).`
      );
      if (postSummary.hasFailure) {
        recoveryCheckError = describeRecoveryFailure(postSummary);
      }
    } catch (err) {
      recoveryCheckError = err;
      console.error('Failed to check post-run RecoveryLog status:', err);
    } finally {
      try {
        recoveryManager.stop();
      } catch (err) {
        closeError = closeError || err;
        console.error('Failed to stop recovery manager:', err);
      } finally {
        try {
          await poolManager.close();
        } catch (err) {
          closeError = closeError || err;
          console.error('Failed to close DB pools:', err);
        }
      }
    }

    if (
      !cleanupError &&
      !closeError &&
      (!recoveryCheckError || runError) &&
      environment &&
      (runs.length > 0 || baselineRuns.length > 0 || benchmarks.length > 0)
    ) {
      try {
        const report = writeCaseReportFn({
          caseNumber: options.caseNumber,
          target: options.target,
          environment,
          runs,
          baselineRuns,
          benchmarks,
          preservedBenchmarks,
          repeat: options.repeat,
          basename: options.outputName,
        });
        console.log(`\n${runs.length} runs written to ${report.markdownPath}`);
        if (report.recordsPath) console.log(`Test records written to ${report.recordsPath} (and .csv)`);
        if (report.selection) console.log(`Selected isolation level: ${report.selection.selected}`);
      } catch (err) {
        reportError = err;
        console.error('Failed to write case report:', err);
      }
    }

    if (!runError) {
      if (cleanupError) throw cleanupError;
      if (recoveryCheckError) throw recoveryCheckError;
      if (closeError) throw closeError;
      if (reportError) throw reportError;
    }
  }
}

if (require.main === module) {
  let options;
  try {
    options = parseHarnessOptions(process.argv.slice(2));
  } catch (err) {
    console.error(`Usage error: ${err.message}`);
    process.exit(2);
  }
  runHarness(options).catch((err) => {
    console.error(`Concurrency harness failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseHarnessOptions,
  rotateLevelsForRound,
  assertAuthorizedTarget,
  summarizeRecoveryStatus,
  runHarness,
};
