/**
 * @fileoverview The UFLPA Entity List's reader, over a trimmed copy of the Homeland
 * Security page and damaged copies of it. Every document goes through the built
 * ingester, with `fetch` answered at the network edge.
 * @module tests/services/uflpa-ingest.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SOURCE_URLS, getServerConfig } from '@/config/server-config.js';
import { designationResource } from '@/mcp-server/resources/definitions/designation.resource.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { createSanctionsSync } from '@/services/screening/sanctions-ingest.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import { buildUflpaIngester } from '@/services/screening/uflpa-ingest.js';
import { readText } from '../tools/_markdown-readback.js';
import { entryId, responses } from './_documents/dhs_uflpa.js';
import { DAY_1, harvested } from './_harvests.js';
import { emptyGlobalService } from './_helpers.js';
import { expectLinearTime } from './_linear-time.js';

const I = 'Section 2(d)(2)(B)(i)';
const II = 'Section 2(d)(2)(B)(ii)';
const V = 'Section 2(d)(2)(B)(v)';

const ABOUT_I =
  'A list of entities in Xinjiang that mine, produce, or manufacture wholly or in part any goods, wares, articles and merchandise with forced labor';
const ABOUT_II =
  'A list of entities working with the government of Xinjiang to recruit, transport, transfer, harbor or receive forced labor';
const ABOUT_V =
  'A list of facilities and entities that source material from Xinjiang or from persons working with the government of Xinjiang';

type Rows = readonly (readonly [name: string, date: string])[];

const heading = (about: string, section: string) =>
  `<p class="text-align-center"><br><strong>${about}</strong><br><a href="https://www.govinfo.gov/app/details/PLAW-117publ78">${section}</a></p>`;

const table = (rows: Rows, name = 'Name of Entity') =>
  `<table><thead><tr><th>${name}</th><th>Effective Date</th></tr></thead><tbody>${rows.map(([cell, date]) => `<tr><td>${cell}</td><td>${date}</td></tr>`).join('')}</tbody></table>`;

const ROWS_I: Rows = [
  [
    'Hetian Haolin Hair Accessories Co. Ltd. (and two aliases: Hotan Haolin Hair Accessories; and Hollin Hair Accessories)',
    'June 21, 2022',
  ],
  [
    'Hoshine Silicon Industry (Shanshan) Co., Ltd (including one alias: Hesheng Silicon Industry (Shanshan) Co.) and subsidiaries',
    'June 21, 2022',
  ],
  [
    'Xinjiang Daqo New Energy, Co. Ltd (including three aliases: Xinjiang Great New Energy Co., Ltd.; Xinjiang Daxin Energy Co., Ltd.; and Xinjiang Daqin Energy Co., Ltd.)',
    'June 21, 2022',
  ],
  [
    'Xinjiang Production and Construction Corps (including three aliases: XPCC; Xinjiang Corps; and Bingtuan) and its subordinate and affiliated entities',
    'June 21, 2022',
  ],
];
const ROWS_II: Rows = [
  [
    'Baowu Group Xinjiang Bayi Iron and Steel Co., Ltd. (also known as Xinjiang Bayi Iron and Steel Co. Ltd.; Baosteel Group Xinjiang Bayi Iron and Steel Co., Ltd.; and Bayi Iron and Steel)',
    'October 3, 2024',
  ],
  ['COFCO Sugar Holdings Co., Ltd.', 'December 11, 2023'],
  ['Kashgar Construction Engineering (Group) Co., Ltd.', 'August 9, 2024'],
  ['No. 4 Vocation Skills Education Training Center (VSETC)', 'June 21, 2022'],
  [
    'Xinjiang Production and Construction Corps (XPCC) and its subordinate and affiliated entities',
    'June 21, 2022',
  ],
];
const ROWS_V: Rows = [
  ['Aksu&nbsp;Aodu&nbsp;Sugar Industry Co., Ltd.&nbsp;', 'August 3, 2026'],
  ['Century Sunshine Group Holdings, Ltd.', 'August 9, 2024'],
  [
    'Hongyuan Green Energy Co., Ltd. (also known as HY Solar; and Hoyuan Green Energy Co. Ltd. and formerly known as Wuxi Shangji CNC Co., Ltd.; Wuxi Shangji Automation Co., Ltd.; and Wuxi Shangji Grinding Machine Co., Ltd.)',
    'January 15, 2025',
  ],
  ['Hoshine Silicon Industry (Shanshan) Co., Ltd., and Subsidiaries', 'June 21, 2022'],
  ['Junan Jinsheng Import &amp; Export Co., Ltd.', 'November 25, 2024'],
  [
    'Xinjiang Daqo New Energy Co., Ltd. (also known as Xinjiang Great New Energy Co., Ltd.; Xinjiang Daxin Energy Co., Ltd.; and Xinjiang Daqin Energy Co., Ltd.)',
    'November 25, 2024',
  ],
  [
    'Xinjiang Production and Construction Corps (XPCC) and its subordinate and affiliated entities',
    'June 21, 2022',
  ],
];

/** The page's own parts, in its order. A test replaces one. */
const PARTS = {
  i: heading(ABOUT_I, I) + table(ROWS_I),
  ii: heading(ABOUT_II, II) + table(ROWS_II),
  iv: `${heading('A list of entities that exported products described in clause (iii)', 'Section 2(d)(2)(B)(iv)')}<p>Entities identified in sections (i) and (ii) above may serve as both manufactures and exporters. We have not identified additional exporters at this time.</p><p>&nbsp;</p>`,
  v: heading(ABOUT_V, V) + table(ROWS_V, 'Entity Name'),
};

const page = (parts: Partial<typeof PARTS> = {}) => `<!DOCTYPE html>
<html lang="en" dir="ltr">
  <head><title>UFLPA Entity List | Homeland Security</title></head>
  <body>
    <ul class="usa-sidenav"><li><a href="/uflpa-entity-list"><span>UFLPA Entity List</span></a></li></ul>
    <h1 class="uswds-page-title page-title">UFLPA Entity List</h1>
    <div class="field__item"><p>The UFLPA Entity List is available here and in the most recent Federal Register <a href="#">Notice</a>.</p>${Object.values({ ...PARTS, ...parts }).join('<p>&nbsp;</p>')}</div>
    <h2>Keywords</h3>
    <div id="block-lastupdated" class="last-updated block block-last-updated">

      <div class="last-updated"><span>Last Updated:</span> 10/28/2026</div>
    </div>
  </body>
</html>
`;

/** `page` with one exact text of it replaced. */
function edited(from: string, to: string): string {
  const published = page();
  expect(published).toContain(from);
  return published.replace(from, to);
}

afterEach(() => vi.unstubAllGlobals());

function serve(body: string) {
  const fetch = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) => new Response(body),
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

/** What a harvest of `body` yielded, the error that ended it, and its report. */
async function harvest(body: string) {
  serve(body);
  const ingester = buildUflpaIngester(getServerConfig());
  const entries = new Map<string, NormalizedDesignation>();
  let error: unknown;
  try {
    for await (const entry of ingester.harvest(new AbortController().signal)) {
      entries.set(entry.sourceEntryId, entry);
    }
  } catch (err) {
    error = err;
  }
  return { entries, error, report: ingester.report() };
}

/** An entry's names as `[primary, 'aka X', 'fka Y']`. */
const names = (entry: NormalizedDesignation | undefined) =>
  entry && [
    entry.primaryName,
    ...entry.payload.aliases.map(({ name, nameType }) => `${nameType} ${name}`),
  ];

describe('the UFLPA Entity List', () => {
  it('reads the page into one entry per company', async () => {
    const { entries, error, report } = await harvest(page());
    expect(error).toBeUndefined();
    expect([...entries.keys()]).toEqual([
      'hetian-haolin-hair-accessories-co-ltd',
      'hoshine-silicon-industry-shanshan-co-ltd',
      'xinjiang-daqo-new-energy-co-ltd',
      'xinjiang-production-and-construction-corps',
      'baowu-group-xinjiang-bayi-iron-and-steel-co-ltd',
      'cofco-sugar-holdings-co-ltd',
      'kashgar-construction-engineering-group-co-ltd',
      'no-4-vocation-skills-education-training-center',
      'aksu-aodu-sugar-industry-co-ltd',
      'century-sunshine-group-holdings-ltd',
      'hongyuan-green-energy-co-ltd',
      'junan-jinsheng-import-export-co-ltd',
    ]);
    expect(report).toEqual({
      source: 'dhs_uflpa',
      accepted: 12,
      publishedAt: '2026-10-28',
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
    expect(entries.get('cofco-sugar-holdings-co-ltd')).toEqual({
      id: 'dhs_uflpa:cofco-sugar-holdings-co-ltd',
      source: 'dhs_uflpa',
      sourceEntryId: 'cofco-sugar-holdings-co-ltd',
      primaryName: 'COFCO Sugar Holdings Co., Ltd.',
      entityType: 'organization',
      program: II,
      designationDate: '2023-12-11',
      payload: {
        addresses: [],
        aliases: [],
        datesOfBirth: [],
        features: [
          { type: II, value: ABOUT_II },
          { type: `Effective Date, ${II}`, value: '2023-12-11' },
        ],
        identifiers: [],
        nationalities: [],
      },
    });
  });

  it('asks for the page once, by its own address', async () => {
    const fetch = serve(page());
    const ingester = buildUflpaIngester(getServerConfig());
    for await (const _ of ingester.harvest(new AbortController().signal));
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([DEFAULT_SOURCE_URLS.dhsUflpa]);
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      Accept: 'text/html',
      'User-Agent': 'sanctions-screening-mcp-server',
    });
    expect(ingester.url()).toBe(DEFAULT_SOURCE_URLS.dhsUflpa);
  });

  it('merges a company in several tables, spelled and dated differently in each', async () => {
    const { entries } = await harvest(page());
    const daqo = entries.get('xinjiang-daqo-new-energy-co-ltd');
    expect(daqo).toMatchObject({ program: `${I}; ${V}`, designationDate: '2022-06-21' });
    expect(names(daqo)).toEqual([
      'Xinjiang Daqo New Energy, Co. Ltd',
      'aka Xinjiang Great New Energy Co., Ltd.',
      'aka Xinjiang Daxin Energy Co., Ltd.',
      'aka Xinjiang Daqin Energy Co., Ltd.',
    ]);
    expect(daqo?.payload.features).toEqual([
      { type: I, value: ABOUT_I },
      { type: `Effective Date, ${I}`, value: '2022-06-21' },
      { type: V, value: ABOUT_V },
      { type: `Effective Date, ${V}`, value: '2024-11-25' },
    ]);
    expect(daqo?.payload.remarks).toBeUndefined();
  });

  it('takes the earliest date and every alias, whichever table holds them', async () => {
    const { entries } = await harvest(
      page({
        i: `${heading(ABOUT_I, I)}${table([['Alpha Co., Ltd. (also known as One)', 'May 2, 2025']])}`,
        v: `${heading(ABOUT_V, V)}${table([['ALPHA CO LTD (formerly known as Two; and ONE)', 'March 1, 2024']])}`,
      }),
    );
    const alpha = entries.get('alpha-co-ltd');
    expect(alpha?.designationDate).toBe('2024-03-01');
    expect(names(alpha)).toEqual(['Alpha Co., Ltd.', 'aka One', 'fka Two']);
  });

  it('keeps the whole cell of a listing that covers parties it does not name', async () => {
    const { entries } = await harvest(page());
    const corps = entries.get('xinjiang-production-and-construction-corps');
    expect(corps?.program).toBe(`${I}; ${II}; ${V}`);
    expect(names(corps)).toEqual([
      'Xinjiang Production and Construction Corps',
      'aka XPCC',
      'aka Xinjiang Corps',
      'aka Bingtuan',
    ]);
    expect(corps?.payload.remarks).toBe(
      'Xinjiang Production and Construction Corps (including three aliases: XPCC; Xinjiang Corps; and Bingtuan) and its subordinate and affiliated entities\nXinjiang Production and Construction Corps (XPCC) and its subordinate and affiliated entities',
    );
    const hoshine = entries.get('hoshine-silicon-industry-shanshan-co-ltd');
    expect(names(hoshine)).toEqual([
      'Hoshine Silicon Industry (Shanshan) Co., Ltd',
      'aka Hesheng Silicon Industry (Shanshan) Co.',
    ]);
    expect(hoshine?.payload.remarks).toBe(
      'Hoshine Silicon Industry (Shanshan) Co., Ltd (including one alias: Hesheng Silicon Industry (Shanshan) Co.) and subsidiaries\nHoshine Silicon Industry (Shanshan) Co., Ltd., and Subsidiaries',
    );
  });

  it.each<[string, string[]]>([
    [
      'hongyuan-green-energy-co-ltd',
      [
        'Hongyuan Green Energy Co., Ltd.',
        'aka HY Solar',
        'aka Hoyuan Green Energy Co. Ltd.',
        'fka Wuxi Shangji CNC Co., Ltd.',
        'fka Wuxi Shangji Automation Co., Ltd.',
        'fka Wuxi Shangji Grinding Machine Co., Ltd.',
      ],
    ],
    [
      'baowu-group-xinjiang-bayi-iron-and-steel-co-ltd',
      [
        'Baowu Group Xinjiang Bayi Iron and Steel Co., Ltd.',
        'aka Xinjiang Bayi Iron and Steel Co. Ltd.',
        'aka Baosteel Group Xinjiang Bayi Iron and Steel Co., Ltd.',
        'aka Bayi Iron and Steel',
      ],
    ],
    [
      'no-4-vocation-skills-education-training-center',
      ['No. 4 Vocation Skills Education Training Center', 'aka VSETC'],
    ],
    [
      'kashgar-construction-engineering-group-co-ltd',
      ['Kashgar Construction Engineering (Group) Co., Ltd.'],
    ],
    ['century-sunshine-group-holdings-ltd', ['Century Sunshine Group Holdings, Ltd.']],
    ['aksu-aodu-sugar-industry-co-ltd', ['Aksu Aodu Sugar Industry Co., Ltd.']],
    ['junan-jinsheng-import-export-co-ltd', ['Junan Jinsheng Import & Export Co., Ltd.']],
  ])('reads the names of %s', async (id, expected) => {
    const { entries } = await harvest(page());
    expect(names(entries.get(id))).toEqual(expected);
  });

  it.each<[string, string[]]>([
    [
      'Chenguang Biotech Group Co., Ltd. and its subsidiary Chenguang Biotechnology Group Yanqi Co. Ltd.',
      ['Chenguang Biotech Group Co., Ltd.', 'Chenguang Biotechnology Group Yanqi Co. Ltd.'],
    ],
    [
      'Ninestar Corporation and its eight Zhuhai-based subsidiaries, which include Zhuhai Pantum Electronics Co. Ltd., Geehy Semiconductor Co., Ltd., and Zhuhai Ninestar Management Co., Ltd.',
      [
        'Ninestar Corporation',
        'Zhuhai Pantum Electronics Co. Ltd.',
        'Geehy Semiconductor Co., Ltd.',
        'Zhuhai Ninestar Management Co., Ltd.',
      ],
    ],
    // Named by none of these words: the listing's reach, and no company.
    ['Omega Co., Ltd. and its subsidiaries in Xinjiang', ['Omega Co., Ltd.']],
    ['Omega Co., Ltd. and any affiliates', ['Omega Co., Ltd.']],
  ])('lists each company that %j names', async (cell, expected) => {
    const { entries } = await harvest(
      page({ i: `${heading(ABOUT_I, I)}${table([[cell, 'August 2, 2023']])}` }),
    );
    const listed = [...entries.values()].filter(({ program }) => program === I);
    expect(listed.map(({ primaryName }) => primaryName)).toEqual(expected);
    for (const entry of listed) {
      expect(entry).toMatchObject({ designationDate: '2023-08-02', payload: { remarks: cell } });
    }
  });

  it('keeps the cell when it states a number of aliases that was not found', async () => {
    const cell = 'Omega Co., Ltd. (including four aliases: One; and Two)';
    const { entries } = await harvest(
      page({ i: `${heading(ABOUT_I, I)}${table([[cell, 'August 2, 2023']])}` }),
    );
    expect(names(entries.get('omega-co-ltd'))).toEqual(['Omega Co., Ltd.', 'aka One', 'aka Two']);
    expect(entries.get('omega-co-ltd')?.payload.remarks).toBe(cell);
  });

  it.each<[string, readonly [id: string, expectedNames: string[]][]]>([
    [
      'Sigma Co., Ltd. (and subsidiaries: Tau Co., Ltd., Rho Co., Ltd.)',
      [
        ['sigma-co-ltd', ['Sigma Co., Ltd.']],
        ['tau-co-ltd', ['Tau Co., Ltd.']],
        ['rho-co-ltd', ['Rho Co., Ltd.']],
      ],
    ],
    [
      'Sigma Co., Ltd. (SIG) (and subsidiaries: Tau (Shanghai) Co., Ltd. (Tau), Rho Co., Ltd. (formerly Old Rho (OR)), Upsilon Co., Ltd. (and its affiliates))',
      [
        ['sigma-co-ltd', ['Sigma Co., Ltd.', 'aka SIG']],
        ['tau-shanghai-co-ltd', ['Tau (Shanghai) Co., Ltd.', 'aka Tau']],
        ['rho-co-ltd', ['Rho Co., Ltd.', 'fka Old Rho', 'fka OR']],
        ['upsilon-co-ltd', ['Upsilon Co., Ltd.']],
      ],
    ],
    [
      'Sigma Co., Ltd. (includes Tau Co., Ltd.)',
      [
        ['sigma-co-ltd', ['Sigma Co., Ltd.']],
        ['tau-co-ltd', ['Tau Co., Ltd.']],
      ],
    ],
    [
      'Sigma Co., Ltd. (includes Tau (Shanghai) Co., Ltd. (Tau), Rho Co., Ltd.)',
      [
        ['sigma-co-ltd', ['Sigma Co., Ltd.']],
        ['tau-shanghai-co-ltd', ['Tau (Shanghai) Co., Ltd.', 'aka Tau']],
        ['rho-co-ltd', ['Rho Co., Ltd.']],
      ],
    ],
    [
      'Sigma Co., Ltd. and its subsidiaries: Tau Co., Ltd.',
      [
        ['sigma-co-ltd', ['Sigma Co., Ltd.']],
        ['tau-co-ltd', ['Tau Co., Ltd.']],
      ],
    ],
    [
      'Sigma Co., Ltd. and its subsidiaries: Tau Co., Ltd., Rho Co., Ltd.',
      [
        ['sigma-co-ltd', ['Sigma Co., Ltd.']],
        ['tau-co-ltd', ['Tau Co., Ltd.']],
        ['rho-co-ltd', ['Rho Co., Ltd.']],
      ],
    ],
    [
      'Sigma Co., Ltd. (and subsidiaries: Tau Co., Ltd.) and its subsidiary Rho Co., Ltd.',
      [
        ['sigma-co-ltd', ['Sigma Co., Ltd.']],
        ['tau-co-ltd', ['Tau Co., Ltd.']],
        ['rho-co-ltd', ['Rho Co., Ltd.']],
      ],
    ],
    ['Omega Co., Ltd. and its subsidiaries: in Xinjiang', [['omega-co-ltd', ['Omega Co., Ltd.']]]],
  ])('lists subsidiaries and included parties from %j with remarks', async (cell, expected) => {
    const { entries, error } = await harvest(
      page({ i: `${heading(ABOUT_I, I)}${table([[cell, 'August 2, 2023']])}` }),
    );
    expect(error).toBeUndefined();
    const listed = [...entries.values()].filter(({ program }) => program === I);
    expect(listed.map((entry) => [entry.sourceEntryId, names(entry)])).toEqual(expected);
    for (const entry of listed) {
      expect(entry).toMatchObject({ designationDate: '2023-08-02', payload: { remarks: cell } });
    }
  });

  it.each<[string, string[]]>([
    ['Example Bank (and its subsidiaries)', ['Example Bank']],
    ['Example Bank (and affiliates)', ['Example Bank']],
    ['Example Bank (including Tau Co., Ltd. and Rho Co., Ltd.)', ['Example Bank']],
    ['Example Bank (also known as EB; and its subsidiaries)', ['Example Bank', 'aka EB']],
  ])('keeps non-name bracket text out of aliases and in remarks for %j', async (cell, expected) => {
    const { entries, error } = await harvest(
      page({ i: `${heading(ABOUT_I, I)}${table([[cell, 'August 2, 2023']])}` }),
    );
    expect(error).toBeUndefined();
    const listed = [...entries.values()].filter(({ program }) => program === I);
    expect(listed).toHaveLength(1);
    expect(names(listed[0])).toEqual(expected);
    expect(listed[0]?.payload.remarks).toBe(cell);
  });

  it('merges a bracketed subsidiary with a standalone row for the same company', async () => {
    const { entries, error } = await harvest(
      page({
        i: `${heading(ABOUT_I, I)}${table([['Sigma Co., Ltd. (and subsidiaries: Tau Co., Ltd. (Tau))', 'August 2, 2023']])}`,
        v: `${heading(ABOUT_V, V)}${table([['Tau Co., Ltd. (formerly Old Tau)', 'January 15, 2025']])}`,
      }),
    );
    expect(error).toBeUndefined();
    const tau = entries.get('tau-co-ltd');
    expect(tau?.program).toBe(`${I}; ${V}`);
    expect(tau?.designationDate).toBe('2023-08-02');
    expect(names(tau)).toEqual(['Tau Co., Ltd.', 'aka Tau', 'fka Old Tau']);
    expect(tau?.payload.remarks).toBe('Sigma Co., Ltd. (and subsidiaries: Tau Co., Ltd. (Tau))');
  });
});

describe('an edited page', () => {
  const COFCO = '<tr><td>COFCO Sugar Holdings Co., Ltd.</td>';

  it('keeps every ID through a new row and a tidied name', async () => {
    const before = [...(await harvest(page())).entries.keys()];
    const row = '<tr><td>Beta Co., Ltd.</td><td>January 4, 2027</td></tr>';
    const added = [...(await harvest(edited(COFCO, `${row}${COFCO}`))).entries.keys()];
    expect(added.filter((id) => id !== 'beta-co-ltd')).toEqual(before);
    expect(added).toContain('beta-co-ltd');
    const tidied = await harvest(
      edited('Hair Accessories Co. Ltd. (', 'Hair Accessories Co., Ltd. ('),
    );
    expect([...tidied.entries.keys()]).toEqual(before);
  });

  it('gives a rewritten name a new ID', async () => {
    const { entries } = await harvest(edited(COFCO, '<tr><td>COFCO Tunhe Sugar Co., Ltd.</td>'));
    expect(entries.has('cofco-tunhe-sugar-co-ltd')).toBe(true);
    expect(entries.has('cofco-sugar-holdings-co-ltd')).toBe(false);
  });

  it('loads a row whose date it cannot read, with the text and no date', async () => {
    const { entries, error } = await harvest(edited('December 11, 2023', 'To be announced'));
    expect(error).toBeUndefined();
    const cofco = entries.get('cofco-sugar-holdings-co-ltd');
    expect(cofco).not.toHaveProperty('designationDate');
    expect(cofco?.payload.features).toContainEqual({
      type: `Effective Date, ${II}`,
      value: 'To be announced',
    });
  });

  it.each([
    ['February 30, 2024', undefined],
    ['', undefined],
    ['12/11/2023', '2023-12-11'],
    ['December 11 2023', '2023-12-11'],
  ])('reads the effective date %j as %s', async (published, date) => {
    const { entries } = await harvest(edited('December 11, 2023', published));
    expect(entries.get('cofco-sugar-holdings-co-ltd')?.designationDate).toBe(date);
  });

  it.each<[string, string, number]>([
    ['an empty row', edited(COFCO, `<tr><td>&nbsp;</td><td></td></tr>${COFCO}`), 12],
    [
      'a company twice in one table',
      edited(COFCO, `${COFCO}<td>December 11, 2023</td></tr>${COFCO}`),
      12,
    ],
    ['attributes on its cells', page().replaceAll('<td>', '<td class="x" data-y=1>\n'), 12],
    [
      'a heading that opens with its citation',
      edited(PARTS.ii.slice(0, PARTS.ii.indexOf('<table>')), `<h3>${II} — ${ABOUT_II}</h3>`),
      12,
    ],
    [
      'exporters',
      page({
        iv:
          heading('A list of exporters', 'Section 2(d)(2)(B)(iv)') +
          table([['Gamma Co.', 'January 4, 2027']]),
      }),
      13,
    ],
  ])('loads with %s', async (_edit, body, count) => {
    const { entries, error } = await harvest(body);
    expect(error).toBeUndefined();
    expect(entries.size).toBe(count);
    expect(entries.get('cofco-sugar-holdings-co-ltd')?.payload.features).toEqual([
      { type: II, value: ABOUT_II },
      { type: `Effective Date, ${II}`, value: '2023-12-11' },
    ]);
  });

  it('leaves the publication date out when the page carries none', async () => {
    const { error, report } = await harvest(edited('Last Updated:</span> 10/28/2026', '</span>'));
    expect(error).toBeUndefined();
    expect(report).not.toHaveProperty('publishedAt');
  });

  it('counts a row without a name, and fails once they pass one in a hundred', async () => {
    const many: Rows = Array.from({ length: 120 }, (_, i) => [
      `Delta ${i} Co., Ltd.`,
      'May 2, 2025',
    ]);
    const withBlank = (...blank: Rows) =>
      page({ i: `${heading(ABOUT_I, I)}${table([...many, ...blank])}` });
    const one = await harvest(withBlank(['&nbsp;', 'May 2, 2025']));
    expect(one.error).toBeUndefined();
    expect(one.report.rejected).toEqual({ missingIdentifier: 0, unusableName: 1 });
    const three = await harvest(
      withBlank(['', 'May 2, 2025'], ['—', 'May 2, 2025'], ['', 'May 3, 2025']),
    );
    expect(three.error).toMatchObject({ data: { reason: 'layout_changed' } });
    expect(three.entries.size).toBe(0);
  });
});

describe('a damaged page', () => {
  const BOT_CHECK =
    '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script>challenge()</script><noscript>Enable JavaScript and cookies to continue</noscript></body></html>';

  it.each<[string, string, RegExp]>([
    [
      'the first table missing',
      page({ i: heading(ABOUT_I, I) }),
      /no table for Section 2\(d\)\(2\)\(B\)\(i\)\./,
    ],
    ['the second table missing', page({ ii: '' }), /no table for Section 2\(d\)\(2\)\(B\)\(ii\)\./],
    [
      'the last table missing',
      page({ v: heading(ABOUT_V, V) }),
      /no table for Section 2\(d\)\(2\)\(B\)\(v\)\./,
    ],
    [
      'an emptied table',
      page({ ii: heading(ABOUT_II, II) + table([]) }),
      /\(ii\) table has a name and a readable date/,
    ],
    [
      'a renamed column',
      edited('<th>Effective Date</th>', '<th>Date Added</th>'),
      /has the columns \["Name of Entity","Date Added"\]/,
    ],
    [
      'a renamed name column',
      edited('<th>Entity Name</th>', '<th>Company</th>'),
      /has the columns \["Company"/,
    ],
    [
      'an added column',
      page()
        .replaceAll('<th>Effective Date</th>', '<th>Effective Date</th><th>Sector</th>')
        .replaceAll('</td></tr>', '</td><td>x</td></tr>'),
      /"Effective Date","Sector"\]/,
    ],
    [
      'swapped columns',
      page().replaceAll(
        '<th>Name of Entity</th><th>Effective Date</th>',
        '<th>Effective Date</th><th>Name of Entity</th>',
      ),
      /has the columns \["Effective Date","Name of Entity"\]/,
    ],
    [
      'a row of one cell',
      edited('<tr><td>COFCO', '<tr><td colspan="2">New in 2027</td></tr><tr><td>COFCO'),
      /has 1 cells, not 2/,
    ],
    [
      'a row of three cells',
      edited('<tr><td>COFCO', '<tr><td>1</td><td>COFCO'),
      /has 3 cells, not 2/,
    ],
    [
      'a heading without its citation',
      edited(`${II}</a>`, 'the Act</a>'),
      /two tables stand under Section 2\(d\)\(2\)\(B\)\(i\)/,
    ],
    ['two sections under one citation', edited(`${II}</a>`, `${I}</a>`), /two tables stand under/],
    [
      'a table before any heading',
      edited('<h1', `${table([['A', 'May 2, 2025']])}<h1`),
      /under no section heading/,
    ],
    [
      'a table whose dates are written another way',
      page({ i: PARTS.i.replaceAll('June 21, 2022', '2022.06') }),
      /\(i\) table has a name and a readable date/,
    ],
    ['its end cut off', page().replace(/<\/html>\s*$/u, ''), /ended before <\/html>/],
    ['its last table cut', page().slice(0, page().indexOf('Junan')), /ended before <\/html>/],
    ['nothing in it', '', /ended before <\/html>/],
    ['a bot check in its place', BOT_CHECK, /no table for/],
  ])('fails, with nothing stored, on %s', async (_damage, body, message) => {
    const { entries, error, report } = await harvest(body);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject({
      message: expect.stringMatching(message),
      data: { source: 'dhs_uflpa', reason: 'layout_changed' },
    });
    expect(report.accepted).toBe(0);
  });

  it('removes a renamed company in a full read, and nothing after a failed one', async () => {
    const run = async (body: string, stored: readonly string[]) => {
      serve(body);
      const sync = createSanctionsSync({
        ingesters: [buildUflpaIngester(getServerConfig())],
        applyDeferredFields: async () => {},
        storedDeferredFields: async () => new Map(),
        staleDesignationIds: async (_source, kept) => stored.filter((id) => !kept.has(id)),
      });
      const removed: string[] = [];
      const records: unknown[] = [];
      let error: unknown;
      try {
        for await (const { records: page, tombstones = [] } of sync({
          signal: new AbortController().signal,
        })) {
          records.push(...page.map(({ id }) => id));
          removed.push(...tombstones);
        }
      } catch (err) {
        error = err;
      }
      return { error, records, removed };
    };
    const { records: stored } = await run(page(), []);
    expect(stored).toHaveLength(12);
    const renamed = edited('COFCO Sugar Holdings', 'COFCO Tunhe Sugar');
    expect((await run(renamed, stored as string[])).removed).toEqual([
      'dhs_uflpa:cofco-sugar-holdings-co-ltd',
    ]);
    const failed = await run(BOT_CHECK, stored as string[]);
    expect(failed).toMatchObject({ records: [], removed: [] });
    expect(String(failed.error)).toContain('dhs_uflpa');
  });
});

describe('screening the UFLPA Entity List', () => {
  /** The global service holding the trimmed page, as a finished refresh leaves it. */
  async function listed() {
    const state = await emptyGlobalService();
    const { entries } = await harvest(page());
    await state.service.ingestDesignations([...entries.values()]);
    await state.service.rebuildSearchIndexes(harvested(DAY_1));
    await state.service.markSanctionsReady(entries.size);
    return state;
  }

  it('finds a company by name, alias, and former name, through every spelling of its form', async () => {
    const { cleanup, service } = await listed();
    try {
      const screen = async (query: string) =>
        (
          await service.screenName(
            {
              query,
              entityType: 'organization',
              matchMode: 'strict',
              limit: 10,
              sources: ['dhs_uflpa'],
            },
            createMockContext(),
          )
        ).hits.map((hit) => [hit.sourceEntryId, hit.matchType, hit.matchedNameType]);
      const cofco = 'cofco-sugar-holdings-co-ltd';
      expect(await screen('COFCO Sugar Holdings Co., Ltd.')).toEqual([[cofco, 'exact', 'primary']]);
      expect(await screen('COFCO Sugar Holdings Company Limited')).toEqual([
        [cofco, 'strong', 'primary'],
      ]);
      const daqo = 'xinjiang-daqo-new-energy-co-ltd';
      expect(await screen('Xinjiang Daqo New Energy Co., Ltd.')).toEqual([
        [daqo, 'exact', 'primary'],
      ]);
      expect(await screen('Xinjiang Daqin Energy Co., Ltd.')).toEqual([[daqo, 'exact', 'aka']]);
      expect(await screen('Wuxi Shangji CNC Co., Ltd.')).toEqual([
        ['hongyuan-green-energy-co-ltd', 'exact', 'fka'],
      ]);
      expect(await screen('Bingtuan')).toEqual([
        ['xinjiang-production-and-construction-corps', 'exact', 'aka'],
      ]);
      // The list publishes no number, and an acronym is never read as one.
      expect(
        await service.screenIdentifier({ value: 'VSETC', type: 'any', sources: ['dhs_uflpa'] }),
      ).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it('shows a hit with its section and date on both surfaces', async () => {
    const { cleanup } = await listed();
    try {
      const { content, structuredContent } = await runToolContract(screenNameTool, {
        name: 'COFCO Sugar Holdings Co., Ltd.',
      });
      const [hit] = screenNameTool.output.parse(structuredContent).hits;
      expect(hit).toMatchObject({
        source: 'dhs_uflpa',
        sourceLabel:
          'UFLPA Entity List - Department of Homeland Security (import restriction, not an asset freeze)',
        matchType: 'exact',
        program: II,
        designationDate: '2023-12-11',
      });
      const text = readText(
        (content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      );
      expect(text).toContain(II);
      expect(text).toContain('2023-12-11');
      expect(text).toContain('import restriction, not an asset freeze');
    } finally {
      await cleanup();
    }
  });

  it('lists by one section an entry that is also under others', async () => {
    const { cleanup } = await listed();
    try {
      const list = async (program: string) => {
        const { structuredContent } = await runToolContract(listDesignationsTool, {
          sources: ['dhs_uflpa'],
          program,
        });
        return listDesignationsTool.output
          .parse(structuredContent)
          .designations.map(({ sourceEntryId }) => sourceEntryId);
      };
      const corps = 'xinjiang-production-and-construction-corps';
      expect(await list(I)).toContain(corps);
      expect(await list(II)).toEqual([
        'baowu-group-xinjiang-bayi-iron-and-steel-co-ltd',
        'cofco-sugar-holdings-co-ltd',
        'kashgar-construction-engineering-group-co-ltd',
        'no-4-vocation-skills-education-training-center',
        corps,
      ]);
      expect(await list('section 2 d 2 b v')).toContain(corps);
    } finally {
      await cleanup();
    }
  });

  it('opens an entry by its ID, and says of a miss that the ID can change', async () => {
    const { cleanup } = await listed();
    try {
      const params = { source: 'dhs_uflpa', entryId: 'COFCO-Sugar-Holdings-Co-Ltd' } as const;
      const ctx = createMockContext({ errors: designationResource.errors });
      expect(
        await designationResource.handler(
          params,
          ctx as Parameters<typeof designationResource.handler>[1],
        ),
      ).toMatchObject({
        sourceEntryId: 'cofco-sugar-holdings-co-ltd',
        primaryName: 'COFCO Sugar Holdings Co., Ltd.',
        features: [
          { type: II, value: ABOUT_II },
          { type: `Effective Date, ${II}`, value: '2023-12-11' },
        ],
      });
      const missed = await runToolContract(getDesignationTool, {
        source: 'dhs_uflpa',
        entryId: 'cofco-tunhe-sugar-co-ltd',
      });
      expect(missed.isError).toBe(true);
      expect(JSON.stringify(missed.structuredContent)).toMatch(
        /can change when the record is edited, so a miss does not show a delisting/,
      );
    } finally {
      await cleanup();
    }
  });

  it('screens bracketed subsidiaries and keeps unparsed labels out of the name index and in remarks on both surfaces', async () => {
    const state = await emptyGlobalService();
    try {
      const subCell = 'Sigma Co., Ltd. (and subsidiaries: Tau Co., Ltd.)';
      const incCell = 'Gamma Co., Ltd. (includes Delta Co., Ltd.)';
      const unparsedCell = 'Example Bank (and its subsidiaries)';
      const { entries, error } = await harvest(
        page({
          i: `${heading(ABOUT_I, I)}${table([
            [subCell, 'August 2, 2023'],
            [incCell, 'August 2, 2023'],
            [unparsedCell, 'August 2, 2023'],
          ])}`,
        }),
      );
      expect(error).toBeUndefined();
      await state.service.ingestDesignations([...entries.values()]);
      await state.service.rebuildSearchIndexes(harvested(DAY_1));
      await state.service.markSanctionsReady(entries.size);

      const screen = async (query: string) =>
        (
          await state.service.screenName(
            {
              query,
              entityType: 'organization',
              matchMode: 'strict',
              limit: 10,
              sources: ['dhs_uflpa'],
              autoFallback: false,
            },
            createMockContext(),
          )
        ).hits.map((hit) => [hit.sourceEntryId, hit.matchType, hit.matchedNameType]);

      expect(await screen('Tau Co., Ltd.')).toEqual([['tau-co-ltd', 'exact', 'primary']]);
      expect(await screen('Delta Co., Ltd.')).toEqual([['delta-co-ltd', 'exact', 'primary']]);
      expect(await screen('and its subsidiaries')).toEqual([]);

      const result = await runToolContract(getDesignationTool, {
        source: 'dhs_uflpa',
        entryId: 'example-bank',
      });
      expect(result.isError).toBeFalsy();
      const record = getDesignationTool.output.parse(result.structuredContent);
      expect(record.aliases).toEqual([]);
      expect(record.remarks).toBe(unparsedCell);
      const text = readText(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      );
      expect(text).toContain(unparsedCell);
    } finally {
      await state.cleanup();
    }
  });
});

describe('the reader itself', () => {
  it('accepts the smallest page the shared tests serve', async () => {
    const { entries, error } = await harvest(responses.get(DEFAULT_SOURCE_URLS.dhsUflpa) ?? '');
    expect(error).toBeUndefined();
    expect(entries.has(entryId)).toBe(true);
  });

  it.each<[string, (length: number) => string]>([
    ['and its', (length) => `X${' and its subsidiary'.repeat(length / 19)}`],
    ['and', (length) => `X${' and affiliated'.repeat(length / 15)}`],
    [
      'and its subsidiaries:',
      (length) => `X and its ${'subsidiaries: '.repeat(length / 14)}in xinjiang`,
    ],
  ])(
    'reads a cell of repeated %j in linear time',
    async (_words, build) => {
      const read = (cell: string) =>
        harvest(page({ i: `${heading(ABOUT_I, I)}${table([[cell, 'May 2, 2025']])}` }));
      await expectLinearTime(read, build, 40_000, 1_000);
    },
    0,
  );
});
