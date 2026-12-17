import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  APP_LANGUAGES, APPLY_NEEDS_APPROVED, APPLY_NEEDS_CONFIRM, BACKUP_KIND, COMPLETABLE_FIELDS, MAX_GUARDS, REVERT_NEEDS_CONFIRM, apply, revert, LINK_ITEM_MAX_BYTES, LINK_ITEM_WARN_BYTES, MAX_PER_RULER, MIN_PERSON_SITELINKS, USER_AGENT,
  applyRules, buildBattleQuery, buildLabelQuery, buildPeopleQuery, buildTitleQuery,
  chronasYear, commonsImageUrl, createSparqlClient, groupRows, lifetimeOf, main,
  cleanLabel, cleanTitle, MAX_TITLE_BYTES, missingFields, parseLabels, parsePoint, plan, printPlan, sparqlString, titleOf, yearFits
} from '../../../scripts/maintenance/import-wikidata-story.js';
import { isDeepStrictEqual } from 'util';
import dynalite from 'dynalite';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

import MarkerDynamo from '../../models/dynamo/marker.dynamo.js';
import MetadataDynamo from '../../models/dynamo/metadata.dynamo.js';

/**
 * Issue #17: the dry run of the Wikidata import for the empire story. Every
 * Wikidata answer is a fake (the query texts are those of a live run in
 * server/tests/fixtures/wikidata/story-queries.json), and the models are
 * fakes, so nothing leaves the process.
 */

const FIXTURE = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/wikidata/story-queries.json'), 'utf8'));

const E = 'http://www.wikidata.org/entity/';
const uri = qid => ({ type: 'uri', value: `${E}${qid}` });
const lit = v => ({ type: 'literal', value: String(v) });
const date = year => lit(`${year < 0 ? '-' : ''}${String(Math.abs(year)).padStart(4, '0')}-01-01T00:00:00Z`);
const pic = name => ({ type: 'uri', value: `http://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(name)}` });
const point = (lon, lat) => lit(`Point(${lon} ${lat})`);

const personRow = (ruler, qid, { links = 20, birth = 1200, death, coo = [1, 2], picture = `${qid}.jpg` } = {}) => {
  const row = { ruler: uri(ruler), item: uri(qid), links: lit(links), birth: date(birth) };
  if (picture) row.pic = pic(picture);
  if (death !== undefined) row.death = date(death);
  if (coo) row.coo = point(...coo);
  return row;
};
const battleRow = (ruler, qid, { links = 20, year = 1212, coo = [3, 4], picture } = {}) => {
  const row = { ruler: uri(ruler), item: uri(qid), links: lit(links), date: date(year), coo: point(...coo) };
  if (picture) row.pic = pic(picture);
  return row;
};
const labelRows = (qid, enwiki, names = { en: enwiki }) => Object.entries(names).map(([lang, name]) => ({
  item: uri(qid), label: { 'xml:lang': lang, type: 'literal', value: name }, ...(enwiki ? { enwiki: lit(enwiki) } : {})
}));

/** A fake SPARQL client that answers by the kind of query. */
function fakeSparql({ titles = {}, people = [], battles = [], labels = [] }) {
  const queries = [];
  return {
    queries,
    stats: { requests: 0, cacheHits: 0, retries: 0 },
    async query(text) {
      queries.push(text);
      if (text.startsWith('SELECT ?title ?item')) {
        return Object.entries(titles).filter(([t]) => text.includes(`"${t}"@en`)).map(([t, q]) => ({ title: lit(t), item: uri(q) }));
      }
      const inValues = row => text.includes(`wd:${row.ruler.value.slice(E.length)} `);
      const cutoff = /FILTER\(\?links >= (\d+)\)/.exec(text);
      const known = row => !cutoff || Number(row.links.value) >= Number(cutoff[1]);
      if (text.startsWith('SELECT ?ruler ?item ?links ?pic')) return people.filter(row => inValues(row) && known(row));
      if (text.startsWith('SELECT ?ruler ?item ?links ?date')) return battles.filter(inValues);
      if (text.startsWith('SELECT ?item ?label')) return labels.filter(row => text.includes(`wd:${row.item.value.slice(E.length)} `) || text.includes(`wd:${row.item.value.slice(E.length)} }`));
      throw new Error(`unexpected query ${text.slice(0, 40)}`);
    }
  };
}

/** Fake Marker, Metadata and linksStore, recording what is asked. */
function fakeModels({ rulers, influence = {}, markers = [], links = {} }) {
  const calls = [];
  const metadata = [
    { _id: 'ruler', data: rulers },
    ...Object.entries(influence).map(([id, years]) => ({ _id: `a_ruler_${id}`, data: { influence: years.map(y => ({ [y]: [1, 1, 1] })) } }))
  ];
  return {
    calls,
    Metadata: { findByIdsComplete: async (ids) => { calls.push(['Metadata.read', ids]); return metadata.filter(m => ids.includes(m._id)); } },
    Marker: { findByIdsComplete: async (ids) => { calls.push(['Marker.read', ids]); return markers.filter(m => ids.includes(m._id)); } },
    linksStore: { getLinked: async (ref) => { calls.push(['getLinked', ref]); return links[ref] || { markers: [], metadata: [] }; } }
  };
}

const ARA = ['Aragon', 'rgb(1,2,3)', 'Crown_of_Aragon', 'aragon.png'];

describe('## import-wikidata-story: dry run of the Wikidata import (#17)', () => {
  describe('queries and answers of the live run', () => {
    it('builds the query texts that were run against the query service', () => {
      expect(buildTitleQuery(FIXTURE.titles.input)).to.equal(FIXTURE.titles.query);
      expect(buildPeopleQuery(FIXTURE.people.input, FIXTURE.people.minSitelinks)).to.equal(FIXTURE.people.query);
      expect(buildBattleQuery(FIXTURE.battles.input)).to.equal(FIXTURE.battles.query);
      expect(buildLabelQuery(FIXTURE.labels.input)).to.equal(FIXTURE.labels.query);
    });

    it('asks for all 18 app languages and escapes quotes in titles', () => {
      APP_LANGUAGES.forEach(l => expect(buildLabelQuery(['Q1'])).to.include(`"${l}"`));
      expect(buildTitleQuery(['Say "Hi" \\ there'])).to.include('"Say \\"Hi\\" \\\\ there"@en');
    });

    it('escapes line breaks and the other control characters SPARQL has escapes for', () => {
      expect(sparqlString('a\nb\rc\td\be\ff\'g')).to.equal('"a\\nb\\rc\\td\\be\\ff\\\'g"');
      expect(sparqlString('a\nb')).to.not.match(/[\n\r]/);
    });

    it('asks for humans only, and for battles dated within the window', () => {
      expect(buildPeopleQuery([{ qid: 'Q1', from: 1, to: 2 }])).to.include('wdt:P27 ?ruler ; wdt:P31 wd:Q5 ;');
      expect(buildBattleQuery([{ qid: 'Q1', from: 1, to: 2 }])).to.include('YEAR(?when) >= ?from && YEAR(?when) <= ?to');
    });

    it('leaves the sitelink FILTER out of the query without cutoff', () => {
      const uncut = buildPeopleQuery(FIXTURE.people.input, 0);
      expect(uncut).to.not.include('?links >=');
      expect(uncut).to.equal(FIXTURE.people.query.replace(`  FILTER(?links >= ${MIN_PERSON_SITELINKS})\n`, ''));
    });

    it('reads the rows of the live answers', () => {
      const people = groupRows(FIXTURE.people.sample, 'person').get('Q70972');
      expect(people).to.deep.equal([{
        qid: 'Q385092', kind: 'person', sitelinks: 14, year: 1576, end: 1626, coo: [1.075, 49.925],
        img: 'https://upload.wikimedia.org/wikipedia/commons/6/6b/Salomon-de-Caus04.jpg'
      }]);
      const battles = groupRows(FIXTURE.battles.sample, 'battle').get('Q70972');
      expect(battles[0]).to.include({ qid: 'Q330', year: 1515, end: null });
      expect(parseLabels(FIXTURE.labels.sample).get('Q330').enwiki).to.equal('Battle of Marignano');
    });
  });

  describe('parsing', () => {
    it('shifts the years <= 0 of XSD numbering to Chronas years', () => {
      expect(chronasYear('1576-01-01T00:00:00Z')).to.equal(1576);
      expect(chronasYear('+1607-01-01T00:00:00Z')).to.equal(1607);
      expect(chronasYear('-0099-07-12T00:00:00Z')).to.equal(-100);
      expect(chronasYear('0000-01-01T00:00:00Z')).to.equal(-1);
      expect(chronasYear('-13000-01-01T00:00:00Z')).to.equal(null);
      expect(chronasYear('t1234')).to.equal(null);
    });

    it('takes Earth points only', () => {
      expect(parsePoint('Point(-0.88 41.65)')).to.deep.equal([-0.88, 41.65]);
      expect(parsePoint('<http://www.wikidata.org/entity/Q405> Point(1 2)')).to.equal(null);
      expect(parsePoint('Point(200 2)')).to.equal(null);
    });

    it('turns a Commons file into its upload.wikimedia.org address, nothing else', () => {
      expect(commonsImageUrl(pic('Peter II.jpg').value)).to.match(/^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\/[0-9a-f]\/[0-9a-f]{2}\/Peter_II\.jpg$/);
      expect(commonsImageUrl('https://example.org/a.jpg')).to.equal(null);
      expect(commonsImageUrl('http://commons.wikimedia.org/wiki/Special:FilePath/%E0%A4')).to.equal(null);
    });

    it('takes the lifetime from the first and the last influence year', () => {
      expect(lifetimeOf([{ 1100: [] }, { 1200: [] }, { 1050: [] }])).to.deep.equal({ from: 1050, to: 1200 });
      expect(lifetimeOf([])).to.equal(null);
      expect(lifetimeOf(undefined)).to.equal(null);
    });

    it('takes no wiki title with a control character', () => {
      expect(titleOf('Crown_of_Aragon')).to.equal('Crown of Aragon');
      expect(titleOf('Crown\nof Aragon')).to.equal(null);
      expect(titleOf('Crown%0Aof_Aragon')).to.equal(null);
      expect(titleOf('Crown\u0000')).to.equal(null);
    });

    it('takes an English article title only when it can be a marker _id as it is', () => {
      expect(cleanTitle('Peter II of Aragon')).to.equal('Peter II of Aragon');
      expect(cleanTitle('Íñigo Arista')).to.equal('Íñigo Arista');
      for (const bad of [' Peter', 'Peter ', 'Peter  II', 'Peter\u200fII', 'Peter\u202eII', 'Peter\u0007', 'Peter\u0085', 'Pe_ter', 'A|B', 'A#b', 'I\u0301n', '', null, 7]) {
        expect(cleanTitle(bad), JSON.stringify(bad)).to.equal(null);
      }
      expect(cleanTitle('é'.repeat(MAX_TITLE_BYTES / 2))).to.not.equal(null);
      expect(cleanTitle('é'.repeat((MAX_TITLE_BYTES / 2) + 1)), 'over 255 bytes').to.equal(null);
    });

    it('stores a label trimmed and NFC normalized, without control or bidi characters', () => {
      expect(cleanLabel('  Pedro II de Aragón \n')).to.equal('Pedro II de Aragón');
      expect(cleanLabel('I\u0301n')).to.equal('Ín');
      // A zero width joiner is part of names in Hindi and Persian.
      expect(cleanLabel('क\u200dष')).to.equal('क\u200dष');
      for (const bad of ['  ', 'a\u200eb', 'a\u2067b', 'a\u0000b', 'x'.repeat(201), undefined]) expect(cleanLabel(bad), JSON.stringify(bad)).to.equal(null);
      const parsed = parseLabels([
        { item: { value: 'http://www.wikidata.org/entity/Q1' }, label: { 'xml:lang': 'de', value: ' Peter\u200f ' }, enwiki: { value: 'Peter\u202e' } },
        { item: { value: 'http://www.wikidata.org/entity/Q1' }, label: { 'xml:lang': 'es', value: ' Pedro ' } }
      ]);
      expect(parsed.get('Q1')).to.deep.equal({ ln: { es: 'Pedro' }, enwiki: null });
    });
  });

  describe('rules', () => {
    const lifetime = { from: 1100, to: 1300 };

    it('takes an existing marker\'s year as the item\'s within its years, give or take one', () => {
      const person = { kind: 'person', year: 1200, end: 1250 };
      expect([1199, 1200, 1225, 1251].map(year => yearFits({ year }, person))).to.deep.equal([true, true, true, true]);
      expect([1198, 1252].map(year => yearFits({ year }, person))).to.deep.equal([false, false]);
      expect(yearFits({}, person), 'no year').to.equal(true);
      expect(yearFits({ year: 1310 }, { kind: 'person', year: 1200, end: null }), 'no death: 120 years').to.equal(true);
      expect(yearFits({ year: 1322 }, { kind: 'person', year: 1200, end: null })).to.equal(false);
      expect(yearFits({ year: 1214 }, { kind: 'battle', year: 1212, end: null, yearTo: 1213 })).to.equal(true);
      expect(yearFits({ year: 1215 }, { kind: 'battle', year: 1212, end: null })).to.equal(false);
    });
    const item = (over = {}) => ({ qid: 'Q1', kind: 'person', sitelinks: 5, year: 1200, end: null, coo: [1, 2], img: 'https://upload.wikimedia.org/x.jpg', ...over });

    it('needs a picture for a person, not for a battle', () => {
      const { kept, reasons } = applyRules([item({ img: null }), item({ qid: 'Q2', kind: 'battle', img: null })], lifetime);
      expect(kept.map(i => i.qid)).to.deep.equal(['Q2']);
      expect(reasons.noPicture).to.equal(1);
    });

    it('keeps only years within the lifetime, ends included', () => {
      const items = [item({ qid: 'Q1', year: 1099 }), item({ qid: 'Q2', year: 1100 }), item({ qid: 'Q3', year: 1300 }), item({ qid: 'Q4', year: 1301 })];
      const { kept, reasons } = applyRules(items, lifetime);
      expect(kept.map(i => i.qid)).to.deep.equal(['Q2', 'Q3']);
      expect(reasons.outsideLifetime).to.equal(2);
    });

    it('needs coordinates and a year, and sorts the best known first', () => {
      const { kept, reasons } = applyRules([item({ coo: null }), item({ qid: 'Q9', year: null }), item({ qid: 'Q7', sitelinks: 9 }), item({ qid: 'Q3', sitelinks: 9 }), item({ qid: 'Q5', sitelinks: 50 })], lifetime);
      expect(kept.map(i => i.qid)).to.deep.equal(['Q5', 'Q3', 'Q7']);
      expect(reasons).to.include({ noCoordinates: 1, noYear: 1 });
    });

    it('keeps names in the app languages only', () => {
      const rows = [
        ...labelRows('Q1', 'Peter II of Aragon', { en: 'Peter II of Aragon', de: 'Peter II. (Aragón)', xx: 'no', 'zh-hans': 'no', fr: '  ', it: 'x'.repeat(201) })
      ];
      expect(parseLabels(rows).get('Q1').ln).to.deep.equal({ en: 'Peter II of Aragon', de: 'Peter II. (Aragón)' });
    });

    it('drops a death year before the birth year', () => {
      const rows = [personRow('Q10', 'Q1', { birth: 1200, death: 1100 })];
      expect(groupRows(rows, 'person').get('Q10')[0].end).to.equal(null);
    });
  });

  describe('plan', () => {
    it('creates wp and wb markers, completes existing ones and plans the links', async () => {
      const models = fakeModels({
        rulers: { ARA },
        influence: { ARA: [1162, 1250, 1716] },
        markers: [
          { _id: 'Peter_II_of_Aragon', name: 'Peter II of Aragon', type: 'p', year: 1178, coo: [-0.88, 41.65] },
          { _id: 'Battle_of_Muret', name: 'Battle of Muret', type: 'b', year: 1213, coo: [1.27, 43.46], wd: 'Q1', ln: { en: 'Muret' } }
        ],
        links: { '1:ae|ruler|ARA': { markers: [['Battle_of_Muret', 'a']], metadata: [] } }
      });
      const sparql = fakeSparql({
        titles: { 'Crown of Aragon': 'Q200' },
        people: [
          personRow('Q200', 'Q11', { links: 40, birth: 1178, death: 1213 }),
          personRow('Q200', 'Q12', { links: 30, birth: 1208, death: 1276 })
        ],
        battles: [battleRow('Q200', 'Q1', { links: 25, year: 1213 }), battleRow('Q200', 'Q2', { links: 10, year: 1212, picture: 'Navas.jpg' })],
        labels: [
          ...labelRows('Q11', 'Peter II of Aragon', { en: 'Peter II of Aragon', es: 'Pedro II de Aragón' }),
          ...labelRows('Q12', 'James I of Aragon', { en: 'James I of Aragon', ca: 'Jaume I' }),
          ...labelRows('Q1', 'Battle of Muret'),
          ...labelRows('Q2', 'Battle of Las Navas de Tolosa')
        ]
      });

      const p = await plan({ models, sparql });

      expect(p.creates.map(c => c.marker)).to.deep.equal([
        {
          _id: 'James_I_of_Aragon', name: 'James I of Aragon', wiki: 'James_I_of_Aragon', type: 'wp', year: 1208, coo: [1, 2],
          origin: 'wikidata', wd: 'Q12', ln: { ca: 'Jaume I', en: 'James I of Aragon' }, end: 1276, img: commonsImageUrl(pic('Q12.jpg').value), data: { source: 'wikidata' }
        },
        {
          _id: 'Battle_of_Las_Navas_de_Tolosa', name: 'Battle of Las Navas de Tolosa', wiki: 'Battle_of_Las_Navas_de_Tolosa', type: 'wb', year: 1212, coo: [3, 4],
          origin: 'wikidata', wd: 'Q2', ln: { en: 'Battle of Las Navas de Tolosa' }, img: commonsImageUrl(pic('Navas.jpg').value), data: { source: 'wikidata' }
        }
      ]);
      expect(p.completes).to.deep.equal([
        {
          _id: 'Peter_II_of_Aragon', type: 'p', year: 1178, cooBefore: [-0.88, 41.65], wd: 'Q11', fields: ['ln', 'end', 'wd', 'img'],
          add: { ln: { en: 'Peter II of Aragon', es: 'Pedro II de Aragón' }, end: 1213, wd: 'Q11', img: commonsImageUrl(pic('Q11.jpg').value) },
          // No wd yet: matched by its title alone, listed in full for the review.
          review: { name: 'Peter II of Aragon', wikidataName: 'Peter II of Aragon', wikidataYear: 1178, wikidataEnd: 1213 }
        },
        { _id: 'Battle_of_Muret', type: 'b', year: 1213, cooBefore: [1.27, 43.46], wd: 'Q1', fields: [], add: {} }
      ]);
      expect(p.links).to.deep.equal(['Peter_II_of_Aragon', 'James_I_of_Aragon', 'Battle_of_Las_Navas_de_Tolosa'].map(id => ({
        ruler: 'ARA', source: '1:ae|ruler|ARA', target: `0:${id}`, type1: 'b', type2: 'b'
      })));
      expect(p.counts).to.include({ selected: 4, create: 2, createPeople: 1, createBattles: 1, complete: 1, completeUnchanged: 1, links: 3, alreadyLinked: 1, linkSources: 1, rulerItemParts: 1 });
      expect(p.counts).to.include({ candidatesPeople: 2, candidatesBattles: 2, selectedPeople: 2, selectedBattles: 2, beyondTopPeople: 0, beyondTopBattles: 0 });
      expect(p.rulers).to.deep.equal([{
        id: 'ARA', title: 'Crown of Aragon', qid: 'Q200', from: 1162, to: 1716, kept: 4, selected: 4, ambiguous: 0, links: 3,
        keptPeople: 2, keptBattles: 2, selectedPeople: 2, selectedBattles: 2,
        linksBefore: 1, linksAfter: 4,
        linkItemBytes: Buffer.byteLength(JSON.stringify({
          entityRef: '1:ae|ruler|ARA',
          markers: [['Battle_of_Muret', 'a'], ['Peter_II_of_Aragon', 'b'], ['James_I_of_Aragon', 'b'], ['Battle_of_Las_Navas_de_Tolosa', 'b']],
          metadata: []
        }))
      }]);
      expect(p.ambiguous).to.deep.equal([]);
      expect(p.counts).to.include({ ambiguous: 0, largeLinkItems: 0 });
    });

    it('never gives an existing marker a year, a type or an origin', async () => {
      const models = fakeModels({
        rulers: { ARA },
        influence: { ARA: [1100, 1300] },
        markers: [{ _id: 'Someone', name: 'Someone' }]
      });
      const sparql = fakeSparql({
        titles: { 'Crown of Aragon': 'Q200' },
        people: [personRow('Q200', 'Q11', { birth: 1200, death: 1250 })],
        labels: labelRows('Q11', 'Someone')
      });
      const p = await plan({ models, sparql });
      expect(p.creates).to.deep.equal([]);
      expect(p.completes[0].fields).to.deep.equal(['ln', 'end', 'wd', 'img', 'coo']);
      expect(p.completes[0].add).to.not.have.any.keys('year', 'type', 'origin', 'name');
      expect(p.completes[0]).to.include({ year: null, cooBefore: null });
      const out = [];
      printPlan(p, { log: line => out.push(line) });
      expect(out.join('\n')).to.include('Existing markers that get coordinates (check each; they may show on the map there): 1')
        .and.include(`  Someone (undefined, year null): null -> ${JSON.stringify(p.completes[0].add.coo)}`);
      expect(Object.keys(missingFields({}, { qid: 'Q1', ln: { en: 'x' }, end: 2, img: 'i', coo: [1, 2], year: 1 }))).to.deep.equal(COMPLETABLE_FIELDS);
    });

    it('leaves a marker whose wd names another item and reports it', async () => {
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] }, markers: [{ _id: 'Someone', type: 'p', year: 1200, wd: 'Q999' }] });
      const sparql = fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people: [personRow('Q200', 'Q11')], labels: labelRows('Q11', 'Someone') });
      const p = await plan({ models, sparql });
      expect(p.completes).to.deep.equal([]);
      expect(p.conflicts).to.deep.equal([{ _id: 'Someone', reason: 'otherWd', wd: 'Q999', wikidata: 'Q11' }]);
      expect(p.links, 'no link to the marker of another item').to.deep.equal([]);
      expect(p.counts).to.include({ links: 0, alreadyLinked: 0 });
    });

    it('leaves a marker without wd whose year lies outside the item\'s years (another entity with the same title)', async () => {
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] }, markers: [{ _id: 'Someone', name: 'Someone', type: 'p', year: 1850 }] });
      const sparql = fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people: [personRow('Q200', 'Q11', { birth: 1200, death: 1250 })], labels: labelRows('Q11', 'Someone') });
      const p = await plan({ models, sparql });
      expect(p.completes).to.deep.equal([]);
      expect(p.links).to.deep.equal([]);
      expect(p.conflicts).to.deep.equal([{ _id: 'Someone', reason: 'yearOutside', wd: null, wikidata: 'Q11', year: 1850, wikidataYears: [1200, 1250] }]);
      expect(p.counts).to.include({ conflicts: 1, conflictsYear: 1, review: 0 });
      const out = [];
      printPlan(p, { log: line => out.push(line) });
      expect(out.join('\n')).to.include('Someone: year 1850 outside Wikidata\'s 1200-1250 (Q11)');
    });

    it('lists every existing marker matched by its title alone, with its name and year beside Wikidata\'s', async () => {
      const markers = Array.from({ length: 25 }, (_, i) => ({ _id: `P${i}`, name: `Old ${i}`, type: 'p', year: 1210 }));
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] }, markers });
      const sparql = fakeSparql({
        titles: { 'Crown of Aragon': 'Q200' },
        people: markers.map((m, i) => personRow('Q200', `Q${100 + i}`, { birth: 1200, death: 1250 })),
        labels: markers.flatMap((m, i) => labelRows(`Q${100 + i}`, `P${i}`))
      });
      const p = await plan({ models, sparql });
      expect(p.counts.review).to.equal(25);
      const out = [];
      printPlan(p, { log: line => out.push(line) });
      const text = out.join('\n');
      expect(text).to.include('Existing markers matched by their title alone (check each: the same person or battle? They get wd, the fields and the link): 25');
      // In full, not the first 20.
      expect(text).to.include('  P24 (p, year 1210, "Old 24") = Q124 ("P24", 1200-1250): ln, end, wd, img');
    });

    it('never gives an existing marker a field Wikidata has several values of, and lists those items', async () => {
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] }, markers: [{ _id: 'Someone', name: 'Someone', type: 'p', year: 1200 }] });
      const sparql = fakeSparql({
        titles: { 'Crown of Aragon': 'Q200' },
        people: [
          personRow('Q200', 'Q11', { birth: 1200, death: 1250, coo: [1, 2] }), personRow('Q200', 'Q11', { birth: 1200, death: 1252, coo: [5, 6] }),
          personRow('Q200', 'Q12', { birth: 1201, death: 1260 }), personRow('Q200', 'Q12', { birth: 1203, death: 1260 })
        ],
        labels: [...labelRows('Q11', 'Someone'), ...labelRows('Q12', 'Other')]
      });
      const p = await plan({ models, sparql });
      expect(p.completes[0]).to.include({ _id: 'Someone' });
      expect(p.completes[0].multi).to.deep.equal(['end', 'coo']);
      expect(p.completes[0].add).to.not.have.any.keys('end', 'coo');
      expect(p.completes[0].add).to.include.keys('wd', 'img');
      // A new marker takes the rule's values and is listed.
      expect(p.creates[0].multi).to.deep.equal(['year']);
      expect(p.creates[0].marker).to.include({ year: 1201, end: 1260 });
      expect(p.creates[0].marker).to.not.have.any.keys('multi', 'yearTo');
      expect(p.counts.multi).to.equal(2);
      const out = [];
      printPlan(p, { log: line => out.push(line) });
      expect(out.join('\n')).to.include('create Other (Q12): year').and.include('complete Someone (Q11): end, coo');
    });

    it('keeps the best known 60 per ruler and leaves out items without an English article', async () => {
      const people = Array.from({ length: 70 }, (_, i) => personRow('Q200', `Q${1000 + i}`, { links: 100 + i }));
      const labels = people.flatMap((row, i) => labelRows(row.item.value.slice(E.length), i === 69 ? null : `Person ${i}`));
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const p = await plan({ models, sparql: fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people, labels }) });
      expect(p.creates).to.have.length(MAX_PER_RULER);
      // Q1069 (most sitelinks) has no English article; then Q1068 down to Q1009.
      expect(p.creates[0].marker.wd).to.equal('Q1068');
      expect(p.creates[59].marker.wd).to.equal('Q1009');
      expect(p.counts).to.include({ candidates: 70, noEnglishArticle: 1, beyondTop: 9, selected: 60 });
    });

    it('keeps up to 60 people and up to 60 battles per ruler, counted separately', async () => {
      const people = Array.from({ length: 70 }, (_, i) => personRow('Q200', `Q${1000 + i}`, { links: 100 + i }));
      // The battles are better known than every person: they keep no person out.
      const battles = Array.from({ length: 65 }, (_, i) => battleRow('Q200', `Q${2000 + i}`, { links: 500 + i }));
      const labels = [...people, ...battles].map(row => row.item.value.slice(E.length)).flatMap(qid => labelRows(qid, `Item ${qid}`));
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const p = await plan({ models, sparql: fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people, battles, labels }) });
      expect(p.creates).to.have.length(2 * MAX_PER_RULER);
      const wds = type => p.creates.filter(c => c.marker.type === type).map(c => c.marker.wd);
      expect(wds('wp')).to.have.length(MAX_PER_RULER);
      expect(wds('wp')[0]).to.equal('Q1069');
      expect(wds('wp')[59]).to.equal('Q1010');
      expect(wds('wb')).to.have.length(MAX_PER_RULER);
      expect(wds('wb')[0]).to.equal('Q2064');
      expect(wds('wb')[59]).to.equal('Q2005');
      // One list, the best known first, whatever the kind: here every battle.
      expect(p.links.map(l => l.target)[0]).to.equal('0:Item_Q2064');
      expect(p.links.map(l => l.target).slice(59, 61)).to.deep.equal(['0:Item_Q2005', '0:Item_Q1069']);
      expect(p.counts).to.include({
        candidates: 135, candidatesPeople: 70, candidatesBattles: 65, beyondTop: 15, beyondTopPeople: 10, beyondTopBattles: 5,
        selected: 120, selectedPeople: 60, selectedBattles: 60, createPeople: 60, createBattles: 60, fullPeopleQueries: 0
      });
      expect(p.rulers[0]).to.include({ kept: 135, selected: 120, keptPeople: 70, keptBattles: 65, selectedPeople: 60, selectedBattles: 60 });
    });

    it('orders a ruler\'s people and battles together, the best known first', async () => {
      const people = [personRow('Q200', 'Q11', { links: 40 }), personRow('Q200', 'Q12', { links: 10 })];
      const battles = [battleRow('Q200', 'Q21', { links: 30 }), battleRow('Q200', 'Q22', { links: 5 })];
      const labels = ['Q11', 'Q12', 'Q21', 'Q22'].flatMap(qid => labelRows(qid, `Item ${qid}`));
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const p = await plan({ models, sparql: fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people, battles, labels }) });
      expect(p.links.map(l => l.target)).to.deep.equal(['0:Item_Q11', '0:Item_Q21', '0:Item_Q12', '0:Item_Q22']);
      expect(p.creates.map(c => c.marker.wd)).to.deep.equal(['Q11', 'Q21', 'Q12', 'Q22']);
    });

    it('leaves out an item that Wikidata gives as a person and as a battle', async () => {
      const models = fakeModels({ rulers: { ARA, CAS: ['Castile', 'rgb(4,5,6)', 'Crown_of_Castile', 'c.png'] }, influence: { ARA: [1100, 1300], CAS: [1100, 1300] } });
      const sparql = fakeSparql({
        titles: { 'Crown of Aragon': 'Q200', 'Crown of Castile': 'Q300' },
        // Q11 is a person of Aragon and a battle of Aragon and of Castile.
        people: [personRow('Q200', 'Q11', { links: 40 }), personRow('Q200', 'Q12', { links: 30 })],
        battles: [battleRow('Q200', 'Q11', { links: 40 }), battleRow('Q300', 'Q11', { links: 40 })],
        labels: [...labelRows('Q11', 'Both'), ...labelRows('Q12', 'Person')]
      });
      const p = await plan({ models, sparql });
      expect(p.creates.map(c => c.marker._id)).to.deep.equal(['Person']);
      expect(p.creates[0].rulers).to.deep.equal(['ARA']);
      expect(p.links.map(l => `${l.ruler} ${l.target}`)).to.deep.equal(['ARA 0:Person']);
      expect(p.ambiguous).to.deep.equal([{ _id: 'Both', qids: ['Q11'], kinds: ['person', 'battle'], reason: 'bothKinds', rulers: ['ARA', 'CAS'] }]);
      expect(p.counts).to.include({ ambiguous: 3, create: 1, links: 1 });
      expect(p.rulers.map(r => [r.id, r.selected, r.ambiguous, r.links])).to.deep.equal([['ARA', 3, 2, 1], ['CAS', 1, 1, 0]]);
      const read = models.calls.find(c => c[0] === 'Marker.read');
      expect(read[1], 'no read of a left out marker').to.deep.equal(['Person']);
    });

    it('leaves out an article that two items name, also for an existing marker without wd', async () => {
      const models = fakeModels({
        rulers: { ARA },
        influence: { ARA: [1100, 1300] },
        markers: [{ _id: 'Old', name: 'Old', type: 'p', year: 1200 }]
      });
      const sparql = fakeSparql({
        titles: { 'Crown of Aragon': 'Q200' },
        people: [personRow('Q200', 'Q11', { links: 40 }), personRow('Q200', 'Q12', { links: 30 }), personRow('Q200', 'Q13', { links: 20 })],
        battles: [battleRow('Q200', 'Q21', { links: 35 }), battleRow('Q200', 'Q22', { links: 25 })],
        labels: [...labelRows('Q11', 'Same'), ...labelRows('Q21', 'Same'), ...labelRows('Q12', 'Old'), ...labelRows('Q22', 'Old'), ...labelRows('Q13', 'Fine')]
      });
      const p = await plan({ models, sparql });
      expect(p.creates.map(c => c.marker._id)).to.deep.equal(['Fine']);
      expect(p.completes).to.deep.equal([]);
      expect(p.links.map(l => l.target)).to.deep.equal(['0:Fine']);
      expect(p.ambiguous).to.deep.equal([
        { _id: 'Same', qids: ['Q11', 'Q21'], kinds: ['person', 'battle'], reason: 'sameArticle', rulers: ['ARA'] },
        { _id: 'Old', qids: ['Q12', 'Q22'], kinds: ['person', 'battle'], reason: 'sameArticle', rulers: ['ARA'] }
      ]);
      expect(p.counts).to.include({ ambiguous: 4, create: 1, complete: 0, completeUnchanged: 0, links: 1 });
    });

    it('reports a ruler whose links item would grow past the warning size', async () => {
      const many = Array.from({ length: 6000 }, (_, i) => [`Some_long_existing_marker_name_number_${i}`, 'a']);
      const models = fakeModels({
        rulers: { ARA },
        influence: { ARA: [1100, 1300] },
        links: { '1:ae|ruler|ARA': { markers: many, metadata: [['e_x', 'e']] } }
      });
      const sparql = fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people: [personRow('Q200', 'Q11')], labels: labelRows('Q11', 'Someone') });
      const p = await plan({ models, sparql });
      expect(p.rulers[0]).to.include({ linksBefore: 6001, linksAfter: 6002 });
      expect(p.rulers[0].linkItemBytes).to.be.above(LINK_ITEM_WARN_BYTES);
      expect(p.counts).to.include({ largeLinkItems: 1, links: 1 });
      const out = [];
      printPlan(p, { log: line => out.push(line) });
      expect(out.join('\n')).to.include('ARA: ').and.include('6001 -> 6002 links');
    });

    it('takes every person when there are fewer than 60, however many battles there are', async () => {
      const people = Array.from({ length: 5 }, (_, i) => personRow('Q200', `Q${1000 + i}`, { links: 20 + i }));
      const battles = Array.from({ length: 70 }, (_, i) => battleRow('Q200', `Q${2000 + i}`, { links: 500 + i }));
      const labels = [...people, ...battles].map(row => row.item.value.slice(E.length)).flatMap(qid => labelRows(qid, `Item ${qid}`));
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const p = await plan({ models, sparql: fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people, battles, labels }) });
      expect(p.counts).to.include({ selectedPeople: 5, selectedBattles: 60, beyondTopPeople: 0, beyondTopBattles: 10, selected: 65 });
    });

    it('reads the people again without the cutoff when the battles alone fill 60', async () => {
      // 60 well known battles do not make the people exact: they are counted on their own.
      const battles = Array.from({ length: 60 }, (_, i) => battleRow('Q200', `Q${2000 + i}`, { links: 500 + i }));
      const little = personRow('Q200', 'Q12', { links: MIN_PERSON_SITELINKS - 1 });
      const labels = [...battles, little].map(row => row.item.value.slice(E.length)).flatMap(qid => labelRows(qid, `Item ${qid}`));
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const sparql = fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people: [little], battles, labels });
      const p = await plan({ models, sparql });
      expect(p.counts).to.include({ fullPeopleQueries: 1, selectedPeople: 1, selectedBattles: 60 });
      // The least known of all, so the last of the ruler's list.
      expect(p.creates.find(c => c.marker.type === 'wp').marker.wd).to.equal('Q12');
      expect(p.creates[60].marker.wd).to.equal('Q12');
    });

    it('finds 60 with an English article beyond the first names fetched', async () => {
      // The best known 130 have no English article; the next 70 have one.
      const people = Array.from({ length: 200 }, (_, i) => personRow('Q200', `Q${1000 + i}`, { links: 1000 - i }));
      const labels = people.flatMap((row, i) => labelRows(row.item.value.slice(E.length), i < 130 ? null : `Person ${i}`));
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const sparql = fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people, labels });
      const p = await plan({ models, sparql });
      expect(p.creates).to.have.length(MAX_PER_RULER);
      expect(p.creates[0].marker.wd).to.equal('Q1130');
      expect(p.creates[59].marker.wd).to.equal('Q1189');
      expect(p.counts).to.include({ candidates: 200, noEnglishArticle: 130, beyondTop: 10, selected: 60, fullPeopleQueries: 0 });
      expect(sparql.queries.filter(q => q.startsWith('SELECT ?item ?label')).length).to.be.above(2);
    });

    it('reads the people again without the sitelink cutoff when it could change the selection', async () => {
      const lowBattle = battleRow('Q200', 'Q2', { links: 3, year: 1212 });
      const known = personRow('Q200', 'Q11', { links: 40 });
      const little = personRow('Q200', 'Q12', { links: MIN_PERSON_SITELINKS - 1 });
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const sparql = fakeSparql({
        titles: { 'Crown of Aragon': 'Q200' },
        people: [known, little],
        battles: [lowBattle],
        labels: [...labelRows('Q11', 'Known'), ...labelRows('Q12', 'Little'), ...labelRows('Q2', 'Battle')]
      });
      const p = await plan({ models, sparql });
      // Q12 (9 sitelinks) is found only without the cutoff; the battle (3) follows the people.
      expect(p.creates.map(c => c.marker.wd)).to.deep.equal(['Q11', 'Q12', 'Q2']);
      expect(p.counts).to.include({ candidates: 3, selected: 3, fullPeopleQueries: 1 });
    });

    it('keeps the cutoff when the best known 60 all have enough sitelinks', async () => {
      const people = Array.from({ length: 61 }, (_, i) => personRow('Q200', `Q${1000 + i}`, { links: i === 60 ? 5 : 100 + i }));
      const labels = people.flatMap((row, i) => labelRows(row.item.value.slice(E.length), `Person ${i}`));
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const sparql = fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people, labels });
      const p = await plan({ models, sparql });
      expect(p.counts).to.include({ candidates: 60, selected: 60, fullPeopleQueries: 0 });
      expect(sparql.queries.filter(q => q.startsWith('SELECT ?ruler ?item ?links ?pic'))).to.have.length(1);
    });

    it('fails instead of planning from an incomplete DynamoDB read', async () => {
      const incomplete = async () => { const e = new Error('BatchGetItem left 1 keys of chronas-markers unprocessed'); e.name = 'IncompleteBatchGetError'; throw e; };
      const sparql = () => fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people: [personRow('Q200', 'Q11')], labels: labelRows('Q11', 'Someone') });
      const markerFails = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] }, markers: [{ _id: 'Someone' }] });
      markerFails.Marker.findByIdsComplete = incomplete;
      expect(await plan({ models: markerFails, sparql: sparql() }).catch(e => e)).to.include({ name: 'IncompleteBatchGetError' });
      const influenceFails = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const read = influenceFails.Metadata.findByIdsComplete;
      influenceFails.Metadata.findByIdsComplete = ids => (ids.includes('ruler') ? read(ids) : incomplete());
      expect(await plan({ models: influenceFails, sparql: sparql() }).catch(e => e)).to.include({ name: 'IncompleteBatchGetError' });
    });

    it('creates an item two rulers share once and links it from both', async () => {
      const models = fakeModels({ rulers: { ARA, CAS: ['Castile', 'rgb(0,0,0)', 'Crown_of_Castile'] }, influence: { ARA: [1100, 1300], CAS: [1200, 1400] } });
      const sparql = fakeSparql({
        titles: { 'Crown of Aragon': 'Q200', 'Crown of Castile': 'Q300' },
        battles: [battleRow('Q200', 'Q2', { year: 1212 }), battleRow('Q300', 'Q2', { year: 1212 })],
        labels: labelRows('Q2', 'Battle of Las Navas de Tolosa')
      });
      const p = await plan({ models, sparql });
      expect(p.creates).to.have.length(1);
      expect(p.creates[0].rulers).to.deep.equal(['ARA', 'CAS']);
      expect(p.links.map(l => l.source)).to.deep.equal(['1:ae|ruler|ARA', '1:ae|ruler|CAS']);
    });

    it('reports rulers without a title, influence years or Wikidata item, and unknown ones', async () => {
      const models = fakeModels({
        rulers: { ARA, NOW: ['Nowhere', 'rgb(0,0,0)', ''], OLD: ['Old', 'rgb(0,0,0)', 'Old_Land'], NEW: ['New', 'rgb(0,0,0)', 'New_Land'] },
        influence: { ARA: [1100], NEW: [1500] }
      });
      const p = await plan({ models, sparql: fakeSparql({ titles: { 'Crown of Aragon': 'Q200' } }), rulerIds: ['ARA', 'NOW', 'OLD', 'NEW', 'XXX', 'ARA', 'XXX'] });
      expect(p.skipped).to.deep.equal([
        { id: 'XXX', reason: 'unknownRuler' },
        { id: 'NOW', reason: 'noWikiTitle' },
        { id: 'OLD', title: 'Old Land', reason: 'noLifetime' },
        { id: 'NEW', title: 'New Land', reason: 'noWikidataItem' }
      ]);
      expect(p.counts).to.include({ rulers: 4, unknownRulers: 1, noWikiTitle: 1, noLifetime: 1, noWikidataItem: 1 });
    });

    it('batches many rulers per query and reads through the models only', async () => {
      const rulers = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`R${i}`, [`R${i}`, 'rgb(0,0,0)', `Land_${i}`]]));
      const influence = Object.fromEntries(Object.keys(rulers).map(id => [id, [1000, 1100]]));
      const titles = Object.fromEntries(Object.keys(rulers).map((id, i) => [`Land ${i}`, `Q${500 + i}`]));
      const models = fakeModels({ rulers, influence });
      const sparql = fakeSparql({ titles });
      await plan({ models, sparql });
      const kinds = sparql.queries.map(q => q.split('\n')[0]);
      expect(kinds.filter(k => k.startsWith('SELECT ?title'))).to.have.length(1);
      const peopleQueries = sparql.queries.filter(q => q.startsWith('SELECT ?ruler ?item ?links ?pic'));
      expect(peopleQueries.filter(q => q.includes('?links >='))).to.have.length(3);
      // No ruler has 60: all 25 again without the cutoff, 3 per query.
      expect(peopleQueries.filter(q => !q.includes('?links >='))).to.have.length(9);
      expect(models.calls.filter(c => c[0] === 'Metadata.read')).to.have.length(2);
      expect(models.calls.filter(c => c[0] === 'Marker.read')).to.have.length(0);
    });
  });

  describe('SPARQL client', () => {
    let clock;
    let sleeps;
    let cacheDir;
    const sleep = async (ms) => { sleeps.push(ms); clock += ms; };
    const now = () => clock;
    const ok = rows => ({ ok: true, status: 200, text: async () => JSON.stringify({ results: { bindings: rows } }) });
    const status = (code, retryAfter) => ({ ok: false, status: code, headers: { get: name => (name === 'retry-after' ? retryAfter : null) } });

    beforeEach(() => {
      clock = 10000;
      sleeps = [];
      cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wikidata-story-test-'));
    });
    afterEach(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

    it('sends at most one request per second, with the generic User-Agent, by POST', async () => {
      const requests = [];
      const fetchImpl = async (url, init) => { requests.push({ url, init, at: clock }); clock += 200; return ok([]); };
      const client = createSparqlClient({ fetchImpl, sleep, now, cacheDir: null });
      await client.query('Q1');
      await client.query('Q2');
      await client.query('Q3');
      expect(requests.map(r => r.at)).to.deep.equal([10000, 11000, 12000]);
      expect(requests[0].url).to.equal('https://query.wikidata.org/sparql');
      expect(requests[0].init.method).to.equal('POST');
      expect(requests[0].init.headers['User-Agent']).to.equal(USER_AGENT).and.to.equal('history-map-import/1.0');
      expect(new URLSearchParams(requests[0].init.body).get('query')).to.equal('Q1');
    });

    it('retries after 429 with growing pauses, a longer Retry-After winning', async () => {
      const answers = [status(429), status(429, '9'), status(503), ok([{ a: 1 }])];
      const fetchImpl = async () => answers.shift();
      const client = createSparqlClient({ fetchImpl, sleep, now, cacheDir: null, backoffMs: 2000 });
      expect(await client.query('Q')).to.deep.equal([{ a: 1 }]);
      expect(sleeps.filter(ms => ms >= 2000)).to.deep.equal([2000, 9000, 8000]);
      expect(client.stats).to.include({ requests: 4, retries: 3 });
    });

    it('gives up after the last retry and does not retry a 400', async () => {
      const always = createSparqlClient({ fetchImpl: async () => status(429), sleep, now, cacheDir: null, maxRetries: 2 });
      let error = await always.query('Q').catch(e => e);
      expect(error.message).to.equal('Wikidata answered 429, gave up after 3 attempts');
      const bad = createSparqlClient({ fetchImpl: async () => status(400), sleep, now, cacheDir: null });
      error = await bad.query('Q').catch(e => e);
      expect(error.message).to.equal('Wikidata answered 400');
      expect(bad.stats.requests).to.equal(1);
    });

    it('retries a network error', async () => {
      let n = 0;
      const fetchImpl = async () => { n += 1; if (n === 1) throw new Error('socket hang up'); return ok([]); };
      const client = createSparqlClient({ fetchImpl, sleep, now, cacheDir: null });
      expect(await client.query('Q')).to.deep.equal([]);
      expect(n).to.equal(2);
    });

    it('gives up a request without a complete answer within the timeout and retries it', async () => {
      let n = 0;
      const fetchImpl = (url, init) => {
        n += 1;
        if (n > 1) return Promise.resolve(ok([{ a: 1 }]));
        return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
      };
      const logs = [];
      const client = createSparqlClient({ fetchImpl, sleep, now, cacheDir: null, timeoutMs: 5, log: l => logs.push(l) });
      expect(await client.query('Q')).to.deep.equal([{ a: 1 }]);
      expect(n).to.equal(2);
      expect(logs[0]).to.include('no complete answer within 5 ms');
    });

    it('refuses a cache file that holds another query than the one its name stands for', async () => {
      const client = createSparqlClient({ fetchImpl: async () => ok([{ a: 1 }]), sleep, now, cacheDir });
      expect(await client.query('Q1')).to.deep.equal([{ a: 1 }]);
      const [file] = fs.readdirSync(cacheDir);
      fs.writeFileSync(path.join(cacheDir, file), JSON.stringify({ query: 'Q2', bindings: [{ a: 2 }] }));
      const offline = createSparqlClient({ fetchImpl: async () => { throw new Error('no query'); }, sleep, now, cacheDir, offline: true });
      const error = await offline.query('Q1').catch(e => e);
      expect(error.message).to.include('is not the cached answer of its query');
    });

    it('fails an answer larger than the limit at once, by its length or while reading it', async () => {
      const declared = createSparqlClient({
        fetchImpl: async () => ({ ok: true, status: 200, headers: { get: name => (name === 'content-length' ? '101' : null) }, text: async () => { throw new Error('read'); } }),
        sleep, now, cacheDir: null, maxResponseBytes: 100
      });
      let error = await declared.query('Q').catch(e => e);
      expect(error.message).to.equal('Wikidata\'s answer is larger than 100 bytes');
      expect(declared.stats).to.include({ requests: 1, retries: 0 });

      let cancelled = false;
      async function* chunks() {
        try {
          for (let i = 0; i < 10; i += 1) yield new Uint8Array(40);
        } finally { cancelled = true; }
      }
      const streamed = createSparqlClient({ fetchImpl: async () => ({ ok: true, status: 200, body: chunks() }), sleep, now, cacheDir: null, maxResponseBytes: 100 });
      error = await streamed.query('Q').catch(e => e);
      expect(error.message).to.equal('Wikidata\'s answer is larger than 100 bytes');
      expect(cancelled, 'the rest is not read').to.equal(true);
      expect(streamed.stats.requests).to.equal(1);
    });

    it('reads a streamed answer and fails one that is no JSON', async () => {
      const body = text => (async function* stream() { yield new TextEncoder().encode(text); }());
      const good = createSparqlClient({ fetchImpl: async () => ({ ok: true, status: 200, body: body('{"results":{"bindings":[{"a":1}]}}') }), sleep, now, cacheDir: null });
      expect(await good.query('Q')).to.deep.equal([{ a: 1 }]);
      const bad = createSparqlClient({ fetchImpl: async () => ({ ok: true, status: 200, body: body('{"results":') }), sleep, now, cacheDir: null });
      const error = await bad.query('Q').catch(e => e);
      expect(error.message).to.equal('Wikidata answered no valid JSON');
    });

    it('answers a query it sent before from the disk cache', async () => {
      let n = 0;
      const fetchImpl = async () => { n += 1; return ok([{ x: n }]); };
      const first = createSparqlClient({ fetchImpl, sleep, now, cacheDir });
      expect(await first.query('SELECT 1')).to.deep.equal([{ x: 1 }]);
      const rerun = createSparqlClient({ fetchImpl, sleep, now, cacheDir });
      expect(await rerun.query('SELECT 1')).to.deep.equal([{ x: 1 }]);
      expect(await rerun.query('SELECT 2')).to.deep.equal([{ x: 2 }]);
      expect(n).to.equal(2);
      expect(rerun.stats).to.include({ requests: 1, cacheHits: 1 });
    });

    it('offline: answers from the cache only and fails a query it has no answer for, without a request', async () => {
      let n = 0;
      const fetchImpl = async () => { n += 1; return ok([{ x: n }]); };
      await createSparqlClient({ fetchImpl, sleep, now, cacheDir }).query('SELECT 1');
      const offline = createSparqlClient({ fetchImpl, sleep, now, cacheDir, offline: true });
      expect(await offline.query('SELECT 1')).to.deep.equal([{ x: 1 }]);
      const error = await offline.query('SELECT 2').catch(e => e);
      expect(error.message).to.match(/^No cached Wikidata answer/);
      expect(n).to.equal(1);
      expect(offline.stats).to.include({ requests: 0, cacheHits: 1 });
    });
  });

  describe('findByIdsComplete of the models', () => {
    let saved;
    let answers;
    beforeEach(() => {
      saved = globalThis.__TEST_DYNAMO_DOC_CLIENT;
      globalThis.__TEST_DYNAMO_DOC_CLIENT = { send: async () => answers.shift() };
    });
    afterEach(() => { globalThis.__TEST_DYNAMO_DOC_CLIENT = saved; });

    for (const [name, Model, table] of [['Marker', MarkerDynamo, 'chronas-markers'], ['Metadata', MetadataDynamo, 'chronas-metadata']]) {
      it(`${name}: fails when keys stay unprocessed after the retries, answers when every key was read`, async function () {
        this.timeout(5000);
        const left = { Responses: { [table]: [{ _id: 'a' }] }, UnprocessedKeys: { [table]: { Keys: [{ _id: 'b' }] } } };
        answers = [left, left, left, left];
        const error = await Model.findByIdsComplete(['a', 'b']).catch(e => e);
        expect(error).to.include({ name: 'IncompleteBatchGetError' });
        expect(answers).to.have.length(0);
        answers = [left, { Responses: { [table]: [{ _id: 'b' }] } }];
        expect((await Model.findByIdsComplete(['a', 'b'])).map(i => i._id)).to.deep.equal(['a', 'b']);
      });

      it(`${name}: reads strongly consistent, each id once, in one BatchGet`, async () => {
        const requests = [];
        globalThis.__TEST_DYNAMO_DOC_CLIENT = {
          send: async (cmd) => { requests.push(cmd.input); return { Responses: { [table]: [{ _id: 'a_ruler_ARA' }] } }; }
        };
        const read = await Model.findByIdsComplete(['a_ruler_ARA', 'a_ruler_ARA', 'b']);
        expect(read.map(i => i._id)).to.deep.equal(['a_ruler_ARA']);
        expect(requests).to.have.length(1);
        expect(requests[0].RequestItems[table]).to.deep.equal({
          Keys: [{ _id: 'a_ruler_ARA' }, { _id: 'b' }],
          ConsistentRead: true
        });
      });

      it(`${name}: find() by ids stays eventually consistent and names each id once`, async () => {
        const requests = [];
        globalThis.__TEST_DYNAMO_DOC_CLIENT = {
          send: async (cmd) => { requests.push(cmd.input); return { Responses: { [table]: [] } }; }
        };
        await Model.find({ _id: { $in: ['a', 'a', 'b'] } }).lean().exec();
        expect(requests.map(r => r.RequestItems[table])).to.deep.equal([{ Keys: [{ _id: 'a' }, { _id: 'b' }] }]);
      });
    }

    it('Metadata: an init list that names an id twice (?f=x,x) reads it once', async () => {
      const requests = [];
      globalThis.__TEST_DYNAMO_DOC_CLIENT = {
        send: async (cmd) => {
          requests.push(cmd.input);
          return { Responses: { 'chronas-metadata': [{ _id: 'dup_test_id', data: { A: 1 } }] } };
        }
      };
      const result = await MetadataDynamo.list({ fList: 'dup_test_id,dup_test_id' });
      expect(result).to.deep.equal({ dup_test_id: { A: 1 } });
      expect(requests).to.have.length(1);
      expect(requests[0].RequestItems['chronas-metadata']).to.deep.equal({ Keys: [{ _id: 'dup_test_id' }] });
    });
  });

  describe('main', () => {
    let reportRoot;
    beforeEach(() => { reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wikidata-story-report-')); });
    afterEach(() => fs.rmSync(reportRoot, { recursive: true, force: true }));

    const untouchable = {
      Metadata: { find: () => { throw new Error('read'); } },
      Marker: { find: () => { throw new Error('read'); } },
      linksStore: { getLinked: () => { throw new Error('read'); } }
    };
    const noQueries = { query: async () => { throw new Error('query'); } };
    const untouchableClient = { send: async () => { throw new Error('send'); } };

    it('refuses --apply and --revert without --confirm before anything is read', async () => {
      const errors = [];
      for (const argv of [['--apply'], ['--ruler', 'ARA', '--apply'], ['--apply', '--bogus'], ['--revert', 'x.json'], ['--revert']]) {
        const ok = await main(argv, () => {}, { error: m => errors.push(m), models: untouchable, sparql: noQueries, reportRoot, client: untouchableClient });
        expect(ok).to.equal(false);
      }
      expect(errors).to.deep.equal([APPLY_NEEDS_CONFIRM, APPLY_NEEDS_CONFIRM, APPLY_NEEDS_CONFIRM, REVERT_NEEDS_CONFIRM, REVERT_NEEDS_CONFIRM]);
      expect(fs.readdirSync(reportRoot)).to.deep.equal([]);
    });

    it('refuses --apply without --approved before anything is read, and --approved without --apply', async () => {
      const errors = [];
      expect(await main(['--apply', '--confirm'], () => {}, { error: m => errors.push(m), models: untouchable, sparql: noQueries, reportRoot, client: untouchableClient })).to.equal(false);
      expect(errors).to.deep.equal([APPLY_NEEDS_APPROVED]);
      const error = await main(['--approved', 'r.json'], () => {}, { models: untouchable, sparql: noQueries, reportRoot }).catch(e => e);
      expect(error.message).to.equal('--approved goes with --apply');
      expect(fs.readdirSync(reportRoot)).to.deep.equal([]);
    });

    it('refuses --confirm alone and --revert with --ruler or --apply', async () => {
      for (const [argv, message] of [
        [['--confirm'], '--confirm goes with --apply or --revert'],
        [['--revert', 'x.json', '--confirm', '--ruler', 'ARA'], '--revert takes no --apply and no --ruler'],
        [['--revert', 'x.json', '--confirm', '--apply'], '--revert takes no --apply and no --ruler']
      ]) {
        const error = await main(argv, () => {}, { models: untouchable, sparql: noQueries, reportRoot, client: untouchableClient }).catch(e => e);
        expect(error.message).to.equal(message);
      }
    });

    it('sends no Wikidata query in the write mode or with --offline, only in a plain dry run', async () => {
      const seen = [];
      const createSparql = (opts) => { seen.push(opts.offline); throw new Error('stop'); };
      for (const argv of [['--apply', '--confirm', '--approved', 'r.json'], ['--offline'], []]) {
        const error = await main(argv, () => {}, { models: untouchable, reportRoot, client: untouchableClient, createSparql }).catch(e => e);
        expect(error.message).to.equal('stop');
      }
      expect(seen).to.deep.equal([true, true, false]);
    });

    it('refuses an unknown argument', async () => {
      const error = await main(['--write'], () => {}, { models: untouchable, sparql: noQueries, reportRoot }).catch(e => e);
      expect(error.message).to.equal('unknown argument --write');
    });

    it('prints the counts and writes the report of a dry run', async () => {
      const lines = [];
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] } });
      const sparql = fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people: [personRow('Q200', 'Q11')], labels: labelRows('Q11', 'Someone') });
      const ok = await main(['--ruler', 'ARA'], l => lines.push(l), { models, sparql, reportRoot, now: new Date('2026-12-16T12:00:00Z') });
      expect(ok).to.equal(true);
      const [file] = fs.readdirSync(reportRoot);
      expect(file).to.equal('2026-12-16T12-00-00-000Z-import-wikidata-story.json');
      const report = JSON.parse(fs.readFileSync(path.join(reportRoot, file), 'utf8'));
      expect(report).to.include({ kind: 'import-wikidata-story', dryRun: true });
      expect(report).to.not.have.property('read');
      expect(report.creates[0].marker).to.include({ _id: 'Someone', type: 'wp', origin: 'wikidata', wd: 'Q11' });
      expect(lines.join('\n')).to.include('Selected: 1 (1 people, 0 battles)').and.to.include('Create: 1 (1 wp, 0 wb)').and.to.include('DRY RUN: nothing written.');
    });
  });
});

const LINKS = 'chronas-links';
const sizeOf = value => (Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : typeof value === 'string' ? value.length : undefined);
/** Whether `item` (absent: undefined) meets the condition of a write's `input`, as DynamoDB evaluates the script's conditions. */
function conditionHolds(item, input) {
  const n = k => input.ExpressionAttributeNames[k];
  const v = k => input.ExpressionAttributeValues[k];
  return !input.ConditionExpression || input.ConditionExpression.split(' AND ').every((part) => {
    let m = /^attribute_not_exists\((#\w+)\)$/.exec(part);
    if (m) return !item || item[n(m[1])] === undefined;
    m = /^attribute_exists\((#\w+)\)$/.exec(part);
    if (m) return Boolean(item) && item[n(m[1])] !== undefined;
    m = /^attribute_type\((#\w+), (:\w+)\)$/.exec(part);
    if (m) return Boolean(item) && v(m[2]) === 'NULL' && item[n(m[1])] === null;
    m = /^size\((#\w+)\) = (:\w+)$/.exec(part);
    if (m) return Boolean(item) && sizeOf(item[n(m[1])]) === v(m[2]);
    m = /^(#\w+) = (:\w+)$/.exec(part);
    if (m) return Boolean(item) && isDeepStrictEqual(item[n(m[1])], v(m[2]));
    throw new Error(`unknown condition ${part}`);
  });
}
const conditionFailed = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
/**
 * The write mode, against an in-memory markers table and links table (a
 * fake DynamoDB client that evaluates the script's conditions, also
 * size(), and transactions) and an in-memory links store for the plan's
 * reads. Every write (each action of a transaction) goes through
 * `beforeWrite`, which can fail it or change the tables first, as another
 * writer would. No AWS call.
 */
function memoryDb({ markers = [], links = {} } = {}) {
  const table = new Map(markers.map(m => [m._id, structuredClone(m)]));
  const items = new Map(Object.entries(links).map(([ref, item]) => [ref, { entityRef: ref, ...structuredClone(item) }]));
  const db = {
    table,
    items,
    writes: [],
    reads: [],
    beforeWrite: null,
    client: {
      async send(command) {
        const { input } = command;
        const store = input.TableName === LINKS ? items : table;
        const key = input.TableName === LINKS ? 'entityRef' : '_id';
        if (command instanceof GetCommand) {
          db.reads.push([input.TableName, input.Key[key], input.ConsistentRead]);
          const item = store.get(input.Key[key]);
          return { Item: item ? structuredClone(item) : undefined };
        }
        if (command instanceof TransactWriteCommand) {
          const actions = input.TransactItems.map((action) => {
            const [op, opInput] = Object.entries(action)[0];
            const opKey = opInput.TableName === LINKS ? 'entityRef' : '_id';
            return { op, input: opInput, store: opInput.TableName === LINKS ? items : table, id: op === 'Put' ? opInput.Item[opKey] : opInput.Key[opKey] };
          });
          for (const a of actions) {
            if (db.beforeWrite) await db.beforeWrite(a.op === 'ConditionCheck' ? 'ConditionCheck' : `${a.op}Command`, a.id, a.input.TableName);
            db.writes.push([a.op === 'ConditionCheck' ? 'ConditionCheck' : `${a.op}Command`, a.input]);
          }
          const reasons = actions.map(a => ({ Code: conditionHolds(a.store.get(a.id), a.input) ? 'None' : 'ConditionalCheckFailed' }));
          if (reasons.some(r => r.Code !== 'None')) throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons });
          for (const a of actions) {
            if (a.op === 'Put') a.store.set(a.id, structuredClone(a.input.Item));
            else if (a.op === 'Delete') a.store.delete(a.id);
          }
          return {};
        }
        const id = command instanceof PutCommand ? input.Item[key] : input.Key[key];
        if (db.beforeWrite) await db.beforeWrite(command.constructor.name, id, input.TableName);
        db.writes.push([command.constructor.name, input]);
        const item = store.get(id);
        if (!conditionHolds(item, input)) throw conditionFailed();
        if (command instanceof PutCommand) store.set(id, structuredClone(input.Item));
        else if (command instanceof DeleteCommand) {
          store.delete(id);
          if (input.ReturnValues === 'ALL_OLD') return { Attributes: item ? structuredClone(item) : undefined };
        }
        else if (command instanceof UpdateCommand) {
          const next = structuredClone(item || { _id: id });
          const [, verb, list] = /^(SET|REMOVE) (.*)$/.exec(input.UpdateExpression);
          for (const action of list.split(', ')) {
            const [name, value] = action.split(' = ');
            if (verb === 'SET') next[input.ExpressionAttributeNames[name]] = structuredClone(input.ExpressionAttributeValues[value]);
            else delete next[input.ExpressionAttributeNames[name]];
          }
          store.set(id, next);
        } else throw new Error(`unexpected command ${command.constructor.name}`);
        return {};
      }
    },
    linksStore: {
      async getLinked(ref) {
        const item = items.get(ref);
        return item ? structuredClone({ markers: item.markers || [], metadata: item.metadata || [] }) : { markers: [], metadata: [] };
      }
    },
    /** The writes to one table: [command name, input]. */
    writesTo: name => db.writes.filter(([, input]) => input.TableName === name),
    state: () => ({
      markers: Object.fromEntries([...table].sort(([a], [b]) => a.localeCompare(b))),
      links: Object.fromEntries([...items].sort(([a], [b]) => a.localeCompare(b)).map(([ref, item]) => [ref, Object.fromEntries(Object.entries(item).filter(([k]) => k !== 'entityRef'))]))
    })
  };
  return db;
}

describe('## import-wikidata-story: write mode, backup and revert (#17)', () => {
  const PETER = { _id: 'Peter_II_of_Aragon', name: 'Peter II of Aragon', type: 'p', year: 1178, coo: [-0.88, 41.65] };
  const MURET = { _id: 'Battle_of_Muret', name: 'Battle of Muret', type: 'b', year: 1213, coo: [1.27, 43.46], wd: 'Q1', ln: { en: 'Muret' } };
  const INITIAL = {
    markers: [PETER, MURET],
    links: {
      '1:ae|ruler|ARA': { markers: [['Battle_of_Muret', 'a']], metadata: [['e_x', 'e']] },
      // One side only: the marker names the ruler, the ruler not the marker.
      '0:Peter_II_of_Aragon': { markers: [], metadata: [['ae|ruler|ARA', 'a']] }
    }
  };
  const sparql = () => fakeSparql({
    titles: { 'Crown of Aragon': 'Q200' },
    people: [
      personRow('Q200', 'Q11', { links: 40, birth: 1178, death: 1213 }),
      personRow('Q200', 'Q12', { links: 30, birth: 1208, death: 1276 })
    ],
    battles: [battleRow('Q200', 'Q1', { links: 25, year: 1213 }), battleRow('Q200', 'Q2', { links: 10, year: 1212, picture: 'Navas.jpg' })],
    labels: [
      ...labelRows('Q11', 'Peter II of Aragon', { en: 'Peter II of Aragon', es: 'Pedro II de Aragón' }),
      ...labelRows('Q12', 'James I of Aragon', { en: 'James I of Aragon', ca: 'Jaume I' }),
      ...labelRows('Q1', 'Battle of Muret'),
      ...labelRows('Q2', 'Battle of Las Navas de Tolosa')
    ]
  });
  const modelsOf = db => ({
    Metadata: {
      findByIdsComplete: async ids => [{ _id: 'ruler', data: { ARA } }, { _id: 'a_ruler_ARA', data: { influence: [{ 1162: [1, 1, 1] }, { 1716: [1, 1, 1] }] } }].filter(m => ids.includes(m._id))
    },
    Marker: { findByIdsComplete: async ids => ids.filter(id => db.table.has(id)).map(id => structuredClone(db.table.get(id))) },
    linksStore: db.linksStore
  });
  const JAMES_IMG = commonsImageUrl(pic('Q12.jpg').value);
  const PETER_ADD = { ln: { en: 'Peter II of Aragon', es: 'Pedro II de Aragón' }, end: 1213, wd: 'Q11', img: commonsImageUrl(pic('Q11.jpg').value) };
  const NEW_LINKS = ['Peter_II_of_Aragon', 'James_I_of_Aragon', 'Battle_of_Las_Navas_de_Tolosa'].map(id => ['addLink', '1:ae|ruler|ARA', `0:${id}`, 'b', 'b']);

  let dir;
  let invalidations;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wikidata-story-write-'));
    fs.mkdirSync(path.join(dir, 'backups'));
    fs.mkdirSync(path.join(dir, 'reports'));
    invalidations = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  let second = 0;
  const reportsDir = () => path.join(dir, 'reports');
  const latestReport = () => path.join(reportsDir(), fs.readdirSync(reportsDir()).sort().pop());
  // A write run approves the report of a dry run just before it (the
  // maintainer's check), unless the test names one.
  const run = async (db, argv, lines = [], errors = []) => {
    if (argv.includes('--apply') && argv.includes('--confirm') && !argv.includes('--approved')) {
      expect(await run(db, argv.filter(a => !['--apply', '--confirm'].includes(a)).filter((a, i, list) => a !== 'EDIST' && list[i - 1] !== '--distribution-id' ? a !== '--distribution-id' : false))).to.equal(true);
      return run(db, [...argv, '--approved', latestReport()], lines, errors);
    }
    second += 1;
    return main(argv, l => lines.push(l), {
      error: e => errors.push(e),
      models: modelsOf(db),
      sparql: sparql(),
      client: db.client,
      reportRoot: path.join(dir, 'reports'),
      backupRoot: path.join(dir, 'backups'),
      now: new Date(Date.UTC(2026, 11, 16, 12, 0, second)),
      invalidate: async (resources, options) => { invalidations.push([resources, options]); return true; }
    });
  };
  const backups = () => fs.readdirSync(path.join(dir, 'backups')).filter(f => f.endsWith('.json')).sort().map(f => path.join(dir, 'backups', f));
  const APPLY = ['--apply', '--confirm', '--distribution-id', 'EDIST'];

  it('writes the backup before the first write: the markers it changes as read and every links item it changes', async () => {
    const db = memoryDb(INITIAL);
    let backupAtFirstWrite = null;
    db.beforeWrite = async () => { if (backupAtFirstWrite === null) backupAtFirstWrite = backups(); };
    expect(await run(db, APPLY)).to.equal(true);
    expect(backupAtFirstWrite).to.have.length(1);
    const [file] = backups();
    expect(path.basename(file)).to.match(new RegExp(`^\\d{8}T\\d{6}Z-${BACKUP_KIND}\\.json$`));
    expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
    const backup = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(backup).to.include({ kind: BACKUP_KIND, markersTable: MarkerDynamo.tableName, linksTable: 'chronas-links' });
    expect(backup.markers).to.deep.equal([PETER]);
    expect(backup.completes).to.deep.equal([{ _id: 'Peter_II_of_Aragon', wd: 'Q11', add: PETER_ADD }]);
    // The new markers in full: the revert deletes one only while it is as created.
    expect(backup.creates.map(m => [m._id, m.type, m.wd, m.origin])).to.deep.equal([
      ['James_I_of_Aragon', 'wp', 'Q12', 'wikidata'],
      ['Battle_of_Las_Navas_de_Tolosa', 'wb', 'Q2', 'wikidata']
    ]);
    expect(backup.creates[0]).to.have.property('name', 'James I of Aragon');
    expect(backup.links).to.deep.equal({
      '1:ae|ruler|ARA': INITIAL.links['1:ae|ruler|ARA'],
      '0:Peter_II_of_Aragon': INITIAL.links['0:Peter_II_of_Aragon'],
      '0:James_I_of_Aragon': { markers: [], metadata: [] },
      '0:Battle_of_Las_Navas_de_Tolosa': { markers: [], metadata: [] }
    });
    expect(backup.addLinks.map(l => [l.source, l.target, l.type1, l.type2])).to.deep.equal(NEW_LINKS.map(c => c.slice(1)));
    // The links items of the backup were read again, with ConsistentRead, before the first write.
    expect(db.reads.filter(([table]) => table === LINKS).every(([, , consistent]) => consistent === true)).to.equal(true);
  });

  it('backs up the links items as they are at the write, not as the plan read them', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    // Another writer links Peter as 'a' after the plan.
    db.items.get('1:ae|ruler|ARA').markers.push(['Peter_II_of_Aragon', 'a']);
    const result = await apply(p, { client: db.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result).to.include({ linked: 2, error: null });
    const backup = JSON.parse(fs.readFileSync(backups()[0], 'utf8'));
    expect(backup.links['1:ae|ruler|ARA'].markers).to.deep.equal([['Battle_of_Muret', 'a'], ['Peter_II_of_Aragon', 'a']]);
    // The ruler lists Peter by now: neither side of that link is touched.
    expect(db.state().links['1:ae|ruler|ARA'].markers).to.deep.include(['Peter_II_of_Aragon', 'a']);
    expect(db.state().links['0:Peter_II_of_Aragon']).to.deep.equal(INITIAL.links['0:Peter_II_of_Aragon']);
  });

  it('writes nothing when the backup cannot be written', async () => {
    const db = memoryDb(INITIAL);
    const errors = [];
    expect(await run(db, [])).to.equal(true);
    const ok = await main([...APPLY, '--approved', latestReport()], () => {}, {
      error: e => errors.push(e), models: modelsOf(db), sparql: sparql(), client: db.client,
      reportRoot: path.join(dir, 'reports'), backupRoot: path.join(dir, 'missing'),
      invalidate: async (...args) => { invalidations.push(args); return true; }
    });
    expect(ok).to.equal(false);
    expect(errors[0]).to.match(/^No backup, nothing written: /);
    expect(db.writes).to.deep.equal([]);
    expect(db.state()).to.deep.equal(memoryDb(INITIAL).state());
    expect(invalidations).to.deep.equal([]);
  });

  it('creates the new markers with a conditional put and every field', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    const puts = db.writesTo(MarkerDynamo.tableName).filter(([name]) => name === 'PutCommand').map(([, input]) => input);
    expect(puts.map(p => p.ConditionExpression)).to.deep.equal(['attribute_not_exists(#id)', 'attribute_not_exists(#id)']);
    expect(puts[0].ExpressionAttributeNames).to.deep.equal({ '#id': '_id' });
    expect(puts[0].Item).to.deep.equal({
      _id: 'James_I_of_Aragon', name: 'James I of Aragon', wiki: 'James_I_of_Aragon', type: 'wp', year: 1208, end: 1276, coo: [1, 2],
      origin: 'wikidata', wd: 'Q12', ln: { ca: 'Jaume I', en: 'James I of Aragon' }, img: JAMES_IMG, data: { source: 'wikidata' }
    });
    expect(puts[1].Item).to.include({ _id: 'Battle_of_Las_Navas_de_Tolosa', type: 'wb', year: 1212, origin: 'wikidata', wd: 'Q2' });
    expect(puts[1].Item.data).to.deep.equal({ source: 'wikidata' });
  });

  it('never overwrites a marker that appeared since the plan, and links it not', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    const other = { _id: 'Battle_of_Las_Navas_de_Tolosa', name: 'Navas', type: 'b', year: 1212 };
    db.table.set(other._id, structuredClone(other));
    const lines = [];
    const result = await apply(p, { client: db.client, log: l => lines.push(l), backupRoot: path.join(dir, 'backups') });
    expect(result.error).to.equal(null);
    expect(result).to.include({ created: 1, completed: 1, linked: 2 });
    expect(result.skipped).to.deep.equal([{ _id: 'Battle_of_Las_Navas_de_Tolosa', step: 'create' }]);
    expect(db.table.get(other._id)).to.deep.equal(other);
    expect(db.state().links['1:ae|ruler|ARA'].markers.map(e => e[0])).to.deep.equal(['Battle_of_Muret', 'Peter_II_of_Aragon', 'James_I_of_Aragon']);
    expect(db.items.has('0:Battle_of_Las_Navas_de_Tolosa')).to.equal(false);
    expect(lines.join('\n')).to.include('skipped create Battle_of_Las_Navas_de_Tolosa');
  });

  it('completes an existing marker only with its missing fields, each while it is still absent; never year or type', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    const updates = db.writes.filter(([name]) => name === 'UpdateCommand').map(([, input]) => input);
    expect(updates).to.have.length(1);
    const [u] = updates;
    expect(u.Key).to.deep.equal({ _id: 'Peter_II_of_Aragon' });
    expect(u.UpdateExpression).to.equal('SET #f0 = :v0, #f1 = :v1, #f2 = :v2, #f3 = :v3');
    expect(Object.values(u.ExpressionAttributeNames)).to.deep.equal(['_id', 'ln', 'end', 'wd', 'img']);
    expect(u.ConditionExpression).to.equal('attribute_exists(#id) AND attribute_not_exists(#f0) AND attribute_not_exists(#f1) AND attribute_not_exists(#f2) AND attribute_not_exists(#f3)');
    expect(db.table.get('Peter_II_of_Aragon')).to.deep.equal({ ...PETER, ...PETER_ADD });
    // Muret had every field: no write.
    expect(db.table.get('Battle_of_Muret')).to.deep.equal(MURET);
  });

  it('a coo that is invalid as read is replaced only while it is still that value', async () => {
    const db = memoryDb({ ...INITIAL, markers: [{ ...PETER, coo: 'x', end: null }, MURET] });
    await run(db, APPLY);
    const [u] = db.writes.filter(([name]) => name === 'UpdateCommand').map(([, input]) => input);
    expect(Object.values(u.ExpressionAttributeNames)).to.deep.equal(['_id', 'ln', 'end', 'wd', 'img', 'coo']);
    expect(u.ConditionExpression).to.include('attribute_type(#f1, :null)').and.to.include('#f4 = :o4');
    expect(u.ExpressionAttributeValues).to.include({ ':o4': 'x', ':null': 'NULL' });
    expect(db.table.get('Peter_II_of_Aragon').coo).to.deep.equal([1, 2]);
  });

  it('skips and reports a marker whose condition fails, and still links it', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    db.table.get('Peter_II_of_Aragon').img = 'https://upload.wikimedia.org/other.jpg';
    const lines = [];
    const result = await apply(p, { client: db.client, log: l => lines.push(l), backupRoot: path.join(dir, 'backups') });
    expect(result.skipped).to.deep.equal([{ _id: 'Peter_II_of_Aragon', step: 'complete' }]);
    expect(result).to.include({ created: 2, completed: 0, linked: 3 });
    expect(db.table.get('Peter_II_of_Aragon')).to.deep.equal({ ...PETER, img: 'https://upload.wikimedia.org/other.jpg' });
    expect(lines.join('\n')).to.include('skipped complete Peter_II_of_Aragon: the marker changed since it was read or is gone (ln, end, wd, img not set)');
  });

  it('links no marker that is gone or has another wd by now, also one with no field to complete', async () => {
    for (const [i, change] of ['gone', 'otherWd'].entries()) {
      // Peter has every field already, so the import only links him.
      const db = memoryDb({ ...INITIAL, markers: [{ ...PETER, ...PETER_ADD }, MURET] });
      const p = await plan({ models: modelsOf(db), sparql: sparql() });
      expect(p.completes.find(c => c._id === 'Peter_II_of_Aragon').fields).to.deep.equal([]);
      if (change === 'gone') db.table.delete('Peter_II_of_Aragon');
      else db.table.get('Peter_II_of_Aragon').wd = 'Q99';
      const lines = [];
      const result = await apply(p, { client: db.client, log: l => lines.push(l), backupRoot: path.join(dir, 'backups'), now: new Date(Date.UTC(2026, 11, 16, 13, 0, i)) });
      expect(result).to.include({ linked: 2, error: null });
      expect(result.skipped).to.deep.equal([{ _id: 'Peter_II_of_Aragon', step: 'link' }]);
      expect(lines.join('\n')).to.include(change === 'gone' ? 'the marker is gone (no link)' : 'the marker has wd Q99 now, not Q11 (no link)');
      expect(db.state().links['1:ae|ruler|ARA'].markers.map(e => e[0])).to.not.include('Peter_II_of_Aragon');
      expect(db.state().links['0:Peter_II_of_Aragon']).to.deep.equal(INITIAL.links['0:Peter_II_of_Aragon']);
    }
  });

  it('a completion that fails because the wd changed to another item links the marker not', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    db.table.get('Peter_II_of_Aragon').wd = 'Q99';
    const result = await apply(p, { client: db.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result.skipped).to.deep.equal([{ _id: 'Peter_II_of_Aragon', step: 'complete' }, { _id: 'Peter_II_of_Aragon', step: 'link' }]);
    expect(result).to.include({ completed: 0, linked: 2 });
    expect(db.state().links['1:ae|ruler|ARA'].markers.map(e => e[0])).to.not.include('Peter_II_of_Aragon');
  });

  it('adds each link both ways (type b) where the ruler does not list the marker yet, each links item written once, the ruler\'s last', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    const linkWrites = db.writesTo(LINKS);
    expect(linkWrites.map(([name, input]) => [name, input.Item.entityRef])).to.deep.equal([
      ['PutCommand', '0:Peter_II_of_Aragon'], ['PutCommand', '0:James_I_of_Aragon'], ['PutCommand', '0:Battle_of_Las_Navas_de_Tolosa'], ['PutCommand', '1:ae|ruler|ARA']
    ]);
    // On each attribute as read, the lists compared in full.
    expect(linkWrites.map(([, input]) => input.ConditionExpression)).to.deep.equal([
      'attribute_exists(#ref) AND #s0 = :o0 AND #s1 = :o1', 'attribute_not_exists(#ref)', 'attribute_not_exists(#ref)',
      'attribute_exists(#ref) AND #s0 = :o0 AND #s1 = :o1'
    ]);
    expect(linkWrites[3][1].ExpressionAttributeValues).to.deep.equal({ ':o0': INITIAL.links['1:ae|ruler|ARA'].markers, ':o1': INITIAL.links['1:ae|ruler|ARA'].metadata });
    // Each marker's links item in one transaction with the check of the
    // marker's wd, and the ruler's item with the checks of all three.
    const checks = [
      ['Peter_II_of_Aragon', 'attribute_exists(#id) AND #wd = :wd', { ':wd': 'Q11' }],
      ['James_I_of_Aragon', 'attribute_exists(#id) AND #wd = :wd', { ':wd': 'Q12' }],
      ['Battle_of_Las_Navas_de_Tolosa', 'attribute_exists(#id) AND #wd = :wd', { ':wd': 'Q2' }]
    ];
    expect(db.writes.filter(([name]) => name === 'ConditionCheck').map(([, input]) => [input.Key._id, input.ConditionExpression, input.ExpressionAttributeValues])).to.deep.equal([...checks, ...checks]);
    expect(db.state().links['1:ae|ruler|ARA']).to.deep.equal({
      markers: [['Battle_of_Muret', 'a'], ['Peter_II_of_Aragon', 'b'], ['James_I_of_Aragon', 'b'], ['Battle_of_Las_Navas_de_Tolosa', 'b']],
      metadata: [['e_x', 'e']]
    });
    expect(db.state().links['0:James_I_of_Aragon']).to.deep.equal({ markers: [], metadata: [['ae|ruler|ARA', 'b']] });
  });

  it('invalidates /v1/markers* and /v1/metadata* after a run, also one that stopped at an error', async () => {
    const db = memoryDb(INITIAL);
    expect(await run(db, APPLY)).to.equal(true);
    expect(invalidations).to.deep.equal([[['markers', 'metadata'], { distributionId: 'EDIST' }]]);

    const failing = memoryDb(INITIAL);
    failing.beforeWrite = async () => { throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }); };
    const errors = [];
    expect(await run(failing, APPLY, [], errors)).to.equal(false);
    expect(errors).to.deep.equal(['Rate exceeded']);
    expect(invalidations).to.have.length(2);
    expect(invalidations[1][0]).to.deep.equal(['markers', 'metadata']);
  });

  it('is safe to run again: a stopped run continues, and a finished one finds nothing to do', async () => {
    const whole = memoryDb(INITIAL);
    await run(whole, APPLY);
    const earlier = backups().length;

    const db = memoryDb(INITIAL);
    let writes = 0;
    db.beforeWrite = async () => { writes += 1; if (writes === 4) throw new Error('connection lost'); };
    const lines = [];
    expect(await run(db, APPLY, lines)).to.equal(false);
    expect(lines.join('\n')).to.include('Stopped: 2 markers created, 1 completed, 0 links added');
    db.beforeWrite = null;
    expect(await run(db, APPLY)).to.equal(true);
    expect(db.state()).to.deep.equal(whole.state());

    const before = db.writes.length;
    const again = [];
    invalidations = [];
    expect(await run(db, APPLY, again)).to.equal(true);
    expect(again).to.include('Nothing to change.');
    expect(db.writes.length).to.equal(before);
    expect(invalidations).to.deep.equal([]);
    expect(backups()).to.have.length(earlier + 2);

    // Each backup reverts what its own run wrote (its journal): the latest first.
    expect(await run(db, ['--revert', backups()[earlier + 1], '--confirm'])).to.equal(true);
    expect(db.state()).to.not.deep.equal(memoryDb(INITIAL).state());
    expect(await run(db, ['--revert', backups()[earlier], '--confirm'])).to.equal(true);
    expect(db.state()).to.deep.equal(memoryDb(INITIAL).state());
  });

  it('a run that stopped after the markers\' links items leaves no link that only the ruler names, and the next run adds the ruler\'s side', async () => {
    const whole = memoryDb(INITIAL);
    await run(whole, APPLY);
    const db = memoryDb(INITIAL);
    db.beforeWrite = async (name, id) => { if (id === '1:ae|ruler|ARA') throw new Error('connection lost'); };
    expect(await run(db, APPLY)).to.equal(false);
    expect(db.state().links['1:ae|ruler|ARA']).to.deep.equal(INITIAL.links['1:ae|ruler|ARA']);
    expect(db.state().links['0:James_I_of_Aragon']).to.deep.equal({ markers: [], metadata: [['ae|ruler|ARA', 'b']] });
    db.beforeWrite = null;
    const lines = [];
    expect(await run(db, APPLY, lines)).to.equal(true);
    expect(lines.join('\n')).to.include('3 links added (1 links items written in 1 attempts)');
    expect(db.state()).to.deep.equal(whole.state());
    expect(await run(db, ['--revert', backups()[2], '--confirm'])).to.equal(true);
    expect(await run(db, ['--revert', backups()[1], '--confirm'])).to.equal(true);
    expect(db.state()).to.deep.equal(memoryDb(INITIAL).state());
  });

  it('never overwrites a links item that changed since the backup; the next run adds what is missing', async () => {
    const db = memoryDb(INITIAL);
    // Another writer adds an entry to the ruler's item just before the import's put.
    db.beforeWrite = async (name, id) => {
      if (id === '1:ae|ruler|ARA' && db.beforeWrite) {
        db.beforeWrite = null;
        db.items.get('1:ae|ruler|ARA').metadata.push(['e_y', 'e']);
      }
    };
    const lines = [];
    const errors = [];
    // A skipped write fails the run: the approved plan was not made in full (Kiro, api-fixes-final-4).
    expect(await run(db, APPLY, lines, errors)).to.equal(false);
    expect(lines.join('\n')).to.include('skipped link 1:ae|ruler|ARA: its links item changed since the backup (3 links not added');
    expect(errors).to.deep.equal(['Not every write of the approved plan was made by this run: 1 planned writes skipped, 0 found written already (.apply.skipped, .apply.already); check each before going on.']);
    const report = JSON.parse(fs.readFileSync(latestReport(), 'utf8'));
    expect(report.apply).to.include({ ok: false, error: null });
    expect(report.apply.unfinished).to.include('1 planned writes skipped');
    expect(report.apply.skipped).to.deep.equal([{ _id: '1:ae|ruler|ARA', step: 'link' }]);
    expect(db.state().links['1:ae|ruler|ARA']).to.deep.equal({ markers: [['Battle_of_Muret', 'a']], metadata: [['e_x', 'e'], ['e_y', 'e']] });
    expect(await run(db, APPLY)).to.equal(true);
    expect(db.state().links['1:ae|ruler|ARA'].markers.map(e => e[0])).to.deep.equal(['Battle_of_Muret', 'Peter_II_of_Aragon', 'James_I_of_Aragon', 'Battle_of_Las_Navas_de_Tolosa']);
    expect(db.state().links['1:ae|ruler|ARA'].metadata).to.deep.equal([['e_x', 'e'], ['e_y', 'e']]);
  });

  it('refuses before any write a plan in which a links item would be over LINK_ITEM_MAX_BYTES', async () => {
    const big = [['x'.repeat(LINK_ITEM_MAX_BYTES), 'a']];
    // Known to the plan already: refused from the plan.
    const known = memoryDb({ ...INITIAL, links: { ...INITIAL.links, '1:ae|ruler|ARA': { markers: big, metadata: [] } } });
    const p = await plan({ models: modelsOf(known), sparql: sparql() });
    expect(p.counts.tooLargeLinkItems).to.equal(1);
    let result = await apply(p, { client: known.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result.error.message).to.match(/^Refusing to write anything: the links item of ARA would be over 390000 bytes/);
    // Grown since the plan: refused from the items read again.
    const grown = memoryDb(INITIAL);
    const q = await plan({ models: modelsOf(grown), sparql: sparql() });
    grown.items.get('1:ae|ruler|ARA').markers.push(...big);
    result = await apply(q, { client: grown.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result.error.message).to.equal('Refusing to write anything: the links item of 1:ae|ruler|ARA would be over 390000 bytes');
    expect(known.writes.concat(grown.writes)).to.deep.equal([]);
    expect(backups()).to.deep.equal([]);
  });

  it('a put whose answer was lost (sent twice) counts as written already', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    db.table.set('James_I_of_Aragon', structuredClone(p.creates[0].marker));
    const result = await apply(p, { client: db.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result.already).to.deep.equal(['James_I_of_Aragon']);
    expect(result.skipped).to.deep.equal([]);
    expect(result.linked).to.equal(3);
  });

  it('fails a write run that found a planned write made already, and names it in the report', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    const james = structuredClone(p.creates.find(c => c.marker._id === 'James_I_of_Aragon').marker);
    // Another writer puts the same marker between the dry run and the import's put.
    db.beforeWrite = async (name, id) => {
      if (name === 'PutCommand' && id === 'James_I_of_Aragon' && db.beforeWrite) {
        db.beforeWrite = null;
        db.table.set(id, structuredClone(james));
      }
    };
    const errors = [];
    expect(await run(db, APPLY, [], errors)).to.equal(false);
    expect(errors).to.deep.equal(['Not every write of the approved plan was made by this run: 0 planned writes skipped, 1 found written already (.apply.skipped, .apply.already); check each before going on.']);
    const report = JSON.parse(fs.readFileSync(latestReport(), 'utf8'));
    expect(report.apply).to.include({ ok: false, error: null });
    expect(report.apply.already).to.deep.equal(['James_I_of_Aragon']);
    expect(report.apply.skipped).to.deep.equal([]);
    expect(invalidations, 'invalidated all the same').to.have.length(1);
  });

  it('--revert removes the new markers and their links, and the added fields only where they are still the imported value', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    const [file] = backups();
    db.table.get('Peter_II_of_Aragon').end = 1214;
    invalidations = [];
    const lines = [];
    expect(await run(db, ['--revert', file, '--confirm', '--distribution-id=EDIST'], lines)).to.equal(true);
    const expected = memoryDb(INITIAL).state();
    expected.markers.Peter_II_of_Aragon.end = 1214;
    expect(db.state()).to.deep.equal(expected);
    // The one-sided link of Peter is back to 'a', not removed.
    expect(db.state().links['0:Peter_II_of_Aragon']).to.deep.equal({ markers: [], metadata: [['ae|ruler|ARA', 'a']] });
    expect(lines.join('\n')).to.include('left Peter_II_of_Aragon.end').and.to.include('6 link entries removed or set back, 3 fields removed or set back, 2 markers deleted, 1 left as they are.');
    expect(invalidations).to.deep.equal([[['markers', 'metadata'], { distributionId: 'EDIST' }]]);
    const deletes = db.writesTo(MarkerDynamo.tableName).filter(([name]) => name === 'DeleteCommand').map(([, input]) => input);
    expect(deletes.map(d => d.Key._id)).to.deep.equal(['James_I_of_Aragon', 'Battle_of_Las_Navas_de_Tolosa']);
    // On every field as created, lists and maps compared in full.
    const [james] = deletes;
    expect(james.ConditionExpression.split(' AND ')).to.have.length(Object.keys(james.ExpressionAttributeNames).length);
    expect(Object.values(james.ExpressionAttributeNames)).to.include.members(['_id', 'name', 'type', 'year', 'origin', 'wd', 'ln', 'coo', 'img']);
    expect(james.ConditionExpression).to.not.include('size(');
    expect(Object.values(james.ExpressionAttributeValues)).to.deep.include({ ca: 'Jaume I', en: 'James I of Aragon' }).and.to.deep.include([1, 2]);
  });

  it('--revert leaves a new marker that is not the import\'s any more and a link whose type changed', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    db.table.get('James_I_of_Aragon').wd = 'Q99';
    db.items.get('1:ae|ruler|ARA').markers.find(e => e[0] === 'Battle_of_Las_Navas_de_Tolosa')[1] = 'a';
    const lines = [];
    const result = await revert(backups()[0], { client: db.client, log: l => lines.push(l) });
    expect(result.error).to.equal(null);
    expect(result.left).to.deep.equal(['link 1:ae|ruler|ARA -> 0:Battle_of_Las_Navas_de_Tolosa', 'James_I_of_Aragon', 'Battle_of_Las_Navas_de_Tolosa']);
    expect(lines.join('\n')).to.include('left Battle_of_Las_Navas_de_Tolosa: a link of it was left');
    expect(db.table.has('James_I_of_Aragon')).to.equal(true);
    expect(db.table.has('Battle_of_Las_Navas_de_Tolosa')).to.equal(true);
  });

  it('--revert keeps a new marker that was edited or that another entry links since the import', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    db.table.get('Battle_of_Las_Navas_de_Tolosa').name = 'Las Navas';
    db.items.get('0:James_I_of_Aragon').metadata.push(['e_y', 'e']);
    const lines = [];
    const result = await revert(backups()[0], { client: db.client, log: l => lines.push(l) });
    expect(result).to.include({ deleted: 0, links: 6, error: null });
    expect(lines.join('\n')).to.include('left James_I_of_Aragon: links name it that the import did not add')
      .and.to.include('left Battle_of_Las_Navas_de_Tolosa: changed since the import');
    expect(db.state().links['0:James_I_of_Aragon']).to.deep.equal({ markers: [], metadata: [['e_y', 'e']] });
    expect(db.table.has('James_I_of_Aragon') && db.table.has('Battle_of_Las_Navas_de_Tolosa')).to.equal(true);
  });

  it('against dynalite (the DynamoDB of the tests, no AWS): applies, survives a stop between the two sides, and reverts', async function () {
    this.timeout(20000);
    const server = dynalite({ createTableMs: 0 });
    await new Promise((resolve, reject) => server.listen(0, e => (e ? reject(e) : resolve())));
    try {
      const raw = new DynamoDBClient({ region: 'eu-west-1', endpoint: `http://localhost:${server.address().port}`, credentials: { accessKeyId: 'fake', secretAccessKey: 'fake' } });
      const doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
      for (const [TableName, key] of [[MarkerDynamo.tableName, '_id'], [LINKS, 'entityRef']]) {
        await raw.send(new CreateTableCommand({ TableName, KeySchema: [{ AttributeName: key, KeyType: 'HASH' }], AttributeDefinitions: [{ AttributeName: key, AttributeType: 'S' }], BillingMode: 'PAY_PER_REQUEST' }));
      }
      for (const m of INITIAL.markers) await doc.send(new PutCommand({ TableName: MarkerDynamo.tableName, Item: m }));
      for (const [ref, item] of Object.entries(INITIAL.links)) await doc.send(new PutCommand({ TableName: LINKS, Item: { entityRef: ref, ...item } }));
      const scan = async (TableName, key) => Object.fromEntries(((await doc.send(new ScanCommand({ TableName, ConsistentRead: true }))).Items || [])
        .map(({ [key]: id, ...rest }) => [id, key === '_id' ? { _id: id, ...rest } : rest]).sort(([a], [b]) => a.localeCompare(b)));
      const state = async () => ({ markers: await scan(MarkerDynamo.tableName, '_id'), links: await scan(LINKS, 'entityRef') });
      const initial = await state();
      const get = async (TableName, Key) => (await doc.send(new GetCommand({ TableName, Key }))).Item;
      const models = {
        ...modelsOf(memoryDb()),
        Marker: { findByIdsComplete: async ids => (await Promise.all(ids.map(id => get(MarkerDynamo.tableName, { _id: id })))).filter(Boolean) },
        linksStore: { getLinked: async ref => ({ markers: [], metadata: [], ...(await get(LINKS, { entityRef: ref })) }) }
      };
      let failRuler = true;
      // dynalite has no transactions and compares no list or map in a
      // condition (DynamoDB does: EQ is supported for all data types,
      // including lists and maps). Such a write is checked here, against a
      // consistent read of dynalite's item, and sent without its condition;
      // every other write goes to dynalite as it is.
      const keyOf = input => (input.TableName === LINKS ? 'entityRef' : '_id');
      const itemOf = async input => get(input.TableName, { [keyOf(input)]: input.Item ? input.Item[keyOf(input)] : input.Key[keyOf(input)] });
      const unconditioned = input => Object.fromEntries(Object.entries(input).filter(([k]) => !['ConditionExpression', 'ExpressionAttributeNames', 'ExpressionAttributeValues'].includes(k)));
      const comparesDocuments = input => Object.values(input.ExpressionAttributeValues || {}).some(v => v !== null && typeof v === 'object');
      const send = async (command) => {
        if (failRuler && command instanceof PutCommand && command.input.Item.entityRef === '1:ae|ruler|ARA') throw new Error('connection lost');
        if (!(command instanceof PutCommand || command instanceof DeleteCommand) || !comparesDocuments(command.input)) return doc.send(command);
        if (!conditionHolds(await itemOf(command.input), command.input)) throw conditionFailed();
        return doc.send(new command.constructor(unconditioned(command.input)));
      };
      const client = {
        send: async (command) => {
          if (!(command instanceof TransactWriteCommand)) return send(command);
          const actions = command.input.TransactItems.map(action => Object.entries(action)[0]);
          const reasons = [];
          for (const [, input] of actions) reasons.push({ Code: conditionHolds(await itemOf(input), input) ? 'None' : 'ConditionalCheckFailed' });
          if (reasons.some(r => r.Code !== 'None')) throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons });
          for (const [op, input] of actions) {
            if (op === 'Put') await send(new PutCommand(unconditioned(input)));
            else if (op === 'Delete') await send(new DeleteCommand(unconditioned(input)));
          }
          return {};
        }
      };
      const options = second => ({ error: () => {}, models, sparql: sparql(), client, reportRoot: path.join(dir, 'reports'), backupRoot: path.join(dir, 'backups'), now: new Date(Date.UTC(2026, 11, 16, 14, 0, second)), invalidate: async () => true });
      // Each write run approves the dry run just before it.
      const approved = async (second) => {
        expect(await main([], () => {}, options(second))).to.equal(true);
        return [...APPLY, '--approved', latestReport()];
      };
      expect(await main(await approved(10), () => {}, options(0))).to.equal(false);
      expect((await state()).links['0:James_I_of_Aragon']).to.deep.equal({ markers: [], metadata: [['ae|ruler|ARA', 'b']] });
      expect((await state()).links['1:ae|ruler|ARA']).to.deep.equal(INITIAL.links['1:ae|ruler|ARA']);
      failRuler = false;
      expect(await main(await approved(11), () => {}, options(1))).to.equal(true);
      const after = await state();
      expect(after.links['1:ae|ruler|ARA'].markers.map(e => e[0])).to.deep.equal(['Battle_of_Muret', 'Peter_II_of_Aragon', 'James_I_of_Aragon', 'Battle_of_Las_Navas_de_Tolosa']);
      expect(after.links['0:Peter_II_of_Aragon']).to.deep.equal({ markers: [], metadata: [['ae|ruler|ARA', 'b']] });
      expect(after.markers.Peter_II_of_Aragon).to.deep.equal({ ...PETER, ...PETER_ADD });
      expect(after.markers.James_I_of_Aragon).to.include({ type: 'wp', origin: 'wikidata', wd: 'Q12' });
      const lines = [];
      // The latest run first: the ruler's side, which only the second run wrote.
      expect(await main(['--revert', backups()[1], '--confirm'], l => lines.push(l), options(2))).to.equal(true);
      expect(lines.pop()).to.equal('3 link entries removed or set back, 0 fields removed or set back, 0 markers deleted, 0 left as they are.');
      expect(await main(['--revert', backups()[0], '--confirm'], l => lines.push(l), options(3))).to.equal(true);
      // dynalite compares no map or list in a condition (DynamoDB does: EQ is
      // supported for all data types, including lists and maps), so here the
      // imported ln of Peter is left and reported; everything else is as before.
      expect(lines.join('\n')).to.include('left Peter_II_of_Aragon.ln').and.to.include('3 link entries removed or set back, 3 fields removed or set back, 2 markers deleted, 1 left');
      const reverted = await state();
      delete reverted.markers.Peter_II_of_Aragon.ln;
      expect(reverted).to.deep.equal(initial);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('applies and reverts links items with legacy entries [id] (links added before 2026-12-09), and reads its backup back before the first write', async () => {
    const LEGACY = {
      ...INITIAL,
      links: {
        '1:ae|ruler|ARA': { markers: [['Battle_of_Muret', 'a'], ['Alfons_IV']], metadata: [['e_x', 'e']] },
        '0:Peter_II_of_Aragon': { markers: [], metadata: [['ae|ruler|ARA']] }
      }
    };
    const db = memoryDb(LEGACY);
    expect(await run(db, APPLY)).to.equal(true);
    expect(db.state().links['0:Peter_II_of_Aragon']).to.deep.equal({ markers: [], metadata: [['ae|ruler|ARA', 'b']] });
    expect(db.state().links['1:ae|ruler|ARA'].markers.slice(0, 2)).to.deep.equal([['Battle_of_Muret', 'a'], ['Alfons_IV']]);
    expect(await run(db, ['--revert', backups()[0], '--confirm'])).to.equal(true);
    // Peter's entry is [id] again, not [id, undefined].
    expect(db.state()).to.deep.equal(memoryDb(LEGACY).state());

    // An entry --revert would refuse: nothing is written.
    const odd = memoryDb({ ...INITIAL, links: { ...INITIAL.links, '1:ae|ruler|ARA': { markers: [['Battle_of_Muret', 'a', 'x']], metadata: [] } } });
    const p = await plan({ models: modelsOf(odd), sparql: sparql() });
    const result = await apply(p, { client: odd.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result.error.message).to.match(/^The backup would not revert, nothing written: .*the links item of "1:ae\|ruler\|ARA" as read is missing or not a links item/);
    expect(odd.writes).to.deep.equal([]);
  });

  it('never overwrites a links item in which an entry was replaced or retyped since it was read (the same lengths), in the write mode and in the revert', async () => {
    const db = memoryDb(INITIAL);
    db.beforeWrite = async (name, id) => {
      if (id === '1:ae|ruler|ARA' && db.beforeWrite) {
        db.beforeWrite = null;
        db.items.get('1:ae|ruler|ARA').metadata[0] = ['e_y', 'e'];
      }
    };
    const lines = [];
    expect(await run(db, APPLY, lines)).to.equal(false);
    expect(lines.join('\n')).to.include('skipped link 1:ae|ruler|ARA: its links item changed since the backup');
    expect(db.state().links['1:ae|ruler|ARA']).to.deep.equal({ markers: [['Battle_of_Muret', 'a']], metadata: [['e_y', 'e']] });

    const done = memoryDb(INITIAL);
    await run(done, APPLY);
    const file = backups().at(-1);
    done.beforeWrite = async (name, id) => {
      if (id === '1:ae|ruler|ARA' && done.beforeWrite) {
        done.beforeWrite = null;
        done.items.get('1:ae|ruler|ARA').markers[0] = ['Battle_of_Muret', 'e'];
      }
    };
    const result = await revert(file, { client: done.client, log: () => {} });
    expect(result.left).to.include('links item 1:ae|ruler|ARA');
    expect(done.state().links['1:ae|ruler|ARA'].markers).to.have.length(4);
    expect(done.state().links['1:ae|ruler|ARA'].markers[0]).to.deep.equal(['Battle_of_Muret', 'e']);
  });

  it('links no marker that is gone or got another wd between its write and its links item (one transaction)', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    db.beforeWrite = async (name, id) => { if (name === 'ConditionCheck' && id === 'James_I_of_Aragon') db.table.get(id).wd = 'Q99'; };
    const lines = [];
    const result = await apply(p, { client: db.client, log: l => lines.push(l), backupRoot: path.join(dir, 'backups') });
    expect(result).to.include({ created: 2, linked: 2, error: null });
    expect(result.skipped).to.deep.equal([{ _id: 'James_I_of_Aragon', step: 'link' }]);
    expect(lines.join('\n')).to.include('skipped link James_I_of_Aragon: the marker is gone or its wd changed just before the link');
    expect(db.state().links).to.not.have.property('0:James_I_of_Aragon');
    expect(db.state().links['1:ae|ruler|ARA'].markers.map(e => e[0])).to.deep.equal(['Battle_of_Muret', 'Peter_II_of_Aragon', 'Battle_of_Las_Navas_de_Tolosa']);
  });

  it('measures a links item as it is written, with the attributes it keeps', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    db.items.get('1:ae|ruler|ARA').note = 'x'.repeat(LINK_ITEM_MAX_BYTES);
    const result = await apply(p, { client: db.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result.error.message).to.equal('Refusing to write anything: the links item of 1:ae|ruler|ARA would be over 390000 bytes');
    expect(db.writes).to.deep.equal([]);

    const kept = memoryDb(INITIAL);
    kept.items.get('1:ae|ruler|ARA').note = 'kept';
    expect(await run(kept, APPLY)).to.equal(true);
    expect(kept.items.get('1:ae|ruler|ARA')).to.include({ note: 'kept' });
    const [, put] = kept.writesTo(LINKS).find(([, input]) => input.Item?.entityRef === '1:ae|ruler|ARA');
    expect(put.ConditionExpression).to.equal('attribute_exists(#ref) AND #s0 = :o0 AND #s1 = :o1 AND #s2 = :o2');
    expect(put.ExpressionAttributeNames['#s2']).to.equal('note');
  });

  it('--revert keeps a new marker whose list or map changed (the same size) between its read and the delete', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    db.beforeWrite = async (name, id) => {
      if (name === 'DeleteCommand' && id === 'James_I_of_Aragon') db.table.get(id).ln = { ca: 'Jaume I', en: 'James the Conqueror' };
    };
    const lines = [];
    const result = await revert(backups()[0], { client: db.client, log: l => lines.push(l) });
    expect(result).to.include({ deleted: 1, error: null });
    expect(lines.join('\n')).to.include('left James_I_of_Aragon: changed during the revert');
    expect(db.table.get('James_I_of_Aragon').ln.en).to.equal('James the Conqueror');
  });

  it('--revert refuses a file that is not a backup of this import, before any write', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    const backup = JSON.parse(fs.readFileSync(backups()[0], 'utf8'));
    const cases = [
      [{ ...backup, kind: 'decode-marker-names' }, /is not a import-wikidata-story-backup backup/],
      [{ ...backup, markersTable: 'other' }, /is a backup of the tables "other"/],
      [{ ...backup, creates: [{ _id: 'Battle_of_Muret', type: 'b', wd: 'Q1' }] }, /the new marker "Battle_of_Muret" is not one of this import/],
      [{ ...backup, completes: [{ _id: 'Peter_II_of_Aragon', add: { year: 1 } }] }, /the completed marker "Peter_II_of_Aragon"/],
      [{ ...backup, addLinks: [{ source: '1:e_x', target: '0:Battle_of_Muret', type1: 'b', type2: 'b' }] }, /the link "0:Battle_of_Muret"/],
      // Parseable, but what the revert would act on is missing or malformed.
      [{ ...backup, links: {} }, /the links item of "1:ae\|ruler\|ARA" as read is missing or not a links item/],
      [{ ...backup, links: { ...backup.links, '0:James_I_of_Aragon': { markers: 'x', metadata: [] } } }, /the links item of "0:James_I_of_Aragon"/],
      [{ ...backup, creates: backup.creates.map(m => ({ ...m, origin: undefined })) }, /the new marker "James_I_of_Aragon"/],
      [{ ...backup, markers: ['x'] }, /the markers as read are not a list of markers/],
      [{ ...backup, markers: [{ ...PETER, end: 5 }] }, /the completed marker "Peter_II_of_Aragon"/],
      [{ ...backup, completes: [{ ...backup.completes[0], add: { ...PETER_ADD, img: 'https://example.org/x.jpg' } }] }, /the completed marker "Peter_II_of_Aragon"/],
      [{ ...backup, completes: [{ ...backup.completes[0], add: { ...PETER_ADD, wd: 'Q12' } }] }, /the completed marker "Peter_II_of_Aragon"/],
      // Damaged: an action listed twice.
      [{ ...backup, creates: [...backup.creates, backup.creates[0]] }, /a marker is listed twice/],
      [{ ...backup, addLinks: [...backup.addLinks, backup.addLinks[0]] }, /a link is listed twice/]
    ];
    const writes = db.writes.length;
    for (const [content, message] of cases) {
      const file = path.join(dir, 'edited.json');
      fs.writeFileSync(file, JSON.stringify(content));
      const error = await revert(file, { client: db.client, log: () => {} }).catch(e => e);
      expect(error.message).to.match(message);
    }
    expect(db.writes.length).to.equal(writes);
  });

  // Kiro, api-import-full: the revert undoes what the run committed (its journal), not what it planned.
  it('journals every write before it is sent and after its answer, fsynced next to the backup (0600, no temporary file left)', async () => {
    const db = memoryDb(INITIAL);
    expect(await run(db, APPLY)).to.equal(true);
    const files = fs.readdirSync(path.join(dir, 'backups')).sort();
    expect(files).to.have.length(2);
    expect(files[0]).to.equal(files[1].replace(/\.json$/, '.journal'));
    const journal = path.join(dir, 'backups', files[0]);
    expect(fs.statSync(journal).mode & 0o777).to.equal(0o600);
    const entries = fs.readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(entries.slice(0, 2)).to.deep.equal([{ step: 'create', _id: 'James_I_of_Aragon', at: 'start' }, { step: 'create', _id: 'James_I_of_Aragon', outcome: 'written' }]);
    expect(entries.filter(e => e.outcome).map(e => `${e.step} ${e._id ?? e.ref} ${e.outcome}`)).to.deep.equal([
      'create James_I_of_Aragon written', 'create Battle_of_Las_Navas_de_Tolosa written', 'complete Peter_II_of_Aragon written',
      'links 0:Peter_II_of_Aragon written', 'links 0:James_I_of_Aragon written', 'links 0:Battle_of_Las_Navas_de_Tolosa written', 'links 1:ae|ruler|ARA written'
    ]);
  });

  it('--revert leaves a marker another writer created first, though it looks like the import\'s', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    const theirs = { ...p.creates[0].marker };
    // Another process puts the same marker just before the import's conditional put.
    db.beforeWrite = async (name, id) => { if (name === 'PutCommand' && id === theirs._id && !db.table.has(id)) db.table.set(id, structuredClone(theirs)); };
    const result = await apply(p, { client: db.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result).to.include({ created: 1, error: null });
    expect(result.already).to.deep.equal([theirs._id]);
    db.beforeWrite = null;
    const lines = [];
    expect(await revert(backups()[0], { client: db.client, log: l => lines.push(l) })).to.include({ deleted: 1, error: null });
    expect(lines.join('\n')).to.include(`left create ${theirs._id}: found written already (by this run, or by another writer first); check it by hand`);
    expect(db.table.get(theirs._id)).to.deep.equal(theirs);
  });

  it('--revert leaves a field and a link another writer set to the imported value first', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    db.beforeWrite = async (name, id, table) => {
      // Another writer sets Peter's end, and links James from the ruler, as the import would.
      if (name === 'UpdateCommand' && id === 'Peter_II_of_Aragon' && db.table.get(id).end === undefined) db.table.get(id).end = 1213;
      if (table === LINKS && id === '0:James_I_of_Aragon' && !db.items.get('1:ae|ruler|ARA').markers.some(e => e[0] === 'James_I_of_Aragon')) {
        db.items.get('1:ae|ruler|ARA').markers.push(['James_I_of_Aragon', 'b']);
      }
    };
    const result = await apply(p, { client: db.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result.skipped).to.deep.include({ _id: 'Peter_II_of_Aragon', step: 'complete' });
    expect(result.skipped).to.deep.include({ _id: '1:ae|ruler|ARA', step: 'link' });
    db.beforeWrite = null;
    const before = db.state();
    const outcome = await revert(backups()[0], { client: db.client, log: () => {} });
    expect(outcome.error).to.equal(null);
    expect(db.state().markers.Peter_II_of_Aragon.end, 'the other writer\'s end').to.equal(1213);
    expect(db.state().links['1:ae|ruler|ARA'], 'the other writer\'s link').to.deep.equal(before.links['1:ae|ruler|ARA']);
  });

  it('--revert leaves a links item whose write got no answer unless the item holds its entries, and keeps the marker then', async () => {
    const db = memoryDb(INITIAL);
    // The ruler's write lands, but its answer is lost.
    db.beforeWrite = async (name, id) => { if (name === 'PutCommand' && id === '1:ae|ruler|ARA') db.lost = true; };
    const send = db.client.send.bind(db.client);
    db.client.send = async (command) => {
      const answer = await send(command);
      if (db.lost) { db.lost = false; throw new Error('socket hang up'); }
      return answer;
    };
    expect(await run(db, APPLY)).to.equal(false);
    const lines = [];
    const result = await revert(backups()[0], { client: db.client, log: l => lines.push(l) });
    expect(result.error).to.equal(null);
    expect(lines.join('\n')).to.include('left link 1:ae|ruler|ARA -> 0:James_I_of_Aragon: the run stopped before the answer of this write; check it by hand');
    expect(lines.join('\n')).to.include('left James_I_of_Aragon: a link of it was left');
    expect(db.state().links['1:ae|ruler|ARA'].markers).to.deep.include(['James_I_of_Aragon', 'b']);
    expect(db.table.has('James_I_of_Aragon')).to.equal(true);
  });

  it('refuses a journal entry its backup does not name', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    fs.appendFileSync(backups()[0].replace(/\.json$/, '.journal'), `${JSON.stringify({ step: 'create', _id: 'Battle_of_Muret', outcome: 'written' })}\n`);
    const writes = db.writes.length;
    const error = await revert(backups()[0], { client: db.client, log: () => {} }).catch(e => e);
    expect(error.message).to.match(/"Battle_of_Muret" is not in its backup$/);
    expect(db.writes.length).to.equal(writes);
  });

  it('--revert puts a new marker back when an attribute or a link was added between its read and the delete', async () => {
    for (const change of ['attribute', 'link']) {
      const db = memoryDb(INITIAL);
      await run(db, APPLY);
      db.beforeWrite = async (name, id) => {
        if (name !== 'DeleteCommand' || id !== 'James_I_of_Aragon') return;
        if (change === 'attribute') db.table.get(id).note = 'added by an editor';
        else db.items.set('0:James_I_of_Aragon', { entityRef: '0:James_I_of_Aragon', markers: [], metadata: [['e_new', 'e']] });
      };
      const lines = [];
      const result = await revert(backups()[0], { client: db.client, log: l => lines.push(l) });
      expect(result, change).to.include({ deleted: 1, error: null });
      expect(lines.join('\n')).to.include(`left James_I_of_Aragon: ${change === 'attribute' ? 'an attribute was added during the revert' : 'a link to it was added during the revert'}; put back as it was`);
      expect(db.table.get('James_I_of_Aragon')).to.include({ wd: 'Q12', ...(change === 'attribute' ? { note: 'added by an editor' } : {}) });
      fs.rmSync(path.join(dir, 'backups'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'backups'));
    }
  });

  it('--revert puts a new marker back when a link to it was added after its delete and its own last read', async () => {
    const db = memoryDb(INITIAL);
    await run(db, APPLY);
    const james = structuredClone(db.table.get('James_I_of_Aragon'));
    // James is deleted and his links item read again (empty); the link
    // arrives while the next marker is deleted (Kiro, api-fixes-final-4).
    db.beforeWrite = async (name, id) => {
      if (name !== 'DeleteCommand' || id !== 'Battle_of_Las_Navas_de_Tolosa') return;
      expect(db.table.has('James_I_of_Aragon'), 'James is deleted by then').to.equal(false);
      db.items.set('0:James_I_of_Aragon', { entityRef: '0:James_I_of_Aragon', markers: [], metadata: [['e_new', 'e']] });
    };
    const lines = [];
    const result = await revert(backups()[0], { client: db.client, log: l => lines.push(l) });
    expect(result).to.include({ deleted: 1, error: null });
    expect(lines.join('\n')).to.include('left James_I_of_Aragon: a link to it was added after it was deleted; put back as it was');
    expect(db.table.get('James_I_of_Aragon')).to.deep.equal(james);
    expect(db.table.has('Battle_of_Las_Navas_de_Tolosa')).to.equal(false);
  });

  it('writes the ruler\'s links item only while the markers it adds exist with the wd they were linked with', async () => {
    const db = memoryDb(INITIAL);
    const p = await plan({ models: modelsOf(db), sparql: sparql() });
    // Navas is deleted after its own links item was written, before the ruler's.
    db.beforeWrite = async (name, id) => { if (name === 'ConditionCheck' && id === 'Peter_II_of_Aragon' && db.items.has('0:Battle_of_Las_Navas_de_Tolosa')) db.table.delete('Battle_of_Las_Navas_de_Tolosa'); };
    const lines = [];
    const result = await apply(p, { client: db.client, log: l => lines.push(l), backupRoot: path.join(dir, 'backups') });
    expect(result).to.include({ linked: 2, error: null });
    expect(result.skipped).to.deep.equal([{ _id: 'Battle_of_Las_Navas_de_Tolosa', step: 'link' }]);
    expect(lines.join('\n')).to.include('skipped link Battle_of_Las_Navas_de_Tolosa: the marker is gone or its wd changed before 1:ae|ruler|ARA was written');
    expect(db.state().links['1:ae|ruler|ARA'].markers.map(e => e[0])).to.deep.equal(['Battle_of_Muret', 'Peter_II_of_Aragon', 'James_I_of_Aragon']);
    expect(result.writtenLinks).to.deep.equal([
      { source: '1:ae|ruler|ARA', target: '0:Peter_II_of_Aragon' }, { source: '1:ae|ruler|ARA', target: '0:James_I_of_Aragon' }
    ]);
  });

  it('writes a ruler\'s links item in transactions of at most MAX_GUARDS marker checks', async () => {
    const many = Array.from({ length: 150 }, (_, i) => `M${i}`);
    const db = memoryDb({ markers: many.map(id => ({ _id: id, type: 'wp', year: 1200, wd: `Q${1000 + Number(id.slice(1))}` })), links: {} });
    const p = {
      creates: [],
      completes: many.map(id => ({ _id: id, wd: db.table.get(id).wd, fields: [], add: {} })),
      links: many.map(id => ({ ruler: 'ARA', source: '1:ae|ruler|ARA', target: `0:${id}`, type1: 'b', type2: 'b' })),
      rulers: [{ id: 'ARA', linkItemBytes: 100 }],
      read: { markers: [], links: {} }
    };
    const result = await apply(p, { client: db.client, log: () => {}, backupRoot: path.join(dir, 'backups') });
    expect(result).to.include({ linked: 150, error: null });
    const rulerTransactions = db.writes.filter(([name, input]) => name === 'PutCommand' && input.Item.entityRef === '1:ae|ruler|ARA');
    expect(rulerTransactions).to.have.length(2);
    expect(db.state().links['1:ae|ruler|ARA'].markers).to.have.length(150);
    expect(MAX_GUARDS).to.equal(99);
    // The ruler's item is read for the backup and again before each part: 3
    // consistent reads, as the cost estimate counts them (Kiro, api-fixes-final-4).
    expect(db.reads.filter(([table, key]) => table === LINKS && key === '1:ae|ruler|ARA')).to.have.length(3);
    expect(result).to.include({ linkItems: 152, linkAttempts: 152 });
  });

  it('--apply writes only the plan of the approved dry run, and its report tells what the run did', async () => {
    const db = memoryDb(INITIAL);
    expect(await run(db, [])).to.equal(true);
    const approvedFile = latestReport();
    // The table changes after the review: the plan differs, nothing is written.
    db.table.delete('Peter_II_of_Aragon');
    const errors = [];
    expect(await run(db, [...APPLY, '--approved', approvedFile], [], errors)).to.equal(false);
    expect(errors[0]).to.match(/^Refusing to write anything: the plan differs from the approved dry run /);
    expect(db.writes).to.deep.equal([]);
    expect(invalidations).to.deep.equal([]);
    const refused = JSON.parse(fs.readFileSync(latestReport(), 'utf8'));
    expect(refused).to.include({ dryRun: false });
    expect(refused.apply).to.include({ backup: null, ok: false });
    expect(refused.apply.error).to.match(/plan differs/);
    // A dry run report is required, not an apply report.
    expect(await run(db, [...APPLY, '--approved', latestReport()], [], errors)).to.equal(false);
    expect(errors[1]).to.match(/is not the report of a dry run of this import$/);

    const fresh = memoryDb(INITIAL);
    expect(await run(fresh, APPLY)).to.equal(true);
    const report = JSON.parse(fs.readFileSync(latestReport(), 'utf8'));
    expect(report.apply).to.include({ created: 2, completed: 1, linked: 3, error: null, invalidated: true, ok: true });
    expect(path.basename(report.apply.backup)).to.equal(path.basename(backups()[0]));
    expect(path.basename(report.apply.journal)).to.equal(path.basename(backups()[0]).replace(/\.json$/, '.journal'));
    expect(report.apply.writtenLinks).to.have.length(3);
  });
});
