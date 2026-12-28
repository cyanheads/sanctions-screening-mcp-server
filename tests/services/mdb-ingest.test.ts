/**
 * @fileoverview The reader of the development banks' debarments, run through its
 * ingester with the network stubbed: what a row becomes, what leaves its title, how
 * entries are keyed, and the damaged answers that must yield nothing. The rows are
 * the publisher's own.
 * @module tests/services/mdb-ingest.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { buildMdbIngester } from '@/services/screening/mdb-ingest.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import {
  entryId,
  MDB_ROW,
  type MdbRow,
  mdbDocument,
  responses,
} from './_documents/mdb_debarred.js';
import { freshService, type SeededService } from './_helpers.js';
import { expectLinearTime } from './_linear-time.js';

afterEach(() => vi.unstubAllGlobals());

/** What one harvest of `body` yielded, and the error that ended it. */
async function harvest(body: string) {
  vi.stubGlobal('fetch', async () => new Response(body));
  const ingester = buildMdbIngester(getServerConfig());
  const entries: NormalizedDesignation[] = [];
  let error: unknown;
  try {
    for await (const entry of ingester.harvest(new AbortController().signal)) entries.push(entry);
  } catch (err) {
    error = err;
  }
  return { entries, error, report: ingester.report() };
}

const row = (over: Partial<MdbRow>): MdbRow => ({ ...MDB_ROW, ...over });

async function entriesOf(...rows: MdbRow[]): Promise<NormalizedDesignation[]> {
  const { entries, error } = await harvest(mdbDocument(rows));
  expect(error).toBeUndefined();
  return entries;
}

/** Two measures the Asian Development Bank took against one man on one day. */
const SHARIFOV: readonly [MdbRow, MdbRow] = [
  row({
    _id: 100149,
    Title: 'Mr. Jamshed Sharifov ',
    Entity: 'Individual',
    Nationality: 'Tajikistan',
    Country: ' Tajikistan',
    From: '2025-04-25 00:00:00.000000000',
    To: '2031-04-25 00:00:00',
    Source: 'ADB cross debarment',
    'Tipo de sancion del BID': 'Debarment',
  }),
  row({
    _id: 100150,
    Title: 'Mr. Jamshed Sharifov ',
    Entity: 'Individual',
    Nationality: 'Tajikistan',
    Country: ' Afghanistan',
    From: '2025-04-25 00:00:00.000000000',
    To: '2030-04-25 00:00:00',
    Source: 'ADB cross debarment',
  }),
];

describe('the development banks’ debarments', () => {
  it('requests the configured address and reads a row', async () => {
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(url);
      return new Response(responses.get(url));
    });
    const ingester = buildMdbIngester(getServerConfig());
    const entries: NormalizedDesignation[] = [];
    for await (const entry of ingester.harvest(new AbortController().signal)) entries.push(entry);

    expect(requested).toEqual([...responses.keys()]);
    expect(entries).toEqual([
      {
        id: `mdb_debarred:${entryId}`,
        source: 'mdb_debarred',
        sourceEntryId: entryId,
        primaryName: 'Idmon Engineering and Construction Company Limited',
        entityType: 'organization',
        program: 'WBG cross debarment',
        designationDate: '2026-10-30',
        payload: {
          aliases: [],
          addresses: [],
          datesOfBirth: [],
          identifiers: [],
          nationalities: ['Nigeria'],
          features: [
            { type: 'To', value: '2030-10-19' },
            { type: 'Tipo de sancion del BID', value: 'Debarment w/ conditional release' },
            { type: 'Prohibited Practice', value: 'Fraud' },
            { type: 'Country', value: 'Nigeria' },
          ],
        },
      },
    ]);
    expect(ingester.report()).toEqual({
      source: 'mdb_debarred',
      accepted: 1,
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
  });

  it('keeps a letter of reprimand and its past end date as published', async () => {
    const [entry] = await entriesOf(
      row({
        Title: 'Lucília dos Santos Mercês (“LUCÍLIA MERCÊS”)',
        Entity: 'Individual',
        Nationality: 'Brazil',
        Country: ' Brazil',
        From: '2023-11-01 00:00:00.000000000',
        To: '2023-11-01 00:00:00',
        'Prohibited Practice': ' Corruption, Fraud',
        Source: 'IDB',
        'Tipo de sancion del BID': 'Letter of reprimand',
        'IDB Sanction Source': 'SCOM',
        'Other Name': 'Sanctions Committee',
      }),
    );
    expect(entry).toMatchObject({
      sourceEntryId: 'idb-2023-11-01-lucilia-dos-santos-merces-lucilia-merces',
      entityType: 'person',
      program: 'IDB',
      designationDate: '2023-11-01',
    });
    // The deciding body is not another name of the party's.
    expect(entry?.payload.aliases).toEqual([]);
    expect(entry?.payload.features).toEqual([
      { type: 'To', value: '2023-11-01' },
      { type: 'Tipo de sancion del BID', value: 'Letter of reprimand' },
      { type: 'Prohibited Practice', value: 'Corruption, Fraud' },
      { type: 'Country', value: 'Brazil' },
      { type: 'IDB Sanction Source', value: 'SCOM' },
      { type: 'IDB Sanction Source', value: 'Sanctions Committee' },
    ]);
  });

  it('reads words and blanks it does not know', async () => {
    const blank = { ...row({ Entity: 'Consortium', To: 'Permanent', Country: '' }) };
    const [entry] = await entriesOf({ ...blank, Nationality: null as unknown as string });
    expect(entry?.entityType).toBe('unknown');
    expect(entry?.payload.nationalities).toEqual([]);
    expect(entry?.payload.features?.map(({ type, value }) => `${type}: ${value}`)).toEqual([
      'To: Permanent',
      'Tipo de sancion del BID: Debarment w/ conditional release',
      'Prohibited Practice: Fraud',
    ]);
  });

  it.each(['2026-10-30', '2026-10-30T00:00:00', '2026-10-30 00:00:00'])(
    'keys an entry the same whichever way the day is written: %j',
    async (From) => {
      expect((await entriesOf(row({ From })))[0]?.sourceEntryId).toBe(entryId);
    },
  );
});

describe('a title', () => {
  interface Reading {
    aliases?: string[];
    identifiers?: { type: string; value: string }[];
    name: string;
  }
  async function read(Title: string): Promise<Reading & { kept: string[] }> {
    const [entry] = await entriesOf(row({ Title }));
    const { aliases = [], features, identifiers = [] } = entry?.payload ?? {};
    return {
      name: entry?.primaryName ?? '',
      ...(aliases.length > 0
        ? { aliases: aliases.map(({ name, nameType }) => `${nameType} ${name}`) }
        : {}),
      ...(identifiers.length > 0 ? { identifiers } : {}),
      kept: features?.filter(({ type }) => type === 'Title').map(({ value }) => value) ?? [],
    };
  }

  it.each<[string, Reading]>([
    [
      'Elmcrest Group Limited, Formerly known as Landmarc Limited',
      { name: 'Elmcrest Group Limited', aliases: ['fka Landmarc Limited'] },
    ],
    [
      'Xinjinzhu Landscaping Co., Ltd., f/k/a Henan Xinjinzhu Landscaping Co., Ltd.',
      {
        name: 'Xinjinzhu Landscaping Co., Ltd.',
        aliases: ['fka Henan Xinjinzhu Landscaping Co., Ltd.'],
      },
    ],
    [
      'Multistar Holdings Limited (Formerly Multi-Con Systems PTE Ltd.)',
      { name: 'Multistar Holdings Limited', aliases: ['fka Multi-Con Systems PTE Ltd.'] },
    ],
    [
      'A2Z Infra Engineering Limited (Previously known as A2Z Maintenance & Engineering Services Limited)',
      {
        name: 'A2Z Infra Engineering Limited',
        aliases: ['fka A2Z Maintenance & Engineering Services Limited'],
      },
    ],
    [
      'Flowbird Transport Limited (formerly operating as: Parkeon Transit Limited)',
      { name: 'Flowbird Transport Limited', aliases: ['fka Parkeon Transit Limited'] },
    ],
    [
      'Joram Opala Otieno (a.k.a. Joram Opala)',
      { name: 'Joram Opala Otieno', aliases: ['aka Joram Opala'] },
    ],
    [
      'Mr. Peter Lee (also know as Mr. Li Yi)',
      { name: 'Mr. Peter Lee', aliases: ['aka Mr. Li Yi'] },
    ],
    [
      'J.M. Comércio de Equipamentos Ltda. (Currently doing business as ‘Pick Up’)',
      { name: 'J.M. Comércio de Equipamentos Ltda.', aliases: ['aka ‘Pick Up’'] },
    ],
    // A labelled bracket goes, and the bare one after it stays.
    [
      'Ecograph LLC (a.k.a. Ecography Company) (Ecograph)',
      { name: 'Ecograph LLC (Ecograph)', aliases: ['aka Ecography Company'] },
    ],
    // A bracket inside a labelled one belongs to it.
    [
      'MetaFlow Inc. (formerly known as CompuAids Inc. (doing business as (dba) ESS Group))',
      {
        name: 'MetaFlow Inc.',
        aliases: ['fka CompuAids Inc. (doing business as (dba) ESS Group)'],
      },
    ],
    [
      'Baxodir Log’on Teksil (TIN No. 304332224)',
      { name: 'Baxodir Log’on Teksil', identifiers: [{ type: 'TIN No.', value: '304332224' }] },
    ],
    [
      'Royal Garden Home Co., Ltd. (Reg. No. 0205556035570)',
      {
        name: 'Royal Garden Home Co., Ltd.',
        identifiers: [{ type: 'Reg. No.', value: '0205556035570' }],
      },
    ],
    [
      'Invepar Construtora Ltda. (CNPJ: 20. 182.043/0001-42)',
      {
        name: 'Invepar Construtora Ltda.',
        identifiers: [{ type: 'CNPJ', value: '20. 182.043/0001-42' }],
      },
    ],
    // The name again in its own script, bracketed or not. One bracket here closes full-width.
    [
      'JiangNeng Philippines Branch (浙江江能建设有限公司菲律宾分公司）',
      { name: 'JiangNeng Philippines Branch', aliases: ['aka 浙江江能建设有限公司菲律宾分公司'] },
    ],
    [
      'ALIANS-TSENTRBUD LLC ТОВ"АЛЬЯНС-ЦЕНТРБУД"',
      { name: 'ALIANS-TSENTRBUD LLC', aliases: ['aka ТОВ"АЛЬЯНС-ЦЕНТРБУД"'] },
    ],
    ['SUNVIN 22 LLC ТОВ "САНВІН 22"', { name: 'SUNVIN 22 LLC', aliases: ['aka ТОВ "САНВІН 22"'] }],
    // Every kind in one title.
    [
      'Hebei Group (Ningbo) Co., Ltd. (河北有限公司) (TIN 304332224), formerly Hebei Works',
      {
        name: 'Hebei Group (Ningbo) Co., Ltd.',
        aliases: ['fka Hebei Works', 'aka 河北有限公司'],
        identifiers: [{ type: 'TIN', value: '304332224' }],
      },
    ],
  ])('gives up what it labels: %j', async (title, reading) => {
    expect(await read(title)).toEqual({ ...reading, kept: [title] });
  });

  it.each([
    'Constructora Citeco (CITECO)',
    'Construtora OAS LLC (Qatar)',
    'Ernst & Young LLP (“EY Kenya”)',
    'Software Development Joint Stock Company ("CadPro., Jsc.")',
    'Egis Water and Maritime (but only for its business operations in the Water and Sanitation Sector)',
    'Groupe DEC S.A. / DEC Group Inc.',
    'Ruth Eli Cuarezma Fuentes c/o Coronado Ingenieros S.A.',
    'Henan Geological and Mining Construction Engineering (Group) Co., Ltd.',
    'International Epirotic Construction and Trading S.A., D.I.T.E. S.A. (D.I.T.E.)',
    // The publisher cut this one at its bracket.
    'Marabef Global Limited (',
    'Farad dos Santos Mercês (“FARAD MERCÊS)',
    // Letters of the name's own alphabet that are not A to Z, and a modifier inside a word.
    '“Interyer Inşaat” Məhdud Məsuliyyətli Cəmiyyəti',
    'Oʻzbekiston Qurilish',
    // A number, or a label's first letters, with no label.
    'Pars Tableau (Branch 2)',
    'Fictional Works (Alsol Known)',
    // Nothing is left to be the name.
    '(formerly Hebei Works)',
    'ТОВ "ЕФЕ БЕТОН"',
  ])('stays whole: %j', async (title) => {
    expect(await read(title)).toEqual({ name: title, kept: [] });
  });

  it.each<[string, string]>([
    ['brackets that never close', '('],
    ['pairs of brackets', '()'],
    ['labels after commas', ', formerly '],
    ['a label and a bracket', ', formerly ('],
    ['digits and separators', '1 '],
    ['two scripts by turns', 'aб'],
  ])(
    'is read in linear time: %s',
    async (_case, unit) => {
      const build = (length: number) => {
        const run = unit.repeat(Math.ceil(length / unit.length));
        return mdbDocument([
          row({ Title: `Works ${run}` }),
          row({ Title: `Works (${run})` }),
          row({ Title: `Works (TIN No. 1${run}x)` }),
        ]);
      };
      await expectLinearTime(harvest, build, 40_000, 1_000);
    },
    0,
  );
});

describe('an entry ID', () => {
  it('tells apart two measures against one party from one day by what each says', async () => {
    const ids = (await entriesOf(...SHARIFOV)).map((entry) => entry.sourceEntryId);
    for (const id of ids) {
      expect(id).toMatch(/^adb-2025-04-25-mr-jamshed-sharifov-[0-9a-f]{8}$/);
    }
    expect(new Set(ids).size).toBe(2);
  });

  it('survives renumbering and reordering', async () => {
    const rows = [
      ...SHARIFOV,
      MDB_ROW,
      row({ Title: 'Constructora Citeco (CITECO)', Source: 'IDB' }),
    ];
    const byContent = (entries: NormalizedDesignation[]) =>
      new Map(entries.map(({ id, ...entry }) => [id, entry]));
    const before = byContent(await entriesOf(...rows));
    const after = byContent(
      await entriesOf(...rows.toReversed().map((each, i) => ({ ...each, _id: 200_000 + i }))),
    );
    expect(before.size).toBe(4);
    expect(after).toEqual(before);
  });

  it('is given once to a row repeated in every column but its number', async () => {
    const entries = await entriesOf(MDB_ROW, row({ _id: 7 }), row({ _id: 8, Country: 'Nigeria ' }));
    expect(entries.map((entry) => entry.sourceEntryId)).toEqual([entryId]);
  });
});

describe('an answer that is not the whole list', () => {
  const ROWS = Array.from({ length: 120 }, (_, i) =>
    row({ _id: i, Title: `Fictional Works ${i}` }),
  );
  const WHOLE = mdbDocument(ROWS);
  const every = (change: (each: MdbRow, index: number) => object) => mdbDocument(ROWS.map(change));

  it('loads as published, with a column added', async () => {
    const { entries, error } = await harvest(every((each) => ({ ...each, Notes: 'x' })));
    expect(error).toBeUndefined();
    expect(entries).toHaveLength(120);
    expect(entries).toEqual((await harvest(WHOLE)).entries);
  });

  it.each<[string, string, RegExp]>([
    ['is cut at half', WHOLE.slice(0, WHOLE.length / 2), /not JSON, or was cut/],
    ['lacks its last byte', WHOLE.slice(0, -1), /not JSON, or was cut/],
    ['is empty', '', /not JSON, or was cut/],
    [
      'is an HTML page',
      '<!DOCTYPE html><html><body>Checking your browser</body></html>',
      /not JSON/,
    ],
    [
      'reports a failure',
      '{"success":false,"error":{"__type":"Not Found Error"}}',
      /not the one expected at success/,
    ],
    ['is another JSON document', '[]', /not the one expected/],
    ['holds no rows', mdbDocument([]), /the document holds no entry/],
    ['holds as many rows as it can', mdbDocument(ROWS, 120), /holds 120 rows, as many as it can/],
    [
      'holds 32,000 rows',
      mdbDocument(Array.from({ length: 32_000 }, (_, i) => row({ _id: i, Title: `T${i}` }))),
      /holds 32000 rows, as many as it can/,
    ],
    [
      'writes its dates another way',
      every((each) => ({ ...each, From: '30/10/2026' })),
      /expected at result\.records\.0\.From: not a date/,
    ],
    [
      'gives one row a day that does not exist',
      every((each, i) => (i === 5 ? { ...each, From: '2026-02-30 00:00:00' } : each)),
      /expected at result\.records\.5\.From: not a date/,
    ],
    [
      'gives one row a time of day',
      every((each, i) => (i === 5 ? { ...each, From: '2026-02-20 23:00:00' } : each)),
      /expected at result\.records\.5\.From: not a date/,
    ],
    [
      'gives no title on one row in ten',
      every((each, i) => (i % 10 ? each : { ...each, Title: ' ' })),
      /12 of 120 records have no key or no name/,
    ],
    ...Object.keys(MDB_ROW).map((column): [string, string, RegExp] => [
      `has no ${column} column`,
      every((each) => Object.fromEntries(Object.entries(each).filter(([key]) => key !== column))),
      new RegExp(`expected at result\\.records\\.0\\.${column}: `),
    ]),
  ])('yields nothing when it %s', async (_case, body, message) => {
    const { entries, error, report } = await harvest(body);
    expect(entries).toEqual([]);
    expect(error).toMatchObject({
      message: expect.stringMatching(message),
      data: { source: 'mdb_debarred', reason: 'layout_changed' },
    });
    expect(report.accepted).toBe(0);
  });

  it('drops and counts one row in a hundred that has no title or no bank', async () => {
    const noTitle = await harvest(every((each, i) => (i ? each : { ...each, Title: ' ' })));
    expect(noTitle.entries).toHaveLength(119);
    expect(noTitle.report.rejected).toEqual({ missingIdentifier: 0, unusableName: 1 });
    const noBank = await harvest(every((each, i) => (i ? each : { ...each, Source: '' })));
    expect(noBank.entries).toHaveLength(119);
    expect(noBank.report.rejected).toEqual({ missingIdentifier: 1, unusableName: 0 });
  });
});

describe('screening the stored list', () => {
  let seeded: SeededService;

  beforeEach(async () => {
    seeded = await freshService();
    await seeded.service.ingestDesignations(
      await entriesOf(
        MDB_ROW,
        ...SHARIFOV,
        row({
          Title:
            'China National Technical Import & Export Corporation (中国技术进出口集团有限公司)',
        }),
        row({ Title: 'Elmcrest Group Limited, Formerly known as Landmarc Limited' }),
        row({ Title: 'Baxodir Log’on Teksil (TIN No. 304332224)' }),
        row({ Title: 'Constructora Citeco (CITECO)' }),
      ),
    );
  });
  afterEach(() => seeded.cleanup());

  it.each<[string, string, string, string]>([
    ['Idmon Engineering and Construction Company Limited', 'exact', 'primary', 'Idmon Engineering'],
    [
      'China National Technical Import & Export Corporation',
      'exact',
      'primary',
      'China National Technical',
    ],
    ['中国技术进出口集团有限公司', 'exact', 'aka', 'China National Technical'],
    ['Landmarc Limited', 'exact', 'fka', 'Elmcrest Group Limited'],
    ['CITECO', 'strong', 'primary', 'Constructora Citeco (CITECO)'],
  ])('finds %j as a %s hit on the %s name', async (query, matchType, nameType, primaryName) => {
    const { hits } = await seeded.service.screenName(
      { query, matchMode: 'strict', entityType: 'any', sources: ['mdb_debarred'], limit: 5 },
      createMockContext(),
    );
    expect(hits).toMatchObject([
      { matchType, matchedNameType: nameType, primaryName: expect.stringContaining(primaryName) },
    ]);
  });

  it('finds both measures against one party', async () => {
    const { hits } = await seeded.service.screenName(
      {
        query: 'Jamshed Sharifov',
        matchMode: 'strict',
        entityType: 'person',
        sources: ['mdb_debarred'],
        limit: 5,
      },
      createMockContext(),
    );
    expect(hits.map((hit) => hit.matchType)).toEqual(['strong', 'strong']);
    const ends = await Promise.all(
      hits.map(async ({ sourceEntryId }) => {
        const found = await seeded.service.resolveDesignation('mdb_debarred', sourceEntryId);
        if (found.kind !== 'found') throw new Error(`no entry ${sourceEntryId}`);
        return found.designation.payload.features?.find(({ type }) => type === 'To')?.value;
      }),
    );
    expect(ends.toSorted()).toEqual(['2030-04-25', '2031-04-25']);
  });

  it.each(['304332224', 'TIN 304332224'])('finds a party by its tax number: %j', async (value) => {
    const hits = await seeded.service.screenIdentifier({
      value,
      type: 'any',
      sources: ['mdb_debarred'],
    });
    expect(hits).toMatchObject([
      {
        primaryName: 'Baxodir Log’on Teksil',
        matchedIdentifiers: [{ type: 'TIN No.', value: '304332224' }],
      },
    ]);
  });
});
