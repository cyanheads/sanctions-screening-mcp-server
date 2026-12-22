/**
 * @fileoverview The designation-date window of `sanctions_list_designations`:
 * what each input accepts, which entries it matches, the newest-first order and
 * its paging, the OFAC record a party is shown by, and what the notice says of
 * the entries no window can place.
 * @module tests/tools/list-designations-dates.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import { SOURCE_CODES } from '@/services/screening/types.js';
import { DAY_1, DAY_2, failed, harvested, recordRun } from '../services/_harvests.js';
import {
  emptyGlobalService,
  type SeededService,
  seededGlobalService,
} from '../services/_helpers.js';
import { list, makeDesignation, walk, withIdentifiers } from './_listing.js';
import { readText } from './_markdown-readback.js';

const OFAC = ['ofac_sdn', 'ofac_consolidated'];
const IMO = { type: 'IMO Number', value: '7654321' };

/**
 * Beside the fixture's dated entries: two OFAC parties whose records carry
 * different dates, a day shared across lists, and lists with entries no window
 * can place.
 */
const CORPUS = [
  makeDesignation({
    source: 'ofac_sdn',
    sourceEntryId: '17022',
    primaryName: 'Later On SDN',
    program: 'WINDOW-P',
    designationDate: '2025-10-22',
  }),
  makeDesignation({
    source: 'ofac_consolidated',
    sourceEntryId: '17022',
    primaryName: 'Later On SDN',
    program: 'WINDOW-P',
    designationDate: '2014-07-16',
  }),
  makeDesignation({
    source: 'ofac_sdn',
    sourceEntryId: '18962',
    primaryName: 'Later On Consolidated',
    designationDate: '2015-12-22',
  }),
  makeDesignation({
    source: 'ofac_consolidated',
    sourceEntryId: '18962',
    primaryName: 'Later On Consolidated',
    designationDate: '2026-07-27',
  }),
  // One day on three lists, its entry IDs in neither numeric nor stored order.
  ...['10', '9', '0009'].map((sourceEntryId) =>
    makeDesignation({
      source: 'uk',
      sourceEntryId,
      primaryName: `Shared Day UK ${sourceEntryId}`,
      designationDate: '2020-12-31',
    }),
  ),
  makeDesignation({
    source: 'un',
    sourceEntryId: '3',
    primaryName: 'Shared Day UN',
    designationDate: '2020-12-31',
  }),
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'a1',
    primaryName: 'Shared Day Entity List',
    designationDate: '2020-12-31',
    payload: withIdentifiers(IMO),
  }),
  // The Entity List dates most entries, the Unverified List none.
  ...['a2', 'a3'].map((sourceEntryId) =>
    makeDesignation({ source: 'bis_el', sourceEntryId, primaryName: `Undated ${sourceEntryId}` }),
  ),
  makeDesignation({
    source: 'bis_uvl',
    sourceEntryId: 'b1',
    primaryName: 'Undated Unverified One',
    payload: withIdentifiers(IMO),
  }),
  makeDesignation({
    source: 'bis_uvl',
    sourceEntryId: 'b2',
    primaryName: 'Undated Unverified Two',
  }),
  // Date text as published, and a day no calendar has.
  makeDesignation({
    source: 'state_acn',
    sourceEntryId: 'c1',
    primaryName: 'Date In Words',
    designationDate: 'June 2020',
  }),
  makeDesignation({
    source: 'state_acn',
    sourceEntryId: 'c2',
    primaryName: 'No Such Day',
    designationDate: '2023-02-29',
  }),
  makeDesignation({
    source: 'state_acn',
    sourceEntryId: 'c3',
    primaryName: 'Dated Nonproliferation',
    designationDate: '2023-02-28',
  }),
];

describe('sanctions_list_designations date window', () => {
  let seeded: SeededService;

  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations(CORPUS);
    await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
  });

  afterEach(async () => {
    await seeded.cleanup();
  });

  it('matches both bounds inclusively and lists newest first', async () => {
    const window = {
      sources: ['eu', 'uk'],
      designatedFrom: '2023-07-19',
      designatedTo: '2024-04-02',
    };
    const listed = await list(window);
    expect(listed.ids).toEqual(['uk:FX-1010', 'eu:FX-9009']);
    expect(listed.designations.map((row) => row.designationDate)).toEqual([
      '2024-04-02',
      '2023-07-19',
    ]);
    expect(listed).toMatchObject({ totalAvailable: 2, totalCount: 2, hasMore: false });
    expect(listed.text.indexOf('2024-04-02')).toBeLessThan(listed.text.indexOf('2023-07-19'));

    // A day inside either bound leaves that entry out.
    expect((await list({ ...window, designatedFrom: '2023-07-20' })).ids).toEqual(['uk:FX-1010']);
    expect((await list({ ...window, designatedTo: '2024-04-01' })).ids).toEqual(['eu:FX-9009']);
  });

  it('takes either bound alone, or one day as both', async () => {
    const sources = ['eu', 'uk'];
    expect((await list({ sources, designatedFrom: '2024-04-02' })).ids).toEqual([
      'uk:FX-4004',
      'uk:FX-1010',
    ]);
    expect((await list({ sources, designatedTo: '2023-02-20' })).ids).toEqual([
      'eu:FX-3003',
      'uk:0009',
      'uk:9',
      'uk:10',
    ]);
    expect(
      (await list({ sources, designatedFrom: '2024-04-02', designatedTo: '2024-04-02' })).ids,
    ).toEqual(['uk:FX-1010']);
  });

  it('reads an empty string as no bound and trims the rest', async () => {
    const plain = await list({ sources: ['eu', 'uk', 'bis_el'] });
    // Without a bound the order is by list, then entry ID, and undated entries are in it.
    expect(plain.ids).toEqual([
      'eu:FX-3003',
      'eu:FX-9009',
      'uk:0009',
      'uk:9',
      'uk:10',
      'uk:FX-1010',
      'uk:FX-4004',
      'bis_el:a1',
      'bis_el:a2',
      'bis_el:a3',
    ]);
    expect(
      await list({ sources: ['eu', 'uk', 'bis_el'], designatedFrom: '', designatedTo: '' }),
    ).toEqual(plain);

    expect((await list({ sources: ['uk'], designatedFrom: '', designatedTo: '2020-12-31' })).ids)
      // One bound left blank beside a real one is that bound alone.
      .toEqual(['uk:0009', 'uk:9', 'uk:10']);
    expect((await list({ sources: ['uk'], designatedFrom: ' \t2024-09-10\n' })).ids).toEqual([
      'uk:FX-4004',
    ]);
    // A leap day is a day.
    expect((await list({ sources: ['uk'], designatedFrom: '2024-02-29' })).totalAvailable).toBe(2);
  });

  it.each(['designatedFrom', 'designatedTo'])(
    'rejects a %s that is no calendar date',
    async (field) => {
      for (const value of [
        '   ',
        '2023-02-29',
        '2026-11-31',
        '2026-13-01',
        '2026-11',
        '2026',
        '2026-1-1',
        '11/01/2026',
        '2026-11-01T00:00:00Z',
        'yesterday',
      ]) {
        const result = await runToolContract(listDesignationsTool, { [field]: value } as never);
        expect(result.structuredContent, value).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            message: expect.stringContaining(field),
            data: {
              reason: 'invalid_date_filter',
              recovery: { hint: expect.stringContaining('YYYY-MM-DD') },
            },
          },
        });
      }
    },
  );

  it('rejects a start after the end, naming both', async () => {
    const result = await runToolContract(listDesignationsTool, {
      designatedFrom: '2026-12-01',
      designatedTo: '2026-11-30',
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        message: expect.stringMatching(/2026-12-01.*after.*2026-11-30/),
        data: { reason: 'invalid_date_filter' },
      },
    });
  });

  it('breaks a shared day by list, then entry ID', async () => {
    const day = { designatedFrom: '2020-12-31', designatedTo: '2020-12-31' };
    const expected = ['uk:0009', 'uk:9', 'uk:10', 'un:3', 'bis_el:a1'];
    expect((await list(day)).ids).toEqual(expected);

    // A page boundary at every place inside the day neither repeats nor skips a row.
    for (const limit of [1, 2, 3, 4]) {
      const pages = await walk(day, limit);
      expect(pages.flatMap((page) => page.ids)).toEqual(expected);
      expect(pages.map((page) => page.totalAvailable)).toEqual(pages.map(() => 5));
      expect(pages.map((page) => page.nextOffset)).toEqual(
        pages.map((_, index) => (index === pages.length - 1 ? undefined : (index + 1) * limit)),
      );
    }
  });

  it('shows an OFAC party by its SDN record unless only the Consolidated one is in the window', async () => {
    const consolidatedDay = await list({
      sources: OFAC,
      designatedFrom: '2014-07-16',
      designatedTo: '2014-07-16',
    });
    expect(consolidatedDay.designations).toMatchObject([
      {
        source: 'ofac_consolidated',
        sourceEntryId: '17022',
        sources: OFAC,
        designationDate: '2014-07-16',
      },
    ]);
    expect(consolidatedDay.totalAvailable).toBe(1);
    expect(consolidatedDay.text).toContain(
      '**Designated:** 2014-07-16 (the `ofac_consolidated` record)',
    );

    // Both records of 18962 are in this window and the Consolidated one is the
    // newer; the party is still its SDN record, and sorts by that record's date.
    const both = await list({ sources: OFAC, designatedFrom: '2015-01-01' });
    expect(both.ids).toEqual([
      'ofac_sdn:17022',
      'ofac_consolidated:FX-2002',
      'ofac_sdn:FX-8008',
      'ofac_sdn:FX-1001',
      'ofac_sdn:18962',
    ]);
    expect(both.designations.at(-1)).toMatchObject({
      sources: OFAC,
      designationDate: '2015-12-22',
    });
    expect(both.totalAvailable).toBe(5);

    // From 2016 on only its Consolidated record is left, and it leads the page.
    expect((await list({ sources: OFAC, designatedFrom: '2016-01-01' })).ids[0]).toBe(
      'ofac_consolidated:18962',
    );
    // One OFAC list alone never names the other.
    const sdn = await list({ sources: ['ofac_sdn'], designatedTo: '2015-12-31' });
    expect(sdn.designations).toMatchObject([{ sourceEntryId: '18962', sources: ['ofac_sdn'] }]);
  });

  it('combines with program and identifierType', async () => {
    expect((await list({ program: 'WINDOW-P', designatedTo: '2020-01-01' })).ids).toEqual([
      'ofac_consolidated:17022',
    ]);
    const ships = await list({ identifierType: 'imo', designatedFrom: '2020-01-01' });
    expect(ships.ids).toEqual(['uk:FX-4004', 'bis_el:a1']);
    expect(ships.designations.map((row) => row.matchingIdentifierCount)).toEqual([1, 1]);
  });

  describe('entries no window can place', () => {
    const undated = 'No published designation date, so left out: ';

    it('are counted per list beside the hits and on an empty page', async () => {
      const sentence = `${undated}2 on bis_el, 2 on bis_uvl (every entry).`;
      const hits = await list({
        sources: ['bis_uvl', 'bis_el', 'uk'],
        designatedFrom: '2020-12-31',
      });
      expect(hits.ids).toHaveLength(6);
      expect(hits.notice).toBe(sentence);
      expect(readText(hits.text)).toContain(sentence);

      const empty = await list({ sources: ['bis_el', 'bis_uvl'], designatedFrom: '2026-01-01' });
      expect(empty.designations).toEqual([]);
      expect(empty.notice).toMatch(/^No designations found.*NOT a clearance/);
      expect(empty.notice?.endsWith(sentence)).toBe(true);
    });

    it('are counted after the other filters', async () => {
      const listed = await list({
        sources: ['bis_el', 'bis_uvl'],
        identifierType: 'imo',
        designatedFrom: '2020-01-01',
      });
      expect(listed.ids).toEqual(['bis_el:a1']);
      expect(listed.notice).toBe(`${undated}1 on bis_uvl (every entry the other filters match).`);
    });

    it('include date text that is not a calendar date, which is not called unpublished', async () => {
      const listed = await list({ sources: ['state_acn'], designatedTo: '2030-01-01' });
      expect(listed.ids).toEqual(['state_acn:c3']);
      expect(listed.notice).toBe(
        'Published date text that is not a calendar date, so left out: 2 on state_acn.',
      );
    });

    it('go unmentioned without a date bound, or where every entry has a date', async () => {
      expect((await list({ sources: ['bis_el', 'bis_uvl', 'state_acn'] })).notice).toBeUndefined();
      expect(
        (await list({ sources: ['bis_uvl'], designatedFrom: '', designatedTo: '' })).notice,
      ).toBeUndefined();
      expect(
        (await list({ sources: ['uk'], designatedFrom: '2020-01-01' })).notice,
      ).toBeUndefined();
    });

    it('come after what the page means and before the harvest state', async () => {
      await recordRun(seeded.service, DAY_2, 'error', [
        ...harvested(
          DAY_2,
          SOURCE_CODES.filter((code) => code !== 'bis_el'),
        ),
        ...failed('bis_el'),
      ]);
      const listed = await list({
        sources: ['bis_el'],
        designatedFrom: '2020-01-01',
        limit: 500,
        offset: 9,
      });
      expect(listed.notice).toMatch(
        /^Requested limit 500 clamped to 100 records\. Offset 9 is past the end .*\. No published designation date, so left out: 2 on bis_el\. bis_el was last harvested /,
      );
    });
  });

  it('says on an empty window what a designation date is not', async () => {
    const empty = await list({
      sources: ['uk'],
      designatedFrom: '2026-12-01',
      designatedTo: '2026-12-21',
    });
    expect(empty.notice).toContain('a designation date from 2026-12-01 to 2026-12-21');
    expect(empty.notice).toContain('NOT a clearance');
    expect(empty.notice).toMatch(/not (when|the day) .*publish/);
    expect(empty.notice).not.toMatch(/program|remarks/);

    const bounded = async (bounds: object) =>
      (await list({ sources: ['bis_uvl'], ...bounds })).notice;
    expect(await bounded({ designatedFrom: '2026-12-01' })).toContain(
      'a designation date on or after 2026-12-01',
    );
    expect(await bounded({ designatedTo: '2026-12-01' })).toContain(
      'a designation date on or before 2026-12-01',
    );
    expect(await bounded({ designatedFrom: '2026-12-01', designatedTo: '2026-12-01' })).toContain(
      'a designation date of 2026-12-01',
    );
  });

  it('never presents the window as what a list gained', async () => {
    const texts = [
      JSON.stringify(listDesignationsTool.description),
      ...Object.values(listDesignationsTool.input.shape).map((field) => field.description ?? ''),
      ...(listDesignationsTool.errors ?? []).flatMap(({ when, recovery }) => [when, recovery]),
      (await list({ sources: ['bis_uvl'], designatedFrom: '2026-12-01' })).notice ?? '',
      (await list({ sources: ['uk'], designatedFrom: '2026-12-01' })).notice ?? '',
      (await list({ sources: ['bis_el'], designatedFrom: '2020-01-01' })).notice ?? '',
    ];
    expect(texts.filter((text) => /\badd(ed|ition|itions)\b/i.test(text))).toEqual([]);
  });
});

describe('sanctions_list_designations date validation order', () => {
  let empty: SeededService;

  beforeEach(async () => {
    empty = await emptyGlobalService();
  });

  afterEach(async () => {
    await empty.cleanup();
  });

  it.each([
    [{ program: ' ', designatedFrom: 'x' }, 'program_not_searchable', 'Program'],
    [{ designatedFrom: 'x', designatedTo: 'y' }, 'invalid_date_filter', 'designatedFrom'],
    [{ designatedFrom: '2026-01-01', designatedTo: 'y' }, 'invalid_date_filter', 'designatedTo'],
    [{ designatedFrom: '2026-01-02', designatedTo: '2026-01-01' }, 'invalid_date_filter', 'after'],
    [{ designatedFrom: '2026-01-01', designatedTo: '' }, 'mirror_not_ready', 'mirror'],
  ])('answers %j with %s', async (input, reason, message) => {
    const result = await runToolContract(listDesignationsTool, input as never);
    expect(result.structuredContent).toMatchObject({
      error: { message: expect.stringContaining(message), data: { reason } },
    });
  });
});
