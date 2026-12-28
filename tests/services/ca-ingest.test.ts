/**
 * @fileoverview The reader of Canada's autonomous sanctions list, run through its
 * ingester with the network stubbed: what each kind of record becomes, how an alias
 * field divides, and the damaged files that must yield nothing. The records are the
 * publisher's own, trimmed.
 * @module tests/services/ca-ingest.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { buildCaIngester } from '@/services/screening/ca-ingest.js';
import type { NameRecord, NormalizedDesignation } from '@/services/screening/types.js';
import {
  CA_ELEMENTS,
  CA_PERSON,
  CA_SHIP,
  type CaRecord,
  caDocument,
  entryId,
  responses,
} from './_documents/ca.js';
import { freshService, type SeededService } from './_helpers.js';
import { expectLinearTime } from './_linear-time.js';

afterEach(() => vi.unstubAllGlobals());

/** What one harvest of `body` yielded, and the error that ended it. */
async function harvest(body: string) {
  vi.stubGlobal('fetch', async () => new Response(body));
  const ingester = buildCaIngester(getServerConfig());
  const entries: NormalizedDesignation[] = [];
  let error: unknown;
  try {
    for await (const entry of ingester.harvest(new AbortController().signal)) entries.push(entry);
  } catch (err) {
    error = err;
  }
  return { entries, error, report: ingester.report() };
}

/** The entry one record becomes, read from a file whose other records fill every column. */
async function entryOf(record: CaRecord): Promise<NormalizedDesignation> {
  const { entries, error } = await harvest(caDocument([record, CA_PERSON, CA_SHIP]));
  expect(error).toBeUndefined();
  expect(entries).toHaveLength(3);
  return entries[0] as NormalizedDesignation;
}

const listed = (over: CaRecord): CaRecord => ({
  Country: 'Russia / Russie',
  Schedule: '1, Part 2',
  Item: '904',
  DateOfListing: '2026-11-30',
  ...over,
});
const entity = (EntityOrShip: string, over: CaRecord = {}) => listed({ EntityOrShip, ...over });
const person = (GivenName: string, LastName: string, over: CaRecord = {}) =>
  listed({ GivenName, LastName, ...over });

const written = ({ name, nameType }: NameRecord) =>
  nameType === 'aka' ? name : `${nameType} ${name}`;

describe('Canada’s list', () => {
  it('requests the configured address and reads a person and a ship', async () => {
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(url);
      return new Response(responses.get(url));
    });
    const ingester = buildCaIngester(getServerConfig());
    const entries: NormalizedDesignation[] = [];
    for await (const entry of ingester.harvest(new AbortController().signal)) entries.push(entry);

    expect(requested).toEqual([...responses.keys()]);
    expect(entries).toEqual([
      {
        id: 'ca:russia-1-part-1-1592',
        source: 'ca',
        sourceEntryId: 'russia-1-part-1-1592',
        primaryName: 'Nikita Yurievich ANISIMOV',
        entityType: 'person',
        program: 'Russia',
        designationDate: '2026-05-08',
        payload: {
          aliases: [
            { name: 'ANISIMOV, Nikita Yuryevich', nameType: 'aka' },
            { name: 'Никита Юрьевич Анисимов', nameType: 'aka' },
          ],
          addresses: [],
          datesOfBirth: [{ date: '1978-02-20' }],
          identifiers: [],
          nationalities: [],
          features: [
            { type: 'Schedule', value: '1, Part 1' },
            { type: 'Item', value: '1592' },
            { type: 'TitleOrShipType', value: 'Major General | major-général' },
            {
              type: 'Aliases',
              value: 'ANISIMOV, Nikita Yuryevich; Никита Юрьевич Анисимов',
            },
          ],
        },
      },
      {
        id: `ca:${entryId}`,
        source: 'ca',
        sourceEntryId: entryId,
        primaryName: 'Otla',
        entityType: 'vessel',
        program: 'Russia',
        designationDate: '2025-11-06',
        payload: {
          aliases: [],
          addresses: [],
          datesOfBirth: [],
          identifiers: [{ type: 'IMO Number', value: '9299719' }],
          nationalities: [],
          features: [
            { type: 'Schedule', value: '1.1' },
            { type: 'Item', value: '384' },
            {
              type: 'TitleOrShipType',
              value: 'Oil Tanker | Navire-citerne pour produits pétroliers',
            },
            { type: 'ShipBuildDate', value: '2005' },
          ],
        },
      },
    ]);
    expect(ingester.report()).toEqual({
      source: 'ca',
      accepted: 2,
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
  });

  it.each<[string, CaRecord, string, string]>([
    ['a schedule and a part', { Country: 'Russia / Russie' }, 'russia-1-part-2-904', 'Russia'],
    [
      'a part with a decimal, spaced another way',
      { Country: 'Moldova\u00a0', Schedule: '1,Part 1.1 ' },
      'moldova-1-part-1.1-904',
      'Moldova',
    ],
    ['no schedule', { Country: 'Zimbabwe', Schedule: '' }, 'zimbabwe-904', 'Zimbabwe'],
    [
      'a regulation named for its subject',
      {
        Country:
          'Justice for Victims of Corrupt Foreign Officials Regulations (JVCFOR) / Règlement relatif à la justice pour les victimes de dirigeants étrangers corrompus (RJVDEC)',
        Schedule: 'N/A',
      },
      'justice-for-victims-of-corrupt-foreign-officials-regulations-jvcfor-904',
      'Justice for Victims of Corrupt Foreign Officials Regulations (JVCFOR)',
    ],
    ['no space around the slash', { Country: 'Syria/Syrie' }, 'syria-1-part-2-904', 'Syria'],
  ])('keys an entry by country, schedule, and item: %s', async (_case, over, id, program) => {
    const entry = await entryOf(entity('Fictional Works', over));
    expect(entry).toMatchObject({ id: `ca:${id}`, sourceEntryId: id, program });
    expect(entry.payload.nationalities).toEqual([]);
  });

  it.each<[string, { date: string }[]]>([
    ['1972', [{ date: '1972' }]],
    ['1979-08', [{ date: '1979-08' }]],
    [' 1965-04-29', [{ date: '1965-04-29' }]],
    ['1972-08-26 or 1974-05-31', [{ date: '1972-08-26' }, { date: '1974-05-31' }]],
    ['1961-03-29 OR 1961-03-28', [{ date: '1961-03-29' }, { date: '1961-03-28' }]],
    ['1963-1964', [{ date: '1963/1964' }]],
    ['1987/1988', [{ date: '1987/1988' }]],
    // No ISO form: kept as published.
    ['Sep-99', [{ date: 'Sep-99' }]],
    ['born in the early 1970s', [{ date: 'born in the early 1970s' }]],
    ['1972 or later', [{ date: '1972 or later' }]],
    ['1972-13-40 or 1973', [{ date: '1972-13-40 or 1973' }]],
  ])('reads the date of birth %j', async (DateOfBirthOrShipBuildDate, births) => {
    const { payload } = await entryOf(
      person('Habib', 'Shahsavari', { DateOfBirthOrShipBuildDate }),
    );
    expect(payload.datesOfBirth).toEqual(births);
  });

  it('keeps a value that is not an IMO number as a feature, and its owner what it was', async () => {
    const listing = { ShipIMONumber: '\u00a0رسول جلیلی' };
    const stray = { type: 'ShipIMONumber', value: 'رسول جلیلی' };
    for (const [record, entityType] of [
      [person('Rasoul', 'Jalili', listing), 'person'],
      [entity('Fictional Works', listing), 'organization'],
    ] as const) {
      const entry = await entryOf(record);
      expect(entry.entityType).toBe(entityType);
      expect(entry.payload.identifiers).toEqual([]);
      expect(entry.payload.features).toContainEqual(stray);
    }
  });

  it('reads an eight-digit IMO cell as no IMO number, on a ship its other columns name', async () => {
    const entry = await entryOf({ ...CA_SHIP, Item: '1', ShipIMONumber: '92997190' });
    expect(entry.entityType).toBe('vessel');
    expect(entry.payload.identifiers).toEqual([]);
    expect(entry.payload.features).toContainEqual({ type: 'ShipIMONumber', value: '92997190' });
  });

  it('reads a person known by one name', async () => {
    expect((await entryOf(listed({ GivenName: 'Izo' }))).primaryName).toBe('Izo');
    expect((await entryOf(listed({ LastName: 'Lanmò\nSanJou' }))).primaryName).toBe('Lanmò SanJou');
  });

  it.each<[string, string, string[]]>([
    [
      'KORSAR Ltd. (also known as Korus Consulting Cis Limited Liability Company)',
      'KORSAR Ltd.',
      ['Korus Consulting Cis Limited Liability Company'],
    ],
    // No space before the bracket, and one that never closes.
    ['Dux JSC(also known as Duks', 'Dux JSC', ['Duks']],
    [
      'Saad Sazah Faraz Sharif (also known as Sadid Sazeh Parvaz Sharif)(or Daria Fanavar Borhan Sharif)',
      'Saad Sazah Faraz Sharif',
      ['Sadid Sazeh Parvaz Sharif', 'Daria Fanavar Borhan Sharif'],
    ],
    // A comma divides here as it does in the alias column, and sets off a form.
    [
      'Machine-Building Plant AGAT (also known as Agat Plant, Gavrilov-Yaminskiy Plant, JSC)',
      'Machine-Building Plant AGAT',
      ['Agat Plant', 'Gavrilov-Yaminskiy Plant, JSC'],
    ],
  ])('takes the other names out of %j', async (EntityOrShip, name, aliases) => {
    const entry = await entryOf(entity(EntityOrShip));
    expect(entry.primaryName).toBe(name);
    expect(entry.payload.aliases.map(written)).toEqual(aliases);
    expect(entry.payload.features).toContainEqual({ type: 'EntityOrShip', value: EntityOrShip });
  });

  it.each([
    'Iranian Navy/Force navale iranienne',
    'Three Star Services Co. (T.S.S. Co.)',
    'VTB Bank (Belarus) JSC',
  ])('keeps %j whole', async (EntityOrShip) => {
    const { payload, primaryName } = await entryOf(entity(EntityOrShip));
    expect(primaryName).toBe(EntityOrShip);
    expect(payload.aliases).toEqual([]);
    expect(payload.features?.map(({ type }) => type)).toEqual(['Schedule', 'Item']);
  });
});

describe('an alias field', () => {
  /** What the field becomes, and whether it was also kept as published. */
  async function read(record: CaRecord) {
    const { payload } = await entryOf(record);
    const field = record.Aliases?.replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
    const kept = payload.features?.filter(({ type }) => type === 'Aliases') ?? [];
    expect(kept.map(({ value }) => value)).toEqual(kept.length > 0 ? [field] : []);
    return { names: payload.aliases.map(written), kept: kept.length > 0 };
  }

  it.each<[string, string[]]>([
    // A semicolon, a comma, and a conjunction between names in Cyrillic.
    [
      'Spetsek JSC, Specek JSC; АО &quot;Спецэк&quot; and Акционерное общество &quot;Спецэлектронкомплект&quot;',
      ['Spetsek JSC', 'Specek JSC', 'АО "Спецэк"', 'Акционерное общество "Спецэлектронкомплект"'],
    ],
    [
      'Центральная избирательная комиссия Российской Федерации or ЦИК or Центризбирком',
      ['Центральная избирательная комиссия Российской Федерации', 'ЦИК', 'Центризбирком'],
    ],
    ['ООО "АРБ"/ ООО "ЛУКОЙЛ"', ['ООО "АРБ"', 'ООО "ЛУКОЙЛ"']],
    // A language label.
    [
      'Zadna Company and Zadna International Investments Arabic: شركة زادنا العالمية',
      ['Zadna Company and Zadna International Investments', 'شركة زادنا العالمية'],
    ],
    [
      'CRISM JSC; \nCyrillic: Акционерное общество «ЦНИИ специального машиностроения» (АО «ЦНИИСМ»)',
      ['CRISM JSC', 'Акционерное общество «ЦНИИ специального машиностроения» (АО «ЦНИИСМ»)'],
    ],
    // A former name.
    [
      'Nova Shipmanagement LLCFZ, Nova Shipmanagement, Former name: Sterling Ship Management LLCFZ',
      ['Nova Shipmanagement LLCFZ', 'Nova Shipmanagement', 'fka Sterling Ship Management LLCFZ'],
    ],
    [
      'REP; former Rusatom Energy Projects; Росатом Энергетические проекты (РЭП, former АО “Русатом Энерджи Проджектс”)',
      [
        'REP',
        'fka Rusatom Energy Projects',
        'Росатом Энергетические проекты (РЭП, former АО “Русатом Энерджи Проджектс”)',
      ],
    ],
    // A form goes with the name before it, or after it where it opens the field.
    ['VSK, Восточная Компания, ООО, ООО “ВСК”', ['VSK', 'Восточная Компания, ООО', 'ООО “ВСК”']],
    ['ООО, Конкорд, Ромашка, МК', ['ООО, Конкорд', 'Ромашка, МК']],
    // What division leaves at the ends.
    ['Следственный Комитет or СКР)', ['Следственный Комитет', 'СКР']],
    ['ОАО З-Д КОМПОНЕНТ;', ['ОАО З-Д КОМПОНЕНТ']],
    // A comma beside a quotation mark with no partner still divides.
    [
      'АО "ЗАВОД "КОМПОНЕНТ", Plant Komponent JSC',
      ['АО "ЗАВОД "КОМПОНЕНТ"', 'Plant Komponent JSC'],
    ],
    // The same name twice is one alias.
    ['Vagner; Vagner', ['Vagner']],
  ])('of an entity divides: %j', async (Aliases, names) => {
    expect(await read(entity('Fictional Works', { Aliases }))).toEqual({ names, kept: true });
  });

  it.each([
    'Конкорд Менеджмент и консалтинг, ООО',
    'Министерство образования, науки и молодежи Республики Крым',
    'Центральный институт машиностроения (ЦНИИМаш, АО)',
    'Общество «Наука, Техника»',
    'Общество "Наука, Техника"',
    // An English conjunction or a slash beside a Latin name can be part of it.
    'Al Gunade and Al-Juneid',
    'Main Centre GU/GRU',
    'Scientific Center and Центр',
    // A legal form is no name of its own.
    'Ромашка / ООО',
    'Globaltrans',
  ])('of an entity stays whole: %j', async (Aliases) => {
    const { names, kept } = await read(entity('Fictional Works', { Aliases }));
    expect(names).toEqual([Aliases]);
    expect(kept).toBe(false);
  });

  it.each<[string, string[]]>([
    [
      'Hemedti, Mohamed Hamdan, Muhammad Hamdan Dagalo,Mohamed Hamdan Daglo Mousa, Arabic: محمد حمدان دقلو موسى',
      [
        'Hemedti',
        'Mohamed Hamdan',
        'Muhammad Hamdan Dagalo',
        'Mohamed Hamdan Daglo Mousa',
        'محمد حمدان دقلو موسى',
      ],
    ],
    // Single words side by side are one name, inverted: none is an alias of its own.
    [
      'Abdul Rahman al-Burhan, Alburhan, Abdalftah, Alrahman, Abdel Fattah al-Burhane',
      ['Abdul Rahman al-Burhan', 'Alburhan, Abdalftah, Alrahman', 'Abdel Fattah al-Burhane'],
    ],
    [
      'Russian: Сергей Васильевич Маслюков/ Сяргей Васільевіч Масліавукаў',
      ['Сергей Васильевич Маслюков', 'Сяргей Васільевіч Масліавукаў'],
    ],
    [
      'also Andrey Mikhailovich Ilnitsky; Андрей Михайлович Ильницкий',
      ['Andrey Mikhailovich Ilnitsky', 'Андрей Михайлович Ильницкий'],
    ],
  ])('of a person divides: %j', async (Aliases, names) => {
    expect(await read(person('Nikita', 'ANISIMOV', { Aliases }))).toEqual({ names, kept: true });
  });

  it.each([
    'ANISIMOV, Nikita Yuryevich',
    'Царёв, Царев',
    'Ирина Викторовна or Викторівна Кравченко',
    'Елена Петровна Тимченко or Елена Ермакова',
    'Иван/ Ян Петров',
  ])('of a person stays whole: %j', async (Aliases) => {
    const { names, kept } = await read(person('Nikita', 'ANISIMOV', { Aliases }));
    expect(names).toEqual([Aliases]);
    expect(kept).toBe(false);
  });

  it('is kept as published where it holds no usable name', async () => {
    const { payload } = await entryOf(entity('Fictional Works', { Aliases: 'Ромаш\uFFFDка' }));
    expect(payload.aliases).toEqual([]);
    expect(payload.features).toContainEqual({ type: 'Aliases', value: 'Ромаш\uFFFDка' });
  });

  it.each<[string, string]>([
    ['openers that never close', '("«'],
    ['a legal form after every comma', 'ООО, '],
    ['one-word pieces', 'Aa, '],
    ['names and conjunctions', 'Аб Вг and '],
    ['spaces', ' \n'],
  ])(
    'is read in linear time: %s',
    async (_case, unit) => {
      const build = (length: number) => {
        const field = `Аб Вг, Де Жз, ${unit.repeat(Math.ceil(length / unit.length))}`;
        return caDocument([
          person('Nikita', 'ANISIMOV', { Aliases: field }),
          entity(`Works ${field}`, { Aliases: field, Item: '905' }),
          CA_SHIP,
          CA_PERSON,
        ]);
      };
      await expectLinearTime(harvest, build, 40_000, 1_000);
    },
    0,
  );
});

describe('a file that is not the whole list', () => {
  const RECORDS = Array.from({ length: 60 }, (_, i) => [
    { ...CA_PERSON, Item: String(i + 1) },
    { ...CA_SHIP, Item: String(i + 1) },
  ]).flat();
  const WHOLE = caDocument(RECORDS);
  /** The file with one column's text blank, or absent, on the records `at` picks. */
  const without = (column: keyof CaRecord, at: (index: number) => boolean) =>
    caDocument(RECORDS.map((record, i) => (at(i) ? { ...record, [column]: '' } : record)));
  const renamed = (from: string, to: string) => WHOLE.replaceAll(from, to);

  it('loads as published', async () => {
    const { entries, error } = await harvest(WHOLE);
    expect(error).toBeUndefined();
    expect(entries).toHaveLength(120);
  });

  it.each<[string, string, RegExp]>([
    ['is cut at half', WHOLE.slice(0, WHOLE.length / 2), /ended before its closing <\/data-set>/],
    ['is cut in its last tag', WHOLE.slice(0, -5), /ended before its closing <\/data-set>/],
    ['is empty', '', /ended before its XML root element opened/],
    [
      'is an HTML page',
      '<!DOCTYPE html><html><head><title>Maintenance</title></head><body>Sorry</body></html>',
      /the document opens with <html>, not <data-set>/,
    ],
    [
      'is another XML document',
      '<?xml version="1.0"?><data-sets><record></record></data-sets>',
      /the document opens with <data-sets>, not <data-set>/,
    ],
    [
      'is a workbook',
      `PK\u0003\u0004\u0014\u0000${'[Content_Types].xml \uFFFD\u0004'.repeat(4_000)}`,
      /did not open an XML root element/,
    ],
    [
      'holds no record',
      '<?xml version="1.0"?><data-set></data-set>',
      /no record has a value under/,
    ],
    [
      'names its records another way',
      WHOLE.replaceAll('record>', 'row>'),
      /no record has a value under Country, EntityOrShip/,
    ],
    [
      'repeats a record',
      caDocument([...RECORDS, CA_SHIP, CA_SHIP]),
      /share the ID ca:russia-1\.1-384/,
    ],
    [
      'lacks an item on one record in ten',
      without('Item', (i) => i % 10 === 0),
      /12 of 120 records have no key or no name/,
    ],
    [
      'lacks a name on one record in ten',
      without('LastName', () => true)
        .replaceAll(CA_ELEMENTS.GivenName, 'Prenom')
        .replace(
          '</data-set>',
          `<record><LastName>a</LastName><GivenName>b</GivenName><Country>c</Country><Item>1</Item></record></data-set>`,
        ),
      /60 of 121 records have no key or no name/,
    ],
    [
      'gives a record two texts in one column',
      WHOLE.replace(
        '<Item-NumeroDarticle>1</Item-NumeroDarticle>',
        '<Item-NumeroDarticle>1</Item-NumeroDarticle><Item-NumeroDarticle>2</Item-NumeroDarticle>',
      ),
      /more than one text under Item-NumeroDarticle/,
    ],
    [
      'gives a record two columns of one English name',
      WHOLE.replace('<Item-NumeroDarticle>1<', '<Item>7</Item><Item-NumeroDarticle>1<'),
      /more than one text under Item-NumeroDarticle/,
    ],
    ['never closes a record', WHOLE.replace('</record>', ''), /more than one text under record/],
    ...Object.entries(CA_ELEMENTS).map(([column, element]): [string, string, RegExp] => [
      `has no ${column} column`,
      renamed(element, 'Other-Autre'),
      new RegExp(`no record has a value under ${column}\\.`),
    ]),
  ])('yields nothing when it %s', async (_case, body, message) => {
    const { entries, error, report } = await harvest(body);
    expect(entries).toEqual([]);
    expect(error).toMatchObject({ message: expect.stringMatching(message) });
    expect(report.accepted).toBe(0);
  });

  it('loads with its columns named in English alone', async () => {
    const english = Object.entries(CA_ELEMENTS).reduce(
      (body, [column, element]) => body.replaceAll(element, column),
      WHOLE,
    );
    expect((await harvest(english)).entries).toEqual((await harvest(WHOLE)).entries);
  });

  it('drops and counts one record in a hundred that has no key or no name', async () => {
    const noItem = await harvest(without('Item', (i) => i === 0));
    expect(noItem.entries).toHaveLength(119);
    expect(noItem.report.rejected).toEqual({ missingIdentifier: 1, unusableName: 0 });
    const noName = await harvest(without('EntityOrShip', (i) => i === 1));
    expect(noName.entries).toHaveLength(119);
    expect(noName.report.rejected).toEqual({ missingIdentifier: 0, unusableName: 1 });
  });

  it('reads a blank cell, written out or marked nil, as no value', async () => {
    const nil = `<${CA_ELEMENTS.Aliases} xsi:nil="true"/>`;
    const { entries, error } = await harvest(
      WHOLE.replace(/<Aliases-Alias>[^<]*<\/Aliases-Alias>/, nil),
    );
    expect(error).toBeUndefined();
    expect(entries[0]?.payload.aliases).toEqual([]);
    expect(entries[2]?.payload.aliases).toHaveLength(2);
  });
});

describe('screening the stored list', () => {
  let seeded: SeededService;

  beforeEach(async () => {
    seeded = await freshService();
    const { entries } = await harvest(
      caDocument([
        CA_PERSON,
        CA_SHIP,
        entity('Specelectroncomplect JSC', {
          Aliases:
            'Spetsek JSC, Specek JSC; АО &quot;Спецэк&quot; and Акционерное общество &quot;Спецэлектронкомплект&quot;',
        }),
        entity('Concord Management and Consulting LLC', {
          Item: '351',
          Aliases: 'Конкорд Менеджмент и консалтинг, ООО',
        }),
        person('Iryna Viktorovna', 'KRAVCHENKO', {
          Item: '1599',
          Aliases: 'Ирина Викторовна or Викторівна Кравченко',
        }),
      ]),
    );
    await seeded.service.ingestDesignations(entries);
  });
  afterEach(() => seeded.cleanup());

  it.each<[string, string, string]>([
    ['Specelectroncomplect JSC', 'exact', 'russia-1-part-2-904'],
    ['Specek', 'strong', 'russia-1-part-2-904'],
    ['Акционерное общество "Спецэлектронкомплект"', 'exact', 'russia-1-part-2-904'],
    ['ООО Конкорд Менеджмент и консалтинг', 'strong', 'russia-1-part-2-351'],
    ['Викторівна Кравченко', 'strong', 'russia-1-part-2-1599'],
    ['Nikita Yuryevich Anisimov', 'strong', 'russia-1-part-1-1592'],
  ])('finds %j as a %s hit', async (query, matchType, sourceEntryId) => {
    const { hits } = await seeded.service.screenName(
      { query, matchMode: 'strict', entityType: 'any', sources: ['ca'], limit: 5 },
      createMockContext(),
    );
    expect(hits.map((hit) => [hit.sourceEntryId, hit.matchType])).toEqual([
      [sourceEntryId, matchType],
    ]);
  });

  it.each(['9299719', 'IMO 9299719'])('finds a ship by %j', async (value) => {
    for (const type of ['any', 'imo'] as const) {
      const hits = await seeded.service.screenIdentifier({ value, type, sources: ['ca'] });
      expect(hits).toMatchObject([
        { primaryName: 'Otla', entityType: 'vessel', sourceEntryId: entryId },
      ]);
    }
  });

  it('opens an entry by its ID', async () => {
    expect(await seeded.service.resolveDesignation('ca', 'Russia-1.1-384')).toMatchObject({
      kind: 'found',
      designation: { primaryName: 'Otla' },
    });
  });
});
