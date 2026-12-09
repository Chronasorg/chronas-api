import { describe, it, before, after, beforeEach } from 'mocha';
import { expect } from 'chai';
import { GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

import { setupDynamoLocal, seedTable, clearTable } from '../helpers/dynamodb-local.js';
import { getDocClient } from '../../models/dynamo/dynamo-client.js';
import { useSchedulerForTests } from '../../helpers/edge-invalidation.js';
import { _internals } from '../../../scripts/data-validation/person-wiki-links.js';

/**
 * #224: person markers linked to the wrong article are moved to the right
 * article or deleted, with their links; --revert puts everything back.
 */

const MARKERS = 'chronas-markers';
const LINKS = 'chronas-links';
const quiet = () => {};

const markers = [
  { _id: 'Sadhguru', name: 'Vasudev', year: 1020, type: 'p', coo: [76.6, 12.3] },
  { _id: 'Alec_Baldwin', name: 'Baldwin III', year: 1098, type: 'p', coo: [3.6, 50.4] },
  { _id: 'Hu_Jintao', name: 'Dao', year: -574, type: 'p', coo: [112, 34] },
  { _id: 'King_Dao_of_Zhou', name: 'Dao', year: -545, type: 'p', coo: [112, 34] },
  { _id: 'Widukind', name: 'Widukind', year: 1265, type: 'p', coo: [8, 52] }
];
const links = [
  { entityRef: '0:Sadhguru', markers: [], metadata: [['ae|ruler|HRP', 'a']] },
  { entityRef: '1:ae|ruler|HRP', markers: [['Sadhguru', 'a'], ['Someone_else', 'a']], metadata: [] },
  { entityRef: '0:Alec_Baldwin', markers: [], metadata: [['ae|ruler|HAI', 'a'], ['https://img.example/ab.jpg', 'e']] },
  { entityRef: '1:ae|ruler|HAI', markers: [['Alec_Baldwin', 'a']], metadata: [] },
  { entityRef: '1:https://img.example/ab.jpg', markers: [['Alec_Baldwin', 'e']], metadata: [] },
  { entityRef: '0:Hu_Jintao', markers: [], metadata: [['ae|ruler|ZHO', 'a']] },
  { entityRef: '1:ae|ruler|ZHO', markers: [['Hu_Jintao', 'a']], metadata: [] },
  { entityRef: '0:Widukind', markers: [], metadata: [['e_Saxon_Wars', 'a']] }
];
const plan = [
  { _id: 'Sadhguru', name: 'Vasudev', year: 1020, action: 'delete' },
  { _id: 'Alec_Baldwin', name: 'Baldwin III', year: 1098, action: 'relink', newId: 'Baldwin_III_of_Hainaut' },
  { _id: 'Hu_Jintao', name: 'Dao', year: -574, action: 'relink', newId: 'King_Dao_of_Zhou' },
  { _id: 'Widukind', name: 'Widukind', year: 1265, action: 'delete' }
];

const marker = async id => (await getDocClient().send(new GetCommand({ TableName: MARKERS, Key: { _id: id } }))).Item ?? null;
const link = async ref => (await getDocClient().send(new GetCommand({ TableName: LINKS, Key: { entityRef: ref } }))).Item ?? null;
const scan = async table => (await getDocClient().send(new ScanCommand({ TableName: table }))).Items
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

describe('integration: person-wiki-links (#224)', function () {
  this.timeout(30000);
  let previous;

  before(async () => {
    await setupDynamoLocal();
    previous = useSchedulerForTests({ markDirty: quiet, markDirtyDeferred: quiet, flush: async () => {}, active: () => true });
  });

  after(() => {
    useSchedulerForTests(previous);
  });

  beforeEach(async () => {
    await clearTable(MARKERS);
    await clearTable(LINKS);
    await seedTable(MARKERS, markers);
    await seedTable(LINKS, links);
  });

  it('resolves: an existing target makes a duplicate, other links make a review case', async () => {
    const steps = await _internals.resolve(plan, quiet);
    expect(steps.map(s => [s._id, s.action])).to.deep.equal([
      ['Sadhguru', 'delete'], ['Alec_Baldwin', 'relink'], ['Hu_Jintao', 'delete-duplicate'], ['Widukind', 'review']
    ]);
  });

  it('applies: deletes with their links, moves the marker and its ruler link, drops the wrong images', async () => {
    await _internals.apply(await _internals.resolve(plan, quiet), quiet);

    expect(await marker('Sadhguru')).to.equal(null);
    expect(await link('0:Sadhguru')).to.equal(null);
    expect((await link('1:ae|ruler|HRP')).markers).to.deep.equal([['Someone_else', 'a']]);

    expect(await marker('Alec_Baldwin')).to.equal(null);
    expect(await marker('Baldwin_III_of_Hainaut')).to.include({ name: 'Baldwin III', year: 1098, type: 'p' });
    expect((await link('0:Baldwin_III_of_Hainaut')).metadata).to.deep.equal([['ae|ruler|HAI', 'a']]);
    expect((await link('1:ae|ruler|HAI')).markers).to.deep.equal([['Baldwin_III_of_Hainaut', 'a']]);
    expect(await link('1:https://img.example/ab.jpg')).to.equal(null); // links-store drops an empty item

    expect(await marker('Hu_Jintao')).to.equal(null);
    expect(await marker('King_Dao_of_Zhou')).to.include({ year: -545 });
    expect((await link('1:ae|ruler|ZHO')).markers).to.deep.equal([['King_Dao_of_Zhou', 'a']]);
    expect((await link('0:King_Dao_of_Zhou')).metadata).to.deep.equal([['ae|ruler|ZHO', 'a']]);

    expect(await marker('Widukind')).to.include({ year: 1265 });
    expect(await link('0:Widukind')).to.deep.include({ metadata: [['e_Saxon_Wars', 'a']] });
  });

  it('reverts to exactly the state before', async () => {
    const beforeMarkers = await scan(MARKERS);
    const beforeLinks = await scan(LINKS);
    const steps = await _internals.resolve(plan, quiet);
    await _internals.apply(steps, quiet);
    await _internals.revert(JSON.parse(JSON.stringify(steps)), quiet);
    expect(await scan(MARKERS)).to.deep.equal(beforeMarkers);
    expect(await scan(LINKS)).to.deep.equal(beforeLinks);
  });
});
