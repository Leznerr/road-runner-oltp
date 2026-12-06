#!/usr/bin/env node
'use strict';

/**
 * Re-judges a stored Case 3 report with the current PASS rules, without touching the database
 * or the original files:
 *
 *   node scripts/concurrency/rescore.js --report validation/concurrency/case3_cloud.json
 *
 * Writes <report>_rescored.{json,md} and <report>_rescored_records.{md,csv}. Trials recorded
 * before five-field capture keep fiveFieldsChecked=false; their copies were still compared
 * row-for-row against each other (copiesEqual) but not against an expected five-field row.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { judgeCase3Trial } = require('./cases');
const { writeCaseReport } = require('./report');

function rescoreRuns(runs) {
  return runs.map((r) => (r.error || r.mode === 'uncoordinated' ? r : { ...r, ...judgeCase3Trial(r) }));
}

function rescoreReport(report, sourceName, rescoredAt) {
  const runs = rescoreRuns(report.runs || []);
  const changed = runs.filter((r, i) => !r.error && r.pass !== report.runs[i].pass).length;
  return {
    runs,
    changed,
    environment: { ...report.environment, rescoredAt, rescoredFrom: sourceName },
  };
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { report: { type: 'string' } }, strict: true });
  if (!values.report) throw new Error('--report <case3 report .json> is required');
  const source = path.resolve(values.report);
  const report = JSON.parse(fs.readFileSync(source, 'utf8'));
  if (report.caseNumber !== 3) throw new Error('rescore applies to Case 3 reports only');
  const rescoredAt = new Date().toISOString();
  const { runs, changed, environment } = rescoreReport(report, path.basename(source), rescoredAt);
  const basename = `${path.basename(source, '.json')}_rescored`;
  const written = writeCaseReport({
    caseNumber: 3,
    target: report.target,
    environment,
    runs,
    baselineRuns: report.baselineRuns || [],
    repeat: report.repeat,
    outDir: path.dirname(source),
    basename,
  });
  const md = fs.readFileSync(written.markdownPath, 'utf8').split('\n');
  md.splice(
    1,
    0,
    '',
    `Re-scored ${rescoredAt} from \`${path.basename(source)}\` with the current PASS rules; no trial was re-run and the ` +
      `original files are unchanged. ${changed} verdict(s) changed. These trials predate five-field capture, so their ` +
      'copies were compared row-for-row with each other but against the expected deliveryRiderId only.'
  );
  fs.writeFileSync(written.markdownPath, md.join('\n'));
  const passed = runs.filter((r) => !r.error && r.mode !== 'uncoordinated' && r.pass).length;
  const total = runs.filter((r) => r.mode !== 'uncoordinated').length;
  console.log(`${passed}/${total} trials pass under the current rules (${changed} changed); written to ${written.markdownPath}`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`Rescore failed: ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { rescoreRuns, rescoreReport };
