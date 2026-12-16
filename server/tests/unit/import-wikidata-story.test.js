import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  APP_LANGUAGES, APPLY_REFUSED, COMPLETABLE_FIELDS, LINK_ITEM_WARN_BYTES, MAX_PER_RULER, MIN_PERSON_SITELINKS, USER_AGENT,
  applyRules, buildBattleQuery, buildLabelQuery, buildPeopleQuery, buildTitleQuery,
  chronasYear, commonsImageUrl, createSparqlClient, groupRows, lifetimeOf, main,
  missingFields, parseLabels, parsePoint, plan, printPlan, sparqlString, titleOf
} from '../../../scripts/maintenance/import-wikidata-story.js';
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
  });

  describe('rules', () => {
    const lifetime = { from: 1100, to: 1300 };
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
          origin: 'wikidata', wd: 'Q12', ln: { ca: 'Jaume I', en: 'James I of Aragon' }, end: 1276, img: commonsImageUrl(pic('Q12.jpg').value)
        },
        {
          _id: 'Battle_of_Las_Navas_de_Tolosa', name: 'Battle of Las Navas de Tolosa', wiki: 'Battle_of_Las_Navas_de_Tolosa', type: 'wb', year: 1212, coo: [3, 4],
          origin: 'wikidata', wd: 'Q2', ln: { en: 'Battle of Las Navas de Tolosa' }, img: commonsImageUrl(pic('Navas.jpg').value)
        }
      ]);
      expect(p.completes).to.deep.equal([
        {
          _id: 'Peter_II_of_Aragon', type: 'p', wd: 'Q11', fields: ['ln', 'end', 'wd', 'img'],
          add: { ln: { en: 'Peter II of Aragon', es: 'Pedro II de Aragón' }, end: 1213, wd: 'Q11', img: commonsImageUrl(pic('Q11.jpg').value) }
        },
        { _id: 'Battle_of_Muret', type: 'b', wd: 'Q1', fields: [], add: {} }
      ]);
      expect(p.links).to.deep.equal(['Peter_II_of_Aragon', 'James_I_of_Aragon', 'Battle_of_Las_Navas_de_Tolosa'].map(id => ({
        ruler: 'ARA', source: '1:ae|ruler|ARA', target: `0:${id}`, type1: 'b', type2: 'b'
      })));
      expect(p.counts).to.include({ selected: 4, create: 2, createPeople: 1, createBattles: 1, complete: 1, completeUnchanged: 1, links: 3, alreadyLinked: 1 });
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
      expect(Object.keys(missingFields({}, { qid: 'Q1', ln: { en: 'x' }, end: 2, img: 'i', coo: [1, 2], year: 1 }))).to.deep.equal(COMPLETABLE_FIELDS);
    });

    it('leaves a marker whose wd names another item and reports it', async () => {
      const models = fakeModels({ rulers: { ARA }, influence: { ARA: [1100, 1300] }, markers: [{ _id: 'Someone', type: 'p', year: 1200, wd: 'Q999' }] });
      const sparql = fakeSparql({ titles: { 'Crown of Aragon': 'Q200' }, people: [personRow('Q200', 'Q11')], labels: labelRows('Q11', 'Someone') });
      const p = await plan({ models, sparql });
      expect(p.completes).to.deep.equal([]);
      expect(p.conflicts).to.deep.equal([{ _id: 'Someone', wd: 'Q999', wikidata: 'Q11' }]);
      expect(p.links, 'no link to the marker of another item').to.deep.equal([]);
      expect(p.counts).to.include({ links: 0, alreadyLinked: 0 });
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

    it('refuses --apply before anything is read', async () => {
      const errors = [];
      for (const argv of [['--apply'], ['--ruler', 'ARA', '--apply'], ['--apply', '--bogus']]) {
        const ok = await main(argv, () => {}, { error: m => errors.push(m), models: untouchable, sparql: noQueries, reportRoot });
        expect(ok).to.equal(false);
      }
      expect(errors).to.deep.equal([APPLY_REFUSED, APPLY_REFUSED, APPLY_REFUSED]);
      expect(APPLY_REFUSED).to.include('write mode is not built');
      expect(fs.readdirSync(reportRoot)).to.deep.equal([]);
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
      expect(report.creates[0].marker).to.include({ _id: 'Someone', type: 'wp', origin: 'wikidata', wd: 'Q11' });
      expect(lines.join('\n')).to.include('Selected: 1 (1 people, 0 battles)').and.to.include('Create: 1 (1 wp, 0 wb)').and.to.include('DRY RUN: nothing written.');
    });
  });
});
