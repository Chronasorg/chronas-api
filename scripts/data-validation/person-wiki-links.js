#!/usr/bin/env node

/**
 * Person markers linked to the wrong person (chronas-api #224).
 *
 * A person marker's `_id` is its English Wikipedia article and its `year` is
 * the person's birth year (for about 88% of the markers the Wikidata birth
 * year matches within 4 years). The original import resolved many short
 * ruler names to the wrong article: "Vasudev" (1020) linked to Sadhguru
 * (born 1957), "Long" (105) to Hans Zimmer, "Solomon" (1077) to the biblical
 * Solomon instead of Solomon of Hungary.
 *
 * A marker is a suspect when its year is more than SUSPECT_YEARS before the
 * linked person's birth or after their death (Wikidata P569 / P570).
 * For each suspect, pickCandidate() looks for a human on Wikidata with an
 * English article whose label or alias contains the marker name and whose
 * birth year fits the marker year. One clear candidate: the marker moves to
 * that article (new `_id`, links renamed, as a wiki change through the API
 * does). Otherwise, or when that article already has a marker, the wrong
 * marker is deleted.
 *
 *   AWS_PROFILE=chronas-prod node scripts/data-validation/person-wiki-links.js --fetch
 *        # reads the live markers (DynamoDB scan) and Wikidata,
 *        # writes inputs/person-wiki-links.json
 *   AWS_PROFILE=chronas-prod node scripts/data-validation/person-wiki-links.js
 *        # dry run: checks the plan against the live markers
 *   AWS_PROFILE=chronas-prod node scripts/data-validation/person-wiki-links.js --direct
 *        # writes, backs up to infra/backups/person-wiki-links-<timestamp>/,
 *        # invalidates /v1/markers* and /v1/metadata*
 *   AWS_PROFILE=chronas-prod node scripts/data-validation/person-wiki-links.js --revert <backup dir>
 *
 * inputs/person-wiki-links.json in git is the plan that ran with --direct on
 * 2026-11-28, without its `candidates` lists (5.5 MB of Wikidata search
 * results, which would also go into the deploy package). --fetch writes them
 * again and --decide needs them: don't commit the file with them.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { distributionIdFrom, invalidateAfterDirectWrites } from './edge-invalidation-cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKUP_ROOT = process.env.EDGE_BACKUP_DIR || path.join(__dirname, '../../infra/backups');
export const OUTPUT = path.join(__dirname, 'inputs/person-wiki-links.json');
const UA = { 'User-Agent': 'ChronasDataValidator/1.0 (https://chronas.org)' };

/** A marker year this far from the linked person's lifetime is a wrong link. */
export const SUSPECT_YEARS = 100;
/** Candidate birth years: within EXACT_YEARS of the marker year, else up to LATE_YEARS before it. */
export const EXACT_YEARS = 5;
export const LATE_YEARS = 70;

const ROMAN = /^[ivxlcdm]+$/;

/** Lowercase words without diacritics or punctuation: "Ballala I" -> ["ballala", "i"]. */
export function words(text) {
  return String(text ?? '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** The words of a marker name that must match: everything but regnal numerals. */
const nameWords = markerName => words(markerName).filter(w => !ROMAN.test(w));

/**
 * Whether the non-numeral words of the marker name appear, in that order, in
 * one of the names ("Ali Muhammad Khan" does not match "Muhammad Ali Khan"),
 * and a regnal numeral of the marker name too ("Robert III" does not match
 * "Robert I of Alençon").
 */
export function nameMatches(markerName, names) {
  const wanted = nameWords(markerName);
  if (!wanted.length) return false;
  const numerals = words(markerName).filter(w => ROMAN.test(w));
  return names.some((n) => {
    const have = words(n);
    let at = 0;
    for (const w of have) if (w === wanted[at]) at += 1;
    return at === wanted.length && numerals.every(r => have.includes(r));
  });
}

/** Whether the marker year is far outside the linked person's lifetime. */
export function isSuspect(year, birth, death) {
  if (typeof year !== 'number') return false;
  // Inconsistent Wikidata (Attila: born "1000", died 453) says nothing.
  if (typeof birth === 'number' && typeof death === 'number' && birth > death) return false;
  if (typeof birth === 'number' && birth - year > SUSPECT_YEARS) return true;
  if (typeof death === 'number' && year - death > SUSPECT_YEARS) return true;
  return false;
}

/**
 * The article a suspect marker should link to, or null.
 * candidates: [{ qid, title, birth, death, names, ruler }] (humans with an
 * English article; `ruler`: has a position held (P39) or noble title (P97)).
 * The candidate must be alive in the marker year. A one-word name ("Anna",
 * "Can") must also belong to a ruler or office holder, which is what these
 * imported markers are: one-word names match far too many people otherwise.
 */
export function pickCandidate(marker, candidates) {
  const y = marker.year;
  const oneWord = nameWords(marker.name).length === 1;
  const usable = candidates.filter(c => c.title && c.title !== marker._id
    && nameMatches(marker.name, c.names)
    && !(typeof c.death === 'number' && c.death < y)
    && (!oneWord || c.ruler));
  const tiers = [
    usable.filter(c => typeof c.birth === 'number' && Math.abs(c.birth - y) <= EXACT_YEARS),
    usable.filter(c => typeof c.birth === 'number' && c.birth < y - EXACT_YEARS && c.birth >= y - LATE_YEARS),
    usable.filter(c => typeof c.birth !== 'number' && typeof c.death === 'number' && c.death - y >= 15 && c.death - y <= 100)
  ];
  for (const tier of tiers) {
    if (tier.length === 1) return tier[0];
    if (tier.length > 1) {
      const exact = tier.filter(c => c.birth === y);
      return exact.length === 1 ? exact[0] : null;
    }
  }
  return null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJson(url, init = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { ...init, headers: { ...UA, ...(init.headers || {}) } });
    if (res.ok) return res.json();
    if (![429, 500, 502, 503, 504].includes(res.status)) throw new Error(`${res.status} ${url.slice(0, 120)}`);
    await sleep(5000 * (attempt + 1));
  }
  throw new Error(`gave up: ${url.slice(0, 120)}`);
}

const yearOf = claim => {
  const t = claim?.mainsnak?.datavalue?.value?.time;
  const m = t && /^([+-])(\d+)-/.exec(t);
  return m ? (m[1] === '-' ? -1 : 1) * Number(m[2]) : null;
};
const minYear = claims => {
  const ys = (claims || []).map(yearOf).filter(y => y !== null);
  return ys.length ? Math.min(...ys) : null;
};

function articleIri(id) {
  let title = id;
  try { title = decodeURIComponent(id); } catch { /* keep as is */ }
  // Wikidata's sitelink IRIs leave these characters unescaped.
  const encoded = encodeURIComponent(title.replace(/ /g, '_'))
    .replace(/%(2C|3A|3B|40|26|3D|2B|24)/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return `https://en.wikipedia.org/wiki/${encoded}`;
}

/** Birth and death year of the person each article is about: { id: [birth, death] }. */
async function lifespans(ids, log) {
  const out = {};
  for (let i = 0; i < ids.length; i += 250) {
    const byIri = new Map(ids.slice(i, i + 250).map(id => [articleIri(id), id]));
    const query = `SELECT ?a (MIN(YEAR(?b)) AS ?by) (MIN(YEAR(?d)) AS ?dy) WHERE { VALUES ?a { ${[...byIri.keys()].map(k => `<${k}>`).join(' ')} }
      ?a schema:about ?it . OPTIONAL { ?it wdt:P569 ?b } OPTIONAL { ?it wdt:P570 ?d } } GROUP BY ?a`;
    const data = await getJson('https://query.wikidata.org/sparql', {
      method: 'POST',
      headers: { Accept: 'application/sparql-results+json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ query })
    });
    for (const b of data.results.bindings) {
      const id = byIri.get(b.a.value);
      if (id) out[id] = [b.by ? Number(b.by.value) : null, b.dy ? Number(b.dy.value) : null];
    }
    if ((i / 250) % 40 === 0) log(`  lifespans ${i}/${ids.length}`);
    await sleep(300);
  }
  return out;
}

/** Humans with an English article whose text matches the name. */
async function searchCandidates(name) {
  const search = await getJson(`https://www.wikidata.org/w/api.php?${new URLSearchParams({
    action: 'query', list: 'search', srsearch: `${name} haswbstatement:P31=Q5`, srnamespace: '0', srlimit: '50', format: 'json'
  })}`);
  const qids = (search.query?.search || []).map(s => s.title).filter(t => /^Q\d+$/.test(t));
  if (!qids.length) return [];
  const ents = await getJson(`https://www.wikidata.org/w/api.php?${new URLSearchParams({
    action: 'wbgetentities', ids: qids.join('|'), props: 'labels|aliases|claims|sitelinks', languages: 'en', sitefilter: 'enwiki', format: 'json'
  })}`);
  return Object.values(ents.entities || {}).map((e) => {
    const title = e.sitelinks?.enwiki?.title?.replace(/ /g, '_') || null;
    return {
      qid: e.id,
      title,
      birth: minYear(e.claims?.P569),
      death: minYear(e.claims?.P570),
      names: [e.labels?.en?.value, ...(e.aliases?.en || []).map(a => a.value), title?.replace(/_/g, ' ')].filter(Boolean),
      ruler: Boolean(e.claims?.P39?.length || e.claims?.P97?.length)
    };
  });
}

async function scanPersons() {
  const { ScanCommand } = await import('@aws-sdk/lib-dynamodb');
  const { getDocClient, tableName } = await import('../../server/models/dynamo/dynamo-client.js');
  const items = [];
  let ExclusiveStartKey;
  do {
    const out = await getDocClient().send(new ScanCommand({
      TableName: tableName('markers'),
      FilterExpression: '#t = :p',
      ProjectionExpression: '#i, #n, #y',
      ExpressionAttributeNames: { '#t': 'type', '#i': '_id', '#n': 'name', '#y': 'year' },
      ExpressionAttributeValues: { ':p': 'p' },
      ExclusiveStartKey
    }));
    items.push(...(out.Items || []));
    ExclusiveStartKey = out.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function fetchPlan(log) {
  log('Scanning person markers ...');
  const persons = await scanPersons();
  log(`${persons.length} person markers. Reading lifespans from Wikidata ...`);
  const life = await lifespans(persons.map(p => p._id), log);
  const suspects = persons.filter(p => life[p._id] && isSuspect(p.year, ...life[p._id]));
  log(`${suspects.length} suspects. Searching candidates ...`);
  const entries = [];
  let n = 0;
  const queue = [...suspects];
  await Promise.all([0, 1, 2].map(async () => {
    while (queue.length) {
      const m = queue.shift();
      let candidates = null;
      try { candidates = await searchCandidates(m.name); } catch (e) { log(`  search failed for ${m._id}: ${e.message}`); }
      entries.push({
        _id: m._id, name: m.name, year: m.year, linkedBirth: life[m._id][0], linkedDeath: life[m._id][1], candidates
      });
      if (++n % 100 === 0) log(`  ${n}/${suspects.length}`);
    }
  }));
  return { generatedAt: new Date().toISOString(), persons: persons.length, plan: decide(entries) };
}

/**
 * The action for each suspect: relink to the picked article, delete, or skip
 * (its candidate search failed). When several markers pick the same article,
 * the one whose year is closest to that person's birth (else death) keeps it
 * and the others are deleted.
 */
export function decide(entries) {
  const plan = entries.filter(e => isSuspect(e.year, e.linkedBirth, e.linkedDeath)).map((e) => {
    if (!e.candidates) return { ...e, action: 'skip' };
    const pick = pickCandidate(e, e.candidates);
    return pick
      ? { ...e, action: 'relink', newId: pick.title, qid: pick.qid, birth: pick.birth, death: pick.death }
      : { ...e, action: 'delete', newId: undefined, qid: undefined, birth: undefined, death: undefined };
  });
  const byTarget = new Map();
  for (const p of plan.filter(x => x.action === 'relink')) {
    byTarget.set(p.newId, [...(byTarget.get(p.newId) || []), p]);
  }
  for (const group of byTarget.values()) {
    if (group.length < 2) continue;
    const distance = p => Math.abs((p.birth ?? p.death) - p.year);
    group.sort((a, b) => distance(a) - distance(b) || a._id.localeCompare(b._id));
    for (const loser of group.slice(1)) loser.action = 'delete-duplicate';
  }
  return plan.sort((a, b) => a._id.localeCompare(b._id));
}

async function models() {
  const { default: MarkerDynamo } = await import('../../server/models/dynamo/marker.dynamo.js');
  const links = await import('../../server/models/dynamo/links-store.js');
  const { GetCommand, PutCommand, DeleteCommand } = await import('@aws-sdk/lib-dynamodb');
  const { getDocClient } = await import('../../server/models/dynamo/dynamo-client.js');
  const table = links.LINKS_TABLE;
  const raw = {
    get: async ref => (await getDocClient().send(new GetCommand({ TableName: table, Key: { entityRef: ref } }))).Item ?? null,
    put: item => getDocClient().send(new PutCommand({ TableName: table, Item: item })),
    remove: ref => getDocClient().send(new DeleteCommand({ TableName: table, Key: { entityRef: ref } }))
  };
  return { MarkerDynamo, links, raw };
}

const isUrl = id => /^https?:/i.test(id);
const isRulerLink = id => id.startsWith('ae|ruler|');

/**
 * Sorts a marker's links: links to a ruler (`ae|ruler|*`) are the marker's
 * place in that realm's history; image URLs show the wrongly linked person;
 * anything else (events, works) suggests the article may be right after all,
 * so such markers are left for review by hand.
 */
export function classifyLinks(linked) {
  const ruler = linked.metadata.filter(([id]) => isRulerLink(id));
  const images = linked.metadata.filter(([id]) => isUrl(id));
  const other = [
    ...linked.markers.map(([id, type]) => ['0', id, type]),
    ...linked.metadata.filter(([id]) => !isRulerLink(id) && !isUrl(id)).map(([id, type]) => ['1', id, type])
  ];
  return { ruler, images, other };
}

/** Each plan entry checked against the live data: what would be written, with raw backups. */
async function resolve(plan, log) {
  const { MarkerDynamo, links, raw } = await models();
  const steps = [];
  for (const entry of plan) {
    const { candidates, ...e } = entry; // eslint-disable-line no-unused-vars
    if (!['relink', 'delete', 'delete-duplicate'].includes(e.action)) continue;
    const doc = await MarkerDynamo.findById(e._id).exec();
    if (!doc || doc.name !== e.name || doc.year !== e.year) { log(`  skip ${e._id}: changed or gone since the plan`); continue; }
    const { ruler, images, other } = classifyLinks(await links.getLinked(`0:${e._id}`));
    let { action } = e;
    if (other.length) action = 'review';
    else if (action === 'relink' && await MarkerDynamo.findById(e.newId).exec()) action = 'delete-duplicate';
    const refs = [`0:${e._id}`, ...(e.newId ? [`0:${e.newId}`] : []), ...[...ruler, ...images].map(([id]) => `1:${id}`)];
    const rawLinks = {};
    for (const ref of refs) rawLinks[ref] = await raw.get(ref);
    steps.push({ ...e, action, before: doc.toObject(), ruler, images, other, rawLinks });
  }
  return steps;
}

/** The link type the other side keeps for this marker. */
function reverseType(rawItem, markerId) {
  return rawItem?.markers?.find(([id]) => id === markerId)?.[1] ?? 'a';
}

async function apply(steps, log) {
  const { MarkerDynamo, links, raw } = await models();
  let n = 0;
  for (const s of steps) {
    if (s.action === 'review') continue;
    const ref = `0:${s._id}`;
    for (const [id] of s.images) await links.removeLink(ref, `1:${id}`);
    if (s.action === 'relink') {
      const { _id, ...rest } = s.before; // eslint-disable-line no-unused-vars
      await new MarkerDynamo({ ...rest, _id: s.newId }).save();
      await links.renameEntity(ref, `0:${s.newId}`);
    } else {
      for (const [id, type] of s.ruler) {
        await links.removeLink(ref, `1:${id}`);
        // The right person has a marker already: the realm keeps its ruler through that one.
        if (s.action === 'delete-duplicate') await links.addLink(`0:${s.newId}`, `1:${id}`, type, reverseType(s.rawLinks[`1:${id}`], s._id));
      }
      if (s.rawLinks[ref]) await raw.remove(ref);
    }
    await new MarkerDynamo({ _id: s._id }).deleteOne();
    if (++n % 100 === 0) log(`  ${n} written`);
  }
  log(`  ${n} markers changed.`);
}

/** Puts back every marker and every raw link item the steps touched, as they were before. */
async function revert(steps, log) {
  const { MarkerDynamo, raw } = await models();
  const done = steps.filter(s => s.action !== 'review');
  for (const s of done) {
    await new MarkerDynamo(s.before).save();
    if (s.action === 'relink') await new MarkerDynamo({ _id: s.newId }).deleteOne();
    for (const [ref, item] of Object.entries(s.rawLinks)) {
      if (item) await raw.put(item);
      else await raw.remove(ref);
    }
  }
  log(`  ${done.length} restored.`);
}

function summary(steps, log) {
  const count = a => steps.filter(s => s.action === a).length;
  const done = steps.filter(s => s.action !== 'review');
  log(`relink ${count('relink')}, delete ${count('delete')}, delete (target already a marker) ${count('delete-duplicate')}, review by hand ${count('review')}`);
  log(`ruler links ${done.reduce((t, s) => t + s.ruler.length, 0)}, image links removed ${done.reduce((t, s) => t + s.images.length, 0)}`);
  for (const s of steps.filter(x => x.action === 'review')) {
    log(`  review ${s._id} (${s.name}, ${s.year}): ${s.other.map(([, id]) => id).join(', ')}`);
  }
}

export const _internals = { resolve, apply, revert };

async function main(argv = process.argv.slice(2), log = console.log) {
  if (argv.includes('--fetch')) {
    const result = await fetchPlan(log);
    fs.writeFileSync(OUTPUT, `${JSON.stringify(result, null, 1)}\n`);
    log(`${result.plan.length} entries -> ${OUTPUT}`);
    return true;
  }
  if (argv.includes('--decide')) {
    // Re-decides from the stored candidates, without Wikidata or AWS.
    const result = JSON.parse(fs.readFileSync(OUTPUT, 'utf8'));
    // Without candidates decide() would turn every entry into a skip.
    if (!result.plan.some(p => p.candidates)) throw new Error('The stored plan has no candidates: run --fetch first.');
    result.plan = decide(result.plan);
    fs.writeFileSync(OUTPUT, `${JSON.stringify(result, null, 1)}\n`);
    const count = a => result.plan.filter(p => p.action === a).length;
    log(`relink ${count('relink')}, delete ${count('delete')}, delete-duplicate ${count('delete-duplicate')}, skip ${count('skip')}`);
    return true;
  }
  const revertAt = argv.indexOf('--revert');
  if (revertAt !== -1) {
    await revert(JSON.parse(fs.readFileSync(path.join(argv[revertAt + 1], 'steps.json'), 'utf8')), log);
    return invalidateAfterDirectWrites(['markers', 'metadata'], { distributionId: distributionIdFrom(argv) });
  }
  const { plan } = JSON.parse(fs.readFileSync(OUTPUT, 'utf8'));
  const steps = await resolve(plan, log);
  summary(steps, log);
  if (!argv.includes('--direct')) {
    log('\nDRY RUN: nothing written. --direct writes through the models (AWS credentials).');
    return true;
  }
  const backupDir = path.join(BACKUP_ROOT, `person-wiki-links-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(backupDir, 'steps.json'), JSON.stringify(steps));
  log(`Backup in ${backupDir}`);
  await apply(steps, log);
  const ok = await invalidateAfterDirectWrites(['markers', 'metadata'], { distributionId: distributionIdFrom(argv) });
  log(`\nDone. Revert with: --revert ${backupDir}`);
  return ok;
}

const isMain = () => {
  const script = process.argv[1];
  return script && [pathToFileURL(fs.realpathSync(script)).href, pathToFileURL(script).href].includes(import.meta.url);
};

if (isMain()) {
  main().then(ok => process.exit(ok ? 0 : 1)).catch((e) => { console.error(e); process.exit(1); });
}
