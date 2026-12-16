import { describe, it, before, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import request from 'supertest';

import metadataCtrl, { linkedMarkerExtras } from '../../controllers/metadata.controller.js';
import { buildStatistics } from '../../controllers/statistics.controller.js';
import MarkerDynamo, { ALL_MARKER_TYPES } from '../../models/dynamo/marker.dynamo.js';
import { clearMetadataCaches } from '../../models/dynamo/metadata.dynamo.js';

/**
 * Issue #17: getLinked answers names per language (`ln`), the year of death
 * (`end`), the Wikidata id (`wd`), `origin` and a picture (`img`) for linked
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

describe('## getLinked: names per language, year of death, Wikidata id and picture (#17)', () => {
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
  });
});

describe('## Wikidata marker types wp and wb (#17)', () => {
  let savedClient;

  beforeEach(() => { savedClient = globalThis.__TEST_DYNAMO_DOC_CLIENT; });
  afterEach(() => { globalThis.__TEST_DYNAMO_DOC_CLIENT = savedClient; });

  it('ALL_MARKER_TYPES never holds wp or wb', () => {
    expect(ALL_MARKER_TYPES).to.not.include('wp');
    expect(ALL_MARKER_TYPES).to.not.include('wb');
    expect(ALL_MARKER_TYPES).to.deep.equal(['a', 'at', 'e', 'm', 'op', 'p', 'r', 's', 'c', 'ca', 'w']);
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
