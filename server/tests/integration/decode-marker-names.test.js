import { describe, it, before, after, beforeEach } from 'mocha';
import { expect } from 'chai';
import { DeleteCommand, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { setupDynamoLocal, seedTable, clearTable } from '../helpers/dynamodb-local.js';
import { getDocClient, getDynamoClient } from '../../models/dynamo/dynamo-client.js';
import { useSchedulerForTests } from '../../helpers/edge-invalidation.js';
import {
  BACKUP_KIND, MAX_CHANGES, apply, decodeName, main, nameOfId, plan, planFor, printPlan, restore, scanMarkers
} from '../../../scripts/maintenance/decode-marker-names.js';

/**
 * scripts/maintenance/decode-marker-names.js against dynalite: the dry run
 * plans and writes nothing, --apply backs up and sets the name only, a marker
 * that changed since the plan is skipped, a name that does not decode to its
 * _id refuses the run before anything is written, and --restore takes only a
 * backup whose entries are changes of this script.
 */

const MARKERS = 'chronas-markers';
const REVISIONS = 'chronas-revisions';

const INIGO = 'Íñigo_of_Oña';
const MURAD = 'Şehzade_Murad';
const ZOE = 'Zoë_Example';
const ITEMS = [
  // Stored URL-encoded: decoded. The first two start with an escape.
  { _id: INIGO, name: '%C3%8D%C3%B1igo of O%C3%B1a', type: 'p', year: 1000, coo: [-3.4, 42.7], wiki: INIGO, score: 3 },
  { _id: MURAD, name: '%C5%9Eehzade Murad', type: 'p', year: 1500, coo: [35.8, 40.6], wiki: MURAD, partOf: 'Ottoman_Empire' },
  { _id: ZOE, name: 'Zo%c3%ab Example', type: 'p', year: 1900, coo: [2.3, 48.8], wiki: ZOE, html: '<img src="https://example.org/a%20b.jpg">' },
  // No escape: not touched.
  { _id: 'Plain_Person', name: 'Plain Person', type: 'p', year: 1200, coo: [10, 50], wiki: 'Plain_Person' },
  { _id: 'Volgograd', name: 'Volgograd', type: 'c', year: 1589, coo: [44.5, 48.7], wiki: 'Volgograd', names: [[1589, 1925, 'Tsaritsyn'], [1925, null, 'Volgograd']] },
  // A percent sign that starts no escape, escapes that are not UTF-8, a control character once decoded: kept.
  { _id: 'Battle_of_100%', name: 'Battle of 100%', type: 'b', year: 1300, coo: [1, 2], wiki: 'Battle_of_100%' },
  { _id: 'Café_Owner', name: 'Caf%E9 Owner', type: 'p', year: 1800, coo: [3, 4], wiki: 'Café_Owner' },
  { _id: 'Two_Lines', name: 'Two%0ALines', type: 'p', year: 1801, coo: [5, 6], wiki: 'Two_Lines' }
];
const DECODED = { [INIGO]: 'Íñigo of Oña', [MURAD]: 'Şehzade Murad', [ZOE]: 'Zoë Example' };
// In the order of the ids (UTF-16 code units), the order of the plan and of the writes.
const CHANGED = [ZOE, INIGO, MURAD];
const byId = id => ITEMS.find(i => i._id === id);
// Decodes to "Ähnlich", which is not "Other Id": refuses the run.
const MISMATCH = { _id: 'Other_Id', name: '%C3%84hnlich', type: 'p', year: 1700, coo: [7, 8], wiki: 'Other_Id' };

const client = () => getDocClient();
const item = async id => (await client().send(new GetCommand({ TableName: MARKERS, Key: { _id: id } }))).Item ?? null;
const put = value => client().send(new PutCommand({ TableName: MARKERS, Item: value }));
const scan = async table => (await client().send(new ScanCommand({ TableName: table }))).Items
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const sorted = list => [...list].sort();

describe('integration: scripts/maintenance/decode-marker-names.js', function () {
  this.timeout(30000);
  let previous;
  let marks;
  let backups;
  let backupDirBefore;

  before(async () => {
    await setupDynamoLocal();
    previous = useSchedulerForTests({
      markDirty: (...resources) => marks.push(...resources),
      markDirtyDeferred: () => {},
      flush: async () => {},
      active: () => true
    });
    backupDirBefore = process.env.EDGE_BACKUP_DIR;
  });

  after(() => {
    useSchedulerForTests(previous);
    if (backupDirBefore === undefined) delete process.env.EDGE_BACKUP_DIR;
    else process.env.EDGE_BACKUP_DIR = backupDirBefore;
    if (backups) fs.rmSync(backups, { recursive: true, force: true });
  });

  beforeEach(async () => {
    marks = [];
    if (backups) fs.rmSync(backups, { recursive: true, force: true });
    backups = fs.mkdtempSync(path.join(os.tmpdir(), 'decode-marker-names-test-'));
    // main() takes the backup directory from the environment, as on the command line.
    process.env.EDGE_BACKUP_DIR = backups;
    for (const table of [MARKERS, REVISIONS]) await clearTable(table);
    await seedTable(MARKERS, ITEMS);
  });

  const lines = () => {
    const out = [];
    return { out, log: line => out.push(String(line)) };
  };
  const thePlan = (options = {}) => plan({ client: client(), rawClient: getDynamoClient(), ...options });
  const run = async () => apply(await thePlan(), { client: client(), log: () => {}, backupRoot: backups });
  /**
   * A client that hands every command to dynalite, except that `onUpdate`
   * answers each UpdateCommand: it gets the number of the update (from 1)
   * and a function that sends it.
   */
  const clientWith = (onUpdate) => {
    const real = client();
    const wrapped = {
      updates: 0,
      send: (command) => {
        if (command.constructor.name !== 'UpdateCommand') return real.send(command);
        wrapped.updates += 1;
        return onUpdate(wrapped.updates, () => real.send(command));
      }
    };
    return wrapped;
  };
  /** The nth update fails as it does when DynamoDB throttles past the SDK's retries. */
  const failingAt = nth => clientWith((n, send) => (n === nth ? Promise.reject(new Error('throttled')) : send()));
  /**
   * The updates `lost(n)` names are written, but their answer is lost: the
   * SDK sends them again, and the second attempt fails its condition.
   */
  const losingAnswers = lost => clientWith(async (n, send) => {
    const out = await send();
    if (lost(n)) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    return out;
  });
  /** main() takes its client from dynamo-client.js: puts another one there for the call. */
  async function withClient(other, fn) {
    const real = globalThis.__TEST_DYNAMO_DOC_CLIENT;
    globalThis.__TEST_DYNAMO_DOC_CLIENT = other;
    try {
      return await fn();
    } finally {
      globalThis.__TEST_DYNAMO_DOC_CLIENT = real;
    }
  }
  /** Stands in for the CloudFront invalidation; records what it was asked for. */
  const invalidation = (ok = true) => {
    const calls = [];
    return { calls, invalidate: async (resources, options) => { calls.push({ resources, ...options }); return ok; } };
  };

  describe('# rules', () => {
    it('decodes a name with percent escapes once, as a whole', () => {
      expect(decodeName('%C3%8D%C3%B1igo of O%C3%B1a')).to.deep.equal({ action: 'decode', decoded: 'Íñigo of Oña' });
      expect(decodeName('Zo%c3%ab Example')).to.deep.equal({ action: 'decode', decoded: 'Zoë Example' });
      expect(decodeName('50%25 of %C3%96l')).to.deep.equal({ action: 'decode', decoded: '50% of Öl' });
      // Once: what an escaped escape stands for is not decoded again.
      expect(decodeName('%2541')).to.deep.equal({ action: 'decode', decoded: '%41' });
    });

    it('leaves a name without an escape alone', () => {
      for (const name of ['Plain Person', 'Battle of 100%', '100% Design', '%', '%4', '%zz', '', undefined, null, 42]) {
        expect(decodeName(name), String(name)).to.deep.equal({ action: 'none' });
      }
    });

    it('keeps a name that is not URL-encoded text or has a control character once decoded', () => {
      for (const name of ['Caf%E9 Owner', '%80', '50% of %C3%96l']) {
        expect(decodeName(name), name).to.deep.include({ action: 'keep' });
        expect(decodeName(name).reason, name).to.include('not URL-encoded text');
      }
      for (const name of ['Two%0ALines', 'Name%00', 'Name%C2%85', 'Tab%09bed']) {
        expect(decodeName(name), name).to.deep.equal({ action: 'keep', reason: 'a control character once decoded' });
      }
    });

    it('the name an _id stands for has spaces for the underscores', () => {
      expect(nameOfId('Íñigo_of_Oña')).to.equal('Íñigo of Oña');
      expect(nameOfId('Athens')).to.equal('Athens');
    });

    it('plans the names that decode to their _id and reports the rest', () => {
      const p = planFor(ITEMS);
      expect(p.scanned).to.equal(ITEMS.length);
      expect(p.changes).to.deep.equal([
        { _id: ZOE, type: 'p', year: 1900, before: 'Zo%c3%ab Example', after: 'Zoë Example' },
        { _id: INIGO, type: 'p', year: 1000, before: '%C3%8D%C3%B1igo of O%C3%B1a', after: 'Íñigo of Oña' },
        { _id: MURAD, type: 'p', year: 1500, before: '%C5%9Eehzade Murad', after: 'Şehzade Murad' }
      ]);
      // The same plan whatever order the scan returned the items in.
      expect(planFor([...ITEMS].reverse()).changes).to.deep.equal(p.changes);
      expect(p.refusals).to.deep.equal([]);
      expect(p.byType).to.deep.equal({ p: 3 });
      expect(p.totalByType).to.deep.equal({ p: 6, c: 1, b: 1 });
      expect(p.leading).to.equal(2);
      expect(p.kept.map(k => k._id)).to.deep.equal(['Café_Owner', 'Two_Lines']);
      expect(p.strayPercent.map(s => s._id)).to.deep.equal(['Battle_of_100%']);
      // For information only: an escape in another text field. _id, wiki and URLs are left out.
      expect(Object.keys(p.otherFields)).to.deep.equal(['html']);
      expect(p.otherFields.html.map(e => e._id)).to.deep.equal([ZOE]);
    });

    it('refuses a name that decodes to something else than its _id, and more names than the limit', () => {
      const p = planFor([...ITEMS, MISMATCH, { ...MISMATCH, _id: 42 }]);
      expect(p.changes.map(c => c._id)).to.deep.equal(CHANGED);
      expect(p.refusals).to.have.length(2);
      expect(p.refusals[0]).to.equal('Other_Id (p): "%C3%84hnlich" decodes to "Ähnlich", which is not its _id with spaces for the underscores');
      expect(p.refusals[1]).to.include('42 (p)');

      expect(planFor(ITEMS, { maxChanges: 3 }).refusals).to.deep.equal([]);
      expect(planFor(ITEMS, { maxChanges: 2 }).refusals).to.deep.equal(['3 names to change, more than the 2 a run changes (MAX_CHANGES)']);
      // The dry run of 2026-12-15 found 7,181; the limit leaves room for a few more, not for another kind of data.
      expect(MAX_CHANGES).to.be.within(7181, 10000);
    });
  });

  describe('# dry run', () => {
    it('plans each change and writes nothing', async () => {
      const before = await scan(MARKERS);
      const p = await thePlan();
      expect(p.scanned).to.equal(ITEMS.length);
      expect(p.refusals).to.deep.equal([]);
      expect(p.changes.map(c => [c._id, c.after])).to.deep.equal(CHANGED.map(id => [id, DECODED[id]]));
      // name is no key of the table or of an index: an update of it is a plain rewrite.
      expect(sorted(p.table.keys)).to.deep.equal(['_id', 'partOf', 'type', 'year']);
      expect(p.pages).to.equal(1);
      expect(await scan(MARKERS)).to.deep.equal(before);
      expect(marks).to.deep.equal([]);

      const { out, log } = lines();
      printPlan(p, { log });
      const text = out.join('\n');
      expect(text).to.include('Names with a percent escape that decode to their _id: 3 to change');
      expect(text).to.include('by type: p=3 of 6 (50.0 %)');
      expect(text).to.include('names that start with an escape (they move the furthest in a list sorted by name): 2');
      expect(text).to.include('Café_Owner (p): "Caf%E9 Owner": not URL-encoded text');
      expect(text).to.include('Two_Lines (p): "Two%0ALines": a control character once decoded');
      expect(text).to.include('Battle_of_100% (b): "Battle of 100%"');
      expect(text).to.include(`${INIGO} (p, 1000): "%C3%8D%C3%B1igo of O%C3%B1a" -> "Íñigo of Oña"`);
      expect(text).to.include('3 names to change, 0 refusals.');
    });

    it('reads every page of the scan', async () => {
      const inputs = [];
      const pages = [
        { Items: [byId(INIGO)], LastEvaluatedKey: { _id: INIGO }, ConsumedCapacity: { CapacityUnits: 2 } },
        { Items: [byId(MURAD)], LastEvaluatedKey: { _id: MURAD }, ConsumedCapacity: { CapacityUnits: 1.5 } },
        { Items: [], ConsumedCapacity: { CapacityUnits: 0.5 } }
      ];
      const paged = { send: async (command) => { inputs.push(command.input); return pages[inputs.length - 1]; } };
      const result = await scanMarkers(paged);
      expect(result.items.map(i => i._id)).to.deep.equal([INIGO, MURAD]);
      expect(result).to.include({ pages: 3, consumed: 4 });
      expect(inputs.map(input => input.ExclusiveStartKey)).to.deep.equal([undefined, { _id: INIGO }, { _id: MURAD }]);
      inputs.forEach(input => expect(input.TableName).to.equal(MARKERS));
      // The plan is of all pages.
      let sent = 0;
      const p = await thePlan({ client: { send: async () => pages[sent++] } });
      expect(p).to.include({ scanned: 2, pages: 3, consumed: 4 });
      expect(p.changes.map(c => c._id)).to.deep.equal([INIGO, MURAD]);
    });

    it('lists the first 20 changes, or every change with --all', () => {
      const two = i => String(i).padStart(2, '0');
      const many = Array.from({ length: 25 }, (_, i) => ({ _id: `Ö_${two(i)}`, name: `%C3%96 ${two(i)}`, type: 'p', year: i }));
      const first = lines();
      printPlan(planFor(many), { log: first.log });
      expect(first.out.join('\n')).to.include('The first 20 changes:').and.include('Ö_19 (p, 19)').and.not.include('Ö_20 (p, 20)');
      const all = lines();
      printPlan(planFor(many), { all: true, log: all.log });
      expect(all.out.join('\n')).to.include('Every change:').and.include('Ö_24 (p, 24)');
    });

    it('main without --apply prints the plan, writes nothing and invalidates nothing', async () => {
      const before = await scan(MARKERS);
      const { out, log } = lines();
      const { calls, invalidate } = invalidation();
      expect(await main([], log, { invalidate })).to.equal(true);
      expect(out.join('\n')).to.include('3 names to change, 0 refusals.').and.include('DRY RUN: nothing written.');
      expect(await scan(MARKERS)).to.deep.equal(before);
      expect(fs.readdirSync(backups)).to.deep.equal([]);
      expect(calls).to.deep.equal([]);
    });

    it('main rejects an argument it does not know', async () => {
      for (const [argv, message] of [[['--bogus'], 'unknown argument --bogus'], [['--restore'], '--restore needs a backup file'], [['--restore', '--apply'], '--restore needs a backup file']]) {
        let error = null;
        await main(argv, () => {}, { invalidate: async () => true }).catch((e) => { error = e; });
        expect(error?.message, argv.join(' ')).to.equal(message);
      }
    });
  });

  describe('# apply', () => {
    it('backs up, sets the name only, and creates no revisions', async () => {
      const p = await thePlan();
      const { out, log } = lines();
      const result = await apply(p, { client: client(), log, backupRoot: backups });
      expect(result.error).to.equal(null);
      expect(result.written).to.equal(3);
      expect(result.already).to.deep.equal([]);
      expect(result.skipped).to.deep.equal([]);
      expect(out.join('\n')).to.include('3 names written, 0 had the decoded name already, 0 skipped.');

      for (const id of CHANGED) expect(await item(id), id).to.deep.equal({ ...byId(id), name: DECODED[id] });
      for (const { _id } of ITEMS.filter(i => !CHANGED.includes(i._id))) expect(await item(_id), _id).to.deep.equal(byId(_id));
      expect(await scan(MARKERS)).to.have.length(ITEMS.length);
      expect(await scan(REVISIONS)).to.deep.equal([]);
      // Not through the model: nothing is marked, main() invalidates itself.
      expect(marks).to.deep.equal([]);

      expect(path.dirname(result.backup)).to.equal(fs.realpathSync(backups));
      expect(path.basename(result.backup)).to.match(new RegExp(`^\\d{8}T\\d{6}Z-${BACKUP_KIND}\\.json$`));
      expect((fs.statSync(result.backup).mode & 0o777).toString(8)).to.equal('600');
      const backup = JSON.parse(fs.readFileSync(result.backup, 'utf8'));
      expect(backup.kind).to.equal(BACKUP_KIND);
      expect(backup.table).to.equal(MARKERS);
      expect(backup.items).to.deep.equal(CHANGED.map(id => ({ _id: id, name: byId(id).name, decoded: DECODED[id] })));
    });

    it('a second run finds nothing to change', async () => {
      await run();
      const p = await thePlan();
      expect(p.changes).to.deep.equal([]);
      expect(p.refusals).to.deep.equal([]);
      const { out, log } = lines();
      expect(await apply(p, { client: client(), log, backupRoot: backups })).to.deep.equal({ written: 0, already: [], skipped: [], backup: null, error: null });
      expect(out).to.deep.equal(['Nothing to change.']);
      expect(fs.readdirSync(backups)).to.have.length(1);
    });

    it('skips a marker that was edited or deleted since the plan', async () => {
      const p = await thePlan();
      await put({ ...byId(INIGO), name: 'Íñigo of Oña, abbot' });
      await client().send(new DeleteCommand({ TableName: MARKERS, Key: { _id: MURAD } }));
      const { out, log } = lines();
      const result = await apply(p, { client: client(), log, backupRoot: backups });
      expect(result.error).to.equal(null);
      expect(result.written).to.equal(1);
      expect(result.already).to.deep.equal([]);
      expect(result.skipped).to.deep.equal([INIGO, MURAD]);
      expect(out.join('\n')).to.include(`skipped ${INIGO}: its name changed since it was read`).and.include('1 names written, 0 had the decoded name already, 2 skipped.');
      expect((await item(INIGO)).name).to.equal('Íñigo of Oña, abbot');
      // The update does not bring a deleted marker back.
      expect(await item(MURAD)).to.equal(null);
      expect((await item(ZOE)).name).to.equal('Zoë Example');
    });

    it('a write whose answer was lost is reported as written already, not as skipped', async () => {
      const p = await thePlan();
      const { out, log } = lines();
      const result = await apply(p, { client: losingAnswers(n => n === 1), log, backupRoot: backups });
      expect(result.error).to.equal(null);
      expect(result.written).to.equal(2);
      expect(result.already).to.deep.equal([ZOE]);
      expect(result.skipped).to.deep.equal([]);
      expect(out.join('\n')).to.include(`already ${ZOE}: it has the decoded name`).and.include('2 names written, 1 had the decoded name already, 0 skipped.');
      for (const id of CHANGED) expect(await item(id), id).to.deep.equal({ ...byId(id), name: DECODED[id] });
    });

    it('stops at an error and says what was written', async () => {
      const p = await thePlan();
      const failing = failingAt(2);
      const { out, log } = lines();
      const result = await apply(p, { client: failing, log, backupRoot: backups });
      expect(result.error.message).to.equal('throttled');
      expect(result.written).to.equal(1);
      expect(out.join('\n')).to.include('Stopped: 1 names written, 0 had the decoded name already, 0 skipped, 2 not done.');
      expect(fs.existsSync(result.backup)).to.equal(true);
      // The first of the plan is written, the second failed, the third was not tried.
      expect((await item(ZOE)).name).to.equal('Zoë Example');
      expect((await item(INIGO)).name).to.equal(byId(INIGO).name);
      expect((await item(MURAD)).name).to.equal(byId(MURAD).name);
      expect(failing.updates).to.equal(2);

      // Run again: the rest is written, and the backup of the first run restores all three.
      // (A second later: a backup file is never overwritten, so a run in the same second writes nothing.)
      const sameSecond = await apply(await thePlan(), { client: client(), log: () => {}, backupRoot: backups, now: new Date(path.basename(result.backup).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z.*$/, '$1-$2-$3T$4:$5:$6Z')) });
      expect(sameSecond.error.message).to.include('No backup, nothing written');
      expect(sameSecond.written).to.equal(0);
      const again = await apply(await thePlan(), { client: client(), log: () => {}, backupRoot: backups, now: new Date(Date.now() + 5000) });
      expect(again.error).to.equal(null);
      expect(again.written).to.equal(2);
      expect(JSON.parse(fs.readFileSync(again.backup, 'utf8')).items.map(i => i._id)).to.deep.equal([INIGO, MURAD]);
      expect((await restore(result.backup, { apply: true, client: client(), log: () => {} })).written).to.equal(3);
      for (const id of CHANGED) expect(await item(id), id).to.deep.equal(byId(id));
    });

    it('writes nothing when the backup directory is in a work tree and not gitignored', async function () {
      // This checkout's docs/: tracked, so never ignored.
      const docs = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../docs');
      if (spawnSync('git', ['-C', docs, 'rev-parse', '--is-inside-work-tree']).status !== 0) this.skip();
      const listing = fs.readdirSync(docs);
      const before = await scan(MARKERS);
      const result = await apply(await thePlan(), { client: client(), log: () => {}, backupRoot: docs });
      expect(result.written).to.equal(0);
      expect(result.error.message).to.include('No backup, nothing written').and.include('is in a git work tree and not gitignored');
      expect(fs.readdirSync(docs)).to.deep.equal(listing);
      expect(await scan(MARKERS)).to.deep.equal(before);
    });

    it('main --apply writes, then invalidates the marker lists and the metadata that embeds markers', async () => {
      const { out, log } = lines();
      const { calls, invalidate } = invalidation();
      expect(await main(['--apply', '--distribution-id', 'ETESTDIST'], log, { invalidate })).to.equal(true);
      expect(calls).to.deep.equal([{ resources: ['markers', 'metadata'], distributionId: 'ETESTDIST' }]);
      for (const id of CHANGED) expect((await item(id)).name, id).to.equal(DECODED[id]);
      const [file] = fs.readdirSync(backups);
      expect(out.join('\n')).to.include(`Restore with: --restore ${path.join(fs.realpathSync(backups), file)}`);

      // Nothing left to change: no second backup, no invalidation.
      expect(await main(['--apply'], () => {}, { invalidate })).to.equal(true);
      expect(calls).to.have.length(1);
      expect(fs.readdirSync(backups)).to.have.length(1);
    });

    it('main --apply fails when the invalidation fails; the names stay written', async () => {
      const { invalidate } = invalidation(false);
      expect(await main(['--apply'], () => {}, { invalidate })).to.equal(false);
      for (const id of CHANGED) expect((await item(id)).name, id).to.equal(DECODED[id]);
    });

    it('main --apply that stops in the middle still invalidates what it wrote, and fails', async () => {
      const { calls, invalidate } = invalidation();
      const errors = lines();
      expect(await withClient(failingAt(2), () => main(['--apply'], () => {}, { invalidate, error: errors.log }))).to.equal(false);
      expect(errors.out).to.deep.equal(['throttled']);
      expect(calls.map(c => c.resources)).to.deep.equal([['markers', 'metadata']]);
      expect((await item(ZOE)).name).to.equal('Zoë Example');
      expect((await item(INIGO)).name).to.equal(byId(INIGO).name);
    });

    it('main --apply invalidates when the first write fails: it may have reached the table', async () => {
      // The update is written, then every answer is lost and the SDK gives up with a timeout.
      const timingOut = clientWith(async (n, send) => {
        await send();
        throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      });
      const { calls, invalidate } = invalidation();
      const { out, log } = lines();
      expect(await withClient(timingOut, () => main(['--apply'], log, { invalidate, error: () => {} }))).to.equal(false);
      expect(out.join('\n')).to.include('Stopped: 0 names written, 0 had the decoded name already, 0 skipped, 3 not done.');
      expect((await item(ZOE)).name).to.equal('Zoë Example');
      expect(calls).to.have.length(1);
    });

    it('main --apply invalidates when every answer was lost', async () => {
      const { calls, invalidate } = invalidation();
      const { out, log } = lines();
      expect(await withClient(losingAnswers(() => true), () => main(['--apply'], log, { invalidate }))).to.equal(true);
      expect(out.join('\n')).to.include('0 names written, 3 had the decoded name already, 0 skipped.');
      expect(calls).to.have.length(1);
      for (const id of CHANGED) expect((await item(id)).name, id).to.equal(DECODED[id]);
    });
  });

  describe('# refusals: nothing is written', () => {
    async function expectRefused(p, message) {
      const before = await scan(MARKERS);
      expect(p.refusals.join('\n')).to.include(message);
      const result = await apply(p, { client: client(), log: () => {}, backupRoot: backups });
      expect(result.written).to.equal(0);
      expect(result.error.message).to.include('Refusing to write anything');
      expect(fs.readdirSync(backups)).to.deep.equal([]);
      expect(await scan(MARKERS)).to.deep.equal(before);
    }

    it('a name that decodes to something else than its _id', async () => {
      await put(MISMATCH);
      await expectRefused(await thePlan(), 'Other_Id (p): "%C3%84hnlich" decodes to "Ähnlich"');

      const { out, log } = lines();
      const { calls, invalidate } = invalidation();
      expect(await main([], log, { invalidate })).to.equal(false);
      expect(out.join('\n')).to.include('REFUSED: Other_Id (p)').and.include('Resolve the refusals first.');
      const before = await scan(MARKERS);
      const errors = lines();
      expect(await main(['--apply'], () => {}, { invalidate, error: errors.log })).to.equal(false);
      expect(errors.out).to.deep.equal(['Refusing to write anything: 1 refusals']);
      expect(await scan(MARKERS)).to.deep.equal(before);
      expect(fs.readdirSync(backups)).to.deep.equal([]);
      expect(calls).to.deep.equal([]);
    });

    it('more names than a run changes', async () => {
      await expectRefused(await thePlan({ maxChanges: 2 }), '3 names to change, more than the 2 a run changes');
    });

    it('a table where name is a key attribute', async () => {
      const rawClient = { send: async () => ({ Table: { KeySchema: [{ AttributeName: '_id' }], GlobalSecondaryIndexes: [{ KeySchema: [{ AttributeName: 'name' }] }] } }) };
      await expectRefused(await thePlan({ rawClient }), 'name is a key attribute of the table or of an index');
    });
  });

  describe('# restore', () => {
    it('sets the backed-up names again, and only with apply', async () => {
      const before = await scan(MARKERS);
      const { backup } = await run();
      const after_ = await scan(MARKERS);

      const dry = lines();
      expect(await restore(backup, { client: client(), log: dry.log })).to.deep.equal({ restorable: 3, written: 0, asInBackup: 0, changed: [], error: null });
      expect(dry.out).to.deep.equal(['3 names to restore, 0 as in the backup, 0 left as they are.']);
      expect(await scan(MARKERS)).to.deep.equal(after_);

      const { out, log } = lines();
      expect(await restore(backup, { apply: true, client: client(), log })).to.deep.equal({ restorable: 3, written: 3, asInBackup: 0, changed: [], error: null });
      expect(out).to.deep.equal(['3 names restored, 0 as in the backup, 0 left as they are.']);
      expect(await scan(MARKERS)).to.deep.equal(before);

      // Again: nothing left to restore.
      expect(await restore(backup, { apply: true, client: client(), log: () => {} })).to.deep.equal({ restorable: 0, written: 0, asInBackup: 3, changed: [], error: null });
      expect(await scan(MARKERS)).to.deep.equal(before);
    });

    it('leaves a marker that was edited or deleted after the run', async () => {
      const { backup } = await run();
      await put({ ...byId(INIGO), name: 'Íñigo of Oña, abbot' });
      await client().send(new DeleteCommand({ TableName: MARKERS, Key: { _id: MURAD } }));
      const { out, log } = lines();
      expect(await restore(backup, { apply: true, client: client(), log })).to.deep.equal({ restorable: 1, written: 1, asInBackup: 0, changed: [INIGO, MURAD], error: null });
      expect(out.join('\n')).to.include(`left    ${INIGO}: its name is "Íñigo of Oña, abbot" now`).and.include(`left    ${MURAD}: missing`);
      expect((await item(INIGO)).name).to.equal('Íñigo of Oña, abbot');
      expect(await item(MURAD)).to.equal(null);
      expect((await item(ZOE)).name).to.equal(byId(ZOE).name);
    });

    it('refuses a file that is not a backup of this script, or whose entries are not its changes', async () => {
      await run();
      const before = await scan(MARKERS);
      const entry = { _id: INIGO, name: byId(INIGO).name, decoded: DECODED[INIGO] };
      const backupOf = (items, more = {}) => ({ kind: BACKUP_KIND, table: MARKERS, items, ...more });
      const other = path.join(backups, 'other.json');
      const cases = [
        ['not json', 'is not a decode-marker-names backup'],
        [{ kind: 'third-party-tokens', table: MARKERS, items: [] }, 'is not a decode-marker-names backup'],
        [{ kind: BACKUP_KIND, table: MARKERS }, 'is not a decode-marker-names backup'],
        // Made with another DYNAMODB_TABLE_PREFIX.
        [backupOf([entry], { table: 'other-markers' }), 'is a backup of the table "other-markers", not of chronas-markers'],
        [{ kind: BACKUP_KIND, items: [entry] }, 'is a backup of the table undefined'],
        // A name that is not the encoded form of the decoded one: restore would write it.
        [backupOf([{ ...entry, name: 'anything' }]), `the entry for "${INIGO}" is not a change of this script`],
        [backupOf([{ ...entry, name: '%C3%84hnlich' }]), `the entry for "${INIGO}" is not a change of this script`],
        // The names of one marker under the id of another.
        [backupOf([{ ...entry, _id: 'Plain_Person' }]), 'the entry for "Plain_Person" is not a change of this script'],
        [backupOf([entry, { _id: MURAD, name: byId(MURAD).name }]), `the entry for "${MURAD}" is not a change of this script`],
        [backupOf([entry, null]), 'the entry for undefined is not a change of this script']
      ];
      for (const [content, message] of cases) {
        fs.writeFileSync(other, typeof content === 'string' ? content : JSON.stringify(content));
        let error = null;
        await restore(other, { apply: true, client: client(), log: () => {} }).catch((e) => { error = e; });
        expect(error?.message, JSON.stringify(content)).to.include(message);
        expect(await scan(MARKERS), JSON.stringify(content)).to.deep.equal(before);
      }
      // The same entry alone is taken.
      fs.writeFileSync(other, JSON.stringify(backupOf([entry])));
      expect((await restore(other, { apply: true, client: client(), log: () => {} })).written).to.equal(1);
      expect((await item(INIGO)).name).to.equal(byId(INIGO).name);
    });

    it('a restore that stops in the middle says what it wrote; main still invalidates, and fails', async () => {
      const { backup } = await run();
      const { out, log } = lines();
      const stopped = await restore(backup, { apply: true, client: failingAt(2), log });
      expect(stopped.error.message).to.equal('throttled');
      expect(stopped.written).to.equal(1);
      expect(out).to.deep.equal(['Stopped: 1 names restored, 0 as in the backup, 0 left as they are, 2 not done.']);
      expect((await item(ZOE)).name).to.equal(byId(ZOE).name);
      expect((await item(INIGO)).name).to.equal(DECODED[INIGO]);

      const { calls, invalidate } = invalidation();
      const errors = lines();
      expect(await withClient(failingAt(2), () => main(['--restore', backup, '--apply'], () => {}, { invalidate, error: errors.log }))).to.equal(false);
      expect(errors.out).to.deep.equal(['throttled']);
      expect(calls.map(c => c.resources)).to.deep.equal([['markers', 'metadata']]);
      expect((await item(INIGO)).name).to.equal(byId(INIGO).name);
      expect((await item(MURAD)).name).to.equal(DECODED[MURAD]);

      // Run again: the rest is restored.
      expect(await main(['--restore', backup, '--apply'], () => {}, { invalidate })).to.equal(true);
      for (const id of CHANGED) expect(await item(id), id).to.deep.equal(byId(id));
      expect(calls).to.have.length(2);

      // A restore whose first write fails invalidates too: the write may have reached the table.
      const second = await apply(await thePlan(), { client: client(), log: () => {}, backupRoot: backups, now: new Date(Date.now() + 5000) });
      expect(await withClient(failingAt(1), () => main(['--restore', second.backup, '--apply'], () => {}, { invalidate, error: () => {} }))).to.equal(false);
      expect(calls).to.have.length(3);
      // A dry restore never invalidates.
      expect(await main(['--restore', second.backup], () => {}, { invalidate })).to.equal(true);
      expect(calls).to.have.length(3);
    });

    it('a restore whose answer was lost counts as restored', async () => {
      const { backup } = await run();
      const result = await restore(backup, { apply: true, client: losingAnswers(n => n === 1), log: () => {} });
      expect(result).to.deep.equal({ restorable: 3, written: 3, asInBackup: 0, changed: [], error: null });
      for (const id of CHANGED) expect(await item(id), id).to.deep.equal(byId(id));
    });

    it('main --restore reports, and invalidates only after --apply wrote', async () => {
      const before = await scan(MARKERS);
      const { backup } = await run();
      const { calls, invalidate } = invalidation();
      const { out, log } = lines();
      expect(await main(['--restore', backup], log, { invalidate })).to.equal(true);
      expect(out.join('\n')).to.include('3 names to restore').and.include('DRY RUN: nothing written.');
      expect(calls).to.deep.equal([]);
      expect((await item(INIGO)).name).to.equal('Íñigo of Oña');

      expect(await main(['--restore', backup, '--apply'], () => {}, { invalidate })).to.equal(true);
      expect(calls.map(c => c.resources)).to.deep.equal([['markers', 'metadata']]);
      expect(await scan(MARKERS)).to.deep.equal(before);

      // Restored already: nothing written, nothing invalidated.
      expect(await main(['--restore', backup, '--apply'], () => {}, { invalidate })).to.equal(true);
      expect(calls).to.have.length(1);
    });
  });
});
