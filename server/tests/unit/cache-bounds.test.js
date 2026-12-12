import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';

import BoundedCache from '../../helpers/bounded-cache.js';
import AreaDynamo, { areaCache } from '../../models/dynamo/area.dynamo.js';
import MetadataDynamo, { metadataCache, initCache, clearMetadataCaches } from '../../models/dynamo/metadata.dynamo.js';

/**
 * In-process caches must stay bounded however many distinct URLs a client
 * requests: one client sweeping all ~3,942 area years used to fill the
 * 512 MB function until it timed out, when the area cache had no limit. These tests use a fake DynamoDB client,
 * so they don't touch the shared dynalite tables.
 */

function fakeDocClient(handle) {
  const calls = {};
  return {
    calls,
    send: async (command) => {
      const { name } = command.constructor;
      calls[name] = (calls[name] || 0) + 1;
      return handle(name, command.input);
    }
  };
}

describe('## Bounded in-process caches', () => {
  let savedClient;

  beforeEach(() => {
    savedClient = globalThis.__TEST_DYNAMO_DOC_CLIENT;
    clearMetadataCaches();
  });

  afterEach(() => {
    globalThis.__TEST_DYNAMO_DOC_CLIENT = savedClient;
    clearMetadataCaches();
  });

  describe('# BoundedCache', () => {
    it('evicts the least recently used entry beyond maxEntries', () => {
      const c = new BoundedCache({ maxEntries: 2, maxBytes: 1000, ttlMs: 1000 });
      c.set('a', 1);
      c.set('b', 2);
      c.get('a');
      c.set('c', 3);
      expect(c.get('a')).to.equal(1);
      expect(c.get('b')).to.equal(undefined);
      expect(c.get('c')).to.equal(3);
    });

    it('evicts until the total size fits maxBytes', () => {
      const c = new BoundedCache({ maxEntries: 100, maxBytes: 25, ttlMs: 1000 });
      c.set('a', 'x'.repeat(10)); // 12 bytes as JSON
      c.set('b', 'y'.repeat(10));
      c.set('c', 'z'.repeat(10));
      expect(c.size).to.equal(2);
      expect(c.bytes).to.be.at.most(25);
      expect(c.get('a')).to.equal(undefined);
    });

    it('does not store a value larger than maxEntryBytes', () => {
      const c = new BoundedCache({ maxEntries: 10, maxBytes: 1000, maxEntryBytes: 10, ttlMs: 1000 });
      expect(c.set('big', 'x'.repeat(20))).to.equal(false);
      expect(c.size).to.equal(0);
      expect(c.bytes).to.equal(0);
    });

    it('expires entries after ttlMs', () => {
      let now = 0;
      const c = new BoundedCache({ maxEntries: 10, maxBytes: 1000, ttlMs: 100, now: () => now });
      c.set('a', 1);
      now = 99;
      expect(c.get('a')).to.equal(1);
      now = 100;
      expect(c.get('a')).to.equal(undefined);
      expect(c.size).to.equal(0);
    });

    it('an entry given an earlier expiresAt expires then, a later one at the TTL', () => {
      let now = 0;
      const c = new BoundedCache({ maxEntries: 10, maxBytes: 1000, ttlMs: 100, now: () => now });
      c.set('early', 1, { expiresAt: 40 });
      c.set('late', 2, { expiresAt: 500 });
      expect(c.entries.get('early').expiresAt).to.equal(40);
      expect(c.entries.get('late').expiresAt).to.equal(100);
      now = 40;
      expect(c.get('early')).to.equal(undefined);
      expect(c.get('late')).to.equal(2);
    });

    it('replacing a key keeps the byte count exact', () => {
      const c = new BoundedCache({ maxEntries: 10, maxBytes: 1000, ttlMs: 1000 });
      c.set('a', 'x'.repeat(10));
      c.set('a', 'x'.repeat(5));
      expect(c.bytes).to.equal(7);
      c.delete('a');
      expect(c.bytes).to.equal(0);
    });
  });

  describe('# areas', () => {
    const areaItem = id => ({ Item: { _id: id, year: +id, data: { P: ['RUL', 'cul', 'rel', 'Cap', 1] } } });

    beforeEach(() => areaCache.clear());
    afterEach(() => areaCache.clear());

    it('a 5,000-year sweep keeps at most 100 years in memory', async () => {
      const fake = fakeDocClient((name, input) => areaItem(input.Key._id));
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fake;

      for (let year = -2000; year < 3000; year += 1) await AreaDynamo.get(String(year));

      expect(fake.calls.GetCommand).to.equal(5000);
      expect(areaCache.size).to.equal(100);
      expect(areaCache.bytes).to.be.at.most(areaCache.maxBytes);
    });

    it('a repeated read is served from memory', async () => {
      const fake = fakeDocClient((name, input) => areaItem(input.Key._id));
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fake;
      await AreaDynamo.get('1000');
      const area = await AreaDynamo.get('1000');
      expect(fake.calls.GetCommand).to.equal(1);
      expect(area.data.P[0]).to.equal('RUL');
    });

    // A write clears only the cache of the environment that handled it, so
    // the TTL is how long another environment can serve a corrected year
    // as it was. 24 h before edge invalidation; now 1 h, like metadata lists.
    it('keeps a year for 1 hour, then reads it again; the size bounds are unchanged', async () => {
      expect({ ttlMs: areaCache.ttlMs, maxEntries: areaCache.maxEntries, maxBytes: areaCache.maxBytes, maxEntryBytes: areaCache.maxEntryBytes })
        .to.deep.equal({ ttlMs: 60 * 60 * 1000, maxEntries: 100, maxBytes: 4 * 1024 * 1024, maxEntryBytes: 1024 * 1024 });
      expect(areaCache.ttlMs).to.equal(metadataCache.ttlMs);

      const fake = fakeDocClient((name, input) => areaItem(input.Key._id));
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fake;
      await AreaDynamo.get('1000');
      const entry = areaCache.entries.get('1000');
      expect(entry.expiresAt - Date.now()).to.be.within((60 * 60 * 1000) - 1000, 60 * 60 * 1000);
      await AreaDynamo.get('1000');
      expect(fake.calls.GetCommand).to.equal(1);
      entry.expiresAt = Date.now() - 1; // an hour later
      await AreaDynamo.get('1000');
      expect(fake.calls.GetCommand).to.equal(2);
    });

    it('writes read DynamoDB, and save() drops the cached year', async () => {
      const fake = fakeDocClient((name, input) => (name === 'GetCommand' ? areaItem(input.Key._id) : {}));
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fake;
      await AreaDynamo.get('1000');
      const forUpdate = await AreaDynamo.get('1000', 'PUT');
      expect(fake.calls.GetCommand).to.equal(2);

      await forUpdate.save();
      expect(areaCache.get('1000')).to.equal(undefined);
    });
  });

  describe('# metadata lists', () => {
    const item = i => ({ _id: `e_${i}`, type: 'e', subtype: 'ew', year: 1000, score: i, data: { title: 'x'.repeat(2000) } });

    it('a high-cardinality sweep stays within the entry and byte bounds', async function () {
      this.timeout(30000);
      const items = Array.from({ length: 30 }, (_, i) => item(i));
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient(() => ({ Items: items }));

      for (let year = 0; year < 2000; year += 1) {
        await MetadataDynamo.list({ type: 'e', subtype: 'ew', year, delta: 10, end: 50 });
      }

      expect(metadataCache.size).to.be.at.most(metadataCache.maxEntries);
      expect(metadataCache.bytes).to.be.at.most(metadataCache.maxBytes);
    });

    it('caches init dictionaries per id, outside the list cache, but not arbitrary ids', async () => {
      const requested = [];
      const fake = fakeDocClient((name, input) => {
        const [table] = Object.keys(input.RequestItems);
        const keys = input.RequestItems[table].Keys.map(k => k._id);
        requested.push(keys);
        return { Responses: { [table]: keys.map(_id => ({ _id, type: 'g', data: { of: _id } })) } };
      });
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fake;

      expect(await MetadataDynamo.list({ fList: 'ruler,culture_de' })).to.deep.equal({ ruler: { of: 'ruler' }, culture_de: { of: 'culture_de' } });
      await MetadataDynamo.list({ fList: 'ruler,culture_de' });
      expect(fake.calls.BatchGetCommand).to.equal(1);

      // Only the ids that aren't cached are read; other ids are not cached.
      for (let i = 0; i < 100; i += 1) await MetadataDynamo.list({ fList: `ruler,e_Random_${i}` });
      expect(fake.calls.BatchGetCommand).to.equal(101);
      expect(requested.slice(1).every(keys => keys.length === 1 && keys[0].startsWith('e_Random_'))).to.equal(true);
      expect([...initCache.entries.keys()].sort()).to.deep.equal(['culture_de', 'ruler']);
      expect(metadataCache.size).to.equal(0);
    });

    it('a delete clears cached lists, init dictionaries and the table index', async () => {
      globalThis.__TEST_DYNAMO_DOC_CLIENT = fakeDocClient((name, input) => {
        if (name === 'BatchGetCommand') return { Responses: { 'chronas-metadata': input.RequestItems['chronas-metadata'].Keys.map(k => item(k._id.slice(2))) } };
        return { Items: [item(1)] };
      });
      await MetadataDynamo.list({ type: 'e', subtype: 'ew', year: 1000, end: 50 });
      await MetadataDynamo.list({ fList: 'ruler' });
      await MetadataDynamo.list({ type: 'e', end: 5 });
      expect(metadataCache.size).to.equal(1);
      expect(initCache.size).to.equal(1);

      await new MetadataDynamo({ _id: 'e_1' }).deleteOne();
      expect(metadataCache.size).to.equal(0);
      expect(initCache.size).to.equal(0);
      const { currentMetadataIndex } = await import('../../models/dynamo/metadata.dynamo.js');
      expect(currentMetadataIndex()).to.equal(null);
    });
  });
});
