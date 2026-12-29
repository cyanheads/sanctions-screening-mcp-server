/**
 * @fileoverview The reader of FinCEN's special measures table, run through its ingester
 * with the network stubbed: which rows are parties, the stage and notices each is
 * stored with, and the damaged pages that must yield nothing. The rows are the page's
 * own, their links shortened.
 * @module tests/services/fincen-ingest.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { buildFincenIngester } from '@/services/screening/fincen-ingest.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import {
  BLANK,
  dated,
  entryId,
  FOOTNOTES,
  fincenPage,
  HEADER,
  MEXC_GLOBAL,
  responses,
  row,
} from './_documents/fincen_sm.js';
import { freshService, type SeededService } from './_helpers.js';
import { expectLinearTime } from './_linear-time.js';

afterEach(() => vi.unstubAllGlobals());

/** What one harvest of `body` yielded, and the error that ended it. */
async function harvest(body: string) {
  vi.stubGlobal('fetch', async () => new Response(body));
  const ingester = buildFincenIngester(getServerConfig());
  const entries: NormalizedDesignation[] = [];
  let error: unknown;
  try {
    for await (const entry of ingester.harvest(new AbortController().signal)) entries.push(entry);
  } catch (err) {
    error = err;
  }
  return { entries, error, report: ingester.report() };
}

/** The entries of a page whose table holds `rows` before one institution. */
async function entriesOf(...rows: readonly string[]) {
  const { entries, error } = await harvest(fincenPage(HEADER, ...rows, MEXC_GLOBAL, FOOTNOTES));
  expect(error).toBeUndefined();
  expect(entries.at(-1)?.sourceEntryId).toBe(entryId);
  return entries.slice(0, -1);
}

const SITE = 'https://www.fincen.gov';
const final = (name: string, cell = dated('6/25/2025')) => row(name, BLANK, BLANK, cell, BLANK);

describe('FinCEN’s table', () => {
  it('requests the configured page and reads an institution', async () => {
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(url);
      return new Response(responses.get(url));
    });
    const ingester = buildFincenIngester(getServerConfig());
    const entries: NormalizedDesignation[] = [];
    for await (const entry of ingester.harvest(new AbortController().signal)) entries.push(entry);

    expect(requested).toEqual([...responses.keys()]);
    expect(entries).toEqual([
      {
        id: 'fincen_sm:mexc-global',
        source: 'fincen_sm',
        sourceEntryId: 'mexc-global',
        primaryName: 'MEXC Global',
        entityType: 'unknown',
        program: 'Final Rule',
        designationDate: '2026-11-06',
        payload: {
          aliases: [],
          addresses: [],
          identifiers: [],
          datesOfBirth: [],
          nationalities: [],
          features: [
            { type: 'Final Rule (Order)', value: '2026-11-06' },
            {
              type: 'Final Rule (Order) link',
              value: 'https://www.federalregister.gov/documents/2026/11/10/2026-22962/order',
            },
            { type: 'Final Rule (Amended Order)', value: '2026-12-08' },
            {
              type: 'Final Rule (Amended Order) link',
              value: 'https://www.federalregister.gov/public-inspection/2026-24887/amended',
            },
          ],
        },
      },
    ]);
    // The page shows no date of its own.
    expect(ingester.report()).toEqual({
      source: 'fincen_sm',
      accepted: 1,
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
  });

  it.each([
    [
      'only a finding',
      row('A Bank', dated('4/23/2013'), BLANK, '---', '---'),
      'Finding',
      '2013-04-23',
    ],
    [
      'a proposal, dashes for the rest',
      row('Kassem Rmeiti & Co. For Exchange', dated('4/22/2013'), dated('4/23/2013'), '---', '---'),
      'Notice of Proposed Rulemaking',
      '2013-04-23',
    ],
    [
      'a final rule with a supplement',
      row(
        'FBME Bank Ltd.',
        dated('7/15/2014'),
        dated('7/15/2014'),
        `<p>${dated('03/31/2016')}&nbsp;(Final Rule)</p><p>${dated('12/01/2016')}&nbsp;(Supplement)</p>`,
        BLANK,
      ),
      'Final Rule',
      '2016-03-31',
    ],
    [
      'a two-digit year',
      row('A Bank', BLANK, dated('9/30/04'), BLANK, BLANK),
      'Notice of Proposed Rulemaking',
      '2004-09-30',
    ],
    [
      'two dates with nothing between them',
      final('A Bank', `${dated('1/2/2010')}${dated('1/3/2011')}`),
      'Final Rule',
      '2010-01-02',
    ],
  ])(
    'takes the latest stage with a date, and its first date: %s',
    async (_case, cells, program, date) => {
      const [entry] = await entriesOf(cells);
      expect(entry).toMatchObject({ program, designationDate: date });
    },
  );

  it('keeps every notice of every stage with its own link', async () => {
    const [entry] = await entriesOf(
      row(
        'A Bank',
        dated('7/15/2014', '/finding.pdf'),
        `7/16/2014 (<a href=/proposal.pdf>Proposal</a>)<br>${dated('7/17/2014', '/more.pdf')}`,
        `${dated('03/31/2016', '/rule.pdf')}&nbsp;(Final Rule)<br>4/1/2016 corrected<br>${dated('12/01/2016', 'http://[broken')} (Supplement)`,
        BLANK,
      ),
    );
    expect(entry?.payload.features).toEqual([
      { type: 'Finding', value: '2014-07-15' },
      { type: 'Finding link', value: `${SITE}/finding.pdf` },
      { type: 'Notice of Proposed Rulemaking (Proposal)', value: '2014-07-16' },
      { type: 'Notice of Proposed Rulemaking (Proposal) link', value: `${SITE}/proposal.pdf` },
      { type: 'Notice of Proposed Rulemaking', value: '2014-07-17' },
      { type: 'Notice of Proposed Rulemaking link', value: `${SITE}/more.pdf` },
      { type: 'Final Rule', value: '2016-03-31' },
      { type: 'Final Rule link', value: `${SITE}/rule.pdf` },
      { type: 'Final Rule (corrected)', value: '2016-04-01' },
      { type: 'Final Rule (Supplement)', value: '2016-12-01' },
      { type: 'Final Rule (Supplement) link', value: 'http://[broken' },
    ]);
  });

  it('stores both banks of a row that includes another, each with the footnote', async () => {
    const entries = await entriesOf(
      final('Commercial Bank of Syria (Includes Syrian Lebanese Commercial Bank)*****'),
    );
    expect(entries.map(({ sourceEntryId, primaryName }) => [sourceEntryId, primaryName])).toEqual([
      ['commercial-bank-of-syria', 'Commercial Bank of Syria'],
      ['syrian-lebanese-commercial-bank', 'Syrian Lebanese Commercial Bank'],
    ]);
    for (const { payload, program, designationDate } of entries) {
      expect({ program, designationDate }).toEqual({
        program: 'Final Rule',
        designationDate: '2025-06-25',
      });
      expect(payload.aliases).toEqual([]);
      expect(payload.remarks).toBe(
        'Commercial Bank of Syria (Includes Syrian Lebanese Commercial Bank)',
      );
      expect(payload.features?.slice(-2)).toEqual([
        { type: 'Note', value: 'Notice of Exceptive Relief' },
        {
          type: 'Note link',
          value: `${SITE}/system/files/2025-08/Commercial-Bank-of-Syria-Exceptive-Relief.pdf`,
        },
      ]);
    }
  });

  it('gives a date’s asterisks their footnote, and keeps a mark that has none', async () => {
    const [marked, unknown] = await entriesOf(
      row('H-Pay Service PLC', BLANK, `${dated('6/23/2026')}******`, BLANK, BLANK),
      final('A Bank ***'),
    );
    expect(marked?.payload.features?.slice(2)).toEqual([
      { type: 'Note', value: '7/22/2026 notice extended the comment period' },
      {
        type: 'Note link',
        value: 'https://www.federalregister.gov/documents/2026/07/24/2026-15030/proposed-amendment',
      },
    ]);
    expect(unknown?.primaryName).toBe('A Bank');
    expect(unknown?.payload.features?.slice(2)).toEqual([{ type: 'Note', value: '***' }]);
  });

  it('corrects the Intercam row in its exact published text alone', async () => {
    const corrected = await entriesOf(final('Institución de Banca Multiple (Intercam)'));
    expect(corrected).toMatchObject([
      {
        sourceEntryId: 'intercam-banco-s-a-institucion-de-banca-multiple',
        primaryName: 'Intercam Banco S.A., Institución de Banca Multiple',
        payload: {
          aliases: [{ name: 'Intercam', nameType: 'aka' }],
          remarks: 'Institución de Banca Multiple (Intercam)',
        },
      },
    ]);

    const others = await entriesOf(
      final('Institución de Banca Múltiple (Intercam)'),
      final('CIBanco S.A., Institution de Banca Multiple (CIBanco)'),
    );
    expect(others.map(({ primaryName, payload }) => [primaryName, payload.remarks])).toEqual([
      ['Institución de Banca Múltiple', undefined],
      ['CIBanco S.A., Institution de Banca Multiple', undefined],
    ]);
  });

  it('leaves out rescinded rows, countries, and classes of transactions', async () => {
    const entries = await entriesOf(
      row('ABLV Bank', BLANK, dated('02/13/2018'), BLANK, dated('9/26/2024')),
      row(
        'Banco Delta Asia',
        dated('9/15/2005'),
        dated('9/15/2005'),
        dated('3/14/2007'),
        '<p><a href=/a.pdf>8/10/2020 (Finding</a>)&nbsp;</p><p><a href=/b.pdf>8/10/2020 (Final Rule)</a></p>',
      ),
      final('Burma****'),
      final('Democratic People’s Republic of Korea'),
      row('Islamic Republic of Iran', dated('11/25/2011'), BLANK, dated('10/25/2019'), '---'),
      row('A7 Network Sub-Agents', BLANK, dated('10/01/2026'), BLANK, BLANK),
      row('Mexican Gambling Establishments', BLANK, dated('11/13/2025'), '---', BLANK),
    );
    expect(entries).toEqual([]);
  });

  it('stores a new row that is neither a country nor a known class', async () => {
    const entries = await entriesOf(final('Example Exchange Houses'), final('Bank of Burma'));
    expect(entries.map(({ primaryName, entityType }) => [primaryName, entityType])).toEqual([
      ['Example Exchange Houses', 'unknown'],
      ['Bank of Burma', 'unknown'],
    ]);
  });

  it('tells apart two rows of one name', async () => {
    const entries = await entriesOf(
      final('A Bank', dated('6/25/2025')),
      final('A BANK', dated('7/9/2025')),
    );
    const ids = entries.map(({ sourceEntryId }) => sourceEntryId);
    expect(ids).toEqual([
      expect.stringMatching(/^a-bank-[0-9a-f]{8}$/),
      expect.stringMatching(/^a-bank-[0-9a-f]{8}$/),
    ]);
    expect(new Set(ids).size).toBe(2);
  });

  it('stores bracketed subsidiaries and multi-company includes with their aliases and remarks', async () => {
    const subCell =
      'Example Bank (EB) (and subsidiaries: Second Bank (SB), Third Bank (formerly Old Third), Fourth Bank (and its affiliates))';
    const incCell = 'Parent Bank (includes Included One (IO), Included Two (formerly Old Two))';
    const subEntries = await entriesOf(final(subCell));
    expect(
      subEntries.map(({ sourceEntryId, primaryName, payload }) => ({
        id: sourceEntryId,
        name: primaryName,
        aliases: payload.aliases,
        remarks: payload.remarks,
      })),
    ).toEqual([
      {
        id: 'example-bank',
        name: 'Example Bank',
        aliases: [{ name: 'EB', nameType: 'aka' }],
        remarks: subCell,
      },
      {
        id: 'second-bank',
        name: 'Second Bank',
        aliases: [{ name: 'SB', nameType: 'aka' }],
        remarks: subCell,
      },
      {
        id: 'third-bank',
        name: 'Third Bank',
        aliases: [{ name: 'Old Third', nameType: 'fka' }],
        remarks: subCell,
      },
      {
        id: 'fourth-bank',
        name: 'Fourth Bank',
        aliases: [],
        remarks: subCell,
      },
    ]);

    const incEntries = await entriesOf(final(incCell));
    expect(
      incEntries.map(({ sourceEntryId, primaryName, payload }) => ({
        id: sourceEntryId,
        name: primaryName,
        aliases: payload.aliases,
        remarks: payload.remarks,
      })),
    ).toEqual([
      { id: 'parent-bank', name: 'Parent Bank', aliases: [], remarks: incCell },
      {
        id: 'included-one',
        name: 'Included One',
        aliases: [{ name: 'IO', nameType: 'aka' }],
        remarks: incCell,
      },
      {
        id: 'included-two',
        name: 'Included Two',
        aliases: [{ name: 'Old Two', nameType: 'fka' }],
        remarks: incCell,
      },
    ]);
  });

  it.each<[string, { name: string; nameType: string }[]]>([
    ['Example Bank (and its subsidiaries)', []],
    ['Example Bank (and affiliates)', []],
    ['Example Bank (including Second Bank and Third Bank)', []],
    ['Example Bank (also known as EB; and its subsidiaries)', [{ name: 'EB', nameType: 'aka' }]],
  ])('keeps non-name bracket text out of aliases and in remarks for %j', async (cell, aliases) => {
    const entries = await entriesOf(final(cell));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      sourceEntryId: 'example-bank',
      primaryName: 'Example Bank',
      payload: { aliases, remarks: cell },
    });
  });

  it('deduplicates identical same-row entries while still telling apart distinct rows of one name', async () => {
    const sameRowInc = await entriesOf(final('Alpha Bank (Includes Alpha Bank)'));
    expect(
      sameRowInc.map(({ sourceEntryId, payload }) => [sourceEntryId, payload.remarks]),
    ).toEqual([['alpha-bank', 'Alpha Bank (Includes Alpha Bank)']]);

    const sameRowSub = await entriesOf(
      final('Alpha Bank (and subsidiaries: Second Bank, Second Bank)'),
    );
    expect(sameRowSub.map(({ sourceEntryId }) => sourceEntryId)).toEqual([
      'alpha-bank',
      'second-bank',
    ]);

    const distinctRows = await entriesOf(
      final(
        'Commercial Bank of Syria (Includes Syrian Lebanese Commercial Bank)',
        dated('6/25/2025'),
      ),
      final('Syrian Lebanese Commercial Bank', dated('7/9/2025')),
    );
    const slcbIds = distinctRows
      .filter(({ primaryName }) => primaryName === 'Syrian Lebanese Commercial Bank')
      .map(({ sourceEntryId }) => sourceEntryId);
    expect(slcbIds).toEqual([
      expect.stringMatching(/^syrian-lebanese-commercial-bank-[0-9a-f]{8}$/),
      expect.stringMatching(/^syrian-lebanese-commercial-bank-[0-9a-f]{8}$/),
    ]);
    expect(new Set(slcbIds).size).toBe(2);
  });

  const good = fincenPage(HEADER, MEXC_GLOBAL, final('PM2BTC'), FOOTNOTES);
  it.each<[string, string, RegExp]>([
    ['is cut inside the table', good.slice(0, good.indexOf('PM2BTC')), /ended before <\/html>/],
    ['is cut before its last tag', good.replace('</html>', ''), /ended before <\/html>/],
    [
      'is a bot check with status 200',
      '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><noscript>Enable JavaScript and cookies to continue</noscript></body></html>',
      /no table named special-measures-table/,
    ],
    [
      'names its table otherwise',
      good.replace('id=special-measures-table', 'id=special-measures'),
      /no table named special-measures-table/,
    ],
    [
      'renamed a column',
      good.replace('>Rescinded<', '>Status<'),
      /columns are {2}\| Finding \| Notice of Proposed Rulemaking \| Final Rule \| Status/,
    ],
    [
      'lost a column',
      good.replace('<th data-label="Column Header">Rescinded</th>', ''),
      /columns are {2}\| Finding \| Notice of Proposed Rulemaking \| Final Rule\./,
    ],
    ['has an empty table', fincenPage(), /columns are missing/],
    [
      'has a row one cell short',
      fincenPage(HEADER, row('A Bank', BLANK, dated('6/25/2025'), BLANK), FOOTNOTES),
      /a row has 4 cells: A Bank/,
    ],
    [
      'lost its footnotes',
      fincenPage(HEADER, MEXC_GLOBAL, final('PM2BTC')),
      /does not end with its row of footnotes/,
    ],
    [
      'has a row with no date',
      fincenPage(HEADER, MEXC_GLOBAL, final('PM2BTC', BLANK), FOOTNOTES),
      /the row PM2BTC has no date/,
    ],
    [
      'has a Rescinded cell with words and no date',
      fincenPage(HEADER, row('PM2BTC', BLANK, BLANK, dated('9/26/2024'), 'Vacated'), FOOTNOTES),
      /PM2BTC, Rescinded: “Vacated” has no date/,
    ],
    [
      'has a day that does not exist',
      fincenPage(HEADER, final('PM2BTC', dated('13/26/2024')), FOOTNOTES),
      /PM2BTC, Final Rule: 13\/26\/2024 is not a date/,
    ],
    [
      'has a row with no name',
      fincenPage(HEADER, MEXC_GLOBAL, final(BLANK), FOOTNOTES),
      /1 of 2 records have no key or no name/,
    ],
    [
      'has nothing but rescinded rows',
      fincenPage(HEADER, row('A', BLANK, BLANK, dated('1/2/2003'), dated('1/2/2004')), FOOTNOTES),
      /the document holds no entry/,
    ],
  ])('yields nothing from a page that %s', async (_case, body, message) => {
    const { entries, error, report } = await harvest(body);
    expect(entries).toEqual([]);
    expect(error).toMatchObject({
      message: expect.stringMatching(message),
      data: { source: 'fincen_sm', reason: 'layout_changed' },
    });
    expect(report.accepted).toBe(0);
  });

  it('reads a cell of any size in time linear in it', async () => {
    const page = (length: number) =>
      fincenPage(
        HEADER,
        final('A Bank', `${dated('1/2/2003')} (${'*('.repeat(length / 40)}`.repeat(10)),
        final('B Bank', dated('1/2/2003').repeat(length / 50)),
        final(`C ${'*'.repeat(length)}`),
        FOOTNOTES,
      );
    const read = async (body: string) => {
      const { error } = await harvest(body);
      if (error) throw error;
    };
    await expectLinearTime(read, page, 20_000, 500);
  }, 0);
});

describe('the list once it is stored', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await freshService();
    const entries = await entriesOf(
      row('Banque Misr UAE', BLANK, dated('8/28/2026'), BLANK, BLANK),
      final('Commercial Bank of Syria (Includes Syrian Lebanese Commercial Bank)*****'),
      final('Institución de Banca Multiple (Intercam)'),
      final('CIBanco S.A., Institution de Banca Multiple (CIBanco)'),
    );
    await seeded.service.ingestDesignations(entries);
    await seeded.service.markSanctionsReady(entries.length);
    await seeded.service.rebuildSearchIndexes();
  });
  afterEach(() => seeded.cleanup());

  it.each([
    ['CIBanco', 'exact', 'cibanco-s-a-institution-de-banca-multiple'],
    ['Intercam Banco', 'strong', 'intercam-banco-s-a-institucion-de-banca-multiple'],
    ['Syrian Lebanese Commercial Bank', 'exact', 'syrian-lebanese-commercial-bank'],
  ])('finds %s by name, as %s', async (query, matchType, sourceEntryId) => {
    const { hits } = await seeded.service.screenName(
      { query, sources: ['fincen_sm'], entityType: 'any', matchMode: 'strict', limit: 5 },
      createMockContext(),
    );
    expect(hits).toEqual([expect.objectContaining({ matchType, sourceEntryId })]);
  });

  it.each([
    ['Notice of Proposed Rulemaking', ['Banque Misr UAE']],
    [
      'final rule',
      [
        'CIBanco S.A., Institution de Banca Multiple',
        'Commercial Bank of Syria',
        'Intercam Banco S.A., Institución de Banca Multiple',
        'Syrian Lebanese Commercial Bank',
      ],
    ],
  ])('lists the entries at one stage: %s', async (program, names) => {
    const { designations } = await seeded.service.listDesignations({
      program,
      sources: ['fincen_sm'],
      limit: 10,
    });
    expect(designations.map(({ primaryName }) => primaryName).sort()).toEqual(names);
  });
});
