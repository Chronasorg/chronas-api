import { GetCommand, PutCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import httpStatus from 'http-status';
import bcrypt from 'bcryptjs';

import APIError from '../../helpers/APIError.js';
import DynamoDocument from './dynamo-document.js';
import DynamoQuery from './dynamo-query.js';
import QueryProxy from './query-proxy.js';
import { getDocClient, getDynamoClient, tableName, isPossibleKey } from './dynamo-client.js';

const TABLE = tableName('users');

// Matches the work factor of the hashes written before the DynamoDB migration.
export const BCRYPT_ROUNDS = 10;
const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

/**
 * A bcrypt hash with the cost of BCRYPT_ROUNDS, of random bytes that were
 * thrown away; written here once, not computed at startup. Login compares
 * the password with it when there is no usable stored hash (no account, an
 * account without a password, the email in another case), so every failed
 * login does the same bcrypt work and its timing doesn't tell which emails
 * have an account. It never logs anyone in: without a usable stored hash
 * login fails whatever the comparison says.
 */
export const DUMMY_PASSWORD_HASH = '$2b$10$HKmTX4C0LMivjo/O6.NoTulqav0Ie9T5omPIPctqzLWbrOc6hnJsa';

export function isPasswordHash(value) {
  return typeof value === 'string' && BCRYPT_HASH.test(value);
}

export default class UserDynamo extends DynamoDocument {
  static tableName = TABLE;

  static find(filter = {}) {
    return new DynamoQuery(UserDynamo, filter);
  }

  static findById(id) {
    const promise = (async () => {
      if (!isPossibleKey(id)) return null;
      const { Item } = await getDocClient().send(new GetCommand({
        TableName: TABLE,
        Key: { _id: String(id).toLowerCase() }
      }));
      return Item ? new UserDynamo(Item) : null;
    })();
    return new QueryProxy(promise);
  }

  toJSON() {
    const obj = this.toObject();
    delete obj.password;
    return obj;
  }

  static findOne(filter = {}) {
    return new UserQuery(filter);
  }

  static async get(id) {
    const doc = await UserDynamo.findById(id).exec();
    if (doc) return doc;
    throw new APIError('User not found', httpStatus.NOT_FOUND);
  }

  static async list(options = {}) {
    const { start = 0, limit = 20, sort = 'karma', order = 'desc' } = options;
    const items = [];
    let next;
    do {
      const params = { TableName: TABLE };
      if (next) params.ExclusiveStartKey = next;
      const out = await getDocClient().send(new ScanCommand(params));
      if (out.Items) items.push(...out.Items);
      next = out.LastEvaluatedKey;
    } while (next);

    const dir = order === 'desc' ? -1 : 1;
    items.sort((a, b) => {
      const av = a[sort]; const bv = b[sort];
      if (av === bv) return 0;
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      return av < bv ? -dir : dir;
    });

    return items.slice(start, start + limit);
  }

  static countDocuments(filter = {}) {
    const promise = new DynamoQuery(UserDynamo, filter).countDocuments();
    return { exec: () => promise };
  }

  static async estimatedDocumentCount() {
    const { Table } = await getDynamoClient().send(new DescribeTableCommand({
      TableName: TABLE
    }));
    return Table?.ItemCount ?? 0;
  }

  static aggregate(pipeline) {
    const promise = (async () => {
      if (!Array.isArray(pipeline) || !pipeline[0]?.$group) {
        throw new Error('UserDynamo.aggregate: only [{$group}] supported');
      }
      const field = typeof pipeline[0].$group._id === 'string'
        ? pipeline[0].$group._id.replace('$', '') : null;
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
      return Object.entries(counts).map(([k, v]) => ({
        _id: k === 'null' ? null : k, count: v
      }));
    })();
    return { exec: () => promise, then: (ok, fail) => promise.then(ok, fail), catch: fn => promise.catch(fn) };
  }

  async comparePassword(candidatePassword) {
    if (!this.password) {
      throw new APIError('No password set for this user', httpStatus.BAD_REQUEST);
    }
    return bcrypt.compare(candidatePassword, this.password);
  }

  async setPassword(plain) {
    if (typeof plain !== 'string' || plain.length === 0) {
      throw new APIError('Password must be a non-empty string', httpStatus.BAD_REQUEST, true);
    }
    this.password = await bcrypt.hash(plain, BCRYPT_ROUNDS);
  }

  async save() {
    const item = this.toObject();
    // Passwords must go through setPassword(); never persist a plaintext value.
    if (item.password !== undefined && item.password !== null && item.password !== '' && !isPasswordHash(item.password)) {
      throw new APIError('Refusing to store an unhashed password', httpStatus.INTERNAL_SERVER_ERROR);
    }
    if (item._id) item._id = String(item._id).toLowerCase();
    if (item.email) item.email = String(item.email).toLowerCase();
    this._id = item._id;
    this.email = item.email;
    await getDocClient().send(new PutCommand({ TableName: TABLE, Item: item }));
    return this;
  }
}

/**
 * Chainable query proxy so that User.findOne({email}).select('+password').exec()
 * works like Mongoose. DynamoDB doesn't strip fields, so select() is a no-op,
 * but the chain must not break.
 */
class UserQuery {
  constructor(filter) {
    this._filter = filter;
    this._promise = null;
    this._includePassword = false;
  }

  select(fields) {
    if (typeof fields === 'string' && fields.includes('+password')) {
      this._includePassword = true;
    }
    return this;
  }
  lean() { return this; }

  exec() { return this._resolve(); }
  then(ok, fail) { return this._resolve().then(ok, fail); }
  catch(fn) { return this._resolve().catch(fn); }

  async _resolve() {
    if (this._promise) return this._promise;
    this._promise = _findOneRaw(this._filter);
    return this._promise;
  }
}

async function _findOneRaw(filter) {
  if (filter.email) {
    return UserDynamo.findById(filter.email.toLowerCase()).exec();
  }
  if (filter.username) {
    const { Items } = await getDocClient().send(new QueryCommand({
      TableName: TABLE,
      IndexName: 'GSI-Username',
      KeyConditionExpression: '#u = :u',
      ExpressionAttributeNames: { '#u': 'username' },
      ExpressionAttributeValues: { ':u': filter.username },
      Limit: 1
    }));
    return Items?.[0] ? new UserDynamo(Items[0]) : null;
  }
  const results = await new DynamoQuery(UserDynamo, filter).limit(1).exec();
  return results[0] || null;
}
