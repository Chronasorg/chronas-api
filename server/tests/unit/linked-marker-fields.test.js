import { describe, it, before, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import request from 'supertest';

import metadataCtrl, { linkedMarkerExtras } from '../../controllers/metadata.controller.js';
import { buildStatistics } from '../../controllers/statistics.controller.js';
import markerCtrl from '../../controllers/marker.controller.js';
import MarkerDynamo, { ALL_MARKER_TYPES, OPT_IN_MARKER_TYPES, SCAN_ITEMS_PER_RESULT, MIN_SCAN_ITEMS } from '../../models/dynamo/marker.dynamo.js';
import { clearMetadataCaches } from '../../models/dynamo/metadata.dynamo.js';

/**
 * Issue #17: getLinked answers names per language (`ln`), the end year
 * (`end`, for a person the year of death), the Wikidata id (`wd`), `origin` and a picture (`img`) for linked
 * markers that have them, and today's items exactly as before. The Wikidata
 * types 'wp' and 'wb' stay off the default year request of /v1/markers and
 * are counted by /v1/statistics like any type. A fake DynamoDB client answers
 * every read, so nothing leaves the process.
 */

const SOURCE = '1:ae|ruler|ARA';

// A marker of today: no ln, end, wd, origin or img.
const TODAY_MARKER = {
  _id: 'Battle_of_Muret', name: 'Battle of Muret', year: 1213, type: 'b', score: 12,
  coo: [1.27, 43.46], data: { content: 'c', source: 's', geojson: 'g' }
};

const WIKIDATA_MARKER = {
  _id: 'Peter_II_of_Aragon', name: 'Peter II of Aragon', year: 1178, type: 'wp', score: 3,
  coo: [-0.88, 41.65],
  ln: { en: 'Peter II of Aragon', de: 'Peter II. (Aragón)', es: 'Pedro II de Aragón', xx: 'not an app language', fr: '' },
  end: 1213, wd: 'Q318196', origin: 'wikidata',
  img: 'https://upload.wikimedia.org/wikipedia/commons/a/a1/Peter_II.jpg'
};

const EVENT_METADATA = {
  _id: 'e_Albigensian_Crusade', name: 'Albigensian Crusade', type: 'e', subtype: 'ew', year: 1209,
  wiki: 'Albigensian_Crusade', score: 5, coo: [2, 43], data: { title: 'Albigensian Crusade', source: 'src' }
};

const RULER_METADATA = {
  _id: 'ruler', type: 'g', data: { CAS: ['Castile', 'rgb(1,2,3)', 'Crown_of_Castile', 'castile.png'] }
};

function fakeDocClient(handle) {
  return { send: async command => handle(command.constructor.name, command.input) };
}

// The links of SOURCE plus the items they name, read the way the store reads them.
function linkedClient({ markers, metadata = [EVENT_METADATA, RULER_METADATA], links }) {
  return fakeDocClient((name, input) => {
    if (name === 'GetCommand' && input.TableName === 'chronas-links') {
      return { Item: { entityRef: SOURCE, ...links } };
    }
    if (name === 'BatchGetCommand') {
      const [table, { Keys }] = Object.entries(input.RequestItems)[0];
      const ids = Keys.map(k => k._id);
      const pool = table === 'chronas-markers' ? markers : metadata;
      return { Responses: { [table]: pool.filter(item => ids.includes(item._id)) } };
    }
    return { Items: [], Responses: {} };
  });
}

describe('## getLinked: names per language, end year, Wikidata id and picture (#17)', () => {
  let savedClient;

  beforeEach(() => {
    savedClient = globalThis.__TEST_DYNAMO_DOC_CLIENT;
    clearMetadataCaches();
  });

  afterEach(() => {
    globalThis.__TEST_DYNAMO_DOC_CLIENT = savedClient;
    clearMetadataCaches();
  });

  it('answers the items of today exactly as before (snapshot of the current shape)', async () => {
    globalThis.__TEST_DYNAMO_DOC_CLIENT = linkedClient({
      markers: [TODAY_MARKER],
      links: {
        markers: [['Battle_of_Muret', 'b']],
        metadata: [['e_Albigensian_Crusade', 'a'], ['ae|ruler|CAS', 'e']]
      }
    });

    const result = await metadataCtrl.linkedItems(SOURCE);

    const ae = {
      properties: { n: 'Castile', w: 'Crown_of_Castile', t: 'ae|ruler', i: 'castile.png', aeId: 'ae|ruler|CAS', ct: 'area' },
      geometry: {},
      type: 'Feature'
    };
    const marker = {
      properties: {
        n: 'Battle of Muret', w: 'Battle_of_Muret', y: 1213, t: 'b', f: 'g', c: 'c', src: 's', s: 12, ct: 'marker'
      },
      geometry: { coordinates: [1.27, 43.46], type: 'Point' },
      type: 'Feature'
    };
    const metadata = {
      properties: {
        n: 'Albigensian Crusade', id: 'e_Albigensian_Crusade', w: 'Albigensian_Crusade', s: 5, src: 'src',
        y: 1209, f: undefined, c: undefined, t: 'ew', ct: 'metadata'
      },
      geometry: { coordinates: [2, 43], type: 'Point' },
      type: 'Feature'
    };
    expect(result).to.deep.equal({ map: [marker, metadata], media: [ae, marker] });
    // The order of the keys is part of the answer's shape.
    expect(Object.keys(result.map[0].properties)).to.deep.equal(['n', 'w', 'y', 't', 'f', 'c', 'src', 's', 'ct']);
    expect(Object.keys(result.map[1].properties)).to.deep.equal(['n', 'id', 'w', 's', 'src', 'y', 'f', 'c', 't', 'ct']);
    expect(JSON.parse(JSON.stringify(result.map[0].properties))).to.not.have.any.keys('ln', 'end', 'wd', 'origin', 'img');
  });

  it('answers the end year of a marker of today that has one (a city, not only a person)', async () => {
    const city = {
      _id: 'Carthage', name: 'Carthage', year: -814, end: 698, type: 'c', coo: [10.32, 36.85]
    };
    globalThis.__TEST_DYNAMO_DOC_CLIENT = linkedClient({
      markers: [city], links: { markers: [['Carthage', 'a']], metadata: [] }
    });

    const { map } = await metadataCtrl.linkedItems(SOURCE);

    expect(map).to.have.length(1);
    expect(Object.keys(map[0].properties)).to.deep.equal(['n', 'w', 'y', 't', 'f', 'c', 'src', 's', 'ct', 'end']);
    expect(map[0].properties).to.include({ n: 'Carthage', y: -814, t: 'c', end: 698 });
  });

  it('adds ln, end, wd, origin and img to a linked marker that has them', async () => {
    globalThis.__TEST_DYNAMO_DOC_CLIENT = linkedClient({
      markers: [TODAY_MARKER, WIKIDATA_MARKER],
      links: { markers: [['Peter_II_of_Aragon', 'a'], ['Battle_of_Muret', 'a']], metadata: [] }
    });

    const { map, media } = await metadataCtrl.linkedItems(SOURCE);

    expect(media).to.deep.equal([]);
    const peter = map.find(el => el.properties.w === 'Peter_II_of_Aragon');
    expect(peter.properties).to.deep.equal({
      n: 'Peter II of Aragon', w: 'Peter_II_of_Aragon', y: 1178, t: 'wp',
      f: undefined, c: undefined, src: undefined, s: 3, ct: 'marker',
      ln: { de: 'Peter II. (Aragón)', en: 'Peter II of Aragon', es: 'Pedro II de Aragón' },
      end: 1213, wd: 'Q318196', origin: 'wikidata',
      img: 'https://upload.wikimedia.org/wikipedia/commons/a/a1/Peter_II.jpg'
    });
    expect(peter.geometry).to.deep.equal({ coordinates: [-0.88, 41.65], type: 'Point' });
    // Not `names`: markers use it for the names of a city.
    expect(peter.properties).to.not.have.property('names');

    const muret = map.find(el => el.properties.w === 'Battle_of_Muret');
    expect(muret.properties).to.not.have.any.keys('ln', 'end', 'wd', 'origin', 'img');
  });

  it('getLinked answers the new fields over HTTP', async () => {
    globalThis.__TEST_DYNAMO_DOC_CLIENT = linkedClient({
      markers: [WIKIDATA_MARKER],
      links: { markers: [['Peter_II_of_Aragon', 'b']], metadata: [] }
    });
    const app = (await import('../../../config/express.js')).default;

    const res = await request(app).get(`/v1/metadata/links/getLinked?source=${encodeURIComponent(SOURCE)}`).expect(200);

    expect(res.body.map).to.have.length(1);
    expect(res.body.media).to.have.length(1);
    expect(res.body.map[0].properties).to.include({ end: 1213, wd: 'Q318196', origin: 'wikidata', t: 'wp' });
    expect(res.body.map[0].properties.ln).to.deep.equal({ de: 'Peter II. (Aragón)', en: 'Peter II of Aragon', es: 'Pedro II de Aragón' });
  });

  it('reads the linked items eventually consistent and fails uncached when keys stay unprocessed', async () => {
    const batches = [];
    globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient((name, input) => {
      if (name === 'GetCommand') return { Item: { entityRef: SOURCE, markers: [['Peter_II_of_Aragon', 'b'], ['Battle_of_Muret', 'b']], metadata: [] } };
      if (name !== 'BatchGetCommand') return { Items: [], Responses: {} };
      const [table, keys] = Object.entries(input.RequestItems)[0];
      batches.push(keys);
      if (table === 'chronas-metadata') return { Responses: { [table]: [] } };
      // The marker read always leaves one key unprocessed (throttled).
      return { Responses: { [table]: [WIKIDATA_MARKER] }, UnprocessedKeys: { [table]: { Keys: [{ _id: 'Battle_of_Muret' }] } } };
    });
    const app = (await import('../../../config/express.js')).default;

    const res = await request(app).get(`/v1/metadata/links/getLinked?source=${encodeURIComponent(SOURCE)}`);

    expect(res.status).to.equal(500);
    expect(res.headers['cache-control']).to.equal('no-store');
    expect(batches.every(keys => keys.ConsistentRead === undefined)).to.equal(true);
  });

  describe('linkedMarkerExtras()', () => {
    it('is empty for a marker without the new fields', () => {
      expect(linkedMarkerExtras(TODAY_MARKER)).to.deep.equal({});
      expect(linkedMarkerExtras({})).to.deep.equal({});
    });

    it('leaves out fields in another form', () => {
      expect(linkedMarkerExtras({
        ln: ['en', 'Peter'], end: '1213', wd: 318196, origin: '', img: null
      })).to.deep.equal({});
      expect(linkedMarkerExtras({ ln: { xx: 'x', en: 7, de: '' }, end: Number.NaN })).to.deep.equal({});
    });

    it('keeps only own names of the 18 app languages', () => {
      const ln = Object.create({ en: 'inherited' });
      ln.zh = '彼得二世';
      ln.constructor = 'x';
      expect(linkedMarkerExtras({ ln })).to.deep.equal({ ln: { zh: '彼得二世' } });
    });

    it('keeps a year of death before the common era', () => {
      expect(linkedMarkerExtras({ end: -44 })).to.deep.equal({ end: -44 });
    });

    it('leaves out malformed or out-of-range values', () => {
      for (const end of [1213.5, 10001, -10001, Infinity]) {
        expect(linkedMarkerExtras({ end }), `end ${end}`).to.deep.equal({});
      }
      for (const wd of ['Q0', 'q318196', 'Q318196 ', 'P31', 'Q', 'Q1234567890123', 'https://www.wikidata.org/wiki/Q1']) {
        expect(linkedMarkerExtras({ wd }), `wd ${wd}`).to.deep.equal({});
      }
      for (const origin of ['Wikidata', 'wikipedia', 'wikidata ', 'x']) {
        expect(linkedMarkerExtras({ origin }), `origin ${origin}`).to.deep.equal({});
      }
      for (const img of [
        'http://upload.wikimedia.org/a.jpg',
        'https://example.org/a.jpg',
        'https://upload.wikimedia.org.example.org/a.jpg',
        'https://user:pw@upload.wikimedia.org/a.jpg',
        'https://upload.wikimedia.org:8443/a.jpg',
        'javascript:alert(1)',
        '//upload.wikimedia.org/a.jpg',
        ' https://upload.wikimedia.org/a.jpg',
        `https://upload.wikimedia.org/${'a'.repeat(1000)}.jpg`
      ]) {
        expect(linkedMarkerExtras({ img }), `img ${img}`).to.deep.equal({});
      }
      expect(linkedMarkerExtras({
        ln: { en: 'x'.repeat(201), de: '   ', fr: 'Pierre II' }
      })).to.deep.equal({ ln: { fr: 'Pierre II' } });
    });

    it('keeps the longest allowed values', () => {
      const img = `https://upload.wikimedia.org/${'a'.repeat(1000 - 33)}.jpg`;
      expect(img).to.have.length(1000);
      expect(linkedMarkerExtras({
        ln: { en: 'x'.repeat(200) }, end: 10000, wd: 'Q123456789012', origin: 'wikidata', img
      })).to.deep.equal({
        ln: { en: 'x'.repeat(200) }, end: 10000, wd: 'Q123456789012', origin: 'wikidata', img
      });
    });
  });
});

describe('## Wikidata marker types wp and wb (#17)', () => {
  let savedClient;

  beforeEach(() => { savedClient = globalThis.__TEST_DYNAMO_DOC_CLIENT; });
  afterEach(() => { globalThis.__TEST_DYNAMO_DOC_CLIENT = savedClient; });

  it('ALL_MARKER_TYPES never holds wp or wb', () => {
    expect(ALL_MARKER_TYPES).to.not.include('wp');
    expect(ALL_MARKER_TYPES).to.not.include('wb');
    expect(ALL_MARKER_TYPES).to.deep.equal(['a', 'at', 'e', 'm', 'op', 'p', 'r', 's', 'c', 'ca', 'w', 'b', 'si', 'ar', 'o', 'l', 'cp']);
  });

  describe('the default year request of /v1/markers', () => {
    let app;
    let askedTypes;

    before(async () => {
      app = (await import('../../../config/express.js')).default;
    });

    beforeEach(() => {
      askedTypes = [];
      // GSI-TypeYear answers the items of the type asked for, as DynamoDB does.
      const items = ['p', 'wp', 'wb', 'e'].map((type, i) => ({ _id: `m_${type}`, name: `M${i}`, type, year: 1213, coo: [0, 0] }));
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient((name, input) => {
        if (name === 'QueryCommand' && input.IndexName === 'GSI-TypeYear') {
          const type = input.ExpressionAttributeValues[':t'];
          askedTypes.push(type);
          return { Items: items.filter(item => item.type === type) };
        }
        return { Items: [], Responses: {} };
      });
    });

    it('asks GSI-TypeYear for ALL_MARKER_TYPES only (MarkerDynamo.list)', async () => {
      const result = await MarkerDynamo.list({ year: 1213 });
      expect([...askedTypes].sort()).to.deep.equal([...ALL_MARKER_TYPES].sort());
      expect(result.map(m => m.type).sort()).to.deep.equal(['e', 'p']);
    });

    it('answers no wp or wb marker (GET /v1/markers?year=)', async () => {
      const res = await request(app).get('/v1/markers?year=1213&delta=1').expect(200);
      expect([...askedTypes].sort()).to.deep.equal([...ALL_MARKER_TYPES].sort());
      const types = (Array.isArray(res.body) ? res.body : res.body.features.map(f => f.properties)).map(m => m.type);
      expect(types.sort()).to.deep.equal(['e', 'p']);
    });
  });

  describe('requests without a year (GET /v1/markers)', () => {
    let app;
    let sent;
    const items = ['p', 'wp', 'wb', 'c'].map((type, i) => ({ _id: `m_${type}`, name: `M${i}`, type, year: 1213, coo: [0, 0] }));

    before(async () => {
      app = (await import('../../../config/express.js')).default;
    });

    beforeEach(() => {
      sent = [];
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient((name, input) => {
        sent.push({ name, input });
        if (name === 'QueryCommand' && input.IndexName === 'GSI-TypeYear') {
          return { Items: items.filter(item => item.type === input.ExpressionAttributeValues[':t']) };
        }
        if (name === 'ScanCommand' && input.TableName === 'chronas-markers') return { Items: items };
        return { Items: [], Responses: {} };
      });
    });

    it('OPT_IN_MARKER_TYPES are wp and wb', () => {
      expect(OPT_IN_MARKER_TYPES).to.deep.equal(['wp', 'wb']);
    });

    it('answers no wp or wb marker without `types`', async () => {
      const res = await request(app).get('/v1/markers').expect(200);
      expect(res.body.map(m => m.type).sort()).to.deep.equal(['c', 'p']);
      expect(sent.map(c => c.name)).to.deep.equal(['ScanCommand']);
    });

    it('fills the limit with other markers when wp and wb are left out', async () => {
      const res = await request(app).get('/v1/markers?limit=2').expect(200);
      expect(res.body.map(m => m.type).sort()).to.deep.equal(['c', 'p']);
    });

    it('reads past wp and wb markers until the limit is filled with others', async () => {
      // 30,000 wp markers first, then 10,000 others: a request for 10,000
      // gets all 10,000 others, as before wp/wb existed (Kiro, api-import-full),
      // within its 40,000 reads.
      const scans = [];
      let served = 0;
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient((name, input) => {
        if (name !== 'ScanCommand') return { Items: [], Responses: {} };
        scans.push(input);
        const page = Array.from({ length: input.Limit }, (_, i) => {
          const n = served + i;
          return n < 30000 ? { _id: `wp_${n}`, type: 'wp', year: 1213 } : { _id: `p_${n}`, name: `P${n}`, type: 'p', year: 1213 };
        });
        served += page.length;
        return { Items: page, LastEvaluatedKey: served < 40000 ? { _id: `k${served}` } : undefined };
      });

      const res = await request(app).get('/v1/markers?limit=10000').expect(200);

      expect(res.body).to.have.length(10000);
      expect(res.body.every(m => m.type === 'p')).to.equal(true);
      expect(scans).to.have.length(40);
      expect(scans[1].ExclusiveStartKey).to.deep.equal({ _id: 'k1000' });
    });

    it('keeps the first page at twice the limit, reads on in pages of 1000 and stops where the table ends', async () => {
      const run = async (limit, pages) => {
        const scans = [];
        globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient((name, input) => {
          if (name !== 'ScanCommand') return { Items: [], Responses: {} };
          scans.push(input.Limit);
          const page = Array.from({ length: input.Limit }, (_, i) => ({ _id: `wb_${scans.length}_${i}`, type: 'wb' }));
          return { Items: page, LastEvaluatedKey: scans.length < pages ? { _id: `k${scans.length}` } : undefined };
        });
        const res = await request(app).get(`/v1/markers?limit=${limit}`).expect(200);
        expect(res.body).to.deep.equal([]);
        return scans;
      };

      expect(await run(100, 1)).to.deep.equal([200]);
      expect(await run(2000, 3)).to.deep.equal([1000, 1000, 1000]);
    });

    it('reads at most four items per result asked for (at least 1000), however many wp and wb there are', async () => {
      // A table of wp markers only: the request stops at its bound instead of
      // reading the whole table (Kiro, api-fixes-final-4).
      expect(SCAN_ITEMS_PER_RESULT).to.equal(4);
      expect(MIN_SCAN_ITEMS).to.equal(1000);
      const run = async (limit) => {
        const scans = [];
        globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient((name, input) => {
          if (name !== 'ScanCommand') return { Items: [], Responses: {} };
          scans.push(input.Limit);
          // DynamoDB never returns more than Limit; the fake returns more to show the cut.
          const page = Array.from({ length: input.Limit + 5 }, (_, i) => ({ _id: `wp_${scans.length}_${i}`, type: 'wp' }));
          return { Items: page, LastEvaluatedKey: { _id: `k${scans.length}` } };
        });
        const res = await request(app).get(`/v1/markers?limit=${limit}`).expect(200);
        expect(res.body).to.deep.equal([]);
        return scans;
      };

      const big = await run(10000);
      expect(big).to.have.length(40);
      expect(big.reduce((a, b) => a + b, 0)).to.equal(40000);
      expect(await run(3)).to.deep.equal([6, 994]);
      expect(await run(2000)).to.deep.equal(Array(8).fill(1000));
    });

    it('answers only the types named in `types`, from GSI-TypeYear by type alone', async () => {
      const res = await request(app).get('/v1/markers?types=wp').expect(200);
      expect(res.body.map(m => m._id)).to.deep.equal(['m_wp']);
      expect(sent).to.have.length(1);
      expect(sent[0].name).to.equal('QueryCommand');
      expect(sent[0].input.KeyConditionExpression).to.equal('#t = :t');
      expect(sent[0].input.ExpressionAttributeValues).to.deep.equal({ ':t': 'wp' });
      expect(sent[0].input.Limit).to.be.at.most(1000);
    });

    it('answers a legacy type the same way (types=c, type=p)', async () => {
      const cities = await request(app).get('/v1/markers?types=c').expect(200);
      expect(cities.body.map(m => m.type)).to.deep.equal(['c']);
      const persons = await request(app).get('/v1/markers?type=p,wb').expect(200);
      expect(persons.body.map(m => m.type).sort()).to.deep.equal(['p', 'wb']);
    });
  });

  describe('renaming a marker (PUT with a new _id)', () => {
    it('keeps every field of the item, also ln, wd, origin and img', async () => {
      const puts = [];
      const deletes = [];
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient((name, input) => {
        if (name === 'PutCommand') puts.push(input);
        if (name === 'DeleteCommand') deletes.push(input);
        if (name === 'GetCommand' && input.TableName === 'chronas-markers') {
          return { Item: { ...WIKIDATA_MARKER } };
        }
        return { Items: [], Responses: {} };
      });
      const req = { entity: new MarkerDynamo({ ...WIKIDATA_MARKER }), body: { _id: 'Peter_II_of_Aragon_(king)' } };

      const saved = await new Promise((resolve, reject) => {
        markerCtrl.update(req, { json: resolve, send: () => reject(new Error('NOTOK')) }, reject);
      });

      const markerPuts = puts.filter(p => p.TableName === 'chronas-markers');
      expect(markerPuts).to.have.length(1);
      expect(markerPuts[0].Item).to.deep.equal({ ...WIKIDATA_MARKER, _id: 'Peter_II_of_Aragon_(king)' });
      expect(saved.toObject()).to.deep.equal({ ...WIKIDATA_MARKER, _id: 'Peter_II_of_Aragon_(king)' });
      expect(deletes.filter(d => d.TableName === 'chronas-markers').map(d => d.Key))
        .to.deep.equal([{ _id: 'Peter_II_of_Aragon' }]);
    });
  });

  describe('/v1/statistics', () => {
    it('counts wp and wb markers like any type', async () => {
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient((name, input) => {
        if (name === 'ScanCommand' && input.TableName === 'chronas-markers') {
          return { Items: [{ _id: 'a', type: 'p' }, { _id: 'b', type: 'wp' }, { _id: 'c', type: 'wp' }, { _id: 'd', type: 'wb' }] };
        }
        return { Items: [], Responses: {} };
      });

      const stats = await buildStatistics();

      const counts = Object.fromEntries(stats.marker.map(el => [el._id, el.count]));
      expect(counts).to.deep.equal({ p: 1, wp: 2, wb: 1 });
      expect(stats.markerTotal).to.equal(4);
    });
  });
});
