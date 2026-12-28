/**
 * @fileoverview Unit tests for holding one listed name to a query: which words
 * pair, what admits a name, and what is measured of it.
 * @module tests/services/name-scoring.test
 */

import { describe, expect, it } from 'vitest';
import { type NameOwner, readName } from '@/services/screening/name-reading.js';
import {
  matchName,
  prepareName,
  SOUND_MIN_SIMILARITY,
  soundKeys,
} from '@/services/screening/name-scoring.js';
import { jaroWinkler } from '@/services/screening/text-matching.js';

interface Options {
  common?: string[];
  initials?: boolean;
  minScore?: number;
  owner?: NameOwner;
  sound?: boolean;
}
const match = (query: string, name: string, options: Options = {}) => {
  const { common = [], initials, minScore = 0.85, owner = 'entity', sound = true } = options;
  return matchName(
    prepareName(readName(query, owner), new Set(common), initials),
    prepareName(readName(name, owner)),
    minScore,
    sound ? soundKeys() : undefined,
  );
};
const person = { owner: 'person' } as const;

describe('legal forms in name matching and scoring', () => {
  const FORMS = [
    'PJSC',
    'P.J.S.C.',
    'Public Joint Stock Company',
    'Публичное акционерное общество',
  ];

  it.each(FORMS)('Vnesheconombank %s finds the bank listed without it', (form) => {
    expect(match(`Vnesheconombank ${form}`, 'Vnesheconombank')).toMatchObject({
      covered: 1,
      rankWords: 1,
      score: 1,
    });
  });

  it('scores another company by its own word, not by the form they share', () => {
    expect(match('PJSC Transneft', 'PJSC TATNEFT')).toMatchObject({
      covered: 2,
      score: jaroWinkler('transneft', 'tatneft'),
    });
    expect(jaroWinkler('transneft', 'tatneft')).toBeCloseTo(0.8571, 4);
    expect(match('Acme PJSC', 'Orion PJSC')).toBeUndefined();
  });

  it('counts a shared form for every word it is typed with, in any spelling', () => {
    expect(match('Acme Public Joint Stock Company', 'ПАО Acme')?.covered).toBe(5);
    expect(match('Acme Public Joint Stock Company', 'Acme JSC')?.covered).toBe(1);
  });

  it('counts a form among the parts to account for, so one common word is not enough', () => {
    expect(match('Rosneft Oil Company', 'Lukoil Oil Company')).toBeUndefined();
    expect(match('Rosneft Oil Company', 'Rosneft Oil')).toMatchObject({ rankWords: 2 });
  });

  it('asks for a short form that may be the name’s own, but of a name with no other word', () => {
    expect(match('SC Johnson Company', 'Johnson Industries')).toBeUndefined();
    expect(match('SC Johnson Company', 'Johnson')).toMatchObject({ complete: true });
    expect(match('SC Johnson Company', 'S.C. Johnson Industries')).toMatchObject({
      complete: true,
    });
    // Certain, it is asked of none.
    expect(match('AO Johnson Company', 'Johnson Industries')).toBeDefined();
  });

  it.each(FORMS)('keeps a fully spelled name beside %s and an extra word', (form) => {
    for (const query of [`Triniti ${form} Singapore`, `${form} Triniti Singapore Singapore`]) {
      expect(match(query, 'Triniti')).toMatchObject({ complete: false, covered: 1, score: 1 });
      expect(match(query, 'Orion Triniti')).toBeUndefined();
    }
    expect(match(`Triniti ${form} Singapore Office`, 'Triniti')).toBeUndefined();
  });

  it('compares whole names without their forms', () => {
    // As strings the two are 0.9 alike, all of it the form.
    const llc = 'Общество с ограниченной ответственностью';
    expect(match(`${llc} Вагнер`, `${llc} Ромашка`)).toBeUndefined();
    expect(match('Van den Berg BV', 'Vandenberg B.V.')?.score).toBeCloseTo(0.9611, 4);
    // A short name that only opens the query says nothing of the rest of it.
    expect(match('Nicolas Maduroo Moros', 'Nicolas')).toBeUndefined();
  });
});

describe('letters', () => {
  it.each([
    ['V. Putin', 'Vladimir Vladimirovich PUTIN', 2],
    ['V. Putin', 'Igor Alexandrovich PUTIN', 1],
    ['Putin V.V.', 'Vladimir Vladimirovich PUTIN', 3],
    ['Vladimir Putin', 'PUTIN V.', 2],
    ['Ю. Борисов', 'Yuriy BORISOV', 2],
    ['P. Putin', 'PUTIN', 1],
  ])('an initial takes a word it opens: %j covers %j by %i', (query, name, covered) => {
    expect(match(query, name, person)).toMatchObject({ covered, rankWords: 1, score: 1 });
  });

  it('find no name alone', () => {
    expect(match('V. Putin', 'Vladimir Ivanov', person)).toBeUndefined();
    expect(match('V. Putin', 'V. Tikhomirov Institute')).toBeUndefined();
    expect(match('V. V. Kozlov Plant', 'V. V. Tikhomirov Institute')).toBeUndefined();
  });

  it('let a word alike in sound find a name that writes the same initial', () => {
    expect(match('M. Kaddafi', 'Sayed M. Gaddef Eddam', person)).toMatchObject({
      complete: true,
      covered: 2,
      phonetic: 1,
      score: 1,
    });
    expect(match('S. Hossein', 'Naif Hassan S. ALARIFI', person)).toMatchObject({ covered: 2 });
    expect(match('М. Каддафи', 'Sayed M. Gaddef Eddam', person)).toMatchObject({ covered: 2 });
    // An initial it only opens is no such pair, and neither is an article.
    expect(match('A. Husayn', 'Ali Saddam Hossein', person)).toBeUndefined();
    expect(match('A. Kassem', 'Mustafa Abu al-Qassim', person)).toBeUndefined();
    // The same initial without the sound finds nothing.
    expect(match('M. Kaddafi', 'Sayed M. Eddam', person)).toBeUndefined();
  });

  it('are initials in a person’s name alone', () => {
    expect(match('Orlenko A.', 'Orlenko Atom')).toMatchObject({ covered: 1 });
    expect(match('Orlenko A.', 'Orlenko Artur', person)).toMatchObject({ covered: 2 });
  });

  it('written apart are the word they join to', () => {
    expect(match('MSD Group', 'M.S.D.')).toMatchObject({ covered: 1, score: 1 });
    expect(match('M.S.D. Group', 'MSD Capital')).toMatchObject({ covered: 3 });
    expect(match('BP Trading', 'B.P. Holdings')).toMatchObject({
      covered: 1,
      rankWords: 1,
      score: 1,
    });
    expect(match('B.P. Trading', 'BP Holdings')).toMatchObject({
      covered: 2,
      rankWords: 1,
      score: 1,
    });
  });

  it('find no company by the word they join to when they are a person’s initials', () => {
    const initials = true;
    expect(match('E.P. Ruohimbere', 'EP-GOL')).toBeDefined();
    expect(match('E.P. Ruohimbere', 'EP-GOL', { initials })).toBeUndefined();
    expect(match('B P Kwinana', 'BP Holdings', { initials })).toBeUndefined();
    // Beside a word both names hold, they still count as typed.
    expect(match('E.P. Ruohimbere', 'EP Ruohimbere Estate', { initials })).toMatchObject({
      covered: 3,
      rankWords: 1,
    });
    // Another word of the query that a name writes in dots is no letter of the query's.
    expect(match('E.P. Ruohimbere BP', 'B.P. Ruohimbere', { initials })).toMatchObject({
      covered: 2,
      rankWords: 2,
    });
  });

  it('are all a company holds of the query beside words few names hold', () => {
    const common = ['trading'];
    expect(match('A.N. Tupolev', 'AN Holdings', { common })).toMatchObject({ lettersAlone: true });
    // A word by spelling, by sound, or beside the letters is more than they are.
    expect(match('A.N. Tupolev', 'Tupolev', { common })).toMatchObject({ lettersAlone: false });
    expect(match('A.N. Gaddafi', 'AN Qadhafi', { common })).toMatchObject({ lettersAlone: false });
    expect(match('A.N. Tupolev', 'AN Tupolev', { common })).toMatchObject({ lettersAlone: false });
    // Beside a common word an acronym says more, and typed joined it is a word like any other.
    expect(match('B.P. Trading', 'BP Holdings', { common })).toMatchObject({ lettersAlone: false });
    expect(match('BP Tupolev', 'B.P. Holdings', { common })).toMatchObject({ lettersAlone: false });
    expect(match('B.P.', 'BP Holdings', { common })).toMatchObject({ lettersAlone: false });
  });

  it('complete a name whose article is cut to one: A-Emmeh and Al-Aemeh', () => {
    expect(match('Samen Al A-Emmeh Group', 'Samen Al-Aemeh Group')).toMatchObject({
      complete: true,
    });
  });
});

describe('words pair one to one', () => {
  it.each([
    // One name word for one query word.
    ['Young Yong', 'Ri Yong Mu', 1],
    ['Young Yong', 'Yong Young', 2],
    // An earlier pair moves to make room: `yong` takes `yang`.
    ['Yong Young', 'Yong Yang Young', 2],
  ])('%j covers %i of %j', (query, name, covered) => {
    expect(match(query, name)?.covered).toBe(covered);
  });

  it('completes when every distinct word has one', () => {
    expect(match('Duran Duran', 'Duran Perez')?.complete).toBe(true);
    expect(match('Мэр Мер', 'Mer Trading')?.complete).toBe(false);
    expect(match('Мэр Мер', 'Mer Mer')?.complete).toBe(true);
  });

  it('counts a word by sound at 0.65 or over, and admits no name by sound alone', () => {
    expect(SOUND_MIN_SIMILARITY).toBe(0.65);
    expect(match('Hannibal Gaddafi', 'Hannibal QADHAFI', person)).toMatchObject({
      complete: true,
      covered: 2,
      phonetic: 1,
    });
    expect(
      match('Hannibal Gaddafi', 'Hannibal QADHAFI', { ...person, sound: false }),
    ).toMatchObject({
      complete: false,
      phonetic: 0,
    });
    // `ping` and `bank` share a key at 0.5.
    expect(match('Ping An', 'An Bank')).toMatchObject({ covered: 1, phonetic: 0 });
    expect(match('Gaddafi', 'QADHAFI', person)).toBeUndefined();
  });

  it('finds the most spelling pairs there are over 5,000 random names', () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    const vocabulary = ['anton', 'antin', 'anten', 'boris', 'borys', 'bohdan', 'cyril', 'kyrylo'];
    const draw = () => Array.from({ length: 1 + random(4) }, () => vocabulary[random(8)] as string);
    /** The largest one-to-one assignment, by trying every one. */
    const most = ([word, ...rest]: string[], names: string[]): number =>
      word === undefined
        ? 0
        : Math.max(
            most(rest, names),
            ...names.map((name, i) =>
              jaroWinkler(word, name) >= 0.85 ? 1 + most(rest, names.toSpliced(i, 1)) : 0,
            ),
          );
    for (let i = 0; i < 5_000; i++) {
      const [query, name] = [draw(), draw()];
      const expected = most(query, name);
      const found = match(query.join(' '), name.join(' '), { sound: false });
      const label = `${query} / ${name}`;
      if (found) expect(found.rankWords, label).toBe(expected);
      else expect(expected * 2, label).toBeLessThan(query.length);
    }
  });
});

describe('common words', () => {
  const common = ['group', 'oil', 'trading', 'international'];

  it('admits a name that holds every word few names hold', () => {
    expect(match('Fidesys Oil Group', 'Fidesys')).toBeUndefined();
    expect(match('Fidesys Oil Group', 'Fidesys', { common })).toMatchObject({ rareWords: 1 });
    expect(match('International Fidesys Trading', 'Fidesys LLC', { common })).toBeDefined();
    // Not by sound, and not without all of them.
    expect(match('Fidesys Volna Oil Group', 'Fidesys', { common })).toBeUndefined();
  });

  it('drops no name the rule without them admits', () => {
    expect(match('Fidesys Oil Group', 'Baltic Oil Group', { common })).toMatchObject({
      rareWords: 0,
      rankWords: 2,
    });
  });

  it('says nothing of a query without one, or of nothing else', () => {
    expect(match('Fidesys Volna', 'Fidesys', { common })).toMatchObject({ rareWords: 0 });
    expect(match('Oil Trading Group', 'Oil Group', { common })).toMatchObject({ rareWords: 0 });
  });

  it.each([
    // One rare word that is the whole listed name, forms aside.
    ['Alrosa International Trading', 'Alrosa', 1, true],
    ['Alrosa International Trading', 'PJSC Alrosa', 1, true],
    // One common word is, beside a form both names have.
    ['Group PAO Singapore', 'PJSC Group', 1, true],
    ['Group PAO Singapore', 'Group', 0, false],
    ['Group PAO Singapore', 'Group LLC', 0, false],
    // Two words or more, common or rare, in the query's order or out of it.
    ['Oil Trading Singapore', 'Oil Trading', 2, true],
    ['Oil Trading Singapore', 'Trading Oil Ltd', 2, false],
    ['Alrosa International Trading Group', 'Alrosa Trading', 2, false],
    ['Alrosa International Trading Singapore', 'Alrosa International Trading', 3, true],
    // One spelled loosely, beside one spelled exactly; never both, nor one alone.
    ['Alrossa International Trading', 'Alrosa International', 2, false],
    ['Alrossa Internationl Trading', 'Alrosa International', 0, false],
    ['Alrossa International Trading', 'Alrosa', 0, false],
    // A name with another word of its own is not held in full.
    ['Alrosa International Trading', 'Pacific International Trading', 0, false],
  ])('%j holds %j in full by %i words, in order: %s', (query, name, fullNameWords, inOrder) => {
    expect(match(query, name, { common })).toMatchObject({
      fullNameWords,
      fullNameInOrder: inOrder,
    });
  });

  it('does not take a common word for the rare one it is loosely alike to', () => {
    // `oa` is 0.85 alike to `omar` and pairs with it, though `omar` is the word the name has.
    expect(match('OA Omar', 'Omar', { common: ['omar'] })).toMatchObject({ fullNameWords: 0 });
    expect(match('Omar OA', 'OA', { common: ['omar'] })).toMatchObject({ fullNameWords: 1 });
  });

  it('reads a name in full, and its order, through a romanization', () => {
    const cyrillic = { common: ['банк'] };
    expect(match('Алроса Инвест Банк', 'Alrosa Invest', cyrillic)).toMatchObject({
      fullNameInOrder: true,
      fullNameWords: 2,
    });
    expect(match('Алроса Банк Инвест', 'Alrosa Invest', cyrillic)).toMatchObject({
      fullNameInOrder: false,
      fullNameWords: 2,
    });
  });

  it('counts pairs from three up, one of them exact, whatever else the name holds', () => {
    const pairs = (query: string, name: string) =>
      match(query, name, { common, minScore: 0.85 })?.spelledPairs;
    expect(pairs('Oil Trading Group Singapore', 'Oil Trading Group Baltic')).toBe(3);
    expect(pairs('Oil Trading Singapore', 'Baltic Oil Trading')).toBe(0);
    expect(pairs('Oil Trading Groupe Singapore', 'Baltic Oil Trading Group')).toBe(3);
    // Three loose pairs.
    expect(pairs('Alrossa Internationl Tradings', 'Alrosa International Trading House')).toBe(0);
  });

  it('measures neither in a query of rare words alone, or of common ones', () => {
    for (const [query, name] of [
      ['Alrosa Volna Baltic Kvant', 'Alrosa Volna Baltic'],
      ['Oil Trading Group International', 'Oil Trading Group'],
    ] as const) {
      expect(match(query, name, { common }), query).toMatchObject({
        fullNameInOrder: false,
        fullNameWords: 0,
        rareWords: 0,
        spelledPairs: 0,
      });
    }
  });
});

it('matches nothing where either name has no word', () => {
  expect(match('', 'Acme')).toBeUndefined();
  expect(match('Acme', '...')).toBeUndefined();
  expect(match('', '')).toBeUndefined();
});
