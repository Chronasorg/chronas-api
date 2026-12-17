/**
 * Runs a Postman collection against the API on this machine, the way the
 * deploy workflow runs it against production:
 *
 * - dynalite, seeded with data shaped like production (the collection checks
 *   real sizes: 2,429 provinces per year, a 323-link event, a gzipped
 *   `provinces` document),
 * - the server as its own process (index.js, NODE_ENV=production), so
 *   responses look like production's (no stack traces, real headers),
 * - a stand-in for the statistics bucket,
 * - newman, with the collection's base URL replaced by the local one.
 *
 * Used by server/tests/integration/postman-collection.test.js. Nothing here
 * contacts AWS or api.chronas.org.
 */
import { spawn } from 'child_process';
import http from 'http';
import { createServer } from 'net';
import { fileURLToPath } from 'url';
import path from 'path';
import { gzipSync } from 'zlib';
import bcrypt from 'bcryptjs';

import { setupDynamoLocal, teardownDynamoLocal, seedTable } from './dynamodb-local.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** The account the collection logs in with (the only admin, as in production). */
const SMOKE_EMAIL = 'postman@aui.de';
/** The revision the collection reads: an area edit of 2020 that production has. */
const KNOWN_REVISION_ID = '5ed113175ce0f5af10a3f119';

const PROVINCE_COUNT = 2429;
const provinceNames = ['Aachen', ...Array.from({ length: PROVINCE_COUNT - 1 }, (_, i) => `Province_${String(i + 2).padStart(4, '0')}`)];
const RULERS = ['AAC', 'LAP', 'ENG', 'NRM', 'FRA', 'HRE', 'BYZ', 'OTT'];
const range = (length, fn) => Array.from({ length }, (_, i) => fn(i));

// Every tenth capital is NULL: production stores an empty string that way,
// and the API gives it back as "".
function areaYear(year) {
  const data = Object.fromEntries(provinceNames.map((name, i) => [
    name,
    i === 0 ? ['AAC', 'hessian', 'chalcedonism', 'Aachen', 6800] : [RULERS[i % RULERS.length], 'hessian', 'chalcedonism', i % 10 === 5 ? null : `Capital ${i}`, 1000 + (i / 4)]
  ]));
  return { _id: String(year), year, data };
}

// Sizes follow production (2026-12): the collection checks lower bounds.
function metadataItems() {
  const entity = (name, wiki) => [name, 'rgb(157,51,167)', wiki, 'a/aa/Flag.svg'];
  const entities = (count, known, label) => Object.fromEntries([
    ...known.map(id => [id, entity(`${label} ${id}`, `${label}_${id}`)]),
    ...range(count - known.length, i => [`${label.toLowerCase()}_${i}`, entity(`${label} ${i}`, `${label}_${i}`)])
  ]);
  const ruler = entities(1200, RULERS, 'Ruler');
  const culture = entities(150, ['hessian'], 'Culture');
  const religion = Object.fromEntries(Object.entries(entities(20, ['chalcedonism', 'orthodox'], 'Religion')).map(([id, value]) => [id, [...value.slice(0, 3), 'Christianity', value[3]]]));
  const religionGeneral = entities(8, ['Christianity'], 'General');
  // Over 100 KB, so it is stored gzipped like production's `provinces`.
  const provinces = {
    type: 'FeatureCollection',
    features: provinceNames.map((name, i) => ({
      type: 'Feature',
      properties: { name },
      geometry: { type: 'Polygon', coordinates: [range(12, k => [(i % 360) + (k / 10), (i % 180) - 90 + (k / 10)])] }
    }))
  };
  const general = (id, data) => ({ _id: id, type: 'g', score: 0, coo: [], data });
  const event = (id, subtype, year, title, participants) => ({
    _id: id, type: 'e', subtype, wiki: id.slice(2), year, score: 1,
    data: { start: year, end: year + 4, title, wiki: id.slice(2), ...(participants ? { participants } : {}) }
  });
  return [
    // No `capital` document: production has none either.
    general('ruler', ruler),
    general('culture', culture),
    general('religion', religion),
    general('religionGeneral', religionGeneral),
    general('province', Object.fromEntries(provinceNames.map(name => [name, name]))),
    { ...general('provinces', gzipSync(Buffer.from(JSON.stringify(provinces), 'utf8'))), dataCompressed: true },
    general('ruler_de', ruler),
    general('culture_de', culture),
    general('religion_de', religion),
    general('religionGeneral_de', religionGeneral),
    // The story chart of the Byzantine Empire (issue #17): one entry per year,
    // [provinces, population, share], the first year with no province yet.
    { _id: 'a_ruler_BYZ', type: 'a_ruler', score: 0, data: { influence: range(60, i => ({ [395 + (i * 18)]: [i === 0 ? 0 : 20 + i, 100000 + (i * 1000), 1.5] })) } },
    { _id: 'ap_aachen', type: 'ap', score: 0, data: { capital: [{ '-2000': 'Icorigium' }, { 471: 'Aachen' }], ruler: [{ '-558': 'CAE' }, { 471: 'FRK' }] } },
    event('e_World_War_II', 'ew', 1939, 'World War II', [['ENG'], ['HRE']]),
    event('e_Falklands_War', 'ew', 1982, 'Falklands War', [['LAP'], ['ENG']]),
    event('e_Norman_conquest_of_England', 'ew', 1066, 'Norman conquest of England', [['NRM'], ['ENG']]),
    ...range(110, i => event(`e_War_${i}`, 'ew', -500 + (i * 20), `War ${i}`, [['ENG'], ['FRA']])),
    ...range(20, i => event(`e_Discovery_${i}`, 'ei', 1400 + (i * 10), `Discovery ${i}`)),
    ...range(141, i => ({ _id: `https://example.org/wwii-${i}.jpg`, type: 'i', subtype: 'artefacts', year: 1939 + (i % 7), score: i, data: { title: `Image ${i}`, source: 'https://example.org' } })),
    ...range(15, i => ({ _id: `Chronicle_${i}`, type: 'i', subtype: 'artefacts', year: 1060 + i, score: i, data: { title: `Chronicle ${i}` } }))
  ];
}

/**
 * The states of the Wikidata import (issue #17, docs/WIKIDATA_IMPORT.md) the
 * seed can be in; the collection must pass in each:
 * - before: no wp/wb markers, no ln/end/wd/origin/img, no data.source
 *   "wikidata" (also the state after a full revert),
 * - partial: a stopped run: a created person without ln, linked as 'b'; a
 *   created battle whose own links item names BYZ but BYZ's not yet (the
 *   import writes the ruler's item last); an existing marker completed with
 *   wd and ln, still linked as 'a',
 * - after: the import finished.
 * Each holds only rows the import (scripts/maintenance/import-wikidata-story.js)
 * can write. The collection checks only what holds for every returned row,
 * so it does not depend on which of them it finds.
 */
export const STORY_STATES = ['before', 'partial', 'after'];

const marker = (id, type, year, extra = {}) => ({ _id: id, name: id.replace(/_/g, ' '), type, year, coo: [(year % 180) / 2, 45], ...extra });
const wikidataMarker = (id, type, year, wd, extra) => marker(id, type, year, {
  wiki: id, origin: 'wikidata', wd, data: { source: 'wikidata' }, ...extra
});

function markerItems(story) {
  const types = ['p', 'c', 'a', 's', 'm', 'r', 'b', 'ar', 'si'];
  return [
    marker('Battle_of_Hastings', 'b', 1066, { partOf: 'e_Norman_conquest_of_England', coo: [0.488, 50.912] }),
    ...range(178, i => marker(`WWII_Battle_${i}`, 'b', 1939 + (i % 7))),
    ...range(45, i => marker(`Early_${i}`, types[i % types.length], 700 + (i % 28))),
    ...range(45, i => marker(`Norman_${i}`, types[i % types.length], 1050 + (i % 30))),
    ...range(30, i => marker(`Modern_${i}`, types[i % types.length], 1940 + (i % 10))),
    ...range(1100, i => marker(`City_${i}`, 'c', -3000 + (i * 4))),
    // The story of the Byzantine Empire (issue #17): a marker of today (in
    // the stopped run completed with wd and ln, as the import completes one).
    marker('Justinian_I', 'p', 482, { coo: [28.98, 41.01], ...(story === 'partial' ? { wd: 'Q41866', ln: { en: 'Justinian I' } } : {}) }),
    ...range(12, i => marker(`Napoleonic_${i}`, ['p', 'c', 'a', 's', 'm', 'r'][i % 6], 1798 + i)),
    marker('Person_1500', 'p', 1500),
    ...(story === 'before' ? [] : wikidataMarkers(story))
  ];
}

/**
 * Wikidata people (wp) and battles (wb) as the import creates them
 * (newMarker in scripts/maintenance/import-wikidata-story.js: wiki, origin,
 * wd, ln, data.source, end and img when Wikidata has them; a person always
 * has img, applyRules leaves out the others). Each is linked to its ruler as
 * 'b' (FRA_CREATED, linkItems). wp and wb are not on the map: GET
 * /v1/markers answers them only with types=.
 */
function wikidataMarkers(story) {
  return [
    wikidataMarker('Basil_II', 'wp', 958, 'Q100001', {
      coo: [28.98, 41.01], end: 1025,
      ln: { de: 'Basileios II.', el: 'Βασίλειος Β΄', en: 'Basil II' },
      img: 'https://upload.wikimedia.org/wikipedia/commons/a/a1/Basil_II.jpg'
    }),
    wikidataMarker('Battle_of_Manzikert', 'wb', 1071, 'Q100002', { coo: [42.53, 39.14], ln: { en: 'Battle of Manzikert' } }),
    wikidataMarker('Person_1805', 'wp', 1805, 'Q1805', {
      end: 1850, ln: { en: 'Person 1805' }, img: 'https://upload.wikimedia.org/wikipedia/commons/c/c3/Person_1805.jpg'
    }),
    wikidataMarker('Battle_of_Austerlitz', 'wb', 1805, 'Q100003', { coo: [16.76, 49.13], ln: { en: 'Battle of Austerlitz' } }),
    wikidataMarker('Wikidata_Person_1500', 'wp', 1500, 'Q1500', {
      end: 1550, ln: { en: 'Wikidata Person 1500' }, img: 'https://upload.wikimedia.org/wikipedia/commons/d/d4/Person_1500.jpg'
    }),
    wikidataMarker('Battle_of_Cerignola', 'wb', 1503, 'Q100004', { coo: [15.9, 41.27], ln: { en: 'Battle of Cerignola' } }),
    // A stopped run: newMarker sets ln to what Wikidata has, here nothing.
    ...(story === 'partial' ? [
      wikidataMarker('Wikidata_Person_1060', 'wp', 1060, 'Q100005', {
        coo: [28.98, 41.01], ln: {}, img: 'https://upload.wikimedia.org/wikipedia/commons/b/b2/Person_1060.jpg'
      }),
      wikidataMarker('Battle_of_Dyrrhachium', 'wb', 1081, 'Q100006', { coo: [19.45, 41.32], ln: { en: 'Battle of Dyrrhachium' } })
    ] : [])
  ];
}

// The markers of the import linked to FRA (both ways, in a stopped run too).
const FRA_CREATED = ['Person_1805', 'Battle_of_Austerlitz', 'Wikidata_Person_1500', 'Battle_of_Cerignola'];

function linkItems(story) {
  const fraCreated = story === 'before' ? [] : FRA_CREATED;
  const byzCreated = { before: [], partial: ['Basil_II', 'Battle_of_Manzikert', 'Wikidata_Person_1060'], after: ['Basil_II', 'Battle_of_Manzikert'] }[story];
  // The marker's links item is written first: in the stopped run BYZ's does not list Battle_of_Dyrrhachium yet.
  const markerSide = story === 'partial' ? [...byzCreated, 'Battle_of_Dyrrhachium'] : byzCreated;
  return [
    {
      entityRef: '1:e_World_War_II',
      markers: range(178, i => [`WWII_Battle_${i}`, 'a']),
      metadata: [
        ...range(141, i => [`https://example.org/wwii-${i}.jpg`, 'e']),
        ...['ENG', 'HRE', 'FRA', 'BYZ'].map(id => [`ae|ruler|${id}`, 'a'])
      ]
    },
    { entityRef: '1:e_Falklands_War', markers: [], metadata: [['ae|ruler|LAP', 'a'], ['ae|ruler|ENG', 'a'], ['https://example.org/wwii-1.jpg', 'e']] },
    {
      entityRef: '1:ae|ruler|BYZ',
      // The import links its markers as 'b' both ways (LINK_TYPE).
      markers: [['Justinian_I', 'a'], ...byzCreated.map(id => [id, 'b'])],
      metadata: [['https://example.org/wwii-2.jpg', 'e'], ['e_Norman_conquest_of_England', 'a']]
    },
    ...markerSide.map(id => ({ entityRef: `0:${id}`, markers: [], metadata: [['ae|ruler|BYZ', 'b']] })),
    ...(fraCreated.length ? [{ entityRef: '1:ae|ruler|FRA', markers: fraCreated.map(id => [id, 'b']), metadata: [] }] : []),
    ...fraCreated.map(id => ({ entityRef: `0:${id}`, markers: [], metadata: [['ae|ruler|FRA', 'b']] })),
    { entityRef: '0:Battle_of_Hastings', markers: [], metadata: [['ae|ruler|NRM', 'a'], ['ae|ruler|ENG', 'a'], ['e_Norman_conquest_of_England', 'e']] }
  ];
}

async function seed(password, story) {
  if (!STORY_STATES.includes(story)) throw new Error(`story: one of ${STORY_STATES.join(', ')}, not ${story}`);
  await seedTable('chronas-areas', [1000, 2000, -2000, 1947].map(areaYear));
  await seedTable('chronas-metadata', metadataItems());
  await seedTable('chronas-markers', markerItems(story));
  await seedTable('chronas-links', linkItems(story));
  await seedTable('chronas-users', [
    { _id: SMOKE_EMAIL, email: SMOKE_EMAIL, username: 'postman', password: await bcrypt.hash(password, 4), privilege: 5, karma: 0, loginCount: 0, _entity: 'USER' },
    { _id: 'visitor@example.org', email: 'visitor@example.org', username: 'visitor', password: await bcrypt.hash('visitor-password', 4), privilege: 1, karma: 0, _entity: 'USER' }
  ]);
  await seedTable('chronas-revisions', [
    { _id: '__stats__', lastEdit: '2026-12-01T10:00:00.000Z' },
    {
      _id: KNOWN_REVISION_ID, type: 'UPDATE', resource: 'areas', entityId: 'MANY', user: 'postman',
      timestamp: '2020-05-29T13:50:15.474Z', nextBody: '{"1000":{"Aachen":[null,null,"chalcedonism"]}}', prevBody: '{"1000":{"Aachen":[null,null,"orthodox"]}}'
    }
  ]);
}

const STATISTICS = {
  area: { provinces: 2479, areaDatapoints: 49580000 },
  marker: [{ _id: 'p', count: 69069 }, { _id: 'c', count: 4668 }],
  markerTotal: 73737,
  metadata: [{ _id: 'e', count: 560 }],
  metadataTotal: 560,
  metadataI: [{ _id: 'artefacts', count: 156 }],
  user: [{ _id: null, count: 2 }],
  userTotal: 2,
  revision: [{ _id: 'UPDATE', count: 1 }],
  revisionTotal: 1,
  metadataEntityCount: 12,
  _updatedAt: '2026-04-29T18:36:43.945Z'
};

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** GetObject of api/statistics.json; anything else is NoSuchKey. */
async function startStatisticsBucket() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.split('?')[0].endsWith('/api/statistics.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(STATISTICS));
    }
    res.writeHead(404, { 'Content-Type': 'application/xml' });
    return res.end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>');
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

async function freePort() {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function startApi(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['index.js'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      // c8 collects the server's coverage through this (npm run test:postman:coverage).
      ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
      NODE_ENV: 'production',
      AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`,
      JWT_SECRET: 'postman-local-jwt-secret',
      AWS_REGION: 'eu-west-1',
      AWS_ACCESS_KEY_ID: 'fakeAccessKeyId',
      AWS_SECRET_ACCESS_KEY: 'fakeSecretAccessKey',
      DYNAMODB_TABLE_PREFIX: 'chronas',
      STATISTICS_S3_BUCKET: 'postman-local',
      // Empty on purpose: a developer's .env must not point this server at
      // the live distribution (dotenv keeps values that are already set).
      CLOUDFRONT_DISTRIBUTION_ID: '',
      JWT_SECRET_PARAMETER: '',
      SECRET_CONFIG_NAME: '',
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  const started = Date.now();
  // Listening is not ready: the first request waits for the app import.
  for (;;) {
    if (child.exitCode !== null) throw new Error(`The API exited:\n${output}`);
    if (Date.now() - started > 20000) throw new Error(`The API did not answer within 20 s:\n${output}`);
    const ok = output.includes('Listening on') && await fetch(`${base}/v1/health`).then(r => r.ok, () => false);
    if (ok) break;
    await new Promise(r => setTimeout(r, 50));
  }
  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGTERM');
  });
  return { base, stop, output: () => output };
}

/**
 * Dynalite with the seed data, the statistics bucket and the API. stop()
 * closes all three and points the test clients back at the Dynalite they
 * used before (the integration suite's root hooks keep seeding theirs).
 */
export async function startLocalApi({ password = 'postman-local-password', story = 'after' } = {}) {
  const outer = {
    endpoint: process.env.DYNAMODB_ENDPOINT,
    doc: globalThis.__TEST_DYNAMO_DOC_CLIENT,
    raw: globalThis.__TEST_DYNAMO_RAW_CLIENT
  };
  const closeDynamo = async () => {
    await teardownDynamoLocal();
    if (outer.endpoint) process.env.DYNAMODB_ENDPOINT = outer.endpoint;
    if (outer.doc) globalThis.__TEST_DYNAMO_DOC_CLIENT = outer.doc;
    if (outer.raw) globalThis.__TEST_DYNAMO_RAW_CLIENT = outer.raw;
  };
  let bucket = null;
  try {
    await setupDynamoLocal();
    await seed(password, story);
    bucket = await startStatisticsBucket();
    const api = await startApi({ DYNAMODB_ENDPOINT: process.env.DYNAMODB_ENDPOINT, AWS_ENDPOINT_URL_S3: bucket.url });
    return {
      base: api.base,
      password,
      output: api.output,
      stop: async () => {
        await api.stop();
        bucket.close();
        await closeDynamo();
      }
    };
  } catch (err) {
    if (bucket) bucket.close();
    await closeDynamo();
    throw err;
  }
}

/**
 * Runs `collection` against a started local API.
 * @param collection a parsed Postman collection (not modified)
 * @param api what startLocalApi returned
 * @param {object} [options]
 * @param {string|null} [options.password] the `smokePassword` variable; the
 *   seeded account's by default. `null` leaves the variable out, which is
 *   what the Postman app does when no environment is selected
 * @param {string} [options.folder] run only this folder
 * @returns {{ requests, assertions, failures }} requests: every request
 *   newman sent (a skipped one is not in the list), [{ name, method, path,
 *   status, body, ms, tests }], path without the query, tests: the names of
 *   the assertions that ran; assertions: how many ran; failures: [{ name,
 *   test, message, error }] of failed assertions, scripts and requests.
 *   error: not a failed test, but a script that threw outside a test or a
 *   request that could not be sent. The Postman app ends a run there ("Stop
 *   run if an error occurs" is on by default); newman goes on
 */
export async function runCollection(collection, api, { password = api.password, folder } = {}) {
  const { default: newman } = await import('newman');
  // The collection carries the production URL as a variable: replace it, so
  // no request of this run can leave the machine.
  const local = structuredClone(collection);
  local.variable = (local.variable || []).filter(v => v.key !== 'baseUrl');
  const summary = await new Promise((resolve, reject) => {
    newman.run({
      collection: local,
      envVar: [{ key: 'baseUrl', value: api.base }, ...(password === null ? [] : [{ key: 'smokePassword', value: password }])],
      ...(folder ? { folder } : {}),
      reporters: [],
      timeoutRequest: 20000
    }, (err, result) => (err ? reject(err) : resolve(result)));
  });
  const requests = summary.run.executions.filter(e => e.request).map((e) => {
    const url = e.request.url.toString();
    if (!url.startsWith(`${api.base}/`)) throw new Error(`"${e.item.name}" was sent to ${url}, not to the local API`);
    return {
      name: e.item.name,
      method: e.request.method,
      path: new URL(url).pathname,
      status: e.response ? e.response.code : null,
      body: (e.request.body && e.request.body.raw) || '',
      ms: e.response ? e.response.responseTime : null,
      tests: (e.assertions || []).map(a => a.assertion)
    };
  });
  const failures = summary.run.failures.map(f => ({
    name: (f.source && f.source.name) || 'collection',
    test: f.error.test || null,
    message: f.error.message,
    error: !/^assertion:/.test(f.at || '')
  }));
  return { requests, assertions: summary.run.stats.assertions.total, failures };
}

/** Starts the local API, runs `collection` once and stops it again. */
export async function runCollectionLocally(collection, options) {
  const api = await startLocalApi(options);
  try {
    return { ...await runCollection(collection, api), serverOutput: api.output() };
  } finally {
    await api.stop();
  }
}
