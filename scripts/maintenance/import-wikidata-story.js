#!/usr/bin/env node

/**
 * The people and battles of an empire's story (issue #17), taken from
 * Wikidata. A dry run by default: the script reads and reports. --apply
 * --confirm writes what the dry run computed (see "Write mode" below);
 * --apply without --confirm is refused before anything is read.
 *
 * For each ruler of the metadata entry "ruler" (data[id][2] is the title of
 * its English Wikipedia article) the dry run finds:
 *
 *  - the Wikidata item of that title (the enwiki sitelink). A title that is
 *    a redirect or has no item is reported, not guessed;
 *  - people: humans (P31 Q5) who are citizens (P27) of that item, with a
 *    picture (P18), a birth year (P569) and the coordinates of their
 *    birthplace (P19 -> P625), and the year of death (P570) when Wikidata
 *    has one. The marker year is the birth year. The query asks first only
 *    for people with at least MIN_PERSON_SITELINKS sitelinks (a large
 *    empire has tens of thousands); a ruler whose best known MAX_PER_RULER
 *    people do not all have that many gets its people again without the
 *    cutoff, so the cutoff never changes the selection;
 *  - battles: instances of battle (Q178561, also of its subclasses) with the
 *    ruler's item as participant (P710), a date (P585, else the start P580)
 *    and coordinates (P625); a picture when there is one. Battles dated
 *    outside the query window are left out by the query service.
 *
 * The rules:
 *  - a person needs a picture; a battle may have none;
 *  - the year (birth or battle) lies within the ruler's lifetime: the first
 *    and the last year of /metadata/a_ruler_<id> influence. A ruler without
 *    influence years is skipped;
 *  - an item needs an English Wikipedia article: its title, with
 *    underscores, is the marker `_id`, as for every marker. Names and
 *    articles are fetched for the best known items and then for the next
 *    ones until a ruler has MAX_PER_RULER of a kind or no items of it left;
 *  - at most MAX_PER_RULER (60) people and, counted separately, at most
 *    MAX_PER_RULER (60) battles per ruler, each kind the best known first
 *    (number of sitelinks; ties by the lower Q number). Many people never
 *    keep a battle out, nor many battles a person. A ruler's selection is
 *    then one list, the best known first, whatever the kind;
 *  - an identity Wikidata gives two ways is left out and reported
 *    ("ambiguous"), never guessed: an item that is both a person and a
 *    battle (it would be a wp and a wb marker at once), and an English
 *    article that two items name (one marker `_id`, two `wd`). Their places
 *    stay empty; they are not filled with the next item;
 *  - names (labels) only in the 18 languages of the app (`ln`), each at most
 *    200 characters, as getLinked answers them;
 *  - pictures only from Wikimedia: the Commons file of P18 as its address on
 *    upload.wikimedia.org, the only host getLinked passes on as `img`.
 *
 * What it would do with each item:
 *  - "complete": a marker with that `_id` exists. It would only get the
 *    fields it lacks among ln, end, wd, img and coo. The import never sets
 *    year, type or origin of an existing marker. A marker whose `wd` names
 *    another item is reported as a conflict and gets no field and no link;
 *  - "create": a new marker of type "wp" (person) or "wb" (battle) with
 *    origin "wikidata", wd "<QID>", name, wiki, year (birth or battle year),
 *    end, coo, img, ln and data.source "wikidata". /v1/markers without `types` never
 *    asks for these types (ALL_MARKER_TYPES in marker.dynamo.js), so the
 *    default map stays as it is;
 *  - and a link from the ruler ("1:ae|ruler|<id>") to the marker
 *    ("0:<_id>"), type 'b' (map and media) both ways, unless the ruler
 *    links the marker already (in any type).
 *
 * Years: Wikidata's query service writes dates in XSD 1.1 numbering, where
 * year 0 is 1 BC; Chronas has no year 0, so a year <= 0 becomes year - 1
 * (-0099 is 100 BC). Dates of a coarse precision (a century) are taken as
 * they come.
 *
 * Wikidata: the public SPARQL endpoint, several rulers or items per query
 * (VALUES), at most one request per second, a retry with growing pauses
 * after 429, 5xx, a network error or no complete answer within 90 s
 * (Retry-After when it is longer), answers of at most 64 MiB, and the generic
 * User-Agent "history-map-import/1.0". Every answer is kept on disk
 * (--cache-dir, default <os tmpdir>/history-map-import/wikidata, one file
 * per query text), so a rerun sends no query it sent before. Delete the
 * folder for fresh data. --offline, and always --apply, sends no query: a
 * query whose answer is not in the cache stops the run (before any write, as
 * the write mode plans first). A cache file that holds another query than
 * the one its name stands for fails the run. The write run needs
 * --approved <report of the dry run that was checked> and refuses to write
 * anything unless its plan (creates, completes, links) is exactly that
 * report's. Give the dry run and the write run the same --cache-dir, one
 * that survives a reboot.
 *
 * Matching: an existing marker is the item's when its _id is the item's
 * English article title. One without wd whose year lies outside the item's
 * years (yearFits) is a conflict and left out; every other one without wd
 * gets wd, fields and link only after a check by hand: the dry run lists
 * each in full with its name and year beside Wikidata's. A field Wikidata
 * has several values of (groupRows) is never set on an existing marker; a
 * new marker takes the value of the documented rule, and the dry run lists
 * it.
 *
 * DynamoDB, through the model classes: a BatchGet of metadata "ruler", one
 * of the a_ruler_<id> items, one of the markers named by the selected items
 * (findByIdsComplete: a key DynamoDB leaves unprocessed fails the run, so it
 * never passes for a missing entry) and one GetItem of chronas-links per
 * ruler. No Scan. The write mode reads again, with ConsistentRead, the
 * chronas-links item of each ruler and marker it links (for the backup and
 * once more just before writing each), and each marker it links but neither
 * creates nor completes.
 *
 * Each ruler's report gives the links of its chronas-links item before and
 * after the import and the estimated size of that item (JSON length);
 * rulers whose item would exceed LINK_ITEM_WARN_BYTES are listed, as
 * DynamoDB refuses an item over 400 KB, and the write mode refuses a plan
 * with an item over LINK_ITEM_MAX_BYTES before any write. The write mode
 * writes each links item once with all its new entries (at 300 KB, 300
 * write units for a ruler's item).
 *
 * Write mode (--apply --confirm --approved <report>), after the dry run of the same process:
 *  1. reads every links item it will change again (ConsistentRead), refuses
 *     the plan if one of them would be over LINK_ITEM_MAX_BYTES, then writes
 *     the backup infra/backups/<timestamp>-import-wikidata-story-backup.json
 *     (mode 0600, gitignored; EDGE_BACKUP_DIR replaces the folder): every
 *     marker it will change as read, every links item it will change as
 *     just read (the rulers' and the markers'), the new markers in full,
 *     the fields it sets and the links it adds, written to a temporary file,
 *     fsynced and linked into place, the folder fsynced. Without a backup it
 *     writes nothing. Next to it, the journal <backup>.journal records each
 *     write before it is sent and after its answer (fsynced per line);
 *  2. puts each new marker with attribute_not_exists(_id): an existing
 *     marker is never overwritten. One that appeared since it was read is
 *     skipped, reported and not linked;
 *  3. completes each existing marker with one UpdateItem that sets only the
 *     missing fields (ln, end, wd, img, coo), each on the condition that it
 *     is still absent (a coo that was invalid: still that value), and that
 *     its wd is still the planned one. Never year or type. A failed
 *     condition skips the marker and is reported;
 *  4. links, type 'b' both ways, where the ruler's item does not list the
 *     marker yet: a marker that is gone or has another wd by now is not
 *     linked. First each marker's links item, then each ruler's, each
 *     written once (a ruler's in parts of MAX_GUARDS markers), while a
 *     consistent read finds it as backed up and on the condition that each
 *     attribute is unchanged, in one transaction with the checks that the
 *     markers it adds still exist with the wd they were linked with; an
 *     item that changed is skipped and reported. As the ruler's item comes
 *     last, a stopped run leaves at most markers that name the ruler, and
 *     the next run, which sees the link missing on the ruler's side, adds it.
 * A condition that failed because a write was sent twice (its answer lost)
 * is counted as written already. Any other error stops the run. Afterwards,
 * also after a run that stopped at an error, it invalidates /v1/markers* and
 * /v1/metadata* (--distribution-id <id> as in the other scripts), as
 * decode-marker-names.js does. Running it again is safe: what was written is
 * found by the next dry run (an imported marker is then complete, a link is
 * there), so a stopped run continues where it stopped and a finished one
 * finds nothing to do.
 *
 * --revert <backup> --confirm checks the whole backup and its journal first,
 * then undoes what the journal shows this run wrote: each link entry it
 * wrote while it still has type 'b' (an entry the item had before is set
 * back to its old type; one read and one conditional write per links item),
 * each field it set while it still has the imported value (removed, or set
 * back to the value read), and each marker it created while it is exactly
 * as created and its own links item is empty (the delete returns the item,
 * and the marker is put back when an attribute or a link was added in the
 * meantime; a one-sided link that only another item holds is not seen;
 * getLinked leaves out a marker that is gone). A write another writer made
 * first ('already') or one without an answer is left and listed to check
 * by hand. What is left is reported. It invalidates as the write mode.
 * Each run of an import (also a continuation of a stopped one) writes a
 * backup and journal of its own: keep every one and revert them one by one,
 * the latest run first.
 *
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js
 *        # dry run over every ruler: counts, the first 20 of each list,
 *        # and the report reports/<timestamp>-import-wikidata-story.json
 *        # (reports/ is gitignored)
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js --ruler ARA --ruler CAS
 *        # only these rulers
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js --all
 *        # prints every entry, not the first 20
 *   ... --cache-dir <dir>   # another folder for the Wikidata answers
 *   ... --offline           # answers from the cache only (--apply always is)
 *   ... --apply             # refused: needs --confirm and --approved as well
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js --apply --confirm --approved reports/<dry run>.json
 *        # dry run, check against the approved report, backup, journal, writes, invalidation, report
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/import-wikidata-story.js --revert <backup> --confirm
 *
 * The DynamoDB client reads AWS_REGION (else `region`, else eu-west-1),
 * DYNAMODB_ENDPOINT and DYNAMODB_TABLE_PREFIX: for production set
 * AWS_REGION=eu-west-1 and unset the other three (the runbook shows how).
 *
 * Runbook (checks before and after, undo, cost): docs/WIKIDATA_IMPORT.md.
 * Run it only once the API that knows the types wp and wb is live.
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { isDeepStrictEqual } from 'util';
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

import Marker from '../../server/models/dynamo/marker.dynamo.js';
import Metadata from '../../server/models/dynamo/metadata.dynamo.js';
import * as linksStore from '../../server/models/dynamo/links-store.js';
import { getDocClient } from '../../server/models/dynamo/dynamo-client.js';
import { distributionIdFrom, invalidateAfterDirectWrites } from '../data-validation/edge-invalidation-cli.js';
import { checkIgnored } from './decode-marker-names.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const REPORT_KIND = 'import-wikidata-story';

export const SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';
export const USER_AGENT = 'history-map-import/1.0';
export const MIN_INTERVAL_MS = 1000;
export const MAX_RETRIES = 5;
export const BACKOFF_MS = 2000;
/** The query service stops a query after 60 s; a request open longer is given up and retried. */
export const TIMEOUT_MS = 90000;
/** A larger answer fails the query (no retry): split the batch instead. */
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CACHE_DIR = path.join(os.tmpdir(), 'history-map-import', 'wikidata');

/** The languages of the app, as getLinked passes them on in `ln`. */
export const APP_LANGUAGES = ['ar', 'ca', 'de', 'el', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'nl', 'pl', 'pt', 'ru', 'sv', 'tr', 'vi', 'zh'];
export const MAX_NAME_LENGTH = 200;
const MAX_IMG_LENGTH = 1000;
const MAX_YEAR = 10000;

/** Most people per ruler, and (counted separately) most battles per ruler. */
export const MAX_PER_RULER = 60;
/** The kinds of items, each with its own MAX_PER_RULER. */
export const KINDS = ['person', 'battle'];
/**
 * The people query asks only for items with at least this many sitelinks:
 * the citizens of a large empire with a picture run into the ten thousands,
 * and only the best known MAX_PER_RULER are kept. A ruler whose people are
 * not MAX_PER_RULER with this many gets the query again without it.
 */
export const MIN_PERSON_SITELINKS = 10;
/** A ruler's chronas-links item above this estimated size is reported (DynamoDB's limit is 400 KB). */
export const LINK_ITEM_WARN_BYTES = 300000;
/**
 * The write mode refuses a plan (before any write) in which a links item
 * would be larger than this (JSON length, which is larger than DynamoDB's
 * size of the same item; DynamoDB refuses an item over 400 KB = 409600 bytes).
 */
export const LINK_ITEM_MAX_BYTES = 390000;
/** Labels are fetched for this many times MAX_PER_RULER best known items per ruler and kind. */
const LABEL_POOL_FACTOR = 2;

const TITLE_BATCH = 50;
const RULER_BATCH = 10;
/** Fewer per query without the cutoff: one large empire alone takes 15 s. */
const UNCUT_RULER_BATCH = 3;
const LABEL_BATCH = 100;

export const LINK_TYPE = 'b';
export const RULER_REF = id => `1:ae|ruler|${id}`;
export const COMPLETABLE_FIELDS = ['ln', 'end', 'wd', 'img', 'coo'];

const QID = /^Q[1-9][0-9]{0,11}$/;
const ENTITY_PREFIX = 'http://www.wikidata.org/entity/';
const FILE_PATH_PREFIX = 'http://commons.wikimedia.org/wiki/Special:FilePath/';

// ---------------------------------------------------------------- queries

// Every escape of SPARQL's ECHAR: a raw quote, backslash, LF or CR breaks the literal.
const SPARQL_ESCAPES = { '\\': '\\\\', '"': '\\"', '\'': '\\\'', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };
export const sparqlString = text => `"${String(text).replace(/[\\"'\n\r\t\b\f]/g, c => SPARQL_ESCAPES[c])}"`;
const languageList = APP_LANGUAGES.map(l => `"${l}"`).join(',');

export function buildTitleQuery(titles) {
  return `SELECT ?title ?item WHERE {
  VALUES ?title { ${titles.map(t => `${sparqlString(t)}@en`).join(' ')} }
  ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> ; schema:name ?title .
}`;
}

/**
 * rulers: [{ qid, from, to }], from/to in the query service's (XSD) years.
 * minSitelinks 0: no cutoff (and no FILTER, which the service runs much
 * slower with a bound of 0: 79 s and a 504 against 2 s, 2026-12-16).
 */
export function buildPeopleQuery(rulers, minSitelinks = MIN_PERSON_SITELINKS) {
  const cutoff = minSitelinks > 0 ? `\n  FILTER(?links >= ${minSitelinks})` : '';
  return `SELECT ?ruler ?item ?links ?pic ?birth ?death ?coo WHERE {
  VALUES (?ruler ?from ?to) { ${rulers.map(r => `(wd:${r.qid} ${r.from} ${r.to})`).join(' ')} }
  ?item wdt:P27 ?ruler ; wdt:P31 wd:Q5 ; wdt:P18 ?pic ; wdt:P569 ?birth ; wikibase:sitelinks ?links .${cutoff}
  FILTER(YEAR(?birth) >= ?from && YEAR(?birth) <= ?to)
  OPTIONAL { ?item wdt:P570 ?death }
  OPTIONAL { ?item wdt:P19/wdt:P625 ?coo }
}`;
}

export function buildBattleQuery(rulers) {
  return `SELECT ?ruler ?item ?links ?date ?start ?coo ?pic WHERE {
  VALUES (?ruler ?from ?to) { ${rulers.map(r => `(wd:${r.qid} ${r.from} ${r.to})`).join(' ')} }
  ?item wdt:P710 ?ruler ; wdt:P31/wdt:P279* wd:Q178561 ; wdt:P625 ?coo ; wikibase:sitelinks ?links .
  OPTIONAL { ?item wdt:P585 ?date }
  OPTIONAL { ?item wdt:P580 ?start }
  OPTIONAL { ?item wdt:P18 ?pic }
  BIND(COALESCE(?date, ?start) AS ?when)
  FILTER(!BOUND(?when) || !isLiteral(?when) || (YEAR(?when) >= ?from && YEAR(?when) <= ?to))
}`;
}

export function buildLabelQuery(qids) {
  return `SELECT ?item ?label ?enwiki WHERE {
  VALUES ?item { ${qids.map(q => `wd:${q}`).join(' ')} }
  OPTIONAL { ?item rdfs:label ?label . FILTER(LANG(?label) IN (${languageList})) }
  OPTIONAL { ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> ; schema:name ?enwiki . }
}`;
}

// ---------------------------------------------------------------- client

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class ResponseTooLarge extends Error {}

/** The body as text, at most maxBytes (else ResponseTooLarge, the rest unread). */
async function readCapped(response, maxBytes) {
  const tooLarge = () => new ResponseTooLarge(`Wikidata's answer is larger than ${maxBytes} bytes`);
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw tooLarge();
  }
  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const parts = [];
    let size = 0;
    // Leaving the loop (the throw) cancels the stream.
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw tooLarge();
      parts.push(Buffer.from(chunk));
    }
    return Buffer.concat(parts).toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge();
  return text;
}

/**
 * A SPARQL client: one request per `minIntervalMs` at most, a retry after
 * 429, 5xx, a network error or a request (answer included) open longer than
 * `timeoutMs` (pauses of backoffMs, 2x, 4x ...; a longer Retry-After wins).
 * An answer larger than `maxResponseBytes` or not JSON fails at once.
 * Answers are kept in `cacheDir` (null: no cache). `offline`: no request
 * at all; a query not in the cache fails.
 */
export function createSparqlClient({
  fetchImpl = globalThis.fetch, sleep = defaultSleep, now = () => Date.now(),
  cacheDir = DEFAULT_CACHE_DIR, minIntervalMs = MIN_INTERVAL_MS, maxRetries = MAX_RETRIES,
  backoffMs = BACKOFF_MS, timeoutMs = TIMEOUT_MS, maxResponseBytes = MAX_RESPONSE_BYTES, offline = false, log = () => {}
} = {}) {
  let last = -Infinity;
  const stats = { requests: 0, cacheHits: 0, retries: 0 };

  async function throttle() {
    const wait = last + minIntervalMs - now();
    if (wait > 0) await sleep(wait);
    last = now();
  }

  async function send(text) {
    for (let attempt = 0; ; attempt += 1) {
      await throttle();
      stats.requests += 1;
      let response;
      let body;
      let failure;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`no complete answer within ${timeoutMs} ms`)), timeoutMs);
      try {
        response = await fetchImpl(SPARQL_ENDPOINT, {
          method: 'POST',
          headers: {
            Accept: 'application/sparql-results+json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT
          },
          body: new URLSearchParams({ query: text }).toString(),
          signal: controller.signal
        });
        if (response.ok) body = await readCapped(response, maxResponseBytes);
        else await response.body?.cancel?.().catch(() => {});
      } catch (e) {
        if (e instanceof ResponseTooLarge) throw e;
        const reason = controller.signal.aborted ? controller.signal.reason : e;
        failure = `request failed: ${reason && reason.message ? reason.message : reason}`;
        response = undefined;
      } finally {
        clearTimeout(timer);
      }
      if (body !== undefined) {
        let json;
        try {
          json = JSON.parse(body);
        } catch {
          throw new Error('Wikidata answered no valid JSON');
        }
        const bindings = json && json.results && json.results.bindings;
        if (!Array.isArray(bindings)) throw new Error('Wikidata answered without results.bindings');
        return bindings;
      }
      if (response && response.status !== 429 && response.status < 500) {
        throw new Error(`Wikidata answered ${response.status}`);
      }
      failure = failure || `Wikidata answered ${response.status}`;
      if (attempt >= maxRetries) throw new Error(`${failure}, gave up after ${maxRetries + 1} attempts`);
      const retryAfter = response ? Number(response.headers?.get?.('retry-after')) : NaN;
      const pause = Math.max(backoffMs * (2 ** attempt), Number.isFinite(retryAfter) ? retryAfter * 1000 : 0);
      stats.retries += 1;
      log(`${failure}; next attempt in ${Math.round(pause / 1000)} s`);
      await sleep(pause);
    }
  }

  async function query(text) {
    const file = cacheDir ? path.join(cacheDir, `${crypto.createHash('sha256').update(text).digest('hex')}.json`) : null;
    if (file && fs.existsSync(file)) {
      stats.cacheHits += 1;
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      // The file name is the hash of the query: a file that holds another
      // query (or no bindings) was changed after it was written.
      if (cached?.query !== text || !Array.isArray(cached.bindings)) throw new Error(`${file} is not the cached answer of its query; delete ${cacheDir} and do the dry run again.`);
      return cached.bindings;
    }
    if (offline) {
      throw new Error(`No cached Wikidata answer for a query in ${cacheDir || '(no cache)'}; --offline and --apply send no query. Run the dry run with the same --cache-dir first.`);
    }
    const bindings = await send(text);
    if (file) {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ query: text, bindings }));
    }
    return bindings;
  }

  return { query, stats };
}

// ---------------------------------------------------------------- parsing

const value = (binding, name) => (binding && binding[name] ? binding[name].value : undefined);

export function qidOf(uri) {
  if (typeof uri !== 'string' || !uri.startsWith(ENTITY_PREFIX)) return null;
  const id = uri.slice(ENTITY_PREFIX.length);
  return QID.test(id) ? id : null;
}

/** The Chronas year of an XSD dateTime of the query service (year 0 is 1 BC there). */
export function chronasYear(dateTime) {
  const match = /^([+-]?)(\d{1,6})-\d\d-\d\dT/.exec(String(dateTime || ''));
  if (!match) return null;
  const xsd = (match[1] === '-' ? -1 : 1) * Number(match[2]);
  const year = xsd <= 0 ? xsd - 1 : xsd;
  return Math.abs(year) <= MAX_YEAR ? year : null;
}

/** [lon, lat] of an Earth "Point(lon lat)", else null (other globes have a prefix). */
export function parsePoint(wkt) {
  const match = /^Point\((-?\d+(?:\.\d+)?(?:[eE]-?\d+)?) (-?\d+(?:\.\d+)?(?:[eE]-?\d+)?)\)$/.exec(String(wkt || ''));
  if (!match) return null;
  const [lon, lat] = [Number(match[1]), Number(match[2])];
  if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90)) return null;
  return [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5];
}

/** The upload.wikimedia.org address of a Commons Special:FilePath URI, else null. */
export function commonsImageUrl(uri) {
  if (typeof uri !== 'string' || !uri.startsWith(FILE_PATH_PREFIX)) return null;
  let name;
  try {
    name = decodeURIComponent(uri.slice(FILE_PATH_PREFIX.length)).replace(/ /g, '_');
  } catch {
    return null;
  }
  if (!name || name.includes('/')) return null;
  const hash = crypto.createHash('md5').update(name).digest('hex');
  const url = `https://upload.wikimedia.org/wikipedia/commons/${hash[0]}/${hash.slice(0, 2)}/${encodeURIComponent(name)}`;
  try {
    if (new URL(url).href !== url) return null;
  } catch {
    return null;
  }
  return url.length <= MAX_IMG_LENGTH ? url : null;
}

/** First and last year of an a_ruler_<id> influence list, else null. */
export function lifetimeOf(influence) {
  const entries = Array.isArray(influence) ? influence : [];
  const years = entries.flatMap(entry => (entry && typeof entry === 'object' ? Object.keys(entry) : []))
    .map(Number).filter(Number.isInteger);
  if (years.length === 0) return null;
  return { from: Math.min(...years), to: Math.max(...years) };
}

/** The English Wikipedia title of a ruler's wiki field, with spaces; null for none or a malformed one. */
export function titleOf(wiki) {
  if (typeof wiki !== 'string' || wiki.trim() === '') return null;
  let title = wiki;
  if (/%[0-9A-Fa-f]{2}/.test(title)) {
    try { title = decodeURIComponent(title); } catch { /* keep it */ }
  }
  title = title.replace(/_/g, ' ').trim();
  // No Wikipedia title has a control character; such a value is reported, not queried.
  // eslint-disable-next-line no-control-regex
  return title === '' || /[\u0000-\u001f\u007f]/.test(title) ? null : title;
}

const firstSorted = values => [...values].filter(v => v !== undefined).sort()[0];

/**
 * The rows of the people or battle query, grouped by ruler and item. An
 * item with several values takes the lowest year, the most sitelinks and
 * the first of the others (sorted), so a rerun gives the same choice; the
 * year of death is the lowest too, chosen apart from the birth. Such an item
 * names the fields in `multi` (and its highest year in `yearTo`): a new
 * marker takes the values of that rule and is listed by the dry run, an
 * existing marker never gets such a field (missingFields).
 */
export function groupRows(rows, kind) {
  const byRuler = new Map();
  for (const row of rows) {
    const ruler = qidOf(value(row, 'ruler'));
    const qid = qidOf(value(row, 'item'));
    if (!ruler || !qid) continue;
    if (!byRuler.has(ruler)) byRuler.set(ruler, new Map());
    const items = byRuler.get(ruler);
    if (!items.has(qid)) items.set(qid, { qid, kind, sitelinks: 0, years: [], ends: [], coos: [], pics: [] });
    const item = items.get(qid);
    item.sitelinks = Math.max(item.sitelinks, Number(value(row, 'links')) || 0);
    const year = kind === 'person' ? chronasYear(value(row, 'birth'))
      : chronasYear(value(row, 'date')) ?? chronasYear(value(row, 'start'));
    if (year !== null) item.years.push(year);
    const end = kind === 'person' ? chronasYear(value(row, 'death')) : null;
    if (end !== null) item.ends.push(end);
    if (value(row, 'coo')) item.coos.push(value(row, 'coo'));
    if (value(row, 'pic')) item.pics.push(value(row, 'pic'));
  }
  const result = new Map();
  for (const [ruler, items] of byRuler) {
    result.set(ruler, [...items.values()].map((item) => {
      const year = item.years.length ? Math.min(...item.years) : null;
      const end = item.ends.length ? Math.min(...item.ends) : null;
      const coos = new Set(item.coos.map(parsePoint).filter(Boolean).map(c => JSON.stringify(c)));
      const imgs = new Set(item.pics.map(commonsImageUrl).filter(Boolean));
      const coo = firstSorted(coos);
      const img = firstSorted(imgs);
      // The fields Wikidata has several values of (the rule above picks one):
      // listed by the dry run, never set on an existing marker.
      const multi = [['year', new Set(item.years)], ['end', new Set(item.ends)], ['coo', coos], ['img', imgs]]
        .filter(([, values]) => values.size > 1).map(([field]) => field);
      const grouped = {
        qid: item.qid,
        kind,
        sitelinks: item.sitelinks,
        year,
        end: end !== null && year !== null && end >= year ? end : null,
        coo: coo ? JSON.parse(coo) : null,
        img: img || null
      };
      if (multi.length) {
        grouped.multi = multi;
        grouped.yearTo = item.years.length ? Math.max(...item.years) : null;
      }
      return grouped;
    }));
  }
  return result;
}

const byFame = (a, b) => (b.sitelinks - a.sitelinks) || (Number(a.qid.slice(1)) - Number(b.qid.slice(1)));

/**
 * The rules that need no labels: picture (people), year within the
 * lifetime, coordinates. Returns the kept items, best known first, and the
 * reasons of the others.
 */
export function applyRules(items, lifetime) {
  const reasons = { noPicture: 0, noYear: 0, outsideLifetime: 0, noCoordinates: 0 };
  const kept = [];
  for (const item of items) {
    if (item.kind === 'person' && !item.img) reasons.noPicture += 1;
    else if (item.year === null) reasons.noYear += 1;
    else if (item.year < lifetime.from || item.year > lifetime.to) reasons.outsideLifetime += 1;
    else if (!item.coo) reasons.noCoordinates += 1;
    else kept.push(item);
  }
  return { kept: kept.sort(byFame), reasons };
}

// Bidi controls (LRM, RLM, ALM, embeddings, overrides, isolates): never part of a name.
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/u;
// What MediaWiki never allows in a title, also the underscore (a title has spaces).
const NOT_IN_TITLE = /[#<>[\]|{}_\ufffd]/u;
/** Longest English article title in UTF-8 bytes (MediaWiki's limit; DynamoDB allows 2048 for a key). */
export const MAX_TITLE_BYTES = 255;

/** A Wikipedia title usable as marker `_id` (spaces as underscores) and `wiki`, or null. */
export function cleanTitle(title) {
  if (typeof title !== 'string' || title.trim() !== title || title === '' || title.includes('  ')) return null;
  if (title.normalize('NFC') !== title || CONTROLS.test(title) || BIDI_CONTROLS.test(title) || NOT_IN_TITLE.test(title)) return null;
  return Buffer.byteLength(title) <= MAX_TITLE_BYTES ? title : null;
}

/** A label as the import stores it (trimmed, NFC), or null when empty, too long or holding control characters. */
export function cleanLabel(label) {
  if (typeof label !== 'string') return null;
  const name = label.normalize('NFC').trim();
  if (name === '' || name.length > MAX_NAME_LENGTH || CONTROLS.test(name) || BIDI_CONTROLS.test(name)) return null;
  return name;
}

/**
 * The labels query's rows as qid -> { ln, enwiki }, app languages only. A
 * label or title that fails cleanLabel or cleanTitle is left out (an item
 * whose title fails counts as one without an English article).
 */
export function parseLabels(rows) {
  const result = new Map();
  for (const row of rows) {
    const qid = qidOf(value(row, 'item'));
    if (!qid) continue;
    if (!result.has(qid)) result.set(qid, { ln: {}, enwiki: null });
    const entry = result.get(qid);
    const { label } = row;
    const lang = label && label['xml:lang'];
    const name = label && APP_LANGUAGES.includes(lang) ? cleanLabel(label.value) : null;
    if (name !== null) entry.ln[lang] = name;
    const enwiki = cleanTitle(value(row, 'enwiki'));
    if (enwiki !== null && (!entry.enwiki || enwiki < entry.enwiki)) entry.enwiki = enwiki;
  }
  return result;
}

const sortedLn = ln => Object.fromEntries(APP_LANGUAGES.filter(l => ln[l] !== undefined).map(l => [l, ln[l]]));
const markerIdOf = enwiki => enwiki.replace(/ /g, '_');

/**
 * The fields an existing marker would get: those of ln, end, wd, img and coo
 * it lacks and the item has. Never year, type or origin.
 */
export function missingFields(marker, item) {
  const add = {};
  const absent = field => marker[field] === undefined || marker[field] === null;
  // A field Wikidata has several values of is left as it is (the dry run lists it).
  const single = field => !(item.multi || []).includes(field);
  if (absent('ln') && Object.keys(item.ln).length) add.ln = item.ln;
  if (absent('end') && item.end !== null && single('end')) add.end = item.end;
  if (absent('wd')) add.wd = item.qid;
  if (absent('img') && item.img && single('img')) add.img = item.img;
  if ((absent('coo') || !Array.isArray(marker.coo) || marker.coo.length !== 2) && item.coo && single('coo')) add.coo = item.coo;
  return add;
}

/**
 * Whether an existing marker without wd may be the item: its year (when it
 * has one) lies within the item's years (a person's birth to death, a
 * battle's dates) give or take a year. A marker outside is another entity
 * with the same article title (a renamed or reused article): a conflict.
 */
export function yearFits(marker, item) {
  if (!Number.isInteger(marker.year) || item.year === null) return true;
  // A person without a known death: up to 120 years after the birth.
  const to = item.kind === 'person' && item.end === null ? item.year + 120 : Math.max(item.end ?? item.year, item.yearTo ?? item.year);
  return marker.year >= item.year - 1 && marker.year <= to + 1;
}

export function newMarker(item) {
  const marker = {
    _id: item.markerId,
    name: item.ln.en || item.enwiki,
    wiki: item.markerId,
    type: item.kind === 'person' ? 'wp' : 'wb',
    year: item.year,
    coo: item.coo,
    origin: 'wikidata',
    wd: item.qid,
    ln: item.ln,
    // getLinked answers data.source as `src`.
    data: { source: 'wikidata' }
  };
  if (item.end !== null) marker.end = item.end;
  if (item.img) marker.img = item.img;
  return marker;
}

// ---------------------------------------------------------------- plan

const chunks = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

// Complete reads: a key DynamoDB leaves unprocessed fails the run instead of
// passing for an entry that does not exist.
const readMetadata = async (models, ids) => (ids.length ? models.Metadata.findByIdsComplete(ids) : []);
const readMarkers = async (models, ids) => (ids.length ? models.Marker.findByIdsComplete(ids) : []);

/**
 * The best known `maxPerRuler` items with an English article of each pool
 * (one pool per ruler and kind, `pools` keyed by `slots[].id`), in order.
 * Labels are fetched as needed: first for LABEL_POOL_FACTOR times the
 * places still open, then again for the next items while a pool has fewer
 * than `maxPerRuler` selected and items left, so an item without an article
 * never keeps a lower ranked one out. `labels` (qid -> entry) is filled.
 */
async function selectWithArticles(slots, pools, labels, client, maxPerRuler, log) {
  const state = new Map(slots.map(r => [r.id, { next: 0, selected: [], noEnglishArticle: 0 }]));
  const advance = (s, kept) => {
    while (s.selected.length < maxPerRuler && s.next < kept.length && labels.has(kept[s.next].qid)) {
      const item = kept[s.next];
      s.next += 1;
      const entry = labels.get(item.qid);
      if (!entry.enwiki) s.noEnglishArticle += 1;
      else s.selected.push({ ...item, enwiki: entry.enwiki, markerId: markerIdOf(entry.enwiki), ln: sortedLn(entry.ln) });
    }
  };
  for (;;) {
    const wanted = new Set();
    for (const slot of slots) {
      const s = state.get(slot.id);
      const kept = pools.get(slot.id);
      advance(s, kept);
      if (s.selected.length < maxPerRuler) {
        kept.slice(s.next, s.next + ((maxPerRuler - s.selected.length) * LABEL_POOL_FACTOR))
          .forEach((item) => { if (!labels.has(item.qid)) wanted.add(item.qid); });
      }
    }
    if (!wanted.size) break;
    const qids = [...wanted].sort();
    log(`Fetching names of ${qids.length} items ...`);
    for (const batch of chunks(qids, LABEL_BATCH)) {
      const parsed = parseLabels(await client.query(buildLabelQuery(batch)));
      // An item the answer leaves out has neither a label nor an article.
      for (const qid of batch) labels.set(qid, parsed.get(qid) || { ln: {}, enwiki: null });
    }
  }
  return state;
}

const defaultModels = { Marker, Metadata, linksStore };

/**
 * Everything the import would do, without a write. `rulerIds` limits the
 * rulers (unknown ones are reported). `models` and `sparql` are replaced in
 * tests.
 */
export async function plan({ rulerIds = null, models = defaultModels, sparql, log = () => {}, maxPerRuler = MAX_PER_RULER } = {}) {
  const client = sparql || createSparqlClient({ log });
  const counts = {
    rulers: 0, unknownRulers: 0, noWikiTitle: 0, noLifetime: 0, noWikidataItem: 0,
    candidates: 0, noPicture: 0, noYear: 0, outsideLifetime: 0, noCoordinates: 0,
    noEnglishArticle: 0, beyondTop: 0, selected: 0, fullPeopleQueries: 0,
    candidatesPeople: 0, candidatesBattles: 0, beyondTopPeople: 0, beyondTopBattles: 0,
    selectedPeople: 0, selectedBattles: 0,
    ambiguous: 0, largeLinkItems: 0, tooLargeLinkItems: 0,
    create: 0, createPeople: 0, createBattles: 0, complete: 0, completeUnchanged: 0, conflicts: 0,
    links: 0, alreadyLinked: 0
  };
  const skipped = [];

  const [rulerDoc] = await readMetadata(models, ['ruler']);
  if (!rulerDoc || !rulerDoc.data) throw new Error('metadata "ruler" not found');
  const { data } = rulerDoc;
  let ids = Object.keys(data).sort();
  if (rulerIds && rulerIds.length) {
    // `--ruler ARA --ruler ARA` names ARA once.
    const named = [...new Set(rulerIds.map(String))];
    const unknown = named.filter(id => !Object.prototype.hasOwnProperty.call(data, id));
    unknown.forEach(id => skipped.push({ id, reason: 'unknownRuler' }));
    counts.unknownRulers = unknown.length;
    ids = named.filter(id => !unknown.includes(id));
  }
  counts.rulers = ids.length;

  const rulers = [];
  for (const id of ids) {
    const title = titleOf(Array.isArray(data[id]) ? data[id][2] : null);
    if (!title) {
      counts.noWikiTitle += 1;
      skipped.push({ id, reason: 'noWikiTitle' });
    } else rulers.push({ id, title });
  }

  log(`Reading the influence years of ${rulers.length} rulers ...`);
  const influenceDocs = await readMetadata(models, rulers.map(r => `a_ruler_${r.id}`));
  const influenceById = new Map(influenceDocs.map(doc => [doc._id, doc]));
  const withLifetime = rulers.filter((ruler) => {
    const doc = influenceById.get(`a_ruler_${ruler.id}`);
    ruler.lifetime = lifetimeOf(doc && doc.data && doc.data.influence);
    if (ruler.lifetime) return true;
    counts.noLifetime += 1;
    skipped.push({ id: ruler.id, title: ruler.title, reason: 'noLifetime' });
    return false;
  });

  log(`Looking up ${withLifetime.length} Wikidata items ...`);
  const qidByTitle = new Map();
  for (const batch of chunks([...new Set(withLifetime.map(r => r.title))], TITLE_BATCH)) {
    for (const row of await client.query(buildTitleQuery(batch))) {
      const qid = qidOf(value(row, 'item'));
      if (qid) qidByTitle.set(value(row, 'title'), qid);
    }
  }
  const found = withLifetime.filter((ruler) => {
    ruler.qid = qidByTitle.get(ruler.title) || null;
    if (ruler.qid) return true;
    counts.noWikidataItem += 1;
    skipped.push({ id: ruler.id, title: ruler.title, reason: 'noWikidataItem' });
    return false;
  });

  // One query per batch of distinct items; rulers that share an item share its rows.
  const byQid = new Map();
  for (const ruler of found) {
    const current = byQid.get(ruler.qid);
    const from = current ? Math.min(current.from, ruler.lifetime.from) : ruler.lifetime.from;
    const to = current ? Math.max(current.to, ruler.lifetime.to) : ruler.lifetime.to;
    byQid.set(ruler.qid, { qid: ruler.qid, from, to });
  }
  // XSD years: one more on each side covers the shift of the years <= 0.
  const windows = [...byQid.values()].map(r => ({ qid: r.qid, from: r.from - 1, to: r.to + 1 }));
  log(`Querying people and battles of ${windows.length} Wikidata items ...`);
  const people = new Map();
  const battles = new Map();
  for (const batch of chunks(windows, RULER_BATCH)) {
    for (const [ruler, items] of groupRows(await client.query(buildPeopleQuery(batch)), 'person')) people.set(ruler, items);
    for (const [ruler, items] of groupRows(await client.query(buildBattleQuery(batch)), 'battle')) battles.set(ruler, items);
  }

  // People and battles are selected separately, up to maxPerRuler each.
  // The people query leaves out the less known (MIN_PERSON_SITELINKS). That
  // changes nothing for a ruler whose best known maxPerRuler people all
  // have at least that many sitelinks; for every other ruler the people are
  // read again without the cutoff, so the ranking is that of all candidates.
  const labels = new Map();
  const sources = { person: people, battle: battles };
  const slotId = (ruler, kind) => `${ruler.id}|${kind}`;
  const select = async (list) => {
    const slots = list.flatMap(ruler => KINDS.map(kind => ({ id: slotId(ruler, kind) })));
    const pools = new Map(list.flatMap(ruler => KINDS.map(kind => [
      slotId(ruler, kind), applyRules(sources[kind].get(ruler.qid) || [], ruler.lifetime)
    ])));
    const state = await selectWithArticles(slots, new Map([...pools].map(([id, p]) => [id, p.kept])), labels, client, maxPerRuler, log);
    return new Map(list.map(ruler => [ruler.id, Object.fromEntries(KINDS.map(kind => [
      kind, { ...pools.get(slotId(ruler, kind)), ...state.get(slotId(ruler, kind)) }
    ]))]));
  };
  const result = await select(found);
  const exact = ({ person: { selected } }) => selected.length === maxPerRuler && selected[maxPerRuler - 1].sitelinks >= MIN_PERSON_SITELINKS;
  const uncut = found.filter(ruler => !exact(result.get(ruler.id)));
  const uncutQids = new Set(uncut.map(ruler => ruler.qid));
  counts.fullPeopleQueries = uncutQids.size;
  if (uncutQids.size) {
    log(`Querying all people of ${uncutQids.size} Wikidata items (fewer than ${maxPerRuler} well known people) ...`);
    for (const batch of chunks(windows.filter(w => uncutQids.has(w.qid)), UNCUT_RULER_BATCH)) {
      const rows = groupRows(await client.query(buildPeopleQuery(batch, 0)), 'person');
      batch.forEach(w => people.set(w.qid, rows.get(w.qid) || []));
    }
    // Every ruler of such an item, also one that was exact before.
    const again = found.filter(ruler => uncutQids.has(ruler.qid));
    for (const [id, entry] of await select(again)) result.set(id, entry);
  }

  const selectedByRuler = new Map();
  const suffix = { person: 'People', battle: 'Battles' };
  for (const ruler of found) {
    const entry = result.get(ruler.id);
    ruler.kept = 0;
    ruler.byKind = {};
    for (const kind of KINDS) {
      const { kept, reasons, selected, noEnglishArticle, next } = entry[kind];
      const candidates = kept.length + Object.values(reasons).reduce((a, b) => a + b, 0);
      counts.candidates += candidates;
      counts[`candidates${suffix[kind]}`] += candidates;
      Object.entries(reasons).forEach(([reason, n]) => { counts[reason] += n; });
      counts.noEnglishArticle += noEnglishArticle;
      counts.beyondTop += kept.length - next;
      counts[`beyondTop${suffix[kind]}`] += kept.length - next;
      counts.selected += selected.length;
      counts[`selected${suffix[kind]}`] += selected.length;
      ruler.kept += kept.length;
      ruler.byKind[kind] = { kept: kept.length, selected: selected.length };
    }
    // One list per ruler, the best known first, whatever the kind.
    selectedByRuler.set(ruler.id, KINDS.flatMap(kind => entry[kind].selected).sort(byFame));
  }

  // Identities Wikidata gives two ways are left out: an item of both kinds,
  // an article (marker _id) of two items, and (never from qidOf) a bad id.
  const kindsOf = new Map();
  const qidsOf = new Map();
  for (const item of [...selectedByRuler.values()].flat()) {
    if (!kindsOf.has(item.qid)) kindsOf.set(item.qid, new Set());
    kindsOf.get(item.qid).add(item.kind);
    if (!qidsOf.has(item.markerId)) qidsOf.set(item.markerId, new Set());
    qidsOf.get(item.markerId).add(item.qid);
  }
  const ambiguous = new Map();
  for (const [markerId, qids] of qidsOf) {
    const kinds = new Set([...qids].flatMap(qid => [...kindsOf.get(qid)]));
    const reason = [...qids].some(qid => !QID.test(qid)) ? 'invalidQid'
      : qids.size > 1 ? 'sameArticle' : kinds.size > 1 ? 'bothKinds' : null;
    if (reason) ambiguous.set(markerId, { _id: markerId, qids: [...qids].sort(), kinds: KINDS.filter(k => kinds.has(k)), reason, rulers: [] });
  }

  const markerIds = [...qidsOf.keys()].filter(id => !ambiguous.has(id)).sort();
  log(`Reading ${markerIds.length} markers ...`);
  const existing = new Map((await readMarkers(models, markerIds)).map(marker => [marker._id, marker]));

  const creates = new Map();
  const completes = new Map();
  const conflicts = new Map();
  const links = [];
  const rulerReports = [];
  const linkItems = {};
  for (const ruler of found) {
    const selected = selectedByRuler.get(ruler.id);
    const linked = await models.linksStore.getLinked(RULER_REF(ruler.id));
    linkItems[RULER_REF(ruler.id)] = linked;
    const linkedIds = new Set((linked.markers || []).map(entry => entry[0]));
    const newEntries = [];
    let rulerLinks = 0;
    let rulerAmbiguous = 0;
    for (const item of selected) {
      if (ambiguous.has(item.markerId)) {
        const entry = ambiguous.get(item.markerId);
        if (!entry.rulers.includes(ruler.id)) entry.rulers.push(ruler.id);
        rulerAmbiguous += 1;
        counts.ambiguous += 1;
        continue;
      }
      const marker = existing.get(item.markerId);
      if (!marker) {
        const create = creates.get(item.markerId);
        if (create) { if (!create.rulers.includes(ruler.id)) create.rulers.push(ruler.id); }
        else creates.set(item.markerId, { marker: newMarker(item), sitelinks: item.sitelinks, rulers: [ruler.id], ...(item.multi ? { multi: item.multi } : {}) });
      } else if (marker.wd !== undefined && marker.wd !== null && marker.wd !== item.qid) {
        // Another item's marker: no field and no link.
        if (!conflicts.has(item.markerId)) conflicts.set(item.markerId, { _id: item.markerId, reason: 'otherWd', wd: marker.wd, wikidata: item.qid });
        continue;
      } else if (marker.wd !== item.qid && !yearFits(marker, item)) {
        // Same title, but its year lies outside the item's: another entity.
        if (!conflicts.has(item.markerId)) {
          conflicts.set(item.markerId, { _id: item.markerId, reason: 'yearOutside', wd: marker.wd ?? null, wikidata: item.qid, year: marker.year, wikidataYears: [item.year, item.end ?? item.yearTo ?? null] });
        }
        continue;
      } else if (!completes.has(item.markerId)) {
        const add = missingFields(marker, item);
        const entry = {
          _id: item.markerId, type: marker.type, year: marker.year ?? null, cooBefore: marker.coo ?? null, wd: item.qid, fields: Object.keys(add), add
        };
        // A marker without this wd is matched by its title alone: the dry run
        // lists each with its name and year beside Wikidata's to check.
        if (marker.wd !== item.qid) {
          entry.review = { name: marker.name ?? null, wikidataName: item.ln.en || item.enwiki, wikidataYear: item.year, wikidataEnd: item.end };
        }
        if (item.multi) entry.multi = item.multi;
        completes.set(item.markerId, entry);
      }
      if (linkedIds.has(item.markerId)) counts.alreadyLinked += 1;
      else {
        rulerLinks += 1;
        linkedIds.add(item.markerId);
        newEntries.push([item.markerId, LINK_TYPE]);
        links.push({ ruler: ruler.id, source: RULER_REF(ruler.id), target: `0:${item.markerId}`, type1: LINK_TYPE, type2: LINK_TYPE });
      }
    }
    const before = (linked.markers || []).length + (linked.metadata || []).length;
    const linkItemBytes = Buffer.byteLength(JSON.stringify({
      entityRef: RULER_REF(ruler.id), markers: [...(linked.markers || []), ...newEntries], metadata: linked.metadata || []
    }));
    if (linkItemBytes > LINK_ITEM_WARN_BYTES) counts.largeLinkItems += 1;
    if (linkItemBytes > LINK_ITEM_MAX_BYTES) counts.tooLargeLinkItems += 1;
    rulerReports.push({
      id: ruler.id, title: ruler.title, qid: ruler.qid, from: ruler.lifetime.from, to: ruler.lifetime.to,
      kept: ruler.kept, selected: selected.length, ambiguous: rulerAmbiguous, links: rulerLinks,
      keptPeople: ruler.byKind.person.kept, keptBattles: ruler.byKind.battle.kept,
      selectedPeople: ruler.byKind.person.selected, selectedBattles: ruler.byKind.battle.selected,
      linksBefore: before, linksAfter: before + rulerLinks, linkItemBytes
    });
  }

  const createList = [...creates.values()];
  const completeList = [...completes.values()];
  counts.create = createList.length;
  counts.createPeople = createList.filter(c => c.marker.type === 'wp').length;
  counts.createBattles = createList.filter(c => c.marker.type === 'wb').length;
  counts.complete = completeList.filter(c => c.fields.length).length;
  counts.completeUnchanged = completeList.length - counts.complete;
  counts.conflicts = conflicts.size;
  counts.conflictsYear = [...conflicts.values()].filter(c => c.reason === 'yearOutside').length;
  counts.review = completeList.filter(c => c.review).length;
  counts.multi = createList.filter(c => c.multi).length + completeList.filter(c => c.multi).length;
  counts.links = links.length;
  // What the writes cost (docs/WIKIDATA_IMPORT.md, Cost): the items written, not the links.
  counts.linkTargets = new Set(links.map(l => l.target)).size;
  counts.linkSources = new Set(links.map(l => l.source)).size;
  // Each ruler's item is written in parts of MAX_GUARDS markers, each part
  // after a consistent read of the item of its own (Kiro, api-fixes-final-4).
  const addsBySource = new Map();
  links.forEach(l => addsBySource.set(l.source, (addsBySource.get(l.source) || 0) + 1));
  counts.rulerItemParts = [...addsBySource.values()].reduce((sum, n) => sum + Math.ceil(n / MAX_GUARDS), 0);
  counts.createBytes = createList.reduce((sum, c) => sum + Buffer.byteLength(JSON.stringify(c.marker)), 0);
  counts.rulerItemBytes = rulerReports.filter(r => r.links > 0).reduce((sum, r) => sum + r.linkItemBytes, 0);
  return {
    counts,
    rulers: rulerReports,
    skipped,
    creates: createList,
    completes: completeList,
    conflicts: [...conflicts.values()],
    ambiguous: [...ambiguous.values()],
    links,
    wikidata: client.stats ? { ...client.stats } : undefined,
    // What the write mode backs up as read: the markers it completes and
    // the links items of the rulers. Not in the report.
    read: {
      markers: completeList.filter(c => c.fields.length).map(c => existing.get(c._id)),
      links: linkItems
    }
  };
}

// ---------------------------------------------------------------- output

export function printPlan(p, { all = false, log = console.log } = {}) {
  const c = p.counts;
  const first = list => (all ? list : list.slice(0, 20));
  const more = list => (!all && list.length > 20 ? `  ... and ${list.length - 20} more (--all lists them)` : null);
  log(`Rulers: ${c.rulers} (${c.unknownRulers} unknown, ${c.noWikiTitle} without a wiki title, ${c.noLifetime} without influence years, ${c.noWikidataItem} without a Wikidata item).`);
  log(`Candidates: ${c.candidates} (${c.candidatesPeople} people, ${c.candidatesBattles} battles); left out: ${c.noPicture} without a picture, ${c.noYear} without a year, ${c.outsideLifetime} outside the ruler's lifetime, ${c.noCoordinates} without coordinates, ${c.noEnglishArticle} without an English article, ${c.beyondTop} beyond the best known ${MAX_PER_RULER} people or ${MAX_PER_RULER} battles of a ruler (${c.beyondTopPeople} people, ${c.beyondTopBattles} battles). People read without the sitelink cutoff for ${c.fullPeopleQueries} Wikidata items.`);
  log(`Selected: ${c.selected} (${c.selectedPeople} people, ${c.selectedBattles} battles). Create: ${c.create} (${c.createPeople} wp, ${c.createBattles} wb). Complete: ${c.complete} (${c.completeUnchanged} have every field already, ${c.review} matched by title alone, ${c.conflicts} conflicts, ${c.conflictsYear} of them by year). Several values in Wikidata: ${c.multi}. Links to add: ${c.links} (${c.alreadyLinked} linked already; ${c.linkTargets} marker links items and ${c.linkSources} ruler links items to write, the latter in ${c.rulerItemParts} parts). Ambiguous, left out: ${c.ambiguous}. Link items over ${LINK_ITEM_WARN_BYTES} bytes: ${c.largeLinkItems} (${c.tooLargeLinkItems} over ${LINK_ITEM_MAX_BYTES}, which the write mode refuses).`);
  log(`Sizes: new markers ${c.createBytes} bytes in all, ruler links items after the import ${c.rulerItemBytes} bytes in all.`);
  if (p.wikidata) log(`Wikidata: ${p.wikidata.requests} requests, ${p.wikidata.cacheHits} from the cache, ${p.wikidata.retries} retries.`);
  const section = (title, list, line) => {
    if (!list.length) return;
    log(`\n${title}:`);
    first(list).forEach(entry => log(`  ${line(entry)}`));
    const rest = more(list);
    if (rest) log(rest);
  };
  section('Create', p.creates, ({ marker, rulers }) => `${marker.type} ${marker._id} (${marker.wd}, ${marker.year}${marker.end !== undefined ? `-${marker.end}` : ''}) for ${rulers.join(', ')}`);
  section('Complete', p.completes.filter(e => e.fields.length), e => `${e._id} (${e.type}, ${e.wd}): ${e.fields.join(', ')}`);
  // An existing marker that gets coordinates may then show on the map: always listed in full.
  const cooCompletes = p.completes.filter(e => e.fields.includes('coo'));
  if (cooCompletes.length) {
    log(`\nExisting markers that get coordinates (check each; they may show on the map there): ${cooCompletes.length}`);
    cooCompletes.forEach(e => log(`  ${e._id} (${e.type}, year ${e.year}): ${JSON.stringify(e.cooBefore)} -> ${JSON.stringify(e.add.coo)}`));
  }
  // An existing marker without this wd is matched by its article title alone: always listed in full.
  const review = p.completes.filter(e => e.review);
  if (review.length) {
    log(`\nExisting markers matched by their title alone (check each: the same person or battle? They get wd, the fields and the link): ${review.length}`);
    review.forEach(e => log(`  ${e._id} (${e.type}, year ${e.year}, ${JSON.stringify(e.review.name)}) = ${e.wd} (${JSON.stringify(e.review.wikidataName)}, ${e.review.wikidataYear}${e.review.wikidataEnd !== null ? `-${e.review.wikidataEnd}` : ''}): ${e.fields.join(', ')}`));
  }
  section('Several values in Wikidata (a new marker takes the lowest year and year of death and the first coordinate and picture in sort order; an existing one gets none of these fields)',
    [...p.creates.filter(e => e.multi).map(e => ({ _id: e.marker._id, wd: e.marker.wd, multi: e.multi, what: 'create' })),
      ...p.completes.filter(e => e.multi).map(e => ({ _id: e._id, wd: e.wd, multi: e.multi, what: 'complete' }))],
    e => `${e.what} ${e._id} (${e.wd}): ${e.multi.join(', ')}`);
  section('Conflicts (left as they are)', p.conflicts, e => (e.reason === 'yearOutside'
    ? `${e._id}: year ${e.year} outside Wikidata's ${e.wikidataYears.filter(y => y !== null).join('-')} (${e.wikidata}${e.wd ? `, marker ${e.wd}` : ''})`
    : `${e._id}: marker ${e.wd}, Wikidata ${e.wikidata}`));
  section('Ambiguous (left out)', p.ambiguous || [], e => `${e._id}: ${e.reason} (${e.qids.join(', ')}; ${e.kinds.join(', ')}) for ${e.rulers.join(', ')}`);
  section(`Link items over ${LINK_ITEM_WARN_BYTES} bytes (DynamoDB limit 400 KB)`, p.rulers.filter(r => r.linkItemBytes > LINK_ITEM_WARN_BYTES), r => `${r.id}: ${r.linkItemBytes} bytes, ${r.linksBefore} -> ${r.linksAfter} links`);
  section('Links', p.links, l => `${l.source} -> ${l.target} (${l.type1})`);
  section('Skipped rulers', p.skipped, s => `${s.id}${s.title ? ` (${s.title})` : ''}: ${s.reason}`);
}

/**
 * Writes the report. A write run's report is written after the run, with
 * what it did in `apply` (backup, journal, counts, what it skipped, the
 * links it wrote, the error), also for a refused or stopped run.
 */
export function writeReport(p, { root = path.join(ROOT, 'reports'), now = new Date(), dryRun = true, outcome } = {}) {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, `${now.toISOString().replace(/[:.]/g, '-')}-${REPORT_KIND}.json`);
  const report = { ...p };
  delete report.read;
  const content = { kind: REPORT_KIND, createdAt: now.toISOString(), dryRun, ...report, ...(outcome ? { apply: outcome } : {}) };
  fs.writeFileSync(file, `${JSON.stringify(content, null, 1)}\n`, { flag: 'wx' });
  return file;
}

/** What a plan writes, as its report has it: compared with the approved dry run. */
const writesOf = p => JSON.stringify({ creates: p.creates, completes: p.completes, links: p.links });

/**
 * Why the plan of a write run is not the one of the approved dry run report
 * `file`, or null: --apply writes only what was checked (Kiro, api-import-full).
 */
export function approvalOf(p, file) {
  let report;
  try {
    report = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return `--approved ${file} cannot be read: ${error.message}`;
  }
  if (report?.kind !== REPORT_KIND || report.dryRun !== true) return `--approved ${file} is not the report of a dry run of this import`;
  if (writesOf(report) !== writesOf(JSON.parse(JSON.stringify(p)))) {
    return `the plan differs from the approved dry run ${file} (Wikidata's answers or the tables changed since): do the dry run again, check it and approve that report`;
  }
  return null;
}

// ---------------------------------------------------------------- write mode

export const BACKUP_KIND = 'import-wikidata-story-backup';
const RESOURCES = ['markers', 'metadata'];
const ORIGIN = 'wikidata';
const NEW_TYPES = ['wp', 'wb'];
export const APPLY_NEEDS_CONFIRM = '--apply writes to the tables and needs --confirm as well. Nothing was read or written.';
export const REVERT_NEEDS_CONFIRM = '--revert writes to the tables and needs --confirm as well. Nothing was read or written.';
export const APPLY_NEEDS_APPROVED = '--apply needs --approved <report>, the report of the dry run you checked. Nothing was read or written.';

const isConditionFailure = error => error?.name === 'ConditionalCheckFailedException';
const SLOTS = ['markers', 'metadata'];
const slotOf = ref => (ref.startsWith('0:') ? 'markers' : 'metadata');
/** The entry of `ref` in a links item ({ markers, metadata }), or null. */
const entryOf = (item, ref) => ((item && item[slotOf(ref)]) || []).find(entry => entry[0] === ref.substring(2)) || null;
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const snapshotOf = item => ({ markers: item.markers, metadata: item.metadata });
/** The item writeLinkItem puts for `ref`: what it read (`raw`, also attributes it does not change) with `snapshot`'s lists. */
const linkItemOf = (ref, raw, snapshot) => ({ ...(raw || {}), entityRef: ref, markers: snapshot.markers, metadata: snapshot.metadata });
const linkItemSize = (ref, raw, snapshot) => Buffer.byteLength(JSON.stringify(linkItemOf(ref, raw, snapshot)));

/**
 * `snapshot` with `other` listed as `type` (undefined: [id], as links added
 * before 2026-12-09 are): set in place, else added at the end.
 */
function withEntry(snapshot, other, type) {
  const slot = slotOf(other);
  const id = other.substring(2);
  const list = [...snapshot[slot]];
  const entry = type === undefined ? [id] : [id, type];
  const i = list.findIndex(e => e[0] === id);
  if (i === -1) list.push(entry);
  else list[i] = entry;
  return { ...snapshot, [slot]: list };
}

const withoutEntry = (snapshot, other) => ({ ...snapshot, [slotOf(other)]: snapshot[slotOf(other)].filter(entry => entry[0] !== other.substring(2)) });

const fsyncDir = (dir) => {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
};

/**
 * Writes `text` to `file` so that it survives a crash of the machine once
 * this returns: into a temporary file (0600) that is fsynced, then linked to
 * `file` (fails when it exists: never overwrites), then the folder is fsynced.
 */
function writeDurable(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, file);
  } finally {
    fs.unlinkSync(tmp);
  }
  fsyncDir(path.dirname(file));
}

/** The journal of the backup `file`: what the run committed, one JSON line per write. */
export const journalOf = file => file.replace(/\.json$/, '.journal');

/**
 * Writes the backup to <root>/<timestamp>-import-wikidata-story-backup.json
 * (0600, never overwrites, fsynced with its folder; inside a git work tree
 * only where gitignored).
 */
export function writeBackup(content, { root = process.env.EDGE_BACKUP_DIR || path.join(ROOT, 'infra/backups'), now = new Date() } = {}) {
  const dir = fs.realpathSync(root);
  checkIgnored(dir);
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = path.join(dir, `${stamp}-${BACKUP_KIND}.json`);
  const backup = { kind: BACKUP_KIND, markersTable: Marker.tableName, linksTable: linksStore.LINKS_TABLE, createdAt: now.toISOString(), ...content };
  writeDurable(file, `${JSON.stringify(backup, null, 1)}\n`);
  return file;
}

/**
 * Opens the journal of a backup (0600, new, fsynced with its folder). Each
 * write of the run is journaled before it is sent (`start`) and after its
 * answer (`outcome`), each line fsynced, so the revert undoes only what this
 * run committed: a write another writer made first is never in it, and a
 * write whose answer the run did not see (a crash) is left for a check by
 * hand (Kiro, api-import-full).
 */
function openJournal(backupFile) {
  const file = journalOf(backupFile);
  const fd = fs.openSync(file, 'wx', 0o600);
  fs.fsyncSync(fd);
  fsyncDir(path.dirname(file));
  return {
    file,
    add(entry) {
      fs.writeSync(fd, `${JSON.stringify(entry)}\n`);
      fs.fsyncSync(fd);
    },
    close: () => fs.closeSync(fd)
  };
}

/**
 * The journal of a backup as { created, completed, linked, uncertain }:
 * the ids created and completed, the link entries written per links item
 * (ref -> Set of the other refs), and what was started without an answer or
 * answered 'already' (written before: by this run or another writer).
 * A last line cut off by a crash is left out; any other bad line fails.
 */
function readJournal(backupFile) {
  const file = journalOf(backupFile);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const entries = [];
  lines.forEach((line, i) => {
    try {
      entries.push(JSON.parse(line));
    } catch {
      if (i < lines.length - 1) throw new Error(`${file}: line ${i + 1} is not JSON`);
    }
  });
  const journal = { created: new Set(), completed: new Set(), linked: new Map(), uncertain: [] };
  const open = new Map();
  const keyOf = e => `${e.step} ${e.step === 'links' ? e.ref : e._id} ${(e.others || []).join(' ')}`;
  for (const e of entries) {
    const known = isPlainObject(e) && ['create', 'complete', 'links'].includes(e.step)
      && (e.step === 'links' ? typeof e.ref === 'string' && Array.isArray(e.others) && e.others.every(o => typeof o === 'string') : typeof e._id === 'string');
    if (!known || (e.at !== 'start' && typeof e.outcome !== 'string')) throw new Error(`${file}: ${JSON.stringify(e)} is not an entry of this import`);
    const key = keyOf(e);
    if (e.at === 'start') {
      open.set(key, e);
      continue;
    }
    open.delete(key);
    if (e.outcome === 'already') journal.uncertain.push({ ...e, why: 'found written already (by this run, or by another writer first)' });
    if (e.outcome !== 'written') continue;
    if (e.step === 'create') journal.created.add(e._id);
    else if (e.step === 'complete') journal.completed.add(e._id);
    else journal.linked.set(e.ref, new Set([...(journal.linked.get(e.ref) || []), ...e.others]));
  }
  for (const e of open.values()) journal.uncertain.push({ ...e, why: 'the run stopped before the answer of this write' });
  return journal;
}

async function readMarker(client, id) {
  const { Item } = await client.send(new GetCommand({ TableName: Marker.tableName, Key: { _id: id }, ConsistentRead: true }));
  return Item || null;
}

/** A chronas-links item, read with ConsistentRead: { exists, markers, metadata, raw }. */
async function readLinkItem(client, ref) {
  const { Item } = await client.send(new GetCommand({ TableName: linksStore.LINKS_TABLE, Key: { entityRef: ref }, ConsistentRead: true }));
  return { exists: Boolean(Item), markers: Item?.markers || [], metadata: Item?.metadata || [], raw: Item || null };
}

/**
 * Writes `after` as the links item of `ref` while the item is still `before`
 * (a readLinkItem result): a consistent read must find it as it was, and the
 * put (or the delete of an item left empty) is conditional on its existence
 * and on each attribute it had (both lists compared in full), so any change
 * in between fails the write. The whole item is written once, not once per
 * entry. With `guards` (ConditionChecks of markers, at most
 * MAX_GUARDS), the write and those checks are one transaction: the markers
 * are linked only while they are as checked.
 * @returns {Promise<{ outcome: 'written'|'unchanged'|'changed'|'marker', failed: number[] }>}
 *   'marker': the guards at the indexes `failed` failed, nothing was written
 */
async function writeLinkItem(client, ref, before, after, guards = []) {
  const done = (outcome, failed = []) => ({ outcome, failed });
  if (isDeepStrictEqual(snapshotOf(before), after)) return done('unchanged');
  const current = await readLinkItem(client, ref);
  if (current.exists !== before.exists || !isDeepStrictEqual(snapshotOf(current), snapshotOf(before))) return done('changed');
  const names = { '#ref': 'entityRef' };
  const values = {};
  const conditions = [current.exists ? 'attribute_exists(#ref)' : 'attribute_not_exists(#ref)'];
  if (current.exists) {
    const fields = [...new Set([...SLOTS, ...Object.keys(current.raw)])].filter(field => field !== 'entityRef');
    fields.forEach((field, i) => {
      names[`#s${i}`] = field;
      if (current.raw[field] === undefined) conditions.push(`attribute_not_exists(#s${i})`);
      else if (current.raw[field] === null) {
        conditions.push(`attribute_type(#s${i}, :null)`);
        values[':null'] = 'NULL';
      } else {
        conditions.push(`#s${i} = :o${i}`);
        values[`:o${i}`] = current.raw[field];
      }
    });
  }
  const condition = {
    ConditionExpression: conditions.join(' AND '),
    ExpressionAttributeNames: names,
    ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {})
  };
  const empty = !after.markers.length && !after.metadata.length;
  const write = empty
    ? { Delete: { TableName: linksStore.LINKS_TABLE, Key: { entityRef: ref }, ...condition } }
    : { Put: { TableName: linksStore.LINKS_TABLE, Item: linkItemOf(ref, current.raw, after), ...condition } };
  try {
    if (guards.length) await client.send(new TransactWriteCommand({ TransactItems: [...guards.map(guard => ({ ConditionCheck: guard })), write] }));
    else await client.send(empty ? new DeleteCommand(write.Delete) : new PutCommand(write.Put));
    return done('written');
  } catch (error) {
    if (isConditionFailure(error)) return done('changed');
    if (error?.name !== 'TransactionCanceledException') throw error;
    const reasons = error.CancellationReasons || [];
    const failed = guards.map((_, i) => i).filter(i => reasons[i]?.Code === 'ConditionalCheckFailed');
    if (failed.length) return done('marker', failed);
    if (reasons[guards.length]?.Code === 'ConditionalCheckFailed') return done('changed');
    throw error;
  }
}

// TransactWriteItems takes 100 actions: the checks of 99 markers and the write.
export const MAX_GUARDS = 99;

/** The ConditionCheck that `id` exists with the wd it was seen with (absent, null or a QID). */
function markerGuard(id, wd) {
  const names = { '#id': '_id', '#wd': 'wd' };
  if (wd === undefined) return { TableName: Marker.tableName, Key: { _id: id }, ConditionExpression: 'attribute_exists(#id) AND attribute_not_exists(#wd)', ExpressionAttributeNames: names };
  return {
    TableName: Marker.tableName,
    Key: { _id: id },
    ConditionExpression: wd === null ? 'attribute_exists(#id) AND attribute_type(#wd, :wd)' : 'attribute_exists(#id) AND #wd = :wd',
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: { ':wd': wd === null ? 'NULL' : wd }
  };
}

/**
 * Puts a new marker unless one with its `_id` exists.
 * @returns {Promise<'written'|'already'|'skipped'>} 'already': the marker
 *   there is this import's (a put sent twice whose answer was lost);
 *   'skipped': another marker has the `_id`.
 */
async function createMarker(client, marker) {
  try {
    await client.send(new PutCommand({
      TableName: Marker.tableName,
      Item: marker,
      ConditionExpression: 'attribute_not_exists(#id)',
      ExpressionAttributeNames: { '#id': '_id' }
    }));
    return 'written';
  } catch (error) {
    if (!isConditionFailure(error)) throw error;
  }
  const item = await readMarker(client, marker._id);
  return item && item.origin === ORIGIN && item.wd === marker.wd ? 'already' : 'skipped';
}

/**
 * Sets the fields of `add` on an existing marker, each only while it is as
 * it was read (absent, or the invalid coo that was read), and only while the
 * marker's wd is `qid` (when `add` does not set it). Never year or type.
 * @returns {Promise<'written'|'already'|'skipped'>}
 */
async function completeMarker(client, read, add, qid) {
  const names = { '#id': '_id' };
  const values = {};
  const sets = [];
  const conditions = ['attribute_exists(#id)'];
  Object.keys(add).forEach((field, i) => {
    names[`#f${i}`] = field;
    values[`:v${i}`] = add[field];
    sets.push(`#f${i} = :v${i}`);
    const before = read[field];
    if (before === undefined) conditions.push(`attribute_not_exists(#f${i})`);
    else if (before === null) {
      conditions.push(`attribute_type(#f${i}, :null)`);
      values[':null'] = 'NULL';
    } else {
      conditions.push(`#f${i} = :o${i}`);
      values[`:o${i}`] = before;
    }
  });
  if (!Object.hasOwn(add, 'wd')) {
    names['#wd'] = 'wd';
    values[':wd'] = qid;
    conditions.push('#wd = :wd');
  }
  try {
    await client.send(new UpdateCommand({
      TableName: Marker.tableName,
      Key: { _id: read._id },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ConditionExpression: conditions.join(' AND '),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values
    }));
    return 'written';
  } catch (error) {
    if (!isConditionFailure(error)) throw error;
  }
  const item = await readMarker(client, read._id);
  return item && item.wd === qid && Object.entries(add).every(([field, v]) => isDeepStrictEqual(item[field], v)) ? 'already' : 'skipped';
}

/** Why a plan cannot be written, or null. */
function refusalOf(p) {
  const read = new Set((p.read?.markers || []).map(m => m && m._id));
  for (const c of p.completes.filter(e => e.fields.length)) {
    const bad = Object.keys(c.add).filter(field => !COMPLETABLE_FIELDS.includes(field));
    if (bad.length) return `${c._id}: the import never sets ${bad.join(', ')} of an existing marker`;
    if (!read.has(c._id)) return `${c._id}: the marker as read is missing from the plan`;
  }
  for (const { marker } of p.creates) {
    if (!NEW_TYPES.includes(marker.type) || marker.origin !== ORIGIN || !QID.test(marker.wd)) return `${marker._id}: not a new marker of this import`;
  }
  const planned = new Set([...p.creates.map(({ marker }) => marker._id), ...p.completes.map(c => c._id)]);
  for (const l of p.links) {
    if (!l.source.startsWith(RULER_REF('')) || !l.target.startsWith('0:') || !planned.has(l.target.substring(2)) || l.type1 !== LINK_TYPE || l.type2 !== LINK_TYPE) {
      return `${l.source} -> ${l.target}: not a link of this import`;
    }
  }
  const tooLarge = (p.rulers || []).filter(r => r.linkItemBytes > LINK_ITEM_MAX_BYTES).map(r => r.id);
  if (tooLarge.length) return `the links item of ${tooLarge.join(', ')} would be over ${LINK_ITEM_MAX_BYTES} bytes`;
  return null;
}

/**
 * Writes a plan: first the backup (the markers it completes as read, the
 * new markers in full, the links item of each ruler and marker a link
 * changes, read again with ConsistentRead just before, and the links it
 * adds), then the new markers, the missing fields and the links. Writes
 * nothing when the backup fails or a links item would be over
 * LINK_ITEM_MAX_BYTES. A marker whose condition fails is skipped and
 * reported; a marker is linked only while it exists with no wd or the
 * planned one, checked in one transaction with the write of the marker's
 * links item and again with the write of the ruler's item. The backup is
 * read back as --revert reads it before the first write. The links: each
 * marker's item first (written once), then each ruler's item (once per part
 * of MAX_GUARDS markers; writeLinkItem), so a stopped run leaves at most a marker that names its
 * ruler, which the next run completes. Any other error stops the run and is
 * returned with what was done.
 * Every write is journaled (openJournal) next to the backup.
 * `linkAttempts` counts the calls of writeLinkItem that read the item (each
 * one consistent read and, unless the item changed, one transaction).
 * @returns {Promise<{ created: number, completed: number, linked: number, linkItems: number, linkAttempts: number,
 *   already: string[], skipped: { _id: string, step: string }[], writtenLinks: { source: string, target: string }[],
 *   backup: string|null, journal: string|null, error: Error|null }>}
 */
export async function apply(p, { client = getDocClient(), log = console.log, backupRoot, now } = {}) {
  const result = { created: 0, completed: 0, linked: 0, linkItems: 0, linkAttempts: 0, already: [], skipped: [], writtenLinks: [], backup: null, journal: null, error: null };
  const completes = p.completes.filter(c => c.fields.length);
  if (!p.creates.length && !completes.length && !p.links.length) {
    log('Nothing to change.');
    return result;
  }
  const refusal = refusalOf(p);
  if (refusal) return { ...result, error: new Error(`Refusing to write anything: ${refusal}`) };

  const linkItems = new Map();
  try {
    for (const link of p.links) {
      for (const ref of [link.source, link.target]) {
        if (!linkItems.has(ref)) linkItems.set(ref, await readLinkItem(client, ref));
      }
    }
  } catch (error) {
    return { ...result, error: new Error(`Reading the links items failed, nothing written: ${error.message}`) };
  }
  // A link the ruler's item lists by now (in any type) is left as it is.
  const links = p.links.filter(link => !entryOf(linkItems.get(link.source), link.target));
  const final = new Map([...linkItems].map(([ref, item]) => [ref, snapshotOf(item)]));
  for (const link of links) {
    final.set(link.source, withEntry(final.get(link.source), link.target, link.type1));
    final.set(link.target, withEntry(final.get(link.target), link.source, link.type2));
  }
  const tooLarge = [...final].filter(([ref, item]) => linkItemSize(ref, linkItems.get(ref).raw, item) > LINK_ITEM_MAX_BYTES).map(([ref]) => ref);
  if (tooLarge.length) return { ...result, error: new Error(`Refusing to write anything: the links item of ${tooLarge.join(', ')} would be over ${LINK_ITEM_MAX_BYTES} bytes`) };

  try {
    result.backup = writeBackup({
      creates: p.creates.map(({ marker }) => marker),
      completes: completes.map(c => ({ _id: c._id, wd: c.wd, add: c.add })),
      markers: p.read.markers,
      links: Object.fromEntries([...linkItems].map(([ref, item]) => [ref, snapshotOf(item)])),
      addLinks: p.links.map(({ source, target, type1, type2 }) => ({ source, target, type1, type2 }))
    }, { ...(backupRoot ? { root: backupRoot } : {}), ...(now ? { now } : {}) });
  } catch (error) {
    return { ...result, error: new Error(`No backup, nothing written: ${error.message}`) };
  }
  log(`Backup: ${result.backup}`);
  // --revert must take it: checked as the revert will, before the first write.
  try {
    readBackup(result.backup);
  } catch (error) {
    return { ...result, error: new Error(`The backup would not revert, nothing written: ${error.message}`) };
  }

  let journal;
  try {
    journal = openJournal(result.backup);
  } catch (error) {
    return { ...result, error: new Error(`No journal, nothing written: ${error.message}`) };
  }
  result.journal = journal.file;
  // Journaled before it is sent and after its answer: --revert undoes only what is journaled as written.
  const journaled = async (entry, write) => {
    journal.add({ ...entry, at: 'start' });
    const answer = await write();
    journal.add({ ...entry, outcome: typeof answer === 'string' ? answer : answer.outcome });
    if (entry.step === 'links' && answer.outcome !== 'unchanged') result.linkAttempts += 1;
    return answer;
  };

  const readById = new Map(p.read.markers.map(m => [m._id, m]));
  const qidOf = new Map([...p.creates.map(({ marker }) => [marker._id, marker.wd]), ...p.completes.map(c => [c._id, c.wd])]);
  // The wd each marker to link was seen with: written by this run, or read again.
  const seenWd = new Map();
  const noLink = new Set();
  const summary = () => `${result.created} markers created, ${result.completed} completed, ${result.linked} links added (${result.linkItems} links items written in ${result.linkAttempts} attempts), ${result.already.length} written already, ${result.skipped.length} skipped`;
  const skip = (id, step, reason) => {
    result.skipped.push({ _id: id, step });
    log(`  skipped ${step} ${id}: ${reason}`);
  };
  const guardOf = target => markerGuard(target.substring(2), seenWd.get(target.substring(2)));
  try {
    for (const { marker } of p.creates) {
      const outcome = await journaled({ step: 'create', _id: marker._id }, () => createMarker(client, marker));
      if (outcome === 'written') result.created += 1;
      else if (outcome === 'already') result.already.push(marker._id);
      else {
        noLink.add(marker._id);
        skip(marker._id, 'create', 'a marker with this _id exists that the import did not create (no link either)');
      }
      if (outcome !== 'skipped') seenWd.set(marker._id, marker.wd);
    }
    for (const c of completes) {
      const outcome = await journaled({ step: 'complete', _id: c._id }, () => completeMarker(client, readById.get(c._id), c.add, c.wd));
      if (outcome === 'written') result.completed += 1;
      else if (outcome === 'already') result.already.push(c._id);
      else skip(c._id, 'complete', `the marker changed since it was read or is gone (${c.fields.join(', ')} not set)`);
      if (outcome !== 'skipped') seenWd.set(c._id, c.wd);
    }
    // Any other marker is read again: linked only while it exists and has no wd or the planned one.
    for (const id of new Set(links.map(link => link.target.substring(2)))) {
      if (seenWd.has(id) || noLink.has(id)) continue;
      const marker = await readMarker(client, id);
      const wd = marker?.wd;
      if (!marker) skip(id, 'link', 'the marker is gone (no link)');
      else if (wd !== undefined && wd !== null && wd !== qidOf.get(id)) skip(id, 'link', `the marker has wd ${wd} now, not ${qidOf.get(id)} (no link)`);
      else {
        seenWd.set(id, wd);
        continue;
      }
      noLink.add(id);
    }

    const byRef = (list, key) => list.reduce((map, link) => map.set(link[key], [...(map.get(link[key]) || []), link]), new Map());
    const markerFailed = new Set();
    for (const [ref, list] of byRef(links.filter(link => !noLink.has(link.target.substring(2))), 'target')) {
      const after = list.reduce((item, link) => withEntry(item, link.source, link.type2), snapshotOf(linkItems.get(ref)));
      // One transaction with the check that the marker is still as seen.
      const { outcome } = await journaled({ step: 'links', ref, others: list.map(link => link.source) },
        () => writeLinkItem(client, ref, linkItems.get(ref), after, [guardOf(ref)]));
      if (outcome === 'written') result.linkItems += 1;
      else if (outcome === 'changed') {
        markerFailed.add(ref);
        skip(ref, 'link', `its links item changed since the backup (${list.length} links not added; run the import again)`);
      } else if (outcome === 'marker') {
        markerFailed.add(ref);
        skip(ref.substring(2), 'link', 'the marker is gone or its wd changed just before the link (no link)');
      }
    }
    // Each ruler's item: in transactions with the checks of the markers it
    // adds (MAX_GUARDS a time), so the ruler names a marker only while it
    // exists with the wd it was linked with (Kiro, api-import-full).
    for (const [ref, list] of byRef(links.filter(link => !noLink.has(link.target.substring(2)) && !markerFailed.has(link.target)), 'source')) {
      let before = linkItems.get(ref);
      let rest = list;
      while (rest.length) {
        let chunk = rest.slice(0, MAX_GUARDS);
        rest = rest.slice(MAX_GUARDS);
        let answer = null;
        let after;
        while (chunk.length && !answer) {
          after = chunk.reduce((item, link) => withEntry(item, link.target, link.type1), snapshotOf(before));
          const current = chunk;
          const { outcome, failed } = await journaled({ step: 'links', ref, others: current.map(link => link.target) },
            () => writeLinkItem(client, ref, before, after, current.map(link => guardOf(link.target))));
          if (outcome !== 'marker') answer = outcome;
          else {
            failed.forEach(i => skip(current[i].target.substring(2), 'link', `the marker is gone or its wd changed before ${ref} was written (its own links item names the ruler; no link from the ruler)`));
            chunk = current.filter((_, i) => !failed.includes(i));
          }
        }
        if (answer === 'changed') {
          skip(ref, 'link', `its links item changed since the backup (${chunk.length + rest.length} links not added; the markers name the ruler already; run the import again)`);
          break;
        }
        if (!answer) continue;
        if (answer === 'written') result.linkItems += 1;
        result.linked += chunk.length;
        chunk.forEach(link => result.writtenLinks.push({ source: ref, target: link.target }));
        before = { exists: true, markers: after.markers, metadata: after.metadata, raw: linkItemOf(ref, before.raw, after) };
      }
    }
  } catch (error) {
    journal.close();
    log(`Stopped: ${summary()}. Run the import again to continue.`);
    return { ...result, error };
  }
  journal.close();
  log(`${summary()}.`);
  return result;
}

// What a backup may hold: the values this import writes, and what it read
// (link entries [id, type], or [id] as links added before 2026-12-09 are).
const isEntry = e => Array.isArray(e) && typeof e[0] === 'string' && (e.length === 1 || (e.length === 2 && typeof e[1] === 'string'));
const isEntryList = list => Array.isArray(list) && list.every(isEntry);
const isUnique = list => new Set(list).size === list.length;
const isLinkSnapshot = item => isPlainObject(item) && isEntryList(item.markers) && isEntryList(item.metadata);
const isYear = year => Number.isInteger(year) && Math.abs(year) <= MAX_YEAR;
const IMPORTED = {
  ln: ln => isPlainObject(ln) && Object.entries(ln).every(([lang, name]) => APP_LANGUAGES.includes(lang) && typeof name === 'string' && name.length > 0 && name.length <= MAX_NAME_LENGTH),
  end: isYear,
  wd: wd => QID.test(wd),
  img: img => typeof img === 'string' && img.startsWith('https://upload.wikimedia.org/wikipedia/commons/') && img.length <= MAX_IMG_LENGTH,
  coo: coo => Array.isArray(coo) && coo.length === 2 && Math.abs(coo[0]) <= 180 && Math.abs(coo[1]) <= 90
};
// The value read before: absent or null (missingFields), for coo also anything but a pair.
const wasMissing = (field, value) => value === undefined || value === null || (field === 'coo' && !(Array.isArray(value) && value.length === 2));

/**
 * Reads a backup of this script for these tables and checks every entry
 * before the first write. A backup is trusted input (the write mode writes
 * it 0600 into a gitignored folder): the checks catch a damaged or edited
 * file, they do not authenticate it.
 */
function readBackup(file) {
  let backup;
  try {
    backup = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code) throw error;
    backup = null;
  }
  const isList = Array.isArray;
  if (backup?.kind !== BACKUP_KIND || ![backup.creates, backup.completes, backup.markers, backup.addLinks].every(isList) || !isPlainObject(backup.links)) {
    throw new Error(`${file} is not a ${BACKUP_KIND} backup`);
  }
  if (backup.markersTable !== Marker.tableName || backup.linksTable !== linksStore.LINKS_TABLE) {
    throw new Error(`${file} is a backup of the tables ${JSON.stringify(backup.markersTable)} and ${JSON.stringify(backup.linksTable)}, not of ${Marker.tableName} and ${linksStore.LINKS_TABLE}`);
  }
  const bad = (what, entry) => new Error(`${file}: ${what} ${JSON.stringify(entry?._id ?? entry?.target ?? entry ?? null)} is not one of this import`);
  for (const c of backup.creates) {
    if (!isPlainObject(c) || typeof c._id !== 'string' || !c._id || !NEW_TYPES.includes(c.type) || c.origin !== ORIGIN || !QID.test(c.wd || '') || typeof c.name !== 'string' || !isYear(c.year)) throw bad('the new marker', c);
  }
  if (!backup.markers.every(m => isPlainObject(m) && typeof m._id === 'string') || new Set(backup.markers.map(m => m._id)).size !== backup.markers.length) {
    throw new Error(`${file}: the markers as read are not a list of markers`);
  }
  const readById = new Map(backup.markers.map(m => [m._id, m]));
  for (const c of backup.completes) {
    const fields = isPlainObject(c?.add) ? Object.keys(c.add) : [];
    const read = readById.get(c?._id);
    if (typeof c?._id !== 'string' || !QID.test(c.wd || '') || !fields.length || !read
      || fields.some(f => !COMPLETABLE_FIELDS.includes(f) || !IMPORTED[f](c.add[f]) || !wasMissing(f, read[f]))
      || (Object.hasOwn(c.add, 'wd') && c.add.wd !== c.wd)) throw bad('the completed marker', c);
  }
  if (!isUnique(backup.creates.map(c => c._id)) || !isUnique(backup.completes.map(c => c?._id))
    || backup.creates.some(c => readById.has(c._id))) throw new Error(`${file}: a marker is listed twice`);
  if (!isUnique(backup.addLinks.map(l => `${l?.source} ${l?.target}`))) throw new Error(`${file}: a link is listed twice`);
  for (const l of backup.addLinks) {
    if (typeof l?.source !== 'string' || !l.source.startsWith(RULER_REF('')) || typeof l.target !== 'string' || !l.target.startsWith('0:') || l.type1 !== LINK_TYPE || l.type2 !== LINK_TYPE) throw bad('the link', l);
    for (const ref of [l.source, l.target]) {
      if (!Object.hasOwn(backup.links, ref) || !isLinkSnapshot(backup.links[ref])) throw new Error(`${file}: the links item of ${JSON.stringify(ref)} as read is missing or not a links item`);
    }
  }
  return backup;
}

/** Removes (or sets back to the value read) one field while it has the imported value. */
async function revertField(client, id, field, imported, before) {
  const values = { ':imported': imported };
  let update = 'REMOVE #f';
  if (before !== undefined) {
    update = 'SET #f = :before';
    values[':before'] = before;
  }
  try {
    await client.send(new UpdateCommand({
      TableName: Marker.tableName,
      Key: { _id: id },
      UpdateExpression: update,
      ConditionExpression: 'attribute_exists(#id) AND #f = :imported',
      ExpressionAttributeNames: { '#id': '_id', '#f': field },
      ExpressionAttributeValues: values
    }));
    return true;
  } catch (error) {
    if (!isConditionFailure(error)) throw error;
    return false;
  }
}

/**
 * Deletes a new marker while it is exactly as the import created it: a
 * consistent read must find it unchanged and its links item empty, and the
 * delete is conditional on each of its fields, lists and maps compared in
 * full. DynamoDB cannot name in a condition an attribute another writer adds
 * after that read, nor guard the links item in the same write: the delete
 * returns the item as it was (ALL_OLD) and the links item is read again
 * after it, and when either changed, the marker is put back exactly as it
 * was (Kiro, api-import-full). A link added after that read is found by the
 * revert's last check (linkedAfterDelete).
 * @returns {Promise<string|null>} why it was left, or null
 */
async function deleteCreated(client, created) {
  const current = await readMarker(client, created._id);
  if (!current) return 'gone';
  if (!isDeepStrictEqual(current, created)) return 'changed since the import, or not a marker of this import';
  const ref = `0:${created._id}`;
  const linked = await readLinkItem(client, ref);
  if (linked.markers.length || linked.metadata.length) return 'links name it that the import did not add';
  const names = { '#id': '_id' };
  const values = {};
  const conditions = ['attribute_exists(#id)'];
  Object.entries(created).filter(([field]) => field !== '_id').forEach(([field, value], i) => {
    names[`#a${i}`] = field;
    values[`:a${i}`] = value === null ? 'NULL' : value;
    conditions.push(value === null ? `attribute_type(#a${i}, :a${i})` : `#a${i} = :a${i}`);
  });
  let old;
  try {
    ({ Attributes: old } = await client.send(new DeleteCommand({
      TableName: Marker.tableName,
      Key: { _id: created._id },
      ConditionExpression: conditions.join(' AND '),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_OLD'
    })));
  } catch (error) {
    if (!isConditionFailure(error)) throw error;
    return 'changed during the revert';
  }
  const was = old || created;
  const after = await readLinkItem(client, ref);
  const why = !isDeepStrictEqual(was, created) ? 'an attribute was added during the revert'
    : after.markers.length || after.metadata.length ? 'a link to it was added during the revert' : null;
  return why && (await putBack(client, was, why)).reason;
}

/** Puts a deleted marker back as it was, unless another marker has its _id by now. */
async function putBack(client, was, why) {
  try {
    await client.send(new PutCommand({ TableName: Marker.tableName, Item: was, ConditionExpression: 'attribute_not_exists(#id)', ExpressionAttributeNames: { '#id': '_id' } }));
    return { back: true, reason: `${why}; put back as it was` };
  } catch (error) {
    if (!isConditionFailure(error)) throw error;
    return { back: false, reason: `${why}, and another marker has its _id by now; the deleted one was ${JSON.stringify(was)}` };
  }
}

/**
 * The revert's last check: the links item of each marker it deleted is read
 * once more after all deletes, and a marker a link was added to meanwhile
 * (after deleteCreated's own read) is put back as it was. Without a write
 * freeze no read can close the window entirely: a link added after this
 * check names a marker that is gone, as an API link to any missing id does,
 * and getLinked leaves it out (Kiro, api-fixes-final-4).
 * @returns {Promise<{ _id: string, back: boolean, reason: string }[]>} the markers linked meanwhile
 */
async function linkedAfterDelete(client, deleted) {
  const found = [];
  for (const was of deleted) {
    const after = await readLinkItem(client, `0:${was._id}`);
    if (after.markers.length || after.metadata.length) {
      found.push({ _id: was._id, ...(await putBack(client, was, 'a link to it was added after it was deleted')) });
    }
  }
  return found;
}

/** Fails unless everything the journal names as written is in the backup. */
function checkJournal(backup, journal, file) {
  const creates = new Set(backup.creates.map(c => c._id));
  const completes = new Set(backup.completes.map(c => c._id));
  const pairs = new Set(backup.addLinks.flatMap(l => [`${l.source} ${l.target}`, `${l.target} ${l.source}`]));
  const bad = [...journal.created].find(id => !creates.has(id)) || [...journal.completed].find(id => !completes.has(id))
    || [...journal.linked].flatMap(([ref, others]) => [...others].map(other => `${ref} ${other}`)).find(pair => !pairs.has(pair));
  if (bad) throw new Error(`${journalOf(file)}: ${JSON.stringify(bad)} is not in its backup`);
}

/**
 * Undoes what the journal of a backup names as written by that run: each
 * link entry it wrote while it is the import's ('b'; an entry the item had
 * before is set back, one read and one conditional write per links item),
 * the fields it set (only where the value is still the imported one) and
 * the markers it created (only while they are as created, with their own
 * links item empty). A write the journal does not show as written (another
 * writer was first, or the run stopped before its answer) is left and
 * listed to check by hand. An error stops the revert and is returned with
 * what was done.
 */
export async function revert(file, { client = getDocClient(), log = console.log } = {}) {
  const backup = readBackup(file);
  const journal = readJournal(file);
  checkJournal(backup, journal, file);
  const result = { links: 0, fields: 0, deleted: 0, left: [], error: null };
  const leave = (what, reason) => {
    result.left.push(what);
    log(`  left ${what}: ${reason}`);
  };
  const keep = new Set();
  try {
    // A write without an answer may have landed: an entry of it the links
    // item holds now (and did not hold so before) is left to check by hand,
    // and keeps the new marker it names. Nothing of it is changed.
    for (const e of journal.uncertain) {
      if (e.step !== 'links') {
        leave(`${e.step} ${e._id}`, `${e.why}; check it by hand`);
        continue;
      }
      const current = await readLinkItem(client, e.ref);
      for (const other of e.others) {
        const entry = entryOf(current, other);
        const old = entryOf(backup.links[e.ref], other);
        if (!entry || (old && entry[1] === old[1])) continue;
        [e.ref, other].filter(r => r.startsWith('0:')).forEach(r => keep.add(r));
        leave(`link ${e.ref} -> ${other}`, `${e.why}; check it by hand`);
      }
    }
    for (const [ref, list] of journal.linked) {
      const current = await readLinkItem(client, ref);
      let after = snapshotOf(current);
      let changes = 0;
      for (const other of list) {
        const entry = entryOf(current, other);
        const old = entryOf(backup.links[ref], other);
        if (!entry || (old && entry[1] === old[1])) continue;
        if (entry[1] !== LINK_TYPE) {
          keep.add([ref, other].find(r => r.startsWith('0:')));
          leave(`link ${ref} -> ${other}`, 'its type changed since the import');
          continue;
        }
        after = old ? withEntry(after, other, old[1]) : withoutEntry(after, other);
        changes += 1;
      }
      if (!changes) continue;
      if ((await writeLinkItem(client, ref, current, after)).outcome === 'changed') {
        list.forEach(other => keep.add([ref, other].find(r => r.startsWith('0:'))));
        leave(`links item ${ref}`, 'it changed during the revert; run the revert again');
      } else result.links += changes;
    }
    const readById = new Map(backup.markers.map(m => [m._id, m]));
    for (const c of backup.completes.filter(e => journal.completed.has(e._id))) {
      const read = readById.get(c._id);
      for (const [field, value] of Object.entries(c.add)) {
        if (await revertField(client, c._id, field, value, read[field])) result.fields += 1;
        else leave(`${c._id}.${field}`, 'not the imported value any more, or the marker is gone');
      }
    }
    const deleted = [];
    for (const created of backup.creates.filter(c => journal.created.has(c._id))) {
      const reason = keep.has(`0:${created._id}`) ? 'a link of it was left' : await deleteCreated(client, created);
      if (reason) leave(created._id, reason);
      else {
        result.deleted += 1;
        deleted.push(created);
      }
    }
    for (const { _id, back, reason } of await linkedAfterDelete(client, deleted)) {
      if (back) result.deleted -= 1;
      leave(_id, reason);
    }
  } catch (error) {
    result.error = error;
  }
  log(`${result.error ? 'Stopped: ' : ''}${result.links} link entries removed or set back, ${result.fields} fields removed or set back, ${result.deleted} markers deleted, ${result.left.length} left as they are.`);
  return result;
}

function parseArgs(argv) {
  const options = { apply: false, confirm: false, revert: null, approved: null, all: false, offline: false, rulers: [], cacheDir: DEFAULT_CACHE_DIR };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--confirm') options.confirm = true;
    else if (arg === '--all') options.all = true;
    else if (arg === '--offline') options.offline = true;
    else if (arg === '--ruler' || arg === '--cache-dir' || arg === '--revert' || arg === '--approved') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--ruler') options.rulers.push(next);
      else if (arg === '--revert') options.revert = next;
      else if (arg === '--approved') options.approved = next;
      else options.cacheDir = next;
      i += 1;
    } else if (arg === '--distribution-id') i += 1;
    else if (!arg.startsWith('--distribution-id=')) throw new Error(`unknown argument ${arg}`);
  }
  if (options.confirm && !options.apply && !options.revert) throw new Error('--confirm goes with --apply or --revert');
  if (options.revert && (options.apply || options.rulers.length)) throw new Error('--revert takes no --apply and no --ruler');
  if (options.approved && !options.apply) throw new Error('--approved goes with --apply');
  return options;
}

export async function main(argv = process.argv.slice(2), log = console.log, {
  error = console.error, models, sparql, reportRoot, now, client, backupRoot, invalidate = invalidateAfterDirectWrites,
  createSparql = createSparqlClient
} = {}) {
  // Checked before the other arguments and before anything is read.
  if (argv.includes('--apply') && !argv.includes('--confirm')) {
    error(APPLY_NEEDS_CONFIRM);
    return false;
  }
  if (argv.includes('--revert') && !argv.includes('--confirm')) {
    error(REVERT_NEEDS_CONFIRM);
    return false;
  }
  const options = parseArgs(argv);
  // Also before anything is read.
  if (options.apply && !options.approved) {
    error(APPLY_NEEDS_APPROVED);
    return false;
  }
  const distributionId = distributionIdFrom(argv);
  if (options.revert) {
    const result = await revert(options.revert, { client, log });
    if (result.error) error(result.error.message);
    // Also after an error: the write that failed may have reached the table.
    const wrote = result.links || result.fields || result.deleted || result.error;
    const invalidated = wrote ? await invalidate(RESOURCES, { distributionId }) : true;
    return invalidated && !result.error;
  }

  // The write mode uses only the answers its dry run saw (the cache): no query.
  const sparqlClient = sparql || createSparql({ cacheDir: options.cacheDir, offline: options.offline || options.apply, log });
  const p = await plan({ rulerIds: options.rulers, models, sparql: sparqlClient, log });
  printPlan(p, { all: options.all, log });
  if (!options.apply) {
    const file = writeReport(p, { root: reportRoot, now });
    log(`\nReport: ${file}`);
    log(`DRY RUN: nothing written. --apply --confirm --approved ${file} backs up to infra/backups/<timestamp>-${BACKUP_KIND}.json, writes and invalidates /v1/markers* and /v1/metadata*.`);
    return true;
  }
  const refusal = approvalOf(p, options.approved);
  const result = refusal ? { error: new Error(`Refusing to write anything: ${refusal}`), backup: null } : await apply(p, { client, log, backupRoot, now });
  if (result.error) error(result.error.message);
  let ok = !result.error;
  // Whenever a write was tried (there is a backup then): also after an error,
  // whose write may have reached the table.
  let invalidated = null;
  if (result.backup && (result.created || result.completed || result.linkItems || result.already.length || result.error)) {
    invalidated = await invalidate(RESOURCES, { distributionId });
    ok = invalidated && ok;
  }
  // An approved plan counts as done only when this run made every write of
  // it: a skipped one was not made, and one found written already was made
  // by a lost answer's retry or by another writer, which the revert leaves.
  // Either fails the run until it is checked (Kiro, api-fixes-final-4).
  const unfinished = result.backup && !result.error && (result.skipped.length || result.already.length)
    ? `${result.skipped.length} planned writes skipped, ${result.already.length} found written already (.apply.skipped, .apply.already); check each before going on`
    : null;
  if (unfinished) {
    error(`Not every write of the approved plan was made by this run: ${unfinished}.`);
    ok = false;
  }
  const outcome = { ...result, error: result.error ? result.error.message : null, invalidated, unfinished, ok };
  const file = writeReport(p, { root: reportRoot, now, dryRun: false, outcome });
  log(`\nReport: ${file}`);
  if (result.backup) log(`Revert with: --revert ${result.backup} --confirm (keep this file and its .journal; with several runs, revert the latest first).`);
  return ok;
}

const isMain = () => {
  const script = process.argv[1];
  return script && [pathToFileURL(fs.realpathSync(script)).href, pathToFileURL(script).href].includes(import.meta.url);
};

if (isMain()) {
  main().then((ok) => { if (!ok) process.exitCode = 1; }).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
