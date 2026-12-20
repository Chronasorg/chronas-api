import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

import Marker from '../models/marker.model.js';
import Metadata from '../models/metadata.model.js';
import User from '../models/user.model.js';
import Revision from '../models/revision.model.js';

const S3_BUCKET = process.env.STATISTICS_S3_BUCKET || 'chronas-csv';
const S3_KEY = process.env.STATISTICS_S3_KEY || 'api/statistics.json';
const REGION = process.env.AWS_REGION || process.env.region || 'eu-west-1';

let s3Client = null;
function getS3() {
  // Same bounded timeouts as the DynamoDB client (dynamo-client.js).
  if (!s3Client) {
    s3Client = new S3Client({
      region: REGION,
      requestHandler: { connectionTimeout: 1000, requestTimeout: 5000, throwOnRequestTimeout: true }
    });
  }
  return s3Client;
}

let memoryCache = null;
let memoryCacheAt = 0;
const MEMORY_TTL = 1000 * 60 * 60; // 1 hour in-memory cache

function list(req, res, _next) {
  const now = Date.now();
  if (memoryCache && (now - memoryCacheAt) < MEMORY_TTL) {
    return res.json(memoryCache);
  }

  readFromS3()
    .then((stats) => {
      if (stats) {
        memoryCache = stats;
        memoryCacheAt = Date.now();
        return res.json(stats);
      }
      // A missing object is a state, not an outage: 404, so it doesn't count
      // toward the 5xx alarm. An admin creates it with POST /v1/statistics/refresh.
      res.status(404).json({ message: 'Statistics have not been computed yet' });
    })
    .catch((err) => {
      // Bucket and key stay in the log, not in the response.
      console.error({ msg: 'statisticsReadFailed', name: err.name, message: err.message, bucket: S3_BUCKET, key: S3_KEY });
      res.status(503).json({ message: 'Statistics are unavailable, try again later' });
    });
}

async function refresh(req, res, next) {
  try {
    const stats = await buildAndStore();
    res.json({ refreshed: true, markerTotal: stats.markerTotal, updatedAt: stats._updatedAt });
  } catch (err) {
    next(err);
  }
}

async function readFromS3() {
  try {
    const response = await getS3().send(new GetObjectCommand({
      Bucket: S3_BUCKET, Key: S3_KEY
    }));
    const body = await response.Body.transformToString();
    return JSON.parse(body);
  } catch (err) {
    if (err.name === 'NoSuchKey' || err.Code === 'NoSuchKey') return null;
    throw err;
  }
}

async function buildAndStore() {
  const stats = await buildStatistics();
  stats._updatedAt = new Date().toISOString();

  await getS3().send(new PutObjectCommand({
    Bucket: S3_BUCKET, Key: S3_KEY,
    Body: JSON.stringify(stats),
    ContentType: 'application/json'
  }));

  memoryCache = stats;
  memoryCacheAt = Date.now();
  return stats;
}

// Exported for tests: it reads the tables and keeps nothing.
export async function buildStatistics() {
  const statisticsObj = {
    area: { provinces: 2479, areaDatapoints: 49580000 },
    marker: {},
    revision: {},
    user: {},
    metadata: {}
  };

  const entityMetadatas = ['ruler', 'culture', 'religion', 'religionGeneral'];

  const [
    userBreakDown,
    revisionBreakDown,
    markerBreakDown,
    metadataBreakDown,
    metadataIBreakDown,
    entityMetadatasObj
  ] = await Promise.all([
    User.aggregate([{ $group: { _id: '$authType', count: { $sum: 1 } } }]).exec(),
    Revision.aggregate([{ $group: { _id: '$type', count: { $sum: 1 } } }]).exec(),
    Marker.aggregate([{ $group: { _id: '$type', count: { $sum: 1 } } }]).exec(),
    Metadata.aggregate([{ $group: { _id: '$type', count: { $sum: 1 } } }]).exec(),
    Metadata.aggregate([{ $group: { _id: '$subtype', count: { $sum: 1 } } }]).exec(),
    Metadata.find({ _id: { $in: entityMetadatas } }).lean().exec()
  ]);

  statisticsObj.user = userBreakDown;
  statisticsObj.userTotal = userBreakDown.reduce((a, el) => a + el.count, 0);
  statisticsObj.revision = revisionBreakDown;
  statisticsObj.revisionTotal = revisionBreakDown.reduce((a, el) => a + el.count, 0);
  statisticsObj.marker = markerBreakDown;
  statisticsObj.markerTotal = markerBreakDown.reduce((a, el) => a + el.count, 0);
  statisticsObj.metadata = metadataBreakDown;
  statisticsObj.metadataTotal = metadataBreakDown.reduce((a, el) => a + el.count, 0);
  statisticsObj.metadataI = metadataIBreakDown;

  let entitySum = 0;
  entityMetadatasObj.forEach(o => {
    if (o.data && typeof o.data === 'object') entitySum += Object.keys(o.data).length;
  });
  statisticsObj.metadataEntityCount = entitySum;

  return statisticsObj;
}

export default { list, refresh, buildAndStore };
