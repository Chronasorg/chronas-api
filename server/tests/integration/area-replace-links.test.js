import { describe, it, before, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

import { setupDynamoLocal, seedTable, clearTable, getTestDocClient } from '../helpers/dynamodb-local.js';
import { areaCache } from '../../models/dynamo/area.dynamo.js';
import { clearMetadataCaches } from '../../models/dynamo/metadata.dynamo.js';

/**
 * PUT /v1/areas/replace renames a ruler, culture or religion in every province
 * of a year range. Afterwards the items linked to the old entity whose year is
 * in the range are linked to the new entity instead, and wars inside the range
 * get the new ruler as participant (#248: this step read a `links` metadata
 * document that no longer exists, so it failed on every call).
 */

const SECRET = process.env.JWT_SECRET || 'test-secret-key';
const ADMIN = jwt.sign({ id: 'admin@chronas.org', username: 'admin', privilege: 5 }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });

const areaYears = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({
  _id: String(from + i),
  year: from + i,
  data: { Kiev: ['RUS', 'slavic', 'orthodox', 'Kiev', 1000], Thrace: ['BYZ', 'greek', 'orthodox', 'Constantinople', 500] }
}));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const getItem = async (TableName, Key) => (await getTestDocClient().send(new GetCommand({ TableName, Key }))).Item;
const links = async entityRef => {
  const item = await getItem('chronas-links', { entityRef });
  return item ? { markers: [...item.markers].sort(), metadata: [...item.metadata].sort() } : null;
};
const participants = async id => (await getItem('chronas-metadata', { _id: id })).data.participants;

describe('## PUT /v1/areas/replace moves links and war participants', function () {
  this.timeout(30000);
  let app;
  let errors;
  let rejections;
  let restore;

  before(async () => {
    await setupDynamoLocal();
    app = (await import('../../../config/express.js')).default;
  });

  beforeEach(async () => {
    areaCache.clear();
    clearMetadataCaches();
    await clearTable('chronas-areas');
    await seedTable('chronas-areas', areaYears(1000, 1015));
    await clearTable('chronas-markers');
    await seedTable('chronas-markers', [
      { _id: 'Battle_In_Range', name: 'Battle in range', type: 'b', year: 1002, coo: [30, 50] },
      { _id: 'Battle_Out_Of_Range', name: 'Battle out of range', type: 'b', year: 1500, coo: [30, 50] },
      { _id: 'Siege_On_Map_And_Media', name: 'Siege', type: 'si', year: 1003, coo: [30, 50] }
    ]);
    await clearTable('chronas-metadata');
    await seedTable('chronas-metadata', [
      { _id: 'ruler', type: 'g', data: { RUS: ['Rus', 'rgb(2,2,2)', 'Kievan_Rus'], KIE: ['Kiev', 'rgb(3,3,3)', 'Kiev'], slavic: ['Slavia', 'rgb(5,5,5)', 'Slavia'] } },
      { _id: 'culture', type: 'g', data: { slavic: ['Slavic', 'rgb(0,255,0)', 'Slavs'], rus: ['Rus', 'rgb(0,250,0)', 'Rus'] } },
      { _id: 'e_War_In_Range', type: 'e', subtype: 'ew', year: 1002, score: 0, data: { title: 'War in range', participants: [['RUS', 'PEC'], ['BYZ']] } },
      { _id: 'e_War_Defender', type: 'e', subtype: 'ew', year: 1004, score: 0, data: { title: 'Defender', participants: [['BYZ'], ['PEC', 'RUS']] } },
      { _id: 'e_War_At_Start', type: 'e', subtype: 'ew', year: 1000, score: 0, data: { title: 'First year of the range', participants: [['RUS'], ['BYZ']] } },
      { _id: 'e_War_Later', type: 'e', subtype: 'ew', year: 1200, score: 0, data: { title: 'After the range', participants: [['RUS'], ['BYZ']] } },
      { _id: 'e_War_Of_The_Slavic_Ruler', type: 'e', subtype: 'ew', year: 1003, score: 0, data: { title: 'A ruler called slavic', participants: [['slavic'], ['BYZ']] } },
      { _id: 'e_Not_A_War', type: 'e', subtype: 'ei', year: 1002, score: 0, data: { title: 'Not a war', participants: [['RUS'], ['BYZ']] } }
    ]);
    await clearTable('chronas-links');
    await seedTable('chronas-links', [
      {
        entityRef: '1:ae|ruler|RUS',
        markers: [['Battle_In_Range', 'a'], ['Battle_Out_Of_Range', 'a'], ['Siege_On_Map_And_Media', 'b']],
        metadata: [['e_War_In_Range', 'e']]
      },
      { entityRef: '0:Battle_In_Range', markers: [], metadata: [['ae|ruler|RUS', 'a']] },
      { entityRef: '0:Battle_Out_Of_Range', markers: [], metadata: [['ae|ruler|RUS', 'a']] },
      { entityRef: '0:Siege_On_Map_And_Media', markers: [], metadata: [['ae|ruler|RUS', 'b']] },
      { entityRef: '1:e_War_In_Range', markers: [], metadata: [['ae|ruler|RUS', 'e']] }
    ]);
    await clearTable('chronas-revisions');
    await clearTable('chronas-users');
    await seedTable('chronas-users', [{ _id: 'admin@chronas.org', email: 'admin@chronas.org', username: 'admin', privilege: 5 }]);

    errors = [];
    rejections = [];
    const original = console.error;
    const onRejection = reason => rejections.push(reason);
    console.error = (...args) => errors.push(args.length === 1 ? args[0] : args);
    process.on('unhandledRejection', onRejection);
    restore = () => {
      console.error = original;
      process.off('unhandledRejection', onRejection);
    };
  });

  afterEach(() => restore());

  const replace = body => request(app).put('/v1/areas/replace').set('Authorization', `Bearer ${ADMIN}`).send(body);

  // The links and wars are updated after the answer: wait until `done` holds.
  async function settled(done) {
    for (let i = 0; i < 100 && !(await done()); i += 1) await wait(50);
    await wait(200);
  }

  const noLateErrors = () => {
    expect(errors.filter(e => e && (e.msg === 'errorAfterResponse' || e.msg === 'http5xx'))).to.deep.equal([]);
    expect(rejections).to.have.length(0);
  };

  async function expectLinksMoved() {
    expect(await links('1:ae|ruler|KIE')).to.deep.equal({
      markers: [['Battle_In_Range', 'a'], ['Siege_On_Map_And_Media', 'b']],
      metadata: [['e_War_In_Range', 'e']]
    });
    expect(await links('1:ae|ruler|RUS')).to.deep.equal({ markers: [['Battle_Out_Of_Range', 'a']], metadata: [] });
    expect(await links('0:Battle_In_Range')).to.deep.equal({ markers: [], metadata: [['ae|ruler|KIE', 'a']] });
    expect(await links('0:Siege_On_Map_And_Media')).to.deep.equal({ markers: [], metadata: [['ae|ruler|KIE', 'b']] });
    expect(await links('1:e_War_In_Range')).to.deep.equal({ markers: [], metadata: [['ae|ruler|KIE', 'e']] });
    expect(await links('0:Battle_Out_Of_Range')).to.deep.equal({ markers: [], metadata: [['ae|ruler|RUS', 'a']] });
  }

  async function expectWarsRenamed() {
    expect(await participants('e_War_In_Range')).to.deep.equal([['KIE', 'PEC'], ['BYZ']]);
    expect(await participants('e_War_Defender')).to.deep.equal([['BYZ'], ['PEC', 'KIE']]);
    // Only wars strictly inside the range, and only wars.
    expect(await participants('e_War_At_Start')).to.deep.equal([['RUS'], ['BYZ']]);
    expect(await participants('e_War_Later')).to.deep.equal([['RUS'], ['BYZ']]);
    expect(await participants('e_Not_A_War')).to.deep.equal([['RUS'], ['BYZ']]);
  }

  it('a ruler over a few years: areas, links and war participants', async () => {
    const res = await replace({ start: 1000, end: 1005, ruler: 'RUS', replaceWith: 'KIE' });
    expect(res.status).to.equal(200);

    await settled(async () => (await links('1:e_War_In_Range'))?.metadata[0][0] === 'ae|ruler|KIE'
      && (await participants('e_War_Defender'))[1][1] === 'KIE');
    expect((await getItem('chronas-areas', { _id: '1005' })).data.Kiev[0]).to.equal('KIE');
    expect((await getItem('chronas-areas', { _id: '1006' })).data.Kiev[0]).to.equal('RUS');
    await expectLinksMoved();
    await expectWarsRenamed();
    noLateErrors();

    const { Items: revisions } = await getTestDocClient().send(new ScanCommand({ TableName: 'chronas-revisions' }));
    expect(revisions.filter(r => r.entityId === 'MANY')).to.have.length(1);
  });

  // Issue #17: getLinked answers ln, end, wd, origin and img for such a marker;
  // the replace still moves it by its year.
  it('moves a Wikidata marker with the new getLinked fields like any other', async () => {
    await seedTable('chronas-markers', [{
      _id: 'Yaroslav_the_Wise', name: 'Yaroslav the Wise', type: 'wp', year: 1001, coo: [30, 50],
      ln: { en: 'Yaroslav the Wise', de: 'Jaroslaw der Weise' }, end: 1054, wd: 'Q312345', origin: 'wikidata',
      img: 'https://upload.wikimedia.org/wikipedia/commons/a/a1/Yaroslav.jpg'
    }]);
    await seedTable('chronas-links', [
      {
        entityRef: '1:ae|ruler|RUS',
        markers: [['Battle_In_Range', 'a'], ['Battle_Out_Of_Range', 'a'], ['Siege_On_Map_And_Media', 'b'], ['Yaroslav_the_Wise', 'a']],
        metadata: [['e_War_In_Range', 'e']]
      },
      { entityRef: '0:Yaroslav_the_Wise', markers: [], metadata: [['ae|ruler|RUS', 'a']] }
    ]);

    const before = await request(app).get('/v1/metadata/links/getLinked?source=1:ae%7Cruler%7CRUS').expect(200);
    expect(before.body.map.find(el => el.properties.w === 'Yaroslav_the_Wise').properties)
      .to.include({ y: 1001, t: 'wp', end: 1054, wd: 'Q312345', origin: 'wikidata' });

    const res = await replace({ start: 1000, end: 1005, ruler: 'RUS', replaceWith: 'KIE' });
    expect(res.status).to.equal(200);
    await settled(async () => (await links('0:Yaroslav_the_Wise'))?.metadata[0][0] === 'ae|ruler|KIE'
      && (await links('1:e_War_In_Range'))?.metadata[0][0] === 'ae|ruler|KIE');

    expect(await links('0:Yaroslav_the_Wise')).to.deep.equal({ markers: [], metadata: [['ae|ruler|KIE', 'a']] });
    expect((await links('1:ae|ruler|KIE')).markers).to.deep.include(['Yaroslav_the_Wise', 'a']);
    expect(await links('0:Battle_In_Range')).to.deep.equal({ markers: [], metadata: [['ae|ruler|KIE', 'a']] });
    expect(await links('1:ae|ruler|RUS')).to.deep.equal({ markers: [['Battle_Out_Of_Range', 'a']], metadata: [] });
    noLateErrors();
  });

  it('a ruler over more than 10 years (answered before the years are written)', async () => {
    const res = await replace({ start: 1000, end: 1015, ruler: 'RUS', replaceWith: 'KIE' });
    expect(res.status).to.equal(200);
    expect(res.text).to.equal('OK');

    await settled(async () => (await links('1:e_War_In_Range'))?.metadata[0][0] === 'ae|ruler|KIE'
      && (await participants('e_War_Defender'))[1][1] === 'KIE');
    expect((await getItem('chronas-areas', { _id: '1015' })).data.Kiev[0]).to.equal('KIE');
    await expectLinksMoved();
    await expectWarsRenamed();
    noLateErrors();

    const { Items: revisions } = await getTestDocClient().send(new ScanCommand({ TableName: 'chronas-revisions' }));
    expect(revisions.filter(r => r.entityId === 'MANY')).to.have.length(1);
  });

  it('a culture never renames a war participant, also when a ruler has the same key', async () => {
    const res = await replace({ start: 1000, end: 1005, culture: 'slavic', replaceWith: 'rus' });
    expect(res.status).to.equal(200);

    await settled(async () => (await getItem('chronas-areas', { _id: '1005' })).data.Kiev[1] === 'rus');
    expect(await participants('e_War_Of_The_Slavic_Ruler')).to.deep.equal([['slavic'], ['BYZ']]);
    expect(await links('1:ae|ruler|RUS')).to.deep.equal({
      markers: [['Battle_In_Range', 'a'], ['Battle_Out_Of_Range', 'a'], ['Siege_On_Map_And_Media', 'b']],
      metadata: [['e_War_In_Range', 'e']]
    });
    noLateErrors();
  });

  it('replacing a value with itself changes nothing', async () => {
    const res = await replace({ start: 1000, end: 1005, ruler: 'RUS', replaceWith: 'RUS' });
    expect(res.status).to.equal(200);

    await wait(600);
    expect(await links('1:ae|ruler|RUS')).to.deep.equal({
      markers: [['Battle_In_Range', 'a'], ['Battle_Out_Of_Range', 'a'], ['Siege_On_Map_And_Media', 'b']],
      metadata: [['e_War_In_Range', 'e']]
    });
    expect(await links('0:Battle_In_Range')).to.deep.equal({ markers: [], metadata: [['ae|ruler|RUS', 'a']] });
    expect(await participants('e_War_In_Range')).to.deep.equal([['RUS', 'PEC'], ['BYZ']]);
    noLateErrors();
  });
});
