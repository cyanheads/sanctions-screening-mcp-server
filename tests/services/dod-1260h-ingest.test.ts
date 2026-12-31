/**
 * @fileoverview The section 1260H list's reader, over trimmed copies of the Defense
 * Department's Federal Register notices of 2024 and 2026, and damaged copies of them.
 * Every notice goes through the built ingester, with `fetch` answered at the network
 * edge.
 * @module tests/services/dod-1260h-ingest.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SOURCE_URLS, getServerConfig } from '@/config/server-config.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { buildDod1260hIngester } from '@/services/screening/dod-1260h-ingest.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import { parseXmlInOrder } from '@/services/screening/xml.js';
import { readText } from '../tools/_markdown-readback.js';
import {
  ANNUAL,
  entryId,
  type NoticeHead,
  noticeHead,
  noticeXml,
  responses,
  searchAnswer,
} from './_documents/dod_1260h.js';
import { DAY_1, harvested } from './_harvests.js';
import { emptyGlobalService } from './_helpers.js';
import { expectLinearTime } from './_linear-time.js';

const ADDITION = [
  'Notice of Designation of Chinese Military Company',
  'Notice of addition of a company to the Section 1260H List of Chinese Military Companies Operating in the United States.',
] as const;
const REMOVAL = [
  'Notice of Removal of Designated Chinese Military Company',
  'Notice of removal of a Company from the Section 1260H List of Chinese military companies operating in the United States.',
] as const;

const LISTS =
  '<P>The Deputy Secretary of Defense has determined that the following entities qualify for designation as “Chinese military companies,” and operate directly or indirectly in the United States in accordance with section 1260H:</P>';
const DROPS =
  '<P>The Deputy Secretary of Defense has determined that the following previously listed entities should be removed from the most recent Section 1260H List announced on January 7, 2025:</P>';
const DELISTS =
  '<P>The Deputy Secretary of Defense has decided to delist the following entity from the list of “Chinese military companies” in accordance with section 1260H, without prejudice to relisting the entity on additional or supplementary grounds:</P>';
const MANDARIN =
  '<P>The entity is also identified in Mandarin and can be found in this notice\'s docket on <E T="03">https://www.regulations.gov.</E> Search by the docket ID.</P>';

const fp = (...cells: string[]) => cells.map((cell) => `<FP SOURCE="FP-1">${cell}</FP>`).join('\n');
const bullet = (text: string) => `<P>• ${text}</P>`;

const CATL_GROUNDS =
  'CATL is indirectly affiliated with MIIT and is directly and indirectly affiliated with SASAC (Section 1260H(g)(2)(B)(i)(I)).';
const AVIC_GROUNDS =
  'AVIC is directly owned and controlled by SASAC (Section 1260H(g)(2)(B)(i)(I)).';
const AUTEL_ROBOTICS =
  '<P>Autel Robotics Co., Ltd. (Autel Robotics)</P><P>• Autel Robotics is a military-civil fusion contributor.</P>';
const BAIDU = `${fp('Baidu, Inc. (Baidu)')}${bullet('Baidu is indirectly affiliated with SASAC.')}`;

/** The annual list of June 2026, cut to the paragraphs that are irregular and a few that are not. */
const JUNE_LIST = [
  LISTS,
  fp('Autel Intelligent Technology Corp., Ltd. (Autel Technology)'),
  bullet('Autel Technology is a military-civil fusion contributor.'),
  AUTEL_ROBOTICS,
  // A page break inside a company's paragraph, and a former name with a short name of its own.
  `<FP SOURCE="FP-1">
     Aviation Industry Corporation of China, Ltd. (AVIC) (and AVIC subsidiaries: Avicopter PLC, AVIC Chengdu Aircraft Co., Ltd. (formerly Zhonghang Electronic Measuring Instruments Company Limited (ZEMIC)), Continental Aerospace Technologies, Inc., Jiangxi Hongdu Aviation Industry Co., Ltd.
     <PRTPAGE P="35190"/>
     (Hongdu Aviation), and Shenyang Aircraft Design Institute)
   </FP>`,
  bullet(AVIC_GROUNDS),
  BAIDU,
  fp(
    'China Communications Construction Group (Limited) (CCCG) (and CCCG subsidiaries: China Communications Construction (USA) Co., Ltd., China Communications Construction Company Limited (CCCC))',
  ),
  bullet('CCCG is directly owned and controlled by SASAC.'),
  fp(
    'China North Industries Group Corporation Limited (Norinco Group) (and Norinco Group subsidiaries: Inner Mongolia First Machinery Group Co., Ltd. . Kiekert USA Inc., and Merit Automotive Electronics Systems S.L.U)',
  ),
  bullet('Norinco Group is directly owned and controlled by SASAC.'),
  fp(
    'China South Industries Group Corporation (CSGC) (and CSGC subsidiaries: Changan US R&amp;D Center, Inc., China South Industries Group Corporation No. 59 Research Institute Co., Ltd.)',
  ),
  bullet('CSGC is directly owned and controlled by SASAC.'),
  fp(
    'Commercial Aircraft Corporation of China Limited (COMAC) (and COMAC subsidiaries: COMAC America Corporation Shanghai Aircraft Design and Research Institute, and Shanghai Aircraft Manufacturing Co., Ltd.)',
  ),
  bullet('COMAC is directly owned and controlled by SASAC.'),
  fp('Contemporary Amperex Technology Co., Ltd. (CATL)'),
  bullet(CATL_GROUNDS),
  fp('Hesai Group (also known as Hesai Technology Co., Ltd.)'),
  bullet('Hesai Group is directly affiliated with MIIT.'),
  fp(
    'Huawei Investment &amp; Holding Co., Ltd. (Huawei Holding) (and Huawei Holding subsidiary: Huawei Technologies Co., Ltd. (Huawei))',
  ),
  bullet('Huawei Holding is indirectly affiliated with SASAC.'),
  fp('Novogene Company Limited (Novogene)'),
  bullet('Novogene is indirectly owned by SASAC.'),
  fp('RoboSense Technology Co., Ltd.'),
  bullet('RoboSense is a military-civil fusion contributor.'),
  fp(
    'Semiconductor Manufacturing International Corporation (SMIC) (and SMIC subsidiaries: SMIC Holdings Limited (SMIC Holdings), SMIC Semiconductor Manufacturing (Shanghai) Co., Ltd (SMIC Shanghai), and SMIC, Americas)',
  ),
  bullet('SMIC is indirectly owned by SASAC.'),
  fp('WuXi AppTec Co., Ltd. (WuXi AppTec)'),
  bullet('WuXi AppTec is indirectly owned by SASAC.'),
];
const JUNE_END = [
  DROPS,
  fp('China Traffic Construction USA, Inc.', 'CNOOC China Limited (CNOOC China Ltd.)'),
  '<P>The list of entities designated as “Chinese military companies” in Mandarin can be found in this notice\'s docket on <E T="03">https://www.regulations.gov.</E></P>',
  '<P>Reconsideration Process</P>',
  '<P>Entities who are included on the 1260H List may request reconsideration of this decision.</P>',
  "<P>1. The listed entity's name and mailing address; and</P>",
];

/** A notice as the Federal Register holds it: its description, and its full text. */
interface Filed {
  head: NoticeHead;
  xml: string;
}

const file = (
  number: string,
  date: string,
  [title, action]: readonly [string, string | null],
  ...paragraphs: string[]
): Filed => ({
  head: noticeHead(number, date, title, action),
  xml: noticeXml(number, paragraphs.join('\n')),
});

const JUNE = file('2026-11571', '2026-06-10', ANNUAL, ...JUNE_LIST, ...JUNE_END);
/** The June list with one exact text of it replaced. */
const june = (from: string, to: string): Filed => {
  expect(JUNE.xml).toContain(from);
  return { ...JUNE, xml: JUNE.xml.replace(from, to) };
};

const removal = (number: string, date: string, ...cells: string[]) =>
  file(number, date, REMOVAL, DELISTS, fp(...cells), MANDARIN);
const addition = (number: string, date: string, ...paragraphs: string[]) =>
  file(number, date, ADDITION, LISTS, ...paragraphs);
/** A notice after every other. */
const later = (...cells: string[]) => removal('2027-00100', '2027-01-20', ...cells);

const WUXI = file(
  '2026-22840',
  '2026-11-10',
  [
    REMOVAL[0],
    'Notice of removal of a company from the 1260H List of Chinese military companies operating in the United States.',
  ],
  DELISTS,
  fp('WuXi AppTec Co., Ltd. (WuXi AppTec)'),
  bullet(
    'The Deputy Secretary of War has determined that WuXi AppTec should be removed from the most recent Section 1260H List that was published in the <E T="04">Federal Register</E> on June 10, 2026.',
  ),
  MANDARIN,
);
const NOVOGENE = removal('2026-25537', '2026-12-16', 'Novogene Co., Ltd. (Novogene)');
/** The June list and its removals through December 16, 2026. */
const CURRENT = [NOVOGENE, WUXI, JUNE];

afterEach(() => vi.unstubAllGlobals());

/** Answer the search with every notice of `filed`, newest first, and each one's address with its text. */
function serve(filed: readonly Filed[], search = searchAnswer(filed.map(({ head }) => head))) {
  const bodies = new Map([
    [DEFAULT_SOURCE_URLS.dod1260h, search],
    ...filed.map(({ head, xml }) => [head.full_text_xml_url, xml] as [string, string]),
  ]);
  const fetch = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const body = bodies.get(String(url));
    return new Response(body ?? 'not found', { status: body === undefined ? 404 : 200 });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

/** What a harvest yielded, the error that ended it, its report, and the addresses it asked. */
async function harvest(filed: readonly Filed[], search?: string) {
  const fetch = serve(filed, search);
  const ingester = buildDod1260hIngester(getServerConfig());
  const entries = new Map<string, NormalizedDesignation>();
  let error: unknown;
  try {
    for await (const entry of ingester.harvest(new AbortController().signal)) {
      entries.set(entry.sourceEntryId, entry);
    }
  } catch (err) {
    error = err;
  }
  return { asked: fetch.mock.calls, entries, error, report: ingester.report() };
}

/** An entry's names as `[primary, 'aka X', 'fka Y']`. */
const names = (entry: NormalizedDesignation | undefined) =>
  entry && [
    entry.primaryName,
    ...entry.payload.aliases.map(({ name, nameType }) => `${nameType} ${name}`),
  ];

const failure = (message: RegExp) => ({
  message: expect.stringMatching(message),
  data: { source: 'dod_1260h', reason: 'layout_changed' },
});

describe('the section 1260H list', () => {
  it('reads the newest annual list and takes off what later notices remove', async () => {
    const { asked, entries, error, report } = await harvest(CURRENT);
    expect(error).toBeUndefined();
    expect([...entries.keys()]).toEqual([
      'autel-intelligent-technology-corp-ltd',
      'autel-robotics-co-ltd',
      'aviation-industry-corporation-of-china-ltd',
      'avicopter-plc',
      'avic-chengdu-aircraft-co-ltd',
      'continental-aerospace-technologies-inc',
      'jiangxi-hongdu-aviation-industry-co-ltd',
      'shenyang-aircraft-design-institute',
      'baidu-inc',
      'china-communications-construction-group-limited',
      'china-communications-construction-usa-co-ltd',
      'china-communications-construction-company-limited',
      'china-north-industries-group-corporation-limited',
      'inner-mongolia-first-machinery-group-co-ltd',
      'kiekert-usa-inc',
      'merit-automotive-electronics-systems-s-l-u',
      'china-south-industries-group-corporation',
      'changan-us-r-d-center-inc',
      'china-south-industries-group-corporation-no-59-research-institute-co-ltd',
      'commercial-aircraft-corporation-of-china-limited',
      'comac-america-corporation',
      'shanghai-aircraft-design-and-research-institute',
      'shanghai-aircraft-manufacturing-co-ltd',
      'contemporary-amperex-technology-co-ltd',
      'hesai-group',
      'huawei-investment-holding-co-ltd',
      'huawei-technologies-co-ltd',
      'robosense-technology-co-ltd',
      'semiconductor-manufacturing-international-corporation',
      'smic-holdings-limited',
      'smic-semiconductor-manufacturing-shanghai-co-ltd',
      'smic-americas',
    ]);
    expect(report).toEqual({
      source: 'dod_1260h',
      accepted: 32,
      publishedAt: '2026-12-16',
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
    // One search, then each notice once, oldest first.
    expect(asked.map(([url]) => String(url))).toEqual([
      DEFAULT_SOURCE_URLS.dod1260h,
      'https://www.federalregister.gov/documents/full_text/xml/2026/06/10/2026-11571.xml',
      'https://www.federalregister.gov/documents/full_text/xml/2026/11/10/2026-22840.xml',
      'https://www.federalregister.gov/documents/full_text/xml/2026/12/16/2026-25537.xml',
    ]);
    for (const [, init] of asked) {
      expect(init?.headers).toMatchObject({ 'User-Agent': 'sanctions-screening-mcp-server' });
    }
  });

  it('stores a company with its grounds, its notice, and the date that notice was published', async () => {
    const { entries } = await harvest(CURRENT);
    expect(entries.get('contemporary-amperex-technology-co-ltd')).toEqual({
      id: 'dod_1260h:contemporary-amperex-technology-co-ltd',
      source: 'dod_1260h',
      sourceEntryId: 'contemporary-amperex-technology-co-ltd',
      primaryName: 'Contemporary Amperex Technology Co., Ltd.',
      entityType: 'organization',
      program: 'Section 1260H',
      designationDate: '2026-06-10',
      payload: {
        addresses: [],
        aliases: [{ name: 'CATL', nameType: 'aka' }],
        datesOfBirth: [],
        features: [
          { type: 'Grounds', value: CATL_GROUNDS },
          {
            type: 'Federal Register Notice',
            value: 'https://www.federalregister.gov/d/2026-11571',
          },
        ],
        identifiers: [],
        nationalities: [],
      },
    });
  });

  it('keeps the grounds on the parent, and links it with each subsidiary', async () => {
    const { entries } = await harvest(CURRENT);
    const avic = entries.get('aviation-industry-corporation-of-china-ltd');
    expect(names(avic)).toEqual(['Aviation Industry Corporation of China, Ltd.', 'aka AVIC']);
    expect(avic?.payload.subsidiaries).toEqual([
      'Avicopter PLC',
      'AVIC Chengdu Aircraft Co., Ltd.',
      'Continental Aerospace Technologies, Inc.',
      'Jiangxi Hongdu Aviation Industry Co., Ltd.',
      'Shenyang Aircraft Design Institute',
    ]);
    expect(avic?.payload.features?.[0]).toEqual({ type: 'Grounds', value: AVIC_GROUNDS });
    expect(avic?.payload).not.toHaveProperty('parentCompanies');
    const continental = entries.get('continental-aerospace-technologies-inc');
    expect(continental).toMatchObject({
      designationDate: '2026-06-10',
      payload: {
        aliases: [],
        features: [
          {
            type: 'Federal Register Notice',
            value: 'https://www.federalregister.gov/d/2026-11571',
          },
        ],
        parentCompanies: ['Aviation Industry Corporation of China, Ltd.'],
      },
    });
    expect(continental?.payload).not.toHaveProperty('subsidiaries');
  });

  it.each<[string, string[]]>([
    ['autel-robotics-co-ltd', ['Autel Robotics Co., Ltd.', 'aka Autel Robotics']],
    [
      'avic-chengdu-aircraft-co-ltd',
      [
        'AVIC Chengdu Aircraft Co., Ltd.',
        'fka Zhonghang Electronic Measuring Instruments Company Limited',
        'fka ZEMIC',
      ],
    ],
    [
      'jiangxi-hongdu-aviation-industry-co-ltd',
      ['Jiangxi Hongdu Aviation Industry Co., Ltd.', 'aka Hongdu Aviation'],
    ],
    [
      'china-communications-construction-group-limited',
      ['China Communications Construction Group (Limited)', 'aka CCCG'],
    ],
    [
      'china-communications-construction-usa-co-ltd',
      ['China Communications Construction (USA) Co., Ltd.'],
    ],
    ['kiekert-usa-inc', ['Kiekert USA Inc.']],
    ['comac-america-corporation', ['COMAC America Corporation']],
    ['smic-americas', ['SMIC, Americas']],
    ['hesai-group', ['Hesai Group', 'aka Hesai Technology Co., Ltd.']],
    ['changan-us-r-d-center-inc', ['Changan US R&D Center, Inc.']],
    ['robosense-technology-co-ltd', ['RoboSense Technology Co., Ltd.']],
  ])('reads the names of %s', async (id, expected) => {
    const { entries } = await harvest(CURRENT);
    expect(names(entries.get(id))).toEqual(expected);
  });

  it('divides the names printed with no comma only where the notice prints exactly them', async () => {
    const { entries } = await harvest([
      june('COMAC America Corporation Shanghai Aircraft', 'COMAC America Corp. Shanghai Aircraft'),
    ]);
    expect(entries.has('comac-america-corporation')).toBe(false);
    expect(entries.has('comac-america-corp-shanghai-aircraft-design-and-research-institute')).toBe(
      true,
    );
  });
});

describe('choosing the notices', () => {
  it('ignores a newer notice that only mentions the phrase, or asks for comments on a form', async () => {
    const unrelated = [
      ['Notice of OFAC Sanctions Actions', 'Notice.'],
      ['Agency Information Collection Activities; Submission for OMB Review', 'Notice.'],
      [
        'Information Collection Requirement; Defense Federal Acquisition Regulation Supplement; Prohibition on Procurement From Chinese Military Companies',
        'Notice and request for comments regarding a proposed extension of an approved information collection requirement.',
      ],
      ['Notice of Open Public Hearing', null],
    ] as const;
    const heads = unrelated.map(([title, action], i) =>
      noticeHead(`2027-0010${i}`, '2027-01-20', title, action),
    );
    const { asked, entries, error, report } = await harvest(
      CURRENT,
      searchAnswer([...heads, ...CURRENT.map(({ head }) => head)]),
    );
    expect(error).toBeUndefined();
    expect(entries.size).toBe(32);
    expect(report.publishedAt).toBe('2026-12-16');
    expect(asked).toHaveLength(4);
  });

  it.each<[string, string | null]>([
    // As printed on 29 October 2024.
    [
      'Notice of Removal of Designated Chinese Military Companies and Notice of Designation of Chinese Military Company; Supplemental Notice',
      'Notice of removal of a company from the 2023 Section 1260H List of Chinese Military Companies Operating in the United States and notice of designation of Chinese Military Company; supplemental notice.',
    ],
    // The Federal Register prints its own correction under the title it corrects, with no action.
    [ANNUAL[0], null],
    [
      `${ANNUAL[0]}; Correction`,
      'Notice of Chinese military companies operating in the United States; correction.',
    ],
    [ANNUAL[0], 'Notice; correction.'],
    ['Section 1260H List; Amendment', 'Notice.'],
    ['Notice of Amendment', 'Notice of amendment of the Section 1260H List.'],
    // The title and the action disagree.
    [REMOVAL[0], ADDITION[1]],
    [ADDITION[0], ANNUAL[1]],
    [
      REMOVAL[0],
      'Notice of removal of a company from, and addition of a company to, the Section 1260H List.',
    ],
  ])('fails on a newer notice about the list of no known kind: %j, %j', async (title, action) => {
    const unknown = file('2027-00100', '2027-01-20', [title, action], LISTS, fp('X Inc.'));
    const { entries, error } = await harvest([unknown, ...CURRENT]);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(
      failure(/notice 2027-00100 .* is about the list and is not an annual list/),
    );
  });

  it('passes over such a notice once a newer annual list replaces it', async () => {
    const unknown = file('2026-00100', '2026-01-20', ['Section 1260H List; Amendment', 'Notice.']);
    const { entries, error } = await harvest([...CURRENT, unknown]);
    expect(error).toBeUndefined();
    expect(entries.size).toBe(32);
  });

  it('replaces the list, and every notice applied to it, with a newer annual list', async () => {
    const next = file(
      '2027-05000',
      '2027-06-01',
      ANNUAL,
      LISTS,
      fp('Baidu Inc (Baidu)', 'WuXi AppTec Co., Ltd.'),
    );
    const { asked, entries, report } = await harvest([next, ...CURRENT]);
    expect([...entries.keys()]).toEqual(['baidu-inc', 'wuxi-apptec-co-ltd']);
    expect(entries.get('baidu-inc')).toMatchObject({
      primaryName: 'Baidu Inc',
      designationDate: '2027-06-01',
    });
    expect(report.publishedAt).toBe('2027-06-01');
    expect(asked).toHaveLength(2);
  });

  it.each<[string, string, RegExp]>([
    ['finds nothing', JSON.stringify({ count: 0 }), /found no annual list/],
    ['finds no annual list', searchAnswer([WUXI.head]), /found no annual list/],
    ['gives part of its results', searchAnswer([JUNE.head], 130), /gave 1 of 130 notices/],
    [
      'answers with a page',
      '<!DOCTYPE html><title>Request Access</title>',
      /did not answer with JSON/,
    ],
    [
      'answers with an error',
      '{"errors":{"conditions":"invalid"}}',
      /answered in another form, at count/,
    ],
    [
      'gives a notice no date',
      JSON.stringify({ count: 1, results: [{ ...JUNE.head, publication_date: null }] }),
      /answered in another form, at results\.0\.publication_date/,
    ],
    [
      'gives the list no full text',
      searchAnswer([{ ...JUNE.head, full_text_xml_url: null }]),
      /notice 2026-11571 has no full text to read/,
    ],
    [
      'names no web address for the full text',
      searchAnswer([{ ...JUNE.head, full_text_xml_url: 'file:///notice.xml' }]),
      /answered in another form, at results\.0\.full_text_xml_url/,
    ],
    [
      'names a relative address for the full text',
      searchAnswer([{ ...JUNE.head, full_text_xml_url: 'notice.xml' }]),
      /answered in another form, at results\.0\.full_text_xml_url/,
    ],
  ])('fails when the search %s', async (_case, search, message) => {
    const { entries, error } = await harvest(CURRENT, search);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(failure(message));
  });
});

describe('the notices of 2024, replayed', () => {
  const HESAI = 'Hesai Technology Co., Ltd. (Hesai)';
  const APRIL = file(
    '2024-06895',
    '2024-04-02',
    [ANNUAL[0], 'Notice of Chinese military companies.'],
    '<P>The Secretary of Defense has determined that the following entities qualify as “Chinese military companies” in accordance with Section 1260H:</P>',
    `<EXTRACT>${fp('Advanced Micro-Fabrication Equipment Inc. China (AMEC)', HESAI, 'IDG Capital Partners Co., Ltd. (IDG Capital)', 'Yangtze Memory Technologies Co., Ltd. (YMTC)')}</EXTRACT>`,
  );
  const [ADDED, REMOVED] = [ADDITION, REMOVAL];
  const LISTS_ONE =
    '<P>The Deputy Secretary of Defense has determined that the following entity qualifies as a “Chinese military <PRTPAGE P="84548"/> company” in accordance with Section 1260H:</P>';
  const FIRST_ADDITION = file('2024-24723', '2024-10-23', ADDED, LISTS_ONE, fp(HESAI));
  const FIRST_REMOVAL = file('2024-24726', '2024-10-23', REMOVED, DELISTS, fp(HESAI));
  const REPRINTED_REMOVAL = file('2024-25168', '2024-10-29', REMOVED, DELISTS, fp(HESAI));
  const REPRINTED_ADDITION = file('2024-25169', '2024-10-29', ADDED, LISTS_ONE, fp(HESAI));
  const TWO_REMOVED = file(
    '2024-30018',
    '2024-12-18',
    [
      'Notice of Removal of Designated Chinese Military Companies',
      'Notice of removal of two companies from the Section 1260H List of Chinese Military Companies Operating in the United States.',
    ],
    '<P>The Deputy Secretary of Defense has determined that the following entities should be removed from the list of “Chinese military companies,” as set out in 89 FR 22698 (April 2, 2024), based on current information:</P>',
    fp('IDG Capital Partners Co., Ltd., Advanced Micro-Fabrication Equipment Inc. China.'),
  );

  it('applies the notices of one day in document order', async () => {
    const wrongOrder = await harvest([FIRST_REMOVAL, FIRST_ADDITION, APRIL]);
    expect(wrongOrder.error).toBeUndefined();
    expect(wrongOrder.entries.has('hesai-technology-co-ltd')).toBe(false);
    // The search gives the newest first, and one day's notices in any order.
    for (const day of [
      [REPRINTED_ADDITION, REPRINTED_REMOVAL],
      [REPRINTED_REMOVAL, REPRINTED_ADDITION],
    ]) {
      const { entries, error } = await harvest([...day, FIRST_REMOVAL, FIRST_ADDITION, APRIL]);
      expect(error).toBeUndefined();
      expect(entries.get('hesai-technology-co-ltd')).toMatchObject({
        designationDate: '2024-10-29',
        payload: {
          features: [
            {
              type: 'Federal Register Notice',
              value: 'https://www.federalregister.gov/d/2024-25169',
            },
          ],
        },
      });
    }
  });

  it('orders document numbers by value, not by text', async () => {
    const renumbered = ({ xml }: Filed, number: string, title: readonly [string, string]) => ({
      head: noticeHead(number, '2024-10-29', ...title),
      xml: xml.replace(/FR Doc\. \S+/u, `FR Doc. ${number}`),
    });
    const { entries } = await harvest([
      renumbered(REPRINTED_ADDITION, '2024-10001', ADDED),
      renumbered(REPRINTED_REMOVAL, '2024-9999', REMOVED),
      APRIL,
    ]);
    expect(entries.has('hesai-technology-co-ltd')).toBe(true);
  });

  it('removes both companies of one paragraph', async () => {
    const { entries, error, report } = await harvest([TWO_REMOVED, APRIL]);
    expect(error).toBeUndefined();
    expect([...entries.keys()]).toEqual([
      'hesai-technology-co-ltd',
      'yangtze-memory-technologies-co-ltd',
    ]);
    expect(report.publishedAt).toBe('2024-12-18');
  });
});

describe('a later removal', () => {
  const removedBy = async (...filed: Filed[]) => {
    const before = new Set((await harvest([JUNE])).entries.keys());
    const { entries, error } = await harvest([...filed, JUNE]);
    expect(error).toBeUndefined();
    return [...before].filter((id) => !entries.has(id));
  };

  const heading = '<HD SOURCE="HD1">Baidu, Inc. (Baidu)</HD>';
  const decision = bullet(
    'The Deputy Secretary of Defense has determined that Baidu should be removed.',
  );

  it('accepts a short name introduced by the removal itself', async () => {
    const notice = file(
      '2027-00100',
      '2027-01-20',
      REMOVAL,
      DELISTS,
      '<HD>RoboSense Technology Co., Ltd. (RST)</HD>',
      bullet('RST should be removed.'),
      MANDARIN,
    );
    expect(await removedBy(notice)).toEqual(['robosense-technology-co-ltd']);
  });

  it.each(['HD', 'P'])('rejects a %s removal with a conflicting alias', async (tag) => {
    const notice = file(
      '2027-00100',
      '2027-01-20',
      REMOVAL,
      DELISTS,
      `<${tag}>RoboSense Technology Co., Ltd. (Baidu)</${tag}>`,
      decision,
      MANDARIN,
    );
    const { entries, error } = await harvest([notice, JUNE]);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(failure(/matches 2 listed companies/));
  });

  it('rejects a second removal decision under the same heading', async () => {
    const notice = file(
      '2027-00100',
      '2027-01-20',
      REMOVAL,
      DELISTS,
      heading,
      decision,
      bullet('The Deputy Secretary of Defense has determined that CATL should be removed.'),
      MANDARIN,
    );
    const { entries, error } = await harvest([notice, JUNE]);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(failure(/where its list should go on or end/));
  });

  it('ends a removal at a reconsideration heading', async () => {
    const notice = file(
      '2027-00100',
      '2027-01-20',
      REMOVAL,
      DELISTS,
      fp('Baidu, Inc.'),
      '<HD SOURCE="HD1">Reconsideration Process</HD>',
      '<P>Requests for reconsideration may be submitted in writing.</P>',
    );
    expect(await removedBy(notice)).toEqual(['baidu-inc']);
  });

  it.each([
    ['no bullet', heading],
    ['no determination', `${heading}${bullet('Baidu remains on the list.')}`],
    [
      'a different company',
      `${heading}${bullet('The Deputy Secretary of Defense has determined that CATL should be removed.')}`,
    ],
    ['a longer name', `${heading}${bullet('Baidu Research should be removed.')}`],
    ['an unknown heading', `<HD>Further Information</HD>${decision}`],
    ['a bullet after a closing heading', `<HD>Reconsideration Process</HD>${decision}`],
  ])('rejects a removal heading with %s before yielding anything', async (_label, block) => {
    const notice = file(
      '2027-00100',
      '2027-01-20',
      REMOVAL,
      DELISTS,
      fp('Novogene'),
      block,
      MANDARIN,
    );
    const { entries, error } = await harvest([notice, JUNE]);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(failure(/has .* (?:where its list|after its list)/));
  });

  it('does not treat a removal heading as an addition', async () => {
    const { error, entries } = await harvest([
      addition('2027-00100', '2027-01-20', heading, decision),
      JUNE,
    ]);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(failure(/has a HD paragraph/));
  });

  it('applies the December 29 removal after the two earlier notices', async () => {
    const company = 'ChangXin Memory Technologies, Inc. (CXMT)';
    const annual = june(BAIDU, `${BAIDU}${fp(company)}`);
    const notice = file(
      '2026-26493',
      '2026-12-29',
      REMOVAL,
      DELISTS,
      `<HD SOURCE="HD1">${company}</HD>`,
      bullet(
        'The Deputy Secretary of Defense has determined that CXMT should be removed from the most recent Section 1260H List that was announced in the <E T="04">Federal Register</E> on June 10, 2026.',
      ),
      MANDARIN,
    );
    const prior = await harvest([NOVOGENE, WUXI, annual]);
    const id = 'changxin-memory-technologies-inc';
    expect(names(prior.entries.get(id))).toEqual([
      'ChangXin Memory Technologies, Inc.',
      'aka CXMT',
    ]);
    const { entries, error, report } = await harvest([notice, NOVOGENE, WUXI, annual]);
    expect(error).toBeUndefined();
    expect(report.publishedAt).toBe('2026-12-29');
    expect([...entries.keys()]).toEqual([...prior.entries.keys()].filter((key) => key !== id));

    const { service, cleanup } = await emptyGlobalService();
    try {
      await service.ingestDesignations([...entries.values()]);
      await service.rebuildSearchIndexes(harvested(DAY_1));
      await service.markSanctionsReady(entries.size);
      for (const name of ['ChangXin Memory Technologies, Inc.', 'CXMT']) {
        const result = await runToolContract(screenNameTool, { name, sources: ['dod_1260h'] });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ hits: [], hasMore: false });
        expect(result.content).toContainEqual(
          expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('No potential matches found.'),
          }),
        );
      }
    } finally {
      await cleanup();
    }
  });

  it('recognizes a previous removal in the annual list when a later notice repeats it', async () => {
    const annual = june(
      DROPS,
      `${DROPS}<HD>Prior Company Limited (PCL)</HD>${bullet('PCL should be removed.')}`,
    );
    const { entries, error } = await harvest([later('Prior Company Limited'), annual]);
    expect(error).toBeUndefined();
    expect(entries.has('baidu-inc')).toBe(true);
  });

  it('reads mixed removal cells, matching the full name or an alias', async () => {
    const notice = file(
      '2027-00100',
      '2027-01-20',
      REMOVAL,
      DELISTS,
      heading,
      decision,
      fp('Novogene Co., Ltd.'),
      '<P>WuXi AppTec Co., Ltd. (WuXi AppTec)</P>',
      bullet('The Deputy Secretary of War has determined that WuXi AppTec should be removed.'),
      '<HD>RoboSense Technology Co., Ltd.</HD>',
      bullet(
        'The Deputy Secretary of War has determined that RoboSense Technology Co., Ltd. should be removed.',
      ),
      MANDARIN,
    );
    expect((await removedBy(notice)).sort()).toEqual([
      'baidu-inc',
      'novogene-company-limited',
      'robosense-technology-co-ltd',
      'wuxi-apptec-co-ltd',
    ]);
  });

  it.each<[string, string[], string[]]>([
    ['another spelling of its legal form', ['Baidu Incorporated'], ['baidu-inc']],
    [
      'a name the list gives beside another',
      ['Hesai Technology Co., Ltd. (Hesai)'],
      ['hesai-group'],
    ],
    [
      'its short name',
      ['Contemporary Amperex Tech Co., Ltd. (CATL)'],
      ['contemporary-amperex-technology-co-ltd'],
    ],
    ['its own comma', ['SMIC, Americas'], ['smic-americas']],
    [
      'two names with short names in one paragraph',
      ['Baidu, Inc. (Baidu), Novogene Co., Ltd. (Novogene)'],
      ['baidu-inc', 'novogene-company-limited'],
    ],
    [
      'two names joined by an and',
      ['WuXi AppTec Co., Ltd. and Novogene Co., Ltd.'],
      ['novogene-company-limited', 'wuxi-apptec-co-ltd'],
    ],
    [
      'a paragraph for each',
      ['Baidu, Inc.', 'RoboSense Technology Co., Ltd.'],
      ['baidu-inc', 'robosense-technology-co-ltd'],
    ],
    [
      'a parent and its subsidiary',
      [
        'Huawei Investment &amp; Holding Co., Ltd. (and Huawei Holding subsidiary: Huawei Technologies Co., Ltd.)',
      ],
      ['huawei-investment-holding-co-ltd', 'huawei-technologies-co-ltd'],
    ],
    [
      'a parent and its subsidiary, a paragraph for each',
      ['Huawei Investment &amp; Holding Co., Ltd.', 'Huawei Technologies Co., Ltd.'],
      ['huawei-investment-holding-co-ltd', 'huawei-technologies-co-ltd'],
    ],
  ])('takes a company off by %s', async (_form, cells, expected) => {
    expect((await removedBy(later(...cells))).sort()).toEqual(expected);
  });

  it('reads the grounds under each of several companies', async () => {
    const notice = file(
      '2027-00100',
      '2027-01-20',
      REMOVAL,
      DELISTS,
      fp('Baidu, Inc. (Baidu)'),
      bullet('Baidu should be removed.'),
      fp('RoboSense Technology Co., Ltd.'),
      bullet('RoboSense should be removed.'),
      MANDARIN,
    );
    expect(await removedBy(notice)).toEqual(['baidu-inc', 'robosense-technology-co-ltd']);
  });

  it('changes nothing for a company that an earlier notice, or the annual list, already took off', async () => {
    const reprint = later('Novogene Co., Ltd. (Novogene)', 'CNOOC China Limited');
    const { entries, error, report } = await harvest([reprint, ...CURRENT]);
    expect(error).toBeUndefined();
    expect(entries.size).toBe(32);
    expect(report.publishedAt).toBe('2027-01-20');
  });

  it('drops a removed subsidiary from its parent', async () => {
    const { entries } = await harvest([later('Kiekert USA Inc.'), JUNE]);
    expect(
      entries.get('china-north-industries-group-corporation-limited')?.payload.subsidiaries,
    ).toEqual([
      'Inner Mongolia First Machinery Group Co., Ltd.',
      'Merit Automotive Electronics Systems S.L.U',
    ]);
  });

  it.each<[string, string, RegExp]>([
    [
      'no listed company',
      'Example Co., Ltd. (Example)',
      /removes “Example Co\., Ltd\.”, which matches no listed/,
    ],
    [
      'one listed company and one that is not',
      'Baidu, Inc. (Baidu), Example Co., Ltd. (Example)',
      /removes “Example Co\., Ltd\.”, which matches no listed/,
    ],
    [
      'a parent and none of its subsidiaries',
      'Huawei Investment &amp; Holding Co., Ltd. (Huawei Holding)',
      /does not say whether its listed subsidiaries stay/,
    ],
    [
      'a parent and some of its subsidiaries',
      'Commercial Aircraft Corporation of China Limited (and COMAC subsidiary: COMAC America Corporation)',
      /does not say whether its listed subsidiaries stay/,
    ],
    [
      'a parent and its subsidiaries by no name',
      'Huawei Investment &amp; Holding Co., Ltd. and its subsidiaries',
      /where a company's name should be/,
    ],
  ])('fails when it names %s', async (_case, cell, message) => {
    const { entries, error } = await harvest([later(cell), ...CURRENT]);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(failure(message));
  });

  it('fails when a name matches two companies', async () => {
    const twins = june(
      fp('RoboSense Technology Co., Ltd.'),
      fp('RoboSense Technology Co., Ltd.', 'RoboSense Technology Company Limited'),
    );
    const { error } = await harvest([later('RoboSense Technology Co., Ltd.'), twins]);
    expect(error).toMatchObject(failure(/matches 2 listed companies/));
  });
});

describe('a later addition', () => {
  it('lists a company with its subsidiaries, grounds, and own date', async () => {
    const { entries, error } = await harvest([
      addition(
        '2027-00100',
        '2027-01-20',
        fp(
          'Example Group (and Example Group subsidiaries: Example One Co., Ltd. and Example Two Inc.)',
        ),
        bullet('Example Group is owned by SASAC.'),
        MANDARIN,
      ),
      ...CURRENT,
    ]);
    expect(error).toBeUndefined();
    expect(entries.size).toBe(35);
    expect(entries.get('example-group')).toMatchObject({
      designationDate: '2027-01-20',
      payload: {
        features: [
          { type: 'Grounds', value: 'Example Group is owned by SASAC.' },
          {
            type: 'Federal Register Notice',
            value: 'https://www.federalregister.gov/d/2027-00100',
          },
        ],
        subsidiaries: ['Example One Co., Ltd.', 'Example Two Inc.'],
      },
    });
    expect(entries.get('example-two-inc')?.payload.parentCompanies).toEqual(['Example Group']);
  });

  it('lists a company anew, the subsidiary it was', async () => {
    const { entries } = await harvest([
      addition(
        '2027-00100',
        '2027-01-20',
        fp('Huawei Technologies Company Limited (Huawei)', 'Baidu, Inc. (Baidu)'),
      ),
      ...CURRENT,
    ]);
    expect(entries.size).toBe(32);
    expect(entries.has('huawei-technologies-co-ltd')).toBe(false);
    expect(entries.get('huawei-technologies-company-limited')).toMatchObject({
      designationDate: '2027-01-20',
      payload: { parentCompanies: ['Huawei Investment & Holding Co., Ltd.'] },
    });
    expect(entries.get('huawei-investment-holding-co-ltd')?.payload.subsidiaries).toEqual([
      'Huawei Technologies Company Limited',
    ]);
    expect(entries.get('baidu-inc')?.designationDate).toBe('2027-01-20');
  });
});

describe('a damaged or unknown notice', () => {
  const BOT_CHECK = '<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>';

  it.each<[string, () => Filed, RegExp]>([
    [
      'cut in its list',
      () => ({ ...JUNE, xml: JUNE.xml.slice(0, JUNE.xml.length / 2) }),
      /ended before <\/NOTICE>/,
    ],
    ['replaced by a bot check', () => ({ ...JUNE, xml: BOT_CHECK }), /ended before <\/NOTICE>/],
    ['empty', () => ({ ...JUNE, xml: '' }), /ended before <\/NOTICE>/],
    [
      'another document',
      () => june('FR Doc. 2026-11571', 'FR Doc. 2026-11572'),
      /is another document's/,
    ],
    [
      'without its section',
      () => ({ ...JUNE, xml: JUNE.xml.replaceAll('SUPLINF>', 'PREAMB>') }),
      /has no supplementary information/,
    ],
    [
      'with a reworded introduction',
      () => june('following entities qualify', 'companies below qualify'),
      /does not introduce the companies/,
    ],
    [
      'with a reworded removal heading',
      () =>
        june(
          'the following previously listed entities should be removed from',
          'the entities below leave',
        ),
      /has a P paragraph, “The Deputy Secretary of Defense has determined that the entities below leave/,
    ],
    [
      'with a footnote on its list',
      () =>
        june(
          LISTS,
          `${LISTS}<FTNT><P><SU>1</SU> Hesai Technology Co., Ltd. remains a Chinese military company.</P></FTNT>`,
        ),
      /has a FTNT paragraph, “1 Hesai Technology Co\., Ltd\. remains/,
    ],
    [
      'with a footnote after its list',
      () =>
        june(
          '<P>Reconsideration Process</P>',
          '<P>Reconsideration Process</P><FTNT><P>Example Co. remains listed.</P></FTNT>',
        ),
      /“Example Co\. remains listed\.” after its list/,
    ],
    [
      'with a sentence inside its list',
      () => june(BAIDU, `<P>The following companies were listed before.</P>${BAIDU}`),
      /has a P paragraph, “The following companies were listed before/,
    ],
    [
      'with a company in a plain paragraph and no grounds',
      () => june(BAIDU, '<P>Baidu, Inc. (Baidu)</P>'),
      /has a P paragraph, “Baidu, Inc\. \(Baidu\)”/,
    ],
    [
      'with a company outside its list',
      () =>
        june(
          '<P>Reconsideration Process</P>',
          `<P>Reconsideration Process</P>${fp('Example Co.')}`,
        ),
      /“Example Co\.” after its list/,
    ],
    [
      'set as a table',
      () => ({
        ...JUNE,
        xml: JUNE.xml
          .replaceAll('<FP SOURCE="FP-1">', '<ROW><ENT>')
          .replaceAll('</FP>', '</ENT></ROW>'),
      }),
      /has a ROW paragraph/,
    ],
    [
      'listing a company twice',
      () => june(BAIDU, `${BAIDU}${fp('BAIDU INC')}`),
      /lists BAIDU INC twice/,
    ],
    [
      'with a company joined to another by no label',
      () => june('(and Huawei Holding subsidiary: Huawei Technologies', '(and Huawei Technologies'),
      /has “and Huawei Technologies Co\., Ltd\. \(Huawei\)” where a company's name/,
    ],
    [
      'with a label it does not know',
      () =>
        june('(and Huawei Holding subsidiary: Huawei', '(and its wholly owned subsidiary Huawei'),
      /has “and its wholly owned subsidiary Huawei Technologies Co\., Ltd\. \(Huawei\)” where a company's name/,
    ],
    [
      'listing no company',
      () => file('2026-11571', '2026-06-10', ANNUAL, LISTS, ...JUNE_END),
      /names no company/,
    ],
    [
      'with a first group under another introduction before its list',
      () =>
        june(
          LISTS,
          `<P>The following companies are designated under Part I:</P>${fp('First Group Co., Ltd. (First Group)')}${bullet('First Group is owned by SASAC.')}${LISTS}`,
        ),
      /“First Group Co\., Ltd\. \(First Group\)” before its list/,
    ],
    [
      'with a plain bulleted company before its list',
      () =>
        june(
          LISTS,
          `<P>Plain Para Co., Ltd.</P>${bullet('Plain Para is owned by SASAC.')}${LISTS}`,
        ),
      /before its list/,
    ],
    [
      'with a plain bulleted company after its list',
      () =>
        june(
          '<P>Reconsideration Process</P>',
          `<P>Reconsideration Process</P><P>Plain Para Co., Ltd.</P>${bullet('Plain Para is owned by SASAC.')}`,
        ),
      /after its list/,
    ],
    [
      'with a table before its list',
      () => june(LISTS, `<GPOTABLE><ROW><ENT>Hidden Table Corp.</ENT></ROW></GPOTABLE>${LISTS}`),
      /“Hidden Table Corp\.” before its list/,
    ],
    [
      'with a table after its list',
      () =>
        june(
          '<P>Reconsideration Process</P>',
          '<P>Reconsideration Process</P><GPOTABLE><ROW><ENT>Hidden Table Corp.</ENT></ROW></GPOTABLE>',
        ),
      /“Hidden Table Corp\.” after its list/,
    ],
    [
      'with a footnote before its list',
      () => june(LISTS, `<FTNT><P>Example Co. remains listed.</P></FTNT>${LISTS}`),
      /“Example Co\. remains listed\.” before its list/,
    ],
    [
      'with a second list introduction after its closing paragraph',
      () =>
        june(
          '<P>Reconsideration Process</P>',
          `<P>Reconsideration Process</P>${LISTS}<P>Late Added Corp.</P>`,
        ),
      /after its list/,
    ],
    [
      'with a stray removal introduction before its list',
      () => june(LISTS, `${DROPS}${LISTS}`),
      /before its list/,
    ],
    [
      'with a signature before its list',
      () => june(LISTS, `<SIG><NAME>Early Signer</NAME></SIG>${LISTS}`),
      /“Early Signer” before its list/,
    ],
    [
      'with an includes clause in a company cell',
      () => june('Baidu, Inc. (Baidu)', 'Baidu, Inc. (includes Other Co., Ltd.)'),
      /has “Other Co\., Ltd\.” where a company's name/,
    ],
    [
      'with multiple included companies in a company cell',
      () => june('Baidu, Inc. (Baidu)', 'Baidu, Inc. (includes Other Co., Ltd., Third Co., Ltd.)'),
      /has “Other Co\., Ltd\.” where a company's name/,
    ],
    [
      'with an unnamed subsidiaries parenthesis in a company cell',
      () => june('Baidu, Inc. (Baidu)', 'Baidu, Inc. (and its subsidiaries)'),
      /has “and its subsidiaries” where a company's name/,
    ],
    [
      'with a bare including clause in a company cell',
      () => june('Baidu, Inc. (Baidu)', 'Baidu, Inc. (including Tau Co., Ltd. and Rho Co., Ltd.)'),
      /has “including Tau Co\., Ltd\. and Rho Co\., Ltd\.” where a company's name/,
    ],
    [
      'with a nested non-name parenthesis on a subsidiary',
      () =>
        june(
          'Huawei Technologies Co., Ltd. (Huawei)',
          'Huawei Technologies Co., Ltd. (and its affiliates)',
        ),
      /has “and its affiliates” where a company's name/,
    ],
  ])('fails, with nothing stored, when %s', async (_damage, damaged, message) => {
    const { entries, error, report } = await harvest([damaged()]);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(failure(message));
    expect(report.accepted).toBe(0);
  });

  it('fails when a later notice is damaged, and keeps nothing of the list before it', async () => {
    const cut = { ...NOVOGENE, xml: NOVOGENE.xml.slice(0, -40) };
    const { entries, error } = await harvest([cut, WUXI, JUNE]);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(failure(/notice 2026-25537 ended before/));
  });

  it('fails when a removal notice also lists a company', async () => {
    const both = file(
      '2027-00100',
      '2027-01-20',
      REMOVAL,
      DELISTS,
      fp('Baidu, Inc.'),
      LISTS,
      fp('Example Co.'),
    );
    const { error } = await harvest([both, ...CURRENT]);
    expect(error).toMatchObject(
      failure(/notice 2027-00100 has a P paragraph, “The Deputy Secretary/),
    );
  });

  it('fails when a removal notice lists a company before its removals', async () => {
    const addedBefore = file(
      '2027-00100',
      '2027-01-20',
      REMOVAL,
      LISTS,
      fp('Phantom Added Corp. (Phantom)'),
      bullet('Phantom is owned by SASAC.'),
      DELISTS,
      fp('Baidu, Inc.'),
      MANDARIN,
    );
    const { entries, error } = await harvest([addedBefore, ...CURRENT]);
    expect(entries.size).toBe(0);
    expect(error).toMatchObject(failure(/notice 2027-00100 has .* before its list/));
  });

  it('allows benign headings and prose before and after its list', async () => {
    const withHeadings = june(
      LISTS,
      `<HD SOURCE="HD1">Background</HD><P>Statutory context.</P>${LISTS}`,
    );
    const withAfterHeading = {
      ...withHeadings,
      xml: withHeadings.xml.replace(
        '<P>Reconsideration Process</P>',
        '<P>Reconsideration Process</P><HD SOURCE="HD2">Contact Information</HD>',
      ),
    };
    const { entries, error } = await harvest([NOVOGENE, WUXI, withAfterHeading]);
    expect(error).toBeUndefined();
    expect(entries.size).toBe(32);
  });

  it('accepts the smallest list the shared tests serve', async () => {
    vi.stubGlobal('fetch', async (url: string) => new Response(responses.get(url)));
    const ingester = buildDod1260hIngester(getServerConfig());
    const ids: string[] = [];
    for await (const { sourceEntryId } of ingester.harvest(new AbortController().signal)) {
      ids.push(sourceEntryId);
    }
    expect(ids).toEqual([entryId]);
  });
});

describe('screening the section 1260H list', () => {
  async function listed() {
    const state = await emptyGlobalService();
    const { entries } = await harvest(CURRENT);
    await state.service.ingestDesignations([...entries.values()]);
    await state.service.rebuildSearchIndexes(harvested(DAY_1));
    await state.service.markSanctionsReady(entries.size);
    return state;
  }

  it('finds each company by its names, and none that a notice removed', async () => {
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
              sources: ['dod_1260h'],
              autoFallback: false,
            },
            createMockContext(),
          )
        ).hits.map((hit) => [hit.sourceEntryId, hit.matchType, hit.matchedNameType]);
      const catl = 'contemporary-amperex-technology-co-ltd';
      expect(await screen('Contemporary Amperex Technology Co., Ltd.')).toEqual([
        [catl, 'exact', 'primary'],
      ]);
      expect(await screen('CATL')).toEqual([[catl, 'exact', 'aka']]);
      expect(await screen('ZEMIC')).toEqual([['avic-chengdu-aircraft-co-ltd', 'exact', 'fka']]);
      expect(await screen('Hesai Technology Company Limited')).toEqual([
        ['hesai-group', 'strong', 'aka'],
      ]);
      expect(await screen('SMIC Americas')).toEqual([['smic-americas', 'exact', 'primary']]);
      expect(await screen('COMAC America Corporation')).toEqual([
        ['comac-america-corporation', 'exact', 'primary'],
      ]);
      expect(await screen('WuXi AppTec')).toEqual([]);
      expect(await screen('Novogene')).toEqual([]);
      const { kind } = await service.resolveDesignation(
        'dod_1260h',
        'Contemporary-Amperex-Technology-Co-Ltd',
      );
      expect(kind).toBe('found');
      expect(
        await service.screenIdentifier({
          value: '2026-11571',
          type: 'any',
          sources: ['dod_1260h'],
        }),
      ).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it('shows the grounds, the parent, and the subsidiaries on both surfaces', async () => {
    const { cleanup } = await listed();
    try {
      const open = async (id: string) => {
        const result = await runToolContract(getDesignationTool, {
          source: 'dod_1260h',
          entryId: id,
        });
        expect(result.isError).toBeFalsy();
        return {
          record: getDesignationTool.output.parse(result.structuredContent),
          text: readText(
            result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
          ),
        };
      };
      const parent = await open('aviation-industry-corporation-of-china-ltd');
      expect(parent.record.features).toContainEqual({ type: 'Grounds', value: AVIC_GROUNDS });
      expect(parent.record.subsidiaries).toContain('Continental Aerospace Technologies, Inc.');
      expect(parent.text).toContain(AVIC_GROUNDS);
      expect(parent.text).toContain('Continental Aerospace Technologies, Inc.');
      expect(parent.text).toContain('procurement restriction, not an asset freeze');
      const child = await open('continental-aerospace-technologies-inc');
      expect(child.record.parentCompanies).toEqual([
        'Aviation Industry Corporation of China, Ltd.',
      ]);
      expect(child.text).toContain('Aviation Industry Corporation of China, Ltd.');
      expect(child.text).not.toContain(AVIC_GROUNDS);
    } finally {
      await cleanup();
    }
  });
});

describe('parseXmlInOrder', () => {
  it('keeps elements and text in document order, white space and all', () => {
    const xml =
      '<?xml version="1.0"?><N a="1"><FP>A &amp; B <PRTPAGE P="3"/> (C)</FP>\n<P>x</P><!-- no --><FP>D</FP><E/></N>';
    expect(parseXmlInOrder(xml).children.at(-1)).toEqual({
      name: 'N',
      children: [
        { name: 'FP', children: ['A & B ', { name: 'PRTPAGE', children: [] }, ' (C)'] },
        '\n',
        { name: 'P', children: ['x'] },
        { name: 'FP', children: ['D'] },
        { name: 'E', children: [] },
      ],
    });
  });
});

describe('the cost of a notice', () => {
  it.each<[string, (length: number) => string]>([
    ['one introduction', (length) => 'following entities '.repeat(length / 19)],
    ['one closing', (length) => 'in Mandarin '.repeat(length / 12)],
  ])(
    'grows linearly in a paragraph of %s repeated',
    async (_words, build) => {
      const read = (text: string) => harvest([june(BAIDU, `${BAIDU}<P>${text}:</P>`)]);
      await expectLinearTime(read, build, 40_000, 1_000);
    },
    0,
  );
});
