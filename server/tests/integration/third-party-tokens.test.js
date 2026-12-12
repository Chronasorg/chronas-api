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
  POSTER_IDS, DELETE_ID_SHA256, BACKUP_KIND, apply, hasEmbedlyPoster, hasCdnOrRedirectId, mask, plan, printPlan,
  proxiedVideoId, replacementVideo, restore, sha256, youtubeVideoId
} from '../../../scripts/maintenance/third-party-tokens.js';

/**
 * scripts/maintenance/third-party-tokens.js against dynalite, with fake items
 * and fake parameter values: the dry run plans and writes nothing, --apply
 * backs up and writes through MetadataDynamo, and the run refuses linked,
 * referenced and unreviewed items before anything is written.
 */

const METADATA = 'chronas-metadata';
const LINKS = 'chronas-links';
const REVISIONS = 'chronas-revisions';

const PROXY_VALUE_A = 'fakeproxyvalue00000000000000aaaa';
const PROXY_VALUE_B = 'fakeproxyvalue00000000000000bbbb';
const CDN_VALUE = 'fakecdnvalue0000000000000000cccc';
const REDIRECT_VALUE = 'fakeredirectvalue00000000000dddd';
const MASKED_VALUES = [PROXY_VALUE_A, PROXY_VALUE_B, CDN_VALUE, REDIRECT_VALUE];

const proxied = (image, value) => `https://i.embed.ly/1/image?url=${encodeURIComponent(image)}&key=${value}`;
const thumb = videoId => `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
const WATCH = 'https://www.youtube.com/watch?v=Abc_def-123';
const ATTRIBUTION = 'http://www.youtube.com/attribution_link?a=xYz12345678&u=%2Fwatch%3Fv%3DQwe_rty-456%26feature%3Dshare';
const SHORT = 'https://youtu.be/Zxc_vbn-789';
const PLAYLIST = 'https://www.youtube.com/playlist?list=PLfake0000000000';
const PLAYLIST_NO_THUMBNAIL = 'https://www.youtube.com/playlist?list=PLfake1111111111';
const OTHER_THUMBNAIL = 'https://www.youtube.com/watch?v=Mis_match01';
const FACEBOOK = `https://scontent-xx1-1.xx.fbcdn.net/v/t1.0-9/1_2_3_n.jpg?oh=${CDN_VALUE}&amp;oe=5A000001`;
const VIGLINK = `http://redirect.viglink.com/?format=go&key=${REDIRECT_VALUE}&out=http%3A%2F%2Fexample.org%2Fa.jpg`;
const OLD_FACEBOOK = 'http://sphotos-a.xx.fbcdn.net/hphotos-ash4/1_2_3_o.jpg'; // no oh/oe: kept

const video = (_id, image, value, extra = {}) => ({
  _id, type: 'i', subtype: 'v', year: 1900, score: 0,
  data: { title: `video ${_id.slice(-6)}`, start: 1900, poster: proxied(image, value), ...extra }
});
const media = (_id, subtype) => ({ _id, type: 'i', subtype, year: 1500, data: { title: 'a photo', source: 'https://example.org/source' } });

const ITEMS = [
  // The proxied thumbnail names the video: taken from there (also over http and on i1.ytimg.com).
  video(WATCH, 'http://i1.ytimg.com/vi/Abc_def-123/hqdefault.jpg', PROXY_VALUE_A),
  // No YouTube thumbnail behind the proxy, or none with a video id: taken from the _id.
  video(ATTRIBUTION, 'https://example.org/thumb.jpg', PROXY_VALUE_B),
  video(SHORT, 'https://i.ytimg.com/vi/x/hqdefault.jpg', PROXY_VALUE_A, { start: null }),
  // A playlist keeps the cover it shows today; without one its poster is removed.
  video(PLAYLIST, 'https://i.ytimg.com/vi/Plst_cover1/hqdefault.jpg?sqp=fakesqp&rs=fakers', PROXY_VALUE_B),
  video(PLAYLIST_NO_THUMBNAIL, 'https://example.org/cover.jpg', PROXY_VALUE_A),
  // The proxied thumbnail and the _id disagree: the poster keeps what readers see today.
  video(OTHER_THUMBNAIL, 'https://i.ytimg.com/vi/Other_vid_1/hqdefault.jpg', PROXY_VALUE_B),
  media(FACEBOOK, 'artefacts'),
  media(VIGLINK, 'misc'),
  media(OLD_FACEBOOK, 'battles'),
  { _id: 'https://www.youtube.com/watch?v=Kept_poster', type: 'i', subtype: 'v', data: { title: 'kept', poster: thumb('Kept_poster') } },
  { _id: 'e_Some_War', type: 'e', subtype: 'ew', year: 1500, data: { title: 'Some War', poster: proxied('https://example.org/war.jpg', PROXY_VALUE_A) } },
  { _id: 'e_Other_War', type: 'e', subtype: 'ew', year: 1600, data: { title: 'Other War', content: ['https://example.org/x.jpg'] } }
];
const byId = id => ITEMS.find(i => i._id === id);
const POSTERS = [WATCH, ATTRIBUTION, SHORT, PLAYLIST, PLAYLIST_NO_THUMBNAIL, OTHER_THUMBNAIL];
const REVIEWED = { posterIds: POSTERS, deleteIdSha256: [FACEBOOK, VIGLINK].map(sha256) };
const CHANGED = [...POSTERS, FACEBOOK, VIGLINK];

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
  const expectMasked = (text) => {
    for (const value of MASKED_VALUES) expect(text.includes(value), 'an unmasked value was printed').to.equal(false);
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

    it('takes the video of a YouTube thumbnail behind the image proxy', () => {
      expect(proxiedVideoId(proxied('http://i1.ytimg.com/vi/Abc_def-123/hqdefault.jpg', PROXY_VALUE_A))).to.equal('Abc_def-123');
      expect(proxiedVideoId(proxied('https://i.ytimg.com/vi/Plst_cover1/hqdefault.jpg?sqp=x&rs=y', PROXY_VALUE_A))).to.equal('Plst_cover1');
      expect(proxiedVideoId(proxied('https://i.ytimg.com/vi/x/hqdefault.jpg', PROXY_VALUE_A))).to.equal(null);
      expect(proxiedVideoId(proxied('https://example.org/vi/Abc_def-123/hqdefault.jpg', PROXY_VALUE_A))).to.equal(null);
      expect(proxiedVideoId(proxied('https://i.ytimg.com.example.org/vi/Abc_def-123/hqdefault.jpg', PROXY_VALUE_A))).to.equal(null);
      expect(proxiedVideoId(proxied('ftp://i.ytimg.com/vi/Abc_def-123/hqdefault.jpg', PROXY_VALUE_A))).to.equal(null);
      expect(proxiedVideoId(`https://i.embed.ly/1/image?key=${PROXY_VALUE_A}`)).to.equal(null);
      expect(proxiedVideoId('not a url')).to.equal(null);
      expect(proxiedVideoId(undefined)).to.equal(null);
    });

    it('prefers the proxied thumbnail over the _id, and the _id over nothing', () => {
      expect(replacementVideo(byId(WATCH))).to.deep.equal({ videoId: 'Abc_def-123', from: 'proxied thumbnail', named: 'Abc_def-123' });
      expect(replacementVideo(byId(OTHER_THUMBNAIL))).to.deep.equal({ videoId: 'Other_vid_1', from: 'proxied thumbnail', named: 'Mis_match01' });
      expect(replacementVideo(byId(PLAYLIST))).to.deep.equal({ videoId: 'Plst_cover1', from: 'proxied thumbnail', named: null });
      expect(replacementVideo(byId(ATTRIBUTION))).to.deep.equal({ videoId: 'Qwe_rty-456', from: '_id', named: 'Qwe_rty-456' });
      expect(replacementVideo(byId(PLAYLIST_NO_THUMBNAIL))).to.deep.equal({ videoId: null, from: null, named: null });
    });

    it('matches image-proxy posters, and CDN or redirect ids, on media items only', () => {
      expect(ITEMS.filter(hasEmbedlyPoster).map(i => i._id)).to.deep.equal(POSTERS);
      expect(ITEMS.filter(hasCdnOrRedirectId).map(i => i._id)).to.deep.equal([FACEBOOK, VIGLINK]);
    });

    it('masks the values of third-party query parameters after 4 characters and leaves the rest', () => {
      expect(mask(FACEBOOK)).to.equal('https://scontent-xx1-1.xx.fbcdn.net/v/t1.0-9/1_2_3_n.jpg?oh=fake…&amp;oe=5A00…');
      expect(mask(VIGLINK)).to.equal('http://redirect.viglink.com/?format=go&key=fake…&out=http%3A%2F%2Fexample.org%2Fa.jpg');
      expect(mask(WATCH)).to.equal(WATCH);
    });

    it('the reviewed production lists: 12 video ids with nothing to mask, 14 digests', () => {
      expect(new Set(POSTER_IDS).size).to.equal(12);
      for (const id of POSTER_IDS) {
        expect(new URL(id).hostname, id).to.match(/(^|\.)youtube\.com$/);
        expect(mask(id), id).to.equal(id);
      }
      expect(POSTER_IDS.map(youtubeVideoId).filter(Boolean)).to.deep.equal(['lFmVhJBzqkw', '2Dm0sdVQGiE', 'WIo3vHmWjI8', 'wk-VLOIa5VQ', '0TNt4CA9YMw', 'QpxN2VXPMLc']);
      expect(new Set(DELETE_ID_SHA256).size).to.equal(14);
      DELETE_ID_SHA256.forEach(digest => expect(digest).to.match(/^[0-9a-f]{64}$/));
    });
  });

  describe('# dry run', () => {
    it('plans each change and writes nothing', async () => {
      const before = await scan(METADATA);
      const p = await plan({ ...REVIEWED, client: client() });
      expect(p.scanned).to.equal(ITEMS.length);
      expect(p.refusals).to.deep.equal([]);
      expect(p.posters.map(c => [c.id, c.poster, c.from])).to.deep.equal([
        [WATCH, thumb('Abc_def-123'), 'proxied thumbnail'],
        [ATTRIBUTION, thumb('Qwe_rty-456'), '_id'],
        [SHORT, thumb('Zxc_vbn-789'), '_id'],
        [PLAYLIST, thumb('Plst_cover1'), 'proxied thumbnail'],
        [PLAYLIST_NO_THUMBNAIL, null, null],
        [OTHER_THUMBNAIL, thumb('Other_vid_1'), 'proxied thumbnail']
      ]);
      expect(p.notes).to.deep.equal([`${OTHER_THUMBNAIL}: the proxied thumbnail is of video Other_vid_1, the _id names Mis_match01; the poster keeps Other_vid_1`]);
      expect(p.deletes.map(d => [d.id, d.linked, d.references]).sort()).to.deep.equal([[FACEBOOK, false, []], [VIGLINK, false, []]].sort());
      expect(await scan(METADATA)).to.deep.equal(before);
      expect(marks).to.deep.equal([]);

      const { out, log } = lines();
      printPlan(p, log);
      const text = out.join('\n');
      expectMasked(text);
      expect(text).to.include('key=fake…').and.include('oh=fake…');
      expect(text).to.include(`-> ${thumb('Plst_cover1')} (video Plst_cover1, from the proxied thumbnail)`);
      expect(text).to.include(`-> ${thumb('Qwe_rty-456')} (video Qwe_rty-456, from the _id)`);
      expect(text).to.include('5 posters set (videos: Abc_def-123, Qwe_rty-456, Zxc_vbn-789, Plst_cover1, Other_vid_1), 1 removed, 2 items deleted, 0 refusals.');
    });
  });

  describe('# apply', () => {
    it('backs up, writes through the model, and creates no revisions', async () => {
      metadataCache.set('init:ruler:', { cached: true });
      const p = await plan({ ...REVIEWED, client: client() });
      const { out, log } = lines();
      const result = await apply(p, { client: client(), log, backupRoot: backups });
      expect(result.error).to.equal(null);
      expect(result.written).to.equal(CHANGED.length);
      expectMasked(out.join('\n'));

      expect((await item(WATCH)).data).to.deep.equal({ ...byId(WATCH).data, poster: thumb('Abc_def-123') });
      expect((await item(ATTRIBUTION)).data).to.deep.equal({ ...byId(ATTRIBUTION).data, poster: thumb('Qwe_rty-456') });
      expect((await item(SHORT)).data).to.deep.equal({ ...byId(SHORT).data, start: null, poster: thumb('Zxc_vbn-789') });
      expect((await item(PLAYLIST)).data).to.deep.equal({ ...byId(PLAYLIST).data, poster: thumb('Plst_cover1') });
      expect((await item(OTHER_THUMBNAIL)).data).to.deep.equal({ ...byId(OTHER_THUMBNAIL).data, poster: thumb('Other_vid_1') });
      const withoutPoster = { ...byId(PLAYLIST_NO_THUMBNAIL).data };
      delete withoutPoster.poster;
      expect((await item(PLAYLIST_NO_THUMBNAIL)).data).to.deep.equal(withoutPoster);
      expect(await item(PLAYLIST)).to.include({ type: 'i', subtype: 'v', year: 1900, score: 0 });
      expect(await item(FACEBOOK)).to.equal(null);
      expect(await item(VIGLINK)).to.equal(null);
      // Not matched: a CDN URL without oh/oe, a poster elsewhere, and non-media items.
      for (const id of [OLD_FACEBOOK, 'https://www.youtube.com/watch?v=Kept_poster', 'e_Some_War', 'e_Other_War']) {
        expect(await item(id), id).to.deep.equal(byId(id));
      }
      expect(await scan(REVISIONS)).to.deep.equal([]);
      // As for the API's writes: the cache is cleared and /v1/metadata* marked per write.
      expect(metadataCache.get('init:ruler:')).to.equal(undefined);
      expect(marks).to.deep.equal(Array(CHANGED.length).fill('metadata'));

      expect(path.dirname(result.backup)).to.equal(fs.realpathSync(backups));
      expect(path.basename(result.backup)).to.match(new RegExp(`^\\d{8}T\\d{6}Z-${BACKUP_KIND}\\.json$`));
      expect((fs.statSync(result.backup).mode & 0o777).toString(8)).to.equal('600');
      const backup = JSON.parse(fs.readFileSync(result.backup, 'utf8'));
      expect(backup.kind).to.equal(BACKUP_KIND);
      expect(backup.items.map(i => i._id).sort()).to.deep.equal([...CHANGED].sort());
      expect(backup.items.find(i => i._id === WATCH)).to.deep.equal(byId(WATCH));
    });

    it('a second run finds nothing to change', async () => {
      await apply(await plan({ ...REVIEWED, client: client() }), { client: client(), log: () => {}, backupRoot: backups });
      const p = await plan({ ...REVIEWED, client: client() });
      expect(p.posters).to.deep.equal([]);
      expect(p.deletes).to.deep.equal([]);
      expect(p.refusals).to.deep.equal([]);
      expect(p.notes.join('\n')).to.include('2 of the 2 ids to delete not found: deleted already');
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
      expect((await restore(backup, { apply: true, client: client(), log })).written).to.equal(CHANGED.length);
      expectMasked(out.join('\n'));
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
      expectMasked(p.refusals.join('\n'));
      const result = await apply(p, { client: client(), log: () => {}, backupRoot: backups });
      expect(result.written).to.equal(0);
      expect(result.error.message).to.include('Refusing to write anything');
      expect(fs.readdirSync(backups)).to.deep.equal([]);
      expect(await scan(METADATA)).to.deep.equal(before);
      expect(marks).to.deep.equal([]);
    }

    it('an item to delete that has a link', async () => {
      await seedTable(LINKS, [{ entityRef: `1:${VIGLINK}`, markers: [['Some_Battle', 'e']], metadata: [] }]);
      await expectRefused(REVIEWED, 'linked, chronas-links has 1:<id>');
    });

    it('an item to delete that another item mentions: as stored, with &amp; decoded, or URL-encoded', async () => {
      const decoded = FACEBOOK.replace(/&amp;/g, '&');
      const other = byId('e_Other_War');
      for (const reference of [FACEBOOK, decoded, encodeURIComponent(FACEBOOK), encodeURIComponent(decoded), encodeURIComponent(VIGLINK)]) {
        await client().send(new PutCommand({ TableName: METADATA, Item: { ...other, data: { ...other.data, link: reference } } }));
        await expectRefused(REVIEWED, 'referenced by e_Other_War');
      }
    });

    it('an item that matches a rule but was not reviewed', async () => {
      await expectRefused({ ...REVIEWED, posterIds: POSTERS.slice(1) }, 'poster on i.embed.ly, not in POSTER_IDS');
      await expectRefused({ ...REVIEWED, deleteIdSha256: [sha256(FACEBOOK)] }, `not in DELETE_ID_SHA256 (${sha256(VIGLINK)})`);
    });

    it('stops at an item that changed since the plan', async () => {
      const p = await plan({ ...REVIEWED, client: client() });
      await client().send(new PutCommand({ TableName: METADATA, Item: { ...byId(ATTRIBUTION), data: { ...byId(ATTRIBUTION).data, title: 'edited' } } }));
      const result = await apply(p, { client: client(), log: () => {}, backupRoot: backups });
      expect(result.error.message).to.include('changed since it was read; stopped');
      expect(result.written).to.equal(1);
      expect((await item(WATCH)).data.poster).to.equal(thumb('Abc_def-123'));
      expect((await item(ATTRIBUTION)).data.title).to.equal('edited');
      expect(await item(FACEBOOK)).to.not.equal(null);
    });
  });
});
