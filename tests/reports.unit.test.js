'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createReportService, parseReportQuery } = require('../src/reports');
const NODES = ['central', 'odd', 'even'];
const row = (id, patch = {}) => ({ id, orderNumber: `ORDER-${id}`, userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 5, ...patch });
const a = row(1), b = row(2, { deliveryDate: '2026-12-02', deliveryRiderId: 10 }), c = row(3);
const good = { central: [a,b,c], odd: [a,c], even: [b] };
function service(data, nodeId = 'central') {
  const calls = [];
  const report = createReportService({config:{nodeId},poolManager:{
    async execute(node, sql, params) {
      calls.push(node);
      assert.match(sql, /^SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders ORDER BY id$/);
      assert.deepEqual(params, []);
      if (!Object.hasOwn(data,node)) throw Object.assign(new Error('fixture connection unavailable'),{code:'ECONNREFUSED'});
      if (data[node] instanceof Error) throw data[node];
      return [data[node], []];
    },
    secrets: () => [],
  }});
  return {report, calls};
}
const generate = (data, type) => service(data).report.generateReport({type});

test('valid report types, default summary, invalid repeated/nested types', () => {
  assert.equal(parseReportQuery().type,'summary');
  for(const type of ['summary','integrity','delivery']) assert.equal(parseReportQuery({type}).type,type);
  for(const type of ['bad',['summary','delivery'],{x:'summary'}]) assert.throws(()=>parseReportQuery({type}), {status:400});
});
test('summary counts logical orders once and reports physical replica counts', async () => {
  const {report,calls}=service(good,'odd');
  const text=await report.generateReport();
  assert.match(text,/Serving application: odd/);
  assert.match(text,/Integrity status: MATCH OBSERVED/);
  assert.match(text,/Total logical orders: 3\nOdd orders: 2\nEven orders: 1/);
  assert.match(text,/central: 3\nodd: 2\neven: 1/);
  assert.deepEqual(calls.sort(),[...NODES].sort());
});
test('healthy integrity checks all rows and placement', async () => {
  const text=await generate(good,'integrity');
  assert.match(text,/Integrity status: MATCH OBSERVED/);
  assert.equal([...text.matchAll(/Missing on fragment: 0/g)].length,2);
  assert.equal([...text.matchAll(/Mismatched rows: 0/g)].length,2);
  assert.match(text,/Odd\/even overlapping IDs: 0/);
});
test('delivery groups by date and rider with no duplicate counts', async () => {
  const text=await generate(good,'delivery');
  assert.match(text,/Total logical orders: 3/);
  assert.match(text,/2026-12-01 \| 2\n2026-12-02 \| 1/);
  assert.match(text,/Rider ID \| Orders\n5 \| 2\n10 \| 1/);
});
test('all three reports handle an empty dataset', async () => {
  const empty={central:[],odd:[],even:[]};
  assert.match(await generate(empty,'summary'),/Total logical orders: 0/);
  assert.match(await generate(empty,'integrity'),/Integrity status: MATCH OBSERVED/);
  const text=await generate(empty,'delivery');
  assert.match(text,/Total logical orders: 0/);
  assert.match(text,/No orders in selected source/);
});
test('integrity reports missing, extra, incorrect parity, overlap and all mismatched fields', async () => {
  const text=await generate({central:[a,b,c],odd:[row(1,{orderNumber:'OTHER',userId:2,deliveryDate:'2026-12-03',deliveryRiderId:9}),b,row(5)],even:[b]},'integrity');
  assert.match(text,/Integrity status: DIVERGENCE OBSERVED/);
  assert.match(text,/Wrong-parity rows: 1 \(sample IDs: 2\)/);
  assert.match(text,/Missing on fragment: 1 \(sample IDs: 3\)/);
  assert.match(text,/Extra on fragment \(not on central\): 1 \(sample IDs: 5\)/);
  assert.match(text,/Mismatched rows: 1 \(sample IDs: 1\)/);
  for(const field of ['orderNumber','userId','deliveryDate','deliveryRiderId']) assert.match(text,new RegExp(field+' mismatches: 1'));
  assert.match(text,/Odd\/even overlapping IDs: 1/);
});
test('central divergence warns without treating fragment-only rows as current truth', async () => {
  const text=await generate({central:[a],odd:[a,c],even:[]},'summary');
  assert.match(text,/DIVERGENCE OBSERVED/);
  assert.match(text,/Total logical orders: 1/);
  assert.match(text,/not a reconciled global truth/);
});
test('central outage: fallback uses both correctly placed fragments', async () => {
  const text=await generate({odd:[a,c],even:[b]},'summary');
  assert.match(text,/Unavailable nodes: central/);
  assert.match(text,/Logical data source: odd \+ even fragments/);
  assert.match(text,/Total logical orders: 3/);
  assert.match(text,/INCONCLUSIVE/);
});
test('central outage with misplaced replica does not double count', async () => {
  const text=await generate({odd:[a,b,c],even:[b]},'summary');
  assert.match(text,/DIVERGENCE OBSERVED \(partial checks\)/);
  assert.match(text,/Excluded invalid\/misplaced fallback rows: 1/);
  assert.match(text,/Total logical orders: 3/);
});
test('central and one fragment unavailable: partial counts cannot be global totals', async () => {
  const text=await generate({odd:[a,c]},'summary');
  assert.match(text,/PARTIAL KEYSPACE/);
  assert.match(text,/counts are not global totals/);
  assert.match(text,/Total logical orders: 2/);
});
test('central available, fragment unavailable: integrity unknown, not zero', async () => {
  const text=await generate({central:[a,b,c],odd:[a,c]},'integrity');
  assert.match(text,/Unavailable nodes: even/);
  assert.match(text,/Missing, extra and mismatched rows: UNKNOWN/);
  assert.match(text,/Odd\/even overlapping IDs: UNKNOWN/);
  assert.match(text,/INCONCLUSIVE/);
});
test('all unavailable returns a sanitized 503', async () => {
  await assert.rejects(generate({},'summary'),{status:503,code:'DB_UNAVAILABLE'});
});
test('schema or authentication failures are not treated as normal outages', async () => {
  for(const code of ['ER_NO_SUCH_TABLE','ER_ACCESS_DENIED_ERROR']) {
    await assert.rejects(generate({...good,even:Object.assign(new Error('fixture failure'),{code})},'summary'),{code});
  }
});
test('invalid report type does not query any database', async () => {
  const {report,calls}=service(good);
  await assert.rejects(report.generateReport({type:'bad'}),{status:400});
  assert.equal(calls.length,0);
});
test('invalid IDs are flagged and excluded from fallback', async () => {
  const text=await generate({odd:[row(-1),a],even:[b]},'summary');
  assert.match(text,/DIVERGENCE OBSERVED/);
  assert.match(text,/Excluded invalid\/misplaced fallback rows: 1/);
  assert.match(text,/Total logical orders: 2/);
});
