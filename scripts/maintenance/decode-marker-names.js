#!/usr/bin/env node

/**
 * Marker names that were stored URL-encoded: "%C3%8D%C3%B1igo of O%C3%B1a"
 * for "Íñigo of Oña". The `_id` of such a marker is not encoded, so the name
 * is the only field that reads wrong. The chronas.org frontend decodes these
 * names itself since 2026-12-15 (chronas-frontend #105); everyone else who
 * reads /v1/markers gets the escapes. The API's `filter` does not find such
 * a marker by its name, and `search` only through its `_id`, so by one word
 * of the name and not by two ("Íñigo", not "Íñigo of").
 *
 * The dry run of 2026-12-15 over all 113,384 markers: 7,181 names to change,
 * all of type p (10.5 % of the persons), each of them the marker's `_id` with
 * spaces for the underscores once decoded.
 *
 * The rule is the frontend's (`decodeMarkerName` in src/api/sanitize.ts): a
 * name with a percent escape is decoded once, as a whole. It is left as it
 * is when it is not URL-encoded text (a percent sign that starts no escape,
 * escapes that are not UTF-8) or when the decoded text has a control
 * character.
 *
 * A decoded name must be the marker's `_id` with spaces for the underscores;
 * that is how the encoded names came about (a Wikipedia title). A name that
 * decodes to something else, or more than MAX_CHANGES names, refuses the run
 * before anything is written.
 *
 * One Scan of chronas-markers (about 1,200 read units) finds the names. Each
 * write is an UpdateItem that sets `name` only, and only while the name is
 * still the encoded one that was read: a marker that was edited since is
 * skipped and reported, and a second run finds nothing to change. When the
 * condition fails, the script reads the marker: a name that is the decoded
 * one already (the SDK sent a write again whose answer was lost, or someone
 * set that text since the Scan) is reported as such and not as skipped. A
 * run that stopped in the middle (throttling, a lost connection) is
 * continued by running it again; the backup of the first run names every
 * marker, so it also restores what the later run wrote. The writes create no
 * revisions. A script exits before the API's invalidation timer, so the
 * script invalidates /v1/markers* and /v1/metadata* itself afterwards
 * (/v1/metadata/:id/getLinked embeds marker names), also after a run that
 * stopped at an error: the write that failed may have reached the table.
 *
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/decode-marker-names.js
 *        # dry run: counts, refusals, the first 20 changes
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/decode-marker-names.js --all
 *        # dry run that lists every change
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/decode-marker-names.js --apply
 *        # backs up the ids and their names to
 *        # infra/backups/<timestamp>-decode-marker-names.json (mode 0600,
 *        # gitignored), writes, invalidates
 *   AWS_PROFILE=chronas-prod node scripts/maintenance/decode-marker-names.js --restore <backup> [--apply]
 *        # sets the backed-up names again, each only while the marker still
 *        # has the decoded name; the file must be a backup of this script
 *        # for this table, with names that decode to their ids
 *
 * A restore puts back what the Scan read: also the encoded name of a marker
 * that someone set to exactly the decoded text between the Scan and the
 * write.
 *
 * The tables are in eu-west-1, which the client uses unless AWS_REGION names
 * another region: a shell with AWS_REGION set to one gets "Table:
 * chronas-markers not found". Prefix the command with AWS_REGION=eu-west-1
 * then.
 *
 * GET /v1/markers sorts by name (by code unit) before it applies its limit,
 * and "%" sorts in front of every letter. 307 of the 7,181 names start with
 * an escape. 306 of them start with a letter outside ASCII once decoded and
 * move from the start of a list to behind the names that start with an
 * unaccented letter (one starts with a quotation mark and stays in front),
 * so a list cut by its limit returns a few other markers than before (year
 * 1789 with limit=2000: 34 of the 2,000).
 *
 * EDGE_BACKUP_DIR replaces infra/backups; inside a git work tree it must be
 * gitignored. --distribution-id <id> as in the other scripts.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import { GetCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

import MarkerDynamo from '../../server/models/dynamo/marker.dynamo.js';
import { getDocClient, getDynamoClient } from '../../server/models/dynamo/dynamo-client.js';
import { distributionIdFrom, invalidateAfterDirectWrites } from '../data-validation/edge-invalidation-cli.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const BACKUP_KIND = 'decode-marker-names';
/** Most names one run changes. The dry run of 2026-12-15 found 7,181. */
export const MAX_CHANGES = 8000;
/** What the edge serves from markers: the lists, and the markers getLinked embeds. */
const RESOURCES = ['markers', 'metadata'];

/** A percent escape ("%C3"), in upper or lower case. */
const PERCENT_ESCAPE = /%[0-9A-Fa-f]{2}/;
/** A control character (a NUL, a tab, a line feed). */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * What the rule does with a name.
 * @returns {{ action: 'none'|'decode'|'keep', decoded?: string, reason?: string }}
 */
export function decodeName(name) {
  if (typeof name !== 'string' || !PERCENT_ESCAPE.test(name)) return { action: 'none' };
  let decoded;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    return { action: 'keep', reason: 'not URL-encoded text (a stray percent sign, or escapes that are not UTF-8)' };
  }
  if (CONTROL_CHARACTER.test(decoded)) return { action: 'keep', reason: 'a control character once decoded' };
  return { action: 'decode', decoded };
}

/** The name an `_id` stands for: its underscores as spaces. */
export const nameOfId = id => String(id).replace(/_/g, ' ');

/** Every string in a value, with the path of the field it is in ("data.description", "names[]"). */
function* strings(value, field = '') {
  if (typeof value === 'string') yield [field, value];
  else if (Array.isArray(value)) for (const entry of value) yield* strings(entry, `${field}[]`);
  else if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) yield* strings(entry, field ? `${field}.${key}` : key);
}

/**
 * The plan for a list of marker items. Writes nothing.
 * @returns {{ scanned: number, changes: object[], refusals: string[], kept: object[], strayPercent: object[], otherFields: object, byType: object, totalByType: object, leading: number }}
 */
export function planFor(items, { maxChanges = MAX_CHANGES } = {}) {
  const changes = [];
  const refusals = [];
  const kept = [];
  const strayPercent = [];
  const otherFields = {};
  const byType = {};
  const totalByType = {};
  for (const item of items) {
    totalByType[item.type] = (totalByType[item.type] || 0) + 1;
    const result = decodeName(item.name);
    if (result.action === 'decode') {
      if (typeof item._id !== 'string' || result.decoded !== nameOfId(item._id)) {
        refusals.push(`${String(item._id)} (${item.type}): ${JSON.stringify(item.name)} decodes to ${JSON.stringify(result.decoded)}, which is not its _id with spaces for the underscores`);
      } else {
        changes.push({ _id: item._id, type: item.type, year: item.year, before: item.name, after: result.decoded });
        byType[item.type] = (byType[item.type] || 0) + 1;
      }
    } else if (result.action === 'keep') {
      kept.push({ _id: item._id, type: item.type, name: item.name, reason: result.reason });
    } else if (typeof item.name === 'string' && item.name.includes('%')) {
      strayPercent.push({ _id: item._id, type: item.type, name: item.name });
    }
    // Escapes in other text fields, for information. `_id` and `wiki` are
    // parts of URLs and keep theirs; so do the URLs in `data`.
    for (const [field, text] of strings(item)) {
      if (field === 'name' || field === '_id' || field === 'wiki') continue;
      if (/^https?:\/\//.test(text) || !PERCENT_ESCAPE.test(text)) continue;
      (otherFields[field] ||= []).push({ _id: item._id, text: text.slice(0, 80) });
    }
  }
  // In the order of the ids, whatever order the scan returned: two runs list
  // and write the same changes in the same order.
  changes.sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
  if (changes.length > maxChanges) refusals.push(`${changes.length} names to change, more than the ${maxChanges} a run changes (MAX_CHANGES)`);
  return {
    scanned: items.length,
    changes,
    refusals,
    kept,
    strayPercent,
    otherFields,
    byType,
    totalByType,
    // Names that start with an escape: these move the furthest in a list sorted by name
    leading: changes.filter(change => change.before.startsWith('%')).length
  };
}

/** One paginated Scan of chronas-markers. */
export async function scanMarkers(client = getDocClient(), log = () => {}) {
  const items = [];
  let consumed = 0;
  let pages = 0;
  let next;
  do {
    const out = await client.send(new ScanCommand({
      TableName: MarkerDynamo.tableName,
      ReturnConsumedCapacity: 'TOTAL',
      ...(next ? { ExclusiveStartKey: next } : {})
    }));
    items.push(...(out.Items || []));
    consumed += out.ConsumedCapacity?.CapacityUnits || 0;
    pages += 1;
    if (pages % 10 === 0) log(`  ... ${items.length} items read`);
    next = out.LastEvaluatedKey;
  } while (next);
  return { items, consumed, pages };
}

/** Key attributes of the table and its indexes: a name that is one of them could not simply be rewritten. */
export async function keyAttributes(client = getDynamoClient()) {
  const { Table } = await client.send(new DescribeTableCommand({ TableName: MarkerDynamo.tableName }));
  const keys = new Set((Table.KeySchema || []).map(k => k.AttributeName));
  for (const index of [...(Table.GlobalSecondaryIndexes || []), ...(Table.LocalSecondaryIndexes || [])]) {
    for (const k of index.KeySchema || []) keys.add(k.AttributeName);
  }
  return {
    keys: [...keys],
    itemCount: Table.ItemCount,
    sizeBytes: Table.TableSizeBytes,
    billing: Table.BillingModeSummary?.BillingMode || 'PROVISIONED'
  };
}

/**
 * What a run would change, read and checked. Writes nothing.
 * @returns the plan of planFor, with the table's key attributes and the read units of the scan
 */
export async function plan({ client = getDocClient(), rawClient = getDynamoClient(), maxChanges = MAX_CHANGES, log = () => {} } = {}) {
  const table = await keyAttributes(rawClient);
  const scan = await scanMarkers(client, log);
  const p = planFor(scan.items, { maxChanges });
  if (table.keys.includes('name')) p.refusals.push('name is a key attribute of the table or of an index; an update of it is not a plain rewrite');
  return { ...p, table, consumed: scan.consumed, pages: scan.pages };
}

const show = change => `${change._id} (${change.type}, ${change.year}): ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`;

export function printPlan(p, { all = false, log = console.log } = {}) {
  if (p.table) {
    log(`${MarkerDynamo.tableName}: ${p.scanned} items scanned in ${p.pages} pages, ${Math.round(p.consumed)} read units; key attributes: ${p.table.keys.join(', ')}; billing: ${p.table.billing}`);
  }
  log(`\nNames with a percent escape that decode to their _id: ${p.changes.length} to change`);
  log(`  by type: ${Object.entries(p.byType).map(([type, n]) => `${type}=${n} of ${p.totalByType[type]} (${(100 * n / p.totalByType[type]).toFixed(1)} %)`).join(', ') || 'none'}`);
  log(`  markers by type: ${Object.entries(p.totalByType).sort((a, b) => b[1] - a[1]).map(([type, n]) => `${type}=${n}`).join(', ')}`);
  log(`  names that start with an escape (they move the furthest in a list sorted by name): ${p.leading}`);

  log(`\nNames with a percent escape that stay as they are: ${p.kept.length}`);
  for (const k of p.kept) log(`    ${k._id} (${k.type}): ${JSON.stringify(k.name)}: ${k.reason}`);

  log(`\nNames with a percent sign but no escape (not touched): ${p.strayPercent.length}`);
  for (const s of p.strayPercent) log(`    ${s._id} (${s.type}): ${JSON.stringify(s.name)}`);

  const fields = Object.entries(p.otherFields);
  log(`\nOther text fields with a percent escape (not touched; _id, wiki and URLs left out): ${fields.length || 'none'}`);
  for (const [field, entries] of fields) {
    log(`    ${field}: ${entries.length}, e.g. ${entries.slice(0, 3).map(e => `${e._id}: ${JSON.stringify(e.text)}`).join('; ')}`);
  }

  const shown = all ? p.changes : p.changes.slice(0, 20);
  log(`\n${all ? 'Every change' : `The first ${shown.length} changes`}:`);
  for (const change of shown) log(`    ${show(change)}`);
  for (const refusal of p.refusals) log(`  REFUSED: ${refusal}`);
  log(`\n${p.changes.length} names to change, ${p.refusals.length} refusals.`);
}

/**
 * Refuses anything inside a git work tree that isn't gitignored, as
 * third-party-tokens.js does: a backup is not for the repository.
 */
export function checkIgnored(dir) {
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

/** Writes the ids with their names before and after to <root>/<timestamp>-decode-marker-names.json (0600, never overwrites). */
export function writeBackup(changes, { root = process.env.EDGE_BACKUP_DIR || path.join(ROOT, 'infra/backups'), now = new Date() } = {}) {
  const dir = fs.realpathSync(root);
  checkIgnored(dir);
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = path.join(dir, `${stamp}-${BACKUP_KIND}.json`);
  const items = changes.map(change => ({ _id: change._id, name: change.before, decoded: change.after }));
  const backup = { kind: BACKUP_KIND, table: MarkerDynamo.tableName, createdAt: now.toISOString(), items };
  fs.writeFileSync(file, `${JSON.stringify(backup, null, 1)}\n`, { mode: 0o600, flag: 'wx' });
  return file;
}

/**
 * Sets `name` to `to` while it is `from`.
 * @returns {Promise<'written'|'already'|'changed'>} 'written' when the update
 *   went through. Otherwise its last attempt wrote nothing: 'already' when
 *   the marker has `to` as its name (an earlier attempt of this update wrote
 *   it and its answer was lost, or someone set that text), 'changed' when it
 *   has another name by now or is gone.
 */
async function setName(client, id, from, to) {
  try {
    await client.send(new UpdateCommand({
      TableName: MarkerDynamo.tableName,
      Key: { _id: id },
      UpdateExpression: 'SET #name = :to',
      ConditionExpression: '#name = :from',
      ExpressionAttributeNames: { '#name': 'name' },
      ExpressionAttributeValues: { ':from': from, ':to': to }
    }));
    return 'written';
  } catch (error) {
    if (error?.name !== 'ConditionalCheckFailedException') throw error;
  }
  const { Item } = await client.send(new GetCommand({
    TableName: MarkerDynamo.tableName,
    Key: { _id: id },
    ConsistentRead: true,
    ProjectionExpression: '#name',
    ExpressionAttributeNames: { '#name': 'name' }
  }));
  return Item?.name === to ? 'already' : 'changed';
}

/**
 * Backs up, then writes the plan. Writes nothing when the plan has refusals
 * or the backup fails. A marker whose name changed since the plan is skipped;
 * any other error stops the run.
 * @returns {Promise<{ written: number, already: string[], skipped: string[], backup: string|null, error: Error|null }>}
 *   already: markers that had the decoded name when their write was refused
 */
export async function apply(p, { client = getDocClient(), log = console.log, backupRoot, now } = {}) {
  const nothing = { written: 0, already: [], skipped: [], backup: null };
  if (p.refusals.length) return { ...nothing, error: new Error(`Refusing to write anything: ${p.refusals.length} refusals`) };
  if (!p.changes.length) {
    log('Nothing to change.');
    return { ...nothing, error: null };
  }
  let backup;
  try {
    backup = writeBackup(p.changes, { ...(backupRoot ? { root: backupRoot } : {}), ...(now ? { now } : {}) });
  } catch (error) {
    return { ...nothing, error: new Error(`No backup, nothing written: ${error.message}`) };
  }
  log(`Backup of ${p.changes.length} names: ${backup}`);
  let written = 0;
  const already = [];
  const skipped = [];
  const summary = () => `${written} names written, ${already.length} had the decoded name already, ${skipped.length} skipped`;
  try {
    for (const change of p.changes) {
      const outcome = await setName(client, change._id, change.before, change.after);
      if (outcome === 'written') written += 1;
      else if (outcome === 'already') {
        already.push(change._id);
        log(`  already ${change._id}: it has the decoded name (a write that was sent twice, or an edit since it was read)`);
      } else {
        skipped.push(change._id);
        log(`  skipped ${change._id}: its name changed since it was read`);
      }
      if ((written + already.length + skipped.length) % 500 === 0) log(`  ... ${summary()}`);
    }
  } catch (error) {
    log(`Stopped: ${summary()}, ${p.changes.length - written - already.length - skipped.length} not done.`);
    return { written, already, skipped, backup, error };
  }
  log(`${summary()}.`);
  return { written, already, skipped, backup, error: null };
}

/**
 * Reads a backup of this script and checks that every entry is a change the
 * script makes: for this table, the name decodes to `decoded`, and `decoded`
 * is the `_id` with spaces for the underscores. So a restore never writes a
 * name that an edited or a wrong file names.
 */
function readBackup(file) {
  const text = fs.readFileSync(file, 'utf8');
  let backup;
  try {
    backup = JSON.parse(text);
  } catch {
    backup = null;
  }
  if (backup?.kind !== BACKUP_KIND || !Array.isArray(backup.items)) throw new Error(`${file} is not a ${BACKUP_KIND} backup`);
  if (backup.table !== MarkerDynamo.tableName) throw new Error(`${file} is a backup of the table ${JSON.stringify(backup.table)}, not of ${MarkerDynamo.tableName}`);
  for (const item of backup.items) {
    const result = typeof item?.name === 'string' ? decodeName(item.name) : { action: 'none' };
    const ours = typeof item?._id === 'string' && result.action === 'decode' && result.decoded === item.decoded && item.decoded === nameOfId(item._id);
    if (!ours) throw new Error(`${file}: the entry for ${JSON.stringify(item?._id)} is not a change of this script (its name must decode to its decoded name, and that to its _id with spaces for the underscores)`);
  }
  return backup;
}

/**
 * Sets the names of a backup again, each only while the marker has the
 * decoded name; with apply false only reports. An error in the middle stops
 * the restore and is returned, with what was written until then.
 * @returns {Promise<{ restorable: number, written: number, asInBackup: number, changed: string[], error: Error|null }>}
 *   restorable: markers that have the decoded name; written: of these, the ones set back
 */
export async function restore(file, { apply: write = false, client = getDocClient(), log = console.log } = {}) {
  const backup = readBackup(file);
  const names = new Map();
  for (const item of (await scanMarkers(client)).items) names.set(item._id, item.name);
  let restorable = 0;
  let written = 0;
  let asInBackup = 0;
  const changed = [];
  let error = null;
  try {
    for (const item of backup.items) {
      const current = names.get(item._id);
      if (current === item.name) asInBackup += 1;
      else if (current !== item.decoded) {
        changed.push(item._id);
        log(`  left    ${item._id}: ${names.has(item._id) ? `its name is ${JSON.stringify(current)} now` : 'missing'}`);
      } else {
        restorable += 1;
        if (!write) continue;
        // 'already': the name of the backup is there, from a write that was sent twice.
        if (await setName(client, item._id, item.decoded, item.name) !== 'changed') written += 1;
        else {
          changed.push(item._id);
          log(`  left    ${item._id}: its name changed since it was read`);
        }
      }
    }
  } catch (e) {
    error = e;
  }
  const notDone = error ? `, ${backup.items.length - written - asInBackup - changed.length} not done` : '';
  log(`${error ? 'Stopped: ' : ''}${write ? `${written} names restored` : `${restorable} names to restore`}, ${asInBackup} as in the backup, ${changed.length} left as they are${notDone}.`);
  return { restorable, written, asInBackup, changed, error };
}

function parseArgs(argv) {
  const options = { apply: false, restore: null, all: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--all') options.all = true;
    else if (arg === '--restore') {
      options.restore = argv[i + 1];
      if (!options.restore || options.restore.startsWith('--')) throw new Error('--restore needs a backup file');
      i += 1;
    } else if (arg === '--distribution-id') i += 1;
    else if (!arg.startsWith('--distribution-id=')) throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

export async function main(argv = process.argv.slice(2), log = console.log, { invalidate = invalidateAfterDirectWrites, error = console.error } = {}) {
  const options = parseArgs(argv);
  const distributionId = distributionIdFrom(argv);
  if (options.restore) {
    const restored = await restore(options.restore, { apply: options.apply, log });
    if (restored.error) error(restored.error.message);
    if (!options.apply) {
      log('DRY RUN: nothing written. --apply sets these names again.');
      return !restored.error;
    }
    // Also after an error: a write that failed here may have reached the table
    // (every answer lost), and what was written is served from the edge otherwise.
    const invalidated = restored.written || restored.error ? await invalidate(RESOURCES, { distributionId }) : true;
    return invalidated && !restored.error;
  }

  const p = await plan({ log });
  printPlan(p, { all: options.all, log });
  if (!options.apply) {
    log(`\nDRY RUN: nothing written.${p.refusals.length ? ' Resolve the refusals first.' : ''} --apply backs the names up to infra/backups/<timestamp>-${BACKUP_KIND}.json, writes them and invalidates /v1/markers* and /v1/metadata*.`);
    return p.refusals.length === 0;
  }
  const result = await apply(p, { log });
  if (result.error) error(result.error.message);
  let ok = !result.error;
  // Whenever a write was tried (there is a backup then): also after an error,
  // whose write may have reached the table, and for a name that a write sent
  // twice set.
  if (result.backup && (result.written || result.already.length || result.error)) ok = (await invalidate(RESOURCES, { distributionId })) && ok;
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
