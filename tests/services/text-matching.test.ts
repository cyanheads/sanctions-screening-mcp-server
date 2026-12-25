/**
 * @fileoverview Unit tests for the pure text-matching primitives: folding,
 * tokenization, FTS match building, the legal-form fold and its widened match,
 * Jaro-Winkler, and Double-Metaphone. These
 * are the source of the real signal the matching engine surfaces.
 * @module tests/services/text-matching.test
 */

import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  bestTokenScore,
  buildFtsMatch,
  buildLegalFormFtsMatch,
  comparisonForms,
  completionWords,
  deletionSignatures,
  doubleMetaphone,
  FUZZY_STOPLIST,
  fold,
  hasOtherScriptLetter,
  holdsEveryWord,
  isStoplistToken,
  jaro,
  jaroWinkler,
  LEGAL_FORM_SPELLINGS,
  legalFormReadings,
  lengthRatio,
  nativeQuery,
  nativeWords,
  oneToOneCoverage,
  SOUND_MIN_SIMILARITY,
  scoreTokenPairs,
  scoringQuery,
  soundKeys,
  splitOnStoplist,
  tokenCoverage,
  tokenize,
  wordsBesideForm,
} from '@/services/screening/text-matching.js';
import { expectLinearTime } from './_linear-time.js';

/** The first {@link legalFormReadings} reading of a normalized name: its legal-form fold. */
const legalFormFold = (normalized: string): string[] => legalFormReadings(normalized)[0] ?? [];

/**
 * Asserts `run`'s thread CPU time (µs per call) over `make(size)` stays under
 * 100 ms and grows under 256-fold against the 5,000-character baseline, doubling
 * `size` from 10,000 to `largest`. Each size takes the least of five baseline/size
 * pairs, so a descheduled sample never reads as slow code.
 */
function expectBoundedCpuGrowth(
  run: (input: string) => unknown,
  make: (size: number) => string,
  largest: number,
): void {
  const baseline = make(5_000);
  const measure = (input: string, repeats: number): number => {
    const start = process.threadCpuUsage();
    for (let i = 0; i < repeats; i++) run(input);
    const elapsed = process.threadCpuUsage(start);
    return (elapsed.user + elapsed.system) / repeats;
  };
  measure(baseline, 64);
  for (let size = 10_000; size <= largest; size *= 2) {
    const input = make(size);
    const samples = Array.from({ length: 5 }, () => {
      const small = Math.max(measure(baseline, 32), 1);
      const large = measure(input, 4);
      return { large, growth: large / small };
    });
    const least = (key: 'growth' | 'large') => Math.min(...samples.map((sample) => sample[key]));
    expect(least('large'), `µs at ${size}`).toBeLessThan(100_000);
    expect(least('growth'), `growth at ${size}`).toBeLessThan(256);
  }
}

describe('fuzzy comparison forms and deletion signatures', () => {
  it('maps the Russian alphabet before folding and preserves unknown letters', () => {
    expect(comparisonForms('АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ')).toEqual([
      'абвгдеежзииклмнопрстуфхцчшщъыьэюя',
      'abvgdeyozhziyklmnoprstufkhtschshshchyeyuya',
    ]);
    expect(comparisonForms('Роснефть')).toEqual(['роснефть', 'rosneft']);
    expect(comparisonForms('Совкомфлот')).toEqual(['совкомфлот', 'sovkomflot']);
    expect(comparisonForms('Ї東京')).toEqual(['і東京']);
    expect(comparisonForms('Rosneft')).toEqual(['rosneft']);
    expect(comparisonForms('ъь')).toEqual(['ъь']);
  });

  it.each([
    // Two native words, one romanized spelling.
    [
      'Мэр Мер',
      [
        ['мэр', 'мер'],
        ['мэр', 'мер'],
      ],
    ],
    // One native word twice (`ё` folds to `е`), two romanized spellings.
    [
      'Семён Семен',
      [
        ['семен', 'семен'],
        ['семен', 'семен'],
      ],
    ],
    // A word of `ъ` and `ь` alone romanizes to nothing; a word holding one keeps its place.
    ['Альфа Ъ', [['альфа', 'ъ'], ['альфа']]],
    [
      'Объект Ъь — Мир',
      [
        ['объект', 'ъь', 'мир'],
        ['объект', 'мир'],
      ],
    ],
    [
      'АО Almaz',
      [
        ['ао', 'almaz'],
        ['ао', 'almaz'],
      ],
    ],
    ['Rosneft', [['rosneft']]],
    // `ꚜ` folds to `ъ` but romanizes as itself, so the forms do not align: each keeps its own.
    [
      'Мир ꚜ',
      [
        ['мир', 'ъ'],
        ['mir', 'ъ'],
      ],
    ],
  ])(
    'pairs each token of a comparison form with the native word it spells: %s',
    (raw, expected) => {
      const forms = comparisonForms(raw).map(tokenize);
      const native = forms[0] ?? [];
      expect(forms.map((tokens) => nativeWords(native, tokens))).toEqual(expected);
    },
  );

  it('keeps useful two-point signatures and whole supplementary-plane letters', () => {
    expect(deletionSignatures(['a', 'ab', 'abc', 'abc'])).toEqual(['ab', 'abc', 'bc', 'ac']);
    expect(deletionSignatures(['𠀀𠀁𠀂𠀃x'])).toEqual([
      '𠀀𠀁𠀂𠀃',
      '𠀁𠀂𠀃',
      '𠀀𠀂𠀃',
      '𠀀𠀁𠀃',
      '𠀀𠀁𠀂',
    ]);
    expect(deletionSignatures([])).toEqual([]);
  });

  it.each(['line', 'breaks'] as const)(
    'bounds comparison/signature scanner CPU across a 64-fold span: %s',
    (shape) => {
      const make = (size: number) =>
        shape === 'line' ? `${'я'.repeat(size)}\n` : 'я\n'.repeat(size / 2);
      const cpuMs = (input: string): number => {
        const start = process.threadCpuUsage();
        for (let repeat = 0; repeat < 8; repeat++) {
          comparisonForms(input);
          deletionSignatures(tokenize(fold(input)));
        }
        const elapsed = process.threadCpuUsage(start);
        return (elapsed.user + elapsed.system) / 1000;
      };
      for (let warm = 0; warm < 8; warm++) cpuMs(make(1250));
      const times: number[] = [];
      for (let size = 1250; size <= 80_000; size *= 2) {
        const time = cpuMs(make(size));
        expect(time, `CPU at ${size}`).toBeLessThan(500);
        times.push(Math.max(time, 0.05));
      }
      expect(times.at(-1)! / times[0]!).toBeLessThan(256);
    },
  );
});

describe('fold', () => {
  it('lowercases, strips diacritics, and collapses punctuation', () => {
    expect(fold('Müller-Schmidt, GmbH')).toBe('muller schmidt gmbh');
    expect(fold('  José  Peña  ')).toBe('jose pena');
    expect(fold("O'Brien & Sons, Inc.")).toBe('o brien sons inc');
  });

  it('returns empty string for punctuation-only input', () => {
    expect(fold('---')).toBe('');
  });

  /*
   * Every name whose fold is ASCII keeps its exact fold and phonetic key — the
   * index rows and blocking keys of the Latin corpus must not move.
   */
  it.each([
    ['MADURO MOROS, Nicolas', 'maduro moros nicolas', 'MTR MRS NKLS'],
    ['Saddam Hussein Al-Tikriti', 'saddam hussein al tikriti', 'STM HSN AL TKRT'],
    ["O'Brien & Sons, Inc.", 'o brien sons inc', 'A PRN SNS ANK'],
    ['Müller-Schmidt GmbH', 'muller schmidt gmbh', 'MLR XMT KMP'],
    ['  José  Peña  ', 'jose pena', 'JS PN'],
    ['BANCO NACIONAL DE CUBA', 'banco nacional de cuba', 'PNK NSNL T KP'],
    [
      'Greenland Oil and Gas Trading FZE',
      'greenland oil and gas trading fze',
      'KRNLNT AL ANT KS TRTNK FS',
    ],
    ['ﬁnancial ＡＢＣ ²nd', 'financial abc 2nd', 'FNNSL APK NT'],
    ['Mohammed Al-Rashid 1972', 'mohammed al rashid 1972', 'MHMT AL RXT'],
    ['Kim Jong Un', 'kim jong un', 'KM JNK AN'],
  ])('keeps the ASCII fold and phonetic key of %j', (raw, folded, phonetic) => {
    expect(fold(raw)).toBe(folded);
    expect(doubleMetaphone(fold(raw))).toBe(phonetic);
  });

  it('folds Müller to muller', () => {
    expect(fold('Müller')).toBe('muller');
  });

  it.each([
    ['Arabic', 'عبد المنان آغا', 'عبد المنان اغا'],
    ['Cyrillic', 'Лукашенко Александр Григорьевич', 'лукашенко александр григорьевич'],
    ['Cyrillic with brève', 'Сергей Шойгу', 'сергеи шоигу'],
    ['Greek, final sigma', 'Αφγανική Επιτροπή Στήριξης', 'αφγανικη επιτροπη στηριξησ'],
    ['Greek, upper case', 'ΑΦΓΑΝΙΚΉ ΕΠΙΤΡΟΠΉ ΣΤΉΡΙΞΗΣ', 'αφγανικη επιτροπη στηριξησ'],
    ['Han', '王 国英', '王 国英'],
    ['Hebrew with niqqud', 'שָׁלוֹם', 'שלום'],
  ])('keeps the letters of a %s name', (_script, raw, folded) => {
    expect(fold(raw)).toBe(folded);
  });

  it('keeps Hangul as its decomposed jamo, identical for the query and the index', () => {
    const folded = fold('화려은행');
    expect(folded).toBe('화려은행'.normalize('NFKD'));
    expect(tokenize(folded)).toHaveLength(1);
  });

  it('keeps every letter of a mixed-script name instead of its Latin fragment', () => {
    // A Latin `i` homoglyph inside Cyrillic used to fold the whole name to "i".
    expect(fold('Ольга Валерiївна ПОЗДНЯКОВА')).toBe('ольга валерiівна позднякова');
    expect(fold('Интер Трейд 2021')).toBe('интер треид 2021');
  });

  it('keeps Latin letters that have no decomposition as published', () => {
    expect(fold('Łukasz Straße')).toBe('łukasz straße');
  });

  it('splits on the modifier letters transliterations write for an apostrophe or quote', () => {
    // Published: EU 181035 `JSC ,Refineryʼ`, EU 162791 `…“Vympelˮ…`. These are
    // letters to Unicode but punctuation to the reader, who types an ASCII `'`.
    expect(fold('JSC ,Refineryʼ')).toBe('jsc refinery');
    expect(fold('Bureau “Vympelˮ”')).toBe('bureau vympel');
    expect(fold('Oʻzbekiston')).toBe(fold("O'zbekiston"));
    expect(fold('Ilʹich')).toBe(fold("Il'ich"));
  });

  it('drops Arabic tatweel, which only stretches the word it sits in', () => {
    // Published: OFAC SDN 53975 `الـجـبـري كـمـال حـسـيـن`.
    expect(fold('الـجـبـري كـمـال حـسـيـن')).toBe(fold('الجبري كمال حسين'));
    expect(fold('الـجـبـري')).toBe('الجبري');
  });

  it('folds whitespace-only and punctuation-only input to no token', () => {
    for (const raw of ['   ', '---', '«»', '̖́']) expect(tokenize(fold(raw))).toEqual([]);
  });
});

describe('fold cost on caller-sized text', () => {
  /*
   * NFKD reorders long runs of combining marks with an insertion sort, which is
   * quadratic in the run length (19 ms at 5k, 4.9 s at 80k before the fix). The
   * fold must stay linear on every shape a caller can send.
   */
  const shapes: [label: string, make: (n: number) => string][] = [
    ['alternating combining marks', (n) => `a${'̖́'.repeat(n / 2)}`],
    ['half-width voicing marks between combining marks', (n) => `ｶ${'ﾞ̖ﾟ́'.repeat(n / 4)}`],
    ['precomposed letters', (n) => 'ǖ'.repeat(n)],
    ['Greek with final sigma', (n) => 'ΣΑΣ '.repeat(n / 4)],
    ['punctuation', (n) => '-'.repeat(n)],
  ];

  it.each(shapes)(
    'grows linearly on %s',
    async (_label, make) => {
      await expectLinearTime(fold, make, 80_000, 250);
    },
    0,
  );
});

describe('hasOtherScriptLetter', () => {
  it.each([
    ['Александр Бортников', true],
    ['武汉晓睿智科技有限责任公司', true],
    ['عبد المنان آغا', true],
    // Mixed scripts: one Cyrillic word beside a Latin one.
    ['АО Almaz', true],
    // A Latin homoglyph inside a Cyrillic name.
    ['Валерiївна', true],
    ['Almaz-2021 (UK) Ltd.', false],
    ['Société Générale', false],
    ['2021', false],
    ['---', false],
    // Script-neutral letters (Common) count for no script: the micro sign and the modifier apostrophe.
    ['µ', false],
    ['Saʼid', false],
  ])('reads %j as holding a letter of another script: %s', (text, expected) => {
    expect(hasOtherScriptLetter(text)).toBe(expected);
  });

  it('reads the micro sign as Greek once folded, as strict matching reads it', () => {
    expect(fold('µ')).toBe('μ');
    expect(hasOtherScriptLetter(fold('µ'))).toBe(true);
  });

  const worstCases: [label: string, build: (length: number) => string, max: number][] = [
    ['a long digit run', (n) => '1'.repeat(n), 320_000],
    ['a long Latin run', (n) => 'a'.repeat(n), 80_000],
    ['script-neutral letters', (n) => 'µ'.repeat(n), 80_000],
    ['a Latin run ending in another script', (n) => `${'a'.repeat(n - 1)}я`, 80_000],
    ['one long line ending in a break', (n) => `${'x'.repeat(n)}\ny`, 80_000],
    ['breaks throughout', (n) => '  \r\n'.repeat(n / 4), 80_000],
  ];

  it.each(worstCases)(
    'reads %s in time linear in its length',
    async (_label, build, max) => {
      await expectLinearTime(hasOtherScriptLetter, build, max, 50);
    },
    0,
  );
});

describe('tokenize', () => {
  it('splits folded names into tokens', () => {
    expect(tokenize(fold('Ivan Volkov'))).toEqual(['ivan', 'volkov']);
  });
});

describe('buildFtsMatch', () => {
  it('ANDs quoted tokens', () => {
    expect(buildFtsMatch('Ivan Volkov')).toBe('"ivan" AND "volkov"');
  });

  it('neutralizes FTS operators by quoting', () => {
    // A name containing FTS syntax must not break the query.
    expect(buildFtsMatch('NEAR OR foo')).toBe('"near" AND "or" AND "foo"');
  });

  it('returns null when the query folds to nothing', () => {
    expect(buildFtsMatch('***')).toBeNull();
  });
});

describe('jaro / jaroWinkler', () => {
  it('returns 1 for identical strings', () => {
    expect(jaro('volkov', 'volkov')).toBe(1);
    expect(jaroWinkler('volkov', 'volkov')).toBe(1);
  });

  it('returns 0 for completely dissimilar strings', () => {
    expect(jaroWinkler('abc', 'xyz')).toBe(0);
  });

  it('boosts a shared prefix above plain Jaro', () => {
    const a = 'martha';
    const b = 'marhta';
    expect(jaroWinkler(a, b)).toBeGreaterThan(jaro(a, b));
  });

  it('scores near-miss name variants high (0.8+)', () => {
    expect(jaroWinkler('volkov', 'volkow')).toBeGreaterThan(0.9);
    expect(jaroWinkler('katarina', 'katerina')).toBeGreaterThan(0.9);
  });

  it('is bounded to [0, 1]', () => {
    const score = jaroWinkler('fictional trading', 'fictional traiding');
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(1);
  });
});

describe('bestTokenScore', () => {
  it('finds the best per-token match across word-order swaps', () => {
    const q = tokenize(fold('Volkov Ivan'));
    const c = tokenize(fold('Ivan Volkov'));
    expect(bestTokenScore(q, c)).toBe(1);
  });
});

describe('tokenCoverage', () => {
  it('counts only query tokens that clear the threshold against some candidate token', () => {
    // The single-token false-positive shape: one query token is close to the short
    // candidate, the rest are noise. bestTokenScore would report the one high pair;
    // coverage reports that only 1 of 3 query tokens is actually explained.
    const q = tokenize(fold('Zzqxwv Nonexistent Qqpzm'));
    const c = tokenize(fold('Noni'));
    expect(bestTokenScore(q, c)).toBeGreaterThanOrEqual(0.85); // one strong pair
    expect(tokenCoverage(q, c, 0.85)).toBe(1); // but only one token covered
  });

  it('counts every token for a full match (word-order swap)', () => {
    const q = tokenize(fold('Volkov Ivan'));
    const c = tokenize(fold('Ivan Volkov'));
    expect(tokenCoverage(q, c, 0.85)).toBe(2);
  });

  it('counts a legitimate partial match (2 of 3 tokens)', () => {
    const q = tokenize(fold('Ivan Volkov Qqzzxw'));
    const c = tokenize(fold('Ivan Testovich Volkov'));
    expect(tokenCoverage(q, c, 0.85)).toBe(2);
  });

  it('returns 0 when nothing clears the threshold', () => {
    const q = tokenize(fold('Zzqxwv Qqpzm'));
    const c = tokenize(fold('Noni'));
    expect(tokenCoverage(q, c, 0.85)).toBe(0);
  });
});

/** mulberry32: a seeded generator, so a failing case reproduces. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('scoreTokenPairs — exact one-to-one matching over random token lists (issue #102)', () => {
  const random = seeded(71);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  // Families of spelling neighbours, sound-alikes on both sides of 0.65, stoplisted, 1-letter, and astral words.
  const FAMILIES = [
    ['volkov', 'volkow', 'ivan', 'ivanov', 'nikolaj', 'nikolajev', 'burljajev'],
    ['young', 'yong', 'yung', 'wong', 'ying', 'wang'],
    ['gaddafi', 'qadhafi', 'kaddafi', 'hannibal', 'oleksiy', 'alexei'],
    ['qasim', 'kassem', 'naim', 'nasim', 'hassan', 'hasan', 'hussein', 'husayn', 'hossein'],
    ['ping', 'an', 'bank', 'banca', 'and', 'a', 's', 'sa', 'o', 'of'],
    ['alfa', 'al', 'ali', 'de', 'la', 'del', 'ltd', 'company', '𠀀𠀁𠀂', '𠀀𠀁𠀃'],
    // `cv`, `sal`, and `srls` are legal forms off the stoplist, each beside words that spell or sound near it.
    ['cv', 'cvr', 'sal', 'sale', 'salem', 'srls', 'srl', 'serials', 'c', 's'],
  ];
  /** Every word of these vocabularies that is a legal form. */
  const FORM_WORDS = new Set(['cv', 'sal', 'srls', 'srl', 'sa', 'ltd', 'company']);
  const VOCABULARY = FAMILIES.flat();
  let family: readonly string[] = VOCABULARY;
  const tokens = (min: number, max: number): string[] =>
    Array.from({ length: min + Math.floor(random() * (max - min + 1)) }, () =>
      pick(random() < 0.85 ? family : VOCABULARY),
    );

  /** Exhaustive search over all one-to-one assignments: maximizes covered, minimizes phonetic on ties. */
  const bruteForce = (
    query: readonly { distinctive: boolean; text: string }[],
    candidate: readonly string[],
    threshold: number,
    withSound: boolean,
  ): ReturnType<typeof scoreTokenPairs> => {
    // The one-letter words of these vocabularies are Latin: initials beside a longer distinctive word.
    const longer = query.filter((q) => q.distinctive && q.text.length > 1);
    const isInitial = (q: { distinctive: boolean; text: string }): boolean =>
      q.distinctive && q.text.length === 1 && longer.length > 0;
    const spellPairs = (q: { distinctive: boolean; text: string }, c: string): boolean => {
      if (isInitial(q) && !isStoplistToken(c) && c.startsWith(q.text)) return true;
      const s = jaroWinkler(q.text, c);
      return s >= threshold && (!q.distinctive || q.text === c || !isStoplistToken(c));
    };
    const soundPairs = (q: { distinctive: boolean; text: string }, c: string): boolean => {
      if (!withSound || !q.distinctive) return false;
      const s = jaroWinkler(q.text, c);
      if (s >= threshold || s < SOUND_MIN_SIMILARITY) return false;
      const k = doubleMetaphone(q.text);
      return (
        !isStoplistToken(q.text) && !isStoplistToken(c) && k.length >= 3 && doubleMetaphone(c) === k
      );
    };

    /** The most of `words` that take a candidate token each, none twice. */
    const most = (
      words: typeof query,
      pairs: (q: (typeof query)[number], c: string) => boolean,
    ) => {
      const held = new Set<number>();
      const from = (i: number): number => {
        const q = words[i];
        if (!q) return 0;
        let best = from(i + 1);
        for (const [j, c] of candidate.entries()) {
          if (held.has(j) || !pairs(q, c)) continue;
          held.add(j);
          best = Math.max(best, 1 + from(i + 1));
          held.delete(j);
        }
        return best;
      };
      return from(0);
    };
    const distinctiveCovered = most(
      query.filter((q) => q.distinctive),
      spellPairs,
    );
    // Neither a letter read as an initial nor a legal form is a word of the name, unless the query is all stoplisted.
    const allStoplisted = query.every((q) => isStoplistToken(q.text));
    const setApart = (q: (typeof query)[number]) =>
      isInitial(q) || (FORM_WORDS.has(q.text) && !allStoplisted);
    const ownWords = query.filter((q) => q.distinctive && !setApart(q));
    const wordsSpelled = most(ownWords, spellPairs);
    const nameWords = candidate.filter((c) => !isStoplistToken(c));
    const coversName = wordsSpelled > 0 && wordsSpelled === nameWords.length;

    const taken = new Set<number>();
    const bestPair = (
      a: { covered: number; phonetic: number },
      b: { covered: number; phonetic: number },
    ) => (b.covered > a.covered || (b.covered === a.covered && b.phonetic < a.phonetic) ? b : a);
    const maxAll = (i: number): { covered: number; phonetic: number } => {
      const q = query[i];
      if (!q) return { covered: 0, phonetic: 0 };
      let best = maxAll(i + 1);
      for (const [j, c] of candidate.entries()) {
        if (taken.has(j)) continue;
        const sp = spellPairs(q, c);
        const sn = !sp && soundPairs(q, c);
        if (!sp && !sn) continue;
        taken.add(j);
        const sub = maxAll(i + 1);
        best = bestPair(best, { covered: sub.covered + 1, phonetic: sub.phonetic + (sn ? 1 : 0) });
        taken.delete(j);
      }
      return best;
    };
    const { covered, phonetic } = maxAll(0);
    const score = (tokens: readonly { text: string }[]) =>
      bestTokenScore(
        tokens.map((q) => q.text),
        [...candidate],
      );
    // A letter or a form word leaves the order to the name's own words.
    const ranksOwnWords = query.some((q) => q.distinctive && setApart(q));
    const ownCovered = most(ownWords, (q, c) => spellPairs(q, c) || soundPairs(q, c));
    // Beside initials, they count toward admission and set the score only by the longer words' leave.
    if (!query.some(isInitial)) {
      return {
        best: score(query),
        covered,
        coversName,
        distinctiveCovered,
        phonetic,
        rankWords: ranksOwnWords ? ownCovered : covered,
        wordsSpelled,
      };
    }
    const wordSpelled = longer.some((q) => candidate.some((c) => spellPairs(q, c)));
    const bySoundAlone = !wordSpelled && phonetic > 0;
    // Two letters or more, all the name has and none taken by a longer word: they are its one word.
    const allLetters =
      nameWords.length > 1 &&
      nameWords.every((c) => [...c].length === 1) &&
      distinctiveCovered - most(longer, spellPairs) === nameWords.length;
    return {
      best: score(bySoundAlone || allLetters ? query : query.filter((q) => !isInitial(q))),
      covered,
      coversName,
      distinctiveCovered: wordSpelled || bySoundAlone || allLetters ? distinctiveCovered : 0,
      phonetic,
      rankWords: allLetters ? 1 : ownCovered,
      wordsSpelled,
    };
  };

  it('matches an exhaustive one-to-one search over 20,000 random token lists, with and without sound, in any order', () => {
    const mismatches: unknown[] = [];
    const exercised = {
      allStoplisted: 0,
      astral: 0,
      distinctiveDiffers: 0,
      oneForTwo: 0,
      stoplistRefused: 0,
      letterRefused: 0,
      belowFloor: 0,
      soundCovered: 0,
      soundReassigned: 0,
      initialsAlone: 0,
      initialBesideSound: 0,
      coversName: 0,
      formWordAdds: 0,
      ownWordsFewer: 0,
      ownWordsBySound: 0,
    };
    const key = soundKeys();
    for (let i = 0; i < 20_000; i++) {
      family = pick(FAMILIES);
      const queryTokens = tokens(0, 5);
      const candidateTokens = tokens(0, 5);
      const threshold = pick([0.7, 0.85, 0.85, 0.9, 1]);
      const withSound = i % 2 === 1;
      const prepared = scoringQuery(queryTokens);
      const expected = bruteForce(prepared, candidateTokens, threshold, withSound);
      const actual = scoreTokenPairs(
        prepared,
        candidateTokens,
        threshold,
        withSound ? key : undefined,
      );
      const reordered = scoreTokenPairs(
        scoringQuery([...queryTokens].reverse()),
        [...candidateTokens].reverse(),
        threshold,
        withSound ? key : undefined,
      );
      if (!isDeepStrictEqual(actual, expected) || !isDeepStrictEqual(reordered, expected)) {
        mismatches.push({
          queryTokens,
          candidateTokens,
          threshold,
          withSound,
          expected,
          actual,
          reordered,
        });
      }
      if (queryTokens.length > 0 && queryTokens.every(isStoplistToken)) exercised.allStoplisted++;
      if ([...queryTokens, ...candidateTokens].some((t) => /[\ud800-\udfff]/.test(t))) {
        exercised.astral++;
      }
      if (expected.distinctiveCovered !== expected.covered) exercised.distinctiveDiffers++;
      if (tokenCoverage(queryTokens, candidateTokens, threshold) > expected.covered) {
        exercised.oneForTwo++;
      }
      if (expected.phonetic > 0) exercised.soundCovered++;
      if (expected.coversName) exercised.coversName++;
      if (expected.rankWords < expected.covered) exercised.ownWordsFewer++;
      if (expected.rankWords > expected.wordsSpelled && expected.rankWords < expected.covered) {
        exercised.ownWordsBySound++;
      }
      if (
        expected.distinctiveCovered > expected.wordsSpelled &&
        prepared.every((q) => !q.initial)
      ) {
        exercised.formWordAdds++;
      }
      if (withSound && expected.covered - expected.phonetic < expected.distinctiveCovered) {
        exercised.soundReassigned++;
      }
      if (prepared.some((q) => q.initial) && expected.covered > 0) {
        if (expected.phonetic > 0 && expected.distinctiveCovered > 0) {
          exercised.initialBesideSound++;
        } else if (expected.distinctiveCovered === 0) exercised.initialsAlone++;
      }
      for (const q of prepared) {
        for (const c of candidateTokens) {
          const s = jaroWinkler(q.text, c);
          if (q.distinctive && s >= threshold && q.text !== c && isStoplistToken(c)) {
            if ([...q.text].length === 1) exercised.letterRefused++;
            else exercised.stoplistRefused++;
          }
          if (
            withSound &&
            q.distinctive &&
            s < threshold &&
            s < SOUND_MIN_SIMILARITY &&
            key(q.text) !== undefined &&
            key(q.text) === key(c)
          ) {
            exercised.belowFloor++;
          }
        }
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    for (const [shape, count] of Object.entries(exercised)) expect(count, shape).toBeGreaterThan(0);
  });

  it('marks the distinctive tokens as splitOnStoplist splits them', () => {
    const marks = (query: string[]) => scoringQuery(query).map((t) => t.distinctive);
    expect(marks(['rosneft', 'oil', 'company'])).toEqual([true, true, false]);
    expect(marks(['limited', 'liability', 'company'])).toEqual([true, true, true]);
    expect(marks([])).toEqual([]);
  });
});

describe('scoreTokenPairs — words that sound alike (issue #92)', () => {
  const both = (query: string[], candidate: string[], threshold = 0.85) => ({
    spelled: scoreTokenPairs(scoringQuery(query), candidate, threshold),
    sounded: scoreTokenPairs(scoringQuery(query), candidate, threshold, soundKeys()),
  });

  it('covers a word spelling misses when its primary key, three characters long, matches', () => {
    // Under the 0.85 floor by spelling, one key by sound.
    expect(jaroWinkler('gaddafi', 'qadhafi')).toBeCloseTo(0.8095, 4);
    expect([doubleMetaphone('gaddafi'), doubleMetaphone('qadhafi')]).toEqual(['KTF', 'KTF']);
    const { spelled, sounded } = both(['hannibal', 'gaddafi'], ['hannibal', 'muammar', 'qadhafi']);
    const counts = { best: 1, coversName: false, distinctiveCovered: 1, wordsSpelled: 1 };
    expect(spelled).toEqual({ ...counts, covered: 1, phonetic: 0, rankWords: 1 });
    expect(sounded).toEqual({ ...counts, covered: 2, phonetic: 1, rankWords: 2 });
  });

  it('counts a word by spelling first, never twice', () => {
    // `hassan` clears the floor against `hasan`, so its shared key with `hussein` adds nothing.
    const { sounded } = both(['ahmed', 'hassan'], ['hussein', 'hasan', 'ahmed']);
    expect(sounded).toEqual({
      best: 1,
      covered: 2,
      coversName: false,
      distinctiveCovered: 2,
      phonetic: 0,
      rankWords: 2,
      wordsSpelled: 2,
    });
  });

  it.each([
    ['a stoplisted candidate word', ['anita', 'rahimi'], ['rahimi', 'and', 'sons']],
    ['a stoplisted word of an all-stoplisted query', ['und', 'co'], ['anita', 'co']],
  ])('never counts %s by sound, though the keys match', (_label, query, candidate) => {
    expect(doubleMetaphone('anita')).toBe('ANT');
    expect([doubleMetaphone('and'), doubleMetaphone('und')]).toEqual(['ANT', 'ANT']);
    expect(both(query, candidate).sounded).toMatchObject({ covered: 1, phonetic: 0 });
  });

  it.each([
    ['a two-character key', ['wang', 'jun'], ['jin', 'wang'], 'JN'],
    ['a one-character key', ['zhang', 'wei'], ['yu', 'zhang'], 'A'],
  ])('never counts %s by sound', (_label, query, candidate, key) => {
    const [, word] = query as [string, string];
    expect(doubleMetaphone(word)).toBe(key);
    expect(doubleMetaphone(candidate[0] as string)).toBe(key);
    expect(both(query, candidate).sounded).toMatchObject({ covered: 1, phonetic: 0 });
  });

  it('keys a Latin token off the stoplist with a key of three characters or more, nothing else', () => {
    // `qadhafi` twice: the second read is the memo's.
    const key = soundKeys();
    expect(
      ['qadhafi', 'qadhafi', 'hussein', 'company', 'al', 'wei', 'jun', 'ромашка', '2021'].map(key),
    ).toEqual([
      'KTF',
      'KTF',
      'HSN',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('leaves best and distinctiveCovered unchanged when sound keys are supplied over 20,000 random lists, but for an initial beside a word covered by sound', () => {
    const random = seeded(92);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    // Sound-alike families on both sides of 0.65, stoplisted and short-key words, and a non-Latin one.
    const VOCABULARY = [
      ...['gaddafi', 'qadhafi', 'kaddafi', 'hassan', 'hussein', 'husain', 'zhang', 'xiong'],
      ...['young', 'yong', 'yung', 'wong', 'ying', 'wang', 'ping', 'bank', 'banca'],
      ...['anita', 'and', 'und', 'jun', 'jin', 'wei', 'yu', 'ali', 'el', 'al', 'ltd', 'company'],
      ...['ivan', 'ivanov', 'mohammed', 'muhammad', 'ромашка', 'x'],
    ];
    const tokens = (min: number, max: number): string[] =>
      Array.from({ length: min + Math.floor(random() * (max - min + 1)) }, () => pick(VOCABULARY));
    const mismatches: unknown[] = [];
    let soundCovered = 0;
    let besideInitial = 0;
    const key = soundKeys();
    for (let i = 0; i < 20_000; i++) {
      const queryTokens = tokens(1, 5);
      const candidateTokens = tokens(0, 5);
      const threshold = pick([0.5, 0.8, 0.85, 0.9, 1]);
      const prepared = scoringQuery(queryTokens);
      const spelled = scoreTokenPairs(prepared, candidateTokens, threshold);
      const sounded = scoreTokenPairs(prepared, candidateTokens, threshold, key);
      // `x` beside a longer word, none of them spelled and one covered by sound.
      const raised =
        prepared.some((token) => token.text === 'x') &&
        spelled.distinctiveCovered === 0 &&
        sounded.phonetic > 0;
      if (raised && sounded.distinctiveCovered > 0) besideInitial++;
      if (
        (!raised && !Object.is(sounded.best, spelled.best)) ||
        (!raised && sounded.distinctiveCovered !== spelled.distinctiveCovered) ||
        sounded.covered < spelled.covered ||
        sounded.covered > Math.min(queryTokens.length, candidateTokens.length) ||
        sounded.phonetic < sounded.covered - spelled.covered ||
        sounded.phonetic > sounded.covered ||
        spelled.phonetic !== 0
      ) {
        mismatches.push({ queryTokens, candidateTokens, threshold, spelled, sounded });
      }
      soundCovered += sounded.phonetic;
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    expect(soundCovered).toBeGreaterThan(1_000);
    expect(besideInitial).toBeGreaterThan(0);
  });

  it.each([
    { label: 'a long digit run', make: (n: number) => '1'.repeat(n), largest: 320_000 },
    {
      label: 'one long line ending in a break',
      make: (n: number) => `${'x'.repeat(n)}\ny`,
      largest: 80_000,
    },
    { label: 'breaks throughout', make: (n: number) => '  \r\n'.repeat(n / 4), largest: 80_000 },
    // Each G before N or LI re-tested the whole word for W, K, or CZ.
    { label: 'G before N', make: (n: number) => 'gn'.repeat(n / 2), largest: 320_000 },
    { label: 'G before LI', make: (n: number) => 'gli'.repeat(n / 3), largest: 320_000 },
    {
      label: 'a C that never opens CZ',
      make: (n: number) => 'gnc'.repeat(n / 3),
      largest: 320_000,
    },
    { label: 'one Latin word of vowels', make: (n: number) => 'a'.repeat(n), largest: 80_000 },
  ])(
    'bounds a sound key’s CPU across increasing input sizes: $label',
    ({ make, largest }) => {
      expectBoundedCpuGrowth((input) => soundKeys()(input), make, largest);
    },
    0,
  );
});

describe('oneToOneCoverage — each query word takes a name word of its own (issue #98)', () => {
  const count = (query: string[], candidate: string[], threshold = 0.85) =>
    oneToOneCoverage(scoringQuery(query), candidate, threshold, soundKeys());

  it('holds the sound floor at 0.65', () => {
    expect(SOUND_MIN_SIMILARITY).toBe(0.65);
  });

  it.each([
    // One name word for two query words: `yong` (0.9467, 1), `nasim` (0.9467, 0.8667).
    ['one name word for two query words', ['young', 'yong'], ['ryom', 'yong'], 1],
    ['one name word for two spelled query words', ['naim', 'qasim'], ['al', 'nasim'], 1],
    // `young` reaches `wong` (sound) and `yung`; `yong` reaches both too.
    ['two query words on two name words', ['young', 'yong'], ['wong', 'yung', 'fai'], 2],
    [
      'an identical query word once',
      ['saleh', 'mosfer', 'saleh', 'al', 'shaer'],
      ['al', 'shaer', 'salih', 'misfer'],
      3,
    ],
    // Each `saleh` of the query reaches a `saleh` here; counted once, it takes one.
    [
      'an identical query word once, against a name repeating it',
      ['saleh', 'mosfer', 'saleh', 'al', 'shaer'],
      ['saleh', 'saleh', 'mosfer'],
      2,
    ],
    // Each occurrence of a name word is a word of its own.
    ['a repeated name word, once per occurrence', ['hassan', 'hasan'], ['hasan', 'hasan'], 2],
    ['no stoplisted query word', ['rosneft', 'oil', 'company'], ['rosneft', 'oil'], 2],
    // `qasim` first takes `kassem`, then gives it up for `nasim`, which `naim` gives up for `naim`.
    ['seats past two holders', ['qasim', 'naim', 'kassem'], ['kassem', 'nasim', 'naim'], 3],
    ['an empty query', [], ['hannibal'], 0],
    ['an empty name', ['hannibal'], [], 0],
  ])('counts %s', (_label, query, candidate, expected) => {
    expect(count(query, candidate)).toBe(expected);
  });

  it.each([
    ['gaddafi ~ qadhafi (0.8095)', ['hannibal', 'gaddafi'], ['hannibal', 'muammar', 'qadhafi'], 2],
    ['brygada ~ brigade (0.8476)', ['brygada', 'kani'], ['kani', 'brigade'], 2],
    ['qasim ~ kassem (0.70)', ['qasim', 'naim'], ['kassem', 'naim'], 2],
    ['husayn ~ hossein (0.6786)', ['husayn'], ['hossein'], 1],
    ['never ping ~ bank (0.5)', ['ping'], ['bank'], 0],
    ['never ping ~ banca (0.4833)', ['ping', 'an'], ['banca', 'finservice', 's', 'a'], 1],
    ['never oleksiy ~ alexei (0.6429)', ['oleksiy', 'petrenko'], ['alexei', 'petrenko'], 1],
  ])(
    'pairs words that sound alike at the floor or above: %s',
    (_label, query, candidate, expected) => {
      expect(count(query, candidate)).toBe(expected);
    },
  );

  it.each([
    // `мэр` and `мер` both romanize to `mer`: two words, each taking a `mer` of its own.
    [
      'two native words spelled alike, on two name words',
      ['mer', 'mer'],
      ['мэр', 'мер'],
      ['mer', 'mer'],
      2,
    ],
    [
      'two native words spelled alike, on one name word',
      ['mer', 'mer'],
      ['мэр', 'мер'],
      ['mer', 'trading'],
      1,
    ],
    // `Семён Семен` folds to `семен` twice and romanizes two ways: one word, as strict reads it.
    [
      'one native word spelled two ways',
      ['semyon', 'semen'],
      ['семен', 'семен'],
      ['semyon', 'semenov'],
      1,
    ],
  ])(
    'counts the word each token spells, never its romanized text: %s',
    (_label, tokens, words, candidate, expected) => {
      expect(oneToOneCoverage(scoringQuery(tokens, words), candidate, 0.85, soundKeys())).toBe(
        expected,
      );
    },
  );

  it('holds the floor to sound alone: a pair the threshold reaches pairs by spelling', () => {
    expect(jaroWinkler('ping', 'bank')).toBe(0.5);
    expect(count(['ping'], ['bank'], 0.5)).toBe(1);
    expect(count(['ping'], ['bank'], 0.51)).toBe(0);
  });

  it.each([
    // `alfa` ~ `al` 0.8667, `an` ~ `and` 0.9111, `de` ~ `del` 0.9111.
    ['al for alfa', ['alfa', 'bank'], ['abou', 'bakr', 'al', 'djazairi'], 1],
    ['and for an', ['an'], ['and'], 0],
    ['and, by sound, for anita', ['anita', 'rahimi'], ['rahimi', 'and', 'sons'], 1],
    ['del for de in a query of stoplisted words', ['de', 'la'], ['del', 'la'], 1],
  ])(
    'never pairs a stoplisted name word with a different query word of two letters or more: %s',
    (_label, query, candidate, expected) => {
      expect(count(query, candidate)).toBe(expected);
    },
  );

  it.each([
    // The fold makes `A-Emmeh` a lone `a`, which spells only `al` (0.85).
    [
      'al for the a of A-Emmeh',
      ['samen', 'al', 'a', 'emmeh', 'industries', 'group'],
      ['samen', 'al', 'aemeh', 'industries', 'group'],
      5,
    ],
    // `70.º` folds to `70 o`, and `o` spells only `of` (0.85).
    [
      'of for the o of 70.º',
      [
        'planta',
        'de',
        'nizhny',
        'novgorod',
        'del',
        '70',
        'o',
        'aniversario',
        'de',
        'la',
        'victoria',
      ],
      [
        'joint',
        'stock',
        'company',
        'nizhny',
        'novgorod',
        'plant',
        'of',
        'the',
        '70th',
        'anniversary',
        'of',
        'victory',
      ],
      7,
    ],
    // Still one to one: `b` reaches no word, `a` takes `al`.
    ['al for a, one word for one', ['a', 'b'], ['al'], 1],
  ])(
    'pairs a one-letter query word with a stoplisted name word its spelling reaches: %s',
    (_label, query, candidate, expected) => {
      expect(count(query, candidate)).toBe(expected);
    },
  );

  it.each([
    ['and', ['and'], ['and'], 1],
    [
      'limited liability company',
      ['limited', 'liability', 'company'],
      ['limitid', 'liability', 'compani'],
      3,
    ],
  ])(
    'pairs a stoplisted name word with the same word: %s',
    (_label, query, candidate, expected) => {
      expect(count(query, candidate)).toBe(expected);
    },
  );

  it('equals a search of every one-to-one assignment over 20,000 random token lists, in any order', () => {
    const random = seeded(98);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    // Families of spelling neighbours and sound-alikes on both sides of the floor,
    // with stoplisted and astral words. Drawing most of a case from one family
    // makes words compete for the same name words.
    const FAMILIES = [
      ['qasim', 'kassem', 'kasim', 'naim', 'nasim', 'nassim'],
      ['young', 'yong', 'yung', 'wong', 'jong'],
      ['hassan', 'hasan', 'hussein', 'husayn', 'hossein', 'husein'],
      ['gaddafi', 'qadhafi', 'hannibal', 'oleksiy', 'alexei', 'oleksii'],
      ['ping', 'an', 'bank', 'banca', 'and', 'a'],
      ['alfa', 'al', 'af', 'bank', 'bakr'],
      ['ltd', 'company', 'de', 'la', 'del', '𠀀𠀁𠀂', '𠀀𠀁𠀃'],
    ];
    const VOCABULARY = FAMILIES.flat();
    let family: readonly string[] = VOCABULARY;
    const tokens = (min: number, max: number): string[] =>
      Array.from({ length: min + Math.floor(random() * (max - min + 1)) }, () =>
        pick(random() < 0.85 ? family : VOCABULARY),
      );
    /** The query's one-letter words, when a longer distinctive word is beside them. */
    let initials: readonly string[] = [];
    /** The pairing rule, restated over the primitives: an initial's word, spelling, then sound at the floor. */
    const pairs = (q: string, c: string, threshold: number): boolean => {
      if (initials.includes(q) && !isStoplistToken(c) && c.startsWith(q)) return true;
      const score = jaroWinkler(q, c);
      if (score >= threshold) return q === c || !isStoplistToken(c) || [...q].length === 1;
      const key = doubleMetaphone(q);
      return (
        !isStoplistToken(q) &&
        !isStoplistToken(c) &&
        key.length >= 3 &&
        doubleMetaphone(c) === key &&
        score >= 0.65
      );
    };
    /** The largest assignment, by trying every name word, or none, for each query word in turn. */
    const largest = (words: string[], candidate: string[], threshold: number): number => {
      const taken = new Set<number>();
      const search = (i: number): number => {
        const word = words[i];
        if (word === undefined) return 0;
        let most = search(i + 1);
        for (const [j, c] of candidate.entries()) {
          if (taken.has(j) || !pairs(word, c, threshold)) continue;
          taken.add(j);
          most = Math.max(most, 1 + search(i + 1));
          taken.delete(j);
        }
        return most;
      };
      return search(0);
    };
    const mismatches: unknown[] = [];
    const exercised = {
      greedyShort: 0,
      oneForTwo: 0,
      belowFloor: 0,
      stoplistRefused: 0,
      letterOnStoplisted: 0,
      initialByPrefix: 0,
    };
    for (let i = 0; i < 20_000; i++) {
      family = pick(FAMILIES);
      const queryTokens = tokens(0, 5);
      const candidateTokens = tokens(0, 5);
      const threshold = pick([0.7, 0.85, 0.85, 0.9, 1]);
      const words = [...new Set(splitOnStoplist(queryTokens).distinctive)];
      initials = words.some((word) => word.length > 1) ? words.filter((w) => w.length === 1) : [];
      if (
        initials.some((q) =>
          candidateTokens.some((c) => pairs(q, c, threshold) && jaroWinkler(q, c) < threshold),
        )
      ) {
        exercised.initialByPrefix++;
      }
      const expected = largest(words, candidateTokens, threshold);
      const actual = count(queryTokens, candidateTokens, threshold);
      const reordered = count(
        [...queryTokens].reverse(),
        [...candidateTokens].reverse(),
        threshold,
      );
      if (actual !== expected || reordered !== expected) {
        mismatches.push({ queryTokens, candidateTokens, threshold, expected, actual, reordered });
      }
      // Each first free name word in order, never moving one already seated.
      const seated = new Set<number>();
      for (const word of words) {
        const j = candidateTokens.findIndex((c, k) => !seated.has(k) && pairs(word, c, threshold));
        if (j !== -1) seated.add(j);
      }
      if (seated.size < expected) exercised.greedyShort++;
      const perWord = words.filter((word) =>
        candidateTokens.some((c) => pairs(word, c, threshold)),
      );
      if (perWord.length > expected) exercised.oneForTwo++;
      for (const q of words) {
        for (const c of candidateTokens) {
          const score = jaroWinkler(q, c);
          if (score < threshold && score < 0.65 && doubleMetaphone(q) === doubleMetaphone(c)) {
            if (doubleMetaphone(q).length >= 3 && !isStoplistToken(q) && !isStoplistToken(c)) {
              exercised.belowFloor++;
            }
          }
          if (score >= threshold && q !== c && isStoplistToken(c)) {
            if ([...q].length === 1) exercised.letterOnStoplisted++;
            else exercised.stoplistRefused++;
          }
        }
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    for (const [shape, n] of Object.entries(exercised)) expect(n, shape).toBeGreaterThan(0);
  });
});

describe('scoreTokenPairs — one-to-one coverage, stoplist guard, and sound floor (issue #102)', () => {
  const score = (
    query: string[],
    candidate: string[],
    opts: { sound?: boolean; threshold?: number } = {},
  ) =>
    scoreTokenPairs(
      scoringQuery(query),
      candidate,
      opts.threshold ?? 0.85,
      opts.sound ? soundKeys() : undefined,
    );

  it('gives each candidate token to at most one query token while preserving raw best', () => {
    expect(
      score(['nikolaj', 'petrovitj', 'nikolajev'], ['nikolaj', 'petrovitj', 'burljajev']),
    ).toEqual({
      best: 1,
      covered: 2,
      coversName: false,
      distinctiveCovered: 2,
      phonetic: 0,
      rankWords: 2,
      wordsSpelled: 2,
    });
    expect(
      score(['nikolaj', 'petrovitj', 'nikolajev'], ['nikolaj', 'ivanovitj', 'kozitsyn']),
    ).toEqual({
      best: 1,
      covered: 1,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    });
    expect(score(['young', 'yong'], ['ryom', 'yong'], { sound: true })).toEqual({
      best: 1,
      covered: 1,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    });
    // `ltd` is no word of the name, so the query covers all it has.
    expect(score(['young', 'yong', 'trading'], ['yong', 'trading', 'ltd'])).toEqual({
      best: 1,
      covered: 2,
      coversName: true,
      distinctiveCovered: 2,
      phonetic: 0,
      rankWords: 2,
      wordsSpelled: 2,
    });
    expect(score(['naim', 'qasim'], ['al', 'nasim'], { sound: true })).toEqual({
      best: jaroWinkler('naim', 'nasim'),
      covered: 1,
      coversName: true,
      distinctiveCovered: 1,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    });
  });

  it('lets a stoplisted candidate token cover a distinctive query token only when identical, with no one-letter carve-out', () => {
    // `an` ~ `and` (0.9111), `alfa` ~ `al` (0.8667), `andrejs` ~ `and` (0.8667): raw best stays, coverage is 0.
    const nothingCovered = {
      covered: 0,
      coversName: false,
      distinctiveCovered: 0,
      phonetic: 0,
      rankWords: 0,
      wordsSpelled: 0,
    };
    expect(score(['an'], ['and'])).toEqual({ best: jaroWinkler('an', 'and'), ...nothingCovered });
    expect(score(['alfa', 'capital'], ['al', 'futtaim', 'holdings'])).toEqual({
      best: jaroWinkler('alfa', 'al'),
      ...nothingCovered,
    });
    expect(score(['carenoks', 'andrejs'], ['foo', 'and', 'bar'])).toEqual({
      best: jaroWinkler('andrejs', 'and'),
      ...nothingCovered,
    });
    // No one-letter carve-out in scoreTokenPairs (`a` ~ `al` 0.85, `o` ~ `of` 0.85, `s` ~ `sa` 0.85):
    // `n` still matches non-stoplisted `na` (0.85), while `a` ~ `al` (stoplisted) is refused (1/3, not 2/3).
    // Beside `petrov`, uncovered, the letters count nothing toward admission.
    expect(score(['a', 'n', 'petrov'], ['al', 'kaida', 'na', 'subkontynencie'])).toMatchObject({
      covered: 1,
      distinctiveCovered: 0,
    });
    // `s` opens `sur`; `sa` and `al` are stoplisted.
    expect(
      score(['acme', 'trading', 's', 'a'], ['banco', 'del', 'sur', 'sa', 'al', 'baraka']),
    ).toMatchObject({
      covered: 1,
      distinctiveCovered: 0,
    });
    expect(score(['o', 'brien', 'sons'], ['sons', 'of', 'abyan'])).toMatchObject({
      best: 1,
      covered: 1,
      distinctiveCovered: 1,
    });
    // Opposite side: identical stoplisted word matches, and stoplisted query token still covers spelling matches.
    // Neither name holds a word off the stoplist to cover.
    const oneStoplisted = {
      best: 1,
      covered: 1,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    };
    expect(score(['and'], ['and'])).toEqual(oneStoplisted);
    expect(score(['de', 'la'], ['del', 'la'])).toEqual(oneStoplisted);
    expect(score(['banco', 'de', 'oro'], ['banco', 'del', 'oro'])).toEqual({
      best: 1,
      covered: 3,
      coversName: true,
      distinctiveCovered: 2,
      phonetic: 0,
      rankWords: 3,
      wordsSpelled: 2,
    });
  });

  it('requires Jaro-Winkler >= SOUND_MIN_SIMILARITY (0.65) for sound coverage', () => {
    // Below 0.65: `ping` ~ `bank` (0.50), `ping` ~ `banca` (0.4833), `oleksiy` ~ `alexei` (0.6429).
    expect(
      score(['ping', 'an'], ['bank', 'of', 'industry', 'and', 'mine'], { sound: true }),
    ).toEqual({
      best: jaroWinkler('an', 'and'),
      covered: 0,
      coversName: false,
      distinctiveCovered: 0,
      phonetic: 0,
      rankWords: 0,
      wordsSpelled: 0,
    });
    expect(score(['ping', 'an'], ['banca', 'finservice', 's', 'a'], { sound: true })).toEqual({
      best: jaroWinkler('an', 'a'),
      covered: 1,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    });
    expect(score(['oleksiy', 'petrenko'], ['alexei', 'petrenko'], { sound: true })).toEqual({
      best: 1,
      covered: 1,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    });
    // At or above 0.65: `husayn` ~ `hossein` (0.6786), `qasim` ~ `kassem` (0.70), `gaddafi` ~ `qadhafi` (0.8095), `brygada` ~ `brigade` (0.8476).
    expect(score(['husayn'], ['hossein'], { sound: true })).toEqual({
      best: jaroWinkler('husayn', 'hossein'),
      covered: 1,
      coversName: false,
      distinctiveCovered: 0,
      phonetic: 1,
      rankWords: 1,
      wordsSpelled: 0,
    });
    const oneSpelledOneSounded = {
      best: 1,
      covered: 2,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 1,
      rankWords: 2,
      wordsSpelled: 1,
    };
    expect(score(['qasim', 'naim'], ['kassem', 'naim'], { sound: true })).toEqual(
      oneSpelledOneSounded,
    );
    expect(score(['brygada', 'kani'], ['kani', 'brigade'], { sound: true })).toEqual(
      oneSpelledOneSounded,
    );
  });

  it('maximizes distinctiveCovered by spelling, maximizes total covered, and minimizes phonetic via augmenting paths', () => {
    // `yong` ~ `ying` (0.85, spelling) + `young` ~ `wang` (0.6333 < 0.65) cannot cover both;
    // augmenting reassigns `young` -> `ying` (0.8050, sound) and `yong` -> `wang` (0.6667, sound).
    expect(score(['young', 'yong'], ['wang', 'guo', 'ying'], { sound: true })).toEqual({
      best: jaroWinkler('yong', 'ying'),
      covered: 2,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 2,
      rankWords: 2,
      wordsSpelled: 1,
    });
    // `wong yung fai`: `young` ~ `yung` (0.94, spell) + `yong` ~ `wong` (0.8333, sound) beats 2 sound edges.
    expect(score(['young', 'yong'], ['wong', 'yung', 'fai'], { sound: true })).toEqual({
      best: jaroWinkler('young', 'yung'),
      covered: 2,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 1,
      rankWords: 2,
      wordsSpelled: 1,
    });
    // Distinctive query word `ali` takes `ali` ahead of stoplisted query word `al`, preserving distinctiveCovered = 1.
    expect(score(['al', 'ali'], ['ali'])).toEqual({
      best: 1,
      covered: 1,
      coversName: true,
      distinctiveCovered: 1,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    });
    // Stoplisted query word `company` takes `compani` by spelling while `gaddafi` augments to `qadhafi` by sound.
    const stoplistAndSound = score(['gaddafi', 'company'], ['compani', 'qadhafi'], { sound: true });
    expect(stoplistAndSound.covered).toBe(2);
    expect(stoplistAndSound.distinctiveCovered).toBe(0);
    expect(stoplistAndSound.phonetic).toBe(1);
    expect(stoplistAndSound.best).toBeGreaterThanOrEqual(0.85);
  });
});

describe('initials — a letter beside a longer word (issue #112)', () => {
  const pairs = (query: string, name: string, opts: { sound?: boolean } = {}) =>
    scoreTokenPairs(
      scoringQuery(tokenize(fold(query))),
      tokenize(fold(name)),
      0.85,
      opts.sound === false ? undefined : soundKeys(),
    );
  const completed = (query: string, name: string) =>
    oneToOneCoverage(scoringQuery(tokenize(fold(query))), tokenize(fold(name)), 0.85, soundKeys());

  it.each([
    ['V. Putin', 'Vladimir Vladimirovich PUTIN', 2, 2],
    ['V. Putin', 'Igor Alexandrovich PUTIN', 1, 1],
    ['V. V. Putin', 'Vladimir Vladimirovich PUTIN', 3, 2],
    ['Putin V.V.', 'Vladimir Vladimirovich PUTIN', 3, 2],
    ['V. V. Putin', 'Maria Vladimirovna PUTINA', 2, 2],
    ['V. V. Putin', 'Vladimir PUTIN', 2, 2],
    ['В. В. Путин', 'Владимир Владимирович Путин', 3, 2],
    ['Β. Πούτιν', 'Βλαντιμίρ Πούτιν', 2, 2],
    // One name word, taken by the longer query word it spells, never by both.
    ['P. Putin', 'PUTIN', 1, 1],
    ['P. Putin', 'Putin Petr', 2, 2],
    // Never a stoplisted word, which only a completion lets a letter take, nor a word the letter is inside.
    ['D. Ivanov', 'de la Ivanov', 1, 2],
    ['L. Ivanov', 'Pavel Ivanov', 1, 1],
  ])('covers a word that starts with the letter: %j ~ %j', (query, name, covered, words) => {
    expect(pairs(query, name)).toEqual({
      best: name.endsWith('PUTINA') ? jaroWinkler('putin', 'putina') : 1,
      covered,
      coversName: ['PUTIN', 'de la Ivanov'].includes(name),
      distinctiveCovered: covered,
      phonetic: 0,
      // The surname alone, whatever the letters cover.
      rankWords: 1,
      wordsSpelled: 1,
    });
    expect(completed(query, name)).toBe(words);
  });

  it('reads the letters of a name that holds nothing else as its words', () => {
    // `M.S.D.` has no longer word to cover, and the query holds all of it.
    expect(pairs('M.S.D. Group', 'M.S.D.')).toEqual({
      best: 1,
      covered: 3,
      coversName: false,
      distinctiveCovered: 3,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 0,
    });
    expect(pairs('Boiler Plant T.E.M.', 'T.E.M. Co.')).toMatchObject({
      best: 1,
      distinctiveCovered: 3,
    });
    // One letter of its own the query lacks, or one letter in all, is no name match.
    expect(pairs('S.M. Gadzhiev', 'S.M.G.').distinctiveCovered).toBe(0);
    expect(pairs('V. Putin', 'V.').distinctiveCovered).toBe(0);
  });

  it('counts nothing toward admission when letters are all a name covers', () => {
    const { best, ...counts } = pairs('V. Putin', 'ACCESOS ELECTRONICOS S.A.DE C.V.');
    expect(counts).toEqual({
      covered: 1,
      coversName: false,
      distinctiveCovered: 0,
      phonetic: 0,
      rankWords: 0,
      wordsSpelled: 0,
    });
    // The letter's identical pair is no measure of the name.
    expect(best).toBeLessThan(0.85);
    expect(pairs('LLC V. V. Putin', 'LLC V. V. Ivanov')).toMatchObject({
      covered: 3,
      distinctiveCovered: 0,
    });
  });

  it('scores the longer word, not the letter, once the longer word is spelled', () => {
    expect(pairs('Logarcheo S.A.', 'LOGAICA,S.A')).toEqual({
      best: jaroWinkler('logarcheo', 'logaica'),
      covered: 3,
      coversName: false,
      distinctiveCovered: 3,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    });
    expect(jaroWinkler('logarcheo', 'logaica')).toBeCloseTo(0.854, 3);
  });

  it('counts a letter beside a longer word covered by sound, and lets it set the score', () => {
    const counts = {
      covered: 2,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 1,
      rankWords: 1,
      wordsSpelled: 0,
    };
    expect(pairs('M. Gaddafi', 'M. Qadhafi')).toEqual({ best: 1, ...counts });
    // By prefix the letter's pair is weak, and the sound pair is under the floor.
    expect(pairs('M. Gaddafi', 'QADHAFI Muammar')).toEqual({
      best: jaroWinkler('gaddafi', 'qadhafi'),
      ...counts,
    });
    // No letter, or no sound key: nothing beside the longer word, or no longer word.
    expect(pairs('M. Gaddafi', 'Hannibal Qadhafi').distinctiveCovered).toBe(0);
    expect(pairs('M. Gaddafi', 'M. Qadhafi', { sound: false }).distinctiveCovered).toBe(0);
  });

  it('reads a letter on the native word, so a romanized `yu` is the initial Ю', () => {
    const query = scoringQuery(['yu', 'borisov'], ['ю', 'борисов']);
    expect(query.map((token) => token.initial)).toEqual([true, false]);
    expect(scoreTokenPairs(query, ['yuriy', 'borisov'], 0.85)).toEqual({
      best: 1,
      covered: 2,
      coversName: false,
      distinctiveCovered: 2,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    });
    expect(scoreTokenPairs(query, ['du', 'yu', 'rong'], 0.85).distinctiveCovered).toBe(0);
    // Typed in Latin, `Yu` is a word.
    expect(scoringQuery(['yu', 'borisov']).some((token) => token.initial)).toBe(false);
  });

  it('leaves a query alone that has no other distinctive word, or whose one-character word is no letter', () => {
    const initials = (query: string) =>
      scoringQuery(tokenize(fold(query)))
        .filter((token) => token.initial)
        .map((token) => token.text);
    expect(initials('V. Putin')).toEqual(['v']);
    expect(initials('Zverev S.A.')).toEqual(['s', 'a']);
    expect(initials('Ж. Борисов')).toEqual(['ж']);
    for (const query of ['V. V.', 'S.A. Ltd', 'X', '7 Putin', '王 Putin', 'ش بنك', 'Putin']) {
      expect(initials(query), query).toEqual([]);
    }
    // As before: the letter is a word like any other.
    expect(pairs('S.A. Ltd', 'Sur SA Ltd')).toMatchObject({ covered: 1, distinctiveCovered: 0 });
    expect(pairs('7 Putin', '7 Brigade')).toEqual({
      best: 1,
      covered: 1,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 0,
      rankWords: 1,
      wordsSpelled: 1,
    });
  });

  it('keeps the completion’s one-letter reach to a stoplisted two-letter word', () => {
    expect(completed('A Emmeh Industries', 'Al Emmeh Industries')).toBe(3);
  });
});

describe('the words of a query’s own name, beside letters and legal forms (issues #125, #126)', () => {
  const prepared = nativeQuery;
  const pairs = (query: string, name: string) =>
    scoreTokenPairs(prepared(query), tokenize(fold(name)), 0.85, soundKeys());

  it.each([
    // Letters that join to a form or a prefix; one run is one token.
    ['A.O. Vnesheconombank', 'two-letters', 2, 1],
    ['M/V Vladimir Tikhonov', 'two-letters', 3, 2],
    ['O.O.O. Aero-Caribbean', 'form', 3, 2],
    ['Acme S.p.r.l.', 'form', 2, 1],
    ['Acme G.m.b.H. & Co. K.G.', 'form', 4, 1],
    // One form after another, and two forms apart: each still two letters.
    ['Acme S.A.S. E.U.', 'form', 2, 1],
    ['Acme S.A. de C.V.', 'two-letters', 4, 1],
    // A lone letter neither helps nor blocks.
    ['Acme S. de R.L. de C.V.', 'two-letters', 6, 1],
    ['V. Putin', 'none', 2, 1],
    // A word of a form off the stoplist; each word of the form is a token.
    ['Acme SA DE CV', 'form', 4, 1],
    ['Acme Public Joint Stock Company', 'form', 5, 1],
    ['Acme Sp. z o.o.', 'form', 3, 1],
    ['A.O. Acme Public Joint Stock Company', 'form', 6, 1],
    // A form or prefix off the stoplist, ahead of words fewer than half of the query: it may be the name's own.
    ['SC Johnson Company', 'none', 3, 1],
    ['EU Trade Co Ltd', 'none', 4, 1],
    ['As-Sadr Company', 'none', 3, 1],
    ['M/S Acme Company', 'none', 3, 1],
    ['J & V Acme Ltd', 'none', 3, 1],
    ['O.H.G. Acme Ltd', 'none', 3, 1],
    ['SC General Trading Co LLC', 'none', 5, 2],
    ['M/S General Trading Co LLC', 'none', 5, 2],
    // With nothing more beside it, the letters are asked for in neither spelling.
    ['M/V Acme', 'two-letters', 2, 1],
    // A stoplisted form ahead of it is the form, as its joined spelling is.
    ['A.O. Acme Company', 'two-letters', 3, 1],
    ['O.O.O. General Trading Co LLC', 'form', 5, 2],
    // Behind them, or ahead of at least half of the query, it is the form.
    ['Acme Company AS', 'form', 3, 1],
    ['Acme Company H.K.', 'two-letters', 3, 1],
    ['General Trading Co LLC SC', 'form', 5, 2],
    ['SC Acme Signal Ltd', 'form', 4, 2],
    ['M.S. Acme Signal Ltd', 'two-letters', 4, 2],
    // Another form in letters settles it.
    ['SC Acme S.R.L.', 'form', 3, 1],
    // No form is written with an ampersand: letters around one are the name's own.
    ['S & A Acme Ltd', 'none', 3, 1],
    ['A&G Acme', 'none', 2, 1],
    ['S ＆ A Acme', 'none', 2, 1],
    ['Acme S & A', 'none', 2, 1],
    ['L.L.& C. Acme', 'none', 2, 1],
    ['S & A Acme Public Joint Stock Company', 'none', 6, 1],
    ['Acme & Sons S.A.', 'two-letters', 3, 2],
    ['A.O. & Acme', 'two-letters', 2, 1],
    // Every word of the form is on the stoplist already, or no table holds it.
    ['Acme PJSC', 'none', 2, 1],
    ['Acme Limited Liability Company', 'none', 4, 1],
    ['Acme Sociedad Anonima de Capital Variable', 'none', 6, 3],
    // Letters that spell none, or an article: they may be the name.
    ['M.S.D. Group', 'none', 2, 1],
    ['D.E.S. International', 'none', 2, 1],
    // One run that spells none settles it, whatever stands elsewhere.
    ['M.S.D. Acme S.A.', 'none', 3, 1],
    ['M.S.D. Acme Public Joint Stock Company', 'none', 6, 1],
    // Read on the native word: `ао`, `тх`.
    ['А.О. Ромашка', 'two-letters', 2, 1],
    ['Т/Х Ромашка', 'two-letters', 2, 1],
    // Letters of a script that writes no initials.
    ['اكسيس ش.ذ.م.م', 'form', 2, 1],
    ['ליבי בע"מ', 'form', 3, 1],
    // No word of its own: nothing to set the form apart from.
    ['S.A. SAL', 'none', 2, 0],
    ['Public Joint Stock Company', 'none', 4, 0],
    ['', 'none', 0, 0],
  ] as const)(
    'reads %j as %s beside its words, %i tokens, %i words',
    (query, beside, total, words) => {
      expect(wordsBesideForm(prepared(query))).toEqual({ beside, total, words });
    },
  );

  it.each(['A.O. Company', 'M/V', 'S.A. of the', 'M.S.A. Ltd', 'S.A. B', 'D.S.L. Co Ltd'])(
    'keeps every letter of %j a word, with nothing longer beside it',
    (query) => {
      const tokens = prepared(query);
      const letters = tokens.filter((token) => token.text.length === 1);
      expect(letters.length).toBeGreaterThan(1);
      expect(letters.some((token) => token.initial || token.formWord)).toBe(false);
      expect(wordsBesideForm(tokens)).toEqual({
        beside: 'none',
        total: tokens.length,
        words: letters.length,
      });
    },
  );

  it.each(['The Limited Company', 'Al Joint Stock Company', 'Limited Liability Company'])(
    'keeps every word of %j a word of the name, all of them being on the stoplist',
    (query) => {
      const tokens = prepared(query);
      expect(tokens.some((token) => token.formWord)).toBe(false);
      expect(wordsBesideForm(tokens)).toEqual({
        beside: 'none',
        total: tokens.length,
        words: tokens.length,
      });
    },
  );

  it.each([
    // Columns: best, covered, distinctiveCovered, wordsSpelled, rankWords, coversName.
    // The company on its name alone: the letters neither count nor hold it back.
    ['A.O. Vnesheconombank', 'Vnesheconombank', 1, 1, 1, 1, 1, true],
    ['A.O. Vnesheconombank', 'Bank Vnesheconombank', 1, 1, 1, 1, 1, false],
    // A stoplisted word of the name is no other word.
    ['A.O. Vnesheconombank', 'Vnesheconombank JSC', 1, 1, 1, 1, 1, true],
    // Both words of the vessel against one word and two openings.
    ['M/V Vladimir Tikhonov', 'Vladimir Tikhonov', 1, 2, 2, 2, 2, true],
    ['M/V Vladimir Tikhonov', 'Mazur Vladimir Vladimirovich', 1, 3, 3, 1, 1, false],
    // A name that is only letters: one word, spelled by none of the query's own.
    ['M.S.D. Group', 'M.S.D.', 1, 3, 3, 0, 1, false],
    ['M.S.D. Group', 'M.S.D. Atlas', 0, 3, 0, 0, 0, false],
    // A word of the form counts toward coverage as any word does, never as a word of the name.
    ['Acme Closed Joint Stock Company', 'Orion Closed Joint Stock Company', 1, 4, 1, 0, 0, false],
    ['Acme Closed Joint Stock Company', 'Acme', 1, 1, 1, 1, 1, true],
    // No letter and no such form word: the order is coverage's.
    ['Acme Trading LLC', 'Orion Trading LLC', 1, 2, 1, 1, 2, false],
  ] as const)(
    'counts the words of %j that %j holds',
    (query, name, best, covered, distinctiveCovered, wordsSpelled, rankWords, coversName) => {
      expect(pairs(query, name)).toEqual({
        best,
        covered,
        coversName,
        distinctiveCovered,
        phonetic: 0,
        rankWords,
        wordsSpelled,
      });
    },
  );

  it('ranks on a word covered by sound, and never admits on it', () => {
    expect(pairs('M. Gaddafi', 'Muammar Qadhafi')).toEqual({
      best: jaroWinkler('gaddafi', 'qadhafi'),
      covered: 2,
      coversName: false,
      distinctiveCovered: 1,
      phonetic: 1,
      rankWords: 1,
      wordsSpelled: 0,
    });
    // `q` takes `qadhafi` by spelling, so `gaddafi` is left without a word in the surfaced
    // coverage; the name still holds both of the query's words.
    expect(pairs('Q. Gaddafi Hannibal', 'Hannibal Qadhafi')).toEqual({
      best: 1,
      covered: 2,
      coversName: false,
      distinctiveCovered: 2,
      phonetic: 0,
      rankWords: 2,
      wordsSpelled: 1,
    });
  });

  it('measures nothing for an empty query or an empty name', () => {
    const nothing = {
      best: 0,
      covered: 0,
      coversName: false,
      distinctiveCovered: 0,
      phonetic: 0,
      rankWords: 0,
      wordsSpelled: 0,
    };
    expect(pairs('', 'Acme')).toEqual(nothing);
    expect(pairs('A.O. Acme', '')).toEqual(nothing);
  });

  it.each([
    { label: 'one run of letters', make: (n: number) => `${'s '.repeat(n / 2)}acme` },
    {
      label: 'letters that nearly spell forms',
      make: (n: number) => `${'s a s a x '.repeat(n / 10)}acme`,
    },
    { label: 'many short runs', make: (n: number) => 'A.O. acme '.repeat(n / 10) },
    { label: 'forms in words', make: (n: number) => 'public joint stock acme '.repeat(n / 24) },
  ])(
    'reading what stands beside a name stays linear in it: $label',
    async ({ make }) => {
      await expectLinearTime((text) => wordsBesideForm(prepared(text)), make, 80_000, 250);
    },
    0,
  );
});

describe('holdsEveryWord — a name word for each query word, by exact spelling (issue #99)', () => {
  it.each([
    // Two native words, one romanized spelling: a `mer` for each.
    ['mer mer', ['мэр', 'мер'], 'mer mer', true],
    ['mer mer', ['мэр', 'мер'], 'mer trading', false],
    // An identical query word is one word.
    ['saleh mosfer saleh', undefined, 'saleh mosfer', true],
    // Stoplisted words count: `el` twice.
    ['el el bank', ['эль', 'ель', 'банк'], 'el bank', false],
    ['el el bank', ['эль', 'ель', 'банк'], 'el el bank', true],
    // Spelling only, no similarity.
    ['bespilotnye sistemy', undefined, 'bespilotnyye sistemy', false],
    ['', undefined, 'mer', true],
    ['mer', undefined, '', false],
  ])('%s (words %j) in %s: %s', (query, words, name, expected) => {
    const tokens = tokenize(query);
    expect(holdsEveryWord(scoringQuery(tokens, words), tokenize(name))).toBe(expected);
  });

  it('equals a search of every exact-spelling assignment over 5,000 random token lists', () => {
    const random = seeded(99);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const list = <T>(items: readonly T[]): T[] =>
      Array.from({ length: Math.floor(random() * 6) }, () => pick(items));
    const mismatches: unknown[] = [];
    for (let i = 0; i < 5_000; i++) {
      // Few texts and words, so words share a spelling and a word takes two spellings.
      const tokens = list(['mer', 'el', 'bank', 'ao', 'semyon']);
      const query = scoringQuery(
        tokens,
        tokens.map(() => pick(['мэр', 'мер', 'эль', 'банк', 'ао'])),
      );
      const name = list(['mer', 'el', 'bank', 'ao', 'semyon']);
      const seen = new Set<string>();
      const words = query.filter((q) => !seen.has(q.word) && Boolean(seen.add(q.word)));
      const taken = new Set<number>();
      /** Seats words `i` onward, each on a name word of its own spelled as its first token. */
      const seatsAll = (i: number): boolean => {
        const q = words[i];
        if (q === undefined) return true;
        return name.some((c, j) => {
          if (taken.has(j) || c !== q.text) return false;
          taken.add(j);
          const rest = seatsAll(i + 1);
          taken.delete(j);
          return rest;
        });
      };
      const expected = seatsAll(0);
      if (holdsEveryWord(query, name) !== expected) mismatches.push({ tokens, query, name });
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
  });
});

describe('lengthRatio', () => {
  it('is 1 for equal-length strings and for two empty strings', () => {
    expect(lengthRatio('volkov', 'moros!')).toBe(1); // both 6 chars
    expect(lengthRatio('', '')).toBe(1);
  });

  it('is 0 when one string is empty and the other is not', () => {
    expect(lengthRatio('', 'volkov')).toBe(0);
  });

  it('is the shorter length over the longer, order-independent', () => {
    // "nicolas" (7) vs "nicolas maduroo moros" (21) → 7/21, either way round.
    expect(lengthRatio('nicolas', 'nicolas maduroo moros')).toBeCloseTo(7 / 21, 6);
    expect(lengthRatio('nicolas maduroo moros', 'nicolas')).toBeCloseTo(7 / 21, 6);
  });

  it('drops below the whole-string guard when a short token merely prefixes a long query', () => {
    // The issue #8 shape: Jaro-Winkler inflates this pair to 0.8667, but the length
    // ratio exposes that the candidate is a fragment of the query.
    expect(jaroWinkler('nicolas maduroo moros', 'nicolas')).toBeGreaterThan(0.85);
    expect(lengthRatio('nicolas maduroo moros', 'nicolas')).toBeLessThan(0.5);
  });

  it('stays high for spacing/concatenation variants (near-equal length)', () => {
    // The recall the whole-string arm exists for — the guard must not block these.
    expect(lengthRatio('van den berg', 'vandenberg')).toBeGreaterThan(0.8);
    expect(lengthRatio('vanderbergshipping', 'van der berg shipping')).toBeGreaterThan(0.8);
  });
});

describe('fuzzy stoplist (issue #55)', () => {
  it('lists legal forms, articles, and the bare jurisdiction codes', () => {
    for (const token of ['ltd', 'company', 'jsc', 'общество', 'gmbh', 'sirketi', 'fze', 'pte']) {
      expect(isStoplistToken(token), token).toBe(true);
    }
    for (const token of ['al', 'el', 'de', 'la', 'the', 'of', 'and']) {
      expect(isStoplistToken(token), token).toBe(true);
    }
    for (const token of ['uk', 'usa', 'uae', 'rf'])
      expect(isStoplistToken(token), token).toBe(true);
  });

  it('leaves out country names, one-letter tokens, and person-name particles', () => {
    for (const token of ['iran', 'korea', 'china', 'russia', 'syria', 'air']) {
      expect(isStoplistToken(token), token).toBe(false);
    }
    for (const token of ['s', 'a', 'y', 'e']) expect(isStoplistToken(token), token).toBe(false);
    for (const token of ['bin', 'abu', 'ibn', 'ben', 'van']) {
      expect(isStoplistToken(token), token).toBe(false);
    }
  });

  it('holds only folded single tokens, so a folded query token can equal one', () => {
    expect(FUZZY_STOPLIST.size).toBeGreaterThan(0);
    for (const token of FUZZY_STOPLIST) expect(tokenize(fold(token)), token).toEqual([token]);
  });

  it('splits a query into its distinctive and stoplisted tokens, in query order', () => {
    expect(splitOnStoplist(tokenize(fold('SOVCOMFLOT (UK) LTD')))).toEqual({
      distinctive: ['sovcomflot'],
      stoplisted: ['uk', 'ltd'],
    });
    expect(splitOnStoplist(['rosneft', 'oil', 'company'])).toEqual({
      distinctive: ['rosneft', 'oil'],
      stoplisted: ['company'],
    });
  });

  it('keeps every token distinctive when the query has nothing else', () => {
    expect(splitOnStoplist(['limited', 'liability', 'company'])).toEqual({
      distinctive: ['limited', 'liability', 'company'],
      stoplisted: [],
    });
    expect(splitOnStoplist([])).toEqual({ distinctive: [], stoplisted: [] });
  });
});

describe('legal-form spellings (issue #90)', () => {
  it('keys each form by its canonical spelling, and every form with a spelling in words is on the fuzzy stoplist', () => {
    for (const [canonical, spellings] of LEGAL_FORM_SPELLINGS) {
      expect(spellings[0], canonical).toBe(canonical);
    }
    const inWords = [
      ...['ltd', 'co', 'corp', 'inc', 'llp', 'lp', 'plc', 'ag'],
      ...['llc', 'jsc', 'pjsc', 'ojsc', 'cjsc'],
    ];
    expect([...LEGAL_FORM_SPELLINGS.keys()]).toEqual(expect.arrayContaining(inWords));
    expect(inWords.filter((canonical) => !isStoplistToken(canonical))).toEqual([]);
    // Forms the stoplist never held stay off it: some are words of a name (`as`, `kk`).
    const offStoplist = ['sal', 'as', 'kk', 'zoo', 'cv', 'rl', 'ca', 'ab', 'eu', 'dd', 'sc'];
    expect(offStoplist.filter(isStoplistToken)).toEqual([]);
  });

  it('holds folded spellings, each in exactly one form', () => {
    const forms = new Map<string, string>();
    for (const [canonical, spellings] of LEGAL_FORM_SPELLINGS) {
      for (const spelling of spellings) {
        expect(tokenize(fold(spelling)).join(' '), spelling).toBe(spelling);
        expect(forms.get(spelling), spelling).toBeUndefined();
        forms.set(spelling, canonical);
      }
    }
  });

  it.each([
    ['OOO', 'llc'],
    ['ООО', 'llc'],
    ['Obshchestvo s Ogranichennoi Otvetstvennostyu', 'llc'],
    ['Общество с ограниченной ответственностью', 'llc'],
    ['L.L.C.', 'llc'],
    ['AO', 'jsc'],
    ['АО', 'jsc'],
    ['Aktsionernoe Obshchestvo', 'jsc'],
    ['Акционерное общество', 'jsc'],
    ['PAO', 'pjsc'],
    ['ПАО', 'pjsc'],
    ['Publichnoe Aktsionernoe Obschestvo', 'pjsc'],
    ['Publichnoye Joint-Stock Company', 'pjsc'],
    ['Публичное акционерное общество', 'pjsc'],
    ['OAO', 'ojsc'],
    ['ОАО', 'ojsc'],
    ['Otkrytoye Aktsionernoye Obshchestvo', 'ojsc'],
    ['ZAO', 'cjsc'],
    ['ЗАО', 'cjsc'],
    ['Zakrytoe Aktsionernoe Obshchestvo', 'cjsc'],
    ['Limited', 'ltd'],
    ['Company', 'co'],
    ['Corporation', 'corp'],
    ['Incorporated', 'inc'],
    ['Limited Liability Partnership', 'llp'],
    ['Aktiengesellschaft', 'ag'],
  ])('folds %j to its form %j', (raw, canonical) => {
    expect(legalFormFold(fold(raw))).toEqual([canonical]);
  });

  it('keeps different forms apart: JSC, PJSC, OJSC, CJSC; LLC and Ltd; Company and Corporation', () => {
    const forms = [
      'JSC',
      'Joint Stock Company',
      'PJSC',
      'Public Joint Stock Company',
      'OJSC',
      'Open Joint-Stock Company',
      'CJSC',
      'Closed Joint Stock Company',
      'LLC',
      'Limited Liability Company',
      'Ltd',
      'Limited',
      'Co',
      'Company',
      'Corp',
      'Corporation',
    ].map((raw) => legalFormFold(fold(raw)).join(' '));
    expect(forms).toEqual([
      ...['jsc', 'jsc', 'pjsc', 'pjsc', 'ojsc', 'ojsc', 'cjsc', 'cjsc'],
      ...['llc', 'llc', 'ltd', 'ltd', 'co', 'co', 'corp', 'corp'],
    ]);
  });

  it.each([
    // One form, spelled two ways.
    ['JSC', 'Non-Public Joint Stock Company', 'jsc', 'jsc'],
    ['JSC', 'Непубличное акционерное общество', 'jsc', 'jsc'],
    ['LLC', 'Limited Liability Corporation', 'llc', 'llc'],
    ['LLC', 'Limited Liability', 'llc', 'llc'],
    ['LP', 'Limited Partnership', 'lp', 'lp'],
    ['PLC', 'Public Limited Company', 'plc', 'plc'],
    // Two forms, the longer spelled with a word of the other.
    ['PJSC', 'Non-Public Joint Stock Company', 'pjsc', 'jsc'],
    ['Ltd', 'Limited Liability Corporation', 'ltd', 'llc'],
    ['Ltd', 'Limited Liability', 'ltd', 'llc'],
    ['Ltd', 'Limited Partnership', 'ltd', 'lp'],
    ['Ltd', 'Public Limited Company', 'ltd', 'plc'],
  ])('folds %j and %j to %j and %j, never a word of one form left loose', (a, b, foldA, foldB) => {
    const form = (raw: string) => legalFormFold(fold(raw)).join(' ');
    expect([form(a), form(b)]).toEqual([foldA, foldB]);
  });

  it.each([
    [
      'NON PUBLIC JOINT STOCK  COMPANY  "KALMYK OIL  AND GAS  COMPANY',
      ['jsc', 'kalmyk', 'oil', 'and', 'gas', 'co'],
    ],
    [
      'Non-Public Joint Stock Company “Research and Production Center” Specialized  Devices and Systems',
      [
        'jsc',
        'research',
        'and',
        'production',
        'center',
        'specialized',
        'devices',
        'and',
        'systems',
      ],
    ],
    [
      'НЕПУБЛИЧНОЕ  АКЦИОНЕРНОЕ  ОБЩЕСТВО  "КАЛМЫЦКАЯ  НЕФТЕГАЗОВАЯ  КОМПАНИЯ"',
      ['jsc', 'калмыцкая', 'нефтегазовая', 'компания'],
    ],
    ['Limited Liability Corporation Baltech', ['llc', 'baltech']],
    ['LIMITED LIABILITY CORPORATION GELIOS', ['llc', 'gelios']],
    [
      'Al-Amer for Manufacture of Concrete, Flagstone, Limited Liability',
      ['al', 'amer', 'for', 'manufacture', 'of', 'concrete', 'flagstone', 'llc'],
    ],
    [
      'Beijing Qiji Chuangtan Phase I Venture Capital Center Limited Partnership',
      ['beijing', 'qiji', 'chuangtan', 'phase', 'i', 'venture', 'capital', 'center', 'lp'],
    ],
  ])('folds the published name %j to one form, not a word of another', (raw, expected) => {
    expect(legalFormFold(fold(raw))).toEqual(expected);
  });

  it.each([
    ['limited liability company spectrum', ['llc', 'spectrum']],
    ['sky aviator company limited', ['sky', 'aviator', 'co', 'ltd']],
    [
      'subsidiary bank sberbank of russia public joint stock company',
      ['subsidiary', 'bank', 'sberbank', 'of', 'russia', 'pjsc'],
    ],
    [
      'open joint stock oil and gas company syzran',
      ['open', 'joint', 'stock', 'oil', 'and', 'gas', 'co', 'syzran'],
    ],
    ['joint public stock company nevskoe', ['joint', 'public', 'stock', 'co', 'nevskoe']],
    ['limited liability limited', ['llc', 'ltd']],
    ['limited liability limited partnership', ['llc', 'lp']],
    [
      'public limited company scientific research institute',
      ['plc', 'scientific', 'research', 'institute'],
    ],
    ['edm l l c fz', ['edm', 'llc', 'fz']],
    ['kim l c', ['kim', 'l', 'c']],
    ['ооо ромашка', ['llc', 'ромашка']],
    // ofac_sdn 37481 as published: the preposition is a Latin `c` (U+0063), not `с` (U+0441).
    ['общество c ограниченнои ответственностью гелиос', ['llc', 'гелиос']],
    ['общество с ограниченнои ответственностью гелиос', ['llc', 'гелиос']],
    ['', []],
  ])('folds %j longest spelling first, left to right', (normalized, expected) => {
    expect(legalFormFold(normalized)).toEqual(expected);
  });

  it('widens each legal form of a fold to every spelling, quoted like the literal match', () => {
    expect(buildLegalFormFtsMatch(['stg', 'holdings', 'ltd'])).toBe(
      '"stg" AND "holdings" AND ("ltd" OR "limited" OR "l t d")',
    );
    expect(buildLegalFormFtsMatch(['jsc', 'vtb', 'bank'])).toBe(
      '("jsc" OR "joint stock company" OR "non public joint stock company" OR "ao" OR "aktsionernoe obshchestvo" OR "aktsionernoye obshchestvo" OR "aktsionernoe obschestvo" OR "ао" OR "акционерное общество" OR "непубличное акционерное общество" OR "j s c") AND "vtb" AND "bank"',
    );
  });

  it('quotes each repeated token once, and widens nothing without a legal form', () => {
    expect(buildLegalFormFtsMatch(['ltd', 'acme', 'ltd', 'ltd'])).toBe(
      '("ltd" OR "limited" OR "l t d") AND "acme"',
    );
    expect(buildLegalFormFtsMatch(['ivan', 'volkov'])).toBeNull();
    expect(buildLegalFormFtsMatch([])).toBeNull();
  });

  it.each([
    { label: 'a long digit run', make: (n: number) => '1'.repeat(n), largest: 320_000 },
    {
      label: 'one long line ending in a break',
      make: (n: number) => `${'x'.repeat(n)}\ny`,
      largest: 80_000,
    },
    { label: 'breaks throughout', make: (n: number) => '  \r\n'.repeat(n / 4), largest: 80_000 },
    {
      label: 'a form opener with no closer',
      make: (n: number) => 'limited liability '.repeat(n / 18),
      largest: 80_000,
    },
    {
      label: 'overlapping openers',
      make: (n: number) => 'obshchestvo s ogranichennoi '.repeat(n / 28),
      largest: 80_000,
    },
    {
      label: 'nested openers',
      make: (n: number) => 'public open closed joint stock '.repeat(n / 31),
      largest: 80_000,
    },
    {
      label: 'the longest opener with no closer',
      make: (n: number) => 'non public joint stock '.repeat(n / 23),
      largest: 80_000,
    },
    { label: 'one-letter openers', make: (n: number) => 'l l '.repeat(n / 4), largest: 80_000 },
    {
      label: 'Cyrillic openers',
      make: (n: number) => 'общество с '.repeat(n / 11),
      largest: 80_000,
    },
    {
      label: 'whole spellings',
      make: (n: number) => 'ооо ltd company pao '.repeat(n / 20),
      largest: 80_000,
    },
  ])(
    'bounds the legal-form fold and its match CPU across increasing input sizes: $label',
    ({ make, largest }) => {
      expectBoundedCpuGrowth(
        (input) => buildLegalFormFtsMatch(legalFormFold(input)),
        make,
        largest,
      );
    },
    0,
  );
});

describe('public-company spellings of PLC (issue #101)', () => {
  it.each([
    ['Public Company Limited'],
    ['Public Company Ltd'],
    ['Public Ltd'],
    ['PUBLIC  COMPANY  LTD.'],
  ])('folds %j to plc', (raw) => {
    expect(legalFormFold(fold(raw))).toEqual(['plc']);
  });

  it.each([
    ['Public Limited Company', ['plc']],
    ['Public Joint Stock Company', ['pjsc']],
    ['Non-Public Joint Stock Company', ['jsc']],
    // A longer form opening at `public` wins over a public-company spelling.
    ['Public Joint Stock Company Limited', ['pjsc', 'ltd']],
    // ofac_sdn 36063 as published: a bare `public company` is none of the three.
    ['Amur Shipbuilding Plant Public Company', ['amur', 'shipbuilding', 'plant', 'public', 'co']],
    ['Public Limited', ['public', 'ltd']],
  ])('keeps %j folded as %j (characterization)', (raw, expected) => {
    expect(legalFormFold(fold(raw))).toEqual(expected);
  });

  it.each([
    ['MERITWISE GROUP PUBLIC LTD', ['meritwise', 'group', 'plc']],
    [
      'Myanmar  Economic  Holdings  Public  Company  Ltd',
      ['myanmar', 'economic', 'holdings', 'plc'],
    ],
    ['Myanma Economic Holdings Public Company Limited', ['myanma', 'economic', 'holdings', 'plc']],
    // Read longest first, the spelling takes `limited` away from `limited liability company`.
    ['Public Company Limited Liability Company', ['plc', 'liability', 'co']],
  ])('folds the name %j longest spelling first to %j', (raw, expected) => {
    expect(legalFormFold(fold(raw))).toEqual(expected);
  });

  it.each([
    // No public-company spelling: one reading, the fold.
    ['evraz plc', [['evraz', 'plc']]],
    // `Ltd` never reads inside `Public Limited Company`.
    [
      'public limited company scientific research institute',
      [['plc', 'scientific', 'research', 'institute']],
    ],
    ['myanmar economic holdings limited', [['myanmar', 'economic', 'holdings', 'ltd']]],
    ['public joint stock company limited', [['pjsc', 'ltd']]],
    ['', [[]]],
    // One spelling: `plc`, then word by word.
    [
      'meritwise group public ltd',
      [
        ['meritwise', 'group', 'plc'],
        ['meritwise', 'group', 'public', 'ltd'],
      ],
    ],
    [
      'myanma economic holdings public company limited',
      [
        ['myanma', 'economic', 'holdings', 'plc'],
        ['myanma', 'economic', 'holdings', 'public', 'co', 'ltd'],
      ],
    ],
    // Two spellings in one name: each reading reads both the same way.
    [
      'public ltd holdings public company limited',
      [
        ['plc', 'holdings', 'plc'],
        ['public', 'ltd', 'holdings', 'public', 'co', 'ltd'],
      ],
    ],
    // Word by word, the words regroup into a longer form of their own.
    [
      'public company limited liability company',
      [
        ['plc', 'liability', 'co'],
        ['public', 'co', 'llc'],
      ],
    ],
    // A longer form beside a public-company spelling keeps its reading in both.
    [
      'public joint stock company public ltd',
      [
        ['pjsc', 'plc'],
        ['pjsc', 'public', 'ltd'],
      ],
    ],
  ])('reads the stored name %j as %j', (normalized, expected) => {
    expect(legalFormReadings(normalized)).toEqual(expected);
  });

  it('widens plc to every spelling of it, the public-company ones among them', () => {
    expect(buildLegalFormFtsMatch(legalFormFold('evraz public ltd'))).toBe(
      '"evraz" AND ("plc" OR "public limited company" OR "public company limited" OR "public company ltd" OR "public ltd" OR "p l c")',
    );
  });

  it.each([
    { label: 'a long digit run', make: (n: number) => '1'.repeat(n), largest: 320_000 },
    {
      label: 'one long line ending in a break',
      make: (n: number) => `${'§1 x'.repeat(n / 4)}\ny`,
      largest: 80_000,
    },
    { label: 'breaks throughout', make: (n: number) => '  \r\n'.repeat(n / 4), largest: 80_000 },
    {
      label: 'a public-company opener with no closer',
      make: (n: number) => 'public company '.repeat(n / 15),
      largest: 80_000,
    },
    {
      label: 'public-company spellings throughout',
      make: (n: number) => 'public ltd '.repeat(n / 11),
      largest: 80_000,
    },
    {
      label: 'spellings that regroup word by word',
      make: (n: number) => 'public company limited liability '.repeat(n / 33),
      largest: 80_000,
    },
  ])(
    'reading a name’s legal forms stays linear in its length: $label',
    async ({ make, largest }) => {
      await expectLinearTime((text) => legalFormReadings(fold(text)), make, largest, 250);
    },
    0,
  );
});

describe('legal forms spelled letter by letter (issue #111)', () => {
  /** Every form the table reads joined and letter by letter, by the script it is written in. */
  const LATIN =
    'ltd plc pjsc jsc ojsc cjsc ag llp lp sa cv as rl sas srl ca sal sro bv doo sarl spr sc ev sapi kk sl sac dd scs sca fze eu nv eirl asbl ysc ab psc bsc vzw ohg spa gmbh wll sasu srls saca pjs pr ac ek ua'.split(
      ' ',
    );
  const ARABIC = 'شذمم ذمم ممح مدمس شمح شمل شمم شمخ شمي'.split(' ');
  const dotted = (form: string) => `${[...form.toUpperCase()].join('.')}.`;
  const spaced = (form: string) => [...form].join(' ');

  it.each([...LATIN, ...ARABIC])('reads %s dotted, spaced, and joined as one form', (form) => {
    for (const spelling of [form, dotted(form), spaced(form)]) {
      expect(legalFormFold(fold(`Acme ${spelling}`)), spelling).toEqual(['acme', form]);
    }
  });

  it.each([
    ['Sp. z o.o.'],
    ['sp. z o. o.'],
    ['Sp z OO'],
    ['SP ZOO'],
    ['Spzoo'],
    ['z o.o.'],
    ['z oo'],
    ['Z.O.O.'],
  ])('reads the Polish form %j as zoo', (spelling) => {
    expect(legalFormFold(fold(`Lake Forest ${spelling}`))).toEqual(['lake', 'forest', 'zoo']);
  });

  it('reads the Hebrew form with and without its quote mark as one', () => {
    expect(legalFormFold(fold('ליבי בע"מ'))).toEqual(['ליבי', 'בעמ']);
    expect(legalFormFold(fold('ליבי בעמ'))).toEqual(['ליבי', 'בעמ']);
  });

  it('takes the longest form a run of letters opens with', () => {
    const forms = ['S.A.', 'S.A.L.', 'S.A.R.L.', 'S.A.S.', 'S.A.S.U.', 'S.A.C.A.', 'S.R.L.S.'];
    expect(forms.map((raw) => legalFormFold(fold(raw)).join(' '))).toEqual([
      ...['sa', 'sal', 'sarl', 'sas', 'sasu', 'saca', 'srls'],
    ]);
    expect(legalFormFold(fold('S.A.S. E.U.'))).toEqual(['sas', 'eu']);
    expect(legalFormFold(fold('REEF ADMINISTRACION AVANZADA, S. DE R.L. DE C.V.'))).toEqual([
      ...['reef', 'administracion', 'avanzada', 's', 'de', 'rl', 'de', 'cv'],
    ]);
  });

  it.each([
    // The form, then its letters one by one: they are often a person's initials.
    [
      'trust insurance s a l',
      [
        ['trust', 'insurance', 'sal'],
        ['trust', 'insurance', 's', 'a', 'l'],
      ],
    ],
    [
      'jsc a s yakovlev design bureau',
      [
        ['jsc', 'as', 'yakovlev', 'design', 'bureau'],
        ['jsc', 'a', 's', 'yakovlev', 'design', 'bureau'],
      ],
    ],
    [
      'lake forest sp z oo',
      [
        ['lake', 'forest', 'zoo'],
        ['lake', 'forest', 'sp', 'z', 'oo'],
      ],
    ],
    // Joined, or `l l c`: one reading.
    ['trust insurance sal', [['trust', 'insurance', 'sal']]],
    ['edm l l c fz', [['edm', 'llc', 'fz']]],
    // Beside a public-company spelling of PLC, each is read both ways on its own.
    [
      'a s yakovlev public ltd',
      [
        ['as', 'yakovlev', 'plc'],
        ['as', 'yakovlev', 'public', 'ltd'],
        ['a', 's', 'yakovlev', 'plc'],
        ['a', 's', 'yakovlev', 'public', 'ltd'],
      ],
    ],
  ])('reads %j as %j', (normalized, expected) => {
    const readings = legalFormReadings(normalized);
    expect(readings).toHaveLength(expected.length);
    expect(readings).toEqual(expect.arrayContaining(expected));
    // The first is the fold, every form taken.
    expect(readings[0]).toEqual(expected[0]);
  });

  it('reads the letters of a person’s name as initials, never as a form', () => {
    expect(legalFormReadings('hassan s a', 'initials')).toEqual([['hassan', 's', 'a']]);
    // Joined forms, `l l c`, and the PLC spellings read as they do for any name.
    expect(legalFormReadings('a s hassan public ltd l l c', 'initials')).toEqual([
      ['a', 's', 'hassan', 'plc', 'llc'],
      ['a', 's', 'hassan', 'public', 'ltd', 'llc'],
    ]);
  });

  it.each([
    // The letters of a stoplisted form go, as the joined form does.
    ['european technical trading b v', ['european', 'technical', 'trading']],
    ['european technical trading bv', ['european', 'technical', 'trading']],
    ['edm l l c fz', ['edm']],
    // `sal`, `cv`, and `zoo` are off the stoplist, so theirs stay, as the joined forms do.
    ['trust insurance s a l', ['trust', 'insurance', 's', 'a', 'l']],
    ['lake forest sp z o o', ['lake', 'forest', 'sp', 'z', 'o']],
    // A letter outside the form, and letters that spell none.
    ['b yakovlev b v', ['b', 'yakovlev']],
    ['v v putin', ['v', 'putin']],
    // Forms and codes the stoplist holds that no table spells by letters.
    ['a o zvezdochka', ['zvezdochka']],
    ['zvezdochka o o o', ['zvezdochka']],
    ['zvezdochka u k limited', ['zvezdochka']],
    ['а о звездочка', ['звездочка']],
    // `de` and `des` are words of the stoplist too, but no form.
    ['d e zvezdochka', ['d', 'e', 'zvezdochka']],
    ['d e s international', ['d', 'e', 's', 'international']],
    // Two letters of the three.
    ['a o k zvezdochka', ['a', 'o', 'k', 'zvezdochka']],
    // A stoplisted form in words goes whole, as its short form does.
    ['rosneft public joint stock company', ['rosneft']],
    ['open joint stock company rosneft', ['rosneft']],
    ['acme public company limited', ['acme']],
    ['публичное акционерное общество роснефть', ['роснефть']],
    ['a o acme public joint stock company', ['acme']],
    ['bank public joint stock company', ['bank']],
    // `cv` and `zoo` are off the stoplist, and `public` outside a form is a word.
    ['rosneft sa de cv', ['rosneft', 'cv']],
    ['lake forest sp zoo', ['lake', 'forest', 'sp', 'zoo']],
    ['public power company', ['public', 'power']],
    // Nothing else to match on: never the article alone.
    ['public joint stock company', ['public']],
    ['the limited liability company', ['the', 'limited', 'liability', 'company']],
    // Nothing else to match on: the letters are the query.
    ['b v', ['b', 'v']],
    ['s a ltd', ['s', 'a']],
    ['a o company', ['a', 'o']],
  ])('a completion needs a name word for these words of %j: %j', (normalized, expected) => {
    const words = completionWords(scoringQuery(tokenize(normalized)));
    expect(words.map((word) => word.text)).toEqual(expected);
  });

  it.each([
    // A ship's prefix, a form off the stoplist, and one form after another.
    ['s s megion', ['megion']],
    ['т х мегион', ['мегион']],
    ['trust insurance s a l', ['trust', 'insurance']],
    ['orlanda s a de c v', ['orlanda']],
    ['acme s a s e u', ['acme']],
    // Letters that may be the name or an article, a lone letter, and nothing else to match on.
    ['m s d group', ['m', 's', 'd', 'group']],
    ['d e s international', ['d', 'e', 's', 'international']],
    ['v megion', ['v', 'megion']],
    ['s s', ['s']],
    // A form off the stoplist joined or in words goes too, one after another as well.
    ['trust insurance sal', ['trust', 'insurance']],
    ['lake forest sp zoo', ['lake', 'forest']],
    ['rosneft sa de cv', ['rosneft']],
    ['milandr ek ooo', ['milandr']],
    // `s c` inside a longer run of letters is no form, and two forms alone are the name.
    ['m s c group', ['m', 's', 'c', 'group']],
    ['ohg sal', ['ohg', 'sal']],
  ])(
    'a completion of a company’s or a vessel’s name needs these words of %j: %j',
    (normalized, expected) => {
      const words = completionWords(scoringQuery(tokenize(normalized)), 'form');
      expect(words.map((word) => word.text)).toEqual(expected);
    },
  );

  it.each([
    { label: 'letters of nested forms', make: (n: number) => 's a s '.repeat(n / 6) },
    { label: 'a letter run with no form', make: (n: number) => 's s '.repeat(n / 4) },
    { label: 'overlapping openers', make: (n: number) => 'sp z o '.repeat(n / 7) },
    { label: 'dotted forms on many lines', make: (n: number) => 'S.A.\r\n'.repeat(n / 6) },
    { label: 'one run beside a word', make: (n: number) => `acme${' o'.repeat(n / 2)}` },
  ])(
    'reading letters as forms and initials stays linear in the name: $label',
    async ({ make }) => {
      await expectLinearTime((text) => legalFormReadings(fold(text)), make, 80_000, 250);
      await expectLinearTime(
        (text) => completionWords(scoringQuery(tokenize(fold(text)))),
        make,
        80_000,
        250,
      );
    },
    0,
  );
});

describe('similarity over supplementary-plane letters', () => {
  /*
   * Map each lowercase ASCII letter onto its own CJK Extension B code point
   * (U+20000 + index). The image of a string has the same code-point structure
   * as the original, so every similarity measure must score the pair the same.
   * All 26 images share one high surrogate (U+D840), which is exactly what a
   * code-unit measure mistakes for matching characters.
   */
  const astral = (s: string): string =>
    [...s]
      .map((c) => (c === ' ' ? c : String.fromCodePoint(0x20000 + c.charCodeAt(0) - 97)))
      .join('');

  const PAIRS: [string, string][] = [
    ['abcdef', 'abcxyz'],
    ['abd', 'abc'],
    ['martha', 'marhta'],
    ['volkov', 'volkow'],
    ['katarina', 'katerina'],
    ['abc', 'xyz'],
    ['nicolas maduroo moros', 'nicolas'],
    ['van den berg', 'vandenberg'],
    ['dixon', 'dicksonx'],
  ];

  it.each(PAIRS)('scores %s / %s the same in either plane', (a, b) => {
    expect(jaro(astral(a), astral(b))).toBe(jaro(a, b));
    expect(jaroWinkler(astral(a), astral(b))).toBe(jaroWinkler(a, b));
    expect(lengthRatio(astral(a), astral(b))).toBe(lengthRatio(a, b));
    const [qa, qb] = [tokenize(a), tokenize(b)];
    const [xa, xb] = [tokenize(astral(a)), tokenize(astral(b))];
    expect(bestTokenScore(xa, xb)).toBe(bestTokenScore(qa, qb));
    expect(tokenCoverage(xa, xb, 0.85)).toBe(tokenCoverage(qa, qb, 0.85));
  });

  it('counts a supplementary-plane letter as one character beside BMP letters', () => {
    expect(jaroWinkler('ab𠀀', 'ab𠀁')).toBe(jaroWinkler('abc', 'abd'));
    expect(lengthRatio('𠀀𠀁', 'abcd')).toBe(0.5);
  });
});

describe('doubleMetaphone', () => {
  it('produces matching keys for transliteration-class variants', () => {
    // Mohammed / Muhammad and Geoff / Jeff encode to the same primary key,
    // which is how the phonetic fallback catches a romanization the strict and
    // Jaro-Winkler paths would miss.
    expect(doubleMetaphone('mohammed')).toBe(doubleMetaphone('muhammad'));
    expect(doubleMetaphone('geoff')).toBe(doubleMetaphone('jeff'));
    expect(doubleMetaphone('katarina')).toBe(doubleMetaphone('katerina'));
  });

  it('produces a key per word', () => {
    const key = doubleMetaphone('ivan volkov');
    expect(key.split(' ')).toHaveLength(2);
  });

  it('returns empty string for empty input', () => {
    expect(doubleMetaphone('')).toBe('');
  });

  it('keys only all-Latin tokens, so homoglyph residue never yields a blocking key', () => {
    // `валерiівна` carries one Latin `i`; keying it would emit the key `A`, the
    // most common key in the index.
    expect(doubleMetaphone(fold('Валерiївна'))).toBe('');
    expect(doubleMetaphone(fold('Ольга Валерiївна Ivanova'))).toBe(doubleMetaphone('ivanova'));
    expect(doubleMetaphone(fold('Лукашенко'))).toBe('');
    expect(doubleMetaphone(fold('王 国英'))).toBe('');
  });

  it('keys Latin tokens that keep a letter with no decomposition', () => {
    expect(doubleMetaphone(fold('Łukasz'))).toBe('AKS');
    expect(doubleMetaphone(fold('Straße'))).toBe('STRS');
  });

  /**
   * Philips' rule for an inner `GN`: primary `N`, unless the word reads as
   * Slavo-Germanic (it holds `W`, `K`, `CZ`, or `WITZ`), where it stays `KN`.
   * `magnus` holds none of those letters and takes `N`.
   */
  it.each([
    ['wagner', 'AKNR'],
    ['magnitsky', 'MKNTSK'],
    ['sygnowski', 'SKNSK'],
    ['magnus', 'MNS'],
  ])('keys the inner GN of %s by whether the word is Slavo-Germanic: %s', (word, key) => {
    expect(doubleMetaphone(word)).toBe(key);
  });
});
