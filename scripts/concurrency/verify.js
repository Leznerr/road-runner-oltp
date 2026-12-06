#!/usr/bin/env node
'use strict';

/**
 * Independent check of a Case 3 report (harness or HTTP), on fresh connections:
 *
 *   npm run test:concurrency:verify -- --report validation/concurrency/case3_local.json [--cleanup]
 *
 * For every trial it reads the order straight from central, odd and even and checks
 * that central and the home fragment hold the expected final row, all five fields when the
 * report recorded them (or that the row is gone from both), and that it never appears on
 * the wrong fragment.
 * Needs a report made with --keep-fixtures. --cleanup then removes the run's fixtures.
 * Remote databases need --target cloud --allow-remote, exactly like the harness.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadConfig } = require('../../src/config');
const { createPoolManager, getRecordPlacement } = require('../../src/db');
const { FIXTURE_PREFIX, removeFixtures } = require('./fixtures');
const { LEVEL_CODES, markdownTable } = require('./report');
const { orderRow } = require('./cases');
const { assertAuthorizedTarget } = require('./run');

const NODES = Object.freeze(['central', 'odd', 'even']);

function parseVerifyOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      report: { type: 'string' },
      target: { type: 'string', default: 'local' },
      'allow-remote': { type: 'boolean', default: false },
      cleanup: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (!values.report) throw new Error('--report <case3 report .json> is required');
  if (!['local', 'cloud'].includes(values.target)) throw new Error('--target must be local or cloud');
  return { report: values.report, target: values.target, allowRemote: values['allow-remote'], cleanup: values.cleanup };
}

/** What each node must hold for one trial: a value, null (absent) or undefined (not checked). */
function expectationsFor(run) {
  const { fragmentNode } = getRecordPlacement(run.orderId);
  const wrongFragment = fragmentNode === 'odd' ? 'even' : 'odd';
  const expected = { [wrongFragment]: null };
  if (run.mode === 'uncoordinated') {
    expected.central = run.finalValues.central;
    expected[fragmentNode] = run.finalValues[fragmentNode];
  } else {
    const value = run.expected.exists ? run.expected.deliveryRiderId : null;
    expected.central = value;
    expected[fragmentNode] = value;
  }
  const expectedRow = run.mode !== 'uncoordinated' && run.expected.exists && run.expected.row ? run.expected.row : null;
  return { fragmentNode, wrongFragment, expected, expectedRow };
}

function differingFields(row, want) {
  const got = orderRow(row);
  return Object.keys(want).filter((k) => String(got[k]) !== String(want[k]));
}

function checkTrial(run, rows, runTag) {
  const { fragmentNode, wrongFragment, expected, expectedRow } = expectationsFor(run);
  const problems = [];
  for (const node of NODES) {
    const row = rows[node];
    const want = expected[node];
    const got = row ? Number(row.deliveryRiderId) : null;
    if (row && runTag && !String(row.orderNumber).startsWith(`${FIXTURE_PREFIX}${runTag}-`)) {
      problems.push(`${node} row ${run.orderId} is not this run's fixture`);
    } else if (node === wrongFragment && row) {
      problems.push(`present on the wrong fragment (${node})`);
    } else if (want === null && row) {
      problems.push(`${node} still has the row (${got})`);
    } else if (want !== null && want !== undefined && got !== Number(want)) {
      problems.push(`${node} has ${row ? got : 'no row'}, expected ${want}`);
    } else if (expectedRow && row && node !== wrongFragment) {
      const fields = differingFields(row, expectedRow);
      if (fields.length) problems.push(`${node} differs from the expected row in ${fields.join(', ')}`);
    }
  }
  return {
    id: run.testId || `${run.mode === 'uncoordinated' ? 'C3B' : 'C3'}-${LEVEL_CODES[run.level] || run.level}-${run.placement}-${run.fragment || fragmentNode}-T${run.trial}`,
    orderId: run.orderId,
    homeFragment: fragmentNode,
    expected,
    actual: Object.fromEntries(NODES.map((n) => [n, rows[n] ? Number(rows[n].deliveryRiderId) : null])),
    actualRows: Object.fromEntries(NODES.map((n) => [n, orderRow(rows[n])])),
    fiveFieldsChecked: Boolean(expectedRow) || !(run.expected && run.expected.exists),
    pass: problems.length === 0,
    problems,
  };
}

function trialsOf(report) {
  return [...(report.runs || []), ...(report.baselineRuns || [])].filter((r) => !r.error && r.orderId);
}

async function readRows(poolManager, orderId) {
  const rows = {};
  for (const node of NODES) {
    const [found] = await poolManager.execute(
      node,
      'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
      [orderId]
    );
    rows[node] = found[0] || null;
  }
  return rows;
}

function writeVerification(reportPath, report, results, verifiedAt) {
  const base = reportPath.replace(/\.json$/, '');
  const passed = results.filter((r) => r.pass).length;
  const cell = (v) => (v === null ? 'absent' : v === undefined ? '—' : v);
  fs.writeFileSync(`${base}_verify.json`, JSON.stringify({ verifiedAt, source: path.basename(reportPath), results }, null, 2) + '\n');
  fs.writeFileSync(
    `${base}_verify.md`,
    [
      `# Independent verification of ${path.basename(reportPath)}`,
      '',
      `Verified ${verifiedAt} on fresh connections to central, odd and even (runTag \`${report.environment.runTag}\`). ` +
        `Run generated ${report.environment.generatedAt} from commit \`${report.environment.gitCommit}\`.`,
      `${passed}/${results.length} trials verified. ` +
        `${results.filter((r) => r.fiveFieldsChecked).length}/${results.length} compared all five Orders fields ` +
        '(id, orderNumber, userId, deliveryDate, deliveryRiderId) or confirmed the row is absent; ' +
        'the rest predate five-field recording and were checked on deliveryRiderId and orderNumber only.',
      '',
      markdownTable(
        ['Trial', 'Order', 'Home fragment', 'Expected (central / home / wrong)', 'Actual central / odd / even', 'Five fields', 'Result'],
        results.map((r) => [
          r.id,
          r.orderId,
          r.homeFragment,
          `${cell(r.expected.central)} / ${cell(r.expected[r.homeFragment])} / absent`,
          NODES.map((n) => cell(r.actual[n])).join(' / '),
          r.fiveFieldsChecked ? 'yes' : 'no',
          r.pass ? 'Pass' : `Fail: ${r.problems.join('; ')}`,
        ])
      ),
      '',
    ].join('\n')
  );
  return { markdownPath: `${base}_verify.md`, passed };
}

async function verify(options) {
  const reportPath = path.resolve(options.report);
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const runTag = report.environment && report.environment.runTag;
  if (!runTag) throw new Error('The report has no runTag; rerun the harness with this version and --keep-fixtures.');
  if (report.target && report.target !== options.target) {
    throw new Error(`The report is for --target ${report.target}; pass the same target.`);
  }

  const config = loadConfig();
  assertAuthorizedTarget(config, options);
  const poolManager = createPoolManager(config);
  try {
    const results = [];
    for (const run of trialsOf(report)) {
      results.push(checkTrial(run, await readRows(poolManager, run.orderId), runTag));
    }
    const verifiedAt = new Date().toISOString();
    const { markdownPath, passed } = writeVerification(reportPath, report, results, verifiedAt);
    console.log(`${passed}/${results.length} trials verified; written to ${markdownPath}`);
    if (passed !== results.length) {
      if (!report.environment.keepFixtures) console.log('Hint: the report was made without --keep-fixtures.');
      process.exitCode = 1;
    }
    if (options.cleanup) {
      console.log(`Removed ${await removeFixtures(poolManager, runTag)} fixture rows for runTag ${runTag}.`);
    }
  } finally {
    await poolManager.close();
  }
}

if (require.main === module) {
  let options;
  try {
    options = parseVerifyOptions(process.argv.slice(2));
  } catch (err) {
    console.error(`Usage error: ${err.message}`);
    process.exit(2);
  }
  verify(options).catch((err) => {
    console.error(`Verification failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parseVerifyOptions, expectationsFor, checkTrial, trialsOf };
