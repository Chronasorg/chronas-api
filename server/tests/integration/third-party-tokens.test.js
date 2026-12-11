import { describe, it, before, after, beforeEach } from 'mocha';
import { expect } from 'chai';
import { GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { setupDynamoLocal, seedTable, clearTable } from '../helpers/dynamodb-local.js';
import { getDocClient } from '../../models/dynamo/dynamo-client.js';
import { metadataCache } from '../../models/dynamo/metadata.dynamo.js';
import { useSchedulerForTests } from '../../helpers/edge-invalidation.js';
import {
  POSTER_IDS, TOKEN_ID_SHA256, BACKUP_KIND, apply, hasEmbedlyPoster, hasTokenId, mask, plan, printPlan, restore, sha256, youtubeVideoId
} from '../../../scripts/maintenance/third-party-tokens.js';

/**
 * scripts/maintenance/third-party-tokens.js against dynalite, with fake items
 * and fake keys: the dry run plans and writes nothing, --apply backs up and
 * writes through MetadataDynamo, and the run refuses linked, referenced and
 * unreviewed items before anything is written.
 */

const METADATA = 'chronas-metadata';
const LINKS = 'chronas-links';
const REVISIONS = 'chronas-revisions';

const KEY_A = 'fakeembedlykey00000000000000aaaa';
const KEY_B = 'fakeembedlykey00000000000000bbbb';
const SIGNATURE = 'fakesignature000000000000000cccc';
const AFFILIATE = 'fakeaffiliatekey000000000000dddd';
const SECRETS = [KEY_A, KEY_B, SIGNATURE, AFFILIATE];

const embedly = (image, key) => `https://i.embed.ly/1/image?url=${encodeURIComponent(image)}&key=${key}`;
const WATCH = 'https://www.youtube.com/watch?v=Abc_def-123';
const ATTRIBUTION = 'http://www.youtube.com/attribution_link?a=xYz12345678&u=%2Fwatch%3Fv%3DQwe_rty-456%26feature%3Dshare';
const SHORT = 'https://youtu.be/Zxc_vbn-789';
const PLAYLIST = 'https://www.youtube.com/playlist?list=PLfake0000000000';
const FACEBOOK = `https://scontent-xx1-1.xx.fbcdn.net/v/t1.0-9/1_2_3_n.jpg?oh=${SIGNATURE}&amp;oe=5A000001`;
const VIGLINK = `http://redirect.viglink.com/?format=go&key=${AFFILIATE}&out=http%3A%2F%2Fexample.org%2Fa.jpg`;
const OLD_FACEBOOK = 'http://sphotos-a.xx.fbcdn.net/hphotos-ash4/1_2_3_o.jpg'; // no signature: kept

const video = (_id, key, extra = {}) => ({
  _id, type: 'i', subtype: 'v', year: 1900, score: 0,
  data: { title: `video ${_id.length}`, start: 1900, poster: embedly('https://i.ytimg.com/vi/x/hqdefault.jpg', key), ...extra }
});
const media = (_id, subtype) => ({ _id, type: 'i', subtype, year: 1500, data: { title: 'a photo', source: 'https://example.org/source' } });

const ITEMS = [
  video(WATCH, KEY_A),
  video(ATTRIBUTION, KEY_B),
  video(SHORT, KEY_A, { start: null }),
  video(PLAYLIST, KEY_B),
  media(FACEBOOK, 'artefacts'),
  media(VIGLINK, 'misc'),
  media(OLD_FACEBOOK, 'battles'),
  { _id: 'https://www.youtube.com/watch?v=Kept_poster', type: 'i', subtype: 'v', data: { title: 'kept', poster: 'https://i.ytimg.com/vi/Kept_poster/hqdefault.jpg' } },
  { _id: 'e_Some_War', type: 'e', subtype: 'ew', year: 1500, data: { title: 'Some War', poster: embedly('https://example.org/war.jpg', KEY_A) } },
  { _id: 'e_Other_War', type: 'e', subtype: 'ew', year: 1600, data: { title: 'Other War', content: ['https://example.org/x.jpg'] } }
];
const REVIEWED = { posterIds: [WATCH, ATTRIBUTION, SHORT, PLAYLIST], tokenIdSha256: [FACEBOOK, VIGLINK].map(sha256) };

const client = () => getDocClient();
const item = async id => (await client().send(new GetCommand({ TableName: METADATA, Key: { _id: id } }))).Item ?? null;
const scan = async table => (await client().send(new ScanCommand({ TableName: table }))).Items
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

describe('integration: scripts/maintenance/third-party-tokens.js', function () {
  this.timeout(30000);
  let previous;
  let marks;
  let backups;

  before(async () => {
    await setupDynamoLocal();
    previous = useSchedulerForTests({
      markDirty: (...resources) => marks.push(...resources),
      markDirtyDeferred: () => {},
      flush: async () => {},
      active: () => true
    });
  });

  after(() => {
    useSchedulerForTests(previous);
    if (backups) fs.rmSync(backups, { recursive: true, force: true });
  });

  beforeEach(async () => {
    marks = [];
    if (backups) fs.rmSync(backups, { recursive: true, force: true });
    backups = fs.mkdtempSync(path.join(os.tmpdir(), 'third-party-tokens-test-'));
    for (const table of [METADATA, LINKS, REVISIONS]) await clearTable(table);
    await seedTable(METADATA, ITEMS);
    await seedTable(LINKS, [{ entityRef: '1:e_Other_War', markers: [['Some_Battle', 'a']], metadata: [] }]);
  });

  const lines = () => {
    const out = [];
    return { out, log: line => out.push(String(line)) };
  };
  const expectNoSecret = (text) => {
    for (const secret of SECRETS) expect(text.includes(secret), 'a key was printed').to.equal(false);
  };

  describe('# rules', () => {
    it('derives the video from watch?v=, attribution_link and youtu.be, not from a playlist', () => {
      expect(youtubeVideoId(WATCH)).to.equal('Abc_def-123');
      expect(youtubeVideoId(ATTRIBUTION)).to.equal('Qwe_rty-456');
      expect(youtubeVideoId(SHORT)).to.equal('Zxc_vbn-789');
      expect(youtubeVideoId('http://m.youtube.com/watch?v=lFmVhJBzqkw&desktop_uri=%2Fwatch%3Fv%3DlFmVhJBzqkw')).to.equal('lFmVhJBzqkw');
      expect(youtubeVideoId(PLAYLIST)).to.equal(null);
      expect(youtubeVideoId('http://www.youtube.com/attribution_link?a=x&u=%2Fplaylist%3Flist%3DPL1')).to.equal(null);
      expect(youtubeVideoId('https://www.youtube.com/watch?v=too-short')).to.equal(null);
      expect(youtubeVideoId('https://example.org/watch?v=Abc_def-123')).to.equal(null);
      expect(youtubeVideoId('not a url')).to.equal(null);
    });

    it('matches Embedly posters and signed or affiliate ids on media items only', () => {
      expect(ITEMS.filter(hasEmbedlyPoster).map(i => i._id)).to.deep.equal([WATCH, ATTRIBUTION, SHORT, PLAYLIST]);
      expect(ITEMS.filter(hasTokenId).map(i => i._id)).to.deep.equal([FACEBOOK, VIGLINK]);
    });

    it('cuts credential values after 4 characters and leaves the rest', () => {
      expect(mask(FACEBOOK)).to.equal('https://scontent-xx1-1.xx.fbcdn.net/v/t1.0-9/1_2_3_n.jpg?oh=fake…&amp;oe=5A00…');
      expect(mask(VIGLINK)).to.equal('http://redirect.viglink.com/?format=go&key=fake…&out=http%3A%2F%2Fexample.org%2Fa.jpg');
      expect(mask(WATCH)).to.equal(WATCH);
    });

    it('the reviewed production lists: 12 video ids without a credential, 14 digests', () => {
      expect(new Set(POSTER_IDS).size).to.equal(12);
      for (const id of POSTER_IDS) {
        expect(new URL(id).hostname, id).to.match(/(^|\.)youtube\.com$/);
        expect(mask(id), id).to.equal(id);
      }
      expect(POSTER_IDS.map(youtubeVideoId).filter(Boolean)).to.deep.equal(['lFmVhJBzqkw', '2Dm0sdVQGiE', 'WIo3vHmWjI8', 'wk-VLOIa5VQ', '0TNt4CA9YMw', 'QpxN2VXPMLc']);
      expect(new Set(TOKEN_ID_SHA256).size).to.equal(14);
      TOKEN_ID_SHA256.forEach(digest => expect(digest).to.match(/^[0-9a-f]{64}$/));
    });
  });

  describe('# dry run', () => {
    it('plans each change and writes nothing', async () => {
      const before = await scan(METADATA);
      const p = await plan({ ...REVIEWED, client: client() });
      expect(p.scanned).to.equal(ITEMS.length);
      expect(p.refusals).to.deep.equal([]);
      expect(p.posters.map(c => [c.id, c.poster])).to.deep.equal([
        [WATCH, 'https://i.ytimg.com/vi/Abc_def-123/hqdefault.jpg'],
        [ATTRIBUTION, 'https://i.ytimg.com/vi/Qwe_rty-456/hqdefault.jpg'],
        [SHORT, 'https://i.ytimg.com/vi/Zxc_vbn-789/hqdefault.jpg'],
        [PLAYLIST, null]
      ]);
      expect(p.deletes.map(d => [d.id, d.linked, d.references]).sort()).to.deep.equal([[FACEBOOK, false, []], [VIGLINK, false, []]].sort());
      expect(await scan(METADATA)).to.deep.equal(before);
      expect(marks).to.deep.equal([]);

      const { out, log } = lines();
      printPlan(p, log);
      const text = out.join('\n');
      expectNoSecret(text);
      expect(text).to.include('key=fake…').and.include('oh=fake…');
      expect(text).to.include('3 posters set (videos: Abc_def-123, Qwe_rty-456, Zxc_vbn-789), 1 removed, 2 items deleted, 0 refusals.');
    });
  });

  describe('# apply', () => {
    it('backs up, writes through the model, and creates no revisions', async () => {
      metadataCache.set('init:ruler:', { cached: true });
      const p = await plan({ ...REVIEWED, client: client() });
      const { out, log } = lines();
      const result = await apply(p, { client: client(), log, backupRoot: backups });
      expect(result.error).to.equal(null);
      expect(result.written).to.equal(6);
      expectNoSecret(out.join('\n'));

      expect((await item(WATCH)).data).to.deep.equal({ title: `video ${WATCH.length}`, start: 1900, poster: 'https://i.ytimg.com/vi/Abc_def-123/hqdefault.jpg' });
      expect((await item(SHORT)).data).to.deep.equal({ title: `video ${SHORT.length}`, start: null, poster: 'https://i.ytimg.com/vi/Zxc_vbn-789/hqdefault.jpg' });
      expect((await item(PLAYLIST)).data).to.deep.equal({ title: `video ${PLAYLIST.length}`, start: 1900 });
      expect(await item(PLAYLIST)).to.include({ type: 'i', subtype: 'v', year: 1900, score: 0 });
      expect(await item(FACEBOOK)).to.equal(null);
      expect(await item(VIGLINK)).to.equal(null);
      // Not matched: an unsigned CDN URL, a poster elsewhere, and a non-media item.
      for (const id of [OLD_FACEBOOK, 'https://www.youtube.com/watch?v=Kept_poster', 'e_Some_War', 'e_Other_War']) {
        expect(await item(id), id).to.deep.equal(ITEMS.find(i => i._id === id));
      }
      expect(await scan(REVISIONS)).to.deep.equal([]);
      // As for the API's writes: the cache is cleared and /v1/metadata* marked per write.
      expect(metadataCache.get('init:ruler:')).to.equal(undefined);
      expect(marks).to.deep.equal(Array(6).fill('metadata'));

      expect(path.dirname(result.backup)).to.equal(fs.realpathSync(backups));
      expect(path.basename(result.backup)).to.match(new RegExp(`^\\d{8}T\\d{6}Z-${BACKUP_KIND}\\.json$`));
      expect((fs.statSync(result.backup).mode & 0o777).toString(8)).to.equal('600');
      const backup = JSON.parse(fs.readFileSync(result.backup, 'utf8'));
      expect(backup.kind).to.equal(BACKUP_KIND);
      expect(backup.items.map(i => i._id).sort()).to.deep.equal([WATCH, ATTRIBUTION, SHORT, PLAYLIST, FACEBOOK, VIGLINK].sort());
      expect(backup.items.find(i => i._id === WATCH)).to.deep.equal(ITEMS[0]);
    });

    it('a second run finds nothing to change', async () => {
      await apply(await plan({ ...REVIEWED, client: client() }), { client: client(), log: () => {}, backupRoot: backups });
      const p = await plan({ ...REVIEWED, client: client() });
      expect(p.posters).to.deep.equal([]);
      expect(p.deletes).to.deep.equal([]);
      expect(p.refusals).to.deep.equal([]);
      expect(p.notes.join('\n')).to.include('2 of the 2 token ids not found: deleted already');
      const { out, log } = lines();
      expect(await apply(p, { client: client(), log, backupRoot: backups })).to.deep.equal({ written: 0, backup: null, error: null });
      expect(out).to.deep.equal(['Nothing to change.']);
      expect(fs.readdirSync(backups)).to.have.length(1);
    });

    it('restore puts the backed-up items back', async () => {
      const before = await scan(METADATA);
      const { backup } = await apply(await plan({ ...REVIEWED, client: client() }), { client: client(), log: () => {}, backupRoot: backups });
      const dry = await restore(backup, { client: client(), log: () => {} });
      expect(dry.written).to.equal(0);
      const { out, log } = lines();
      expect((await restore(backup, { apply: true, client: client(), log })).written).to.equal(6);
      expectNoSecret(out.join('\n'));
      expect(await scan(METADATA)).to.deep.equal(before);
    });

    it('writes nothing when the backup directory is in a work tree and not gitignored', async function () {
      // This checkout's docs/: tracked, so never ignored.
      const docs = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../docs');
      if (spawnSync('git', ['-C', docs, 'rev-parse', '--is-inside-work-tree']).status !== 0) this.skip();
      const listing = fs.readdirSync(docs);
      const before = await scan(METADATA);
      const result = await apply(await plan({ ...REVIEWED, client: client() }), { client: client(), log: () => {}, backupRoot: docs });
      expect(result.written).to.equal(0);
      expect(result.error.message).to.include('is in a git work tree and not gitignored');
      expect(fs.readdirSync(docs)).to.deep.equal(listing);
      expect(await scan(METADATA)).to.deep.equal(before);
      expect(marks).to.deep.equal([]);
    });
  });

  describe('# refusals: nothing is written', () => {
    async function expectRefused(reviewed, message) {
      const before = await scan(METADATA);
      const p = await plan({ ...reviewed, client: client() });
      expect(p.refusals.join('\n')).to.include(message);
      expectNoSecret(p.refusals.join('\n'));
      const result = await apply(p, { client: client(), log: () => {}, backupRoot: backups });
      expect(result.written).to.equal(0);
      expect(result.error.message).to.include('Refusing to write anything');
      expect(fs.readdirSync(backups)).to.deep.equal([]);
      expect(await scan(METADATA)).to.deep.equal(before);
      expect(marks).to.deep.equal([]);
    }

    it('a token item with a link', async () => {
      await seedTable(LINKS, [{ entityRef: `1:${VIGLINK}`, markers: [['Some_Battle', 'e']], metadata: [] }]);
      await expectRefused(REVIEWED, 'linked, chronas-links has 1:<id>');
    });

    it('a token item another item mentions, also URL-encoded', async () => {
      await client().send(new PutCommand({ TableName: METADATA, Item: { ...ITEMS[9], data: { ...ITEMS[9].data, content: [FACEBOOK.replace(/&amp;/g, '&')] } } }));
      await expectRefused(REVIEWED, 'referenced by e_Other_War');
      await client().send(new PutCommand({ TableName: METADATA, Item: { ...ITEMS[9], data: { ...ITEMS[9].data, link: encodeURIComponent(VIGLINK) } } }));
      await expectRefused(REVIEWED, 'referenced by e_Other_War');
    });

    it('an item that matches a rule but was not reviewed', async () => {
      await expectRefused({ ...REVIEWED, posterIds: [WATCH, ATTRIBUTION, SHORT] }, 'poster on i.embed.ly, not in POSTER_IDS');
      await expectRefused({ ...REVIEWED, tokenIdSha256: [sha256(FACEBOOK)] }, `not in TOKEN_ID_SHA256 (${sha256(VIGLINK)})`);
    });

    it('stops at an item that changed since the plan', async () => {
      const p = await plan({ ...REVIEWED, client: client() });
      await client().send(new PutCommand({ TableName: METADATA, Item: { ...ITEMS[1], data: { ...ITEMS[1].data, title: 'edited' } } }));
      const result = await apply(p, { client: client(), log: () => {}, backupRoot: backups });
      expect(result.error.message).to.include('changed since it was read; stopped');
      expect(result.written).to.equal(1);
      expect((await item(WATCH)).data.poster).to.equal('https://i.ytimg.com/vi/Abc_def-123/hqdefault.jpg');
      expect((await item(ATTRIBUTION)).data.title).to.equal('edited');
      expect(await item(FACEBOOK)).to.not.equal(null);
    });
  });
});
