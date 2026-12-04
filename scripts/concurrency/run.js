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
      baseline: { type: 'boolean', default: false },
      'keep-fixtures': { type: 'boolean', default: false },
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
  if (values.baseline && caseNumber !== 3) throw new Error('--baseline applies to --case 3 only');

  return {
    caseNumber,
    levels: levelKeys.map((k) => LEVELS[k]),
    target: values.target,
    allowRemote: values['allow-remote'],
    bench: values.bench,
    durationS,
    workers,
    hotRows,
    repeat,
    baseline: values.baseline,
    keepFixtures: values['keep-fixtures'],
  };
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

function countUnsettledRecoveryEntries(status) {
  let total = 0;
  for (const log of (status && status.logs) || []) {
    for (const c of log.counts || []) {
      if (c.status === 'pending' || c.status === 'failed') {
        total += Number(c.count) || 0;
      }
    }
  }
  return total;
}

async function describeEnvironment(poolManager, config, replicationLabel, recoveryLabel) {
  const versions = [];
  for (const nodeKey of ['central', 'odd', 'even']) {
    const [rows] = await poolManager.execute(nodeKey, 'SELECT VERSION() AS version');
    versions.push(`${nodeKey} ${rows[0].version}`);
  }
  let gitCommit = 'unknown';
  try {
    gitCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    // Not a git checkout (e.g. a deployed copy); leave as unknown.
  }
  return {
    generatedAt: new Date().toISOString(),
    gitCommit,
    servingNodeId: config.nodeId,
    mysqlVersions: versions,
    lockTimeoutS: config.transactions.lockTimeoutS,
    replication: replicationLabel,
    recovery: recoveryLabel,
  };
}

/** Keeps the harness going when one trial throws, recording the raw error as a failed run. */
async function runRecordingFailure(run, { level, placement, parity, trial, mode }) {
  try {
    return { ...(await run()), trial };
  } catch (err) {
    console.log(`  trial ${trial} ${placement.id}${parity ? ` ${parity}` : ''} at ${level} threw ${err.code || 'ERROR'}: ${err.message}`);
    return {
      ...(mode ? { mode } : {}),
      level,
      placement: placement.id,
      placementLabel: placement.label,
      fragment: parity,
      trial,
      failedAt: new Date().toISOString(),
      error: { code: err.code || 'ERROR', message: err.message },
      pass: false,
    };
  }
}

async function runHarness(options) {
  const config = loadConfig();
  assertAuthorizedTarget(config, options);
  const poolManager = createPoolManager(config);

  const roleC = createReplicationManager({ config, poolManager });
  const recoveryManager = createRecoveryManager({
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
  try {
    const preRecoveryStatus = await recoveryManager.getStatus();
    const preUnsettled = countUnsettledRecoveryEntries(preRecoveryStatus);
    if (preUnsettled > 0) {
      console.log(`Warning: ${preUnsettled} unsettled RecoveryLog entry(ies) existed before this run.`);
    }
    const environment = await describeEnvironment(
      poolManager,
      config,
      useStandIn ? 'test stand-in (Role C replication not yet integrated)' : 'Role C replication module',
      recoveryManager.status === 'active' ? 'Role D recovery manager (wired)' : 'provisional recovery manager'
    );

    environment.runTag = ctx.runTag;
    environment.keepFixtures = options.keepFixtures;
    const runner = CASE_RUNNERS[options.caseNumber];
    const parities = options.caseNumber === 3 ? ['odd', 'even'] : [null];
    for (const level of options.levels) {
      for (const placement of PLACEMENTS[options.caseNumber]) {
        for (let trial = 1; trial <= options.repeat; trial += 1) {
          for (const parity of parities) {
            runs.push(await runRecordingFailure(() => runner(ctx, level, placement, parity), { level, placement, parity, trial }));
            if (options.baseline && !placement.ops) {
              baselineRuns.push(
                await runRecordingFailure(() => runUncoordinatedWritesCase(ctx, level, placement, parity), {
                  level, placement, parity, trial, mode: 'uncoordinated',
                })
              );
            }
          }
        }
        console.log(
          `case ${options.caseNumber} ${level.padEnd(16)} ${placement.id} ${placement.label}: ${options.repeat} trial(s) done`
        );
      }
      if (options.bench) {
        for (let trial = 1; trial <= options.repeat; trial += 1) {
          const bench = await measureIsolationLevelThroughput(ctx, level, {
            workers: options.workers,
            durationS: options.durationS,
            rows: options.hotRows,
          });
          benchmarks.push({ ...bench, trial });
          console.log(
            `bench  ${level.padEnd(16)} trial ${trial}: ${bench.txPerSecond} tx/s, p95 ${bench.p95Ms} ms, errors ${bench.errorTotal}`
          );
        }
      }
    }

    const report = writeCaseReport({
      caseNumber: options.caseNumber,
      target: options.target,
      environment,
      runs,
      baselineRuns,
      benchmarks,
      repeat: options.repeat,
    });
    console.log(`\n${runs.length} runs written to ${report.markdownPath}`);
    if (report.recordsPath) console.log(`Test records written to ${report.recordsPath} (and .csv)`);
    if (report.selection) console.log(`Selected isolation level: ${report.selection.selected}`);
  } finally {
    if (options.keepFixtures) {
      console.log(`Kept fixtures for runTag ${ctx.runTag}; verify, then clean up with verify.js --cleanup.`);
    } else {
      const removed = await removeFixtures(poolManager, ctx.runTag);
      console.log(`Cleaned up ${removed} fixture rows for runTag ${ctx.runTag}.`);
    }
    const postRecoveryStatus = await recoveryManager.getStatus().catch(() => null);
    if (postRecoveryStatus) {
      const postUnsettled = countUnsettledRecoveryEntries(postRecoveryStatus);
      console.log(`Post-run unsettled RecoveryLog entries: ${postUnsettled}`);
    }
    recoveryManager.stop();
    await poolManager.close();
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
  assertAuthorizedTarget,
  runHarness,
};
