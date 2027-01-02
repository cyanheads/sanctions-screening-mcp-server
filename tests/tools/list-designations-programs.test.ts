/**
 * @fileoverview The `program` filter of `sanctions_list_designations` and what an
 * empty page says about it: the published values a guess is contained in, every
 * value when it is in none, and a published program another filter emptied, which
 * never reads as unpublished.
 * @module tests/tools/list-designations-programs.test
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SourceCode } from '@/services/screening/types.js';
import { DAY_1, DAY_2, failed, harvested, recordRun } from '../services/_harvests.js';
import { type SeededService, seededGlobalService } from '../services/_helpers.js';
import { list, makeDesignation, withIdentifiers } from './_listing.js';
import { CONSTRUCT_VALUES, readBlocks } from './_markdown-readback.js';

const RUSSIA = 'The Russia (Sanctions) (EU Exit) Regulations 2019';
/** As `state_acn` prints it, U+0092 for the apostrophe. */
const CAATSA = 'Countering America\u{92}s Adversaries Through Sanctions Act (CAATSA) Section 231';

const entry = (source: SourceCode, sourceEntryId: string, program?: string, date?: string) =>
  makeDesignation({
    source,
    sourceEntryId,
    primaryName: `Listed ${source} ${sourceEntryId}`,
    ...(program ? { program } : {}),
    ...(date ? { designationDate: date } : {}),
  });

const CORPUS = [
  entry('uk', 'R1', RUSSIA, '2022-03-15'),
  entry('uk', 'R2', RUSSIA, '2022-04-01'),
  entry('uk', 'B1', 'The Belarus (Sanctions) (EU Exit) Regulations 2019', '2021-06-21'),
  entry('ofac_sdn', '17022', 'UKRAINE-EO13662, RUSSIA-EO14024', '2025-10-22'),
  entry('ofac_sdn', '2', 'RUSSIA-EO14024', '2022-02-24'),
  entry('ofac_consolidated', '17022', 'UKRAINE-EO13662', '2014-07-16'),
  entry('state_acn', 'C1', `Chemical Act; ${CAATSA}`, '2020-12-14'),
  entry('un', 'T1', 'Taliban', '2001-01-25'),
  entry('un', 'T2', 'Taliban', '2001-02-23'),
  entry('un', 'T3', 'Taliban'),
  entry('bis_dpl', 'D1', undefined, '2020-01-01'),
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'E1',
    primaryName: 'Listed Hull',
    payload: withIdentifiers({ type: 'IMO Number', value: '7654321' }),
  }),
];

describe('sanctions_list_designations program filter', () => {
  let seeded: SeededService;

  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations(CORPUS);
    await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
  });

  afterEach(async () => {
    await seeded.cleanup();
  });

  it('names the published values containing a guess, with their counts, on both surfaces', async () => {
    const guess = await list({ sources: ['uk'], program: 'Russia' });
    expect(guess).toMatchObject({ designations: [], totalAvailable: 0 });
    const named = `No stored entry on the selected lists has the program "Russia". Published values containing it: uk: "${RUSSIA}" (2).`;
    expect(guess.notice?.startsWith(named)).toBe(true);
    expect(guess.notice).toContain('NOT a clearance');
    expect(guess.notice).not.toContain('Belarus');
    expect(readBlocks(guess.text).map((block) => block.text)).toContain(guess.notice);

    // The value named is one the filter takes.
    expect((await list({ sources: ['uk'], program: RUSSIA })).ids).toEqual(['uk:R1', 'uk:R2']);
  });

  it('groups them by list, leaving out the lists with none', async () => {
    const { notice } = await list({ program: 'russia' });
    expect(notice).toContain(
      `Published values containing it: ofac_sdn: "RUSSIA-EO14024" (2); uk: "${RUSSIA}" (2). No stored entry on bis_el or bis_dpl carries a program.`,
    );
  });

  it('names the longer programs a match leaves out, so one list’s short name does not hide the rest', async () => {
    await seeded.service.ingestDesignations([
      entry('ca', 'russia-1', 'Russia', '2014-03-17'),
      entry('ca', 'russia-2', 'Russia', '2014-03-17'),
      entry('ofac_sdn', '3', 'BELARUS', '2006-06-19'),
      entry('ofac_sdn', '4', 'BELARUS-EO14038', '2021-08-09'),
    ]);
    const left = `"Russia" is a program of its own on ca. It does not match these longer ones, each with the stored entries that carry it: ofac_sdn: "RUSSIA-EO14024" (2); uk: "${RUSSIA}" (2). Pass one of them to list its entries.`;
    const matched = await list({ program: 'Russia' });
    expect(matched.ids).toEqual(['ca:russia-1', 'ca:russia-2']);
    expect(matched.notice).toContain(left);
    expect(readBlocks(matched.text).map((block) => block.text)).toContain(matched.notice);
    // Another filter that empties the match leaves the rest just as unsearched.
    const emptied = await list({ program: 'Russia', designatedFrom: '2022-01-01' });
    expect(emptied.totalAvailable).toBe(0);
    expect(emptied.notice).toContain(left);

    // On the list that has the whole program, too.
    expect((await list({ sources: ['ofac_sdn'], program: 'belarus' })).notice).toBe(
      '"belarus" is a program of its own on ofac_sdn. It does not match these longer ones, each with the stored entries that carry it: ofac_sdn: "BELARUS-EO14038" (1). Pass one of them to list its entries.',
    );
    // Part of a word is another program: UKR is not UKRAINE-EO13662.
    await seeded.service.ingestDesignations([entry('eu', 'U1', 'UKR', '2014-03-17')]);
    expect((await list({ program: 'UKR' })).notice ?? '').not.toContain('UKRAINE-EO13662');
    expect((await list({ sources: ['ca'], program: 'Russia' })).notice).toBeUndefined();
  });

  it('counts every entry that carries a longer program, one the page lists for carrying both included', async () => {
    await seeded.service.ingestDesignations([
      entry('ofac_sdn', '3', 'BELARUS', '2006-06-19'),
      entry('ofac_sdn', '4', 'BELARUS, BELARUS-EO14038', '2021-08-09'),
      entry('ofac_sdn', '5', 'BELARUS-EO14038', '2021-08-09'),
    ]);
    const { ids, notice, text } = await list({ sources: ['ofac_sdn'], program: 'BELARUS' });
    expect(ids).toEqual(['ofac_sdn:3', 'ofac_sdn:4']);
    expect(notice).toBe(
      '"BELARUS" is a program of its own on ofac_sdn. It does not match these longer ones, each with the stored entries that carry it: ofac_sdn: "BELARUS-EO14038" (2). Pass one of them to list its entries.',
    );
    expect(readBlocks(text).map((block) => block.text)).toContain(notice);
    // The count is of what passing the longer one lists.
    const longer = await list({ sources: ['ofac_sdn'], program: 'BELARUS-EO14038' });
    expect(longer.ids).toEqual(['ofac_sdn:4', 'ofac_sdn:5']);
  });

  it('lists every value of the selected lists when none contains the text', async () => {
    const { notice } = await list({ sources: ['uk', 'un', 'bis_el'], program: 'Narnia' });
    expect(notice).toContain(
      `No published value contains it. Every published value on the selected lists: uk: "The Belarus (Sanctions) (EU Exit) Regulations 2019" (1), "${RUSSIA}" (2), "UK-TEST-SHIPPING" (2); un: "Taliban" (3), "UN-TEST-1267" (3). No stored entry on bis_el carries a program.`,
    );
    expect(notice).toContain('NOT a clearance');
  });

  it('says a list publishes no program, and leaves one with no stored entry to the harvest notice', async () => {
    const { notice } = await list({ sources: ['bis_el', 'bis_dpl', 'bis_meu'], program: RUSSIA });
    expect(notice).toBe(
      `No stored entry on the selected lists has the program "${RUSSIA}". No stored entry on bis_el or bis_dpl carries a program. This is NOT a clearance — check sanctions_list_sources for loaded lists, or check the official source directly. bis_meu has no stored entries, so it was not searched.`,
    );
  });

  it('claims nothing about programs where no selected list has a stored entry', async () => {
    const { notice } = await list({ sources: ['bis_meu'], program: 'Russia' });
    expect(notice).toBe(
      'No stored entry on the selected lists has the program "Russia". This is NOT a clearance — check sanctions_list_sources for loaded lists, or check the official source directly. bis_meu has no stored entries, so it was not searched.',
    );
  });

  it('compares through letter case, accents, spacing, and punctuation, so a retyped value reaches it', async () => {
    for (const program of [
      CAATSA,
      "Countering America's Adversaries Through Sanctions Act (CAATSA) Section 231",
      'COUNTERING AMERICA’S ADVERSARIES THROUGH SANCTIONS ACT, CAATSA, SECTION 231',
      'Countering Americas Adversaries Through Sanctions Act (CAATSA) Section 231',
    ]) {
      expect((await list({ program })).ids, program).toEqual(['state_acn:C1']);
    }
    // Dropping the apostrophe in a partial query still suggests CAATSA via whole-word compact span.
    const partial = await list({
      sources: ['state_acn'],
      program: 'Countering Americas Adversaries',
    });
    expect(partial.notice).toContain(`Published values containing it: state_acn: "${CAATSA}" (1).`);
    // A genuinely different word still lists every published value.
    const { notice } = await list({
      sources: ['state_acn'],
      program: 'Countering American Adversaries',
    });
    expect(notice).toContain(
      `Every published value on the selected lists: state_acn: "Chemical Act" (1), "${CAATSA}" (1).`,
    );
  });

  it('matches South Sudan and SouthSudan across lists and surfaces UK longer-program notices without cross-word collisions (#196)', async () => {
    const UK_SOUTH_SUDAN = 'The South Sudan (Sanctions) (EU Exit) Regulations 2019';
    await seeded.service.ingestDesignations([
      entry('ofac_sdn', 'SS-1', 'SOUTH SUDAN', '2018-01-01'),
      entry('un', 'SS-2', 'SouthSudan', '2018-02-01'),
      entry('ca', 'SS-3', 'South Sudan', '2018-03-01'),
      entry('uk', 'SS-4', UK_SOUTH_SUDAN, '2019-04-01'),
      entry('ofac_sdn', 'D-1', 'DPRK', '2016-01-01'),
      entry('ofac_sdn', 'D-2', 'DPRK3', '2017-01-01'),
      entry('ofac_sdn', 'D-3', 'DPRK-NKSPEA', '2017-02-01'),
      entry('un', 'GB-1', 'GB', '2015-01-01'),
      entry('eu_833', 'BB-1', 'Annex XV: broadcasting ban', '2022-03-01'),
      entry('eu', 'SSD-1', 'SSD', '2015-02-01'),
      entry('mdb_debarred', 'CD-1', 'World Bank cross debarment', '2020-01-01'),
    ]);

    for (const query of ['South Sudan', 'South-Sudan', 'SouthSudan']) {
      const res = await list({ program: query });
      expect(res.ids, query).toEqual(['ofac_sdn:SS-1', 'un:SS-2', 'ca:SS-3']);
      expect(res.notice, query).toContain(
        `It does not match these longer ones, each with the stored entries that carry it: uk: "${UK_SOUTH_SUDAN}" (1).`,
      );
    }

    // Under ["uk", "un"] alone, SouthSudan still surfaces the UK longer program.
    const ukUn = await list({ sources: ['uk', 'un'], program: 'SouthSudan' });
    expect(ukUn.ids).toEqual(['un:SS-2']);
    expect(ukUn.notice).toContain(`uk: "${UK_SOUTH_SUDAN}" (1)`);

    // Under ["uk"] alone, SouthSudan suggests only the UK South Sudan title (not Russia or Belarus).
    const ukOnly = await list({ sources: ['uk'], program: 'SouthSudan' });
    expect(ukOnly.ids).toEqual([]);
    expect(ukOnly.notice).toContain(`Published values containing it: uk: "${UK_SOUTH_SUDAN}" (1).`);
    expect(ukOnly.notice).not.toContain('Belarus');
    expect(ukOnly.notice).not.toContain(RUSSIA);

    // Duplicate-spelling collapse on OFAC delimiter.
    const dup = await list({ sources: ['ofac_sdn'], program: 'South Sudan, SouthSudan' });
    expect(dup.ids).toEqual(['ofac_sdn:SS-1']);

    // Across lists, duplicate-delimited input matches OFAC alone and surfaces unmatched same-compact
    // lists alongside longer ones using "these other ones".
    const dupAll = await list({
      sources: ['ofac_sdn', 'uk', 'un', 'ca'],
      program: 'South Sudan, SouthSudan',
    });
    expect(dupAll.ids).toEqual(['ofac_sdn:SS-1']);
    expect(dupAll.notice).toBe(
      `"South Sudan, SouthSudan" is a program of its own on ofac_sdn. It does not match these other ones, each with the stored entries that carry it: uk: "${UK_SOUTH_SUDAN}" (1); un: "SouthSudan" (1); ca: "South Sudan" (1). Pass one of them to list its entries.`,
    );

    // When only strictly longer programs remain unmatched, phrasing stays "these longer ones".
    const dupLongerOnly = await list({
      sources: ['ofac_sdn', 'uk'],
      program: 'South Sudan, SouthSudan',
    });
    expect(dupLongerOnly.ids).toEqual(['ofac_sdn:SS-1']);
    expect(dupLongerOnly.notice).toBe(
      `"South Sudan, SouthSudan" is a program of its own on ofac_sdn. It does not match these longer ones, each with the stored entries that carry it: uk: "${UK_SOUTH_SUDAN}" (1). Pass one of them to list its entries.`,
    );

    // Same for duplicate-delimited Belarus across OFAC and Canada.
    await seeded.service.ingestDesignations([
      entry('ofac_sdn', 'BY-1', 'BELARUS', '2020-01-01'),
      entry('ca', 'BY-2', 'Belarus', '2020-02-01'),
    ]);
    const dupBelarus = await list({ sources: ['ofac_sdn', 'ca'], program: 'Belarus, Belarus' });
    expect(dupBelarus.ids).toEqual(['ofac_sdn:BY-1']);
    expect(dupBelarus.notice).toBe(
      '"Belarus, Belarus" is a program of its own on ofac_sdn. It does not match these other ones, each with the stored entries that carry it: ca: "Belarus" (1). Pass one of them to list its entries.',
    );
    expect((await list({ sources: ['ofac_sdn', 'ca'], program: 'Belarus' })).ids).toEqual([
      'ofac_sdn:BY-1',
      'ca:BY-2',
    ]);
    expect(
      (await list({ sources: ['ofac_sdn', 'ca'], program: 'Belarus' })).notice,
    ).toBeUndefined();

    // DPRK3 and DPRK-3 match identically; DPRK names only DPRK-NKSPEA (never DPRK3).
    expect((await list({ program: 'DPRK3' })).ids).toEqual(['ofac_sdn:D-2']);
    expect((await list({ program: 'DPRK-3' })).ids).toEqual(['ofac_sdn:D-2']);
    const dprk = await list({ sources: ['ofac_sdn'], program: 'DPRK' });
    expect(dprk.ids).toEqual(['ofac_sdn:D-1']);
    expect(dprk.notice).toContain('ofac_sdn: "DPRK-NKSPEA" (1).');
    expect(dprk.notice).not.toContain('DPRK3');

    // GB never collides with "broadcasting ban"; SSD never collides with "cross debarment".
    const gb = await list({ program: 'GB' });
    expect(gb.ids).toEqual(['un:GB-1']);
    expect(gb.notice ?? '').not.toContain('broadcasting ban');
    const gbMiss = await list({ sources: ['eu_833'], program: 'GB' });
    expect(gbMiss.notice).toContain('No published value contains it.');

    const ssd = await list({ program: 'SSD' });
    expect(ssd.ids).toEqual(['eu:SSD-1']);
    expect(ssd.notice ?? '').not.toContain('cross debarment');
    const ssdMiss = await list({ sources: ['mdb_debarred'], program: 'SSD' });
    expect(ssdMiss.notice).toContain('No published value contains it.');
  });

  it('reads a cell copied off a row as the programs it joins', async () => {
    const { designations, notice } = await list({
      sources: ['ofac_sdn', 'uk'],
      program: 'UKRAINE-EO13662, RUSSIA-EO14024',
    });
    expect(designations).toEqual([]);
    expect(notice).toContain(
      'No stored entry on the selected lists has "UKRAINE-EO13662, RUSSIA-EO14024" as one program. On ofac_sdn it reads as several, and program takes one. Published values containing it or one of them: ofac_sdn: "RUSSIA-EO14024" (2), "UKRAINE-EO13662" (1).',
    );
  });

  it('counts an OFAC party on each list that carries the program, and once in the total', async () => {
    const sources = ['ofac_sdn', 'ofac_consolidated'];
    expect((await list({ sources, program: 'ukraine-eo13662' })).totalAvailable).toBe(1);
    const { notice } = await list({ sources, program: 'Ukraine' });
    expect(notice).toContain(
      'ofac_sdn: "UKRAINE-EO13662" (1); ofac_consolidated: "UKRAINE-EO13662" (1).',
    );
  });

  it('says another filter emptied a published program, with its count and no spelling advice', async () => {
    const { notice } = await list({ sources: ['un'], program: 'taliban', identifierType: 'imo' });
    expect(notice).toBe(
      'The program "taliban" is published on the selected lists: un: "Taliban" (3). None of those entries also matches identifierType "imo". This is NOT a clearance — check sanctions_list_sources for loaded lists, or check the official source directly. An identifier published only in free-text remarks or notes is not indexed by category.',
    );

    const both = await list({
      program: 'Taliban',
      identifierType: 'imo',
      designatedFrom: '2026-01-01',
    });
    expect(both.notice).toContain(
      'un: "Taliban" (3). None of those entries also matches identifierType "imo" and a designation date on or after 2026-01-01.',
    );
    // T3 has no date, but no identifier either, so it is not one the date left out.
    expect(both.notice).not.toContain('left out');

    const window = await list({ program: 'Taliban', designatedFrom: '2026-01-01' });
    expect(window.notice).toContain('None of those entries also matches a designation date');
    expect(window.notice).toContain('so left out: 1 on un.');
  });

  /** What an empty or past-the-end page reads as, by how its notice opens. */
  const kindOf = (notice: string | undefined): string => {
    if (!notice) return 'rows';
    if (notice.startsWith('Offset ')) return 'past the end';
    if (notice.startsWith('The program ') && notice.includes('is published')) return 'published';
    if (notice.includes('has no letter or digit')) return 'names nothing';
    if (notice.includes('as one program')) return 'several';
    if (notice.includes('Published values containing it:')) return 'contained';
    if (notice.includes('No published value contains it.')) return 'absent';
    return `other: ${notice}`;
  };

  it.each([
    ['Narnia', ['absent', 'absent', 'absent', 'absent']],
    ['Taliban', ['rows', 'published', 'published', 'past the end']],
    ['Talib', ['contained', 'contained', 'contained', 'contained']],
    ['—', ['names nothing', 'names nothing', 'names nothing', 'names nothing']],
    ['UKRAINE-EO13662, RUSSIA-EO14024', ['several', 'several', 'several', 'several']],
    ['UKRAINE-EO13662', ['rows', 'published', 'published', 'past the end']],
  ])('reads %j the same way whatever else is set', async (program, kinds) => {
    const sources = ['ofac_sdn', 'un'];
    const others = [
      {},
      { identifierType: 'imo' },
      { designatedFrom: '1990-01-01', designatedTo: '1990-12-31' },
      { offset: 50 },
    ];
    const pages = await Promise.all(others.map((other) => list({ sources, program, ...other })));
    expect(pages.map(({ notice }) => kindOf(notice))).toEqual(kinds);
    for (const { notice, totalAvailable } of pages) {
      if (totalAvailable === 0) expect(notice).toContain('NOT a clearance');
      expect(notice ?? '').not.toContain('spelling');
    }
  });

  it('shows a program with no letter or digit every value to choose from', async () => {
    const { notice } = await list({ sources: ['un'], program: '—' });
    expect(notice).toContain(
      'The program "—" has no letter or digit, so it matches nothing. Every published value on the selected lists: un: "Taliban" (3), "UN-TEST-1267" (3).',
    );
  });

  it('puts the clamp first and the harvest state last', async () => {
    await recordRun(seeded.service, DAY_2, 'error', [...harvested(DAY_2, ['uk']), ...failed('un')]);
    const { notice } = await list({ sources: ['un'], program: 'Narnia', limit: 500 });
    expect(notice).toMatch(
      /^Requested limit 500 clamped to 100 records\. No stored entry .*official source directly\. un was last harvested /,
    );
  });

  it('shows published program text in content[] as text', async () => {
    const values = CONSTRUCT_VALUES.filter((value) => /[\p{L}\p{N}]/u.test(value));
    await seeded.service.ingestDesignations(
      values.map((value, index) => entry('eu', `H${index}`, value)),
    );
    const { notice, text } = await list({ sources: ['eu'], program: 'zz' });
    for (const value of values) expect(notice).toContain(`"${value.trim()}" (`);
    const block = readBlocks(text).find(({ text: read }) => read.startsWith('No stored entry'));
    expect(block?.text).toBe(notice);
    expect(block?.marks).toEqual([]);
  });
});
