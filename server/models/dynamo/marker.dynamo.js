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
/**
 * The types a year request without `types` returns, one GSI-TypeYear query
 * each. A type missing here never reaches the map: until 2026-12 the list
 * lacked battles, sieges, artifacts, unknown, landmarks and capitals, which
 * the full-table scan it replaced (#128) had returned.
 *
 * These are the marker types of the former frontend (`markerIdNameArray`),
 * all of which chronas.org draws with their own icon, plus `w` (no marker
 * had it on 2026-12-16; the data-validation pipeline accepts it).
 * Left out on purpose: `ai` (states and kingdoms, which the former frontend
 * never showed), `h` (article items of the former epic timeline), `eb`/`ew`
 * (epic types stored as markers by mistake), `p|undefined` (persons with a
 * broken type), and `wp`/`wb` (Wikidata entries that must stay off the map).
 * All but `p|undefined` (refused by the `types` check) can still be asked
 * for with `types=`.
 */
export const ALL_MARKER_TYPES = Object.freeze([
  'a', 'at', 'e', 'm', 'op', 'p', 'r', 's', 'c', 'ca', 'w',
  'b', 'si', 'ar', 'o', 'l', 'cp'
]);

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

    if (typeArray && year !== false && year !== undefined) {
      items = await queryByTypeAndYear(typeArray, year, actualDelta, end);
    } else if (wikiArray) {
      items = await batchGetByWikis(wikiArray);
    } else if (year !== false && year !== undefined) {
      items = await queryByTypeAndYear(ALL_MARKER_TYPES, year, actualDelta, end);
    } else {
      items = await scanLimited(length);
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
 * so every type of ALL_MARKER_TYPES gets a first page out of the budget.
 */
export const MAX_QUERY_ITEMS = 20000;
export const QUERY_PAGE_ITEMS = 1000;

async function queryByTypeAndYear(typeArray, year, delta, end) {
  const yearLo = year - delta;
  const yearHi = end !== false && end !== undefined ? end : year + delta;
  const client = getDocClient();
  const budget = { left: MAX_QUERY_ITEMS };

  const queries = typeArray.map(type => paginatedQuery(client, budget, {
    TableName: TABLE,
    IndexName: 'GSI-TypeYear',
    KeyConditionExpression: '#t = :t AND #y BETWEEN :lo AND :hi',
    ExpressionAttributeNames: { '#t': 'type', '#y': 'year' },
    ExpressionAttributeValues: { ':t': type, ':lo': yearLo, ':hi': yearHi }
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

async function batchGetByIds(ids) {
  const all = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const { Responses } = await batchGetWithRetry({
      RequestItems: {
        [TABLE]: { Keys: chunk.map(_id => ({ _id: String(_id) })) }
      }
    });
    if (Responses?.[TABLE]) all.push(...Responses[TABLE]);
  }
  return all;
}

async function scanLimited(limit) {
  const client = getDocClient();
  const items = [];
  let next;
  do {
    const params = { TableName: TABLE, Limit: Math.min(limit * 2, 1000) };
    if (next) params.ExclusiveStartKey = next;
    const out = await client.send(new ScanCommand(params));
    if (out.Items) items.push(...out.Items);
    next = out.LastEvaluatedKey;
  } while (next && items.length < limit);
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
