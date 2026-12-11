import { expect } from 'chai';
import { BatchGetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

import { setupDynamoLocal, teardownDynamoLocal, seedTable, clearTable } from '../helpers/dynamodb-local.js';
import { prepareForWrite, decodeFromRead } from '../../models/dynamo/compression.js';
import { trackDataAge, dataReadAt } from '../../helpers/edge-cache.js';

// The scan-backed metadata lists (a type, year, wiki, search or subtype
// without the keys of a GSI query, discover, and the plain list) are served
// from an index of the whole table that each process reads with one Scan per
// hour, and the init dictionaries (`f` lists) from one cache entry per id.
// These tests compare the results with the implementation they replace, and
// pin that many distinct requests neither scan the table again nor
// evict what chronas.org needs.

const TABLE = 'chronas-metadata';
const MINUTE = 60 * 1000;

let MetadataDynamo;
let mod;
const ops = { counts: {}, scanInputs: [], delayMs: 0 };

before(async function () {
  this.timeout(15000);
  await setupDynamoLocal();
  mod = await import('../../models/dynamo/metadata.dynamo.js');
  MetadataDynamo = mod.default;
});

after(async () => {
  await teardownDynamoLocal();
});

// Wrapped per test, as other test files replace the shared doc client.
// `holdIds`: BatchGet answers leave these keys unprocessed, as DynamoDB does
// under throttling (batchGetWithRetry asks again, and gets the same answer).
// `gates`: { id: promise }, the first BatchGet with that key waits for it.
function instrument({ delayMs = 0, holdIds = [], gates = {} } = {}) {
  const docClient = globalThis.__TEST_DYNAMO_DOC_CLIENT;
  ops.counts = {};
  ops.scanInputs = [];
  ops.batchKeys = [];
  ops.delayMs = delayMs;
  ops.holdIds = holdIds;
  ops.gates = { ...gates };
  if (docClient.__indexWrapped) return;
  const realSend = docClient.send.bind(docClient);
  docClient.send = async (command, ...rest) => {
    const name = command?.constructor?.name || 'Unknown';
    ops.counts[name] = (ops.counts[name] || 0) + 1;
    if (name === 'ScanCommand') ops.scanInputs.push(command.input);
    if (name === 'BatchGetCommand') {
      const keys = command.input.RequestItems[TABLE].Keys.map(k => k._id);
      ops.batchKeys.push(keys);
      for (const key of keys) {
        const gate = ops.gates[key];
        delete ops.gates[key];
        if (gate) await gate;
      }
    }
    if (ops.delayMs && ['ScanCommand', 'BatchGetCommand', 'QueryCommand'].includes(name)) {
      await new Promise(resolve => setTimeout(resolve, ops.delayMs));
    }
    const out = await realSend(command, ...rest);
    if (name !== 'BatchGetCommand' || !ops.holdIds.length) return out;
    const held = command.input.RequestItems[TABLE].Keys.filter(k => ops.holdIds.includes(k._id));
    if (!held.length) return out;
    return {
      ...out,
      Responses: { [TABLE]: (out.Responses?.[TABLE] || []).filter(item => !ops.holdIds.includes(item._id)) },
      UnprocessedKeys: { [TABLE]: { Keys: held } }
    };
  };
  docClient.__indexWrapped = true;
}

const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

// Runs `fn` as the handler of one request (the data-age record of edge-cache.js).
const inRequest = fn => new Promise((resolve, reject) => {
  trackDataAge({}, {}, () => fn().then(resolve, reject));
});

// ---------------------------------------------------------------------------
// The implementation the index replaces (v1.3.106), kept here as the
// reference: a projected Scan with the filters as FilterExpression, at most
// 25,000 items, sorted, paged, then full items for the page.

const LIST_FIELDS = ['_id', 'name', 'score', 'coo'];

function previousFilterAndSort(input, { search, mustGeo }) {
  let items = input;
  if (search) {
    const lc = String(search).toLowerCase();
    items = items.filter(i => (i._id && String(i._id).toLowerCase().includes(lc)) ||
      (i.name && String(i.name).toLowerCase().includes(lc)));
  }
  if (mustGeo) items = items.filter(i => i.coo && Array.isArray(i.coo) && i.coo.length === 2);
  return items.sort((a, b) => {
    const av = a.score; const bv = b.score;
    if (av !== bv) {
      if (av === undefined || av === null) return 1;
      if (bv === undefined || bv === null) return -1;
      return av < bv ? 1 : -1;
    }
    const aid = a._id ?? '';
    const bid = b._id ?? '';
    if (aid === bid) return 0;
    return aid < bid ? -1 : 1;
  });
}

async function previousScan({ year, yearLo, yearHi, wiki, type, subtypes }) {
  const filterParts = [];
  const values = {};
  const names = {};
  const projection = LIST_FIELDS.map((field, i) => {
    names[`#__f${i}`] = field;
    return `#__f${i}`;
  }).join(', ');
  if (year) {
    values[':__yearLo'] = yearLo;
    values[':__yearHi'] = yearHi;
    names['#__year'] = 'year';
    filterParts.push('#__year BETWEEN :__yearLo AND :__yearHi');
  }
  if (wiki) {
    values[':__wiki'] = wiki;
    names['#__wiki'] = 'wiki';
    filterParts.push('#__wiki = :__wiki');
  }
  if (type) {
    values[':__type'] = type;
    names['#__type'] = 'type';
    filterParts.push('#__type = :__type');
  }
  if (subtypes.length === 1) {
    values[':__subtype'] = subtypes[0];
    names['#__subtype'] = 'subtype';
    filterParts.push('#__subtype = :__subtype');
  } else if (subtypes.length > 1) {
    names['#__subtype'] = 'subtype';
    const placeholders = subtypes.map((s, i) => {
      values[`:__subtype${i}`] = s;
      return `:__subtype${i}`;
    });
    filterParts.push(`#__subtype IN (${placeholders.join(', ')})`);
  }
  const params = { TableName: TABLE, ProjectionExpression: projection, ExpressionAttributeNames: names };
  if (filterParts.length) {
    params.FilterExpression = filterParts.join(' AND ');
    params.ExpressionAttributeValues = values;
  }
  const items = [];
  let next;
  do {
    if (next) params.ExclusiveStartKey = next;
    const out = await globalThis.__TEST_DYNAMO_DOC_CLIENT.send(new ScanCommand(params));
    items.push(...(out.Items || []));
    next = out.LastEvaluatedKey;
  } while (next && items.length < 25000);
  return items;
}

async function previousFullItems(ids) {
  const page = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const out = await globalThis.__TEST_DYNAMO_DOC_CLIENT.send(new BatchGetCommand({
      RequestItems: { [TABLE]: { Keys: chunk.map(_id => ({ _id: String(_id) })) } }
    }));
    const found = new Map((out.Responses?.[TABLE] || []).map(item => [String(item._id), item]));
    for (const id of chunk) {
      if (found.has(String(id))) page.push(JSON.parse(JSON.stringify(decodeFromRead(found.get(String(id))))));
    }
  }
  return page;
}

async function previousList({ start = 0, end = 50, type, subtype = '', year, delta = 10, wiki, search, mustGeo }) {
  const subtypes = subtype ? subtype.split(',').filter(s => s && s !== 'es') : [];
  const yearLo = year ? year - delta : null;
  const yearHi = year ? year + delta : null;
  const rows = previousFilterAndSort(await previousScan({ year, yearLo, yearHi, wiki, type, subtypes }), { search, mustGeo });
  const paged = rows.slice(+start, (+start) + (+end));
  if (search) return paged.map(item => item._id);
  return previousFullItems(paged.slice(0, 1000).map(item => item._id));
}

async function previousInit(fList, locale = '') {
  const out = await globalThis.__TEST_DYNAMO_DOC_CLIENT.send(new BatchGetCommand({
    RequestItems: { [TABLE]: { Keys: fList.split(',').map(_id => ({ _id })) } }
  }));
  const countLength = locale ? locale.length + 1 : 0;
  const result = {};
  for (const item of out.Responses?.[TABLE] || []) {
    const decoded = decodeFromRead(item);
    const id = String(decoded._id);
    result[countLength ? id.substr(0, id.length - countLength) : id] = decoded.data;
  }
  return result;
}

// JSON with the keys of every object sorted.
const sortedJson = value => JSON.stringify(value, (key, v) => (
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
    : v
));

// ---------------------------------------------------------------------------
// A varied table: ties, scores missing, negative and fractional; years
// whole, fractional, missing and 0 (type, subtype and year are index keys,
// so DynamoDB stores them only as text, text and number); wiki values as
// text, as a number and as a list; names in any case, as numbers and
// missing; coo as a point and as anything else.

function varied() {
  // mulberry32: the same table on every run.
  let seed = 7;
  const next = (n) => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const words = ['Rome', 'roman', 'ROMAN_EMPIRE', 'Battle', 'Paris', 'Aachen', 'Kiev', 'Byzantium', 'Carthage', 'Athens'];
  const types = ['e', 'e', 'e', 'i', 'i', 'ap', 'g', 'a_ruler'];
  const subtypes = ['ew', 'ei', 'ps', 'es', undefined, 'ew'];
  const wikis = ['Rome', 'Paris', 'Ancient_Rome', 123, undefined, undefined];
  const coos = [[12.5, 41.9], [2.35, 48.85], [1], [1, 2, 3], 'nowhere', undefined];
  const items = [];
  for (let i = 0; i < 600; i += 1) {
    const word = words[next(words.length)];
    const item = { _id: `${types[i % types.length]}_${word}_${i}`, type: types[i % types.length] };
    const score = next(10);
    if (score < 8) item.score = score;
    else if (score === 8) item.score = -next(3) - 0.5;
    const yearKind = next(10);
    if (yearKind < 7) item.year = next(4000) - 2000;
    else if (yearKind === 7) item.year = 1000 + next(20) + 0.5;
    else if (yearKind === 8) item.year = 0;
    const nameKind = next(10);
    if (nameKind < 7) item.name = `${word} ${next(100)}`;
    else if (nameKind === 7) item.name = 1066;
    const subtype = subtypes[next(subtypes.length)];
    if (subtype) item.subtype = subtype;
    const wiki = wikis[next(wikis.length)];
    if (wiki !== undefined) item.wiki = wiki;
    const coo = coos[next(coos.length)];
    if (coo !== undefined) item.coo = coo;
    item.data = { title: `${word} ${i}`, [String(next(2000))]: word };
    items.push(item);
  }
  // Around year 1000 for the year filters, values of the wrong type that
  // the filters must not match, and one large compressed item.
  for (let i = 0; i < 40; i += 1) {
    items.push({ _id: `e_Year_${i}`, type: 'e', subtype: i % 2 ? 'ew' : 'ei', year: 990 + i, score: i % 4, name: `Battle near ${i}`, coo: [i, i], wiki: i % 3 ? 'Paris' : 'Rome', data: { y: i } });
  }
  items.push(
    { _id: 'i_number_wiki', type: 'i', year: 1000, score: 4, name: 'Number wiki', wiki: 123, coo: [4, 4] },
    { _id: 'e_list_wiki', type: 'e', year: 1001, score: 4, name: 'List wiki', wiki: ['Rome'] },
    { _id: 'e_no_type', year: 1002, score: 4, name: 'No type', wiki: 'Rome', subtype: 'ew' },
    prepareForWrite({ _id: 'i_big_compressed', type: 'i', score: 5, year: 1000, name: 'Big Rome', coo: [1, 2], data: { blob: 'x'.repeat(120 * 1024) } })
  );
  return items;
}

const QUERIES = [
  { type: 'e' }, { type: 'e', start: 3, end: 7 }, { type: 'i', end: 1000 }, { type: 'ap', start: 0, end: 10000 },
  { type: 'e', mustGeo: true, end: 100 }, { type: 'i', search: 'rom', end: 100 }, { search: 'ROM', end: 10000 },
  { search: 'rom', start: 5, end: 5 }, { search: '1066' }, { search: 'no such text' }, { search: '_', end: 10000 },
  { year: 1000 }, { year: 1000, delta: 0, end: 100 }, { year: -500, delta: 300, end: 500 }, { year: 1000, type: 'i', end: 100 },
  { year: 1000, mustGeo: true }, { year: 1500, search: 'a', end: 100 }, { year: 2000, delta: 10000, end: 10000 },
  { year: 1005, delta: 5, start: 2, end: 3 },
  { wiki: 'Rome' }, { wiki: 'Rome', type: 'i', end: 100 }, { wiki: '123' }, { wiki: 'Paris', year: 1000, delta: 1000 },
  { subtype: 'ew', end: 100 }, { subtype: 'ew,ei', end: 1000 }, { subtype: 'es' }, { subtype: 'ps', wiki: 'Rome' },
  { subtype: 'ew', search: 'battle' }, { subtype: 'ei,es', year: 0 }, { discover: true, end: 150 },
  { discover: true, type: 'i', end: 150 }, { type: 'e', search: 'battle', mustGeo: true, end: 100 },
  { type: 'e', start: 10000, end: 10 }, { type: 'a_ruler', end: 10000 }, { type: 'g' }, { type: 'i', start: 1, end: 1 }
];

describe('MetadataDynamo table index (scan-backed lists)', () => {
  beforeEach(async function () {
    this.timeout(20000);
    await clearTable(TABLE);
    await seedTable(TABLE, varied());
    mod.clearMetadataCaches();
    instrument();
  });

  // Run after every test, also one that failed or timed out, so that no
  // load stays blocked (holding a load slot) and no fake client stays.
  let cleanups = [];
  afterEach(() => {
    for (const cleanup of cleanups.reverse()) cleanup();
    cleanups = [];
    instrument();
  });

  it('returns what the previous Scan-backed implementation returned, for every filter and page', async function () {
    this.timeout(30000);
    const expected = [];
    for (const query of QUERIES) expected.push(await previousList(query));
    instrument();
    for (const [i, query] of QUERIES.entries()) {
      expect(await MetadataDynamo.list(query), JSON.stringify(query)).to.deep.equal(expected[i]);
    }
    expect(ops.counts.ScanCommand, 'one Scan for all of them').to.equal(1);
    expect(expected.filter(result => result.length > 0)).to.have.length.above(30);
  });

  it('serves a list with as many items as match, also beyond 25,000', async function () {
    this.timeout(60000);
    await clearTable(TABLE);
    // About 12 MB, so the Scan returns it in several pages, as in production.
    const bulk = Array.from({ length: 26000 }, (_, i) => ({
      _id: `ap_${String(i).padStart(5, '0')}`, type: 'ap', name: `Place ${i}`, score: i % 7, year: 1000 + (i % 50), data: 'x'.repeat(400)
    }));
    await seedTable(TABLE, bulk);
    instrument();
    const order = (a, b) => (b.score - a.score) || (a._id < b._id ? -1 : 1);
    const sorted = bulk.slice().sort(order);

    const ids = await MetadataDynamo.list({ search: 'place', start: 25000, end: 10000 });
    expect(ids).to.deep.equal(sorted.slice(25000).map(i => i._id));
    const page = await MetadataDynamo.list({ type: 'ap', start: 25990, end: 20 });
    expect(page.map(i => i._id)).to.deep.equal(sorted.slice(25990).map(i => i._id));
    expect(page[0]).to.include({ type: 'ap', score: 0 });
    expect(await MetadataDynamo.list({ year: 1049, delta: 0, search: 'place', end: 10000 })).to.have.length(520);
    expect(ops.counts.ScanCommand).to.be.above(5);

    // The previous implementation stopped after the Scan page that reached 25,000 items.
    expect(await previousList({ search: 'place', start: 25000, end: 10000 })).to.have.length.below(1000);
  });

  it('orders items without a score last, whether the score is absent or null, then by _id', async () => {
    await seedTable(TABLE, [
      { _id: 'mm_b', type: 'mm' }, { _id: 'mm_a', type: 'mm', score: null }, { _id: 'mm_c', type: 'mm', score: null },
      { _id: 'mm_d', type: 'mm' }, { _id: 'mm_top', type: 'mm', score: 2 }, { _id: 'mm_zero', type: 'mm', score: 0 },
      { _id: 'mm_neg', type: 'mm', score: -1 }
    ]);
    const ids = ['mm_top', 'mm_zero', 'mm_neg', 'mm_a', 'mm_b', 'mm_c', 'mm_d'];
    expect((await MetadataDynamo.list({ type: 'mm', end: 10 })).map(i => i._id)).to.deep.equal(ids);
    expect(await MetadataDynamo.list({ type: 'mm', search: 'mm_', end: 10 })).to.deep.equal(ids);
    expect((await MetadataDynamo.list({ type: 'mm', start: 3, end: 2 })).map(i => i._id)).to.deep.equal(['mm_a', 'mm_b']);
  });

  it('builds the index once for concurrent requests', async () => {
    instrument({ delayMs: 30 });
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => MetadataDynamo.list({ search: `_${i}`, end: 3 })));
    expect(ops.counts.ScanCommand).to.equal(1);
    expect(results.every(Array.isArray)).to.equal(true);
  });

  it('1,000 distinct small requests cause no second Scan and evict neither the index nor the init dictionaries', async function () {
    this.timeout(60000);
    await seedTable(TABLE, [
      { _id: 'ruler', type: 'g', data: { ROM: ['Rome', 'rgb(1,2,3)', 'Roman_Empire', ''] } },
      { _id: 'religion', type: 'g', data: { pagan: ['Pagan', 'rgb(4,5,6)', 'Paganism', 'pagan', ''] } },
      { _id: 'ruler_de', type: 'g', data: { ROM: ['Rom', 'rgb(1,2,3)', 'Roman_Empire', ''] } }
    ]);
    const init = await MetadataDynamo.list({ fList: 'ruler,religion,capital', type: 'g' });
    const localized = await MetadataDynamo.list({ fList: 'ruler_de', type: 'g', locale: 'de' });
    await MetadataDynamo.list({ type: 'i', end: 5 });
    const index = mod.currentMetadataIndex();
    const initKeys = [...mod.initCache.entries.keys()].sort();
    expect(initKeys).to.deep.equal(['capital', 'religion', 'ruler', 'ruler_de']);

    instrument();
    for (let i = 0; i < 1000; i += 1) {
      const query = [
        { type: 'e', start: i, end: 1 },
        { search: `x${i}`, end: 1 },
        { year: i + 1, end: 1 },
        { fList: `ruler,e_Random_${i}`, type: 'g' },
        { start: i, end: 1 },
        { type: 'e', subtype: 'ew', year: i + 1, end: 1 },
        { wiki: `w${i}`, end: 1 }
      ][i % 7];
      await MetadataDynamo.list(query);
    }
    expect(ops.counts.ScanCommand || 0).to.equal(0);
    expect(mod.currentMetadataIndex()).to.equal(index);
    expect([...mod.initCache.entries.keys()].sort()).to.deep.equal(initKeys);
    expect(mod.metadataCache.size).to.be.at.most(500);

    instrument();
    expect(await MetadataDynamo.list({ fList: 'ruler,religion,capital', type: 'g' })).to.deep.equal(init);
    expect(await MetadataDynamo.list({ fList: 'ruler_de', type: 'g', locale: 'de' })).to.deep.equal(localized);
    await MetadataDynamo.list({ type: 'ap', end: 1 });
    expect(ops.counts.BatchGetCommand || 0, 'only the ap page').to.equal(1);
    expect(ops.counts.ScanCommand || 0).to.equal(0);
  });

  it('reports the age and expiry of the index to the request that used it', async () => {
    await MetadataDynamo.list({ type: 'e', end: 1 });
    const index = mod.currentMetadataIndex();
    index.dataAt = Date.now() - (10 * MINUTE);
    index.expiresAt = Date.now() + (50 * MINUTE);

    for (const query of [{ type: 'i', end: 2 }, { search: 'rom' }, { year: 1000, end: 2 }, { start: 0, end: 2 }]) {
      const readAt = await inRequest(async () => {
        await MetadataDynamo.list(query);
        return dataReadAt();
      });
      expect(readAt, JSON.stringify(query)).to.equal(index.dataAt);
    }
    // A page of the plain list is built from the index and never kept longer.
    const entry = mod.metadataCache.entries.get('default:0:2');
    expect(entry.expiresAt).to.equal(index.expiresAt);
    expect(entry.dataAt).to.equal(index.dataAt);
  });

  it('reads the table again an hour after the index was built', async () => {
    await MetadataDynamo.list({ type: 'i', end: 1 });
    expect(mod.currentMetadataIndex().expiresAt).to.be.within(Date.now() + (59 * MINUTE), Date.now() + (60 * MINUTE));
    instrument();
    mod.currentMetadataIndex().expiresAt = Date.now() - 1;
    await MetadataDynamo.list({ type: 'i', end: 1 });
    expect(ops.counts.ScanCommand).to.equal(1);
    expect(mod.currentMetadataIndex().expiresAt).to.be.greaterThan(Date.now() + (59 * MINUTE));
  });

  it('save() and deleteOne() drop the index, so the next list reads the table', async () => {
    await MetadataDynamo.list({ type: 'i', end: 1 });
    await new MetadataDynamo({ _id: 'i_new_top', type: 'i', score: 1e6, name: 'New', data: {} }).save();
    expect(mod.currentMetadataIndex()).to.equal(null);
    expect((await MetadataDynamo.list({ type: 'i', end: 1 }))[0]._id).to.equal('i_new_top');
    expect(await MetadataDynamo.list({ search: 'i_new' })).to.deep.equal(['i_new_top']);

    await (await MetadataDynamo.findById('i_new_top').exec()).deleteOne();
    expect(mod.currentMetadataIndex()).to.equal(null);
    expect(await MetadataDynamo.list({ search: 'i_new' })).to.deep.equal([]);
  });

  it('does not keep an index whose Scan started before a write', async () => {
    instrument({ delayMs: 50 });
    const pending = MetadataDynamo.list({ type: 'i', end: 1 });
    await new Promise(resolve => setTimeout(resolve, 10));
    mod.clearMetadataCaches();
    await pending;
    expect(mod.currentMetadataIndex()).to.equal(null);

    instrument();
    await MetadataDynamo.list({ type: 'i', end: 1 });
    expect(ops.counts.ScanCommand).to.equal(1);
    expect(mod.currentMetadataIndex()).to.not.equal(null);
  });

  it('a build that waited for a load slot while a write happened reads the table once, after the write', async () => {
    const [topI] = await MetadataDynamo.list({ type: 'i', end: 1 });
    const [topE] = await MetadataDynamo.list({ type: 'e', end: 1 });
    const open = {};
    const gate = id => new Promise((resolve) => { open[id] = resolve; });
    instrument({ gates: { [topI._id]: gate(topI._id), [topE._id]: gate(topE._id) } });
    cleanups.push(() => Object.values(open).forEach(release => release()));
    // Both load slots busy until their gates open.
    const pages = [MetadataDynamo.list({ type: 'i', end: 1 }), MetadataDynamo.list({ type: 'e', end: 1 })];
    await settle();
    mod.clearMetadataCaches();
    const first = MetadataDynamo.list({ search: 'rom', end: 3 }); // waits for a slot
    await settle();
    await new MetadataDynamo({ _id: 'i_rome_written', type: 'i', score: 1e6, name: 'Written', data: {} }).save();
    const second = MetadataDynamo.list({ search: 'rom', end: 3 }); // waits too, under the newer generation
    await settle();
    expect(ops.counts.ScanCommand || 0).to.equal(0);

    // One slot frees: the first builds the index, then hands the slot to the second.
    open[topI._id]();
    const [a, b] = await Promise.all([first, second]);
    expect(ops.counts.ScanCommand, 'one build, kept, and used by the second request').to.equal(1);
    expect(a[0]).to.equal('i_rome_written');
    expect(b).to.deep.equal(a);
    expect(mod.currentMetadataIndex().rows[0]._id).to.equal('i_rome_written');
    open[topE._id]();
    await Promise.all(pages);
  });

  it('drops the index when it expires, also when no later list asks for it', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const releases = [];
    cleanups.push(() => { globalThis.setTimeout = realSetTimeout; });
    globalThis.setTimeout = (fn, ms, ...args) => {
      const timer = realSetTimeout(fn, ms, ...args);
      if (ms > 30 * MINUTE) releases.push({ fn, ms, timer });
      return timer;
    };
    try {
      await MetadataDynamo.list({ type: 'i', end: 1 });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    const index = mod.currentMetadataIndex();
    expect(releases).to.have.length(1);
    expect(releases[0].ms).to.be.within(59 * MINUTE, 60 * MINUTE);
    expect(releases[0].timer.hasRef(), 'keeps no process alive').to.equal(false);

    // Early (the clock moved less than the timer): kept, and checked again later.
    releases[0].fn();
    expect(mod.currentMetadataIndex()).to.equal(index);
    // At its expiry.
    index.expiresAt = Date.now() - 1;
    releases[0].fn();
    expect(mod.currentMetadataIndex()).to.equal(null);
  });

  it('a plain-list page read during a write is not cached, and a request after the write reads its own', async () => {
    const [top, next] = await MetadataDynamo.list({ start: 0, end: 2 });
    mod.metadataCache.clear();
    let open;
    instrument({ gates: { [top._id]: new Promise((resolve) => { open = resolve; }) } });
    cleanups.push(() => open());
    const before = MetadataDynamo.list({ start: 0, end: 2 }); // its BatchGet waits at the gate
    await settle();
    await new MetadataDynamo({ _id: 'zz_written', type: 'zz', score: 1e7, data: { x: 1 } }).save();
    const after = MetadataDynamo.list({ start: 0, end: 2 });
    const done = await Promise.race([after.then(() => 'after'), before.then(() => 'before'), settle(2000).then(() => 'neither')]);
    expect(done, 'the request after the write did not wait for the read from before it').to.equal('after');
    expect((await after).map(item => item._id)).to.deep.equal(['zz_written', top._id]);

    open();
    expect((await before).map(item => item._id)).to.deep.equal([top._id, next._id]);
    expect(mod.metadataCache.get('default:0:2')).to.deep.equal(await after);
    expect(ops.counts.BatchGetCommand).to.equal(2);
  });

  it('a GSI result read during a write is not cached', async () => {
    instrument({ delayMs: 50 });
    const pending = MetadataDynamo.list({ type: 'e', subtype: 'ew', end: 5 });
    await settle(15);
    mod.clearMetadataCaches();
    expect(await pending).to.have.length(5);
    expect(mod.metadataCache.size).to.equal(0);

    instrument();
    expect(await MetadataDynamo.list({ type: 'e', subtype: 'ew', end: 5 })).to.deep.equal(await pending);
    expect(mod.metadataCache.size).to.equal(1);
  });

  it('a page whose BatchGet stays incomplete fails instead of answering without the item', async function () {
    this.timeout(10000);
    const [top] = await MetadataDynamo.list({ type: 'i', end: 1 });
    const [plainTop] = await MetadataDynamo.list({ start: 0, end: 1 });
    mod.metadataCache.clear();
    instrument({ holdIds: [top._id, plainTop._id] });
    for (const query of [{ type: 'i', end: 3 }, { start: 0, end: 3 }]) {
      let failure = null;
      try {
        await MetadataDynamo.list(query);
      } catch (error) {
        failure = error;
      }
      expect(failure, JSON.stringify(query)).to.include({ name: 'IncompleteBatchGetError' });
    }
    expect(mod.metadataCache.size).to.equal(0);
    expect(ops.counts.BatchGetCommand, 'each page asked 4 times').to.equal(8);

    instrument();
    expect((await MetadataDynamo.list({ type: 'i', end: 3 }))[0]).to.deep.equal(top);
    expect((await MetadataDynamo.list({ start: 0, end: 3 }))[0]._id).to.equal(plainTop._id);
  });

  it('stops reading at 100,000 items and logs that it did', async function () {
    this.timeout(20000);
    const saved = globalThis.__TEST_DYNAMO_DOC_CLIENT;
    const realWarn = console.warn;
    cleanups.push(() => {
      console.warn = realWarn;
      globalThis.__TEST_DYNAMO_DOC_CLIENT = saved;
      mod.clearMetadataCaches();
    });
    const warnings = [];
    let scans = 0;
    globalThis.__TEST_DYNAMO_DOC_CLIENT = {
      send: async () => {
        const base = scans * 5000;
        scans += 1;
        return {
          Items: Array.from({ length: 5000 }, (_, i) => ({ _id: `x${base + i}`, score: 1 })),
          LastEvaluatedKey: { _id: `x${base + 4999}` }
        };
      }
    };
    console.warn = (line) => warnings.push(line);
    mod.clearMetadataCaches();
    expect(await MetadataDynamo.list({ search: 'x', end: 3 })).to.deep.equal(['x0', 'x1', 'x10']);
    expect(scans).to.equal(20);
    expect(mod.currentMetadataIndex().rows).to.have.length(100000);
    expect(warnings).to.deep.equal([{ msg: 'metadataIndexCapped', items: 100000, cap: 100000 }]);
  });
});

describe('MetadataDynamo init dictionaries (f lists)', () => {
  const INIT = 'provinces,ruler,culture,religion,capital,province,religionGeneral';
  const localized = locale => `ruler_${locale},culture_${locale},religion_${locale},religionGeneral_${locale}`;
  const dictionary = (id, size = 3) => ({
    _id: id,
    type: 'g',
    data: Object.fromEntries(Array.from({ length: size }, (_, i) => [`${id.toUpperCase()}${i}`, [`${id} ${i}`, `rgb(${i},0,0)`, `${id}_${i}`, '']]))
  });

  beforeEach(async function () {
    this.timeout(20000);
    await clearTable(TABLE);
    // Production has no `capital`, and not every locale has every dictionary.
    await seedTable(TABLE, [
      prepareForWrite({ _id: 'provinces', type: 'g', data: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`Province_${i}`, ['x'.repeat(30), i]])) }),
      dictionary('ruler'), dictionary('culture'), dictionary('religion'), dictionary('province'), dictionary('religionGeneral'),
      dictionary('ruler_de'), dictionary('culture_de'), dictionary('religion_de'), dictionary('religionGeneral_de'),
      dictionary('ruler_fr'), dictionary('culture_fr'),
      { _id: 'e_Some_Event', type: 'e', data: { title: 'Some event' } }
    ]);
    mod.clearMetadataCaches();
    instrument();
  });

  let cleanups = [];
  afterEach(() => {
    for (const cleanup of cleanups.reverse()) cleanup();
    cleanups = [];
    instrument();
  });

  it('the init request and the localized ones get the dictionaries they got before', async () => {
    for (const [fList, locale] of [[INIT, ''], [localized('de'), 'de'], [localized('fr'), 'fr'], [localized('ja'), 'ja']]) {
      const expected = await previousInit(fList, locale);
      for (let i = 0; i < 2; i += 1) {
        const actual = await MetadataDynamo.list({ fList, type: 'g', locale });
        expect(actual, fList).to.deep.equal(expected);
        expect(sortedJson(actual)).to.equal(sortedJson(expected));
      }
    }
    expect(Object.keys(await MetadataDynamo.list({ fList: INIT, type: 'g' }))).to.deep.equal(['provinces', 'ruler', 'culture', 'religion', 'province', 'religionGeneral']);
    expect(Object.keys(await MetadataDynamo.list({ fList: localized('fr'), type: 'g', locale: 'fr' }))).to.deep.equal(['ruler', 'culture']);
  });

  it('reads each dictionary once and builds every combination from the cached ones', async () => {
    await MetadataDynamo.list({ fList: INIT, type: 'g' });
    expect(ops.counts.BatchGetCommand).to.equal(1);
    await MetadataDynamo.list({ fList: INIT, type: 'g' });
    await MetadataDynamo.list({ fList: 'ruler,religion', type: 'g' });
    await MetadataDynamo.list({ fList: 'religion,ruler,provinces', type: 'g' });
    expect(ops.counts.BatchGetCommand).to.equal(1);

    await MetadataDynamo.list({ fList: 'ruler_de,ruler', type: 'g' });
    expect(ops.batchKeys.at(-1)).to.deep.equal(['ruler_de']);
    expect(await MetadataDynamo.list({ fList: 'ruler,religion', type: 'g' })).to.deep.equal(await previousInit('ruler,religion'));
  });

  it('ids that do not exist get no entry, except a missing one of the seven base dictionaries', async () => {
    const result = await MetadataDynamo.list({ fList: 'ruler,nope,e_Random_1,ruler_xx,capital,e_Some_Event', type: 'g' });
    expect(result).to.have.keys(['ruler', 'e_Some_Event']);
    expect([...mod.initCache.entries.keys()].sort()).to.deep.equal(['capital', 'ruler']);
    expect(mod.initCache.entries.get('capital').value).to.deep.equal({ missing: true });

    // Only what isn't cached is read again; e_Some_Event isn't an init dictionary.
    await MetadataDynamo.list({ fList: 'ruler,nope,e_Random_1,ruler_xx,capital,e_Some_Event', type: 'g' });
    expect(ops.batchKeys.at(-1)).to.deep.equal(['nope', 'e_Random_1', 'ruler_xx', 'e_Some_Event']);

    const many = Array.from({ length: 50 }, (_, i) => `ruler_${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`);
    expect(await MetadataDynamo.list({ fList: many.join(','), type: 'g' })).to.deep.equal({});
    expect(mod.initCache.size).to.equal(2);
    expect(mod.metadataCache.size).to.equal(0);
  });

  it('a request that joins a read in progress reports the age of that read', async () => {
    instrument({ delayMs: 40 });
    const first = inRequest(async () => {
      await MetadataDynamo.list({ fList: INIT, type: 'g' });
      return dataReadAt();
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    const joined = await inRequest(async () => {
      await MetadataDynamo.list({ fList: INIT, type: 'g' });
      return dataReadAt();
    });
    expect(ops.counts.BatchGetCommand).to.equal(1);
    expect(joined).to.equal(await first);
  });

  it('a cached dictionary reports when it was read', async () => {
    await MetadataDynamo.list({ fList: INIT, type: 'g' });
    const ruler = mod.initCache.entries.get('ruler');
    ruler.dataAt = Date.now() - (30 * MINUTE);
    const readAt = await inRequest(async () => {
      await MetadataDynamo.list({ fList: 'religion,ruler', type: 'g' });
      return dataReadAt();
    });
    expect(readAt).to.equal(ruler.dataAt);
  });

  it('does not keep dictionaries whose read started before a write', async () => {
    instrument({ delayMs: 50 });
    const pending = MetadataDynamo.list({ fList: 'ruler,religion', type: 'g' });
    await new Promise(resolve => setTimeout(resolve, 10));
    mod.clearMetadataCaches();
    expect(await pending).to.have.keys(['ruler', 'religion']);
    expect(mod.initCache.size).to.equal(0);
  });

  it('a dictionary that a BatchGet leaves unprocessed fails the request: never answered without it, nor remembered as missing', async function () {
    this.timeout(10000);
    instrument({ holdIds: ['ruler'] });
    let failure = null;
    try {
      await MetadataDynamo.list({ fList: INIT, type: 'g' });
    } catch (error) {
      failure = error;
    }
    expect(failure).to.include({ name: 'IncompleteBatchGetError' });
    // The first BatchGet, then three more for the key left unprocessed.
    expect(ops.batchKeys.slice(1)).to.deep.equal([['ruler'], ['ruler'], ['ruler']]);
    expect(mod.initCache.size, 'nothing of the failed read, not even capital as missing').to.equal(0);

    // Once DynamoDB answers again, the next request reads every dictionary.
    instrument();
    const init = await MetadataDynamo.list({ fList: INIT, type: 'g' });
    expect(init).to.have.keys(['provinces', 'ruler', 'culture', 'religion', 'province', 'religionGeneral']);
    expect(init).to.deep.equal(await previousInit(INIT));
    expect(mod.initCache.entries.get('ruler').value.data).to.deep.equal(init.ruler);
    expect(mod.initCache.entries.get('capital').value).to.deep.equal({ missing: true });
  });

  it('a key left unprocessed once is read by the retry, and the result is complete', async () => {
    const expected = await previousInit(INIT);
    instrument();
    let held = false;
    const realSend = globalThis.__TEST_DYNAMO_DOC_CLIENT.send;
    cleanups.push(() => { globalThis.__TEST_DYNAMO_DOC_CLIENT.send = realSend; });
    globalThis.__TEST_DYNAMO_DOC_CLIENT.send = async (command, ...rest) => {
      const out = await realSend(command, ...rest);
      if (held || command?.constructor?.name !== 'BatchGetCommand') return out;
      held = true;
      return {
        ...out,
        Responses: { [TABLE]: out.Responses[TABLE].filter(item => item._id !== 'ruler') },
        UnprocessedKeys: { [TABLE]: { Keys: [{ _id: 'ruler' }] } }
      };
    };
    expect(await MetadataDynamo.list({ fList: INIT, type: 'g' })).to.deep.equal(expected);
    expect(ops.batchKeys).to.deep.equal([INIT.split(','), ['ruler']]);
    expect(mod.initCache.entries.get('ruler').value.data).to.deep.equal(expected.ruler);
  });
});
