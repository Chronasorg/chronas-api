import { GetCommand, PutCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import httpStatus from 'http-status';

import APIError from '../../helpers/APIError.js';
import DynamoDocument from './dynamo-document.js';
import DynamoQuery from './dynamo-query.js';
import QueryProxy from './query-proxy.js';
import { BatchGetProxy } from './batch-get-proxy.js';
import { getDocClient, getDynamoClient, tableName, batchGetWithRetry, isPossibleKey } from './dynamo-client.js';
import { markDirty } from '../../helpers/edge-invalidation.js';

const TABLE = tableName('markers');
// The types a year request without `types` asks GSI-TypeYear for. The
// Wikidata types 'wp' (person) and 'wb' (battle) are left out on purpose, so
// the default map stays as it is (issue #17): never add them here.
export const ALL_MARKER_TYPES = ['a', 'at', 'e', 'm', 'op', 'p', 'r', 's', 'c', 'ca', 'w'];
// Answered only when a request names them in `types` (or asks for the ids in
// `wikis`); a request without `types` never gets them, with or without a year.
export const OPT_IN_MARKER_TYPES = ['wp', 'wb'];

export default class MarkerDynamo extends DynamoDocument {
  static tableName = TABLE;

  static find(filter = {}) {
    if (filter._id && filter._id.$in) {
      return new BatchGetProxy({
        ids: filter._id.$in,
        fetch: batchGetByIds,
        hydrate: (item, lean) => (lean ? item : new MarkerDynamo(item))
      });
    }
    return new DynamoQuery(MarkerDynamo, filter);
  }

  /**
   * The items of `ids` that exist (plain objects, any order), or an
   * IncompleteBatchGetError when DynamoDB still leaves keys unprocessed after
   * the retries, so a missing item always means it does not exist. The read
   * is strongly consistent, so a write just before it is seen too (the
   * maintenance scripts; twice the read units of find() by ids, which keeps a
   * partial, eventually consistent result instead).
   */
  static async findByIdsComplete(ids) {
    if (!Array.isArray(ids)) throw new Error('findByIdsComplete: ids must be an array');
    return batchGetByIds(ids, { complete: true, consistent: true });
  }

  static findById(id) {
    const promise = (async () => {
      if (!isPossibleKey(id)) return null;
      const { Item } = await getDocClient().send(new GetCommand({
        TableName: TABLE,
        Key: { _id: String(id) }
      }));
      return Item ? new MarkerDynamo(Item) : null;
    })();
    return new QueryProxy(promise);
  }

  static async get(id) {
    const doc = await MarkerDynamo.findById(id).exec();
    if (doc) return doc;
    throw new APIError('No such marker exists!', httpStatus.NOT_FOUND);
  }

  static async estimatedDocumentCount() {
    const { Table } = await getDynamoClient().send(new DescribeTableCommand({
      TableName: TABLE
    }));
    return Table?.ItemCount ?? 0;
  }

  static count() {
    return { exec: () => MarkerDynamo.estimatedDocumentCount() };
  }

  static async list(options = {}) {
    const {
      start = 0, length = 2000, sort = 'name', order = 'asc',
      filter = '', year, end, delta = 10, includeMarkers = true,
      typeArray: rawTypeArray, wikiArray: rawWikiArray, search, format, migrationDelta
    } = options;

    if (!includeMarkers) return [];

    const typeArray = normalizeArray(rawTypeArray);
    const wikiArray = normalizeArray(rawWikiArray);
    const actualDelta = migrationDelta || delta;
    let items;

    const hasYear = year !== false && year !== undefined;
    if (typeArray && hasYear) {
      items = await queryByTypeAndYear(typeArray, year, actualDelta, end);
    } else if (wikiArray) {
      items = await batchGetByWikis(wikiArray);
    } else if (typeArray) {
      // `types` without a year: the whole type from GSI-TypeYear (issue #17).
      items = await queryByTypeAndYear(typeArray);
    } else if (hasYear) {
      items = await queryByTypeAndYear(ALL_MARKER_TYPES, year, actualDelta, end);
    } else {
      items = await scanLimited(length, m => !OPT_IN_MARKER_TYPES.includes(m.type));
    }

    if (wikiArray && !typeArray) {
      // already filtered by batchGetByWikis
    } else if (wikiArray) {
      items = items.filter(m => wikiArray.includes(m._id));
    }

    if (search) {
      const lc = search.toLowerCase();
      items = items.filter(m =>
        (m.name && m.name.toLowerCase().includes(lc)) ||
        (m.wiki && m.wiki.toLowerCase().includes(lc)) ||
        (m._id && String(m._id).toLowerCase().includes(lc))
      );
    }

    if (filter) {
      const lc = filter.toLowerCase();
      items = items.filter(m => m.name && m.name.toLowerCase().includes(lc));
    }

    const dir = order === 'desc' ? -1 : 1;
    items.sort((a, b) => {
      const av = a[sort]; const bv = b[sort];
      if (av === bv) return 0;
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      return av < bv ? -dir : dir;
    });

    const paged = items.slice(start, start + length);

    if (format === 'geojson') {
      return {
        type: 'FeatureCollection',
        features: paged.map(m => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: m.coo || [0, 0] },
          properties: {
            id: m._id, name: m.name, year: m.year, type: m.type,
            wiki: m.wiki, capital: m.capital, partOf: m.partOf, end: m.end, names: m.names
          }
        }))
      };
    }
    return paged;
  }

  static aggregate(pipeline) {
    const promise = (async () => {
      if (!Array.isArray(pipeline) || !pipeline[0]?.$group) {
        throw new Error('MarkerDynamo.aggregate: only [{$group}] supported');
      }
      const field = typeof pipeline[0].$group._id === 'string'
        ? pipeline[0].$group._id.replace('$', '') : null;
      const items = await scanAll();
      const counts = {};
      for (const item of items) {
        const key = field ? (item[field] ?? null) : null;
        counts[key] = (counts[key] || 0) + 1;
      }
      return Object.entries(counts).map(([k, v]) => ({
        _id: k === 'null' ? null : k, count: v
      }));
    })();
    return { exec: () => promise, then: (ok, fail) => promise.then(ok, fail), catch: fn => promise.catch(fn) };
  }

  // Marker lists show markers, and /v1/metadata/:id/getLinked embeds them
  // (name, year, type, coordinates, score), so both are invalidated.
  async save() {
    const item = this.toObject();
    await getDocClient().send(new PutCommand({ TableName: TABLE, Item: item }));
    markDirty('markers', 'metadata');
    return this;
  }

  async deleteOne() {
    const result = await super.deleteOne();
    markDirty('markers', 'metadata');
    return result;
  }
}

function normalizeArray(val) {
  if (!val) return null;
  if (Array.isArray(val)) return val.length ? val : null;
  if (typeof val === 'string') {
    const arr = val.split(',').map(s => s.trim()).filter(Boolean);
    return arr.length ? arr : null;
  }
  return null;
}

/**
 * Most items one list request reads from the type/year index. The largest
 * real request (every city, year -5000 to 2100) reads about 4,700; an
 * all-types request over thousands of years would otherwise read the whole
 * table (pentest F4). Past the cap the result is incomplete.
 *
 * The budget is reserved before each page is requested and sent as the
 * page's Limit, so the parallel queries of one request (one per type) can
 * never read more than the cap together. Pages are at most QUERY_PAGE_ITEMS
 * so all eleven types get a first page out of the budget.
 */
export const MAX_QUERY_ITEMS = 20000;
export const QUERY_PAGE_ITEMS = 1000;

// Without a year (`year` undefined) the key condition is the type alone.
async function queryByTypeAndYear(typeArray, year, delta, end) {
  const client = getDocClient();
  const budget = { left: MAX_QUERY_ITEMS };
  let key;
  if (year === undefined) {
    key = {
      KeyConditionExpression: '#t = :t',
      ExpressionAttributeNames: { '#t': 'type' },
      values: {}
    };
  } else {
    const yearLo = year - delta;
    const yearHi = end !== false && end !== undefined ? end : year + delta;
    key = {
      KeyConditionExpression: '#t = :t AND #y BETWEEN :lo AND :hi',
      ExpressionAttributeNames: { '#t': 'type', '#y': 'year' },
      values: { ':lo': yearLo, ':hi': yearHi }
    };
  }

  const queries = typeArray.map(type => paginatedQuery(client, budget, {
    TableName: TABLE,
    IndexName: 'GSI-TypeYear',
    KeyConditionExpression: key.KeyConditionExpression,
    ExpressionAttributeNames: key.ExpressionAttributeNames,
    ExpressionAttributeValues: { ':t': type, ...key.values }
  }));

  const results = await Promise.all(queries);
  return results.flat();
}

// `budget.left` is shared by the queries of one request. Each page reserves
// its Limit before it is sent and gives back what it didn't use. The key
// condition is the only condition, so DynamoDB returns at most Limit items.
async function paginatedQuery(client, budget, baseParams) {
  const items = [];
  let next;
  do {
    const reserved = Math.min(QUERY_PAGE_ITEMS, budget.left);
    if (reserved <= 0) break;
    budget.left -= reserved;
    const params = { ...baseParams, Limit: reserved };
    if (next) params.ExclusiveStartKey = next;
    const out = await client.send(new QueryCommand(params));
    const got = (out.Items || []).slice(0, reserved);
    items.push(...got);
    budget.left += reserved - got.length;
    next = out.LastEvaluatedKey;
  } while (next);
  return items;
}

// The ids arrive decoded and without duplicates (markerListParams).
async function batchGetByWikis(wikiArray) {
  return batchGetByIds(wikiArray);
}

// With `complete`, keys still unprocessed after the retries fail the read;
// `consistent` makes it a strongly consistent read. The ids are read once
// each: DynamoDB refuses a BatchGet that names a key twice.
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
    if (complete && UnprocessedKeys) {
      const error = new Error(`BatchGetItem left ${UnprocessedKeys[TABLE]?.Keys?.length ?? 0} keys of ${TABLE} unprocessed`);
      error.name = 'IncompleteBatchGetError';
      throw error;
    }
    if (Responses?.[TABLE]) all.push(...Responses[TABLE]);
  }
  return all;
}

/**
 * Most items one list request without a year and without `types` reads from
 * the table. `keep` drops the opt-in types only after a page is read, so once
 * many wp/wb markers exist, filling `limit` could otherwise scan the whole
 * table. The largest such request (MAX_LIST_LENGTH, 10,000) read 10,000 items
 * before wp/wb existed; past the cap the result has fewer than `limit` items.
 */
export const MAX_SCAN_ITEMS = 20000;

// The first `limit` items `keep` accepts (all without `keep`), out of at most
// MAX_SCAN_ITEMS evaluated items. The first page has `limit * 2` items, as
// before wp/wb; a page after it is only needed when `keep` dropped items or
// `limit` is above 1000, and has 1000, so the cap is at most 21 Scan calls.
async function scanLimited(limit, keep = () => true) {
  const client = getDocClient();
  const items = [];
  let left = MAX_SCAN_ITEMS;
  let next;
  do {
    const pageSize = next ? 1000 : limit * 2;
    const params = { TableName: TABLE, Limit: Math.min(pageSize, 1000, left) };
    if (next) params.ExclusiveStartKey = next;
    const out = await client.send(new ScanCommand(params));
    // No FilterExpression: every evaluated item is in Items.
    const page = (out.Items || []).slice(0, params.Limit);
    left -= Math.max(page.length, 1);
    items.push(...page.filter(keep));
    next = out.LastEvaluatedKey;
  } while (next && items.length < limit && left > 0);
  return items;
}

async function scanAll() {
  const client = getDocClient();
  const items = [];
  let next;
  do {
    const params = { TableName: TABLE };
    if (next) params.ExclusiveStartKey = next;
    const out = await client.send(new ScanCommand(params));
    if (out.Items) items.push(...out.Items);
    next = out.LastEvaluatedKey;
  } while (next);
  return items;
}
