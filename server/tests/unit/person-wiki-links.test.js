import { expect } from 'chai';

import { words, nameMatches, isSuspect, pickCandidate, decide } from '../../../scripts/data-validation/person-wiki-links.js';

describe('person-wiki-links (#224)', () => {
  it('words() strips diacritics and punctuation', () => {
    expect(words('Adlân \'Alî')).to.deep.equal(['adlan', 'ali']);
  });

  it('nameMatches() needs the words of the name in order, and its regnal numeral', () => {
    expect(nameMatches('Injong', ['Injong of Goryeo'])).to.equal(true);
    expect(nameMatches('Ballala I', ['Veera Ballala I'])).to.equal(true);
    expect(nameMatches('Ballala I', ['Ballala'])).to.equal(false);
    expect(nameMatches('Robert III', ['Robert I of Alençon'])).to.equal(false);
    expect(nameMatches('Krishnaraja I', ['Krishna I'])).to.equal(false);
    expect(nameMatches('Ali Muhammad Khan', ['Muhammad Ali Khan Wallajah'])).to.equal(false);
    expect(nameMatches('I', ['Anyone'])).to.equal(false);
  });

  it('isSuspect() flags years far outside the linked lifetime', () => {
    expect(isSuspect(1020, 1957, null)).to.equal(true); // Vasudev -> Sadhguru
    expect(isSuspect(1077, -989, -930)).to.equal(true); // Solomon of Hungary -> biblical Solomon
    expect(isSuspect(950, 995, 1078)).to.equal(false);
    expect(isSuspect(1000, null, null)).to.equal(false);
    expect(isSuspect(406, 1000, 453)).to.equal(false); // Attila: Wikidata birth after death
  });

  describe('pickCandidate()', () => {
    const marker = { _id: 'Injong_of_Joseon', name: 'Injong', year: 1109 };
    const goryeo = { qid: 'Q1', title: 'Injong_of_Goryeo', birth: 1109, death: 1146, names: ['Injong of Goryeo'], ruler: true };
    const joseon = { qid: 'Q2', title: 'Injong_of_Joseon', birth: 1515, death: 1545, names: ['Injong of Joseon'], ruler: true };

    it('takes the one human born in the marker year, never the current article', () => {
      expect(pickCandidate(marker, [joseon, goryeo])).to.equal(goryeo);
    });

    it('falls back to someone born up to 70 years before the marker year, alive in it', () => {
      const late = { ...goryeo, birth: 1060 };
      expect(pickCandidate(marker, [late])).to.equal(late);
      expect(pickCandidate(marker, [{ ...late, death: 1100 }])).to.equal(null);
      expect(pickCandidate(marker, [{ ...goryeo, birth: 1030 }])).to.equal(null);
    });

    it('needs a ruler or office holder for a one-word name', () => {
      expect(pickCandidate(marker, [{ ...goryeo, ruler: false }])).to.equal(null);
      const anna = { _id: 'Karl_von_Habsburg', name: 'Anna', year: 1612 };
      const scholar = { qid: 'Q5', title: 'Anna_Maria_van_Schurman', birth: 1607, death: 1678, names: ['Anna Maria van Schurman'], ruler: false };
      expect(pickCandidate(anna, [scholar])).to.equal(null);
      const twoWords = { _id: 'X', name: 'Garcia Fernandez', year: 938 };
      expect(pickCandidate(twoWords, [{ qid: 'Q6', title: 'García_Fernández_of_Castile', birth: 938, death: 995, names: ['García Fernández of Castile'], ruler: false }]))
        .to.have.property('qid', 'Q6');
    });

    it('returns null when several fit equally', () => {
      const other = { ...goryeo, qid: 'Q3', title: 'Injong_(monk)', birth: 1107, names: ['Injong'] };
      const third = { ...goryeo, qid: 'Q4', title: 'Injong_(poet)', birth: 1111, names: ['Injong'] };
      expect(pickCandidate(marker, [other, third])).to.equal(null);
      expect(pickCandidate(marker, [other, third, goryeo])).to.equal(goryeo);
    });

    it('ignores candidates whose names do not match', () => {
      expect(pickCandidate(marker, [{ ...goryeo, names: ['Someone else'] }])).to.equal(null);
    });
  });

  describe('decide()', () => {
    const dao = { qid: 'Q7', title: 'King_Dao_of_Zhou', birth: null, death: -520, names: ['King Dao of Zhou'], ruler: true };

    it('gives a shared target to the closest marker and deletes the others', () => {
      const plan = decide([
        { _id: 'Hu_Jintao', name: 'Dao', year: -574, linkedBirth: 1942, candidates: [dao] },
        { _id: 'Lu_Zhongyi', name: 'Dao', year: -559, linkedBirth: 1849, linkedDeath: 1925, candidates: [dao] }
      ]);
      expect(plan.map(p => [p._id, p.action])).to.deep.equal([['Hu_Jintao', 'delete-duplicate'], ['Lu_Zhongyi', 'relink']]);
    });

    it('deletes without a candidate, skips a failed search, drops inconsistent lifespans', () => {
      const plan = decide([
        { _id: 'Hans_Zimmer', name: 'Long', year: 105, linkedBirth: 1957, candidates: [] },
        { _id: 'Sadhguru', name: 'Vasudev', year: 1020, linkedBirth: 1957, candidates: null },
        { _id: 'Attila', name: 'Attila', year: 406, linkedBirth: 1000, linkedDeath: 453, candidates: [] }
      ]);
      expect(plan.map(p => [p._id, p.action])).to.deep.equal([['Hans_Zimmer', 'delete'], ['Sadhguru', 'skip']]);
    });
  });
});
