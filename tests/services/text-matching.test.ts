/**
 * @fileoverview Unit tests for the pure text-matching primitives: folding,
 * tokenization, FTS match building, Jaro-Winkler, and Double-Metaphone. These
 * are the source of the real signal the matching engine surfaces.
 * @module tests/services/text-matching.test
 */

import { describe, expect, it } from 'vitest';
import {
  buildFtsMatch,
  codePoints,
  comparisonForms,
  deletionSignatures,
  doubleMetaphone,
  fold,
  foldedTokens,
  hasOtherScriptLetter,
  isWithinOneEdit,
  jaro,
  jaroWinkler,
  lengthRatio,
  tokenize,
} from '@/services/screening/text-matching.js';
import { expectLinearTime } from './_linear-time.js';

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
    ['Мэр Мер', ['мэр', 'мер'], ['mer', 'mer']],
    // One native word twice (`ё` folds to `е`), two romanized spellings.
    ['Семён Семен', ['семен', 'семен'], ['semyon', 'semen']],
    // A word of `ъ` and `ь` alone romanizes to nothing; a word holding one keeps its place.
    ['Альфа Ъ', ['альфа', 'ъ'], ['alfa', '']],
    ['Объект Ъь — Мир', ['объект', 'ъь', 'мир'], ['obekt', '', 'mir']],
    ['АО Almaz', ['ао', 'almaz'], ['ao', 'almaz']],
    ['Rosneft', ['rosneft'], ['rosneft']],
    // `ꚜ` folds to `ъ` but romanizes as itself, so the two do not align: no word has a romanization.
    ['Мир ꚜ', ['мир', 'ъ'], ['мир', 'ъ']],
  ])('romanizes each word of %s in its place', (raw, text, latin) => {
    const tokens = foldedTokens(raw);
    expect(tokens.map((token) => token.text)).toEqual(text);
    expect(tokens.map((token) => token.latin)).toEqual(latin);
  });

  it.each([
    // Whitespace-free hyphen, dash, period, and apostrophe joins set joinedBefore on the following token (#185).
    ['RT-GUARD', [false, true]],
    ['RT–GUARD', [false, true]],
    ['RT—GUARD', [false, true]],
    ['RT‐GUARD', [false, true]],
    ['RT‑GUARD', [false, true]],
    ['BI.ZONE', [false, true]],
    ['BI．ZONE', [false, true]],
    ["SHA'BI", [false, true]],
    ['Wa’ad', [false, true]],
    ['Saʼad', [false, true]],
    ['Al-jamāʻah', [false, true, true]],
    ['M.V.Frunze', [false, true, true]],
    ['SAN.TİC.A.Ş.', [false, true, true, true]],
    ['RT-Techpriemka Rt.', [false, true, false]],
    ['NOVE-AD-HOLDING AD', [false, true, true, false]],
    ['НОВЕ-АД-ХОЛДИНГ - АД', [false, true, true, false]],
    // Whitespace, slash, comma, ampersand, and bracket separators do not join.
    ['M/V Acme', [false, false, false]],
    ['M.V. Acme', [false, true, false]],
    ['Co.,Ltd.', [false, false]],
    ['Acme,AD', [false, false]],
    ['S&C Trade', [false, false, false]],
    ['Acme (RT)', [false, false]],
    ['Acme(RT)', [false, false]],
    ['Tupolev, a. s.', [false, false, false]],
    ['---RT-GUARD---', [false, true]],
  ])('tracks whitespace-free separator joins for %j (#185)', (raw, expected) => {
    const tokens = foldedTokens(raw);
    expect(tokens.map((token) => token.joinedBefore)).toEqual(expected);
  });

  it('preserves spacing flags on adjacent letters alongside join tracking', () => {
    expect(
      foldedTokens('I B.V.').map(({ text, afterAmpersand, afterSpace, alone }) => ({
        text,
        afterAmpersand,
        afterSpace,
        alone,
      })),
    ).toEqual([
      { text: 'i', afterAmpersand: false, afterSpace: true, alone: true },
      { text: 'b', afterAmpersand: false, afterSpace: true, alone: false },
      { text: 'v', afterAmpersand: false, afterSpace: false, alone: false },
    ]);
    expect(
      foldedTokens('S & A').map(({ text, afterAmpersand, afterSpace, alone }) => ({
        text,
        afterAmpersand,
        afterSpace,
        alone,
      })),
    ).toEqual([
      { text: 's', afterAmpersand: false, afterSpace: true, alone: true },
      { text: 'a', afterAmpersand: true, afterSpace: true, alone: true },
    ]);
    expect(
      foldedTokens('a. s.').map(({ text, afterAmpersand, afterSpace, alone }) => ({
        text,
        afterAmpersand,
        afterSpace,
        alone,
      })),
    ).toEqual([
      { text: 'a', afterAmpersand: false, afterSpace: true, alone: true },
      { text: 's', afterAmpersand: false, afterSpace: true, alone: true },
    ]);
  });

  const foldedTokensLinearCases: [label: string, make: (n: number) => string][] = [
    ['repeated hyphens', (n) => `${'rt-'.repeat(Math.ceil(n / 3))}x`],
    ['repeated periods', (n) => `${'a.'.repeat(Math.ceil(n / 2))}x`],
    ['repeated apostrophes', (n) => `${"a'".repeat(Math.ceil(n / 2))}x`],
    ['long hyphen run', (n) => `a${'-'.repeat(n)}b`],
    ['line ending in newline', (n) => `${'§1 x'.repeat(Math.ceil(n / 4))}\ny`],
    ['repeated CRLF breaks', (n) => '  \r\n'.repeat(Math.ceil(n / 4))],
    ['non-ASCII combining marks with hyphens', (n) => `${'a\u0301-'.repeat(Math.ceil(n / 3))}b`],
  ];

  it.each(foldedTokensLinearCases)(
    'foldedTokens stays linear in input length on %s (#185)',
    async (_label, make) => {
      await expectLinearTime((text) => foldedTokens(text), make, 80_000, 250);
    },
    0,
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
  });

  it('counts a supplementary-plane letter as one character beside BMP letters', () => {
    expect(jaroWinkler('ab𠀀', 'ab𠀁')).toBe(jaroWinkler('abc', 'abd'));
    expect(lengthRatio('𠀀𠀁', 'abcd')).toBe(0.5);
  });
});

describe('isWithinOneEdit (issue #163)', () => {
  it.each([
    // Identical and empty
    ['', '', true],
    ['a', 'a', true],
    ['huawei', 'huawei', true],
    // Single substitution (start, middle, end)
    ['huavei', 'huawei', true],
    ['gasprom', 'gazprom', true],
    ['sepeh', 'sepah', true],
    ['lukeil', 'lukoil', true],
    ['maersc', 'maersk', true],
    ['xepeh', 'sepah', false],
    ['xepeh', 'sepeh', true],
    ['гаспром', 'газпром', true],
    // Single insertion / deletion (start, middle, end)
    ['', 'a', true],
    ['a', '', true],
    ['abcde', 'abcd', true],
    ['abcd', 'abcde', true],
    ['xabcd', 'abcd', true],
    ['abcd', 'xabcd', true],
    ['abxcd', 'abcd', true],
    ['kalashnikv', 'kalashnikov', true],
    // Length diff > 1
    ['', 'ab', false],
    ['abc', 'abcde', false],
    ['nest', 'nestle', false],
    // Transpositions are edit distance 2 (NOT Damerau-Levenshtein)
    ['ab', 'ba', false],
    ['idmon', 'dimon', false],
    ['gazprmo', 'gazprom', false],
    // Other edit-distance-2 pairs
    ['idmon', 'imone', false],
    ['axbxd', 'abcde', false],
    ['xbcdz', 'abcd', false],
    ['abxdz', 'abcd', false],
  ])('isWithinOneEdit(%j, %j) === %s', (a, b, expected) => {
    expect(isWithinOneEdit(codePoints(a), codePoints(b))).toBe(expected);
    expect(isWithinOneEdit(codePoints(b), codePoints(a))).toBe(expected);
  });

  it('counts supplementary-plane code points individually (not UTF-16 surrogates)', () => {
    // 5 astral code points differing at one code point vs two code points.
    expect(
      isWithinOneEdit(
        codePoints('\u{20000}\u{20001}\u{20002}\u{20003}\u{20004}'),
        codePoints('\u{20000}\u{20001}\u{20002}\u{20005}\u{20004}'),
      ),
    ).toBe(true);
    expect(
      isWithinOneEdit(
        codePoints('\u{20000}\u{20001}\u{20002}\u{20003}\u{20004}'),
        codePoints('\u{20000}\u{20002}\u{20001}\u{20003}\u{20004}'),
      ),
    ).toBe(false);
    // Mixed BMP string vs astral CodePoints array.
    expect(isWithinOneEdit(codePoints('abcde'), codePoints('abcd\u{20000}'))).toBe(true);
    expect(isWithinOneEdit(codePoints('abcd'), codePoints('abcd\u{20000}'))).toBe(true);
    expect(isWithinOneEdit(codePoints('abc'), codePoints('abcd\u{20000}'))).toBe(false);
  });

  const linearCases: [
    label: string,
    run: (text: string) => boolean,
    build: (n: number) => string,
  ][] = [
    [
      'matching prefix with diff at end',
      (text) => isWithinOneEdit(text, `${text.slice(0, -1)}z`),
      (n) => 'a'.repeat(n),
    ],
    [
      'diff at start with identical tail',
      (text) => isWithinOneEdit(text, `z${text.slice(1)}`),
      (n) => 'a'.repeat(n),
    ],
    [
      'length diff 1 with mismatch in middle',
      (text) => {
        const mid = Math.floor(text.length / 2);
        return isWithinOneEdit(text, `${text.slice(0, mid)}z${text.slice(mid)}`);
      },
      (n) => 'a'.repeat(n),
    ],
    [
      'supplementary-plane code points',
      (text) => {
        const cp = codePoints(text);
        const alt = Array.isArray(cp) ? [...cp.slice(0, -1), '\u{20001}'] : cp;
        return isWithinOneEdit(cp, alt);
      },
      (n) => '\u{20000}'.repeat(n),
    ],
    [
      'long line ending in newline',
      (text) => isWithinOneEdit(text, `${text.slice(0, -1)}z`),
      (n) => `${'§1 x'.repeat(Math.ceil(n / 4))}\ny`,
    ],
    [
      'repeated CRLF breaks',
      (text) => isWithinOneEdit(text, `${text.slice(0, -1)}z`),
      (n) => '  \r\n'.repeat(Math.ceil(n / 4)),
    ],
  ];

  it.each(linearCases)(
    'runs in linear time on %s',
    async (_label, run, build) => {
      await expectLinearTime(run, build, 80_000, 50);
    },
    0,
  );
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
