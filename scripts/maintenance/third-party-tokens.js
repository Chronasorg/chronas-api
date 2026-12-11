#!/usr/bin/env node

/**
 * Credentials of other services in public metadata.
 *
 * GET /v1/metadata serves type i (media) items to anyone. Two groups of them
 * carry a credential of another service:
 *
 *  - 12 video items (type i, subtype v) whose data.poster goes through
 *    Embedly's image proxy (i.embed.ly) with an Embedly API key. The poster
 *    becomes YouTube's own thumbnail, https://i.ytimg.com/vi/<videoId>/hqdefault.jpg,
 *    when the item's _id names one video (watch?v=, an attribution_link to
 *    watch?v=, youtu.be). A playlist names no video, so its poster is removed.
 *  - 14 media items (type i) whose _id is the credential itself: a Facebook
 *    CDN image URL with its signature (oh, oe; expired in 2018) or a VigLink
 *    redirect with an affiliate key. They are deleted, each only while
 *    chronas-links has no "1:<id>" and no other metadata item contains the id.
 *
 * The chronas.org frontend never reads data.poster.
 *
 * The reviewed sets are fixed below: the 12 video ids (they contain no key),
 * and the SHA-256 of the 14 ids (they do). One Scan of chronas-metadata (about
 * 1,800 read units) finds every item that matches either rule and every item
 * that mentions a Facebook CDN or VigLink host. A match outside the reviewed
 * sets, a link or a reference refuses the run before anything is written. The
 * items to change are read with GetItem (strongly consistent) for the backup,
 * and again right before each write, which stops if an item changed.
 *
 * Writes go through MetadataDynamo (save, deleteOne), as the API's do: they
 * clear the model's cache and mark /v1/metadata* for invalidation. They create
 * no revisions, which would store the old values again. A script exits before
 * the API's invalidation timer, so the script invalidates /v1/metadata* itself
 * afterwards (scripts/data-validation/edge-invalidation-cli.js).
 *
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/third-party-tokens.js
 *        # dry run: the planned change per item, keys cut after 4 characters
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/third-party-tokens.js --apply
 *        # backs up the items to infra/backups/<timestamp>-third-party-tokens.json
 *        # (mode 0600, gitignored: it holds the keys), writes, invalidates
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/third-party-tokens.js --restore <backup> [--apply]
 *        # puts the backed-up items back, which publishes the keys again
 *
 * EDGE_BACKUP_DIR replaces infra/backups; inside a git work tree it must be
 * gitignored. --distribution-id <id> as in the other scripts.
 */

import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

import MetadataDynamo from '../../server/models/dynamo/metadata.dynamo.js';
import { getDocClient } from '../../server/models/dynamo/dynamo-client.js';
import { decodeFromRead } from '../../server/models/dynamo/compression.js';
import { LINKS_TABLE } from '../../server/models/dynamo/links-store.js';
import { distributionIdFrom, invalidateAfterDirectWrites } from '../data-validation/edge-invalidation-cli.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const BACKUP_KIND = 'third-party-tokens';

/** The video items whose poster carries an Embedly API key. Their ids contain none. */
export const POSTER_IDS = [
  'http://m.youtube.com/watch?v=lFmVhJBzqkw&desktop_uri=%2Fwatch%3Fv%3DlFmVhJBzqkw',
  'http://www.youtube.com/attribution_link?a=jmy_YKy9zJA&u=%2Fwatch%3Fv%3D2Dm0sdVQGiE%26feature%3Dshare',
  'http://www.youtube.com/attribution_link?a=ohBDXOK89oI&u=%2Fplaylist%3Flist%3DPLORWrDN172D0NmpWawYgddWWnVBaNM_V5',
  'http://www.youtube.com/playlist?list=PL023BCE5134243987&feature=plcp',
  'http://www.youtube.com/playlist?list=PL49208CAE353159FA&feature=plcp',
  'http://www.youtube.com/playlist?list=PL9A8463839E309559&feature=plcp',
  'http://www.youtube.com/playlist?list=PLBDA2E52FB1EF80C9&feature=plcp',
  'http://www.youtube.com/watch?v=WIo3vHmWjI8',
  'https://www.youtube.com/attribution_link?a=hsAsV4AWvoI&u=%2Fwatch%3Fv%3Dwk-VLOIa5VQ%26feature%3Dshare',
  'https://www.youtube.com/playlist?list=PL6v84_2tuJD6QvZxHSW96SsM_QgaA7nR3',
  'https://www.youtube.com/watch?v=0TNt4CA9YMw',
  'https://www.youtube.com/watch?v=QpxN2VXPMLc'
];

/**
 * SHA-256 (hex, of the UTF-8 _id) of the items whose _id carries a signature
 * or an affiliate key: the ids themselves are not committed.
 */
export const TOKEN_ID_SHA256 = [
  '0227fcc259f1d1708d3bfb5f93192d2c665956d019f4f3bf74cd2f32990b2875', // redirect.viglink.com
  'aeabd168751c28e5c6e0b649362c74c05df5bb8ad12e2e9f7cc9487a4bf32277', // the others: scontent-cai1-1.xx.fbcdn.net
  '74bf4b87b6ec19846d496cbab923c3bd117db9900cf922e0c4c07c6200d839fb',
  '4e77833a76facefcd1fc3db37b1e8a96f8dc7e00dc1553729eb13ce5e7454c84',
  'ec6900867ccdecae55d82694df967751380e71ebfc2765b762da118be34199b0',
  '557d1a1736b8abe418593c07bc649025494b8b281a217153624309f5c11b125a',
  'c74a2b765eb1dc82dbfb4f22ca1e91082440d074a53cbe1493c23ba18179c092',
  'f7e9f3816e35de39768bba55337616365d57be5ff5bbb024e0fb64cd346fa8ef',
  '53844474d0f7ae4099c85ad1c8896adb3e35624c7a6469f5dfe4aa625f53670a',
  '765da4d0cc1b749bba306f37de82a03a59abec249ec3d5f5ef5d0a14c97781ff',
  '7f41333160dece72ce29bc8f893088807ee603ce0a774331d75e30e02f1cb0f3',
  '5a5a6db470ceb0248f34147565a63c583a66b3f589b735623618bcba94f9f329',
  'b05ea7ec06a8025b7816380c3e3c9c895764e5ebd7a0301f78a5e7e95547756f',
  'e1124c4ad7b28a0b050e5dfe763ec9a092acdc414c28517712d173acd393e24a'
];

// Hosts any item that mentions a token id mentions too, also URL-encoded.
const REFERENCE_HOSTS = ['fbcdn.net', 'viglink.com'];
const SECRET_PARAMS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token', 'sig', 'signature', 'oh', 'oe', 'libid', 'secret']);

export const sha256 = value => createHash('sha256').update(String(value), 'utf8').digest('hex');

const hostOf = (value) => {
  try {
    return new URL(String(value)).hostname.toLowerCase();
  } catch {
    return '';
  }
};

/** A URL with every credential-like query value cut after 4 characters. */
export function mask(value) {
  return String(value).replace(/([?&](?:amp;)?)([^=&#]+)=([^&#]*)/g, (all, separator, name, v) => (
    SECRET_PARAMS.has(name.toLowerCase()) && v.length > 4 ? `${separator}${name}=${v.slice(0, 4)}…` : all));
}

/** Rule 1: a media item whose poster goes through Embedly's image proxy. */
export function hasEmbedlyPoster(item) {
  return item?.type === 'i' && typeof item.data?.poster === 'string' && hostOf(item.data.poster) === 'i.embed.ly';
}

/** Rule 2: a media item whose _id is a signed Facebook CDN URL (oh, oe) or a VigLink redirect. */
export function hasTokenId(item) {
  if (item?.type !== 'i' || typeof item._id !== 'string') return false;
  const host = hostOf(item._id);
  if (host === 'redirect.viglink.com') return true;
  if (host !== 'fbcdn.net' && !host.endsWith('.fbcdn.net')) return false;
  // The stored ids separate their parameters with "&amp;".
  const query = new URL(item._id).search.slice(1).replace(/&amp;/g, '&');
  const names = [...new URLSearchParams(query).keys()].map(name => name.toLowerCase());
  return names.includes('oh') || names.includes('oe');
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** The YouTube video an _id names (watch?v=, attribution_link to watch?v=, youtu.be), else null. */
export function youtubeVideoId(id) {
  let url;
  try {
    url = new URL(String(id));
  } catch {
    return null;
  }
  const valid = value => (VIDEO_ID.test(value || '') ? value : null);
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, '');
  if (host === 'youtu.be') return valid(url.pathname.split('/')[1]);
  if (host !== 'youtube.com') return null;
  if (url.pathname === '/watch') return valid(url.searchParams.get('v'));
  if (url.pathname === '/attribution_link') {
    const target = url.searchParams.get('u');
    if (!target) return null;
    let inner;
    try {
      inner = new URL(target, 'https://www.youtube.com');
    } catch {
      return null;
    }
    return inner.pathname === '/watch' ? valid(inner.searchParams.get('v')) : null;
  }
  return null;
}

export const thumbnailUrl = videoId => `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

// Key order is not stable across reads, so compare with sorted keys.
function canonical(value) {
  if (value instanceof Uint8Array) return { $binary: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

async function getItem(client, table, key) {
  const { Item } = await client.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }));
  return Item ?? null;
}

async function currentItem(client, id) {
  const raw = await getItem(client, MetadataDynamo.tableName, { _id: id });
  return raw ? decodeFromRead(raw) : null;
}

/**
 * One paginated Scan of chronas-metadata: the ids that match each rule, and
 * the JSON of every item that mentions a Facebook CDN or VigLink host.
 */
export async function scanMetadata(client = getDocClient()) {
  const posters = [];
  const tokens = [];
  const mentions = [];
  let scanned = 0;
  let next;
  do {
    const out = await client.send(new ScanCommand({ TableName: MetadataDynamo.tableName, ...(next ? { ExclusiveStartKey: next } : {}) }));
    for (const raw of out.Items || []) {
      scanned += 1;
      const item = decodeFromRead(raw);
      if (hasEmbedlyPoster(item)) posters.push(item._id);
      if (hasTokenId(item)) tokens.push(item._id);
      const json = JSON.stringify(item);
      const lower = json.toLowerCase();
      if (REFERENCE_HOSTS.some(host => lower.includes(host))) mentions.push({ _id: item._id, json });
    }
    next = out.LastEvaluatedKey;
  } while (next);
  return { scanned, posters, tokens, mentions };
}

/** Ids of the other items whose JSON contains `id`: as stored, with &amp; decoded, or URL-encoded. */
export function referencesTo(id, mentions) {
  const forms = [...new Set([id, id.replace(/&amp;/g, '&'), encodeURIComponent(id)])].map(form => JSON.stringify(form).slice(1, -1));
  return mentions.filter(m => m._id !== id && forms.some(form => m.json.includes(form))).map(m => m._id);
}

/**
 * What a run would change, read and checked. Writes nothing.
 * @returns {{ scanned: number, posters: object[], deletes: object[], refusals: string[], notes: string[] }}
 */
export async function plan({ posterIds = POSTER_IDS, tokenIdSha256 = TOKEN_ID_SHA256, client = getDocClient() } = {}) {
  const scan = await scanMetadata(client);
  const reviewedPosters = new Set(posterIds);
  const reviewedTokens = new Set(tokenIdSha256);
  const refusals = [];
  const notes = [];

  for (const id of scan.posters) {
    if (!reviewedPosters.has(id)) refusals.push(`${mask(id)}: poster on i.embed.ly, not in POSTER_IDS`);
  }
  for (const id of scan.tokens) {
    if (!reviewedTokens.has(sha256(id))) refusals.push(`${mask(id)}: signed or affiliate _id, not in TOKEN_ID_SHA256 (${sha256(id)})`);
  }

  const posters = [];
  for (const id of posterIds) {
    const item = await currentItem(client, id);
    if (!item) {
      notes.push(`${mask(id)}: not found`);
    } else if (!hasEmbedlyPoster(item)) {
      notes.push(`${mask(id)}: done, its poster is not on i.embed.ly`);
    } else {
      const videoId = youtubeVideoId(id);
      posters.push({ id, before: item, videoId, poster: videoId ? thumbnailUrl(videoId) : null });
    }
  }

  const deletes = [];
  const found = new Set();
  for (const id of scan.tokens.filter(t => reviewedTokens.has(sha256(t)))) {
    found.add(sha256(id));
    const item = await currentItem(client, id);
    if (!item) {
      notes.push(`${mask(id)}: deleted since the scan`);
      continue;
    }
    const linked = Boolean(await getItem(client, LINKS_TABLE, { entityRef: `1:${id}` }));
    const references = referencesTo(id, scan.mentions);
    if (linked) refusals.push(`${mask(id)}: linked, chronas-links has 1:<id>`);
    if (references.length) refusals.push(`${mask(id)}: referenced by ${references.map(mask).join(', ')}`);
    deletes.push({ id, before: item, linked, references });
  }
  const gone = tokenIdSha256.filter(digest => !found.has(digest)).length;
  if (gone) notes.push(`${gone} of the ${tokenIdSha256.length} token ids not found: deleted already`);
  return { scanned: scan.scanned, posters, deletes, refusals, notes };
}

export function printPlan(p, log = console.log) {
  log(`chronas-metadata: ${p.scanned} items scanned`);
  log(`\nPosters on i.embed.ly: ${p.posters.length} to change`);
  for (const c of p.posters) {
    log(`  ${c.videoId ? 'set   ' : 'remove'} ${mask(c.id)}`);
    log(`         poster ${mask(c.before.data.poster)}`);
    log(`         -> ${c.poster ? `${c.poster} (video ${c.videoId})` : 'none (the _id names no video)'}`);
  }
  log(`\nSigned or affiliate ids: ${p.deletes.length} to delete`);
  for (const d of p.deletes) {
    log(`  delete ${mask(d.id)} (subtype ${d.before.subtype ?? '-'}; ${d.linked ? 'LINKED' : 'not linked'}; ${d.references.length ? `${d.references.length} references` : 'not referenced'})`);
  }
  for (const note of p.notes) log(`  note: ${note}`);
  for (const refusal of p.refusals) log(`  REFUSED: ${refusal}`);
  const set = p.posters.filter(c => c.videoId);
  log(`\n${set.length} posters set (videos: ${set.map(c => c.videoId).join(', ') || 'none'}), ${p.posters.length - set.length} removed, ${p.deletes.length} items deleted, ${p.refusals.length} refusals.`);
}

/**
 * Refuses anything inside a git work tree that isn't gitignored: the backup
 * holds the keys and must never be committed.
 */
function checkIgnored(dir) {
  let inside;
  try {
    inside = execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() === 'true';
  } catch {
    inside = false;
  }
  if (!inside) return;
  try {
    execFileSync('git', ['-C', dir, 'check-ignore', '-q', path.join(dir, 'x')], { stdio: 'ignore' });
  } catch {
    throw new Error(`${dir} is in a git work tree and not gitignored; the backup holds the keys`);
  }
}

/** Writes the items to <root>/<timestamp>-third-party-tokens.json (0600, never overwrites). */
export function writeBackup(items, { root = process.env.EDGE_BACKUP_DIR || path.join(ROOT, 'infra/backups'), now = new Date() } = {}) {
  const dir = fs.realpathSync(root);
  checkIgnored(dir);
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = path.join(dir, `${stamp}-${BACKUP_KIND}.json`);
  const backup = { kind: BACKUP_KIND, table: MetadataDynamo.tableName, createdAt: now.toISOString(), items };
  fs.writeFileSync(file, `${JSON.stringify(backup, null, 1)}\n`, { mode: 0o600, flag: 'wx' });
  return file;
}

/**
 * Backs up, then writes the plan through MetadataDynamo. Writes nothing when
 * the plan has refusals or the backup fails. Stops at the first item that
 * changed since the plan or got linked.
 * @returns {Promise<{ written: number, backup: string|null, error: Error|null }>}
 */
export async function apply(p, { client = getDocClient(), log = console.log, backupRoot, now } = {}) {
  if (p.refusals.length) return { written: 0, backup: null, error: new Error(`Refusing to write anything: ${p.refusals.length} refusals`) };
  const items = [...p.posters.map(c => c.before), ...p.deletes.map(d => d.before)];
  if (!items.length) {
    log('Nothing to change.');
    return { written: 0, backup: null, error: null };
  }
  let backup;
  try {
    backup = writeBackup(items, { ...(backupRoot ? { root: backupRoot } : {}), ...(now ? { now } : {}) });
  } catch (error) {
    return { written: 0, backup: null, error: new Error(`No backup, nothing written: ${error.message}`) };
  }
  log(`Backup of ${items.length} items: ${backup}`);
  let written = 0;
  try {
    for (const c of p.posters) {
      const current = await currentItem(client, c.id);
      if (!same(current, c.before)) throw new Error(`${mask(c.id)} changed since it was read; stopped`);
      const data = { ...current.data };
      if (c.poster) data.poster = c.poster;
      else delete data.poster;
      const doc = new MetadataDynamo({ ...current, data });
      await doc.save();
      written += 1;
      log(`  ${c.poster ? 'set' : 'removed'} the poster of ${mask(c.id)}`);
    }
    for (const d of p.deletes) {
      const current = await currentItem(client, d.id);
      if (!same(current, d.before)) throw new Error(`${mask(d.id)} changed since it was read; stopped`);
      if (await getItem(client, LINKS_TABLE, { entityRef: `1:${d.id}` })) throw new Error(`${mask(d.id)} is linked now; stopped`);
      await new MetadataDynamo(current).deleteOne();
      written += 1;
      log(`  deleted ${mask(d.id)}`);
    }
  } catch (error) {
    return { written, backup, error };
  }
  return { written, backup, error: null };
}

/** Puts the items of a backup back through MetadataDynamo; with apply false only reports. */
export async function restore(file, { apply: write = false, client = getDocClient(), log = console.log } = {}) {
  const backup = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (backup.kind !== BACKUP_KIND || !Array.isArray(backup.items)) throw new Error(`${file} is not a ${BACKUP_KIND} backup`);
  let written = 0;
  for (const item of backup.items) {
    const current = await currentItem(client, item._id);
    const state = !current ? 'missing' : (same(current, item) ? 'as in the backup' : 'changed');
    log(`  ${state === 'as in the backup' ? 'keep   ' : 'restore'} ${mask(item._id)} (now ${state})`);
    if (write && state !== 'as in the backup') {
      await new MetadataDynamo(item).save();
      written += 1;
    }
  }
  return { written };
}

function parseArgs(argv) {
  const options = { apply: false, restore: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--restore') {
      options.restore = argv[i + 1];
      if (!options.restore || options.restore.startsWith('--')) throw new Error('--restore needs a backup file');
      i += 1;
    } else if (arg === '--distribution-id') i += 1;
    else if (!arg.startsWith('--distribution-id=')) throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

export async function main(argv = process.argv.slice(2), log = console.log) {
  const options = parseArgs(argv);
  const distributionId = distributionIdFrom(argv);
  if (options.restore) {
    const { written } = await restore(options.restore, { apply: options.apply, log });
    if (!options.apply) {
      log('DRY RUN: nothing written. --apply puts these items back, keys included.');
      return true;
    }
    return written ? invalidateAfterDirectWrites(['metadata'], { distributionId }) : true;
  }

  const p = await plan();
  printPlan(p, log);
  if (!options.apply) {
    log(`\nDRY RUN: nothing written.${p.refusals.length ? ' Resolve the refusals first.' : ''} --apply backs the items up to infra/backups/<timestamp>-${BACKUP_KIND}.json, writes through MetadataDynamo and invalidates /v1/metadata*.`);
    return p.refusals.length === 0;
  }
  const result = await apply(p, { log });
  if (result.error) console.error(result.error.message);
  let ok = !result.error;
  if (result.written) ok = (await invalidateAfterDirectWrites(['metadata'], { distributionId })) && ok;
  if (result.backup) log(`Restore with: --restore ${result.backup}`);
  return ok;
}

const isMain = () => {
  const script = process.argv[1];
  return script && [pathToFileURL(fs.realpathSync(script)).href, pathToFileURL(script).href].includes(import.meta.url);
};

if (isMain()) {
  main().then((ok) => { if (!ok) process.exitCode = 1; }).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
