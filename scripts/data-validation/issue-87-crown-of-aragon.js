#!/usr/bin/env node

/**
 * chronas-frontend issue #87: "Kingdom of Aragon" where the map means the
 * Crown of Aragon.
 *
 * The ruler ARA ("Kingdom of Aragon", wiki Kingdom_of_Aragon) holds
 * provinces from 1036 to 1516. Until 1137 they are the kingdom's own
 * (Pirineo, from 1119 also Aragón). From 1138, the year after the dynastic
 * union with the County of Barcelona, ARA holds Barcelona and Girona in every
 * year, later also Valencia, the Balearics, Sicily, Sardinia, Athens and
 * Naples: the composite monarchy Wikipedia calls the Crown of Aragon
 * (1137–1707/1715). Measured on the live API on 2026-12-16 for 1020–1720:
 * ARA holds Barcelona in exactly the years 1138–1516, and no province after
 * 1516 (the Spanish Empire follows).
 *
 * The fix adds the ruler _Crown_of_Aragon (wiki Crown_of_Aragon, the Royal
 * Banner of Aragón as its flag, ARA's colour so the map looks the same) and
 * puts it in place of ARA in every province of 1138–1516. ARA stays the
 * Kingdom of Aragon for 1036–1137. What follows is what PUT /v1/areas/replace
 * does for the same range: the items linked to ARA whose year is in the range
 * are linked to the new ruler instead (each side keeps its link type, also
 * none, and a link stored on ARA's side only stays one-sided), and wars in
 * the range get it as participant. Markers, the province metadata and ARA's
 * own entry are not changed. No revisions are written.
 *
 * Every read and write goes through the models (AWS credentials):
 *
 *   AWS_PROFILE=chronas-prod node scripts/data-validation/issue-87-crown-of-aragon.js
 *        # dry run: what would change, and every refusal
 *   AWS_PROFILE=chronas-prod node scripts/data-validation/issue-87-crown-of-aragon.js --apply
 *        # writes the plan to infra/backups/<timestamp>-issue-87-crown-of-aragon.json
 *        # (0600, gitignored), then writes, then invalidates /v1/areas/* and /v1/metadata*
 *   AWS_PROFILE=chronas-prod node scripts/data-validation/issue-87-crown-of-aragon.js --revert <backup> [--apply]
 *        # puts ARA back wherever the run's value is still there
 *
 * A run that stopped is continued by running it again. The plan refuses to
 * write when the data no longer fits the rule: ARA renamed, the new id in use
 * with another entry, a year in the range without an area or with Barcelona
 * under another ruler, or ARA in Barcelona just before the range. After a
 * run that stopped, a revert takes the backup of that first run: a second
 * plan reads the links half moved.
 *
 * EDGE_BACKUP_DIR replaces infra/backups; inside a git work tree it must be
 * gitignored. --distribution-id <id> as in the other scripts.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { hasParticipant, renameParticipant } from '../../server/helpers/war-participants.js';
import { distributionIdFrom, invalidateAfterDirectWrites } from './edge-invalidation-cli.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const BACKUP_KIND = 'issue-87-crown-of-aragon';

export const OLD = 'ARA';
export const OLD_NAME = 'Kingdom of Aragon';
export const NEW = '_Crown_of_Aragon';
export const NEW_ENTRY = ['Crown of Aragon', 'rgb(166,68,72)', 'Crown_of_Aragon', 'c/c9/Royal_Banner_of_Arag%C3%B3n.svg'];
export const FIRST_YEAR = 1138;
export const LAST_YEAR = 1516;
/** The province that tells the Crown from the Kingdom: ARA holds it in exactly the years of the range. */
export const ANCHOR = 'Barcelona';
const OLD_REF = `1:ae|ruler|${OLD}`;
const NEW_REF = `1:ae|ruler|${NEW}`;
const OLD_LINK_ID = OLD_REF.slice(2);
/** areas: the years; metadata: the ruler dictionary, the links and the wars. */
const RESOURCES = ['areas', 'metadata'];

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const inRange = year => Number.isInteger(+year) && +year >= FIRST_YEAR && +year <= LAST_YEAR;
const years = () => Array.from({ length: LAST_YEAR - FIRST_YEAR + 1 }, (_, i) => FIRST_YEAR + i);

// ---------------------------------------------------------------------------
// The plan (pure)
// ---------------------------------------------------------------------------

/**
 * The ruler dictionary: ARA must still be the Kingdom of Aragon, and the new
 * id free or holding exactly the new entry (a run that stopped).
 * @returns {{ add: boolean, conflicts: string[] }}
 */
export function planRuler(ruler) {
  const conflicts = [];
  const old = ruler?.[OLD];
  if (!Array.isArray(old)) conflicts.push(`${OLD} is not in the ruler metadata`);
  else if (old[0] !== OLD_NAME) conflicts.push(`${OLD} is named ${JSON.stringify(old[0])}, not ${JSON.stringify(OLD_NAME)}`);
  // The new ruler takes ARA's colour so the map looks the same.
  else if (old[1] !== NEW_ENTRY[1]) conflicts.push(`${OLD} has the colour ${JSON.stringify(old[1])}, not ${JSON.stringify(NEW_ENTRY[1])}`);
  const current = ruler?.[NEW];
  if (current !== undefined && !same(current, NEW_ENTRY)) conflicts.push(`${NEW} exists as ${JSON.stringify(current)}`);
  return { add: current === undefined, conflicts };
}

/** The provinces of one year that ARA holds, and who holds the anchor. */
export function planAreaYear(data) {
  const provinces = Object.keys(data || {}).filter(p => Array.isArray(data[p]) && data[p][0] === OLD).sort();
  return { provinces, anchor: Array.isArray(data?.[ANCHOR]) ? data[ANCHOR][0] : undefined };
}

/**
 * The area part of the plan. `areas` maps each year of the range, and the
 * year before it, to its province data (undefined: no area).
 * @returns {{ years: {year: number, provinces: string[]}[], conflicts: string[] }}
 */
export function planAreas(areas) {
  const conflicts = [];
  const before = areas.get(FIRST_YEAR - 1);
  if (before && planAreaYear(before).anchor === OLD) conflicts.push(`${FIRST_YEAR - 1}: ${OLD} holds ${ANCHOR} already; the range should start earlier`);
  const planned = [];
  for (const year of years()) {
    const data = areas.get(year);
    if (!data) { conflicts.push(`${year}: no area`); continue; }
    const { provinces, anchor } = planAreaYear(data);
    if (anchor !== OLD && anchor !== NEW) conflicts.push(`${year}: ${ANCHOR} is held by ${JSON.stringify(anchor)}`);
    if (provinces.length) planned.push({ year, provinces });
  }
  return { years: planned, conflicts };
}

/**
 * The links to move: ARA's links to markers and metadata items whose year is
 * in the range. An `ae|` entity has no year and stays, as in the replace.
 * @param oldLinks ARA's links, as linksStore.getLinked returns them
 * @param yearOf ref ("0:<id>" or "1:<id>") -> year of the item (undefined: no item)
 * @returns {{ ref: string, typeAtOld: string }[]}
 */
export function planLinks(oldLinks, yearOf) {
  const moves = [];
  for (const [slot, prefix] of [['markers', '0:'], ['metadata', '1:']]) {
    for (const [id, typeAtOld] of oldLinks?.[slot] || []) {
      if (slot === 'metadata' && String(id).startsWith('ae|')) continue;
      const ref = `${prefix}${id}`;
      if (inRange(yearOf.get(ref))) moves.push({ ref, typeAtOld });
    }
  }
  return moves.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Reading the plan
// ---------------------------------------------------------------------------

async function defaultModels() {
  const { default: AreaDynamo } = await import('../../server/models/dynamo/area.dynamo.js');
  const { default: MetadataDynamo } = await import('../../server/models/dynamo/metadata.dynamo.js');
  const { default: MarkerDynamo } = await import('../../server/models/dynamo/marker.dynamo.js');
  const linksStore = await import('../../server/models/dynamo/links-store.js');
  return { AreaDynamo, MetadataDynamo, MarkerDynamo, linksStore };
}

/** Year of each linked item, by ref. */
async function linkedYears(oldLinks, { MetadataDynamo, MarkerDynamo }) {
  const yearOf = new Map();
  const markerIds = (oldLinks.markers || []).map(([id]) => id);
  const metadataIds = (oldLinks.metadata || []).map(([id]) => id).filter(id => !String(id).startsWith('ae|'));
  if (markerIds.length) {
    for (const m of await MarkerDynamo.find({ _id: { $in: markerIds } }).lean().exec()) yearOf.set(`0:${m._id}`, m.year);
  }
  if (metadataIds.length) {
    for (const m of await MetadataDynamo.find({ _id: { $in: metadataIds } }).lean().exec()) yearOf.set(`1:${m._id}`, m.year);
  }
  return yearOf;
}

/**
 * `ref`'s side of the link: whether it lists `linkId`, and with which type.
 * Links added before 2026-12-09 may have none: such an entry is a side too.
 */
async function sideAt(linksStore, ref, linkId) {
  const { metadata } = await linksStore.getLinked(ref);
  const entry = metadata.find(([id]) => id === linkId);
  return { refSide: Boolean(entry), typeAtRef: entry?.[1] ?? null };
}

/**
 * Reads everything the fix touches. Writes nothing.
 * @returns {Promise<{ rulerAdd: boolean, years: object[], links: object[], wars: object[], conflicts: string[] }>}
 */
export async function plan({ loadModels = defaultModels } = {}) {
  const models = await loadModels();
  const { AreaDynamo, MetadataDynamo, linksStore } = models;

  const rulerDoc = await MetadataDynamo.findById('ruler').exec();
  const ruler = planRuler(rulerDoc?.data);

  const areas = new Map();
  for (const year of [FIRST_YEAR - 1, ...years()]) {
    const doc = await AreaDynamo.findById(year).exec();
    areas.set(year, doc?.data);
  }
  const area = planAreas(areas);

  const oldLinks = await linksStore.getLinked(OLD_REF);
  const moves = planLinks(oldLinks, await linkedYears(oldLinks, models));
  const links = [];
  for (const { ref, typeAtOld } of moves) {
    // refSide false: the link is stored on ARA's side only.
    links.push({ ref, typeAtOld: typeAtOld ?? null, ...(await sideAt(linksStore, ref, OLD_LINK_ID)) });
  }

  const found = await MetadataDynamo.findBySubtypeBetweenYears('ew', FIRST_YEAR, LAST_YEAR);
  const wars = found.filter(war => hasParticipant(war, OLD))
    .map(war => ({ _id: war._id, year: war.year, participants: war.data.participants }))
    .sort((a, b) => (a._id < b._id ? -1 : 1));

  return { rulerAdd: ruler.add, years: area.years, links, wars, conflicts: [...ruler.conflicts, ...area.conflicts] };
}

export function printPlan(p, log = console.log) {
  const provinces = p.years.reduce((n, y) => n + y.provinces.length, 0);
  log(`Ruler ${NEW}: ${p.rulerAdd ? `add ${JSON.stringify(NEW_ENTRY)}` : 'there already'}`);
  log(`Areas ${FIRST_YEAR}-${LAST_YEAR}: ${OLD} -> ${NEW} in ${p.years.length} years, ${provinces} province-years`);
  const names = [...new Set(p.years.flatMap(y => y.provinces))].sort();
  if (names.length) log(`  provinces: ${names.join(', ')}`);
  log(`Links moved to ${NEW}: ${p.links.length}`);
  const type = t => t ?? 'untyped';
  for (const l of p.links) log(`  ${l.ref} (${l.refSide ? type(l.typeAtRef) : 'one-sided'}/${type(l.typeAtOld)})`);
  log(`Wars with ${OLD} as participant: ${p.wars.length}`);
  for (const w of p.wars) log(`  ${w._id} ${w.year} ${JSON.stringify(w.participants)}`);
  for (const c of p.conflicts) log(`  REFUSED: ${c}`);
}

// ---------------------------------------------------------------------------
// Backup, apply, revert
// ---------------------------------------------------------------------------

/** A backup is not for the repository: refuses a directory in a git work tree that isn't gitignored. */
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
    throw new Error(`${dir} is in a git work tree and not gitignored; a backup is not for the repository`);
  }
}

/** Writes the plan to <root>/<timestamp>-issue-87-crown-of-aragon.json (0600, never overwrites). */
export function writeBackup(p, { root = process.env.EDGE_BACKUP_DIR || path.join(ROOT, 'infra/backups'), now = new Date() } = {}) {
  const dir = fs.realpathSync(root);
  checkIgnored(dir);
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = path.join(dir, `${stamp}-${BACKUP_KIND}.json`);
  const backup = { kind: BACKUP_KIND, createdAt: now.toISOString(), old: OLD, new: NEW, rulerAdded: p.rulerAdd, years: p.years, links: p.links, wars: p.wars };
  fs.writeFileSync(file, `${JSON.stringify(backup, null, 1)}\n`, { mode: 0o600, flag: 'wx' });
  return file;
}

async function saveRuler(MetadataDynamo, mutate) {
  const doc = await MetadataDynamo.findById('ruler').exec();
  if (!doc || !doc.data) throw new Error('The ruler document does not exist');
  if (!mutate(doc.data)) return false;
  if (typeof doc.markModified === 'function') doc.markModified('data');
  await doc.save();
  return true;
}

/** Sets the ruler of `provinces` from `from` to `to` where it is still `from`. Returns the provinces that were neither. */
async function setRuler(AreaDynamo, year, provinces, from, to) {
  const doc = await AreaDynamo.findById(year).exec();
  if (!doc || !doc.data) return provinces;
  const other = [];
  let changed = false;
  for (const p of provinces) {
    const value = doc.data[p];
    if (Array.isArray(value) && value[0] === from) { value[0] = to; changed = true; } else if (!(Array.isArray(value) && value[0] === to)) other.push(p);
  }
  if (changed) {
    if (typeof doc.markModified === 'function') doc.markModified('data');
    await doc.save();
  }
  return other;
}

/**
 * Moves ref's link from one ruler to the other. The ruler's side always
 * exists and keeps typeAtOld; the item's side exists when refSide and keeps
 * typeAtRef. A null type is written as none, as it was stored. Returns false
 * when ref is linked to neither.
 */
async function moveLink(linksStore, { ref, typeAtOld, typeAtRef, refSide }, from, to) {
  // Whether `owner`'s links list `target` ("0:<id>" in markers, "1:<id>" in metadata).
  const lists = async (owner, target) => {
    const slot = target.startsWith('0:') ? 'markers' : 'metadata';
    return (await linksStore.getLinked(owner))[slot].some(([id]) => id === target.slice(2));
  };
  if (!(await lists(ref, from)) && !(await lists(from, ref))) return (await lists(ref, to)) || (await lists(to, ref));
  // Adding first: a failure in between leaves the item linked to both, never to neither.
  // The document client drops an undefined list element, so [id, undefined] is stored as [id].
  await linksStore.setLinkSide(to, ref, typeAtOld ?? undefined);
  if (refSide) await linksStore.setLinkSide(ref, to, typeAtRef ?? undefined);
  await linksStore.removeLinkSide(ref, from);
  await linksStore.removeLinkSide(from, ref);
  return true;
}

/** Renames `from` to `to` in the war while it still has `from`. Returns false when it has neither. */
async function renameInWar(MetadataDynamo, id, from, to) {
  const war = await MetadataDynamo.findById(id).exec();
  if (!war) return false;
  if (!hasParticipant(war, from)) return hasParticipant(war, to);
  renameParticipant(war, from, to);
  if (typeof war.markModified === 'function') war.markModified('data');
  await war.save();
  return true;
}

/**
 * Writes the plan: the ruler entry first (so every province can be drawn),
 * then the years, the links and the wars. Values that changed since the plan
 * are left alone and reported.
 * @returns {Promise<{ skipped: string[] }>}
 */
export async function apply(p, { loadModels = defaultModels, log = console.log } = {}) {
  if (p.conflicts.length) throw new Error(`Refusing to write:\n  ${p.conflicts.join('\n  ')}`);
  const { AreaDynamo, MetadataDynamo, linksStore } = await loadModels();
  const skipped = [];

  await saveRuler(MetadataDynamo, (data) => {
    const { add, conflicts } = planRuler(data);
    if (conflicts.length) throw new Error(`The ruler metadata changed since the plan: ${conflicts.join('; ')}`);
    if (add) data[NEW] = [...NEW_ENTRY];
    return add;
  });
  log(`  ruler ${NEW} ${p.rulerAdd ? 'added' : 'there already'}`);

  for (const { year, provinces } of p.years) {
    for (const prov of await setRuler(AreaDynamo, year, provinces, OLD, NEW)) skipped.push(`area ${year} ${prov}`);
  }
  log(`  ${p.years.length} years written`);

  for (const link of p.links) {
    if (!(await moveLink(linksStore, link, OLD_REF, NEW_REF))) skipped.push(`link ${link.ref}`);
  }
  log(`  ${p.links.length} links moved`);

  for (const war of p.wars) {
    if (!(await renameInWar(MetadataDynamo, war._id, OLD, NEW))) skipped.push(`war ${war._id}`);
  }
  log(`  ${p.wars.length} wars renamed`);
  return { skipped };
}

/** Reads a backup of this script. */
export function readBackup(file) {
  const backup = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (backup?.kind !== BACKUP_KIND || backup.old !== OLD || backup.new !== NEW) throw new Error(`${file} is not a backup of ${BACKUP_KIND}`);
  for (const key of ['years', 'links', 'wars']) if (!Array.isArray(backup[key])) throw new Error(`${file} has no ${key}`);
  if (backup.links.some(l => typeof l.refSide !== 'boolean')) throw new Error(`${file} has links without refSide`);
  return backup;
}

/**
 * Puts ARA back wherever the run's value is still there; anything else is
 * left and reported. The ruler entry is removed only when the run added it
 * and nothing of the backup still uses it.
 * @returns {Promise<{ conflicts: string[], rulerRemoved: boolean }>}
 */
export async function revert(backup, { loadModels = defaultModels, log = console.log } = {}) {
  const { AreaDynamo, MetadataDynamo, linksStore } = await loadModels();
  const conflicts = [];
  for (const { year, provinces } of backup.years) {
    for (const prov of await setRuler(AreaDynamo, year, provinces, NEW, OLD)) conflicts.push(`area ${year} ${prov}`);
  }
  for (const link of backup.links) {
    if (!(await moveLink(linksStore, link, NEW_REF, OLD_REF))) conflicts.push(`link ${link.ref}`);
  }
  for (const war of backup.wars) {
    if (!(await renameInWar(MetadataDynamo, war._id, NEW, OLD))) conflicts.push(`war ${war._id}`);
  }
  let rulerRemoved = false;
  if (backup.rulerAdded && conflicts.length === 0) {
    rulerRemoved = await saveRuler(MetadataDynamo, (data) => {
      if (!same(data[NEW], NEW_ENTRY)) return false;
      delete data[NEW];
      return true;
    });
  }
  log(`  reverted; ${conflicts.length} values changed since the run${rulerRemoved ? `, ruler ${NEW} removed` : ''}`);
  return { conflicts, rulerRemoved };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2), {
  log = console.log, loadModels = defaultModels, invalidate = invalidateAfterDirectWrites
} = {}) {
  const write = argv.includes('--apply');
  const distributionId = distributionIdFrom(argv);
  const revertAt = argv.indexOf('--revert');

  if (revertAt !== -1) {
    const file = argv[revertAt + 1];
    if (!file || file.startsWith('--')) throw new Error('--revert needs a backup file');
    const backup = readBackup(file);
    log(`Revert of ${file}: ${backup.years.length} years, ${backup.links.length} links, ${backup.wars.length} wars`);
    if (!write) { log('DRY RUN: nothing written. Add --apply to revert.'); return true; }
    const { conflicts } = await revert(backup, { loadModels, log });
    for (const c of conflicts) log(`  left (changed since the run): ${c}`);
    return (await invalidate(RESOURCES, { distributionId })) && conflicts.length === 0;
  }

  const p = await plan({ loadModels });
  printPlan(p, log);
  if (p.conflicts.length) return false;
  const nothing = !p.rulerAdd && !p.years.length && !p.links.length && !p.wars.length;
  if (nothing) { log('Nothing to change.'); return true; }
  if (!write) { log('\nDRY RUN: nothing written. Add --apply to write.'); return true; }

  const file = writeBackup(p);
  log(`Backup in ${file}`);
  log(`Revert with: --revert ${file} --apply`);
  let result;
  try {
    result = await apply(p, { loadModels, log });
  } finally {
    // Also after an error: a write that failed may have reached the table.
    const invalidated = await invalidate(RESOURCES, { distributionId });
    if (result) result.invalidated = invalidated;
  }
  for (const s of result.skipped) log(`  skipped (changed since the plan): ${s}`);
  return result.invalidated && result.skipped.length === 0;
}

const isMain = () => {
  const script = process.argv[1];
  return script && [pathToFileURL(fs.realpathSync(script)).href, pathToFileURL(script).href].includes(import.meta.url);
};

if (isMain()) {
  main().then((ok) => { if (!ok) process.exitCode = 1; }).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
