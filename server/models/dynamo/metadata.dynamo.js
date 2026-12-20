import { GetCommand, PutCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import httpStatus from 'http-status';

import APIError from '../../helpers/APIError.js';
import DynamoDocument from './dynamo-document.js';
import DynamoQuery, { DEFAULT_PAGE_SIZE } from './dynamo-query.js';
import QueryProxy from './query-proxy.js';
import { BatchGetProxy } from './batch-get-proxy.js';
import { getDocClient, getDynamoClient, tableName, batchGetWithRetry, isPossibleKey } from './dynamo-client.js';
import { prepareForWrite, decodeFromRead } from './compression.js';
import BoundedCache from '../../helpers/bounded-cache.js';
import { cacheDataAge, dataReadAt, noteCachedRead, noteSharedLoad } from '../../helpers/edge-cache.js';
import { markDirty, markDirtyDeferred } from '../../helpers/edge-invalidation.js';

const TABLE = tableName('metadata');
const MB = 1024 * 1024;
// How long this process keeps what it read. Also bounds staleness in
// environments that didn't handle a write (save() only clears the caches of
// the one that did). Everything served from these caches reports its age, so
// the edge never keeps an older copy past its expiry (edge-cache.js).
const CACHE_TTL_MS = 60 * 60 * 1000;

// Results that are cheap to rebuild: GSI query results (a type=e list is
// about 165 KB) and pages of the plain list. Bounded so that a client
// sweeping many parameter combinations evicts old entries instead of
// exhausting memory. maxBytes counts JSON length, which understates heap use
// several times (see areaCache).
export const metadataCache = new BoundedCache({
  maxEntries: 500,
  maxBytes: 8 * MB,
  maxEntryBytes: 4 * MB,
  ttlMs: CACHE_TTL_MS,
  ...cacheDataAge
});

// The init dictionaries (`f` lists), one entry per item id, outside the LRU
// above so that no other request evicts them. Only ids that CACHEABLE_F_ID
// matches and that exist are stored: the table has 91 (2026-12: 2.1 MB of
// JSON in total, the six base dictionaries that exist 1.0 MB), far below
// these bounds.
export const initCache = new BoundedCache({
  maxEntries: 200,
  maxBytes: 6 * MB,
  maxEntryBytes: 4 * MB,
  ttlMs: CACHE_TTL_MS,
  ...cacheDataAge
});
// The init dictionaries, optionally localized (e.g. ruler_de); other ids are
// served but not cached.
const CACHEABLE_F_ID = /^(provinces|ruler|culture|religion|capital|province|religionGeneral)(_[a-z]{2,3})?$/;
// Of the seven base dictionaries one may not exist (production has no
// `capital`, which chronas.org asks for). That is remembered too, so the
// init request needs no read while its entries live, but only after a
// BatchGet that read every key (a throttled one fails instead). Only these
// seven names can be remembered as missing: no request can add an entry for
// any other id that doesn't exist.
const BASE_INIT_ID = /^(provinces|ruler|culture|religion|capital|province|religionGeneral)$/;
const MISSING = Object.freeze({ missing: true });

// Sanity cap on in-memory materialization of a GSI query.
const MAX_ITEMS_IN_MEMORY = 25000;
// Scan-backed lists (a type, year, wiki or search without a subtype, and the
// plain list) filter, sort and page an index of the whole table that this
// process reads once per CACHE_TTL_MS: one projected Scan of INDEX_FIELDS
// (for the 38,285 items of 2026-12 about 1,700 read units, 5.4 MB of JSON and
// 8 to 9 MB of heap). A request then loads full items for its page only, 100
// per BatchGet. Before the index, every distinct list read the table itself,
// and results stopped after the Scan page that reached 25,000 items. A full
// item can take far more heap than its JSON: the SDK builds year-keyed maps
// such as {"1000": "Rome"} key by key, and V8 gives each a holey elements
// store of up to 12 KB, so a scan returning the 2,416 `ap` items (2.5 MB of
// JSON) held 268 MB, and three at once ended the process (2026-10-28).
const INDEX_FIELDS = ['_id', 'name', 'score', 'coo', 'type', 'subtype', 'year', 'wiki'];
// Far above the table size; reaching it is logged, and the index keeps what it read.
const MAX_INDEX_ITEMS = 100000;
// Full items loaded for one scan-backed page. Known callers ask for at most
// 150 (legacy Discover) or 25 (legacy admin list).
const MAX_PAGE_ITEMS = 1000;
// Scan-backed loads (the index, pages) running at once in this process; the
// rest wait in turn.
const MAX_CONCURRENT_LOADS = 2;

// The index of the whole table: { rows, dataAt, expiresAt }, rows sorted
// like the lists (compareListOrder). A clear bumps the generation, so
// nothing whose read started before a write is kept: no index, no init
// dictionary, no list result.
let tableIndex = null;
let indexReleaseTimer = null;
let cacheGeneration = 0;

/** Drop everything this process cached of the table (after a write). */
export function clearMetadataCaches() {
  metadataCache.clear();
  initCache.clear();
  dropIndex();
  cacheGeneration += 1;
}

/** The current index of the table, or null (for tests). */
export function currentMetadataIndex() {
  return tableIndex;
}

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

  /**
   * The items of `ids` that exist (decoded plain objects, any order), or an
   * IncompleteBatchGetError when DynamoDB still leaves keys unprocessed after
   * the retries, so a missing item always means it does not exist. The read
   * is strongly consistent by default, so a write just before it is seen too
   * (the maintenance scripts; twice the read units of find() by ids, which
   * keeps a partial result instead). `consistent: false` (getLinked) reads
   * eventually consistent, at the read units of find().
   */
  static async findByIdsComplete(ids, { consistent = true } = {}) {
    if (!Array.isArray(ids)) throw new Error('findByIdsComplete: ids must be an array');
    return (await batchGetByIds(ids, { complete: true, consistent })).map(item => decodeFromRead(item));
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
    clearMetadataCaches();
    if (options.deferEdgeInvalidation) markDirtyDeferred('metadata');
    else markDirty('metadata');
    return this;
  }

  async deleteOne() {
    const result = await super.deleteOne();
    clearMetadataCaches();
    markDirty('metadata');
    return result;
  }
}

/**
 * The items of `ids` that exist, in any order, 100 per BatchGet. With
 * `complete`, keys that DynamoDB still leaves unprocessed after the retries
 * (throttling) fail the read, so the request answers 5xx, which neither the
 * caches here nor the edge keep, instead of a result that silently lacks
 * items. find() by ids (linked items) keeps the partial result.
 * `consistent` makes it a strongly consistent read (findByIdsComplete only:
 * the request paths stay eventually consistent, at half the read units).
 * The ids are read once each: DynamoDB refuses a BatchGet that names a key
 * twice (`?f=ruler,ruler`).
 */
async function batchGetByIds(ids, { complete = false, consistent = false } = {}) {
  const all = [];
  const unique = [...new Set(ids.map(String))];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const keys = { Keys: chunk.map(_id => ({ _id })) };
    if (consistent) keys.ConsistentRead = true;
    const { Responses, UnprocessedKeys } = await batchGetWithRetry({
      RequestItems: { [TABLE]: keys }
    });
    if (complete && UnprocessedKeys) throw incompleteRead(UnprocessedKeys);
    if (Responses?.[TABLE]) all.push(...Responses[TABLE]);
  }
  return all;
}

function incompleteRead(unprocessed) {
  const keys = unprocessed[TABLE]?.Keys?.length ?? 0;
  const error = new Error(`BatchGetItem left ${keys} keys of ${TABLE} unprocessed`);
  error.name = 'IncompleteBatchGetError';
  return error;
}

/**
 * The init dictionaries: `{ <id without the locale suffix>: <data> }` for
 * every id of the list that exists, in the order of the list. Assembled from
 * one cached entry per id; only the ids not cached are read.
 */
async function fListBranch(fList, type, subtype, locale) {
  const localeStr = typeof locale === 'string' ? locale : '';
  const ids = String(fList).split(',');
  const countLength = localeStr ? localeStr.length + 1 : 0;

  const entries = new Map();
  const toLoad = [];
  for (const id of ids) {
    const cached = CACHEABLE_F_ID.test(id) ? initCache.get(id) : undefined;
    if (cached) entries.set(id, cached);
    else toLoad.push(id);
  }
  if (toLoad.length) {
    const generation = cacheGeneration;
    const loaded = await once(`init:${generation}:${toLoad.join(',')}`, () => loadInitEntries(toLoad, generation));
    for (const [id, entry] of loaded) entries.set(id, entry);
  }

  const result = {};
  for (const id of ids) {
    const entry = entries.get(id);
    if (!entry || entry.missing) continue;
    const key = countLength ? id.substr(0, id.length - countLength) : id;
    result[key] = entry.data;
  }
  return result;
}

async function loadInitEntries(ids, generation) {
  const loaded = new Map();
  // Complete or failed: a key left unprocessed must not pass for an id that
  // doesn't exist.
  const items = await batchGetByIds(ids, { complete: true });
  const keep = generation === cacheGeneration;
  for (const item of items) {
    const decoded = decodeFromRead(item);
    const id = String(decoded._id);
    const entry = { data: decoded.data };
    loaded.set(id, entry);
    if (keep && CACHEABLE_F_ID.test(id)) initCache.set(id, entry);
  }
  for (const id of ids) {
    if (keep && !loaded.has(id) && BASE_INIT_ID.test(id)) initCache.set(id, MISSING);
  }
  return loaded;
}

async function queryBranch(options) {
  const {
    start = 0, end = 50, type, subtype = '', year, delta = 10,
    wiki, search, mustGeo, discover
  } = options;

  // JSON keeps a missing filter (false) apart from the text "false" (pentest F3).
  const cacheKey = `query:${JSON.stringify([type, subtype, year, delta, +start, +end, wiki || '', search || '', mustGeo || '', discover || ''])}`;

  const subtypes = subtype
    ? subtype.split(',').filter(s => s && s !== 'es')
    : [];
  const yearLo = year ? year - delta : null;
  const yearHi = year ? year + delta : null;
  // A load shares its result with the requests of the same generation only,
  // and is cached only if no write came while it ran.
  const generation = cacheGeneration;

  // GSI selection is conservative: items missing a GSI key attribute do not
  // appear in that GSI (e.g. an item without `subtype` is invisible to
  // GSI-TypeSubtype and GSI-SubtypeYear). To preserve correctness we only
  // route through a GSI when the request constrains the index's hash key —
  // i.e., subtype is provided. The hot-path bug from #154 was the
  // type+subtype+year query (~99% of the RCU spike); type-only queries fall
  // back to the table index so we never miss items lacking subtype.
  if ((subtypes.length > 0 && year) || (type && subtypes.length > 0)) {
    const cached = metadataCache.get(cacheKey);
    if (cached) return cached;
    return once(`${generation}:${cacheKey}`, async () => {
      const rawItems = (subtypes.length > 0 && year)
        ? await querySubtypeYearGSI(subtypes, yearLo, yearHi, { type, wiki })
        : await queryTypeSubtypeGSI(type, subtypes, { yearLo: null, yearHi: null, wiki });
      const items = filterAndSort(rawItems.map(i => decodeFromRead(i)), { search, mustGeo });
      const paged = items.slice(+start, (+start) + (+end));
      const result = search ? paged.map(item => item._id) : paged;
      if (generation === cacheGeneration) metadataCache.set(cacheKey, result);
      return result;
    });
  }

  // The table index, filtered like the Scan this replaces: the year between
  // year - delta and year + delta (numbers only), wiki, type and subtype
  // equal, `search` in the _id or name (any case), `coo` a point.
  const index = await metadataIndex();
  const matches = indexFilter({ year, yearLo, yearHi, wiki, type, subtypes, search, mustGeo });
  const paged = pageOf(index.rows, matches, start, end);

  if (search) return paged.map(item => item._id);

  const ids = paged.slice(0, MAX_PAGE_ITEMS).map(item => item._id);
  return once(`${generation}:${cacheKey}`, () => withLoadSlot(() => loadPage(ids, toPlainJson)));
}

/**
 * Whether a row of the index passes the filters of a scan-backed list:
 * the FilterExpression the Scan had (BETWEEN on a number, equality on
 * strings), then the search and geo filters of filterAndSort.
 */
function indexFilter({ year, yearLo, yearHi, wiki, type, subtypes = [], search, mustGeo }) {
  const lc = search ? String(search).toLowerCase() : '';
  return row => (!year || (typeof row.year === 'number' && row.year >= yearLo && row.year <= yearHi))
    && (!wiki || row.wiki === wiki)
    && (!type || row.type === type)
    && (subtypes.length === 0 || subtypes.includes(row.subtype))
    && (!search || matchesSearch(row, lc))
    && (!mustGeo || hasPoint(row));
}

const matchesSearch = (item, lc) =>
  Boolean((item._id && String(item._id).toLowerCase().includes(lc)) ||
    (item.name && String(item.name).toLowerCase().includes(lc)));

const hasPoint = item => Boolean(item.coo && Array.isArray(item.coo) && item.coo.length === 2);

/**
 * `rows.filter(matches).slice(start, start + end)`, without filtering past
 * the page when both are non-negative integers (always, through the API).
 */
function pageOf(rows, matches, start, end) {
  const from = +start;
  const length = +end;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(length) || from < 0 || length < 0) {
    return rows.filter(matches).slice(from, from + length);
  }
  const page = [];
  let skipped = 0;
  for (const row of rows) {
    if (page.length >= length) break;
    if (!matches(row)) continue;
    if (skipped < from) {
      skipped += 1;
      continue;
    }
    page.push(row);
  }
  return page;
}

function filterAndSort(input, { search, mustGeo }) {
  let items = input;
  if (search) {
    const lc = String(search).toLowerCase();
    items = items.filter(i => matchesSearch(i, lc));
  }

  if (mustGeo) {
    items = items.filter(hasPoint);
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

/**
 * The order of the index: filterAndSort's (highest score first, items
 * without a score last, ties by _id), as a total order: a missing score is
 * missing whether it is absent or null.
 */
function compareListOrder(a, b) {
  const aMissing = a.score === undefined || a.score === null;
  const bMissing = b.score === undefined || b.score === null;
  if (aMissing !== bMissing) return aMissing ? 1 : -1;
  if (!aMissing && a.score !== b.score) return a.score < b.score ? 1 : -1;
  const aid = a._id ?? '';
  const bid = b._id ?? '';
  if (aid === bid) return 0;
  return aid < bid ? -1 : 1;
}

/**
 * The index of the whole table, read once per CACHE_TTL_MS by one request at
 * a time; the others wait for it. Reports the index's age to the request's
 * edge-cache record, as a cache hit does.
 */
async function metadataIndex() {
  const index = liveIndex() || await buildIndex();
  noteCachedRead(index);
  return index;
}

function liveIndex() {
  if (tableIndex && tableIndex.expiresAt <= Date.now()) dropIndex();
  return tableIndex;
}

function buildIndex() {
  return once(`index:${cacheGeneration}`, () => withLoadSlot(async () => {
    // Built by another request while this one waited for a slot. A kept
    // index was always read after the last write (a write drops it).
    const built = liveIndex();
    if (built) return built;
    const generation = cacheGeneration;
    const dataAt = dataReadAt();
    const rows = await scanIndexRows();
    rows.sort(compareListOrder);
    const index = { rows, dataAt, expiresAt: Date.now() + CACHE_TTL_MS };
    // Not kept if a write came during the Scan; the requests waiting for
    // this build still get it, as they started before that write.
    if (generation === cacheGeneration) keepIndex(index);
    return index;
  }));
}

// Keeps the index until it expires. A timer drops it then, also when no
// later list asks for it: an environment can live for hours after one
// table-wide list, with its memory billed for all of that time.
function keepIndex(index) {
  dropIndex();
  tableIndex = index;
  scheduleIndexRelease();
}

function scheduleIndexRelease() {
  indexReleaseTimer = setTimeout(releaseExpiredIndex, Math.max(0, tableIndex.expiresAt - Date.now()));
  indexReleaseTimer.unref?.();
}

function releaseExpiredIndex() {
  indexReleaseTimer = null;
  if (!tableIndex) return;
  if (tableIndex.expiresAt <= Date.now()) tableIndex = null;
  else scheduleIndexRelease();
}

function dropIndex() {
  tableIndex = null;
  clearTimeout(indexReleaseTimer);
  indexReleaseTimer = null;
}

// INDEX_FIELDS of every item, one Scan page after the other, as objects of
// one shape (the SDK's have their attributes in any order).
async function scanIndexRows() {
  const names = {};
  const projection = INDEX_FIELDS.map((field, i) => {
    names[`#__f${i}`] = field;
    return `#__f${i}`;
  }).join(', ');
  const rows = [];
  let next;
  do {
    const out = await getDocClient().send(new ScanCommand({
      TableName: TABLE,
      ProjectionExpression: projection,
      ExpressionAttributeNames: names,
      ...(next ? { ExclusiveStartKey: next } : {})
    }));
    for (const item of out.Items || []) {
      rows.push({
        _id: item._id,
        name: item.name,
        score: item.score,
        coo: item.coo,
        type: item.type,
        subtype: item.subtype,
        year: item.year,
        wiki: item.wiki
      });
    }
    next = out.LastEvaluatedKey;
    if (next && rows.length >= MAX_INDEX_ITEMS) {
      console.warn({ msg: 'metadataIndexCapped', items: rows.length, cap: MAX_INDEX_ITEMS });
      break;
    }
  } while (next);
  return rows;
}

// Full items for `ids`, in that order, read 100 per BatchGet and mapped as
// each batch arrives, so the large SDK objects of one batch at most are
// alive. A batch that stays incomplete fails the page (batchGetByIds).
async function loadPage(ids, mapItem) {
  const page = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const found = new Map((await batchGetByIds(chunk, { complete: true })).map(item => [String(item._id), item]));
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

// The plain list: the whole index in its order, a page of full items with
// `data` cut to 200 characters. Start and end are normalized as the Scan
// query that served it before did (DynamoQuery skip and limit).
async function defaultBranch(start, end) {
  const cacheKey = `default:${start}:${end}`;
  const cached = metadataCache.get(cacheKey);
  if (cached) return cached;

  const generation = cacheGeneration;
  const index = await metadataIndex();
  const skip = Number.isSafeInteger(+start) && +start > 0 ? +start : 0;
  const limit = Number.isSafeInteger(+end) && +end > 0 ? +end : DEFAULT_PAGE_SIZE;
  return once(`${generation}:${cacheKey}`, () => withLoadSlot(async () => {
    const ids = index.rows.slice(skip, skip + Math.min(limit, MAX_PAGE_ITEMS)).map(row => row._id);
    const result = await loadPage(ids, (decoded) => {
      // A few items have no `data` at all.
      const dataString = decoded.data === undefined ? '' : JSON.stringify(decoded.data).substring(0, 200);
      decoded.data = dataString + ((dataString.length === 200) ? '...' : '');
      return decoded;
    });
    // Built from the index: never kept longer than it, and not at all if a
    // write came after this request began.
    if (generation === cacheGeneration) metadataCache.set(cacheKey, result, { expiresAt: index.expiresAt });
    return result;
  }));
}
