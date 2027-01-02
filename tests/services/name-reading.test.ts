/**
 * @fileoverview Unit tests for reading a name into its own words, its letters,
 * and the legal forms and articles beside them.
 * @module tests/services/name-reading.test
 */

import { describe, expect, it } from 'vitest';
import {
  COMPOUND_FORMS,
  FORM_SPELLINGS,
  NOT_LEGAL_FORMS,
  PLAIN_FORMS,
  SHORT_FORMS,
} from '@/services/screening/legal-forms.js';
import {
  buildPartsFtsMatch,
  holdsEveryPart,
  letterPhrases,
  type NameOwner,
  partTexts,
  readName,
  romanizedFtsMatch,
  spellingsWithoutLegalForm,
} from '@/services/screening/name-reading.js';
import { fold } from '@/services/screening/text-matching.js';
import { expectLinearTime } from './_linear-time.js';

/** Each part as `kind:text`, a word bare. */
const read = (raw: string, owner: NameOwner = 'entity'): string =>
  readName(raw, owner)
    .parts.map(({ kind, text }) => (kind === 'word' ? text : `${kind}:${text}`))
    .join(' ');
const own = (raw: string, owner: NameOwner = 'entity') =>
  readName(raw, owner).own.map(({ text }) => text);

describe('a legal form is one part in every spelling', () => {
  it.each([
    [
      'Acme',
      'form:pjsc',
      [
        'PJSC',
        'P.J.S.C.',
        'P J S C',
        'Public Joint Stock Company',
        'ПАО',
        'Publichnoye Aktsionernoe Obschestvo',
        'Publichnoye Aktsionernoye Obschestvo',
      ],
    ],
    [
      'Acme',
      'form:ojsc',
      [
        'OJSC',
        'Open Joint Stock Company',
        'Открытое акционерное общество',
        'Otkrytoye Aktsionernoe Obschestvo',
        'Otkrytoye Aktsionernoye Obschestvo',
      ],
    ],
    [
      'Acme',
      'form:cjsc',
      [
        'CJSC',
        'Z.A.O.',
        'Закрытое акционерное общество',
        'Zakrytoye Aktsionernoe Obschestvo',
        'Zakrytoye Aktsionernoye Obschestvo',
      ],
    ],
    ['Acme', 'form:тоо', ['ТОО', 'Т.О.О.', 'Товарищество с ограниченной ответственностью']],
    [
      'Acme',
      'form:jsc',
      ['JSC', 'A.O.', 'Joint-Stock Company', 'Акционерное общество', 'Aktsionernoye Obschestvo'],
    ],
    [
      'Acme',
      'form:llc',
      [
        ...['LLC', 'L.L.C.', 'OOO', 'O.O.O.', 'Limited Liability Company', 'ООО'],
        ...[
          'Obshchestvo s Ogranichennoi Otvetstvennostyu',
          'Obshchestvo Ogranichennoy Otvetstvennostyu',
          'Obshchestvo s Ogranichennoi Otvetstvennostiu',
          'Obshchestvo s Ogranichennoy Otvetstvennostiu',
          "Obshchestvo s Ogranichennoy Otvetstvennost'yu",
          'Obshchestvo s Ogranichennoi Otvetstvennostiyu',
          'Obschestvo Ogranichennoi Otvetstvennostyu',
        ],
        ...['Общество с ограниченной ответственностью', 'Общество c ограниченной ответственностью'],
      ],
    ],
    [
      'Acme',
      'form:fgup',
      [
        'FGUP',
        'FSUE',
        'ФГУП',
        'Federal State Unitary Enterprise',
        'Федеральное государственное унитарное предприятие',
      ],
    ],
    [
      'Acme',
      'form:gup',
      ['GUP', 'ГУП', 'State Unitary Enterprise', 'Государственное унитарное предприятие'],
    ],
    [
      'Acme',
      'form:fgbu',
      [
        'FGBU',
        'ФГБУ',
        'Federal State Budgetary Institution',
        'Federal State Budgetary Scientific Institution',
        'Federal State Budgetary Educational Institution',
        'Federal State Budgetary Enterprise',
        'Федеральное государственное бюджетное учреждение',
        'Федеральное государственное бюджетное научное учреждение',
        'Федеральное государственное бюджетное образовательное учреждение',
      ],
    ],
    [
      'Acme',
      'form:ano',
      [
        'ANO',
        'АНО',
        'Autonomous Non-Commercial Organization',
        'Autonomous Noncommercial Organization',
        'Autonomous Non-Commercial Organisation',
        'Автономная некоммерческая организация',
      ],
    ],
    [
      'Acme',
      'form:nko',
      [
        'NKO',
        'НКО',
        'Non-Commercial Organization',
        'Noncommercial Organization',
        'Non-Commercial Organisation',
        'Некоммерческая организация',
      ],
    ],
    ['Acme', 'form:ood', ['OOD', 'ООД', 'Дружество с ограничена отговорност']],
    ['Acme', 'form:eood', ['EOOD', 'ЕООД', 'Еднолично дружество с ограничена отговорност']],
    ['Acme', 'form:tov', ['TOV', 'ТОВ', 'Товариство з обмеженою відповідальністю']],
    ['Acme', 'form:ohg', ['OHG', 'Offene Handelsgesellschaft']],
    ['Acme', 'form:ev', ['e.V.', 'Eingetragener Verein']],
    ['Acme', 'form:cv', ['CV', 'C.V.', 'Capital Variable']],
    ['Acme', 'form:kk', ['KK', 'K.K.', 'Kabushiki Kaisha']],
    ['Acme', 'form:sca', ['SCA', 'Société en Commandite par Actions']],
    ['Acme', 'form:scs', ['SCS', 'Société en Commandite Simple']],
    ['Acme', 'form:asbl', ['ASBL', 'Association sans But Lucratif']],
    ['Acme', 'form:vzw', ['VZW', 'Vereniging zonder Winstoogmerk']],
    ['Acme', 'form:bvba', ['BVBA', 'Besloten Vennootschap met Beperkte Aansprakelijkheid']],
    ['Acme', 'form:sprl', ['SPRL', 'Société Privée à Responsabilité Limitée']],
    ['Acme', 'form:sapi', ['SAPI', 'Sociedad Anónima Promotora de Inversión']],
    ['Acme', 'form:bsc', ['BSC', 'Bahraini Shareholding Company']],
    ['Acme', 'form:gmbh', ['GmbH', 'G.m.b.H.', 'Gesellschaft mit beschränkter Haftung']],
    ['Acme', 'form:sa', ['SA', 'S.A.', 'S/A', 'Sociedad Anónima', 'Société Anonyme']],
    ['Acme', 'form:srl', ['SRL', 'S.r.l.', 'S. de R.L.', 'Sociedad de Responsabilidad Limitada']],
    ['Acme', 'form:spa', ['SpA', 'S.p.A.', 'Società per Azioni']],
    ['Acme', 'form:bv', ['BV', 'B. V.', 'Besloten Vennootschap']],
    ['Acme', 'form:pt', ['PT', 'P.T.', 'Perseroan Terbatas']],
    ['Acme', 'form:as', ['A.Ş.', 'a. s.', 'Anonim Şirketi', 'Akciová společnost']],
    ['Acme', 'form:zoo', ['Sp. z o.o.', 'Sp. z o. o.', 'spółka z ograniczoną odpowiedzialnością']],
    ['Acme', 'form:sdn form:bhd', ['Sdn. Bhd.', 'Sendirian Berhad']],
    ['Acme', 'form:בעמ', ['בע"מ', 'בעמ']],
    ['Acme', 'form:شذمم', ['ش.ذ.م.م', 'ش ذ م م']],
  ])('%s with %s', (name, form, spellings) => {
    for (const spelling of spellings)
      expect(read(`${name} ${spelling}`), spelling).toBe(`acme ${form}`);
  });

  it.each([
    // Longest first: a longer form never leaves a shorter one behind.
    ['Acme Limited Liability Partnership', 'acme form:llp'],
    ['Acme Public Limited Company', 'acme form:plc'],
    ['Acme SA de CV', 'acme form:sa particle:de form:cv'],
    ['Acme Sociedad Anónima de Capital Variable', 'acme form:sa particle:de form:cv'],
    ['Acme Trading Co., Ltd.', 'acme trading form:co form:ltd'],
    // `private` and `public` are words of a name but in a form.
    ['Private Military Company Wagner', 'private military form:co wagner'],
    ['Acme Private Limited', 'acme form:pte'],
    ['Acme Private Limited Company', 'acme form:pte'],
    ['Acme Private Limited Co', 'acme form:pte'],
    ['Acme Commanditaire Vennootschap', 'acme form:commanditaire vennootschap'],
    // A lone `s` or `с` outside the Russian LLC form stays a letter.
    ['S. Ivanov', 'letter:s ivanov'],
    ['S Wagner', 'letter:s wagner'],
    ['С. Иванов', 'letter:с иванов'],
  ])('reads %j', (raw, parts) => {
    expect(read(raw)).toBe(parts);
  });

  it('gives a spelling that holds several forms each of them', () => {
    expect([...readName('Acme Public Company Limited', 'entity').forms]).toEqual([
      'plc',
      'co',
      'ltd',
    ]);
    expect([...readName('Acme Private Limited Company', 'entity').forms]).toEqual([
      'pte',
      'ltd',
      'co',
    ]);
    expect([...readName('Acme Public Limited Company', 'entity').forms]).toEqual(['plc']);
  });

  it('holds each spelling once, and every canonical one folded', () => {
    const spellings = [
      ...Object.entries(FORM_SPELLINGS).flatMap(([form, others]) => [form, ...others]),
      ...Object.keys(COMPOUND_FORMS),
      ...PLAIN_FORMS,
      ...SHORT_FORMS.filter((form) => !Object.hasOwn(FORM_SPELLINGS, form)),
    ].map(fold);
    expect(spellings.filter((spelling, i) => spellings.indexOf(spelling) !== i)).toEqual([]);
    for (const form of [...Object.keys(FORM_SPELLINGS), ...PLAIN_FORMS, ...SHORT_FORMS]) {
      expect(fold(form)).toBe(form);
    }
  });
});

describe('a name without its legal form', () => {
  it.each([
    ['PJSC Unipro', ['unipro']],
    ['Public Joint Stock Company "Sovcomflot"', ['sovcomflot']],
    ['Общество с ограниченной ответственностью «Ромашка»', ['ромашка']],
    ['The Acme & Co Trading House Private Limited', ['the acme trading house']],
    // A country code and a ship's prefix say nothing of its form.
    ['PJSC DOM.RF', ['dom rf']],
    ['Sberbank UAE LLC', ['sberbank uae']],
    ['Acme HK Ltd', ['acme hk']],
    ['M/V Acme Ltd', ['m v acme', 'mv acme']],
    ['Acme e.U.', ['acme']],
    // Letters as typed, then joined.
    ['V.A. Degtyarev Plant JSC', ['v a degtyarev plant', 'va degtyarev plant']],
    // No legal form, or nothing beside it.
    ['Unipro', []],
    ['Acme RF', []],
    ['Limited Liability Company', []],
  ])('of %j is %j', (raw, expected) => {
    const spellings = spellingsWithoutLegalForm(readName(raw, 'entity'));
    // After them come the spellings with one short word's letters apart.
    expect(spellings.slice(0, expected.length || undefined)).toEqual(expected);
  });

  it('is also spelled with the letters of one short word apart', () => {
    expect(spellingsWithoutLegalForm(readName('MSD Oil Rosneft LLC', 'entity'))).toEqual([
      'msd oil rosneft',
      'm s d oil rosneft',
      'msd o i l rosneft',
    ]);
  });

  it('sets apart no legal form that is not one of the forms', () => {
    const forms = new Set([...PLAIN_FORMS, ...SHORT_FORMS]);
    expect([...NOT_LEGAL_FORMS].filter((code) => !forms.has(code))).toEqual([]);
    expect([...NOT_LEGAL_FORMS].filter((code) => Object.hasOwn(FORM_SPELLINGS, code))).toEqual([]);
  });
});

describe('separate letters', () => {
  it.each([
    ['M.S.D. Group', 'msd group', 'letter:m letter:s letter:d group'],
    ['S.A. Hassan', 'form:sa hassan', 'letter:s letter:a hassan'],
    ['V. Putin', 'letter:v putin', 'letter:v putin'],
    ['Putin V.V.', 'putin letter:vv', 'putin letter:v letter:v'],
    ['Hassan L.L.C.', 'hassan form:llc', 'hassan form:llc'],
    // One run to a piece of writing: `I` is no part of `B.V.`.
    ['Fleurette I B.V.', 'fleurette letter:i form:bv', 'fleurette letter:i letter:b letter:v'],
    ['J and R S.A. Tours', 'letter:j particle:and letter:r form:sa tours', undefined],
    // No form is written with an ampersand.
    ['S & A Trading', 'letter:s letter:a trading', undefined],
    ['S&A Trading', 'letter:s letter:a trading', undefined],
    // A syllable of a person's name, a form in any other.
    ['Ri Yong Ho', 'form:ri yong ho', 'letter:ri yong ho'],
    ['王 伟', '王 伟', '王 伟'],
  ])('reads %j as %j, and a person as %j', (raw, entity, person) => {
    expect(read(raw)).toBe(entity);
    if (person) expect(read(raw, 'person')).toBe(person);
  });

  it('romanizes letters with their word: Ю. Борисов', () => {
    const [letter, word] = readName('Ю. Борисов', 'person').own;
    expect(letter).toMatchObject({ kind: 'letter', text: 'ю', latin: 'yu' });
    expect(word).toMatchObject({ kind: 'word', text: 'борисов', latin: 'borisov' });
  });

  it('spells short words apart for the index, never a word of another script or length', () => {
    expect(letterPhrases(['msd', 'моге', 'a', 'rosneft', '王伟', 'w2'])).toEqual([
      'm s d',
      'м о г е',
    ]);
  });
});

describe('what a name is found by', () => {
  it.each([
    ['A.O. Vnesheconombank', ['vnesheconombank']],
    ['The Bank of Acme Ltd', ['bank', 'acme']],
    // With no word of its own, what is left of it.
    ['The Limited Company', ['the', 'ltd', 'co']],
    ['V.V. Ltd', ['vv', 'ltd']],
    ['M/V', ['mv']],
    ['', []],
  ])('%j by %j', (raw, words) => {
    expect(own(raw)).toEqual(words);
  });

  it.each([
    ['SC Johnson Company', 'sc'],
    ['M/V Megion', 'mv'],
    ['H.K. Trading', 'hk'],
    // Behind a word, or certain, or spelled in full, it is the form and nothing else.
    ['Tupolev a. s.', undefined],
    ['A.O. Johnson Company', undefined],
    ['Perseroan Terbatas Astra', undefined],
  ])('a short form that opens %j may be its own word: %s', (raw, opening) => {
    expect(readName(raw, 'entity').openingForm).toBe(opening);
  });
});

describe('strict matching over parts', () => {
  const meets = (query: string, name: string, owner: NameOwner = 'entity') => {
    const held = partTexts(readName(name, owner));
    return readName(query, owner).parts.every(({ text }) => held.has(text));
  };

  it.each([
    ['MSD', 'M.S.D.', true],
    ['M.O.G.E.', 'MOGE Ltd', true],
    ['Acme Ltd', 'Acme Public Company Limited', true],
    ['Acme PLC', 'Acme Public Company Limited', true],
    ['Acme Public Company Limited', 'Acme Public Co Ltd', true],
    ['Yuk Tung Energy Private Limited Company', 'Yuk Tung Energy Pte Ltd', true],
    ['Yuk Tung Energy Pte Ltd', 'Yuk Tung Energy Private Limited Company', true],
    ['Yuk Tung Energy Ltd', 'Yuk Tung Energy Private Limited Company', true],
    ['Acme Capital Variable', 'Acme C.V.', true],
    ['Acme Capital Variable', 'Acme Commanditaire Vennootschap', false],
    ['Acme Commanditaire Vennootschap', 'Acme Capital Variable', false],
    // Different forms, and a word inside a longer form.
    ['Acme LLC', 'Acme Ltd', false],
    ['Acme FGUP', 'Acme GUP', false],
    ['Acme OOD', 'Acme EOOD', false],
    ['Acme JSC', 'Acme PJSC', false],
    ['Acme Company', 'Acme Joint Stock Company', false],
  ])('%j meets %j: %s', (query, name, expected) => {
    expect(meets(query, name)).toBe(expected);
  });

  it("never reads a person's letters as a form", () => {
    expect(meets('S.A. Hassan', "Sa'id Hassan", 'person')).toBe(false);
  });

  it('asks the index for every spelling of a part, and nothing for a name without another', () => {
    expect(buildPartsFtsMatch(readName('Lukashenko Rosneftegaz', 'entity'))).toBeUndefined();
    expect(buildPartsFtsMatch(readName('MSD Rosneftegaz', 'entity'))).toBe(
      '("msd" OR "m s d") AND ("rosneftegaz")',
    );
    expect(buildPartsFtsMatch(readName('Rosneftegaz a. s.', 'entity'))).toContain('"as" OR "a s"');
    expect(romanizedFtsMatch(readName('Мэр Мер', 'entity'))).toBe('("mer" OR "m e r")');
  });

  it('gives each romanized word a name word of its own', () => {
    const holds = (query: string, name: string) =>
      holdsEveryPart(readName(query, 'entity'), readName(name, 'entity'));
    expect(holds('Мэр Мер', 'Mer Mer')).toBe(true);
    expect(holds('Мэр Мер', 'Mer Trading')).toBe(false);
    // One native word twice is one word.
    expect(holds('Мер Мер', 'Mer Trading')).toBe(true);
    expect(holds('АО Интеграл', 'JSC Integral')).toBe(true);
    expect(holds('АО Интеграл', 'JSC International')).toBe(false);
  });
});

describe('short forms joined without whitespace stay name parts (#185)', () => {
  it.each([
    // Leading hyphen/dash/period joins (single-token and dotted).
    ['RT-GUARD', 'rt guard', 'rt guard'],
    ['JOINT STOCK COMPANY RT-GUARD', 'form:jsc rt guard', undefined],
    ['MT-SYSTEM LLC', 'mt system form:llc', undefined],
    ['BI.ZONE', 'bi zone', 'bi zone'],
    ['MS-13', 'ms 13', undefined],
    ['RT–GUARD', 'rt guard', undefined],
    ['RT—GUARD', 'rt guard', undefined],
    ['M.V.Frunze', 'letter:mv frunze', 'letter:m letter:v frunze'],
    ['Mv.Pan Hope', 'mv pan hope', undefined],
    // Leading joined short form beside trailing space-separated short form.
    ['RT-Techpriemka Rt.', 'rt techpriemka form:rt', undefined],
    ['NOVE-AD-HOLDING AD', 'nove ad holding form:ad', undefined],
    ['НОВЕ-АД-ХОЛДИНГ - АД', 'нове ад холдинг form:ад', undefined],
    // Trailing single-token hyphen/period/apostrophe joins.
    ['Ostek-EK', 'ostek ek', undefined],
    ['Joint Stock Company Radiant-EK', 'form:jsc radiant ek', undefined],
    ['Agidel-As LLP', 'agidel as form:llp', undefined],
    ['EP-LDA', 'ep lda', undefined],
    ['P.AD Ltd.', 'letter:p ad form:ltd', undefined],
    ["SHA'BI", 'sha bi', 'sha bi'],
    ["WA'AD AS SADIQ", 'particle:wa ad form:as sadiq', undefined],
    ['Wa’ad Allah Brigades', 'particle:wa ad allah brigades', undefined],
    // Person names with joined short tokens keep them as words, not letters.
    ["Sa'ad", 'form:sa ad', 'form:sa ad'],
    ["al-Ka'bi", 'particle:al ka bi', 'particle:al ka bi'],
    ["As'ad", 'as ad', 'as ad'],
    ['Ab-Bilal', 'ab bilal', 'ab bilal'],
  ])('keeps joined short token in %j as name part (%j / person: %j)', (raw, entity, person) => {
    expect(read(raw, 'entity')).toBe(entity);
    if (person) expect(read(raw, 'person')).toBe(person);
  });

  it('gives joined single-token short forms kind word with no form or openingForm', () => {
    for (const [raw, words] of [
      ['RT-GUARD', ['rt', 'guard']],
      ['MT-SYSTEM', ['mt', 'system']],
      ['BI.ZONE', ['bi', 'zone']],
      ['Ostek-EK', ['ostek', 'ek']],
      ["SHA'BI", ['sha', 'bi']],
    ] as const) {
      const reading = readName(raw, 'entity');
      expect(reading.forms.size, raw).toBe(0);
      expect(reading.openingForm, raw).toBeUndefined();
      expect(
        reading.own.map(({ kind, text }) => `${kind}:${text}`),
        raw,
      ).toEqual(words.map((w) => `word:${w}`));
    }
  });

  it.each([
    // Dotted trailing short forms stay forms.
    ['BERGAMA SAN.TİC.A.Ş.', 'bergama san tic form:as'],
    ['ÇETİN SAN.A.Ş.', 'cetin san form:as'],
    // Non-short joined forms stay forms.
    ['Joint-Stock Company Acme', 'form:jsc acme'],
    ['Acme LLC-FZ', 'acme form:llc form:fz'],
    ['Acme FZ-LLC', 'acme form:fz form:llc'],
    ['Acme Co.Ltd', 'acme form:co form:ltd'],
    ['Acme Co.,Ltd.', 'acme form:co form:ltd'],
    ['Acme PTE.LTD', 'acme form:pte form:ltd'],
    ['Acme S.A.', 'acme form:sa'],
    ['Acme L.L.C.', 'acme form:llc'],
    ['Acme O.O.O.', 'acme form:llc'],
    // Space-separated short forms and ship prefixes stay forms.
    ['M/V Acme', 'form:mv acme'],
    ['M.V. Acme', 'form:mv acme'],
    ['SC Johnson Company', 'form:sc johnson form:co'],
    ['Tupolev, a. s.', 'tupolev form:as'],
    ['A.S. Rustom', 'form:as rustom'],
  ])('preserves %j as %j', (raw, expected) => {
    expect(read(raw, 'entity')).toBe(expected);
  });

  it('keeps M/V Pan Hope strict-matching Mv.Pan Hope through partTexts', () => {
    const held = partTexts(readName('Mv.Pan Hope', 'entity'));
    expect(readName('M/V Pan Hope', 'entity').parts.every(({ text }) => held.has(text))).toBe(true);
  });
});

describe('cost', () => {
  it.each([
    { label: 'one run of letters', make: (n: number) => `${'s '.repeat(n / 2)}acme` },
    { label: 'many short runs', make: (n: number) => 'A.O. acme '.repeat(n / 10) },
    { label: 'forms in words', make: (n: number) => 'public joint stock acme '.repeat(n / 24) },
    { label: 'Russian letters', make: (n: number) => 'с ъ '.repeat(n / 4) },
  ])(
    'reading a name stays linear in it: $label',
    async ({ make }) => {
      await expectLinearTime((text) => readName(text, 'entity'), make, 80_000, 250);
    },
    0,
  );
});
