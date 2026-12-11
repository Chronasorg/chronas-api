import { describe, it, before, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

import { setupDynamoLocal, seedTable, clearTable, getTestDocClient } from '../helpers/dynamodb-local.js';
import { areaCache } from '../../models/dynamo/area.dynamo.js';
import { clearMetadataCaches } from '../../models/dynamo/metadata.dynamo.js';

/**
 * Area edits that span more than 10 years answer before the years are
 * written. Until #245 they then tried to rebuild the aggregate documents
 * (ap_<province>, a_<dimension>_<entity>) through a database cursor the
 * DynamoDB model doesn't have, which logged one errorAfterResponse line per
 * edit and rebuilt nothing. The rebuild is gone: the years are written, the
 * aggregate documents are left as they are, and nothing is logged.
 *
 * Until #248 such a PUT /v1/areas also ran the revision middleware before the
 * years were read, which answered 500 and recorded no revision.
 */

const SECRET = process.env.JWT_SECRET || 'test-secret-key';
const ADMIN = jwt.sign({ id: 'admin@chronas.org', username: 'admin', privilege: 5 }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });

const FROM = 1000;
const TO = 1012;
const areaYears = () => Array.from({ length: TO - FROM + 1 }, (_, i) => ({
  _id: String(FROM + i),
  year: FROM + i,
  data: { Kiev: ['RUS', 'slavic', 'orthodox', 'Kiev', 1000], Thrace: ['BYZ', 'greek', 'orthodox', 'Constantinople', 500] }
}));

const AP_KIEV = { _id: 'ap_kiev', type: 'ap', score: 0, data: { ruler: [{ 1000: 'RUS' }], religion: [{ 1000: 'orthodox' }] } };
const A_RELIGION = { _id: 'a_religion_catholic', type: 'a_religion', score: 0, data: { influence: [{ 999: [0, 0, 0] }] } };
const A_RULER = { _id: 'a_ruler_KIE', type: 'a_ruler', score: 0, data: { influence: [] } };

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const getItem = async (TableName, Key) => (await getTestDocClient().send(new GetCommand({ TableName, Key }))).Item;

describe('## Area edits over more than 10 years', function () {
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
    await seedTable('chronas-areas', areaYears());
    await clearTable('chronas-metadata');
    await seedTable('chronas-metadata', [
      { _id: 'religion', type: 'g', data: { orthodox: ['Orthodox', 'rgb(0,0,0)', 'Orthodoxy', 'Christianity'], catholic: ['Catholic', 'rgb(1,1,1)', 'Catholicism', 'Christianity'] } },
      { _id: 'ruler', type: 'g', data: { RUS: ['Rus', 'rgb(2,2,2)', 'Kievan_Rus'], KIE: ['Kiev', 'rgb(3,3,3)', 'Kiev'], BYZ: ['Byzantium', 'rgb(4,4,4)', 'Byzantine_Empire'] } },
      AP_KIEV, A_RELIGION, A_RULER
    ]);
    await clearTable('chronas-links');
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

  // The years are written after the answer; wait until the last one has the new value.
  async function yearsWith(index, value) {
    let years = [];
    for (let i = 0; i < 100; i += 1) {
      years = [];
      for (let y = FROM; y <= TO; y += 1) {
        const item = await getItem('chronas-areas', { _id: String(y) });
        if (item.data.Kiev[index] === value) years.push(y);
      }
      if (years.length === TO - FROM + 1) break;
      await wait(50);
    }
    await wait(200); // anything that still runs after the last write
    return years;
  }

  async function aggregatesUntouched() {
    for (const doc of [AP_KIEV, A_RELIGION, A_RULER]) {
      expect((await getItem('chronas-metadata', { _id: doc._id })).data, doc._id).to.deep.equal(doc.data);
    }
  }

  const lateErrors = () => errors.filter(e => e && e.msg === 'errorAfterResponse');

  it('PUT /v1/areas writes every year, leaves the aggregates alone and logs nothing', async () => {
    const res = await request(app).put('/v1/areas').set('Authorization', `Bearer ${ADMIN}`)
      .send({ start: FROM, end: TO, provinces: ['Kiev'], religion: 'catholic' });
    // Answered before the years are written.
    expect(res.status).to.equal(200);
    expect(res.text).to.equal('OK');

    expect(await yearsWith(2, 'catholic')).to.have.length(TO - FROM + 1);
    expect((await getItem('chronas-areas', { _id: '1005' })).data.Thrace[2]).to.equal('orthodox');
    await aggregatesUntouched();
    expect(lateErrors()).to.deep.equal([]);
    expect(errors.filter(e => e && e.msg === 'http5xx')).to.deep.equal([]);
    expect(rejections).to.have.length(0);

    // One revision for the whole edit, written after the years.
    const { Items } = await getTestDocClient().send(new ScanCommand({ TableName: 'chronas-revisions' }));
    const revisions = Items.filter(r => r.entityId === 'MANY');
    expect(revisions).to.have.length(1);
    expect(JSON.parse(revisions[0].prevBody)).to.deep.equal({ '1000-1012': { Kiev: [null, null, 'orthodox'] } });
    expect(JSON.parse(revisions[0].nextBody)).to.deep.equal({ '1000-1012': { Kiev: [null, null, 'catholic'] } });
    expect(revisions[0]).to.include({ user: 'admin', type: 'UPDATE', resource: 'areas' });
  });

  it('PUT /v1/areas/replace writes every year, leaves the aggregates alone and logs nothing', async () => {
    const res = await request(app).put('/v1/areas/replace').set('Authorization', `Bearer ${ADMIN}`)
      .send({ start: FROM, end: TO, ruler: 'RUS', replaceWith: 'KIE' });
    expect(res.status).to.equal(200);
    expect(res.text).to.equal('OK');

    expect(await yearsWith(0, 'KIE')).to.have.length(TO - FROM + 1);
    expect((await getItem('chronas-areas', { _id: '1005' })).data.Thrace[0]).to.equal('BYZ');
    await aggregatesUntouched();
    expect(lateErrors()).to.deep.equal([]);
    expect(rejections).to.have.length(0);
  });
});
