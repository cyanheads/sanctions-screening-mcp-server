/**
 * @fileoverview Unit tests for holding one listed name to a query: which words
 * pair, what admits a name, and what is measured of it.
 * @module tests/services/name-scoring.test
 */

import { describe, expect, it } from 'vitest';
import { type NameOwner, readName } from '@/services/screening/name-reading.js';
import {
  compareNameMatch,
  matchName,
  prepareName,
  SOUND_MIN_SIMILARITY,
  soundKeys,
} from '@/services/screening/name-scoring.js';
import { extractAddressPlaces } from '@/services/screening/screening-service.js';
import { jaroWinkler } from '@/services/screening/text-matching.js';
import { expectLinearTime } from './_linear-time.js';

interface Options {
  broad?: string[];
  common?: string[];
  initials?: boolean;
  minScore?: number;
  owner?: NameOwner;
  places?: string[];
  screening?: 'company' | 'other';
  sound?: boolean;
}
const match = (query: string, name: string, options: Options = {}) => {
  const {
    broad = [],
    common = [],
    initials,
    minScore = 0.85,
    owner = 'entity',
    places = [],
    sound = true,
  } = options;
  return matchName(
    prepareName(readName(query, owner), new Set(common), initials, new Set(places), new Set(broad)),
    prepareName(readName(name, owner)),
    minScore,
    sound ? soundKeys() : undefined,
    options.screening,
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
    // Whole-name similarity never rides on the joined initials alone (issue #157).
    expect(match('E.P. Montague', 'EP-MNT', { initials })).toBeUndefined();
    expect(match('E.P. Montague', 'EP-MNG', { initials })).toBeUndefined();
    // A typo in the other word beside matching joined letters still admits.
    expect(match('Alantis M.Z.', 'Atlantis MZ', { initials })).toMatchObject({
      covered: 3,
      rankWords: 1,
    });
    expect(match('Aler B.G. AD', 'ADLER BG AD', { initials })).toMatchObject({
      rankWords: 1,
    });
    // Spacing variants on the remaining words stay admitted even when initials are stripped.
    expect(match('E.P. Vandenberg', 'EP Van den Berg', { initials })?.score).toBeCloseTo(0.9611, 4);
    // When initials is set with no two-letter pair in the query, whole-name matching is unchanged.
    expect(match('Vandenberg', 'Van den Berg', { initials })?.score).toBeCloseTo(0.9611, 4);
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

  it('reports the best word score separately from coverage for competing spellings', () => {
    const query = 'Gasprom International Trading';
    const near = match(query, 'Public Joint Stock Company Gazprom Neft', { common });
    expect(near?.score).toBeCloseTo(0.9238, 4);
    expect(near).toMatchObject({ covered: 1, complete: false, exactWords: 0, rareWords: 1 });
    expect(match(query, 'Greenland Oil & Gas Trading FZE', { common })).toMatchObject({
      score: 1,
      covered: 2,
      complete: false,
      exactWords: 1,
      rareWords: 1,
    });
  });

  it('counts near spelling on the paired rare word, even when another word scores 1 (#164)', () => {
    const query = 'Malchite Design Bureau';
    for (const broad of [[], ['malchite']]) {
      const options = { common: ['design', 'bureau'], broad };
      expect(match(query, 'Malachite Design Bureau', options)).toMatchObject({
        score: 1,
        covered: 3,
        spelledPairs: 3,
        nearDistinctiveWords: broad.length === 0 ? 1 : 0,
        nearRareWords: 1,
        exactRareWords: 0,
      });
      expect(match(query, 'Machine Design Bureau', options)).toMatchObject({
        score: 1,
        covered: 3,
        spelledPairs: 3,
        nearRareWords: 0,
        exactRareWords: 0,
      });
      expect(match(query, 'Malchite Design', options)).toMatchObject({
        nearRareWords: 0,
        exactRareWords: 1,
      });
    }
  });

  it('requires a complete common or broad phrase in order, with no place word (#166)', () => {
    const options = {
      common: ['industries', 'general', 'technology', 'abu', 'ali', 'hassan', 'mohamed'],
      broad: ['marine', 'hussein'],
      places: ['hong', 'kong'],
      screening: 'other',
    } satisfies Options;
    for (const [query, name, orderedCommonName] of [
      ['Marine Industries Consulting', 'Marine Industries', true],
      ['Consulting General Technology Ltd', 'General Technology Limited', true],
      ['Hassan Mohamed Hussein', 'HASSAN Mohamed', true],
      ['Marine Consulting Industries', 'Marine Industries', false],
      ['Industries Marine Consulting', 'Marine Industries', false],
      ['Marine Industries Consulting', 'Pacific Marine Industries', false],
      ['Marine Industries Consulting', 'Marime Industries', false],
      ['Abu Maryam Ali', 'Abu Ali', false],
      ['Rosneft Hong Kong', 'Hong Kong', false],
      ['Rosneft Hong Kong Industries', 'Hong Kong Industries', false],
    ] as const) {
      expect(match(query, name, options), query).toMatchObject({
        fullNameWords: 0,
        orderedCommonName,
      });
    }
    expect(
      match('Marine Industries Consulting', 'Marine Industries', {
        common: ['industries'],
        broad: ['marine'],
        sound: false,
      }),
    ).toMatchObject({ orderedCommonName: false });
  });

  it('requires all the company words exactly and at least one distinctive word (#167)', () => {
    const options = {
      common,
      broad: ['marine'],
      places: ['singapore'],
      screening: 'company',
    } satisfies Options;
    expect(match('Volna Hikvision Consulting', 'Hikvision', options)).toMatchObject({
      complete: false,
      score: 1,
      covered: 1,
      exactDistinctiveWords: 0,
      fullNameWords: 0,
    });
    expect(match('Fidesys Volna Oil Group Consulting', 'Oil Fidesys Ltd', options)).toMatchObject({
      covered: 2,
      complete: false,
    });
    for (const name of [
      'Hikvison',
      'Hikvision Digital',
      'Hikvision Hikvision',
      'Marine',
      'Singapore',
      'Group',
    ]) {
      expect(match('Hikvision Volna Marine Singapore Group', name, options), name).toBeUndefined();
    }
  });

  it('says when a name is a whole company name in the query, and when nothing else admits it', () => {
    const options = { common, places: ['singapore'], screening: 'company' } satisfies Options;
    const facts = (query: string, name: string, extra: Options = {}) => {
      const found = match(query, name, { ...options, ...extra });
      return found && [found.wholeCompanyName, found.wholeCompanyNameAlone];
    };
    // One word of four: no other rule admits it.
    expect(facts('Volna Hikvision Zelvan Group', 'Hikvision LLC')).toEqual([true, true]);
    // One word of two, and two of four, account for half the query.
    expect(facts('Hikvision Zelvan', 'Hikvision')).toEqual([true, false]);
    expect(facts('Volna Hikvision Zelvan Group', 'Volna Hikvision')).toEqual([true, false]);
    // The only distinctive word of the query admits it by itself.
    expect(facts('Hikvision Trading Oil Group', 'Hikvision')).toEqual([true, false]);
    // A word of its own the query lacks, a misspelled one, or no distinctive one.
    expect(facts('Hikvision Zelvan', 'Hikvision Digital')).toEqual([false, false]);
    expect(facts('Hikvision Zelvan', 'Hikvison')).toEqual([false, false]);
    expect(facts('Singapore Trading', 'Trading')).toEqual([false, false]);
    // Where a name cannot be a company's.
    expect(facts('Hikvision Zelvan', 'Hikvision', { screening: 'other' })).toEqual([false, false]);
  });

  it.each([
    // It accounts for half the query, so it is a name in full like any other.
    // Under #184, `Freedom General Trading Port` spells 3/4 words with 2 tight distinctive words
    // (`freedom` exact, `genral`~`general` near) and ranks above `Star LLC`.
    [
      'Freedom Star Genral Trading',
      ['Freedom Star', 'Freedom Star General Trading', 'Freedom General Trading Port', 'Star LLC'],
    ],
    // With only one distinctive word (`freedom` exact; `general` and `trading` common),
    // the 3/4 partial match stays below the #167 company (`Star LLC`).
    [
      'Freedom Star General Trading',
      ['Freedom Star General Trading', 'Freedom Star', 'Star LLC', 'Freedom General Trading Port'],
    ],
    // A word the query repeats counts once.
    ['Mohamed Omar Mohamed Khalid', ['Mohamed Omar Khalid', 'Khalid LLC', 'Mohamed Mohamed Saad']],
    // Words of one tier alone have no name in full, so the company keeps no place of its own.
    ['John Michael Smith', ['Jon Michael Smith', 'Michael Smith', 'Smith LLC']],
    // An initial is no word to spell.
    ['B. Zelvan Rostok Marine', ['Zelvan Rostock Marine', 'Rostok LLC', 'Zelvan Marine Port']],
  ])('ranks a name only the company rule admits below every word of %j', (query, ranked) => {
    const options = {
      common: ['general', 'trading', 'mohamed', 'marine'],
      screening: 'company',
    } satisfies Options;
    const found = ranked.map((name) => ({ name, match: match(query, name, options) }));
    const order = found.toReversed().sort((a, b) => {
      if (!a.match || !b.match) throw new Error(`${a.name} or ${b.name} does not match`);
      return compareNameMatch(a.match, b.match);
    });
    expect(order.map(({ name }) => name)).toEqual(ranked);
  });

  it('ranks any three names of one query without a cycle', () => {
    const options = {
      common,
      broad: ['marine', 'star'],
      places: ['singapore', 'dubai'],
      screening: 'company',
    } satisfies Options;
    const words = ['Zelvan', 'Zelvann', 'Rostok', 'Star', 'Marine', 'Trading', 'Group', 'Dubai'];
    const names = words.flatMap((a) => [
      `${a} LLC`,
      ...words.flatMap((b) => [`${a} ${b}`, `${b} Trading ${a} Singapore`, `${a} Oil ${b} Port`]),
    ]);
    for (const query of [
      'Zelvan Rostok Star Trading Singapore',
      'Zelvann Rostok Marine Group Dubai Oil',
      'Zelvan Rostock Marinsk',
    ]) {
      const matches = names.flatMap((name) => match(query, name, options) ?? []);
      const ranked = matches.toSorted(compareNameMatch);
      // Sorted by a consistent order, each is at least as good as all after it, not just the next.
      for (const [i, better] of ranked.entries()) {
        for (const worse of ranked.slice(i + 1)) {
          expect(compareNameMatch(better, worse)).toBeLessThanOrEqual(0);
          expect(compareNameMatch(worse, better)).toBeGreaterThanOrEqual(0);
        }
      }
      expect(matches.some((found) => found.wholeCompanyNameAlone)).toBe(true);
    }
  });

  it('admits a name that holds every word few names hold', () => {
    expect(match('Fidesys Oil Group', 'Fidesys')).toBeUndefined();
    expect(match('Fidesys Oil Group', 'Fidesys', { common })).toMatchObject({ rareWords: 1 });
    expect(match('International Fidesys Trading', 'Fidesys LLC', { common })).toBeDefined();
    const query = 'Fidesys Volna Oil Group';
    expect(match(query, 'Fidesys', { common, screening: 'company' })).toMatchObject({
      score: 1,
      covered: 1,
      complete: false,
      fullNameWords: 1,
    });
    expect(match(query, 'Fidesys', { common, screening: 'other' })).toBeUndefined();
    expect(match(query, 'Fidesys', { common, sound: false })).toBeUndefined();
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
    ['Alrosa International Trading', 'Alrosa', 1, true, []],
    ['Alrosa International Trading', 'PJSC Alrosa', 1, true, []],
    // One common word is, beside a form both names have when no rare word exists (only place + common).
    ['Group PAO Singapore', 'PJSC Group', 1, true, ['singapore']],
    ['Group PAO Singapore', 'Group', 0, false, ['singapore']],
    ['Group PAO Singapore', 'Group LLC', 0, false, ['singapore']],
    // Two words or more: exact rare words stay in full in any order; common-only (without a rare word) requires contiguous order or a shared form (#156, #161).
    ['Oil Trading Singapore', 'Oil Trading', 2, true, ['singapore']],
    // Common-only and out of order with no shared legal form: excluded from inFull under #156.
    ['Oil Trading Singapore', 'Trading Oil Ltd', 0, false, ['singapore']],
    // Common-only out of order WITH a shared legal form stays inFull under #156 when no rare word exists.
    ['Oil Trading Singapore Ltd', 'Trading Oil Ltd', 2, false, ['singapore']],
    ['Alrosa International Trading Group', 'Alrosa Trading', 2, false, []],
    [
      'Alrosa International Trading Singapore',
      'Alrosa International Trading',
      3,
      true,
      ['singapore'],
    ],
    // Every own word of the listed name must pair exactly for inFull under #154 (`Alrossa`~`Alrosa` is loose).
    ['Alrossa International Trading', 'Alrosa International', 0, false, []],
    ['Alrossa Internationl Trading', 'Alrosa International', 0, false, []],
    ['Alrossa International Trading', 'Alrosa', 0, false, []],
    // A name with another word of its own is not held in full.
    ['Alrosa International Trading', 'Pacific International Trading', 0, false, []],
  ])(
    '%j holds %j in full by %i words, in order: %s',
    (query, name, fullNameWords, inOrder, places) => {
      expect(match(query, name, { common, places })).toMatchObject({
        fullNameWords,
        fullNameInOrder: inOrder,
      });
    },
  );

  it('excludes non-contiguous common-only names from inFull while keeping contiguous and rare-holding names (issue #156)', () => {
    const personCommon = ['abu', 'ali', 'muhammad', 'abdul', 'ansar', 'bank'];
    expect(
      match('Abu Maryam Ali', 'ABU ALI', { common: personCommon, owner: 'person' }),
    ).toMatchObject({
      fullNameWords: 0,
      fullNameInOrder: false,
    });
    expect(
      match('Abu Maryam Ali', "'ALI Abu", { common: personCommon, owner: 'person' }),
    ).toMatchObject({
      fullNameWords: 0,
      fullNameInOrder: false,
    });
    expect(
      match('Yunus Muhammad Abdul', 'Abu Muhammad', { common: personCommon, owner: 'person' }),
    ).toMatchObject({
      fullNameWords: 0,
      fullNameInOrder: false,
      exactWords: 1,
      rankWords: 2,
    });
    expect(
      match('Yunus Muhammad Abdul', 'Abdul Muhammad', { common: personCommon, owner: 'person' }),
    ).toMatchObject({
      fullNameWords: 0,
      fullNameInOrder: false,
      exactWords: 2,
    });
    expect(
      match('Ansar Bank Tehran', 'Ansar Bank', { common: personCommon, places: ['tehran'] }),
    ).toMatchObject({
      fullNameWords: 2,
      fullNameInOrder: true,
    });
    expect(
      match('Bank Alrosa Trading', 'Trading Alrosa', { common: ['bank', 'trading'] }),
    ).toMatchObject({
      fullNameWords: 2,
      fullNameInOrder: false,
    });
  });

  it('rejects multi-word loose-only rare matches under rare-word admission while keeping exact and short matches (issue #154)', () => {
    const engCommon = ['engineering', 'construction'];
    // Loose-only rare match (`idmon`~`dimon` 0.9333, `idmon`~`imone` 0.8800) with extra unmatched words is rejected.
    expect(
      match('Idmon Engineering and Construction Company Limited', 'Lajonel Dimon', {
        common: engCommon,
      }),
    ).toBeUndefined();
    expect(
      match(
        'Idmon Engineering and Construction Company Limited',
        'Valstybes Imone Keliu Prieziura',
        {
          common: engCommon,
        },
      ),
    ).toBeUndefined();
    // Exact rare match with extra words is still admitted.
    expect(
      match('Idmon Engineering and Construction Company Limited', 'Idmon Holdings', {
        common: engCommon,
      }),
    ).toMatchObject({ rareWords: 1 });
    // Single-word loose rare match (holdsNoOther) and 2-word loose+common match (spelled >= 2) stay admitted.
    expect(
      match('Idmon Engineering and Construction Company Limited', 'Dimon', { common: engCommon }),
    ).toMatchObject({ rareWords: 1 });
    expect(
      match('Idmon Engineering and Construction Company Limited', 'Dimon Construction', {
        common: engCommon,
      }),
    ).toMatchObject({ rareWords: 1, rankWords: 2 });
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

describe('exactRareWords, exactWords, and three-tier place ranking (issues #148, #154)', () => {
  it('distinguishes exact rare and exact word matches from loose spelling pairs (issue #154)', () => {
    const iranCommon = ['iran'];
    expect(match('Iran Aircraft Mfg. In. Co.', 'Iran Air', { common: iranCommon })).toMatchObject({
      fullNameWords: 0,
      rareWords: 1,
      exactRareWords: 0,
      exactWords: 1,
    });
    expect(
      match('Iran Aircraft Mfg. In. Co.', 'Iran Aircraft Manufacturing Industrial Company', {
        common: iranCommon,
      }),
    ).toMatchObject({
      fullNameWords: 0,
      rareWords: 1,
      exactRareWords: 1,
      exactWords: 2,
    });
    const gleifCommon = ['international', 'trading'];
    expect(
      match('Nestle International Trading', 'NEWSTONE INTERNATIONAL LIMITED', {
        common: gleifCommon,
      }),
    ).toMatchObject({
      fullNameWords: 0,
      rareWords: 1,
      exactRareWords: 0,
      exactWords: 1,
    });
    expect(
      match('Nestle International Trading', 'NESTLE FINANCE INTERNATIONAL LTD.', {
        common: gleifCommon,
      }),
    ).toMatchObject({
      fullNameWords: 0,
      rareWords: 1,
      exactRareWords: 1,
      exactWords: 2,
    });
  });

  it('orders rare > place > common, keeps place-only names out of inFull beside rare words, and never admits on places alone (issue #148)', () => {
    // Non-place rare word beats place word; place-only name gets fullNameWords = 0.
    expect(match('Huawei Tehran', 'Huawei Technologies', { places: ['tehran'] })).toMatchObject({
      rareWords: 1,
      exactRareWords: 1,
      placeWords: 0,
    });
    expect(
      match('Huawei Tehran', 'MSP Kala Naft Co. Tehran', { places: ['tehran'] }),
    ).toMatchObject({
      fullNameWords: 0,
      rareWords: 0,
      exactRareWords: 0,
      placeWords: 1,
    });
    expect(match('Huawei Tehran', 'Tehran Ltd', { places: ['tehran'] })).toMatchObject({
      fullNameWords: 0,
      rareWords: 0,
      placeWords: 1,
    });
    expect(match('Huawei Hong Kong', 'Hong Kong Ltd', { places: ['hong', 'kong'] })).toMatchObject({
      fullNameWords: 0,
      rareWords: 0,
      placeWords: 2,
    });
    expect(
      match('VTB Abu Dhabi', 'Abu Dhabi LLC', { common: ['abu'], places: ['abu', 'dhabi'] }),
    ).toMatchObject({
      fullNameWords: 0,
      rareWords: 0,
      placeWords: 1,
    });
    // Place beats common when no non-place rare word exists, and never triggers rare-word admission.
    expect(
      match('Tehran Trading Group', 'Tehran Pishro Trading Co.', {
        common: ['trading', 'group'],
        places: ['tehran'],
      }),
    ).toMatchObject({ rareWords: 0, placeWords: 1, exactWords: 2 });
    expect(
      match('Sergei Korolev', 'Sergei Borissovich Korolev', {
        common: ['sergei'],
        places: ['korolev'],
        owner: 'person',
      }),
    ).toMatchObject({ rareWords: 0, placeWords: 1, exactWords: 2 });
    expect(
      match('Research Production Association Shanghai', 'Shanghai Electric', {
        common: ['research', 'production', 'association'],
        places: ['shanghai'],
      }),
    ).toBeUndefined();
    expect(
      match('Research Production Association Shanghai', 'Research Production Association North', {
        common: ['research', 'production', 'association'],
        places: ['shanghai'],
      }),
    ).toMatchObject({ spelledPairs: 3, placeWords: 0 });
    // Crimea Ports keeps Crimean Ports at rareWords=1 (loose place does not claim placeWords=1).
    expect(match('Crimea Ports', 'Crimean Ports', { places: ['crimea'] })).toMatchObject({
      rareWords: 1,
      exactRareWords: 1,
      placeWords: 0,
      rankWords: 2,
    });
    // Loose place pairings (`sino`~`singapore`, `tehrik`~`tehran`, `mehran`~`tehran`) stay at placeWords=0
    // so they cannot outrank exact common-word hits or exact place hits.
    expect(
      match('Oil Trading Singapore', 'Sino Trade Co. Ltd.', {
        common: ['oil', 'trading'],
        places: ['singapore'],
      }),
    ).toMatchObject({ rareWords: 0, placeWords: 0, exactWords: 0 });
    expect(
      match('Tehran Group', 'Tehrik-e-Taliban-Tariq Gidar Group', {
        common: ['group'],
        places: ['tehran'],
      }),
    ).toMatchObject({ rareWords: 0, placeWords: 0, exactWords: 1 });
    expect(
      match('Tehran Shipping', 'Mehran Shipping Company Limited', {
        common: ['shipping'],
        places: ['tehran'],
      }),
    ).toMatchObject({ rareWords: 0, placeWords: 0, exactWords: 1 });
  });

  it('admits multi-word near-exact rare typos (>= 0.94) while dropping low-similarity loose-rare noise (issue #154)', () => {
    const corpCommon = ['international', 'group', 'oil', 'trading', 'engineering', 'construction'];
    // Genuine 1-char typos on multi-word listed entities stay admitted.
    expect(
      match('Kalashnikv International Group', 'Joint Stock Company Concern Kalashnikov', {
        common: corpCommon,
      }),
    ).toMatchObject({ rareWords: 1, exactRareWords: 0, rankWords: 1 });
    expect(
      match('Gazprmo Oil Trading', 'Public Joint Stock Company Gazprom Neft', {
        common: corpCommon,
      }),
    ).toMatchObject({ rareWords: 1, exactRareWords: 0, rankWords: 1 });
    // Low-similarity single-word loose matches (< 0.94) on multi-word names are still rejected.
    expect(
      match('Idmon Engineering and Construction Company Limited', 'Lajonel Dimon', {
        common: corpCommon,
      }),
    ).toBeUndefined();
    expect(
      match(
        'Idmon Engineering and Construction Company Limited',
        'Valstybes Imone Keliu Prieziura',
        { common: corpCommon },
      ),
    ).toBeUndefined();
    // An explicit minScore above 0.94 still takes precedence over near-pair admission.
    expect(
      match('Gazprmo Oil Trading', 'Public Joint Stock Company Gazprom Neft', {
        common: corpCommon,
        minScore: 0.98,
      }),
    ).toBeUndefined();
  });

  it('extracts 1-word and trailing 2-word alphabetic places while excluding digits, street terms, and standalone qualifiers', () => {
    expect(
      extractAddressPlaces([
        '480 Park Avenue, Apt. 10B, New York, NY, 10022, United States',
        '2 Liter a Pl. Rastrelli, St. Petersburg, 191124, Russia',
        'Flat 6, 2/F, Ground Floor, Haidian District, Ajeltake Road, Shariati St, Hong Kong, China',
        'PO Box 700, Abu Dhabi, United Arab Emirates',
        'Pyongyang, Korea, North',
        'Tortola, Virgin Islands, British',
        'Seoul, Korea, South',
        'Pyongyang, North Korea',
        'Johannesburg, South Africa',
        'Juba, South Sudan',
        'Goma, North Kivu',
        'Vancouver, British Columbia',
        'Naberezhnaya Presnenskaya, Moscow, Russia',
        'Bulvar Tverskoi, Moscow, Russia',
        'Ploshchad Shokina, Moscow, Russia',
        'Dmitrovskoe Shosse, Moscow, Russia',
      ]),
    ).toEqual(
      new Set([
        'new york',
        'united states',
        'st petersburg',
        'russia',
        'hong kong',
        'china',
        'abu dhabi',
        'pyongyang',
        'korea',
        'tortola',
        'virgin islands',
        'seoul',
        'north korea',
        'johannesburg',
        'south africa',
        'juba',
        'south sudan',
        'goma',
        'north kivu',
        'vancouver',
        'british columbia',
        'moscow',
      ]),
    );
  });

  it('extracts address places in linear time on worst-case inputs', { timeout: 0 }, async () => {
    const shapes: ((n: number) => string)[] = [
      (n) => ','.repeat(n),
      (n) => '  \r\n'.repeat(Math.ceil(n / 4)),
      (n) => `${'('.repeat(n)}tehran`,
      (n) => `${'§1 x'.repeat(Math.ceil(n / 4))}\ny`,
      (n) => 'New York, 10022, '.repeat(Math.ceil(n / 17)),
    ];
    for (const shape of shapes) {
      await expectLinearTime((text) => extractAddressPlaces([text]), shape, 80_000, 150);
    }
  });
});

describe('rare-required fullNameWords and one-edit near admission (issues #161, #163)', () => {
  const corpCommon = ['group', 'oil', 'trading', 'international', 'design', 'bureau', 'bank'];

  it('characterizes place+common fullNameWords, 4-letter rejection, Lev=2 rejection, and minScore precedence', () => {
    // Place+common queries with no rare word keep fullNameWords (#161).
    expect(
      match('Group PAO Singapore', 'PJSC Group', { common: corpCommon, places: ['singapore'] }),
    ).toMatchObject({ fullNameWords: 1, fullNameInOrder: true });
    expect(
      match('Oil Trading Singapore', 'Oil Trading', { common: corpCommon, places: ['singapore'] }),
    ).toMatchObject({ fullNameWords: 2, fullNameInOrder: true });
    expect(
      match('Oil Trading Singapore Ltd', 'Trading Oil Ltd', {
        common: corpCommon,
        places: ['singapore'],
      }),
    ).toMatchObject({ fullNameWords: 2, fullNameInOrder: false });
    expect(
      match('Ansar Bank Tehran', 'Ansar Bank', {
        common: ['ansar', 'bank'],
        places: ['tehran'],
      }),
    ).toMatchObject({ fullNameWords: 2, fullNameInOrder: true });

    // 4-letter one-edit neighbors and Lev=2 pairs do not qualify as near on multi-word names (#163).
    expect(
      match('Iran International Trading', 'Iraq Holdings Ltd', { common: corpCommon }),
    ).toBeUndefined();
    expect(
      match('Bark International Trading', 'Bars Holdings Ltd', { common: corpCommon }),
    ).toBeUndefined();
    expect(
      match('Nest International Trading', 'Nestle Holdings Ltd', { common: corpCommon }),
    ).toBeUndefined();
    expect(
      match('Idmon International Trading', 'Lajonel Dimon', { common: corpCommon }),
    ).toBeUndefined();
    expect(
      match('Idmon International Trading', 'Valstybes Imone Keliu Prieziura', {
        common: corpCommon,
      }),
    ).toBeUndefined();

    // Explicit minScore above the pair's JW (0.9222) still rejects it.
    expect(
      match('Huavei International Trading', 'Huawei Technologies Co., Ltd.', {
        common: corpCommon,
        minScore: 0.95,
      }),
    ).toBeUndefined();

    // A misspelling cannot claim the exact company exception.
    const options = { common: corpCommon, screening: 'company' } as const;
    expect(match('Fidesys Volna Oil Group', 'Fidesys', options)).toMatchObject({ exactWords: 1 });
    expect(match('Fidesys Volna Oil Group', 'Fidesis', options)).toBeUndefined();
  });

  it('denies fullNameWords to zero-rare place+common and common-only names beside a rare word (issue #161)', () => {
    expect(
      match('Fidesys Hong Kong Group', 'Hong Kong Group', {
        common: corpCommon,
        places: ['hong', 'kong'],
      }),
    ).toMatchObject({ fullNameWords: 0, rareWords: 0, placeWords: 2 });
    expect(
      match('Fidesys Hong Kong Group', 'Fidesys', {
        common: corpCommon,
        places: ['hong', 'kong'],
      }),
    ).toMatchObject({ fullNameWords: 1, rareWords: 1, exactRareWords: 1 });
    expect(match('Fidesys Group Ltd', 'Group Ltd', { common: corpCommon })).toMatchObject({
      fullNameWords: 0,
      rareWords: 0,
    });
    expect(
      match('Alrosa International Trading', 'International Trading', { common: corpCommon }),
    ).toMatchObject({ fullNameWords: 0, rareWords: 0 });
    expect(
      match('Khdor Abu Ali', 'Abu Ali', { common: ['abu', 'ali'], owner: 'person' }),
    ).toMatchObject({ fullNameWords: 0, rareWords: 0 });
    expect(match('Malchite Design Bureau', 'Design Bureau', { common: corpCommon })).toMatchObject({
      fullNameWords: 0,
      rareWords: 0,
    });
  });

  it('admits 5+ code-point single-edit rare typos as near on multi-word names, including Cyrillic and astral planes (issue #163)', () => {
    const cases: [string, string, string[]][] = [
      ['Huavei International Trading', 'Huawei Technologies Co., Ltd.', corpCommon],
      ['Gasprom International Trading', 'Public Joint Stock Company Gazprom Neft', corpCommon],
      ['Sepeh Bank International', 'Sepah Holdings Ltd', corpCommon],
      ['Lukeil Oil Trading', 'PJSC Lukoil Holdings', corpCommon],
      ['Maersc Trading Group', 'Maersk Line Holdings', corpCommon],
      ['Xepah International Trading', 'Sepah Holdings Ltd', corpCommon],
      ['Гаспром Международная Группа', 'ПАО Газпром Нефть', ['международная', 'группа']],
      ['Гаспром Международная Группа', 'Gazprom Neft PJSC', ['международная', 'группа']],
    ];
    for (const [query, candidate, common] of cases) {
      expect(match(query, candidate, { common }), `${query} -> ${candidate}`).toMatchObject({
        rareWords: 1,
        exactRareWords: 0,
        rankWords: 1,
      });
    }
    // Supplementary-plane 5-code-point single substitution qualifies; 4-code-point does not.
    const astral5Query = '\u{20000}\u{20001}\u{20002}\u{20003}\u{20004} International Trading';
    const astral5Cand = '\u{20000}\u{20001}\u{20002}\u{20005}\u{20004} Holdings Ltd';
    expect(match(astral5Query, astral5Cand, { common: corpCommon })).toMatchObject({
      rareWords: 1,
      exactRareWords: 0,
    });
    const astral4Query = '\u{20000}\u{20001}\u{20002}\u{20003} International Trading';
    const astral4Cand = '\u{20000}\u{20001}\u{20002}\u{20005} Holdings Ltd';
    expect(match(astral4Query, astral4Cand, { common: corpCommon })).toBeUndefined();
  });

  it('splits distinctive > broad > place > common for admission, ranking, and inFull (issues #161, #162, #163)', () => {
    const common = ['services', 'international', 'group', 'oil', 'trading'];
    const broad = ['security', 'gas', 'logistics', 'huawei', 'shanghai'];

    // Distinctive + broad + common: admits exact company without requiring broad word; broad+common gets fullNameWords=0 and distinctiveWords=0.
    expect(
      match('Hikvision Security Services', 'Hangzhou Hikvision Digital Technology Co., Ltd.', {
        common,
        broad,
      }),
    ).toMatchObject({
      fullNameWords: 0,
      distinctiveWords: 1,
      exactDistinctiveWords: 1,
      rareWords: 1,
      exactRareWords: 1,
    });
    expect(
      match('Hikvision Security Services', 'Security Services Ltd', { common, broad }),
    ).toMatchObject({
      fullNameWords: 0,
      distinctiveWords: 0,
      exactDistinctiveWords: 0,
      rareWords: 1,
      exactRareWords: 1,
    });
    expect(match('Fidesys Gas Group', 'Fidesys', { common, broad })).toMatchObject({
      fullNameWords: 1,
      distinctiveWords: 1,
      exactDistinctiveWords: 1,
      rareWords: 1,
    });
    expect(match('Fidesys Gas Group', 'Gas Group LLC', { common, broad })).toMatchObject({
      fullNameWords: 0,
      distinctiveWords: 0,
      rareWords: 1,
    });

    // 2-word distinctive + broad (no common word) is mixed: distinctive outranks broad-only full name.
    expect(match('Hikvision Security', 'Hangzhou Hikvision Digital', { broad })).toMatchObject({
      distinctiveWords: 1,
      exactDistinctiveWords: 1,
      rareWords: 1,
    });
    expect(match('Hikvision Security', 'Security', { broad })).toMatchObject({
      fullNameWords: 0,
      distinctiveWords: 0,
      rareWords: 1,
    });
    expect(match('Fidesys Gas', 'Fidesys', { broad })).toMatchObject({
      fullNameWords: 1,
      distinctiveWords: 1,
      rareWords: 1,
    });
    expect(match('Fidesys Gas', 'Gas', { broad })).toMatchObject({
      fullNameWords: 0,
      distinctiveWords: 0,
      rareWords: 1,
    });

    // Broad + place / broad + common (no distinctive): broad acts as rare tier for admission, ranking, and inFull.
    expect(
      match('Huawei Tehran', 'Huawei Technologies Co., Ltd.', { broad, places: ['tehran'] }),
    ).toMatchObject({
      distinctiveWords: 0,
      rareWords: 1,
      exactRareWords: 1,
      placeWords: 0,
    });
    expect(match('Huawei Tehran', 'Tehran Ltd', { broad, places: ['tehran'] })).toMatchObject({
      fullNameWords: 0,
      distinctiveWords: 0,
      rareWords: 0,
      placeWords: 1,
    });
    expect(
      match('Huawei International Trading', 'Huawei Technologies Co., Ltd.', { common, broad }),
    ).toMatchObject({
      distinctiveWords: 0,
      rareWords: 1,
      exactRareWords: 1,
    });
    expect(
      match('Huawei International Trading', 'International Trading', { common, broad }),
    ).toMatchObject({
      fullNameWords: 0,
      distinctiveWords: 0,
      rareWords: 0,
    });

    // Place takes precedence over broad (e.g. Shanghai in both places and broad): never triggers rareAdmits.
    expect(
      match('Research Production Association Shanghai', 'Shanghai Electric', {
        common: ['research', 'production', 'association'],
        broad,
        places: ['shanghai'],
      }),
    ).toBeUndefined();

    // Broad-only query is not mixed (tier counts stay zero).
    expect(match('Security Logistics', 'Security Holdings', { broad })).toMatchObject({
      fullNameWords: 0,
      distinctiveWords: 0,
      exactDistinctiveWords: 0,
      rareWords: 0,
      exactRareWords: 0,
    });

    // Combined #161 + #162 + #163: one-edit misspelled distinctive + broad + common.
    expect(
      match('Huavei Security Services', 'Huawei Technologies Co., Ltd.', { common, broad }),
    ).toMatchObject({
      distinctiveWords: 1,
      exactDistinctiveWords: 0,
      rareWords: 1,
      exactRareWords: 0,
    });
    expect(
      match('Gasprom Logistics International', 'Public Joint Stock Company Gazprom Neft', {
        common,
        broad,
      }),
    ).toMatchObject({
      distinctiveWords: 1,
      exactDistinctiveWords: 0,
      rareWords: 1,
      exactRareWords: 0,
    });
  });
});

describe('distinctive-majority ranking above short company names (#184)', () => {
  const rank = (query: string, names: readonly string[], options: Options) => {
    const found = names.map((name) => {
      const m = match(query, name, options);
      if (!m) throw new Error(`${name} did not match ${query}`);
      return { name, match: m };
    });
    return found
      .toReversed()
      .sort((a, b) => compareNameMatch(a.match, b.match))
      .map(({ name }) => name);
  };

  it('ranks 2-word and 3+-word misspelled parties with an extra city or business word above short #167 companies', () => {
    // 2-word misspelled company + city (spelledWords = 2 > 3/2, edw + ndw = 2).
    expect(
      rank('Gazprm Neft Dubai', ['Gazprom Neft Dubai Corp', 'Gazprom Neft', 'Neft LLC'], {
        places: ['dubai'],
        screening: 'company',
      }),
    ).toEqual(['Gazprom Neft Dubai Corp', 'Gazprom Neft', 'Neft LLC']);

    // 3+-word misspelled companies + city/country, preserving spelledWords order within the band (5/6 before 4/6).
    expect(
      rank(
        'Freedom Star Genral Trading Co LLC Dubai',
        ['Freedom Star General Trading Co LLC', 'Joint Stock Company Star'],
        { common: ['trading'], places: ['dubai'], screening: 'company' },
      ),
    ).toEqual(['Freedom Star General Trading Co LLC', 'Joint Stock Company Star']);

    expect(
      rank(
        'Islamec State of Iraq and al-Sham Syria',
        ['Islamic State of Iraq and al-Sham', 'AL SHAM COMPANY'],
        { common: ['state'], places: ['iraq', 'syria'], screening: 'company' },
      ),
    ).toEqual(['Islamic State of Iraq and al-Sham', 'AL SHAM COMPANY']);

    expect(
      rank(
        'SHAHID BAGHERI INDUSTRIAL GRUP (SBIG) Dubai',
        [
          'SHAHID BAGHERI INDUSTRIAL GROUP (SBIG)',
          'SHAHID BAGHERI INDUSTRIAL GROUP',
          'SBIG',
          'AL-SHAHID CORPORATION',
        ],
        { common: ['industrial'], places: ['dubai'], screening: 'company' },
      ),
    ).toEqual([
      'SHAHID BAGHERI INDUSTRIAL GROUP (SBIG)',
      'SHAHID BAGHERI INDUSTRIAL GROUP',
      'SBIG',
      'AL-SHAHID CORPORATION',
    ]);
  });

  it('keeps Meteksim ahead of loose-only and single-distinctive competitors', () => {
    const options = {
      common: ['international', 'trading', 'services'],
      screening: 'company',
    } satisfies Options;
    const query = 'Meteksim International Trading Consulting Services';
    // Loose-only distinctive matches (`construction`/`consultancy` ~ `consulting`, edw + ndw = 0)
    // and exact single-distinctive 4/5 competitor (`Foo International Trading Consulting Services`, edw = 1)
    // all stay below `Meteksim` (`wholeCompanyNameAlone`).
    expect(
      rank(
        query,
        [
          'LIMITED LIABILITY COMPANY METEKSIM',
          'Foo International Trading Consulting Services',
          'International Epirotic Construction and Trading S.A.',
          'National Engineering Service Trading and Consultancy Company',
        ],
        options,
      ),
    ).toEqual([
      'LIMITED LIABILITY COMPANY METEKSIM',
      'Foo International Trading Consulting Services',
      'International Epirotic Construction and Trading S.A.',
      'National Engineering Service Trading and Consultancy Company',
    ]);
  });

  it('computes distinctiveMajority on sanctions only and leaves GLEIF ranking invariant', () => {
    const places = ['dubai'];
    const common = ['trading'];
    const sanctions = match(
      'Freedom Star Genral Trading Co LLC Dubai',
      'Freedom Star General Trading Co LLC',
      { common, places, screening: 'company' },
    );
    expect(sanctions).toMatchObject({
      distinctiveMajority: 4,
      exactDistinctiveWords: 2,
      nearDistinctiveWords: 1,
      spelledPairs: 4,
    });
    const gleif = match(
      'Freedom Star Genral Trading Co LLC Dubai',
      'Freedom Star General Trading Co LLC',
      { common, places },
    );
    expect(gleif).toMatchObject({ distinctiveMajority: 0 });

    // GLEIF (screening === undefined) pairwise ordering matches pure spelledPairs (no distinctiveMajority boost).
    const gleifNames = [
      'Freedom Star General Trading Co LLC Dubai',
      'Freedom Star General Trading Co LLC',
      'Freedom Star General Trading',
      'Freedom General Trading Port',
      'Freedom Star',
      'Star LLC',
      'Dubai Trading Group',
    ];
    const query = 'Freedom Star Genral Trading Co LLC Dubai';
    const gleifMatches = gleifNames.flatMap((name) => {
      const m = match(query, name, { common, places });
      return m ? [{ name, m }] : [];
    });
    for (const { m } of gleifMatches) {
      expect(m.distinctiveMajority).toBe(0);
      expect(m.wholeCompanyNameAlone).toBe(false);
    }
    // Every pair on GLEIF must rank identically to a baseline spelledRank = match.spelledPairs.
    for (const a of gleifMatches) {
      for (const b of gleifMatches) {
        const cmp = compareNameMatch(a.m, b.m);
        if (a.m.fullNameWords === b.m.fullNameWords && a.m.spelledPairs !== b.m.spelledPairs) {
          expect(Math.sign(cmp)).toBe(Math.sign(b.m.spelledPairs - a.m.spelledPairs));
        }
      }
    }
  });

  it('preserves spelledPairs ranking when a dotted acronym or repeated word pushes spelledPairs above queryWords', () => {
    const common = ['trading', 'group'];
    // Dotted entity acronym `B.P.` pairs with `BP` (`spelledPairs = 4 > queryWords = 3`).
    // Both GLEIF (no screening) and sanctions with one distinctive word must keep the 4-pair match first.
    for (const screening of [undefined, 'company'] as const) {
      expect(
        rank(
          'B.P. Rosneft Trading Group',
          ['BP Rosneft Trading Group Holdings', 'Rosneft Trading Group Holdings'],
          { common, ...(screening ? { screening } : {}) },
        ),
      ).toEqual(['BP Rosneft Trading Group Holdings', 'Rosneft Trading Group Holdings']);
    }

    // Repeated query word (`spelledPairs = 4 > queryWords = 3`) stays ordered ahead of a 3-pair match on GLEIF.
    expect(
      rank(
        'Alrosa Alrosa Trading Group',
        ['Alrosa Alrosa Trading Group Holdings', 'Alrosa Trading Group Holdings'],
        { common },
      ),
    ).toEqual(['Alrosa Alrosa Trading Group Holdings', 'Alrosa Trading Group Holdings']);
  });

  it('maintains strict weak ordering across all spelledRank bands without cycles', () => {
    const options = {
      common: ['trading', 'group', 'services', 'industrial'],
      broad: ['marine'],
      places: ['dubai', 'singapore'],
      screening: 'company',
    } satisfies Options;
    const names = [
      'Freedom Star General Trading Dubai',
      'Freedom Star General Trading',
      'Freedom Star Trading',
      'Freedom General Trading Port',
      'Freedom Star',
      'Star LLC',
      'Freedom LLC',
      'Dubai Trading Group',
      'Trading Services Group',
      'Gazprom Neft Dubai',
      'Gazprom Neft',
      'Neft LLC',
      'Gazprom LLC',
      'Meteksim',
      'Foo International Trading Consulting Services',
      'International Trading Services Bureau',
    ];
    for (const query of [
      'Freedom Star Genral Trading Dubai',
      'Gazprm Neft Dubai',
      'Meteksim International Trading Consulting Services',
    ]) {
      const matches = names.flatMap((name) => match(query, name, options) ?? []);
      const ranked = matches.toSorted(compareNameMatch);
      for (const [i, a] of ranked.entries()) {
        expect(compareNameMatch(a, a)).toBe(0);
        for (const [j, b] of ranked.entries()) {
          if (i < j) {
            expect(compareNameMatch(a, b)).toBeLessThanOrEqual(0);
            expect(compareNameMatch(b, a)).toBeGreaterThanOrEqual(0);
          }
        }
      }
      if (query !== 'Meteksim International Trading Consulting Services') {
        expect(
          matches.some((m) => m.distinctiveMajority > 0),
          query,
        ).toBe(true);
        expect(
          matches.some((m) => m.wholeCompanyNameAlone),
          query,
        ).toBe(true);
      }
    }
  });

  it('drops joined short-form false wholeCompanyName hits after #185', () => {
    const common = ['islamic', 'corps', 'system', 'free', 'trade', 'industrial', 'organisation'];
    expect(
      match('Islamic Revolutionary Guard Corps', 'JOINT STOCK COMPANY RT-GUARD', {
        common,
        screening: 'company',
      }),
    ).toBeUndefined();
    expect(
      match('CYLINDER SYSTEM L.T.D.', 'MT-SYSTEM LLC', { common, screening: 'company' }),
    ).toBeUndefined();
    expect(
      match('The Anzali Free Trade Industrial Zone Organisation', 'BI.ZONE', {
        common,
        screening: 'company',
      }),
    ).toBeUndefined();
    expect(match('MT-SYSTEM', 'Alpha System LLC', { common, screening: 'company' })).toMatchObject({
      complete: false,
      queryWords: 2,
      wholeCompanyName: false,
    });
    expect(match('BI.ZONE', 'Zongheng Co., Ltd.', { common, screening: 'company' })).toMatchObject({
      complete: false,
      queryWords: 2,
      wholeCompanyName: false,
    });
  });
});
