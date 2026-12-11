import { describe, it, before, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

import { setupDynamoLocal, seedTable, clearTable, getTestDocClient } from '../helpers/dynamodb-local.js';
import { areaCache } from '../../models/dynamo/area.dynamo.js';
import { clearMetadataCaches } from '../../models/dynamo/metadata.dynamo.js';

/**
 * Three admin writes that went wrong (found while the Postman collection was
 * extended, #252):
 *
 * - POST /v1/markers with an id that exists answered 400 and overwrote the
 *   marker anyway, after it had written a CREATE revision.
 * - PUT /v1/metadata/links/addLink refused `type1`/`type2`, so a link made
 *   through the API had no type and getLinked listed it nowhere.
 * - POST /v1/areas with the year as a number answered 500.
 */

const SECRET = process.env.JWT_SECRET || 'test-secret-key';
const ADMIN = jwt.sign({ id: 'admin@chronas.org', username: 'admin', privilege: 5 }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const getItem = async (TableName, Key) => (await getTestDocClient().send(new GetCommand({ TableName, Key }))).Item;
const scan = async TableName => (await getTestDocClient().send(new ScanCommand({ TableName }))).Items;
// Every Revision.save() also moves the summary item `__stats__` forward.
const revisions = async () => (await scan('chronas-revisions')).filter(item => item._id !== '__stats__');

describe('## Admin writes: duplicate marker, link types, numeric area year', function () {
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
    for (const table of ['chronas-areas', 'chronas-markers', 'chronas-metadata', 'chronas-links', 'chronas-revisions', 'chronas-users']) {
      await clearTable(table);
    }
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

  const send = (method, path, body) => request(app)[method](path).set('Authorization', `Bearer ${ADMIN}`).send(body);

  const nothingLogged = () => {
    expect(errors.filter(e => e && (e.msg === 'errorAfterResponse' || e.msg === 'http5xx'))).to.deep.equal([]);
    expect(rejections).to.have.length(0);
  };

  describe('POST /v1/markers with an id that exists', () => {
    const FIRST = { _id: 'Sandbox_City', name: 'First version', coo: [1, 2], type: 'c', year: 1000 };
    const SECOND = { name: 'Second version', coo: [9, 9], type: 'c', year: 1500 };

    beforeEach(() => seedTable('chronas-markers', [FIRST]));

    for (const idField of ['_id', 'wiki']) {
      it(`answers 400 and changes nothing (id sent as ${idField})`, async () => {
        const res = await send('post', '/v1/markers', { [idField]: 'Sandbox_City', ...SECOND });
        expect(res.status).to.equal(400);

        // The overwrite used to happen after the answer.
        await wait(300);
        expect(await getItem('chronas-markers', { _id: 'Sandbox_City' })).to.deep.equal(FIRST);
        expect(await revisions()).to.deep.equal([]);
        nothingLogged();
      });
    }

    it('still creates a marker whose id is free, with one CREATE revision', async () => {
      const res = await send('post', '/v1/markers', { _id: 'Sandbox_Town', wiki: 'Sandbox_Town', ...SECOND });
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ _id: 'Sandbox_Town', ...SECOND });

      expect(await getItem('chronas-markers', { _id: 'Sandbox_Town' })).to.deep.equal({ _id: 'Sandbox_Town', ...SECOND });
      expect(await getItem('chronas-markers', { _id: 'Sandbox_City' })).to.deep.equal(FIRST);
      expect((await revisions()).map(r => [r.type, r.resource, r.entityId])).to.deep.equal([['CREATE', 'markers', 'Sandbox_Town']]);
      nothingLogged();
    });
  });

  describe('PUT /v1/metadata/links/addLink and removeLink', () => {
    const LINK = {
      linkedItemType1: 'markers', linkedItemKey1: 'Linked_Battle',
      linkedItemType2: 'metadata', linkedItemKey2: 'e_Linked_War'
    };
    // What the battle's and the war's link items hold about each other.
    const stored = async () => ({
      battle: await getItem('chronas-links', { entityRef: '0:Linked_Battle' }),
      war: await getItem('chronas-links', { entityRef: '1:e_Linked_War' })
    });
    const typed = (battleLists, warLists) => ({
      battle: { entityRef: '0:Linked_Battle', markers: [], metadata: [['e_Linked_War', battleLists]] },
      war: { entityRef: '1:e_Linked_War', markers: [['Linked_Battle', warLists]], metadata: [] }
    });
    // The ids on the two lists of GET /v1/metadata/links/getLinked.
    const linked = async (source) => {
      const res = await request(app).get(`/v1/metadata/links/getLinked?source=${source}`);
      expect(res.status).to.equal(200);
      const ids = list => list.map(el => el.properties.id || el.properties.w);
      return { map: ids(res.body.map), media: ids(res.body.media) };
    };

    beforeEach(async () => {
      await seedTable('chronas-markers', [{ _id: 'Linked_Battle', name: 'Linked battle', type: 'b', year: 1002, coo: [30, 50] }]);
      await seedTable('chronas-metadata', [{ _id: 'e_Linked_War', type: 'e', subtype: 'ew', year: 1002, score: 0, data: { title: 'Linked war' } }]);
    });

    it('stores type1 for the first item and type2 for the second, and getLinked lists them', async () => {
      const res = await send('put', '/v1/metadata/links/addLink', { ...LINK, type1: 'a', type2: 'e' });
      expect(res.status).to.equal(200);

      expect(await stored()).to.deep.equal(typed('a', 'e'));
      // type1: how the second item is listed for the first; type2: the other way round.
      expect(await linked('0:Linked_Battle')).to.deep.equal({ map: ['e_Linked_War'], media: [] });
      expect(await linked('1:e_Linked_War')).to.deep.equal({ map: [], media: ['Linked_Battle'] });
      nothingLogged();
    });

    it('type "b" lists the item on the map and in the media', async () => {
      const res = await send('put', '/v1/metadata/links/addLink', { ...LINK, type1: 'b', type2: 'b' });
      expect(res.status).to.equal(200);

      expect(await linked('0:Linked_Battle')).to.deep.equal({ map: ['e_Linked_War'], media: ['e_Linked_War'] });
      expect(await linked('1:e_Linked_War')).to.deep.equal({ map: ['Linked_Battle'], media: ['Linked_Battle'] });
    });

    it('a request without a type still answers 200 and links as "a" (map)', async () => {
      const res = await send('put', '/v1/metadata/links/addLink', LINK);
      expect(res.status).to.equal(200);
      expect(res.text).to.equal('Metadata successfully updated.');

      expect(await stored()).to.deep.equal(typed('a', 'a'));
      expect(await linked('0:Linked_Battle')).to.deep.equal({ map: ['e_Linked_War'], media: [] });
      expect(await linked('1:e_Linked_War')).to.deep.equal({ map: ['Linked_Battle'], media: [] });
    });

    it('a request with one type uses it for both items', async () => {
      expect((await send('put', '/v1/metadata/links/addLink', { ...LINK, type1: 'e' })).status).to.equal(200);
      expect(await stored()).to.deep.equal(typed('e', 'e'));

      expect((await send('put', '/v1/metadata/links/addLink', { ...LINK, type2: 'b' })).status).to.equal(200);
      expect(await stored()).to.deep.equal(typed('b', 'b'));
    });

    it('refuses a type that is not a, e or b (400), on both routes', async () => {
      for (const [route, body, message] of [
        ['addLink', { ...LINK, type1: 'x', type2: 'a' }, '"type1" must be one of [a, e, b]'],
        ['addLink', { ...LINK, type1: 'a', type2: '' }, '"type2" must be one of [a, e, b]'],
        ['addLink', { ...LINK, type1: 1 }, '"type1" must be one of [a, e, b]'],
        ['removeLink', { ...LINK, type2: 'map' }, '"type2" must be one of [a, e, b]']
      ]) {
        const res = await send('put', `/v1/metadata/links/${route}`, body);
        expect(res.status, JSON.stringify(body)).to.equal(400);
        expect(res.body.message).to.equal(message);
      }
      expect(await scan('chronas-links')).to.deep.equal([]);
      expect(await revisions()).to.deep.equal([]);
    });

    it('removeLink takes the link out of getLinked, with or without the types', async () => {
      for (const body of [LINK, { ...LINK, type1: 'a', type2: 'e' }]) {
        expect((await send('put', '/v1/metadata/links/addLink', { ...LINK, type1: 'a', type2: 'e' })).status).to.equal(200);
        expect(await linked('0:Linked_Battle')).to.deep.equal({ map: ['e_Linked_War'], media: [] });

        const res = await send('put', '/v1/metadata/links/removeLink', body);
        expect(res.status).to.equal(200);
        expect(await linked('0:Linked_Battle')).to.deep.equal({ map: [], media: [] });
        expect(await linked('1:e_Linked_War')).to.deep.equal({ map: [], media: [] });
        expect(await scan('chronas-links')).to.deep.equal([]);
      }
      nothingLogged();
    });
  });

  describe('POST /v1/areas', () => {
    const data = { Kiev: ['RUS', 'slavic', 'orthodox', 'Kiev', 1000] };

    for (const year of [1234, '1234', -500, '-500', 0, 9999]) {
      it(`stores year ${JSON.stringify(year)} under a string key`, async () => {
        const res = await send('post', '/v1/areas', { year, data });
        expect(res.status).to.equal(200);

        const expected = { _id: String(year), year: Number(year), data };
        expect(res.body).to.deep.equal(expected);
        expect(await scan('chronas-areas')).to.deep.equal([expected]);
        nothingLogged();
      });
    }

    for (const year of ['abc', 12.5, '12.5', '1e3', '', null, true, [1000], { year: 1000 }, 10001, '-10001']) {
      it(`refuses year ${JSON.stringify(year)} (400)`, async () => {
        const res = await send('post', '/v1/areas', { year, data });
        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal('year must be an integer between -10000 and 10000');
        expect(await scan('chronas-areas')).to.deep.equal([]);
        nothingLogged();
      });
    }

    it('refuses a request without a year (400)', async () => {
      expect((await send('post', '/v1/areas', { data })).status).to.equal(400);
      expect((await send('post', '/v1/areas')).status).to.equal(400);
      expect(await scan('chronas-areas')).to.deep.equal([]);
      nothingLogged();
    });

    it('a year created from a number can be read, updated and deleted', async () => {
      expect((await send('post', '/v1/areas', { year: 1234, data })).status).to.equal(200);

      expect((await request(app).get('/v1/areas/1234')).body).to.deep.equal(data);
      const updated = await send('put', '/v1/areas/1234', { data: { Kiev: ['KIE', 'slavic', 'orthodox', 'Kiev', 1100] } });
      expect(updated.status).to.equal(200);
      const deleted = await send('delete', '/v1/areas/1234');
      expect(deleted.status).to.equal(200);
      expect(deleted.body).to.deep.equal({ _id: '1234', year: 1234, data: { Kiev: ['KIE', 'slavic', 'orthodox', 'Kiev', 1100] } });
      expect(await scan('chronas-areas')).to.deep.equal([]);
    });
  });
});
