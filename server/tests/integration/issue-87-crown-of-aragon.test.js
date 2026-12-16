import { describe, it, before, after, beforeEach } from 'mocha';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { setupDynamoLocal, seedTable, clearTable } from '../helpers/dynamodb-local.js';
import { useSchedulerForTests } from '../../helpers/edge-invalidation.js';
import {
  ANCHOR, FIRST_YEAR, LAST_YEAR, NEW, NEW_ENTRY, OLD, OLD_NAME,
  apply, main, plan, planAreas, planLinks, planRuler, readBackup, revert, writeBackup
} from '../../../scripts/data-validation/issue-87-crown-of-aragon.js';

/**
 * scripts/data-validation/issue-87-crown-of-aragon.js against dynalite: the
 * plan writes nothing, --apply adds the ruler and replaces ARA in the range
 * only, moves the links of items in the range with both link types and
 * renames ARA in the wars of the range; a second run finds nothing; a plan
 * that no longer fits the data refuses; the revert puts everything back.
 */

const AREAS = 'chronas-areas';
const METADATA = 'chronas-metadata';
const MARKERS = 'chronas-markers';
const LINKS = 'chronas-links';

const ARA_ENTRY = [OLD_NAME, 'rgb(166,68,72)', 'Kingdom_of_Aragon', '1/18/Flag_of_Aragon.svg'];
const RULER = { _id: 'ruler', type: 'g', data: { ARA: ARA_ENTRY, CAS: ['Castile', 'rgb(1,2,3)', 'Crown_of_Castile', ''] } };

/** Before the range ARA holds only Aragón; in it also Barcelona; after it nobody. */
function areaOf(year) {
  const data = { Navarra: ['NAV', 'basque', 'catholic', 'Pamplona', 1000] };
  if (year < FIRST_YEAR) {
    data['Aragón'] = ['ARA', 'aragonese', 'catholic', 'Huesca', 1000];
    data[ANCHOR] = ['BAR', 'catalan', 'catholic', 'Barcelona', 1000];
  } else if (year <= LAST_YEAR) {
    data['Aragón'] = ['ARA', 'aragonese', 'catholic', 'Zaragoza', 1000];
    data[ANCHOR] = ['ARA', 'catalan', 'catholic', 'Barcelona', 1000];
    if (year >= 1421) data.Sardinia = ['ARA', 'sardinian', 'catholic', 'Cagliari', 500];
  } else {
    data['Aragón'] = ['_Spanish_Empire', 'aragonese', 'catholic', 'Zaragoza', 1000];
    data[ANCHOR] = ['_Spanish_Empire', 'catalan', 'catholic', 'Barcelona', 1000];
  }
  return { _id: String(year), year, data };
}
const AREA_YEARS = Array.from({ length: LAST_YEAR - FIRST_YEAR + 5 }, (_, i) => FIRST_YEAR - 2 + i);

const WARS = [
  { _id: 'e_Granada_War', type: 'e', subtype: 'ew', year: 1482, data: { participants: [['CAS', 'ARA'], ['GRA']] } },
  { _id: 'e_Old_War', type: 'e', subtype: 'ew', year: 1100, data: { participants: [['ARA'], ['ZAR']] } },
  { _id: 'e_Other_War', type: 'e', subtype: 'ew', year: 1300, data: { participants: [['CAS'], ['GRA']] } }
];
const MARKER_ITEMS = [
  { _id: 'James_I_of_Aragon', name: 'James I of Aragon', type: 'p', year: 1208, coo: [0, 41] },
  { _id: 'Pere_II', name: 'Pere II', type: 'p', year: 1196, coo: [0, 41] },
  { _id: 'Alfons_IV', name: 'Alfons IV', type: 'p', year: 1299, coo: [0, 41] },
  { _id: 'Ramiro_I', name: 'Ramiro I', type: 'p', year: 1035, coo: [0, 42] },
  { _id: 'Battle_of_Fontenoy', name: 'Battle of Fontenoy', type: 'b', year: 1745, coo: [3, 50] }
];
const REF = '1:ae|ruler|ARA';
const NEW_REF = `1:ae|ruler|${NEW}`;
const LINK_ITEMS = [
  {
    entityRef: REF,
    markers: [['James_I_of_Aragon', 'a'], ['Pere_II', 'a'], ['Alfons_IV'], ['Ramiro_I', 'a'], ['Battle_of_Fontenoy', 'a'], ['Missing_Marker', 'a']],
    metadata: [['e_Granada_War', 'e'], ['ae|culture|aragonese', 'a']]
  },
  // James I lists ARA as media ('e'); ARA lists him on the map ('a'): both are kept.
  { entityRef: '0:James_I_of_Aragon', markers: [], metadata: [['ae|ruler|ARA', 'e']] },
  // Links added before 2026-12-09 may have no type, on either side.
  { entityRef: '0:Pere_II', markers: [], metadata: [['ae|ruler|ARA']] },
  { entityRef: '0:Alfons_IV', markers: [], metadata: [['ae|ruler|ARA', 'a']] },
  { entityRef: '0:Ramiro_I', markers: [], metadata: [['ae|ruler|ARA', 'a']] },
  { entityRef: '0:Battle_of_Fontenoy', markers: [], metadata: [['ae|ruler|ARA', 'a']] },
  // Only ARA's side of the link is stored.
  { entityRef: '1:e_Granada_War', markers: [], metadata: [] }
];

describe('issue #87: Crown of Aragon', function () {
  this.timeout(60000);
  let models;
  let backups;
  let previous;

  const read = async () => {
    const area = async y => (await models.AreaDynamo.findById(y).exec())?.data;
    const ruler = (await models.MetadataDynamo.findById('ruler').exec()).data;
    const war = async id => (await models.MetadataDynamo.findById(id).exec()).data.participants;
    return { area, ruler, war, links: ref => models.linksStore.getLinked(ref) };
  };
  const loadModels = async () => models;
  const quiet = () => {};

  before(async () => {
    await setupDynamoLocal();
    previous = useSchedulerForTests({ markDirty: () => {}, markDirtyDeferred: () => {}, flush: async () => {}, active: () => true });
    models = {
      AreaDynamo: (await import('../../models/dynamo/area.dynamo.js')).default,
      MetadataDynamo: (await import('../../models/dynamo/metadata.dynamo.js')).default,
      MarkerDynamo: (await import('../../models/dynamo/marker.dynamo.js')).default,
      linksStore: await import('../../models/dynamo/links-store.js')
    };
  });

  after(() => {
    useSchedulerForTests(previous);
    if (backups) fs.rmSync(backups, { recursive: true, force: true });
  });

  beforeEach(async () => {
    for (const table of [AREAS, METADATA, MARKERS, LINKS]) await clearTable(table);
    await seedTable(AREAS, AREA_YEARS.map(areaOf));
    await seedTable(METADATA, [structuredClone(RULER), ...structuredClone(WARS)]);
    await seedTable(MARKERS, MARKER_ITEMS);
    await seedTable(LINKS, structuredClone(LINK_ITEMS));
    if (backups) fs.rmSync(backups, { recursive: true, force: true });
    backups = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-87-test-'));
  });

  describe('pure planning', () => {
    it('refuses a renamed ARA and a new id in use with another entry', () => {
      expect(planRuler({ ARA: ARA_ENTRY })).to.deep.equal({ add: true, conflicts: [] });
      expect(planRuler({ ARA: ARA_ENTRY, [NEW]: NEW_ENTRY })).to.deep.equal({ add: false, conflicts: [] });
      expect(planRuler({ ARA: ['Aragon', ...ARA_ENTRY.slice(1)] }).conflicts).to.have.length(1);
      expect(planRuler({ ARA: ARA_ENTRY, [NEW]: ['Crown', 'rgb(0,0,0)', 'x', ''] }).conflicts).to.have.length(1);
      expect(planRuler({}).conflicts).to.deep.equal(['ARA is not in the ruler metadata']);
      // Another colour: the map would change colour with the ruler.
      expect(planRuler({ ARA: ['Kingdom of Aragon', 'rgb(0,0,0)', 'Kingdom_of_Aragon', ''] }).conflicts).to.have.length(1);
    });

    it('refuses a year without an area, Barcelona under another ruler, or ARA in Barcelona before the range', () => {
      const areas = new Map(AREA_YEARS.map(y => [y, areaOf(y).data]));
      expect(planAreas(areas).conflicts).to.deep.equal([]);
      areas.delete(1200);
      areas.get(1300)[ANCHOR][0] = 'CAT';
      areas.get(FIRST_YEAR - 1)[ANCHOR][0] = 'ARA';
      expect(planAreas(areas).conflicts).to.deep.equal([
        `${FIRST_YEAR - 1}: ARA holds Barcelona already; the range should start earlier`,
        '1200: no area',
        '1300: Barcelona is held by "CAT"'
      ]);
    });

    it('moves only links of items with a year in the range, never an ae| entity', () => {
      const yearOf = new Map([['0:A', FIRST_YEAR], ['0:B', FIRST_YEAR - 1], ['0:C', LAST_YEAR], ['0:D', LAST_YEAR + 1], ['1:e_W', 1400]]);
      const links = { markers: [['A', 'a'], ['B', 'a'], ['C', 'b'], ['D', 'a'], ['E', 'a']], metadata: [['e_W', 'e'], ['ae|ruler|CAS', 'a']] };
      expect(planLinks(links, yearOf)).to.deep.equal([
        { ref: '0:A', typeAtOld: 'a' }, { ref: '0:C', typeAtOld: 'b' }, { ref: '1:e_W', typeAtOld: 'e' }
      ]);
    });
  });

  it('plans without writing', async () => {
    const before = await read();
    const p = await plan({ loadModels });
    expect(p.conflicts).to.deep.equal([]);
    expect(p.rulerAdd).to.equal(true);
    expect(p.years).to.have.length(LAST_YEAR - FIRST_YEAR + 1);
    expect(p.years[0]).to.deep.equal({ year: FIRST_YEAR, provinces: ['Aragón', 'Barcelona'] });
    expect(p.years.find(y => y.year === 1421).provinces).to.deep.equal(['Aragón', 'Barcelona', 'Sardinia']);
    expect(p.links).to.deep.equal([
      { ref: '0:Alfons_IV', typeAtOld: null, refSide: true, typeAtRef: 'a' },
      { ref: '0:James_I_of_Aragon', typeAtOld: 'a', refSide: true, typeAtRef: 'e' },
      { ref: '0:Pere_II', typeAtOld: 'a', refSide: true, typeAtRef: null },
      { ref: '1:e_Granada_War', typeAtOld: 'e', refSide: false, typeAtRef: null }
    ]);
    expect(p.wars.map(w => w._id)).to.deep.equal(['e_Granada_War']);
    expect((await read()).ruler).to.deep.equal(before.ruler);
    expect(await (await read()).area(1200)).to.deep.equal(areaOf(1200).data);
  });

  it('applies: the Crown in the range, the Kingdom before it, links and wars moved, then nothing left to do', async () => {
    await apply(await plan({ loadModels }), { loadModels, log: quiet });
    const r = await read();
    expect(r.ruler[NEW]).to.deep.equal(NEW_ENTRY);
    expect(r.ruler.ARA).to.deep.equal(ARA_ENTRY);
    expect((await r.area(FIRST_YEAR - 1))['Aragón'][0]).to.equal(OLD);
    for (const y of [FIRST_YEAR, 1300, 1421, LAST_YEAR]) {
      const data = await r.area(y);
      expect(data['Aragón'][0], `${y}`).to.equal(NEW);
      expect(data[ANCHOR][0], `${y}`).to.equal(NEW);
      // Only the ruler changes.
      expect(data[ANCHOR].slice(1)).to.deep.equal(areaOf(y).data[ANCHOR].slice(1));
      expect(data.Navarra).to.deep.equal(areaOf(y).data.Navarra);
    }
    expect((await r.area(1421)).Sardinia[0]).to.equal(NEW);
    expect((await r.area(LAST_YEAR + 1))[ANCHOR][0]).to.equal('_Spanish_Empire');

    const oldLinks = await r.links(REF);
    expect(oldLinks.markers.map(([id]) => id)).to.have.members(['Ramiro_I', 'Battle_of_Fontenoy', 'Missing_Marker']);
    expect(oldLinks.metadata).to.deep.equal([['ae|culture|aragonese', 'a']]);
    const newLinks = await r.links(NEW_REF);
    expect(newLinks.markers).to.have.deep.members([['James_I_of_Aragon', 'a'], ['Pere_II', 'a'], ['Alfons_IV']]);
    // A side without a type moves without one.
    expect((await r.links('0:Pere_II')).metadata).to.deep.equal([[`ae|ruler|${NEW}`]]);
    expect((await r.links('0:Alfons_IV')).metadata).to.deep.equal([[`ae|ruler|${NEW}`, 'a']]);
    expect(newLinks.metadata).to.deep.equal([['e_Granada_War', 'e']]);
    expect((await r.links('0:James_I_of_Aragon')).metadata).to.deep.equal([[`ae|ruler|${NEW}`, 'e']]);
    // Stored on ARA's side only: the new ruler's side only.
    expect((await r.links('1:e_Granada_War')).metadata).to.deep.equal([]);
    expect((await r.links('0:Ramiro_I')).metadata).to.deep.equal([['ae|ruler|ARA', 'a']]);

    expect(await r.war('e_Granada_War')).to.deep.equal([['CAS', NEW], ['GRA']]);
    expect(await r.war('e_Old_War')).to.deep.equal([['ARA'], ['ZAR']]);

    const again = await plan({ loadModels });
    expect(again).to.deep.include({ rulerAdd: false, years: [], links: [], wars: [], conflicts: [] });
  });

  it('refuses to apply a plan with conflicts, and a ruler changed since the plan', async () => {
    const p = await plan({ loadModels });
    await expectReject(apply({ ...p, conflicts: ['x'] }, { loadModels, log: quiet }), /Refusing to write/);
    const doc = await models.MetadataDynamo.findById('ruler').exec();
    doc.data[NEW] = ['Other', 'rgb(0,0,0)', 'Other', ''];
    doc.markModified('data');
    await doc.save();
    await expectReject(apply(p, { loadModels, log: quiet }), /changed since the plan/);
    expect((await (await read()).area(1200))['Aragón'][0]).to.equal(OLD);
  });

  it('skips values changed since the plan and reports them', async () => {
    const p = await plan({ loadModels });
    const doc = await models.AreaDynamo.findById(1200).exec();
    doc.data['Aragón'][0] = 'CAS';
    doc.markModified('data');
    await doc.save();
    const { skipped } = await apply(p, { loadModels, log: quiet });
    expect(skipped).to.deep.equal(['area 1200 Aragón']);
    expect((await (await read()).area(1200))[ANCHOR][0]).to.equal(NEW);
  });

  it('reverts to the data before the run, also the link types', async () => {
    const p = await plan({ loadModels });
    const file = writeBackup(p, { root: backups });
    expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
    await apply(p, { loadModels, log: quiet });
    const { conflicts, rulerRemoved } = await revert(readBackup(file), { loadModels, log: quiet });
    expect(conflicts).to.deep.equal([]);
    expect(rulerRemoved).to.equal(true);
    const r = await read();
    expect(r.ruler).to.deep.equal(RULER.data);
    for (const y of AREA_YEARS) expect(await r.area(y), `${y}`).to.deep.equal(areaOf(y).data);
    expect(await r.war('e_Granada_War')).to.deep.equal(WARS[0].data.participants);
    const oldLinks = await r.links(REF);
    expect(oldLinks.markers).to.have.deep.members(LINK_ITEMS[0].markers);
    expect(oldLinks.metadata).to.have.deep.members(LINK_ITEMS[0].metadata);
    expect((await r.links('0:James_I_of_Aragon')).metadata).to.deep.equal([['ae|ruler|ARA', 'e']]);
    // A link stored on ARA's side only is again on ARA's side only.
    expect((await r.links('1:e_Granada_War')).metadata).to.deep.equal([]);
    expect((await r.links('0:Pere_II')).metadata).to.deep.equal([['ae|ruler|ARA']]);
    expect((await r.links('0:Alfons_IV')).metadata).to.deep.equal([['ae|ruler|ARA', 'a']]);
    const newLinks = await r.links(NEW_REF);
    expect([...newLinks.markers, ...newLinks.metadata]).to.deep.equal([]);
  });

  it('keeps the ruler entry when a reverted value changed since the run', async () => {
    const p = await plan({ loadModels });
    const file = writeBackup(p, { root: backups });
    await apply(p, { loadModels, log: quiet });
    const doc = await models.AreaDynamo.findById(1300).exec();
    doc.data[ANCHOR][0] = 'CAT';
    doc.markModified('data');
    await doc.save();
    const { conflicts, rulerRemoved } = await revert(readBackup(file), { loadModels, log: quiet });
    expect(conflicts).to.deep.equal(['area 1300 Barcelona']);
    expect(rulerRemoved).to.equal(false);
    expect((await read()).ruler[NEW]).to.deep.equal(NEW_ENTRY);
  });

  it('refuses a file that is not a backup of this script', () => {
    const file = path.join(backups, 'other.json');
    fs.writeFileSync(file, JSON.stringify({ kind: 'decode-marker-names', years: [], links: [], wars: [] }));
    expect(() => readBackup(file)).to.throw(/not a backup/);
    fs.writeFileSync(file, JSON.stringify({ kind: 'issue-87-crown-of-aragon', old: OLD, new: NEW, years: [], links: [{ ref: '0:X', typeAtOld: 'a', typeAtRef: null }], wars: [] }));
    expect(() => readBackup(file)).to.throw(/without refSide/);
  });

  describe('main', () => {
    let backupDirBefore;
    before(() => { backupDirBefore = process.env.EDGE_BACKUP_DIR; });
    after(() => {
      if (backupDirBefore === undefined) delete process.env.EDGE_BACKUP_DIR;
      else process.env.EDGE_BACKUP_DIR = backupDirBefore;
    });

    it('dry run writes nothing and does not invalidate; --apply backs up, writes, invalidates; --revert --apply undoes it', async () => {
      process.env.EDGE_BACKUP_DIR = backups;
      const invalidated = [];
      const invalidate = async (resources) => { invalidated.push(resources); return true; };
      const out = [];
      const log = line => out.push(String(line));

      expect(await main([], { log, loadModels, invalidate })).to.equal(true);
      expect(out.join('\n')).to.match(/DRY RUN/);
      expect(invalidated).to.deep.equal([]);
      expect(fs.readdirSync(backups)).to.deep.equal([]);
      expect((await read()).ruler[NEW]).to.equal(undefined);

      expect(await main(['--apply'], { log, loadModels, invalidate })).to.equal(true);
      expect(invalidated).to.deep.equal([['areas', 'metadata']]);
      const [name] = fs.readdirSync(backups);
      expect(name).to.match(/-issue-87-crown-of-aragon\.json$/);
      expect((await read()).ruler[NEW]).to.deep.equal(NEW_ENTRY);
      expect(await main(['--apply'], { log, loadModels, invalidate })).to.equal(true);
      expect(out.at(-1)).to.equal('Nothing to change.');

      expect(await main(['--revert', path.join(backups, name), '--apply'], { log, loadModels, invalidate })).to.equal(true);
      expect(invalidated).to.have.length(2);
      expect((await read()).ruler).to.deep.equal(RULER.data);
    });

    it('a plan with refusals writes nothing and fails', async () => {
      process.env.EDGE_BACKUP_DIR = backups;
      const doc = await models.AreaDynamo.findById(1250).exec();
      doc.data[ANCHOR][0] = 'CAT';
      doc.markModified('data');
      await doc.save();
      const out = [];
      expect(await main(['--apply'], { log: l => out.push(l), loadModels, invalidate: async () => { throw new Error('no invalidation expected'); } })).to.equal(false);
      expect(out.join('\n')).to.match(/REFUSED: 1250: Barcelona is held by "CAT"/);
      expect(fs.readdirSync(backups)).to.deep.equal([]);
    });
  });
});

async function expectReject(promise, pattern) {
  let error;
  try { await promise; } catch (e) { error = e; }
  expect(error, 'expected a rejection').to.be.an('error');
  expect(error.message).to.match(pattern);
}
