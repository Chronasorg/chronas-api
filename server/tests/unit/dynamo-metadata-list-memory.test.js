import { expect } from 'chai';

import { setupDynamoLocal, teardownDynamoLocal, seedTable, clearTable } from '../helpers/dynamodb-local.js';
import { prepareForWrite } from '../../models/dynamo/compression.js';
import DynamoQuery from '../../models/dynamo/dynamo-query.js';

// Scan-backed metadata lists filter, sort and page an index of the fields
// they need, read with one projected Scan per process and hour, then load
// full items for the requested page (2026-10-28: a scan that returned full
// `ap` items held 268 MB of heap, and three at once ended the process).
// These tests pin the results and the bounds.

const TABLE = 'chronas-metadata';

let MetadataDynamo;
let clearMetadataCaches;
const ops = { counts: {}, scanInputs: [], inFlight: {}, maxInFlight: {}, delayMs: 0 };

before(async function () {
  this.timeout(15000);
  await setupDynamoLocal();
  const mod = await import('../../models/dynamo/metadata.dynamo.js');
  MetadataDynamo = mod.default;
  ({ clearMetadataCaches } = mod);
});

after(async () => {
  await teardownDynamoLocal();
});

// Wrapped per test: other test files replace the shared doc client. Counts
// commands, and how many of a kind were in flight at once; `delayMs` holds
// each Scan and BatchGet that long, so that loads overlap.
function instrument({ delayMs = 0 } = {}) {
  const docClient = globalThis.__TEST_DYNAMO_DOC_CLIENT;
  ops.counts = {};
  ops.scanInputs = [];
  ops.inFlight = {};
  ops.maxInFlight = {};
  ops.delayMs = delayMs;
  if (docClient.__listMemoryWrapped) return;
  const realSend = docClient.send.bind(docClient);
  docClient.send = async (command, ...rest) => {
    const name = command?.constructor?.name || 'Unknown';
    ops.counts[name] = (ops.counts[name] || 0) + 1;
    if (name !== 'ScanCommand' && name !== 'BatchGetCommand') return realSend(command, ...rest);
    if (name === 'ScanCommand') ops.scanInputs.push(command.input);
    ops.inFlight[name] = (ops.inFlight[name] || 0) + 1;
    ops.maxInFlight[name] = Math.max(ops.maxInFlight[name] || 0, ops.inFlight[name]);
    try {
      if (ops.delayMs) await new Promise(resolve => setTimeout(resolve, ops.delayMs));
      return await realSend(command, ...rest);
    } finally {
      ops.inFlight[name]--;
    }
  };
  docClient.__listMemoryWrapped = true;
}

// Province-timeline shaped items: year-keyed one-entry maps.
function timeline(seed) {
  return {
    capital: [{ '-200': `cap${seed}` }, { 500: `mid${seed}` }, { 1000: `late${seed}` }],
    ruler: [{ 1: `r${seed}` }, { 800: `k${seed}` }]
  };
}

const ITEMS = [
  { _id: 'tt_b', type: 'tt', score: 3, name: 'Bravo', coo: [1, 2], data: timeline(1) },
  { _id: 'tt_a', type: 'tt', score: 3, name: 'Alpha', data: timeline(2) },
  { _id: 'tt_top', type: 'tt', score: 9, name: 'Top', coo: [3, 4], data: timeline(3) },
  { _id: 'tt_low', type: 'tt', score: 1, name: 'Low', coo: [5], data: timeline(4) },
  { _id: 'tt_none', type: 'tt', name: 'No score', data: timeline(5) },
  { _id: 'other', type: 'zz', score: 100, name: 'Other type', data: { a: 1 } },
  { _id: 'nodata', type: 'yy', score: 50, name: 'No data' }
];
// Large enough to be stored gzip-compressed, like `provinces`.
const BIG = { _id: 'tt_big', type: 'tt', score: 5, name: 'Big', data: { blob: 'x'.repeat(120 * 1024) } };

describe('MetadataDynamo scan-backed lists (bounded memory)', () => {
  beforeEach(async function () {
    this.timeout(10000);
    await clearTable(TABLE);
    await seedTable(TABLE, [...ITEMS, prepareForWrite(BIG)]);
    clearMetadataCaches();
    instrument();
  });

  it('reads the index with one Scan of the fields the lists filter, sort and page by', async () => {
    await MetadataDynamo.list({ type: 'tt' });
    expect(ops.scanInputs).to.have.length(1);
    const [input] = ops.scanInputs;
    const fields = input.ProjectionExpression.split(', ').map(n => input.ExpressionAttributeNames[n]);
    expect(fields).to.have.members(['_id', 'name', 'score', 'coo', 'type', 'subtype', 'year', 'wiki']);
    expect(input).to.not.have.property('FilterExpression');
  });

  it('pages by score (highest first, then _id), with full and decoded items', async () => {
    const page = await MetadataDynamo.list({ type: 'tt', start: 0, end: 4 });
    expect(page.map(i => i._id)).to.deep.equal(['tt_top', 'tt_big', 'tt_a', 'tt_b']);
    expect(page[0].data).to.deep.equal(timeline(3));
    expect(page[0].coo).to.deep.equal([3, 4]);
    expect(page[1].data.blob).to.have.length(120 * 1024);
    expect(page[1]).to.not.have.property('dataCompressed');

    const next = await MetadataDynamo.list({ type: 'tt', start: 4, end: 4 });
    expect(next.map(i => i._id)).to.deep.equal(['tt_low', 'tt_none']);
  });

  it('serves later pages from the cached list without scanning again', async () => {
    await MetadataDynamo.list({ type: 'tt', start: 0, end: 2 });
    const scans = ops.counts.ScanCommand;
    const page = await MetadataDynamo.list({ type: 'tt', start: 2, end: 2 });
    expect(page.map(i => i._id)).to.deep.equal(['tt_a', 'tt_b']);
    expect(ops.counts.ScanCommand).to.equal(scans);
  });

  it('keeps search results as an id list without loading items', async () => {
    const ids = await MetadataDynamo.list({ type: 'tt', search: 'a' });
    expect(ids).to.deep.equal(['tt_a', 'tt_b']);
    expect(ops.counts.BatchGetCommand || 0).to.equal(0);
  });

  it('keeps the geo filter', async () => {
    const page = await MetadataDynamo.list({ type: 'tt', mustGeo: 'true' });
    expect(page.map(i => i._id)).to.deep.equal(['tt_top', 'tt_b']);
  });

  it('loads at most 1000 full items for one page', async function () {
    this.timeout(20000);
    const many = Array.from({ length: 1005 }, (_, i) => ({ _id: `cap_${String(i).padStart(4, '0')}`, type: 'cap', score: i }));
    await seedTable(TABLE, many);
    expect(await MetadataDynamo.list({ type: 'cap', start: 0, end: 5000 })).to.have.length(1000);
    // A negative end counts from the back of the list; still capped.
    expect(await MetadataDynamo.list({ type: 'cap', start: 0, end: -1 })).to.have.length(1000);
    expect(await MetadataDynamo.list({ type: 'cap', start: 1000, end: 10 })).to.have.length(5);
  });

  it('shares one scan and one page load between identical concurrent requests', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => MetadataDynamo.list({ type: 'tt', end: 3 })));
    expect(ops.counts.ScanCommand).to.equal(1);
    expect(ops.counts.BatchGetCommand).to.equal(1);
    for (const r of results) expect(r.map(i => i._id)).to.deep.equal(['tt_top', 'tt_big', 'tt_a']);
  });

  it('distinct scan-backed lists share one Scan, and load their pages at most two at once', async () => {
    instrument({ delayMs: 20 });
    const queries = [
      { type: 'tt' }, { type: 'zz' }, { type: 'yy' }, { year: 1000 }, { type: 'tt', search: 'o' },
      { wiki: 'x' }, { type: 'tt', end: 2 }, { discover: true }, { subtype: 'ew' }, { start: 0, end: 3 }
    ];
    await Promise.all(queries.map(q => MetadataDynamo.list(q)));
    expect(ops.counts.ScanCommand).to.equal(1);
    expect(ops.counts.BatchGetCommand).to.be.at.least(5);
    expect(ops.maxInFlight.BatchGetCommand).to.equal(2);
  });

  it('plain list: the whole table in list order, data cut to 200 characters, no error without data', async () => {
    const all = await MetadataDynamo.list({ start: 0, end: 20 });
    expect(all.map(i => i._id)).to.deep.equal(['other', 'nodata', 'tt_top', 'tt_big', 'tt_a', 'tt_b', 'tt_low', 'tt_none']);
    expect(all.find(i => i._id === 'nodata').data).to.equal('');
    expect(all.find(i => i._id === 'other').data).to.equal('{"a":1}');
    const big = all.find(i => i._id === 'tt_big');
    expect(big.data).to.have.length(203);
    expect(big.data.endsWith('...')).to.equal(true);
    expect(big).to.not.have.property('dataCompressed');

    expect((await MetadataDynamo.list({ start: 1, end: 6 })).map(i => i._id)).to.deep.equal(all.slice(1, 7).map(i => i._id));
    // start and end as the Scan query took them: a start below 1 reads from
    // the beginning, an end that isn't a positive integer is 50 items.
    expect((await MetadataDynamo.list({ start: -3, end: 2 })).map(i => i._id)).to.deep.equal(['other', 'nodata']);
    expect(await MetadataDynamo.list({ start: 0, end: 0 })).to.have.length(all.length);
    expect(ops.counts.ScanCommand).to.equal(1);
  });

  it('plain list: at most 1000 full items for one page, from anywhere in the table', async function () {
    this.timeout(20000);
    const many = Array.from({ length: 1205 }, (_, i) => ({ _id: `cap_${String(i).padStart(4, '0')}`, type: 'cap', score: -i }));
    await seedTable(TABLE, many);
    instrument();
    const page = await MetadataDynamo.list({ start: 0, end: 5000 });
    expect(page).to.have.length(1000);
    expect(ops.counts.BatchGetCommand).to.equal(10);
    // 7 items with a higher score, the 1205 `cap` items, then the one without a score.
    const tail = await MetadataDynamo.list({ start: 1210, end: 10 });
    expect(tail.map(i => i._id)).to.deep.equal(['cap_1203', 'cap_1204', 'tt_none']);
  });
});

describe('DynamoQuery.project()', () => {
  it('adds a ProjectionExpression next to the filter names', () => {
    const Model = { tableName: 'chronas-metadata', name: 'M' };
    const params = new DynamoQuery(Model, { type: 'e' }).project(['_id', 'score'])._buildParams({ select: 'ALL' });
    expect(params.ProjectionExpression).to.equal('#__p0, #__p1');
    expect(params.ExpressionAttributeNames).to.include({ '#__p0': '_id', '#__p1': 'score', '#type': 'type' });
    expect(params.FilterExpression).to.equal('#type = :v0');
  });

  it('leaves counts without a projection', () => {
    const Model = { tableName: 'chronas-metadata', name: 'M' };
    const params = new DynamoQuery(Model, {}).project(['_id'])._buildParams({ select: 'COUNT' });
    expect(params.Select).to.equal('COUNT');
    expect(params).to.not.have.property('ProjectionExpression');
  });
});
