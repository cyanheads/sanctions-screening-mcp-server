/**
 * @fileoverview The reader of the parties named in Regulation (EU) No 833/2014, run
 * through its ingester with the network stubbed: which text it asks for, what each
 * form of entry becomes, and the damaged texts that must yield nothing. The rows are
 * the regulation's own, trimmed.
 * @module tests/services/eu833-ingest.test
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { buildEu833Ingester } from '@/services/screening/eu833-ingest.js';
import type { PreviousHarvest } from '@/services/screening/sanctions-ingest.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import {
  amended,
  amendedRow,
  annex,
  type Cell,
  COUNTRY_TABLE,
  corrected,
  countryAnnex,
  entryId,
  euText,
  LEGAL_PERSONS,
  line,
  MILITARY_COLUMNS,
  REQUIRED_ANNEXES,
  responses,
  row,
  TEXT_PATH,
  TEXT_URL,
  table,
  VERSIONS_URL,
  VESSEL_COLUMNS,
  versionsAnswer,
} from './_documents/eu_833.js';
import { freshService, type SeededService } from './_helpers.js';
import { expectLinearTime } from './_linear-time.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** What one harvest yielded, and the error that ended it. `previous` is what the last one stored. */
async function harvest(config = getServerConfig(), previous?: PreviousHarvest) {
  const ingester = buildEu833Ingester(config);
  const entries: NormalizedDesignation[] = [];
  let error: unknown;
  try {
    const harvested = ingester.harvest(new AbortController().signal, previous);
    for await (const entry of harvested) entries.push(entry);
  } catch (err) {
    error = err;
  }
  return { entries, error, report: ingester.report() };
}

/** Harvest `text`, the lookup answered as in {@link responses}. */
function harvestText(text: string) {
  vi.stubGlobal(
    'fetch',
    async (url: string) => new Response(url === VERSIONS_URL ? responses.get(url) : text),
  );
  return harvest();
}

/** A whole text whose annexes are the required ones, `over` in place of or after them. */
const withAnnexes = (over: Readonly<Record<string, string>>) =>
  euText(Object.values({ ...REQUIRED_ANNEXES, ...over }));

/** A whole text with extra enacting-article HTML inserted before the first annex. */
const withArticles = (articles: string, over: Readonly<Record<string, string>> = {}) =>
  withAnnexes(over).replace(
    '<p class="title-article-norm">Article 5h</p>',
    `<p class="title-article-norm">Article 5h</p>\n${articles}`,
  );

/** Remove one `ANNEX <N>` title paragraph, leaving its heading and body to merge into the annex before it. */
const withoutAnnexTitle = (text: string, number: string) =>
  text.replace(`<p class="title-annex-1" id="id-${number}">ANNEX ${number}</p>`, '');

/** The entries a text yields, by entry ID. */
async function entriesOf(over: Readonly<Record<string, string>>) {
  const { entries, error } = await harvestText(withAnnexes(over));
  expect(error).toBeUndefined();
  return new Map(entries.map((entry) => [entry.sourceEntryId, entry]));
}

const military = (...rows: readonly string[]) =>
  annex(
    'IV',
    'List of natural or legal persons, entities or bodies, referred to in Articles 2(7), 2a(7) and 2b(1)',
    table(MILITARY_COLUMNS, ...rows),
  );
const vessels = (...rows: readonly string[]) =>
  annex('XLII', 'List of vessels referred to in Article 3s', table(VESSEL_COLUMNS, ...rows));
const vessel = (number: string, name: Cell, imo = '9179842') =>
  row(number, name, imo, 'Article 3s(2), point (g): are owned by listed persons.', '25.6.2024');

/** The entry one Annex IV row becomes. */
async function militaryEntry(...cells: Cell[]) {
  const entries = await entriesOf({ IV: military(row('41.', ...cells)) });
  return entries.get('annex-iv-41') as NormalizedDesignation;
}

describe('which text is read', () => {
  it('asks for the versions, then for the newest text, over HTTPS', async () => {
    const requests: { accept: unknown; url: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      requests.push({ url, accept: init.headers.Accept });
      expect(init.headers['User-Agent']).toBe('sanctions-screening-mcp-server');
      return new Response(responses.get(url));
    });
    const { entries, report } = await harvest();

    expect(requests).toEqual([
      { url: VERSIONS_URL, accept: 'application/sparql-results+json' },
      { url: TEXT_URL, accept: 'application/xhtml+xml' },
    ]);
    expect(entries.map((entry) => entry.sourceEntryId)).toContain(entryId);
    expect(report).toEqual({
      source: 'eu_833',
      accepted: 5,
      publishedAt: '2024-06-25',
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
  });

  it.each([
    ['the day before a version takes effect', '2026-11-26T23:59:59Z', '/july'],
    ['the day it takes effect', '2026-11-27T00:00:00Z', '/november'],
  ])('leaves out a version dated in the future: %s', async (_case, now, path) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(new URL(url).pathname);
      return new Response(
        url === VERSIONS_URL
          ? versionsAnswer({
              '02014R0833-20260724': '/july',
              '02014R0833-20270125': '/january',
              '02014R0833-20261127': '/november',
              '02014R0269-20261120': '/another-act',
              '02014R0833-20260717': '/early-july',
            })
          : euText(),
      );
    });
    expect((await harvest()).error).toBeUndefined();
    expect(requested).toEqual(['/webapi/rdf/sparql', path]);
  });

  it('reads both from the configured address', async () => {
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(url.replace(/\?.*$/, ''));
      return new Response(requested.length === 1 ? responses.get(VERSIONS_URL) : euText());
    });
    await harvest({ ...getServerConfig(), euPublicationsBaseUrl: 'https://mirror.test/eu/' });
    expect(requested).toEqual([
      'https://mirror.test/eu/webapi/rdf/sparql',
      `https://mirror.test/eu${TEXT_PATH}`,
    ]);
  });

  it.each([
    ['only versions of the future', versionsAnswer({ '02014R0833-29990101': '/later' })],
    ['no version', versionsAnswer({})],
    ['another form', JSON.stringify({ results: [] })],
    ['a page with status 200', '<!DOCTYPE html><html><body>Checking your browser</body></html>'],
    ['nothing', ''],
  ])('fails when the lookup answers with %s, and asks for no text', async (_case, answer) => {
    const fetch = vi.fn(async () => new Response(answer));
    vi.stubGlobal('fetch', fetch);
    const { entries, error } = await harvest();
    expect(entries).toEqual([]);
    expect(error).toMatchObject({ data: { source: 'eu_833', reason: 'layout_changed' } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('fails without asking for the text when the newest version is older than the stored one', async () => {
    const fetch = vi.fn(async (url: string) => new Response(responses.get(url)));
    vi.stubGlobal('fetch', fetch);
    const { entries, error, report } = await harvest(undefined, { publishedAt: '2024-06-26' });
    expect(entries).toEqual([]);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message:
        'eu_833: the newest text the version lookup names is dated 2024-06-25, older than the stored one, dated 2024-06-26, which is kept.',
      data: { source: 'eu_833', reason: 'older_document' },
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([VERSIONS_URL]);
    expect(report).toEqual({
      source: 'eu_833',
      accepted: 0,
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
  });

  it('counts no version of the future as the newest it compares', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-31T00:00:00Z') });
    const versions = { '02014R0833-20261127': '/november', '02014R0833-20270125': '/january' };
    vi.stubGlobal('fetch', async () => new Response(versionsAnswer(versions)));
    const { error } = await harvest(undefined, { publishedAt: '2026-12-18' });
    expect(error).toMatchObject({ message: expect.stringContaining('dated 2026-11-27, older') });
  });

  it.each<[string, PreviousHarvest | undefined]>([
    ['of the same date', { publishedAt: '2024-06-25' }],
    ['of an earlier date', { publishedAt: '2024-06-24' }],
    ['whose date is unknown', {}],
    ['that does not exist', undefined],
  ])('reads the text over a stored one %s', async (_case, previous) => {
    vi.stubGlobal('fetch', async (url: string) => new Response(responses.get(url)));
    const { entries, error } = await harvest(undefined, previous);
    expect(error).toBeUndefined();
    expect(entries).toHaveLength(5);
  });

  it('retries a transient failure of either request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let calls = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      calls += 1;
      return calls % 2 === 1
        ? new Response('busy', { status: 503 })
        : new Response(responses.get(url));
    });
    const run = harvest();
    await vi.advanceTimersByTimeAsync(30_000);
    const { entries, error } = await run;
    expect(error).toBeUndefined();
    expect(entries).toHaveLength(5);
    expect(calls).toBe(4);
  });

  it('never follows a redirect, which could lead to an address without HTTPS', async () => {
    const requested: string[] = [];
    const server = createServer((request, response) => {
      const path = request.url?.replace(/\?.*$/, '') ?? '';
      requested.push(path);
      if (path === TEXT_PATH) response.writeHead(303, { location: '/redirected' }).end();
      else response.end(path === '/redirected' ? euText() : responses.get(VERSIONS_URL));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const { entries, error } = await harvest({
        ...getServerConfig(),
        euPublicationsBaseUrl: `http://127.0.0.1:${port}`,
      });
      expect(entries).toEqual([]);
      expect(error).toMatchObject({ code: JsonRpcErrorCode.InvalidRequest, data: { status: 303 } });
      expect(requested).toEqual(['/webapi/rdf/sparql', TEXT_PATH]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('what an entry becomes', () => {
  it('reads a military end-user with its names, numbers, and addresses', async () => {
    expect((await entriesOf({})).get('annex-iv-1')).toEqual({
      id: 'eu_833:annex-iv-1',
      source: 'eu_833',
      sourceEntryId: 'annex-iv-1',
      primaryName: 'JSC Sirius',
      // The annex covers natural and legal persons, and no row says which.
      entityType: 'unknown',
      program: 'Annex IV: export ban on dual-use and Annex VII goods and technology',
      legalBasis: 'Regulation (EU) No 833/2014, Articles 2(7), 2a(7) and 2b(1)',
      designationDate: '2014-09-12',
      payload: {
        aliases: [
          {
            name: 'Открытое Акционерное Общество «Концерн «Сириус» (ОАО «Концерн «Сириус»)',
            nameType: 'aka',
          },
          { name: 'JSC Concern Sirius', nameType: 'aka' },
          { name: 'Kontsern Sirius', nameType: 'aka' },
        ],
        addresses: [
          { full: '119435, Moscow, Pirogovskaya M. Str., 18, Building 1, Russian Federation' },
        ],
        identifiers: [
          { type: 'Phone Number', value: '+ 7 (495) 926-78-9' },
          { type: 'Phone Number', value: '+ 7 (495) 772-42-82' },
          { type: 'Phone Number', value: '+ 7 (926) 998-67-10' },
          { type: 'Website', value: 'www.con-sirius.ru' },
          { type: 'Website', value: 'http://rostec.ru/about/company/341' },
          { type: 'Registration number', value: '7704730655 (Tax ID/INN)' },
        ],
        datesOfBirth: [],
        nationalities: [],
        features: [],
      },
    });
  });

  it('reads a vessel, its application date never as its designation date', async () => {
    expect((await entriesOf({})).get('annex-xlii-1')).toEqual({
      id: 'eu_833:annex-xlii-1',
      source: 'eu_833',
      sourceEntryId: 'annex-xlii-1',
      primaryName: 'Angara',
      entityType: 'vessel',
      program: 'Annex XLII: port access and services ban',
      legalBasis: 'Regulation (EU) No 833/2014, Article 3s',
      payload: {
        aliases: [],
        addresses: [],
        identifiers: [{ type: 'IMO Number', value: '9179842' }],
        datesOfBirth: [],
        nationalities: [],
        features: [
          {
            type: 'Grounds for inclusion',
            value:
              'Article 3s(2), point (a): transport goods and technology used in the defence sector',
          },
          { type: 'Date of application', value: '2024-06-25' },
        ],
      },
    });
  });

  it.each<[string, readonly string[], string, string[]]>([
    ['on one line', ['Kavya (formerly Hana)'], 'Kavya', ['Hana']],
    ['on the next line', ['N Cerna', '(formerly Canis Power)'], 'N Cerna', ['Canis Power']],
    [
      'two of them',
      ['Apar', '(formerly Feng Shou; Andromeda Star)'],
      'Apar',
      ['Feng Shou', 'Andromeda Star'],
    ],
    ['the bracket left open', ['Quartanus (formerly Morpheus'], 'Quartanus', ['Morpheus']],
    ['as `ex`', ['STORMBRINGER (ex KRITI VIGOR)'], 'STORMBRINGER', ['KRITI VIGOR']],
    // `Ex` in a name is part of it, and so is a bracket that says anything else.
    ['none', ['Kama (Ex Works)'], 'Kama (Ex Works)', []],
    ['none, a country', ['VTB Bank (Belarus)'], 'VTB Bank (Belarus)', []],
  ])('reads former names %s', async (_case, cell, name, former) => {
    const entry = (await entriesOf({ XLII: vessels(vessel('7.', cell)) })).get('annex-xlii-7');
    expect(entry?.primaryName).toBe(name);
    expect(entry?.payload.aliases).toEqual(
      former.map((alias) => ({ name: alias, nameType: 'fka' })),
    );
  });

  it.each<[string, readonly string[], string, string[]]>([
    [
      'a label run on inside the first line',
      [
        'Yilufa Electronics Ltd. Local name: 深圳市亿路发科技有限公司',
        'A.k.a: Yilufa Electronics Limited',
      ],
      'Yilufa Electronics Ltd.',
      ['深圳市亿路发科技有限公司', 'Yilufa Electronics Limited'],
    ],
    [
      'a label run on inside a later line',
      ['Dielkom LLC', 'Local name: ООО «Диэлком» A.k.a: OOO Dielkom'],
      'Dielkom LLC',
      ['ООО «Диэлком»', 'OOO Dielkom'],
    ],
    [
      'a name that wraps',
      [
        'JSC SEZ Alabuga',
        'A.k.a: JSC “Alabuga”; Alabuga Special',
        'Economic Zone (SEZ); AO OEZ PPT Alabuga',
      ],
      'JSC SEZ Alabuga',
      ['JSC “Alabuga”', 'Alabuga Special Economic Zone (SEZ)', 'AO OEZ PPT Alabuga'],
    ],
    [
      'an abbreviation on a line of its own',
      ['KTIPM Novosibirsk', 'Local name: Институт Прикладной Микроэлектроники', '(КТИПМ СО РАН)'],
      'KTIPM Novosibirsk',
      ['Институт Прикладной Микроэлектроники (КТИПМ СО РАН)'],
    ],
    [
      'labels of other spellings',
      [
        'Lett Tronic Group Limited',
        'Chinese company name: 樂芯電子集團有限公司',
        'Alsiases: Lett Tronic',
        'a.k.a.: LTG',
      ],
      'Lett Tronic Group Limited',
      ['樂芯電子集團有限公司', 'Lett Tronic', 'LTG'],
    ],
    [
      'an `and` before the last, commas inside names, and a name printed twice',
      ['Skoltech', 'A.k.a: Institute of Science, Technology; and Skoltech JSC; Skoltech JSC'],
      'Skoltech',
      ['Institute of Science, Technology', 'Skoltech JSC'],
    ],
    // The first line is the name even with a colon in it.
    [
      'a colon inside the name',
      ['Ilyushin Branch: Myasishcheva Plant', 'A.k.a: Myasishcheva EMZ'],
      'Ilyushin Branch: Myasishcheva Plant',
      ['Myasishcheva EMZ'],
    ],
  ])('reads other names with %s', async (_case, cell, name, aliases) => {
    const entry = await militaryEntry(cell, '', '15.3.2022');
    expect(entry.primaryName).toBe(name);
    expect(entry.payload.aliases).toEqual(
      aliases.map((alias) => ({ name: alias, nameType: 'aka' })),
    );
  });

  it('reads an alias marked as a former name', async () => {
    const cell = ['LLC MC Radioelectronic Technopark RV-1', 'A.k.a.: Geoscan-UFA (former name)'];
    const entry = await militaryEntry(cell, '', '21.5.2025');
    expect(entry.payload.aliases).toEqual([{ name: 'Geoscan-UFA', nameType: 'fka' }]);
  });

  it.each<[string, readonly string[], Partial<NormalizedDesignation['payload']>]>([
    [
      'two numbers divided by a comma after a bracket, a bracket inside one',
      [
        'Registration number: 65627867 (BRN), 2323950 (CRN)',
        'Registration Number: 11996849 (Dubai, Register Number (CBLS)); 22209 (Dubai, License Number)',
      ],
      {
        identifiers: [
          { type: 'Registration number', value: '65627867 (BRN)' },
          { type: 'Registration number', value: '2323950 (CRN)' },
          { type: 'Registration number', value: '11996849 (Dubai, Register Number (CBLS))' },
          { type: 'Registration number', value: '22209 (Dubai, License Number)' },
        ],
      },
    ],
    [
      'an empty label before the real one',
      ['Registration number:', 'Registration number: 6027014643 (Tax ID/INN)'],
      { identifiers: [{ type: 'Registration number', value: '6027014643 (Tax ID/INN)' }] },
    ],
    [
      'a number whose label says which one it is, that label kept',
      ['Registration No. (INN): 5408280603', 'Registration number (OGRN): 1026604933475'],
      {
        identifiers: [
          { type: 'Registration No. (INN)', value: '5408280603' },
          { type: 'Registration number (OGRN)', value: '1026604933475' },
        ],
      },
    ],
    [
      'the short form of the label, and what a registration label can say besides a number',
      ['Registration No.: 7728116275', 'Country of registration: Kyrgyzstan', 'Registration: 2013'],
      {
        identifiers: [{ type: 'Registration number', value: '7728116275' }],
        features: [
          { type: 'Country of registration', value: 'Kyrgyzstan' },
          { type: 'Registration', value: '2013' },
        ],
      },
    ],
    [
      'web addresses divided by `and`, a comma, or a label without its colon',
      [
        'Website https://dcss.ru/',
        'Websites: https://companyamg.ru/ and https://amgcnc.ru/',
        'E-mail: info@in-vent.ru, moscow@in-vent.ru',
      ],
      {
        identifiers: [
          { type: 'Website', value: 'https://dcss.ru/' },
          { type: 'Website', value: 'https://companyamg.ru/' },
          { type: 'Website', value: 'https://amgcnc.ru/' },
          { type: 'Email Address', value: 'info@in-vent.ru' },
          { type: 'Email Address', value: 'moscow@in-vent.ru' },
        ],
      },
    ],
    [
      'phones, a comma inside one kept',
      ['Phone: + 7 (495) 681-16-18, 681-10-39', 'Telephone(s): + 971 4 4473204'],
      {
        identifiers: [
          { type: 'Phone Number', value: '+ 7 (495) 681-16-18, 681-10-39' },
          { type: 'Phone Number', value: '+ 971 4 4473204' },
        ],
      },
    ],
    [
      'two addresses, the second going on to a line of its own',
      ['Address(es): 1 Main Str., Moscow; 2 Side Str., Tver', '(in original: 170100, Г.ТВЕРЬ)'],
      {
        addresses: [
          { full: '1 Main Str., Moscow' },
          { full: '2 Side Str., Tver (in original: 170100, Г.ТВЕРЬ)' },
        ],
      },
    ],
    [
      'what it has no field for, under its own label',
      [
        '197348, St. Petersburg, Aerodromnaya Str., 6',
        'Place of registration: Russian Federation',
        'Date of registration: 17.10.2013',
        'Fax: N/A',
      ],
      {
        features: [
          {
            type: 'Identifying Information',
            value: '197348, St. Petersburg, Aerodromnaya Str., 6',
          },
          { type: 'Place of registration', value: 'Russian Federation' },
          { type: 'Date of registration', value: '2013-10-17' },
        ],
      },
    ],
  ])('reads identifying information with %s', async (_case, cell, expected) => {
    const { payload } = await militaryEntry('Fictional Works', cell, '25.6.2024');
    const { addresses, features, identifiers } = payload;
    expect({ addresses, features, identifiers }).toEqual({
      addresses: [],
      features: [],
      identifiers: [],
      ...expected,
    });
  });

  it('keeps each ground on its own, and a date that starts in the future as a feature', async () => {
    const refineries = annex(
      'XLVII',
      'List of ports and lock and airports as referred to in Article 5ae',
      '<p class="title-gr-seq-level-1">Part A – List of ports and locks in Russia</p>',
      table(
        row('', 'Name', 'Grounds for inclusion', 'Date of application'),
        row(
          '1.',
          'Astrakhan',
          ['Article 5ae(1), point (a):', 'used for the transfer'],
          '25.2.2025',
        ),
      ),
      '<p class="title-gr-seq-level-1">Part D – List of refineries</p>',
      table(
        row('', 'Name', 'Grounds for inclusion', 'Date of application'),
        row(
          '1.',
          ['Kulevi Oil Refinery,', 'Georgia'],
          [
            'Article 5ae(2a), point (a):',
            'used for the refining of crude oil',
            'Article 5ae(2a), point (b):',
            'used to circumvent this Regulation',
          ],
          '25.1.2027',
        ),
      ),
    );
    const entries = await entriesOf({ XLVII: refineries });
    expect(entries.get('annex-xlvii-a-1')?.primaryName).toBe('Astrakhan');
    const refinery = entries.get('annex-xlvii-d-1');
    expect(refinery).toMatchObject({
      primaryName: 'Kulevi Oil Refinery, Georgia',
      entityType: 'unknown',
      program: 'Annex XLVII: transaction ban',
    });
    expect(refinery).not.toHaveProperty('designationDate');
    expect(refinery?.payload.features).toEqual([
      { type: 'Part', value: 'Part D – List of refineries' },
      {
        type: 'Grounds for inclusion',
        value: 'Article 5ae(2a), point (a): used for the refining of crude oil',
      },
      {
        type: 'Grounds for inclusion',
        value: 'Article 5ae(2a), point (b): used to circumvent this Regulation',
      },
      { type: 'Date of application', value: '2027-01-25' },
    ]);
  });

  it('reads the annexes that are plain lists, numbered or not', async () => {
    const gridItem = (number: number, name: string) =>
      `<div class="grid-container grid-list"><div class="list grid-list-column-1"><span>${number}. </span></div><div class="grid-list-column-2">${line(name)}</div></div>`;
    const item = (name: string) => `<div class="list">${name}</div>`;
    const numbered = (number: number, name: string) =>
      `<div><p class="norm">${number}.<span style="word-spacing: 21pt"> </span>${name}</p></div>`;
    const part = (letter: string) =>
      `<p class="title-gr-seq-level-1"><span class="norm">Part ${letter}</span></p>`;
    const entries = await entriesOf({
      III: annex(
        'III',
        `${LEGAL_PERSONS} Article 5(1)(a)`,
        amended('B'),
        gridItem(1, 'SBERBANK'),
        gridItem(2, 'VNESHECONOMBANK (VEB)'),
        amended('M36'),
      ),
      XII: annex(
        'XII',
        `${LEGAL_PERSONS} Article 5(2)`,
        item('Alfa Bank;'),
        item('Bank Rossiya; and'),
        item('Promsvyazbank'),
      ),
      XV: annex(
        'XV',
        `${LEGAL_PERSONS} article 2f`,
        item('RT- Russia Today English'),
        amended('M20'),
        item('NTV/NTV Mir'),
      ),
      XIX: annex(
        'XIX',
        `${LEGAL_PERSONS} Article 5aa`,
        part('A'),
        numbered(9, 'ROSTEC (RUSSIAN TECHNOLOGIES STATE CORPORATION)'),
        part('B'),
        numbered(1, 'RUSSIAN MARITIME REGISTER of SHIPPING (RMRS)'),
      ),
    });
    const listed = [...entries.values()]
      .filter(({ program }) => /^Annex (?:III|XII|XV|XIX):/.test(program ?? ''))
      .map(({ sourceEntryId, primaryName, program, legalBasis, entityType }) => [
        sourceEntryId,
        primaryName,
        program,
        legalBasis?.replace('Regulation (EU) No 833/2014, ', ''),
        entityType,
      ]);
    const lending = 'capital-market and lending restrictions';
    expect(listed).toEqual([
      ['annex-iii-1', 'SBERBANK', `Annex III: ${lending}`, 'Article 5(1)(a)', 'organization'],
      [
        'annex-iii-2',
        'VNESHECONOMBANK (VEB)',
        `Annex III: ${lending}`,
        'Article 5(1)(a)',
        'organization',
      ],
      ['annex-xii-alfa-bank', 'Alfa Bank', `Annex XII: ${lending}`, 'Article 5(2)', 'organization'],
      [
        'annex-xii-bank-rossiya',
        'Bank Rossiya',
        `Annex XII: ${lending}`,
        'Article 5(2)',
        'organization',
      ],
      [
        'annex-xii-promsvyazbank',
        'Promsvyazbank',
        `Annex XII: ${lending}`,
        'Article 5(2)',
        'organization',
      ],
      [
        'annex-xv-rt-russia-today-english',
        'RT- Russia Today English',
        'Annex XV: broadcasting ban',
        'Article 2f',
        'organization',
      ],
      [
        'annex-xv-ntv-ntv-mir',
        'NTV/NTV Mir',
        'Annex XV: broadcasting ban',
        'Article 2f',
        'organization',
      ],
      [
        'annex-xix-a-9',
        'ROSTEC (RUSSIAN TECHNOLOGIES STATE CORPORATION)',
        'Annex XIX: transaction ban',
        'Article 5aa',
        'organization',
      ],
      [
        'annex-xix-b-1',
        'RUSSIAN MARITIME REGISTER of SHIPPING (RMRS)',
        'Annex XIX: transaction ban',
        'Article 5aa',
        'organization',
      ],
    ]);
  });

  it('stores no amendment mark and no deleted entry', async () => {
    const { entries, error } = await harvestText(
      withAnnexes({
        IV: military(
          amendedRow(4, 'M36'),
          row('644.', 'Azu International', 'Address: Istanbul', '25.6.2024').replace(
            '25.6.2024',
            corrected('24.4.2026'),
          ),
          amendedRow(4, 'M44', ' —————'),
          row('645.', 'Karasani Limited', '', '25.6.2024'),
          // How a table with no entry yet is printed.
          row('', '', '', ''),
        ),
        XII: annex(
          'XII',
          `${LEGAL_PERSONS} Article 5(2)`,
          amended('M41', ' —————'),
          `<div class="list">${corrected('Alfa Bank')};</div>`,
        ),
      }),
    );
    expect(error).toBeUndefined();
    expect(entries.map(({ sourceEntryId }) => sourceEntryId)).toEqual([
      'annex-iv-644',
      'annex-iv-645',
      'annex-xiv-bank-otkritie',
      'annex-xlii-1',
      'annex-xliv-1',
      'annex-xlv-a-payeer',
      'annex-xii-alfa-bank',
    ]);
    expect(entries[0]?.designationDate).toBe('2026-04-24');
    const stored = JSON.stringify(entries);
    expect(stored).not.toMatch(/[►▼◄]|—{3}|\bC15\b|\bM\d\d\b/);
    expect(stored).not.toMatch(/freez/i);
  });
});

describe('which annexes are read', () => {
  const columns = row('Name of listed legal person, entity or body', 'Entry into force');
  const listedInvest = table(columns, row('Example Invest LLC', '1.2.2027'));

  it('reads an annex it does not know, named by its number alone', async () => {
    const entries = await entriesOf({
      LXI: annex('LXI', 'List of legal persons referred to in Article 5zz', listedInvest),
    });
    expect(entries.get('annex-lxi-example-invest-llc')).toMatchObject({
      primaryName: 'Example Invest LLC',
      entityType: 'organization',
      program: 'Annex LXI',
      legalBasis: 'Regulation (EU) No 833/2014, Article 5zz',
      payload: { features: [{ type: 'Entry into force', value: '2027-02-01' }] },
    });
  });

  it('reads an annex that was empty once it is filled', async () => {
    const heading = 'Legal persons, entities or bodies referred to in Article 5ag, point (d)';
    const empty = await entriesOf({
      L: annex('L', heading, '<p class="norm"/>'),
      XLIII: annex('XLIII', `${LEGAL_PERSONS} Article 5ab`, '<p class="norm">[…]</p>'),
    });
    expect(empty.size).toBe(5);
    const filled = await entriesOf({ L: annex('L', heading, listedInvest) });
    expect(filled.get('annex-l-example-invest-llc')).toMatchObject({
      program: 'Annex L: transaction ban',
      legalBasis: 'Regulation (EU) No 833/2014, Article 5ag, point (d)',
    });
  });

  it('gives no type where a part also covers natural persons', async () => {
    const entries = await entriesOf({
      LV: annex(
        'LV',
        'Legal persons, entities or bodies referred to Article 5aj',
        line(
          'Part A: legal persons, entities or bodies that seek the enforcement of claims, and persons, entities or bodies that own or control those entities.',
        ),
        listedInvest,
      ),
    });
    expect(entries.get('annex-lv-a-example-invest-llc')).toMatchObject({
      entityType: 'unknown',
      program: 'Annex LV: transaction ban',
      legalBasis: 'Regulation (EU) No 833/2014, Article 5aj',
    });
  });

  it('leaves out the annexes on goods, zones, and crypto-assets', async () => {
    const named = table(row('CN code', 'Name of the good'), row('7108', 'Gold'));
    const entries = await entriesOf({
      XXVI: annex('XXVI', 'List of goods as referred to in article 3o(1) and (2)', named),
      XLI: annex(
        'XLI',
        'Allocation of financial contribution to spending instruments',
        line('1. Amounts due from legal persons shall be allocated as follows.'),
      ),
      LII: annex(
        'LII',
        'List of special economic, innovation and preferential zones as referred to in Article 5ah',
        table(row('Number', 'Name', 'Location'), row('1.', 'Alabuga', 'Tatarstan')),
      ),
      LIII: annex(
        'LIII',
        'List of crypto-assets and central bank digital currencies as referred to in Article 5ba',
        table(row('Crypto-assets', 'Entry into force'), row('A7A5', '25 November 2025')),
      ),
    });
    expect(entries.size).toBe(5);
  });

  it('allows an empty placeholder part beside a table and skips an empty unknown annex', async () => {
    const entries = await entriesOf({
      LV: annex(
        'LV',
        'Legal persons, entities or bodies referred to in Article 5aj',
        line('Part A'),
        listedInvest,
        line('Part B'),
        line('[…]'),
      ),
      LX: '<div><p class="title-annex-1">ANNEX LX</p></div>',
    });
    expect(entries.get('annex-lv-a-example-invest-llc')?.primaryName).toBe('Example Invest LLC');
    expect(entries.size).toBe(6);
  });

  it.each<[string, string, string[]]>([
    ['a table', listedInvest, ['annex-lxi-example-invest-llc']],
    ['a plain list', line('1. Example Invest LLC'), ['annex-lxi-1']],
    ['no entry', '<p class="norm"/>', []],
  ])('reads no footnote as an entry after a last annex with %s', async (_case, body, ids) => {
    const footnotes =
      '<hr class="separator-short"/><p class="footnote">(<a href="#src.E0001" id="E0001"><span class="superscript">1</span></a>)\u{a0}Regulation (EU) 2021/821 of the European Parliament and of the Council of 20 May 2021 (OJ L 206, 11.6.2021, p. 1).</p>';
    const entries = await entriesOf({
      LXI: annex('LXI', 'List of legal persons referred to in Article 5zz', body) + footnotes,
    });
    expect([...entries.keys()].filter((id) => id.startsWith('annex-lxi'))).toEqual(ids);
  });

  describe('a table of countries printed in an annex of parties', () => {
    const claims = (...body: readonly string[]) =>
      annex('LV', 'Legal persons, entities or bodies referred to Article 5aj', ...body);
    const partA = line('Part A');
    const partB = line('Part B: legal persons, entities or bodies referred to in Article 5aj(2).');
    const plainList = line('1. Example Invest LLC');

    it.each<[string, string, string, readonly string[]]>([
      ['alone', claims(partA, partB, COUNTRY_TABLE), countryAnnex(), []],
      [
        'before a table of parties',
        claims(partA, COUNTRY_TABLE, partB, listedInvest),
        countryAnnex(),
        ['annex-lv-b-example-invest-llc'],
      ],
      [
        'after a table of parties',
        claims(partA, listedInvest, partB, COUNTRY_TABLE),
        countryAnnex(),
        ['annex-lv-a-example-invest-llc'],
      ],
      [
        'beside a plain list',
        claims(partA, plainList, partB, COUNTRY_TABLE),
        countryAnnex(),
        ['annex-lv-a-1'],
      ],
      [
        'under its own heading instead',
        claims(partA, listedInvest, partB),
        countryAnnex(COUNTRY_TABLE),
        ['annex-lv-a-example-invest-llc'],
      ],
      [
        'with its title and the heading in another case',
        claims(partA, listedInvest, partB, COUNTRY_TABLE.replace('List of', 'LIST OF')),
        countryAnnex(),
        ['annex-lv-a-example-invest-llc'],
      ],
    ])('is no entry %s, and the parties are read', async (_case, LV, LVII, inAnnexLv) => {
      const entries = await entriesOf({ LV, LVII });
      const others = [...entries.keys()].filter(
        (id) => !/^annex-(?:iv|xiv|xlii|xliv|xlv)-/.test(id),
      );
      expect(others).toEqual(inAnnexLv);
      expect(JSON.stringify([...entries.values()])).not.toContain('Kyrgyzstan');
    });

    it('keeps a table of parties one of whose other titles is such a heading', async () => {
      const heading = 'List of countries referred to in Article 5bc';
      const entries = await entriesOf({
        LV: claims(table(row('Name', heading), row('Example Invest LLC', 'Kyrgyzstan'))),
        LVII: countryAnnex(),
      });
      expect(entries.get('annex-lv-example-invest-llc')?.payload.features).toEqual([
        { type: heading, value: 'Kyrgyzstan' },
      ]);
    });
  });
});

describe('entry IDs', () => {
  it('tells apart entries that would share one, and stores an entry printed twice once', async () => {
    const banks = (...rows: readonly string[]) =>
      annex(
        'XIV',
        `${LEGAL_PERSONS} article 5h`,
        table(row('Name of the legal person, entity or body', 'Date of application'), ...rows),
      );
    const entries = await entriesOf({
      XIV: banks(
        row('Bank Rossiya', '12 March 2022'),
        row('Bank Rossiya', '14 June 2022'),
        row('Novikombank', '12 March 2022'),
        row('NOVIKOMBANK', '12 March 2022'),
        row('Sovcombank', '12 March 2022'),
        row('Sovcombank', '12 March 2022'),
      ),
    });
    const ids = [...entries.keys()].filter((id) => id.startsWith('annex-xiv-'));
    expect(ids).toEqual([
      expect.stringMatching(/^annex-xiv-bank-rossiya-[0-9a-f]{8}$/),
      expect.stringMatching(/^annex-xiv-bank-rossiya-[0-9a-f]{8}$/),
      expect.stringMatching(/^annex-xiv-novikombank-[0-9a-f]{8}$/),
      expect.stringMatching(/^annex-xiv-novikombank-[0-9a-f]{8}$/),
      'annex-xiv-sovcombank',
    ]);
    expect(new Set(ids).size).toBe(5);
  });

  it('keeps two items for one vessel', async () => {
    const entries = await entriesOf({
      XLII: vessels(
        vessel('586.', 'MIKHAIL ULYANOV', '9333670'),
        vessel('616', 'MIKHAIL ULYANOV', '9333670'),
      ),
    });
    expect([...entries.keys()].filter((id) => id.startsWith('annex-xlii'))).toEqual([
      'annex-xlii-586',
      'annex-xlii-616',
    ]);
  });
});

describe('a text that is not the one expected', () => {
  const good = euText();
  const { XIV, XLII } = REQUIRED_ANNEXES;
  const PARTIES_5AJ = 'Legal persons, entities or bodies referred to in Article 5aj';
  const PARTIES_5AK = 'Legal persons, entities or bodies referred to in Article 5ak';
  const swapped = (count: number, bad: number) =>
    vessels(
      ...Array.from({ length: count }, (_, at) =>
        at < bad ? vessel(`${at + 1}.`, '9179842', 'Angara') : vessel(`${at + 1}.`, 'Angara'),
      ),
    );

  it.each<[string, string, RegExp]>([
    ['is cut near its end', good.slice(0, good.length * 0.95), /ended before <\/html>/],
    ['is empty', '', /ended before <\/html>/],
    [
      'is another page with status 200',
      '<!DOCTYPE html><html><body><h1>Checking your browser</h1></body></html>',
      /not the English text/,
    ],
    [
      'is another regulation',
      euText(undefined, '02014R0269 — EN — 25.06.2024 — 021.001'),
      /not the English text/,
    ],
    [
      'is in French',
      euText(undefined, '02014R0833 — FR — 25.06.2024 — 021.001'),
      /not the English text/,
    ],
    [
      'carries a day that does not exist',
      euText(undefined, '02014R0833 — EN — 31.02.2024 — 021.001'),
      /not the English text/,
    ],
    ['has titles in another form', good.replaceAll('>ANNEX ', '>Anhang '), /Annex IV is missing/],
    [
      'has a known annex that no longer says what it lists',
      withAnnexes({ XIX: annex('XIX', 'Entities referred to in Article 5aa', line('ROSNEFT')) }),
      /Annex XIX no longer says/,
    ],
    ...Object.keys(REQUIRED_ANNEXES).flatMap((number): [string, string, RegExp][] => {
      const others = Object.entries(REQUIRED_ANNEXES).filter(([held]) => held !== number);
      const rest = Object.fromEntries(others);
      const missing = new RegExp(`Annex ${number} is missing or has no table of entries`);
      const heading = `${LEGAL_PERSONS} Article 5h`;
      return [
        [`lacks Annex ${number}`, euText(Object.values(rest)), missing],
        [
          `lost the table of Annex ${number}`,
          euText([...Object.values(rest), annex(number, heading)]),
          missing,
        ],
        [
          `prints Annex ${number} as a list`,
          euText([...Object.values(rest), annex(number, heading, line('1. Bank Otkritie'))]),
          missing,
        ],
      ];
    }),
    [
      'lost the name column of a table',
      withAnnexes({ XLII: XLII.replace(line('Vessel name'), line('Vessel')) }),
      /Annex XLII has a table with no name column/,
    ],
    [
      'lost the name column of a table of parties beside the annex of countries',
      withAnnexes({
        XIV: XIV.replace(line('Name of the legal person, entity or body'), line('Party')),
        LVII: countryAnnex(),
      }),
      /Annex XIV has a table with no name column: Party \| Date of application/,
    ],
    [
      'has a table of countries in an annex of parties, and no annex with that heading',
      withAnnexes({ LV: annex('LV', PARTIES_5AJ, COUNTRY_TABLE), LVII: annex('LVII', '') }),
      /Annex LV has a table with no name column: List of countries referred to in Article 5bc \|/,
    ],
    [
      'has a table of countries in an annex of parties whose title is no heading word for word',
      withAnnexes({
        LV: annex('LV', PARTIES_5AJ, COUNTRY_TABLE.replace('5bc', '5bd')),
        LVII: countryAnnex(),
      }),
      /Annex LV has a table with no name column: List of countries referred to in Article 5bd \|/,
    ],
    [
      'lost the name column of a numbered table, whose first title is empty, beside an empty annex',
      withAnnexes({
        LV: annex('LV', PARTIES_5AJ, table(row('', 'Party'), row('1.', 'Example Invest LLC'))),
        LVII: '<div><p class="title-annex-1">ANNEX LVII</p></div>',
      }),
      /Annex LV has a table with no name column: {2}\| Party/,
    ],
    ...['Name of the legal person, entity or body', 'Vessel name'].map(
      (title): [string, string, RegExp] => [
        `has a table with the column "${title}" in an annex that lists countries`,
        withAnnexes({
          LV: annex('LV', PARTIES_5AJ, line('Part A')),
          LVII: countryAnnex(
            COUNTRY_TABLE + table(row('', title, 'Date of application'), row('1.', 'Example', '')),
          ),
        }),
        new RegExp(
          `Annex LVII does not say that it lists parties, but has a table of them: {2}\\| ${title} \\|`,
        ),
      ],
    ),
    [
      'has a table with no name column whose title is the heading of an annex of parties',
      withAnnexes({
        LV: annex('LV', PARTIES_5AJ, table(row(PARTIES_5AK, 'Date'), row('Example', '7.1.2027'))),
        LVI: annex('LVI', PARTIES_5AK),
      }),
      /Annex LV has a table with no name column: Legal persons, entities or bodies referred to in Article 5ak \|/,
    ],
    [
      'has two columns of one title',
      withAnnexes({ XLII: XLII.replace(line('IMO number'), line('Vessel name')) }),
      /Annex XLII has a table with two columns of one title/,
    ],
    [
      'renamed the IMO column',
      withAnnexes({ XLII: XLII.replace(line('IMO number'), line('Registration')) }),
      /Annex XLII has no column "imo number"/,
    ],
    [
      'renamed the column of identifying information',
      withAnnexes({
        IV: REQUIRED_ANNEXES.IV.replace(line('Identifying Information'), line('Particulars')),
      }),
      /Annex IV has no column "identifying information"/,
    ],
    [
      'has a row one cell short',
      withAnnexes({ XLII: vessels(vessel('1.', 'Angara'), row('2.', 'Maria', '8517839', 'x')) }),
      /Annex XLII has a row of 4 cells under 5 columns: 2\. \| Maria/,
    ],
    [
      'has a table inside a table',
      withAnnexes({ XLII: XLII.replace(line('Angara'), table(row('Angara'))) }),
      /Annex XLII has a table inside a table/,
    ],
    [
      'has an amendment mark in another form',
      withAnnexes({ XLII: vessels(vessel('1.', '►M45 Angara')) }),
      /an entry holds an amendment mark: ►M45 Angara/,
    ],
    [
      'swapped names and IMO numbers in more than one row in a hundred',
      withAnnexes({ XLII: swapped(199, 2) }),
      /2 of 199 vessels have no seven-digit IMO number/,
    ],
    [
      'has entries without a name',
      withAnnexes({ XLII: vessels(vessel('1.', 'Angara'), vessel('2.', '')) }),
      /1 of 6 records have no key or no name/,
    ],
    [
      'has a plain list in another part of a tabular annex',
      withAnnexes({
        LV: annex(
          'LV',
          'Legal persons, entities or bodies referred to in Article 5aj',
          line('Part A'),
          table(
            row('Name of the legal person, entity or body', 'Entry into force'),
            row('Part A Corp LLC', '1.2.2027'),
          ),
          line('Part B'),
          line('1. Part B Plain Entity One'),
          line('2. Part B Plain Entity Two'),
        ),
      }),
      /Annex LV has a line beside its table: 1\. Part B Plain Entity One/,
    ],
    [
      'has plain lines after a table',
      withAnnexes({
        XIV: `${REQUIRED_ANNEXES.XIV.slice(0, -6)}<p class="norm">Phantom Bank One</p><p class="norm">Phantom Bank Two</p></div>`,
      }),
      /Annex XIV has a line beside its table: Phantom Bank One/,
    ],
    [
      'has a stray non-heading line before a table',
      withAnnexes({
        XIV: annex(
          'XIV',
          `${LEGAL_PERSONS} article 5h`,
          line('Stray Line Corp'),
          table(
            row('Name of the legal person, entity or body', 'Date of application'),
            row('Bank Otkritie', '12 March 2022'),
          ),
        ),
      }),
      /Annex XIV has a line beside its table: Stray Line Corp/,
    ],
    [
      'has a known party annex with zero blocks under its heading',
      withAnnexes({ XV: '<div><p class="title-annex-1">ANNEX XV</p></div>' }),
      /Annex XV no longer says that it lists parties/,
    ],
  ])('yields nothing when it %s', async (_case, text, message) => {
    const { entries, error, report } = await harvestText(text);
    expect(entries).toEqual([]);
    expect(error).toMatchObject({
      message: expect.stringMatching(message),
      data: { source: 'eu_833', reason: 'layout_changed' },
    });
    expect(report.accepted).toBe(0);
    expect(report).not.toHaveProperty('publishedAt');
  });

  it('loads with one slip in two hundred rows, each stored or counted', async () => {
    const { entries, error, report } = await harvestText(
      withAnnexes({
        XLII: vessels(
          ...Array.from({ length: 198 }, (_, at) => vessel(`${at + 1}.`, `Angara ${at + 1}`)),
          vessel('199.', 'Maria', '851783'),
          vessel('200.', ''),
        ),
      }),
    );
    expect(error).toBeUndefined();
    expect(report).toMatchObject({
      accepted: 203,
      rejected: { missingIdentifier: 0, unusableName: 1 },
    });
    expect(
      entries.find(({ sourceEntryId }) => sourceEntryId === 'annex-xlii-199')?.payload.identifiers,
    ).toEqual([{ type: 'IMO Number', value: '851783' }]);
  });
});

it('reads a cell of any size in time linear in it', async () => {
  const text = (length: number) => {
    const formerNames = 'x (ex a '.repeat(length / 8);
    const brackets = 'x '.padEnd(length, '(');
    const labels = 'x '.padEnd(length, 'a a.k.a');
    return withAnnexes({
      IV: military(
        row(
          '1.',
          [formerNames, `A.k.a: ${labels}`],
          [`Registration number: ${brackets}`, labels],
          '25.6.2024',
        ),
      ),
    });
  };
  const read = async (document: string) => {
    const { error } = await harvestText(document);
    if (error) throw error;
  };
  await expectLinearTime(read, text, 20_000, 500);
}, 0);

it('scans enacting-article annex references in time linear in input size', async () => {
  const text = (length: number) => {
    const slice = Math.max(8, Math.floor(length / 7));
    const openers = 'Annex '.repeat(Math.floor(slice / 6));
    const pluralPrefixes = 'Annexes IV, '.repeat(Math.floor(slice / 12));
    const longRoman = `Annex ${'I'.repeat(slice)}a`;
    const longTitle = `ANNEX ${'I'.repeat(slice)}a`;
    const externalModifiers = `Annex XIV to ${'Council '.repeat(Math.floor(slice / 8))}x`;
    const sectionLines = `${'§1 x'.repeat(Math.floor(slice / 4))}\ny`;
    const blankLines = '  \r\n'.repeat(Math.floor(slice / 4));
    return withArticles(
      [
        `<p class="norm">${openers}</p>`,
        `<p class="norm">${pluralPrefixes}</p>`,
        `<p class="norm">${longRoman}</p>`,
        `<p class="norm">${longTitle}</p>`,
        `<p class="norm">${externalModifiers}</p>`,
        `<p class="norm">${sectionLines}</p>`,
        `<p class="norm">${blankLines}</p>`,
      ].join('\n'),
    );
  };
  const read = async (document: string) => {
    const { error } = await harvestText(document);
    if (error) throw error;
  };
  await expectLinearTime(read, text, 20_000, 500);
}, 0);

describe('referenced annexes in enacting articles', () => {
  const nonParty = (number: string, heading: string, ...items: readonly string[]) =>
    annex(number, heading, ...items.map(line));
  const plainParty = (number: string, article: string, ...items: readonly string[]) =>
    annex(number, `${LEGAL_PERSONS} ${article}`, ...items.map(line));

  const deletedTitleCases: readonly [string, string, string][] = [
    [
      'silent party annex III after non-party II',
      'III',
      withArticles('<p class="norm">Prohibited with entities listed in Annex III.</p>', {
        II: nonParty('II', 'List of oil goods as referred to in Article 3', 'CN 7304'),
        III: plainParty('III', 'Article 5(1)(a)', '1. SBERBANK'),
      }),
    ],
    [
      'silent party annex VI after plain-list party V',
      'VI',
      withArticles('<p class="norm">Applies to entities listed in Annex V and Annex VI.</p>', {
        V: plainParty('V', 'Article 5(2)(a)', '1. OPK OBORONPROM'),
        VI: plainParty('VI', 'Article 5(2)(b)', '1. ROSNEFT'),
      }),
    ],
    [
      'silent party annex XII after non-party XI',
      'XII',
      withArticles('<p class="norm">Prohibited with entities listed in Annex XII.</p>', {
        XI: nonParty('XI', 'List of aviation goods as referred to in Article 3c', 'CN 8802'),
        XII: plainParty('XII', 'Article 5(3)', 'Alfa Bank;'),
      }),
    ],
    [
      'silent party annex XIII after plain-list party XII',
      'XIII',
      withArticles('<p class="norm">Applies to Annex XII and Annex XIII.</p>', {
        XII: plainParty('XII', 'Article 5(3)', 'Alfa Bank;'),
        XIII: plainParty('XIII', 'Article 5(4)', 'Almaz-Antey;'),
      }),
    ],
    [
      'silent party annex XIX after non-party XVIII',
      'XIX',
      withArticles('<p class="norm">Prohibited with entities listed in Annex XIX.</p>', {
        XVIII: nonParty('XVIII', 'List of luxury goods as referred to in Article 3h', 'Caviar'),
        XIX: plainParty('XIX', 'Article 5aa', '1. ROSTEC'),
      }),
    ],
    [
      'silent party annex XLVII after empty party XLVI',
      'XLVII',
      withArticles('<p class="norm">Prohibited with ports listed in Annex XLVII.</p>', {
        XLVI: annex('XLVI', `${LEGAL_PERSONS} Article 3d`, '<p class="norm">[…]</p>'),
        XLVII: annex(
          'XLVII',
          'List of ports and locks as referred to in Article 5ae',
          table(row('', 'Name', 'Date of application'), row('1.', 'Astrakhan', '25.2.2025')),
        ),
      }),
    ],
    [
      'non-party spillover annex XVI after plain-list party XV',
      'XVI',
      withArticles('<p class="norm">Applies to Annex XV and goods in Annex XVI.</p>', {
        XV: plainParty('XV', 'Article 2f', 'RT- Russia Today English'),
        XVI: nonParty(
          'XVI',
          'List of maritime navigation goods as referred to in Article 3f',
          'Navigation radar',
        ),
      }),
    ],
    [
      'non-party spillover annex LI after empty plain-list party L',
      'LI',
      withArticles('<p class="norm">Applies to Annex L and partner countries in Annex LI.</p>', {
        L: annex('L', `${LEGAL_PERSONS} Article 5ag`, '<p class="norm"/>'),
        LI: nonParty('LI', 'List of partner countries as referred to in Article 3g', 'Norway'),
      }),
    ],
    ...(
      [
        ['XLIII', 'Article 5ab'],
        ['XLVI', 'Article 3d'],
        ['L', 'Article 5ag'],
        ['LV', 'Article 5aj'],
        ['LVI', 'Article 5ak'],
      ] as const
    ).map(([number, article]): [string, string, string] => [
      `empty party annex ${number}`,
      number,
      withArticles(`<p class="norm">Applies to entities listed in Annex ${number}.</p>`, {
        XVIII: nonParty('XVIII', 'List of luxury goods as referred to in Article 3h', 'Caviar'),
        [number]: annex(number, `${LEGAL_PERSONS} ${article}`, '<p class="norm">[…]</p>'),
      }),
    ]),
  ];

  it.each(deletedTitleCases)(
    'loads intact and fails layout_changed with zero entries when %s loses its title',
    async (_label, number, intact) => {
      const ok = await harvestText(intact);
      expect(ok.error).toBeUndefined();

      const { entries, error, report } = await harvestText(withoutAnnexTitle(intact, number));
      expect(entries).toEqual([]);
      expect(error).toMatchObject({
        message: expect.stringMatching(
          new RegExp(`Annex ${number} is referenced in the articles but has no title`),
        ),
        data: { source: 'eu_833', reason: 'layout_changed' },
      });
      expect(report.accepted).toBe(0);
      expect(report).not.toHaveProperty('publishedAt');
    },
  );

  it.each<[string, string, Readonly<Record<string, string>>, RegExp]>([
    [
      'plural list missing first item',
      '<p class="norm">Goods listed in Annexes II, VII, XVI and XXIII to this Regulation.</p>',
      {
        VII: nonParty('VII', 'Goods VII', 'Item'),
        XVI: nonParty('XVI', 'Goods XVI', 'Item'),
        XXIII: nonParty('XXIII', 'Goods XXIII', 'Item'),
      },
      /Annex II is referenced in the articles but has no title/,
    ],
    [
      'plural list missing middle item',
      '<p class="norm">Goods listed in Annexes II, VII, XVI and XXIII to this Regulation.</p>',
      {
        II: nonParty('II', 'Goods II', 'Item'),
        VII: nonParty('VII', 'Goods VII', 'Item'),
        XXIII: nonParty('XXIII', 'Goods XXIII', 'Item'),
      },
      /Annex XVI is referenced in the articles but has no title/,
    ],
    [
      'plural list missing final item after `and`',
      '<p class="norm">Goods listed in Annexes II, VII, XVI and XXIII to this Regulation.</p>',
      {
        II: nonParty('II', 'Goods II', 'Item'),
        VII: nonParty('VII', 'Goods VII', 'Item'),
        XVI: nonParty('XVI', 'Goods XVI', 'Item'),
      },
      /Annex XXIII is referenced in the articles but has no title/,
    ],
    [
      'plural list with `or` conjunction',
      '<p class="norm">Entities listed in Annexes III, VI or XII.</p>',
      {
        III: plainParty('III', 'Article 5(1)', '1. SBERBANK'),
        VI: plainParty('VI', 'Article 5(2)', '1. ROSNEFT'),
      },
      /Annex XII is referenced in the articles but has no title/,
    ],
    [
      'plural list with Oxford comma',
      '<p class="norm">Entities listed in Annexes III, VI, and XII.</p>',
      {
        III: plainParty('III', 'Article 5(1)', '1. SBERBANK'),
        VI: plainParty('VI', 'Article 5(2)', '1. ROSNEFT'),
      },
      /Annex XII is referenced in the articles but has no title/,
    ],
    [
      'multiple missing titles reported together',
      '<p class="norm">Applies to Annex III and Annex XIX.</p>',
      {},
      /Annexes III, XIX are referenced in the articles but have no title/,
    ],
    [
      'own annex cited with `by Council Regulation`',
      '<p class="norm">Entities added to Annex XIX by Council Regulation (EU) 2025/2033.</p>',
      {},
      /Annex XIX is referenced in the articles but has no title/,
    ],
    [
      'own annex followed by comma and Part',
      '<p class="norm">Natural or legal persons as listed in Annex LV, Part A.</p>',
      {},
      /Annex LV is referenced in the articles but has no title/,
    ],
    [
      'own annex separated by an inline amendment mark',
      `<p class="norm">Entities listed in Annex ${corrected('XIX')}.</p>`,
      {},
      /Annex XIX is referenced in the articles but has no title/,
    ],
    [
      'own annex followed by `to the Council` (institution, not external act)',
      '<p class="norm">Member States shall transmit Annex XIX to the Council.</p>',
      {},
      /Annex XIX is referenced in the articles but has no title/,
    ],
    [
      'external act and missing own annex on the same line',
      '<p class="norm">Items in Annex XXII to Regulation (EU) 2021/821 and entities in Annex XIX to this Regulation.</p>',
      {},
      /Annex XIX is referenced in the articles but has no title/,
    ],
    [
      'own annex cited with `of this Regulation`',
      '<p class="norm">Entities in Annex XCIX of this Regulation.</p>',
      {},
      /Annex XCIX is referenced in the articles but has no title/,
    ],
    [
      'own suffixed annex `XXXVIIIC` missing its title',
      '<p class="norm">Items in Annex XXXVIIIC to this Regulation.</p>',
      {},
      /Annex XXXVIIIC is referenced in the articles but has no title/,
    ],
    [
      'own `-M` suffixed annex `XXIIIM` missing its title',
      '<p class="norm">Items in Annex XXIIIM to this Regulation.</p>',
      {},
      /Annex XXIIIM is referenced in the articles but has no title/,
    ],
    [
      'own annex `L` missing its title',
      '<p class="norm">Entities listed in Annex L to this Regulation.</p>',
      {},
      /Annex L is referenced in the articles but has no title/,
    ],
  ])('fails layout_changed for %s', async (_label, articles, extraAnnexes, expectedMessage) => {
    const { entries, error, report } = await harvestText(withArticles(articles, extraAnnexes));
    expect(entries).toEqual([]);
    expect(error).toMatchObject({
      message: expect.stringMatching(expectedMessage),
      data: { source: 'eu_833', reason: 'layout_changed' },
    });
    expect(report.accepted).toBe(0);
    expect(report).not.toHaveProperty('publishedAt');
  });

  it('ignores external-act references, footnotes, annex bodies, unreferenced titles, and non-numeral prose', async () => {
    const articles = [
      '<p class="norm">Items listed in Annex XXII to Regulation (EU) 2021/821 and Annex XXXIV to Regulation (EU) No 258/2012.</p>',
      '<p class="norm">Persons listed in Annex XXII to Regulation (EU) No 269/2014 and Annex XXXIV to Decision 2014/512/CFSP.</p>',
      '<p class="norm">Also Annex LXXX of Council Regulation (EU) No 269/2014, Annex LXXXI to Commission Implementing Regulation (EU) 2021/123, Annex LXXXII to Directive (EU) 2015/849, Annex LXXXIII to the Agreement on Trade, Annex LXXXIV, Part A, to Regulation (EU) 2021/821, and Annexes LXXXV and LXXXVI to Regulation (EU) 2021/821.</p>',
      '<p class="norm">Also Annex XCVIII to this Decision, Annex XCVII of this Decision, Annex XCVI to this Directive, Annex XCV of this Directive, Annex XCIV to UN Security Council Resolution 2231, Annex XCIII of United Nations Security Council Resolution 1718, and Annex XCII to the UN Security Council Resolution 2231.</p>',
      '<p class="norm">Goods in Annexes IV and XIV to this Regulation and in Annex XXII to Regulation (EU) 2021/821, and Annexes IV and XIV and the provision of services.</p>',
      '<p class="norm">Also Annexes to this Regulation, Annex of Regulation (EU) No 909/2014, Annex on or after 1 January 2027, Annex XIV, intended for export, Annex XIV, in Russia, Annex XIV, CN code 7108, and Annexes IV and XIV, CN code 7108.</p>',
      '<p class="norm">Non-Roman words and invalid numerals: Annex LIST, Annex CHAPTER, Annex INTO, Annex ITEM, Annex IIII, Annex VV, Annex VX; ALL-CAPS heading ANNEX IN FORCE and ANNEX XIX; lowercase prose the annex XIX.</p>',
      '<p class="footnote">(1) Ref. Annex XCV.</p>',
    ].join('\n');
    const { entries, error } = await harvestText(
      withArticles(articles, {
        // Titled but never referenced in enacting articles (like ANNEX XXIIIH in the live text),
        // and its body cites an annex number that has no title.
        XXIIIH: nonParty(
          'XXIIIH',
          'List of goods as referred to in Article 3k(3al)',
          'See Annex XCV and Annexes XCVI and XCVII.',
        ),
        XXXVIIIA: nonParty('XXXVIIIA', 'List of goods A', 'Item A'),
        XXXVIIIB: nonParty('XXXVIIIB', 'List of goods B', 'Item B'),
      }),
    );
    expect(error).toBeUndefined();
    expect(entries).toHaveLength(5);
  });

  it('recognizes `-M` suffixed annexes in both enacting-article citations and annex titles', async () => {
    const { entries, error } = await harvestText(
      withArticles('<p class="norm">Entities listed in Annex XXIIIM to this Regulation.</p>', {
        XXIIIM: plainParty('XXIIIM', 'Article 5zz', '1. Example M-Suffix Corp'),
      }),
    );
    expect(error).toBeUndefined();
    expect(entries.find((entry) => entry.sourceEntryId === 'annex-xxiiim-1')).toMatchObject({
      primaryName: 'Example M-Suffix Corp',
      program: 'Annex XXIIIM',
    });
  });

  it.each([
    'ANNEX LIST',
    'ANNEX CHAPTER',
    'ANNEX INTO',
    'ANNEX ITEM',
    'ANNEX IIII',
    'ANNEX VV',
    'ANNEX VX',
  ])(
    'does not treat malformed %s line in enacting articles as the start of the annexes',
    async (heading) => {
      const { entries, error } = await harvestText(
        withArticles(
          `<p class="norm">${heading}</p><p class="norm">Entities in Annex XIX to this Regulation.</p>`,
        ),
      );
      expect(entries).toEqual([]);
      expect(error).toMatchObject({
        message: expect.stringMatching(/Annex XIX is referenced in the articles but has no title/),
        data: { source: 'eu_833', reason: 'layout_changed' },
      });
    },
  );
});

describe('the list once it is stored', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await freshService();
    const { entries } = await harvestText(
      withAnnexes({
        IV: military(
          row('895.', 'SoVa Distribution Ltd.', 'Registration number: 68085539 (BRN)', '24.7.2026'),
        ),
        XLII: vessels(
          vessel('7.', ['Apar', '(formerly Feng Shou; Andromeda Star)'], '9402471'),
          vessel('189.', 'Koala', '9234642'),
        ),
        LIV: annex(
          'LIV',
          'Legal persons, entities or bodies referred to in paragraph 1 of Article 5ai',
          table(
            row(
              'Name of the legal person, entity or body',
              'Date of application',
              'Identifying information',
            ),
            row('LLC SYGMA.NOVOSIBIRSK', '18.12.2026', 'Registration No. (INN): 5408280603'),
          ),
        ),
      }),
    );
    await seeded.service.ingestDesignations(entries);
    await seeded.service.markSanctionsReady(entries.length);
    await seeded.service.rebuildSearchIndexes();
  });
  afterEach(() => seeded.cleanup());

  it.each([
    ['SoVa Distribution Ltd.', 'annex-iv-895', 'primary'],
    ['Andromeda Star', 'annex-xlii-7', 'fka'],
  ])('finds %s by name', async (query, sourceEntryId, matchedNameType) => {
    const { hits } = await seeded.service.screenName(
      { query, sources: ['eu_833'], entityType: 'any', matchMode: 'strict', limit: 5 },
      createMockContext(),
    );
    expect(hits).toEqual([
      expect.objectContaining({ matchType: 'exact', sourceEntryId, matchedNameType }),
    ]);
  });

  it.each([
    ['IMO 9234642', 'annex-xlii-189'],
    ['9402471', 'annex-xlii-7'],
    ['68085539', 'annex-iv-895'],
    ['5408280603', 'annex-liv-llc-sygma-novosibirsk'],
    ['INN 5408 280 603', 'annex-liv-llc-sygma-novosibirsk'],
  ])('finds %s by number', async (value, sourceEntryId) => {
    const hits = await seeded.service.screenIdentifier({ value, type: 'any', sources: ['eu_833'] });
    expect(hits.map((hit) => hit.sourceEntryId)).toEqual([sourceEntryId]);
  });

  it('opens an entry by its ID in any case', async () => {
    const found = await seeded.service.resolveDesignation('eu_833', 'ANNEX-XLII-7');
    expect(found).toMatchObject({ kind: 'found', designation: { primaryName: 'Apar' } });
  });
});
