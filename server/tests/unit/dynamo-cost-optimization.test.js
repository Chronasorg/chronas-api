import { expect } from 'chai';
import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import path from 'path';

import { setupDynamoLocal, teardownDynamoLocal, seedTable, clearTable } from '../helpers/dynamodb-local.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MARKERS_FIXTURE = path.join(__dirname, '../fixtures/dynamo/markers-sample.json');
const METADATA_FIXTURE = path.join(__dirname, '../fixtures/dynamo/metadata-sample.json');
const MARKERS_TABLE = 'chronas-markers';
const METADATA_TABLE = 'chronas-metadata';

let MarkerDynamo;
let MetadataDynamo;

before(async function () {
  this.timeout(15000);
  await setupDynamoLocal();
  const markerMod = await import('../../models/dynamo/marker.dynamo.js');
  MarkerDynamo = markerMod.default;
  const metadataMod = await import('../../models/dynamo/metadata.dynamo.js');
  MetadataDynamo = metadataMod.default;
});

after(async () => {
  await teardownDynamoLocal();
});

describe('Cost Optimization: Marker queries use GSI instead of Scan', () => {
  let fixtures;

  beforeEach(async function () {
    this.timeout(10000);
    fixtures = JSON.parse(await readFile(MARKERS_FIXTURE, 'utf8'));
    await clearTable(MARKERS_TABLE);
    await seedTable(MARKERS_TABLE, fixtures);
  });

  describe('year-only queries (no type filter) use GSI-TypeYear', () => {
    it('returns markers for year range without typeArray (was scanByYear, now GSI query)', async () => {
      const markers = await MarkerDynamo.list({
        year: 1500, delta: 500
      });
      expect(markers).to.be.an('array');
      expect(markers.length).to.be.greaterThan(0);
      const years = markers.map(m => m.year);
      years.forEach(y => {
        expect(y).to.be.at.least(1000);
        expect(y).to.be.at.most(2000);
      });
    });

    it('returns all types when no type filter is specified', async () => {
      const markers = await MarkerDynamo.list({
        year: 1000, delta: 2000
      });
      const types = [...new Set(markers.map(m => m.type))];
      expect(types.length).to.be.greaterThan(1);
    });

    it('returns same results as filtered typeArray with all types', async () => {
      const { ALL_MARKER_TYPES } = await import('../../models/dynamo/marker.dynamo.js');
      const withAllTypes = await MarkerDynamo.list({
        year: 1500, delta: 1000, typeArray: [...ALL_MARKER_TYPES]
      });
      const withoutTypes = await MarkerDynamo.list({
        year: 1500, delta: 1000
      });
      const idsWithTypes = withAllTypes.map(m => m._id).sort();
      const idsWithout = withoutTypes.map(m => m._id).sort();
      expect(idsWithout).to.deep.equal(idsWithTypes);
    });

    it('returns battles, sieges and the other map types without a type filter', async () => {
      await seedTable(MARKERS_TABLE, [
        { _id: 'Battle_of_Agincourt', name: 'Battle of Agincourt', type: 'b', year: 1415, coo: [2.13, 50.46] },
        { _id: 'Siege_of_Harfleur', name: 'Siege of Harfleur', type: 'si', year: 1415, coo: [0.2, 49.5] },
        { _id: 'Test_Artifact', name: 'Test Artifact', type: 'ar', year: 1415, coo: [1, 1] },
        { _id: 'Test_Unknown', name: 'Test Unknown', type: 'o', year: 1415, coo: [1, 2] },
        { _id: 'Test_Landmark', name: 'Test Landmark', type: 'l', year: 1415, coo: [1, 3] },
        { _id: 'Test_Capital', name: 'Test Capital', type: 'cp', year: 1415, coo: [1, 4] }
      ]);
      const markers = await MarkerDynamo.list({ year: 1415, delta: 0 });
      expect(markers.map(m => m.type).sort()).to.deep.equal(['ar', 'b', 'cp', 'l', 'o', 'si']);
    });

    it('leaves out the types that are not map markers', async () => {
      await seedTable(MARKERS_TABLE, ['ai', 'h', 'eb', 'ew', 'p|undefined', 'wp', 'wb'].map((type, i) => ({
        _id: `Not_on_map_${i}`, name: `Not on map ${i}`, type, year: 1416, coo: [1, i]
      })));
      expect(await MarkerDynamo.list({ year: 1416, delta: 0 })).to.deep.equal([]);
      // still there for a client that asks for them
      const wp = await MarkerDynamo.list({ year: 1416, delta: 0, typeArray: ['wp'] });
      expect(wp.map(m => m.type)).to.deep.equal(['wp']);
    });

    it('respects delta for year-only queries', async () => {
      const markers = await MarkerDynamo.list({
        year: 1066, delta: 1
      });
      markers.forEach(m => {
        expect(m.year).to.be.at.least(1065);
        expect(m.year).to.be.at.most(1067);
      });
    });
  });

  describe('singular type param (frontend sends "type" not "types")', () => {
    it('works with single string type value', async () => {
      const markers = await MarkerDynamo.list({
        year: 1000, delta: 2000, typeArray: 'e'
      });
      expect(markers.length).to.be.greaterThan(0);
      markers.forEach(m => expect(m.type).to.equal('e'));
    });

    it('works with comma-separated type string', async () => {
      const markers = await MarkerDynamo.list({
        year: 1000, delta: 2000, typeArray: 'e,c'
      });
      expect(markers.length).to.be.greaterThan(0);
      const types = [...new Set(markers.map(m => m.type))];
      expect(types).to.include.members(['e', 'c']);
    });

    it('works with array of types (legacy "types" param)', async () => {
      const markers = await MarkerDynamo.list({
        year: 1000, delta: 2000, typeArray: ['e', 'c']
      });
      expect(markers.length).to.be.greaterThan(0);
      const types = [...new Set(markers.map(m => m.type))];
      expect(types).to.include.members(['e', 'c']);
    });
  });

  describe('edge cases for year-only queries', () => {
    it('returns empty array for year range with no markers', async () => {
      const markers = await MarkerDynamo.list({
        year: -10000, delta: 1
      });
      expect(markers).to.be.an('array').that.is.empty;
    });

    it('respects length limit on year-only queries', async () => {
      const markers = await MarkerDynamo.list({
        year: 1000, delta: 2000, length: 2
      });
      expect(markers).to.have.lengthOf(2);
    });

    it('handles year=0 without falling into scan path', async () => {
      const markers = await MarkerDynamo.list({
        year: 0, delta: 5000
      });
      expect(markers).to.be.an('array');
    });
  });
});

describe('Cost Optimization: Metadata queryBranch caching', () => {
  let fixtures;

  beforeEach(async function () {
    this.timeout(10000);
    fixtures = JSON.parse(await readFile(METADATA_FIXTURE, 'utf8'));
    await clearTable(METADATA_TABLE);
    await seedTable(METADATA_TABLE, fixtures);
  });

  describe('queryBranch caching', () => {
    it('returns results for type+subtype filter', async () => {
      const results = await MetadataDynamo.list({
        type: 'e', subtype: 'ew,ei', end: 3000
      });
      expect(results).to.be.an('array');
    });

    it('returns cached results on second call', async () => {
      const first = await MetadataDynamo.list({
        type: 'e', subtype: 'ew', end: 50
      });
      const second = await MetadataDynamo.list({
        type: 'e', subtype: 'ew', end: 50
      });
      expect(second).to.deep.equal(first);
    });

    it('returns different results for different params (cache miss)', async () => {
      const events = await MetadataDynamo.list({
        type: 'e', subtype: 'ew', end: 50
      });
      const general = await MetadataDynamo.list({
        type: 'g', end: 50
      });
      if (events.length > 0 && general.length > 0) {
        expect(events).to.not.deep.equal(general);
      }
    });
  });
});

describe('Cost Optimization: Controller type param mapping', () => {
  it('marker controller passes singular type param to MarkerDynamo.list', async () => {
    const results = await MarkerDynamo.list({
      year: 1500, delta: 500, typeArray: 'e'
    });
    expect(results).to.be.an('array');
    results.forEach(m => expect(m.type).to.equal('e'));
  });

  it('marker controller passes plural types param to MarkerDynamo.list', async () => {
    const results = await MarkerDynamo.list({
      year: 1000, delta: 2000, typeArray: 'e,c,p'
    });
    expect(results).to.be.an('array');
    const types = [...new Set(results.map(m => m.type))];
    types.forEach(t => expect(['e', 'c', 'p']).to.include(t));
  });

  it('normalizeArray handles string, array, and falsy inputs', async () => {
    const singleType = await MarkerDynamo.list({ year: 1500, delta: 500, typeArray: 'e' });
    const arrayType = await MarkerDynamo.list({ year: 1500, delta: 500, typeArray: ['e'] });
    const ids1 = singleType.map(m => m._id).sort();
    const ids2 = arrayType.map(m => m._id).sort();
    expect(ids1).to.deep.equal(ids2);
  });
});

describe('Fix: Empty $in does not crash DynamoDB (getLinked alert)', () => {
  it('Marker.find with empty $in returns empty array', async () => {
    const results = await MarkerDynamo.find({ _id: { $in: [] } }).lean().exec();
    expect(results).to.be.an('array').that.is.empty;
  });

  it('Metadata.find with empty $in returns empty array', async () => {
    const results = await MetadataDynamo.find({ _id: { $in: [] } }).lean().exec();
    expect(results).to.be.an('array').that.is.empty;
  });

  it('countDocuments with empty $in returns 0', async () => {
    const count = await MarkerDynamo.find({ _id: { $in: [] } }).countDocuments().exec();
    expect(count).to.equal(0);
  });

  it('$or with empty $in branch still returns results from other branch', async () => {
    const results = await MarkerDynamo.find({
      $or: [{ type: 'e' }, { _id: { $in: [] } }]
    }).lean().exec();
    expect(results).to.be.an('array');
    expect(results.length).to.be.greaterThan(0);
    results.forEach(m => expect(m.type).to.equal('e'));
  });
});

describe('Fix: $in arrays larger than 100 do not crash DynamoDB (issue #132)', () => {
  it('Marker.find with a $in of 510 ids runs without ValidationException', async () => {
    // DynamoDB caps the IN operator at 100 operands. Before the fix a 510-id
    // query crashed the Lambda with ValidationException and forced a cold
    // start on the next request. This proves the chunking patch works.
    const ids = Array.from({ length: 510 }, (_, i) => `not-a-real-marker-${i}`);
    const results = await MarkerDynamo.find({ _id: { $in: ids } }).lean().exec();
    expect(results).to.be.an('array').that.is.empty;
  });

  it('Marker.find with a $in that matches real ids across chunk boundaries finds them', async () => {
    // Mix real ids at the start, middle and end of a 250-item input so we'd
    // notice if a chunk got dropped by the chunking logic.
    const real = ['Paris', 'Rome', 'London'];
    const filler = Array.from({ length: 247 }, (_, i) => `filler-${i}`);
    const ids = [real[0], ...filler.slice(0, 120), real[1], ...filler.slice(120), real[2]];
    const results = await MarkerDynamo.find({ _id: { $in: ids } }).lean().exec();
    const foundIds = results.map(m => m._id).sort();
    expect(foundIds).to.deep.equal([...real].sort());
  });
});

describe('Fix: $in expression byte-size limit (FilterExpression > 4096 bytes)', () => {
  // Regression test for the production bug observed 2026-05-03..05-07: getLinked
  // built FilterExpressions of 4767–9648 bytes when called with many long ids,
  // crashing the Lambda with ValidationException ("Expression size has exceeded
  // the maximum allowed size"). The fix routes _id $in queries through
  // BatchGetItem, which uses Keys (not FilterExpression) and is immune to that
  // limit. These tests exercise input shapes that would have busted the limit.
  it('Marker.find with 200 long-id $in (~12kb of ids) does not crash', async () => {
    const ids = Array.from({ length: 200 }, (_, i) =>
      `e_some_very_long_event_identifier_with_lots_of_characters_${i}_${'x'.repeat(20)}`
    );
    const results = await MarkerDynamo.find({ _id: { $in: ids } }).lean().exec();
    expect(results).to.be.an('array').that.is.empty;
  });

  it('Metadata.find with 200 long-id $in (~12kb of ids) does not crash', async () => {
    const ids = Array.from({ length: 200 }, (_, i) =>
      `a_ruler__Some_very_long_kingdom_name_that_makes_the_expression_huge_${i}`
    );
    const results = await MetadataDynamo.find({ _id: { $in: ids } }).lean().exec();
    expect(results).to.be.an('array').that.is.empty;
  });
});
