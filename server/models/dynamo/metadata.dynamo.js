import { GetCommand, PutCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import httpStatus from 'http-status';

import APIError from '../../helpers/APIError.js';
import DynamoDocument from './dynamo-document.js';
import DynamoQuery from './dynamo-query.js';
import QueryProxy from './query-proxy.js';
import { BatchGetProxy } from './batch-get-proxy.js';
import { getDocClient, getDynamoClient, tableName, batchGetWithRetry, isPossibleKey } from './dynamo-client.js';
import { prepareForWrite, decodeFromRead } from './compression.js';
import BoundedCache from '../../helpers/bounded-cache.js';
import { cacheDataAge, dataReadAt, noteSharedLoad } from '../../helpers/edge-cache.js';
import { markDirty, markDirtyDeferred } from '../../helpers/edge-invalidation.js';

const TABLE = tableName('metadata');
const MB = 1024 * 1024;
// List results, keyed by query parameters. Bounded so that a client sweeping
// many parameter combinations evicts old entries instead of exhausting
// memory. The 1 h TTL also bounds staleness in environments that didn't
// handle a write (save() only clears the cache of the one that did). The
// init dictionaries are about 1 MB of JSON, a type=e list about 165 KB.
// maxBytes counts JSON length, which understates heap use several times
// (see areaCache); 8 MB still holds the init variants. A hit reports the
// entry's age, so the edge never keeps an older copy past its expiry
// (edge-cache.js).
export const metadataCache = new BoundedCache({
  maxEntries: 500,
  maxBytes: 8 * MB,
  maxEntryBytes: 4 * MB,
  ttlMs: 60 * 60 * 1000,
  ...cacheDataAge
});
// Only the init dictionaries (optionally localized, e.g. ruler_de) are worth
// caching for `f` lists; other ids are served but not cached.
const CACHEABLE_F_ID = /^(provinces|ruler|culture|religion|capital|province|religionGeneral)(_[a-z]{2,3})?$/;
// Sanity cap on in-memory materialization. Today the whole table is ~38k
// items / 14 MB so this is several multiples of the largest realistic
// fetch. If we ever hit it the request still succeeds (we just truncate
// and warn) so we don't OOM the Lambda silently.
const MAX_ITEMS_IN_MEMORY = 25000;
// Scan-backed lists (a type, year, wiki or search without a subtype, and the
// plain list) read only what they filter, sort and page by, then load full
// items for the requested page, 100 per BatchGet. A full item can take far
// more heap than its JSON: the SDK builds year-keyed maps such as
// {"1000": "Rome"} key by key, and V8 gives each a holey elements store of up
// to 12 KB, so a scan returning the 2,416 `ap` items (2.5 MB of JSON) held
// 268 MB, and three at once ended the process (2026-10-28).
const LIST_FIELDS = ['_id', 'name', 'score', 'coo'];
// Full items loaded for one scan-backed page. Known callers ask for at most
// 150 (legacy Discover) or 25 (legacy admin list).
const MAX_PAGE_ITEMS = 1000;
// Scan-backed loads running at once in this process; the rest wait in turn.
const MAX_CONCURRENT_LOADS = 2;

export default class MetadataDynamo extends DynamoDocument {
  static tableName = TABLE;

  static find(filter = {}) {
    if (filter._id && filter._id.$in) {
      return new BatchGetProxy({
        ids: filter._id.$in,
        fetch: batchGetByIds,
        hydrate: (item, lean) => (lean ? decodeFromRead(item) : new MetadataDynamo(decodeFromRead(item)))
      });
    }
    return new DynamoQuery(MetadataDynamo, filter);
  }

  static findById(id) {
    const promise = (async () => {
      if (!isPossibleKey(id)) return null;
      const { Item } = await getDocClient().send(new GetCommand({
        TableName: TABLE,
        Key: { _id: String(id) }
      }));
      if (!Item) return null;
      return new MetadataDynamo(decodeFromRead(Item));
    })();
    return new QueryProxy(promise);
  }

  static findOne(filter = {}) {
    if (filter._id !== undefined) return MetadataDynamo.findById(filter._id);
    const promise = (async () => {
      const results = await new DynamoQuery(MetadataDynamo, filter).limit(1).exec();
      return results[0] || null;
    })();
    return new QueryProxy(promise);
  }

  /**
   * The documents of one subtype with yearLo <= year <= yearHi, read through
   * GSI-SubtypeYear. A find() with these filters would scan the whole table.
   */
  static async findBySubtypeBetweenYears(subtype, yearLo, yearHi) {
    if (!Number.isFinite(yearLo) || !Number.isFinite(yearHi) || yearLo > yearHi) return [];
    const items = await querySubtypeYearGSI([subtype], yearLo, yearHi, {});
    return items.map(item => new MetadataDynamo(decodeFromRead(item)));
  }

  static async get(id, _method = '') {
    const doc = await MetadataDynamo.findById(id).exec();
    if (doc) return doc;
    throw new APIError('No such metadata exists!', httpStatus.NOT_FOUND);
  }

  static countDocuments(filter = {}) {
    if (Object.keys(filter).length === 0) {
      const promise = MetadataDynamo.estimatedDocumentCount();
      return { exec: () => promise, then: (ok, fail) => promise.then(ok, fail), catch: fn => promise.catch(fn) };
    }
    const wrapper = new DynamoQuery(MetadataDynamo, filter).countDocuments();
    return wrapper;
  }

  static async estimatedDocumentCount() {
    const { Table } = await getDynamoClient().send(new DescribeTableCommand({
      TableName: TABLE
    }));
    return Table?.ItemCount ?? 0;
  }

  static async list(options = {}) {
    const {
      start = 0, end = 50, locale = '',
      fList = false, type = false, subtype = '', year = false,
      wiki = false, search = false,
      discover = false
    } = options;

    if (fList) return fListBranch(fList, type, subtype, locale);
    if (type || subtype || year || wiki || search || discover) {
      return queryBranch(options);
    }
    return defaultBranch(start, end);
  }

  static aggregate(pipeline) {
    const promise = (async () => {
      if (!Array.isArray(pipeline) || !pipeline[0]?.$group) {
        throw new Error('MetadataDynamo.aggregate: only [{$group}] is supported (for statistics)');
      }
      const groupField = pipeline[0].$group._id;
      const field = typeof groupField === 'string' ? groupField.replace('$', '') : null;

      const items = [];
      let next;
      do {
        const params = { TableName: TABLE };
        if (next) params.ExclusiveStartKey = next;
        const out = await getDocClient().send(new ScanCommand(params));
        if (out.Items) items.push(...out.Items);
        next = out.LastEvaluatedKey;
      } while (next);

      const counts = {};
      for (const item of items) {
        const key = field ? (item[field] ?? null) : null;
        counts[key] = (counts[key] || 0) + 1;
      }
      return Object.entries(counts).map(([k, v]) => ({ _id: k === 'null' ? null : k, count: v }));
    })();
    return { exec: () => promise, then: (ok, fail) => promise.then(ok, fail), catch: fn => promise.catch(fn) };
  }

  /**
   * @param options.deferEdgeInvalidation for writes anyone can make (votes):
   *   the edge copies go with the next invalidation instead of one of their own
   */
  async save(options = {}) {
    const item = prepareForWrite(this.toObject());
    await getDocClient().send(new PutCommand({ TableName: TABLE, Item: item }));
    metadataCache.clear();
    if (options.deferEdgeInvalidation) markDirtyDeferred('metadata');
    else markDirty('metadata');
    return this;
  }

  async deleteOne() {
    const result = await super.deleteOne();
    metadataCache.clear();
    markDirty('metadata');
    return result;
  }
}

async function batchGetByIds(ids) {
  const all = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const { Responses } = await batchGetWithRetry({
      RequestItems: { [TABLE]: { Keys: chunk.map(_id => ({ _id: String(_id) })) } }
    });
    if (Responses?.[TABLE]) all.push(...Responses[TABLE]);
  }
  return all;
}

async function fListBranch(fList, type, subtype, locale) {
  const localeStr = typeof locale === 'string' ? locale : '';
  const resourceArray = String(fList).split(',');
  const cacheable = resourceArray.every(id => CACHEABLE_F_ID.test(id));
  const cacheKey = `init:${fList}:${localeStr}`;
  const cachedInit = cacheable ? metadataCache.get(cacheKey) : undefined;
  if (cachedInit) return cachedInit;

  return once(cacheKey, async () => {
    const items = await batchGetByIds(resourceArray);
    const countLength = localeStr ? localeStr.length + 1 : 0;
    const result = {};
    for (const item of items) {
      const decoded = decodeFromRead(item);
      const id = String(decoded._id);
      const key = countLength ? id.substr(0, id.length - countLength) : id;
      result[key] = decoded.data;
    }
    if (cacheable) metadataCache.set(cacheKey, result);
    return result;
  });
}

async function queryBranch(options) {
  const {
    start = 0, end = 50, type, subtype = '', year, delta = 10,
    wiki, search, mustGeo, discover
  } = options;

  // JSON keeps a missing filter (false) apart from the text "false" (pentest F3).
  const cacheKey = `query:${JSON.stringify([type, subtype, year, delta, +start, +end, wiki || '', search || '', mustGeo || '', discover || ''])}`;
  const cached = metadataCache.get(cacheKey);
  if (cached) return cached;

  const subtypes = subtype
    ? subtype.split(',').filter(s => s && s !== 'es')
    : [];
  const yearLo = year ? year - delta : null;
  const yearHi = year ? year + delta : null;

  // GSI selection is conservative: items missing a GSI key attribute do not
  // appear in that GSI (e.g. an item without `subtype` is invisible to
  // GSI-TypeSubtype and GSI-SubtypeYear). To preserve correctness we only
  // route through a GSI when the request constrains the index's hash key —
  // i.e., subtype is provided. The hot-path bug from #154 was the
  // type+subtype+year query (~99% of the RCU spike); type-only queries fall
  // back to Scan so we never miss items lacking subtype.
  if ((subtypes.length > 0 && year) || (type && subtypes.length > 0)) {
    return once(cacheKey, async () => {
      const rawItems = (subtypes.length > 0 && year)
        ? await querySubtypeYearGSI(subtypes, yearLo, yearHi, { type, wiki })
        : await queryTypeSubtypeGSI(type, subtypes, { yearLo: null, yearHi: null, wiki });
      const items = filterAndSort(rawItems.map(i => decodeFromRead(i)), { search, mustGeo });
      const paged = items.slice(+start, (+start) + (+end));
      const result = search ? paged.map(item => item._id) : paged;
      metadataCache.set(cacheKey, result);
      return result;
    });
  }

  // Scan: cache the filtered, sorted list of LIST_FIELDS (small, and shared by
  // every page), then load full items for this page only.
  const listKey = `list:${JSON.stringify([type, subtype, year, delta, wiki || '', search || '', mustGeo || ''])}`;
  const list = metadataCache.get(listKey) || await once(listKey, () => withLoadSlot(async () => {
    const rows = await scanWithFilter({ year, yearLo, yearHi, wiki, type, subtypes });
    const sorted = filterAndSort(rows, { search, mustGeo });
    metadataCache.set(listKey, sorted);
    return sorted;
  }));
  const paged = list.slice(+start, (+start) + (+end));

  if (search) {
    const result = paged.map(item => item._id);
    metadataCache.set(cacheKey, result);
    return result;
  }

  const ids = paged.slice(0, MAX_PAGE_ITEMS).map(item => item._id);
  return once(cacheKey, () => withLoadSlot(() => loadPage(ids, toPlainJson)));
}

function filterAndSort(input, { search, mustGeo }) {
  let items = input;
  if (search) {
    const lc = String(search).toLowerCase();
    items = items.filter(i =>
      (i._id && String(i._id).toLowerCase().includes(lc)) ||
      (i.name && String(i.name).toLowerCase().includes(lc))
    );
  }

  if (mustGeo) {
    items = items.filter(i => i.coo && Array.isArray(i.coo) && i.coo.length === 2);
  }

  return items.sort((a, b) => {
    const av = a.score; const bv = b.score;
    if (av !== bv) {
      if (av === undefined || av === null) return 1;
      if (bv === undefined || bv === null) return -1;
      return av < bv ? 1 : -1;
    }
    // Stable tiebreaker so equal-score items have a deterministic order
    // across requests (e.g. for paging consistency).
    const aid = a._id ?? '';
    const bid = b._id ?? '';
    if (aid === bid) return 0;
    return aid < bid ? -1 : 1;
  });
}

// Full items for `ids`, in that order, read 100 per BatchGet and mapped as
// each batch arrives, so the large SDK objects of one batch at most are alive.
async function loadPage(ids, mapItem) {
  const page = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const found = new Map((await batchGetByIds(chunk)).map(item => [String(item._id), item]));
    for (const id of chunk) {
      const item = found.get(String(id));
      if (item) page.push(mapItem(decodeFromRead(item)));
    }
  }
  return page;
}

// The same JSON the response gets, as objects JSON.parse built: for the
// year-keyed `ap` items about 6 times less heap than the SDK's.
function toPlainJson(item) {
  return JSON.parse(JSON.stringify(item));
}

// Requests for the same uncached result share one load. A request that
// joins one gets data as old as the load (edge-cache.js).
const inFlight = new Map();
function once(key, load) {
  const shared = inFlight.get(key);
  if (shared) {
    noteSharedLoad(shared.startedAt);
    return shared.promise;
  }
  const entry = { startedAt: dataReadAt(), promise: load().finally(() => inFlight.delete(key)) };
  inFlight.set(key, entry);
  return entry.promise;
}

let loadsRunning = 0;
const loadQueue = [];
async function withLoadSlot(work) {
  if (loadsRunning < MAX_CONCURRENT_LOADS) {
    loadsRunning++;
  } else {
    await new Promise(resolve => loadQueue.push(resolve));
  }
  try {
    return await work();
  } finally {
    // Hand the slot straight to the next waiter, if any.
    const next = loadQueue.shift();
    if (next) next();
    else loadsRunning--;
  }
}

async function querySubtypeYearGSI(subtypes, yearLo, yearHi, extra) {
  const filterParts = [];
  const filterValues = {};
  const filterNames = {};
  if (extra.type) {
    filterValues[':__type'] = extra.type;
    filterNames['#__type'] = 'type';
    filterParts.push('#__type = :__type');
  }
  if (extra.wiki) {
    filterValues[':__wiki'] = extra.wiki;
    filterNames['#__wiki'] = 'wiki';
    filterParts.push('#__wiki = :__wiki');
  }

  const queries = subtypes.map(st => paginatedQuery({
    TableName: TABLE,
    IndexName: 'GSI-SubtypeYear',
    KeyConditionExpression: '#__subtype = :__subtype AND #__year BETWEEN :__yearLo AND :__yearHi',
    ExpressionAttributeNames: {
      '#__subtype': 'subtype',
      '#__year': 'year',
      ...filterNames
    },
    ExpressionAttributeValues: {
      ':__subtype': st,
      ':__yearLo': yearLo,
      ':__yearHi': yearHi,
      ...filterValues
    },
    ...(filterParts.length ? { FilterExpression: filterParts.join(' AND ') } : {})
  }));

  const results = await Promise.all(queries);
  return dedupeById(results.flat());
}

async function queryTypeSubtypeGSI(type, subtypes, extra) {
  const queries = subtypes.map(st => paginatedQuery(buildTypeSubtypeParams(type, st, extra)));
  const results = await Promise.all(queries);
  return dedupeById(results.flat());
}

function buildTypeSubtypeParams(type, subtype, extra) {
  const filterParts = [];
  const filterValues = {};
  const filterNames = {};
  if (extra.yearLo !== null && extra.yearHi !== null) {
    filterValues[':__yearLo'] = extra.yearLo;
    filterValues[':__yearHi'] = extra.yearHi;
    filterNames['#__year'] = 'year';
    filterParts.push('#__year BETWEEN :__yearLo AND :__yearHi');
  }
  if (extra.wiki) {
    filterValues[':__wiki'] = extra.wiki;
    filterNames['#__wiki'] = 'wiki';
    filterParts.push('#__wiki = :__wiki');
  }

  const params = {
    TableName: TABLE,
    IndexName: 'GSI-TypeSubtype',
    KeyConditionExpression: '#__type = :__type AND #__subtype = :__subtype',
    ExpressionAttributeNames: { '#__type': 'type', '#__subtype': 'subtype', ...filterNames },
    ExpressionAttributeValues: { ':__type': type, ':__subtype': subtype, ...filterValues }
  };
  if (filterParts.length) params.FilterExpression = filterParts.join(' AND ');
  return params;
}

function checkCap(items, source) {
  if (items.length >= MAX_ITEMS_IN_MEMORY) {
    console.warn(
      `[metadata] ${source} hit MAX_ITEMS_IN_MEMORY=${MAX_ITEMS_IN_MEMORY} — truncating. ` +
      'The table or matching item-set may have grown beyond expected bounds.'
    );
    return true;
  }
  return false;
}

// Returns only LIST_FIELDS of the matching items.
async function scanWithFilter({ year, yearLo, yearHi, wiki, type, subtypes = [] }) {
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
      const k = `:__subtype${i}`;
      values[k] = s;
      return k;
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
    const out = await getDocClient().send(new ScanCommand(params));
    if (out.Items) items.push(...out.Items);
    next = out.LastEvaluatedKey;
    if (checkCap(items, 'scanWithFilter')) break;
  } while (next);
  return items;
}

async function paginatedQuery(baseParams) {
  const items = [];
  let next;
  do {
    const params = next ? { ...baseParams, ExclusiveStartKey: next } : baseParams;
    const out = await getDocClient().send(new QueryCommand(params));
    if (out.Items) items.push(...out.Items);
    next = out.LastEvaluatedKey;
    if (checkCap(items, `paginatedQuery(${baseParams.IndexName || 'main'})`)) break;
  } while (next);
  return items;
}

function dedupeById(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const id = item?._id;
    if (id === undefined) { out.push(item); continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

async function defaultBranch(start, end) {
  const cacheKey = `default:${start}:${end}`;
  const cached = metadataCache.get(cacheKey);
  if (cached) return cached;

  return once(cacheKey, () => withLoadSlot(async () => {
    // Same scan pages, sort and paging as before, on `_id` and `score` only.
    const rows = await new DynamoQuery(MetadataDynamo, {})
      .project(['_id', 'score'])
      .skip(+start)
      .limit(+end)
      .sort({ score: -1 })
      .lean()
      .exec();

    const ids = rows.slice(0, MAX_PAGE_ITEMS).map(row => row._id);
    const result = await loadPage(ids, (decoded) => {
      // A few items have no `data` at all.
      const dataString = decoded.data === undefined ? '' : JSON.stringify(decoded.data).substring(0, 200);
      decoded.data = dataString + ((dataString.length === 200) ? '...' : '');
      return decoded;
    });
    metadataCache.set(cacheKey, result);
    return result;
  }));
}
