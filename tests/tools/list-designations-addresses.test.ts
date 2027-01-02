/**
 * @fileoverview The `address` filter and opt-in `matchingAddresses` field of
 * `sanctions_list_designations` (issue #192): input validation, word-order and
 * street-word equivalence matching, country inclusion, OFAC collapse and merge,
 * combined filter notices without double-counting, paging, and disclosures.
 * @module tests/tools/list-designations-addresses.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import {
  addressQuery,
  addressTokens,
  canonicalizeAddressWords,
  hasAllAddressTokens,
  mergeAddresses,
} from '@/services/screening/address-index.js';
import type { AddressRecord, NormalizedDesignation } from '@/services/screening/types.js';
import { DAY_1, harvested, recordRun } from '../services/_harvests.js';
import {
  emptyGlobalService,
  type SeededService,
  seededGlobalService,
} from '../services/_helpers.js';
import { expectLinearTime } from '../services/_linear-time.js';
import { list, makeDesignation, walk } from './_listing.js';
import { readBlocks } from './_markdown-readback.js';

const withAddresses = (...addresses: AddressRecord[]): NormalizedDesignation['payload'] => ({
  aliases: [],
  identifiers: [],
  addresses,
  datesOfBirth: [],
  nationalities: [],
});

const CORPUS: NormalizedDesignation[] = [
  // Numbered BIS Entity List entries modeled on the real CSL records.
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'ADDR-01-HK',
    primaryName: 'Address 01',
    designationDate: '2024-06-12',
    payload: withAddresses(
      { full: 'Unit D, 16/F One Capital Place, 18 Luard Rd, Wan Chai, Hong Kong', country: 'HK' },
      { full: 'Unit D, 16/F One Capital Place, 18 Luard Rd, Wan Chai, Hong Kong', country: 'CN' },
    ),
  }),
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'ADDR-01-TR',
    primaryName: 'Address 01',
    designationDate: '2024-06-12',
    payload: withAddresses({
      full: 'No: 52 Hasat Sk., Kamara Ic Kapi No: 1, Merkez Mah., Sisli, Istanbul, 34381, TR',
      country: 'TR',
    }),
  }),
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'ADDR-05',
    primaryName: 'Address 05',
    designationDate: '2024-08-23',
    payload: withAddresses({
      full: 'Room 1005, 10/F, Ho King Commercial Centre, 2-16 Fa Yuen St, Mong Kok, Hong Kong',
      country: 'HK',
    }),
  }),
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'ADDR-07',
    primaryName: 'Address 07',
    designationDate: '2024-08-23',
    payload: withAddresses({
      full: 'Rm 1318, 13/F, Hollywood Plaza, 610 Nathan Road, Mongkok, Kowloon, Hong Kong',
      country: 'HK',
    }),
  }),
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'ADDR-11',
    primaryName: 'Address 11',
    designationDate: '2024-08-23',
    payload: withAddresses({
      full: 'Flat/Rm A 12/F, ZJ 300, 135 Bonham Strand, Sheung Wan, Hong Kong',
      country: 'HK',
    }),
  }),
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'ADDR-13',
    primaryName: 'Address 13',
    designationDate: '2024-10-30',
    payload: withAddresses({
      full: 'Room 1905, Ho King Commercial Center, 2-16 Fayuen St, Mongkok, Hong Kong',
      country: 'HK',
    }),
  }),
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'ADDR-17',
    primaryName: 'Address 17',
    designationDate: '2024-10-30',
    payload: withAddresses({
      full: 'Unit 04, 7/F, Ho King Commercial Ctr., 2-16 Fa Yuen Street, Kowloon, Hong Kong',
      country: 'HK',
    }),
  }),
  // All 7 equivalence pairs + non-7 noise words + St. Petersburg + Wanchai + duplicate row.
  makeDesignation({
    source: 'uk',
    sourceEntryId: 'EQ-1',
    primaryName: 'Equivalence Holder',
    program: 'The South Sudan (Sanctions) (EU Exit) Regulations 2019',
    designationDate: '2023-05-01',
    payload: withAddresses(
      { full: '400 Sunset Blvd, Bldg 7, Fifth Ave, Metropolis', country: 'Testland' },
      { full: '400 Sunset Blvd, Bldg 7, Fifth Ave, Metropolis', country: 'Testland' },
      { full: 'Unrelated Harbor Pier, Port City', country: 'Portia' },
    ),
  }),
  makeDesignation({
    source: 'uk',
    sourceEntryId: 'NOISE-1',
    primaryName: 'Abbreviation Noise Holder',
    designationDate: '2023-05-02',
    payload: withAddresses(
      { full: '100 Palm Bay, FL, USA', country: 'USA' },
      { full: 'Dr. Fatemi Plaza, Tehran', country: 'Iran' },
      { full: 'Rue Ste. Catherine, Montreal', country: 'Canada' },
      { full: 'Dom 3, Str. 1, Moscow', country: 'Russia' },
      { full: 'Nevsky prospekt 150E, St. Petersburg, Russia', country: 'Russia' },
      { full: '12 Lockhart Rd, Wanchai, Hong Kong', country: 'Hong Kong' },
    ),
  }),
  // Shared OFAC party: SDN has Addr A + unrelated Addr X; Consolidated has Addr A + Addr B.
  makeDesignation({
    source: 'ofac_sdn',
    sourceEntryId: '77001',
    primaryName: 'Shared Address Corp',
    program: 'SOUTH SUDAN',
    designationDate: '2024-02-10',
    payload: {
      aliases: [],
      identifiers: [{ type: 'IMO Number', value: '9001122' }],
      addresses: [
        { full: '26/1 Sofiyskaya Embankment, Moscow, Russia', country: 'Russia' },
        { full: '999 Other Alley, Elsewhere', country: 'Otherland' },
      ],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
  makeDesignation({
    source: 'ofac_consolidated',
    sourceEntryId: '77001',
    primaryName: 'Shared Address Corp',
    program: 'CONS-ADDR-ONLY',
    designationDate: '2023-01-15',
    payload: {
      aliases: [],
      identifiers: [{ type: 'IMO Number', value: '9001122' }],
      addresses: [
        { full: '26/1 Sofiyskaya Embankment, Moscow, Russia', country: 'Russia' },
        { full: '26/1 Sofiyskaya Embankment, Bldg 2, Moscow, Russia', country: 'Russia' },
      ],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
  // Shared OFAC party where ONLY Consolidated has the matching address.
  makeDesignation({
    source: 'ofac_sdn',
    sourceEntryId: '77002',
    primaryName: 'Consolidated Only Address Corp',
    program: 'SOUTH SUDAN',
    designationDate: '2024-03-01',
    payload: withAddresses({ full: '10 Quiet Lane, Nowhere', country: 'Nowhere' }),
  }),
  makeDesignation({
    source: 'ofac_consolidated',
    sourceEntryId: '77002',
    primaryName: 'Consolidated Only Address Corp',
    program: 'SOUTH SUDAN',
    designationDate: '2024-03-01',
    payload: withAddresses({ full: '19 Vavilova St, Moscow, Russia', country: 'Russia' }),
  }),
  // Undated entry WITH matching address (for combined address + date window no-double-counting).
  makeDesignation({
    source: 'un',
    sourceEntryId: 'UN-ADDR-NODATE',
    primaryName: 'Undated Moscow Entry',
    program: 'SouthSudan',
    payload: withAddresses({ full: '19 Vavilova Street, Moscow, Russia', country: 'Russia' }),
  }),
  // Dated entry WITHOUT address (in window, left out by address filter).
  makeDesignation({
    source: 'ca',
    sourceEntryId: 'CA-NOADDR-DATED',
    primaryName: 'Canada Dated No Address',
    program: 'South Sudan',
    designationDate: '2024-02-15',
  }),
  // Undated entry WITHOUT address (missing both — must NOT be double-counted in combined query).
  makeDesignation({
    source: 'ca_terror',
    sourceEntryId: 'CT-NEITHER',
    primaryName: 'Terror Neither Date Nor Address',
  }),
  // Non-Latin (Cyrillic) + punctuation-heavy address.
  makeDesignation({
    source: 'eu_833',
    sourceEntryId: 'CYR-1',
    primaryName: 'Cyrillic Address Entity',
    designationDate: '2024-05-01',
    payload: withAddresses({
      full: 'ул. Софийская Набережная, д. 26/1, Москва',
      country: 'Russia',
    }),
  }),
];

describe('sanctions_list_designations address validation (unready mirror)', () => {
  let empty: SeededService;

  beforeEach(async () => {
    empty = await emptyGlobalService();
  });

  afterEach(async () => {
    await empty.cleanup();
  });

  it.each(['   ', '\t\n '])(
    'rejects whitespace-only address %j as address_not_searchable before mirror readiness',
    async (address) => {
      const result = await runToolContract(listDesignationsTool, { address });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'address_not_searchable',
            recovery: { hint: expect.stringContaining('address') },
          },
        },
      });
    },
  );

  it('reads an empty address string as no filter, failing on readiness like any other call', async () => {
    const result = await runToolContract(listDesignationsTool, { address: '' });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'mirror_not_ready' } },
    });
  });
});

describe('sanctions_list_designations address filter', () => {
  let seeded: SeededService;

  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations(CORPUS);
    await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
  });

  afterEach(async () => {
    await seeded.cleanup();
  });

  it('finds all five BIS numbered-address acceptance shapes with street-word equivalences', async () => {
    expect((await list({ sources: ['bis_el'], address: 'One Capital Place' })).ids).toEqual([
      'bis_el:ADDR-01-HK',
    ]);
    expect((await list({ sources: ['bis_el'], address: '18 Luard Road' })).ids).toEqual([
      'bis_el:ADDR-01-HK',
    ]);
    expect((await list({ sources: ['bis_el'], address: '18 Luard Rd' })).ids).toEqual([
      'bis_el:ADDR-01-HK',
    ]);
    expect((await list({ sources: ['bis_el'], address: 'Ho King Commercial Centre' })).ids).toEqual(
      ['bis_el:ADDR-05', 'bis_el:ADDR-13', 'bis_el:ADDR-17'],
    );
    expect((await list({ sources: ['bis_el'], address: '135 Bonham Strand' })).ids).toEqual([
      'bis_el:ADDR-11',
    ]);
    expect((await list({ sources: ['bis_el'], address: 'Room 1318' })).ids).toEqual([
      'bis_el:ADDR-07',
    ]);
    // Every bis_el entry has an address, so no "No published address" notice appears.
    expect((await list({ sources: ['bis_el'], address: '18 Luard Road' })).notice).toBeUndefined();
  });

  it('applies all 7 equivalences in any word order, deduplicates matchingAddresses, and leaves noisy abbreviations apart', async () => {
    const eq = await list({
      sources: ['uk'],
      address: 'Avenue Fifth Building 7 Boulevard Sunset Testland',
    });
    expect(eq.ids).toEqual(['uk:EQ-1']);
    // Only the matching address is returned, deduplicated (not the duplicate copy or Harbor Pier).
    expect(eq.designations[0]?.matchingAddresses).toEqual([
      { full: '400 Sunset Blvd, Bldg 7, Fifth Ave, Metropolis', country: 'Testland' },
    ]);
    expect(eq.text).toContain(
      '**Matching addresses:**\n- 400 Sunset Blvd, Bldg 7, Fifth Ave, Metropolis — Testland',
    );
    expect(eq.text).not.toContain('Harbor Pier');

    // Noisy abbreviations are NOT conflated.
    expect((await list({ sources: ['uk'], address: 'Palm Bay Floor' })).ids).toEqual([]);
    expect((await list({ sources: ['uk'], address: 'Drive Fatemi' })).ids).toEqual([]);
    expect((await list({ sources: ['uk'], address: 'Suite Catherine' })).ids).toEqual([]);
    expect((await list({ sources: ['uk'], address: 'Dom 3 Street 1' })).ids).toEqual([]);
    // Word splits stay distinct: Wan Chai vs Wanchai, Fa Yuen vs Fayuen.
    expect((await list({ sources: ['uk'], address: 'Wan Chai' })).ids).toEqual([]);
    expect((await list({ sources: ['uk'], address: 'Wanchai' })).ids).toEqual(['uk:NOISE-1']);
    expect((await list({ sources: ['bis_el'], address: 'Fa Yuen' })).ids).toEqual([
      'bis_el:ADDR-05',
      'bis_el:ADDR-17',
    ]);
    expect((await list({ sources: ['bis_el'], address: 'Fayuen' })).ids).toEqual([
      'bis_el:ADDR-13',
    ]);
    // Disclosed St / St. overlap matches St. Petersburg.
    expect((await list({ sources: ['uk'], address: 'Street Petersburg' })).ids).toEqual([
      'uk:NOISE-1',
    ]);
  });

  it('indexes country tokens when absent from full and renders country only once when already at end of full', async () => {
    // Fixture ofac_consolidated:FX-2002 has full: "99 Commerce Way, Testopolis", country: "Testland".
    const res = await list({ sources: ['ofac_consolidated'], address: 'Commerce Way Testland' });
    expect(res.ids).toEqual(['ofac_consolidated:FX-2002']);
    expect(res.designations[0]?.matchingAddresses).toEqual([
      { full: '99 Commerce Way, Testopolis', country: 'Testland' },
    ]);
    expect(res.text).toContain('- 99 Commerce Way, Testopolis — Testland');

    // Fixture ofac_sdn:FX-1001 ends with ", Testland" — country must NOT repeat.
    const ended = await list({ sources: ['ofac_sdn'], address: '1 Test St' });
    expect(ended.ids).toEqual(['ofac_sdn:FX-1001']);
    expect(ended.text).toContain('- 1 Test Street, Testograd, Testland\n');
    expect(ended.text).not.toContain('Testland — Testland');
  });

  it('handles non-Latin addresses and treats FTS5 operators/punctuation safely', async () => {
    const cyr = await list({ sources: ['eu_833'], address: 'Софийская Набережная 26/1' });
    expect(cyr.ids).toEqual(['eu_833:CYR-1']);

    // Hostile FTS5 syntax does not throw and matches nothing with non-clearance notice.
    const hostile = await list({ address: 'NOT OR NEAR "unclosed" * ^ (test)' });
    expect(hostile.ids).toEqual([]);
    expect(hostile.notice).toContain('NOT a clearance');

    // Punctuation-only (no letters/digits) returns 0 rows with non-clearance notice, no error,
    // and skips no-address / neither-bucket counts even when lists without addresses are selected.
    for (const query of [
      { sources: ['bis_el'], address: '—' },
      { sources: ['ofac_sdn', 'ca', 'ca_terror'], address: '—' },
      { sources: ['ofac_sdn', 'ca', 'ca_terror'], address: '.,/()' },
      { sources: ['ofac_sdn', 'ca', 'ca_terror'], address: '—', designatedFrom: '2024-01-01' },
      { sources: ['ofac_sdn', 'ca', 'ca_terror'], address: '—', program: 'SOUTH SUDAN' },
    ]) {
      const punct = await list(query);
      expect(punct.ids, JSON.stringify(query)).toEqual([]);
      expect(punct.totalAvailable, JSON.stringify(query)).toBe(0);
      expect(punct.notice, JSON.stringify(query)).toContain('has no letter or digit');
      expect(punct.notice, JSON.stringify(query)).toContain('NOT a clearance');
      expect(punct.notice, JSON.stringify(query)).not.toContain(
        'No published address, so left out',
      );
      expect(punct.notice, JSON.stringify(query)).not.toContain(
        'Neither a published address nor a calendar designation date',
      );
      expect(punct.notice, JSON.stringify(query)).not.toContain(
        'No published designation date, so left out',
      );
    }
  });

  it('omits matchingAddresses when address is omitted or empty string', async () => {
    const omitted = await list({ sources: ['bis_el'] });
    expect(omitted.designations.length).toBeGreaterThan(0);
    for (const row of omitted.designations) expect(row).not.toHaveProperty('matchingAddresses');
    expect(omitted.text).not.toContain('Matching addresses:');

    const blank = await list({ sources: ['bis_el'], address: '' });
    expect(blank).toEqual(omitted);
  });

  it('filters OFAC copies before collapse and merges matchingAddresses SDN-first, deduplicated', async () => {
    // Both OFAC copies match: SDN kept as source, sources names both, matchingAddresses merges SDN + Consolidated.
    const both = await list({
      sources: ['ofac_sdn', 'ofac_consolidated'],
      address: '26/1 Sofiyskaya Embankment',
    });
    expect(both.totalAvailable).toBe(1);
    expect(both.designations[0]).toMatchObject({
      source: 'ofac_sdn',
      sourceEntryId: '77001',
      sources: ['ofac_sdn', 'ofac_consolidated'],
      matchingAddresses: [
        { full: '26/1 Sofiyskaya Embankment, Moscow, Russia', country: 'Russia' },
        { full: '26/1 Sofiyskaya Embankment, Bldg 2, Moscow, Russia', country: 'Russia' },
      ],
    });

    // Only Consolidated matches address 19 Vavilova: keeps ofac_consolidated, completeOfacSources names both.
    const consOnly = await list({
      sources: ['ofac_sdn', 'ofac_consolidated'],
      address: '19 Vavilova Street',
    });
    expect(consOnly.totalAvailable).toBe(1);
    expect(consOnly.designations[0]).toMatchObject({
      source: 'ofac_consolidated',
      sourceEntryId: '77002',
      sources: ['ofac_sdn', 'ofac_consolidated'],
      matchingAddresses: [{ full: '19 Vavilova St, Moscow, Russia', country: 'Russia' }],
    });

    // Single OFAC list selected: returns only that list's matching addresses.
    const sdnOnly = await list({ sources: ['ofac_sdn'], address: '26/1 Sofiyskaya Embankment' });
    expect(sdnOnly.designations[0]?.matchingAddresses).toEqual([
      { full: '26/1 Sofiyskaya Embankment, Moscow, Russia', country: 'Russia' },
    ]);
  });

  it('reports three disjoint left-out buckets without double-counting when combined with date bounds', async () => {
    // Combined address + date window partitions eligible entries cleanly across three disjoint buckets:
    // - UN-ADDR-NODATE has matching address ("19 Vavilova") and NO date -> `unplaced` only.
    // - CA-NOADDR-DATED has date in window (2024-02-15) and NO address -> `withoutAddress` only.
    // - CT-NEITHER has NO date and NO address -> `withoutAddressAndDate` only.
    const combined = await list({
      sources: ['ofac_consolidated', 'un', 'ca', 'ca_terror'],
      address: '19 Vavilova',
      designatedFrom: '2024-01-01',
      designatedTo: '2024-12-31',
    });
    expect(combined.ids).toEqual(['ofac_consolidated:77002']);
    expect(combined.notice).toContain(
      'No published address, so left out: 1 on ca (every entry the other filters match).',
    );
    expect(combined.notice).toContain(
      'No published designation date, so left out: 1 on un (every entry the other filters match).',
    );
    expect(combined.notice).toContain(
      'Neither a published address nor a calendar designation date, so left out: 1 on ca_terror (every entry).',
    );
    // Zero double-counting across buckets: each source appears only in its own bucket.
    expect(combined.notice).not.toMatch(
      /No published address, so left out:[^.]*\b(un|ca_terror)\b/,
    );
    expect(combined.notice).not.toMatch(
      /No published designation date, so left out:[^.]*\b(ca|ca_terror)\b/,
    );
    expect(combined.notice).not.toMatch(
      /Neither a published address nor a calendar designation date, so left out:[^.]*\b(un|ca)\b/,
    );

    // Paging across multiple pages reports no-address notice on EVERY page, never the neither-bucket without dates.
    const pages = await walk({ sources: ['bis_el', 'ca'], address: 'Hong Kong' }, 2);
    expect(pages.length).toBeGreaterThanOrEqual(3);
    for (const page of pages) {
      expect(page.notice).toContain('No published address, so left out: 1 on ca (every entry).');
      expect(page.notice).not.toContain('Neither a published address');
    }
    expect(pages.flatMap((page) => page.ids)).toEqual([
      'bis_el:ADDR-01-HK',
      'bis_el:ADDR-05',
      'bis_el:ADDR-07',
      'bis_el:ADDR-11',
      'bis_el:ADDR-13',
      'bis_el:ADDR-17',
    ]);

    // Single-filter queries stay unchanged (neither-bucket appears only when both address and date bounds are set).
    const addressOnly = await list({ sources: ['ca_terror'], address: 'Moscow' });
    expect(addressOnly.notice).toContain(
      'No published address, so left out: 1 on ca_terror (every entry).',
    );
    expect(addressOnly.notice).not.toContain('Neither a published address');

    const dateOnly = await list({ sources: ['ca_terror'], designatedFrom: '2024-01-01' });
    expect(dateOnly.notice).toContain(
      'No published designation date, so left out: 1 on ca_terror (every entry).',
    );
    expect(dateOnly.notice).not.toContain('Neither a published address');
  });

  it('discloses neither-address-nor-date entries for addressless undated lists, non-calendar dates, and program/identifier filters while excluding out-of-window entries', async () => {
    await seeded.service.ingestDesignations([
      makeDesignation({
        source: 'state_dtc',
        sourceEntryId: 'DTC-NEITHER',
        primaryName: 'Debarred Undated No Address',
        payload: {
          aliases: [],
          identifiers: [{ type: 'IMO Number', value: '9111222' }],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      }),
      makeDesignation({
        source: 'ca_terror',
        sourceEntryId: 'CT-PROG',
        primaryName: 'Terror Under Program',
        program: 'Criminal Code',
      }),
      // Non-calendar date text + no address -> belongs in withoutAddressAndDate.
      makeDesignation({
        source: 'state_acn',
        sourceEntryId: 'ACN-NONCAL',
        primaryName: 'Non-Calendar Date No Address',
        designationDate: 'June 2020',
      }),
      // Valid calendar date OUTSIDE the window + no address -> belongs in NONE of the three buckets,
      // and keeps state_acn from saying "(every entry)".
      makeDesignation({
        source: 'state_acn',
        sourceEntryId: 'ACN-OUTSIDE',
        primaryName: 'Dated Outside Window No Address',
        designationDate: '2020-01-01',
      }),
    ]);

    // Bare state_dtc + ca_terror (no program or identifierType) -> "(every entry)".
    const bare = await list({
      sources: ['state_dtc', 'ca_terror'],
      address: 'Moscow',
      designatedFrom: '2024-01-01',
    });
    expect(bare.totalAvailable).toBe(0);
    expect(bare.notice).toContain(
      'Neither a published address nor a calendar designation date, so left out: 1 on state_dtc (every entry), 2 on ca_terror (every entry).',
    );
    expect(bare.notice).not.toContain('No published address, so left out');
    expect(bare.notice).not.toContain('No published designation date, so left out');

    // Non-calendar date text counted in neither-bucket; out-of-window calendar date excluded from all buckets.
    const acn = await list({
      sources: ['state_acn'],
      address: 'Moscow',
      designatedFrom: '2024-01-01',
    });
    expect(acn.notice).toContain(
      'Neither a published address nor a calendar designation date, so left out: 1 on state_acn.',
    );
    expect(acn.notice).not.toContain('every entry');
    expect(acn.notice).not.toContain('No published address, so left out');
    expect(acn.notice).not.toContain('Published date text that is not a calendar date');

    // With identifierType or program set, full-list omission says "(every entry the other filters match)".
    const withId = await list({
      sources: ['state_dtc'],
      identifierType: 'imo',
      address: 'Moscow',
      designatedFrom: '2024-01-01',
    });
    expect(withId.notice).toContain(
      'Neither a published address nor a calendar designation date, so left out: 1 on state_dtc (every entry the other filters match).',
    );

    const withProg = await list({
      sources: ['ca_terror'],
      program: 'Criminal Code',
      address: 'Moscow',
      designatedFrom: '2024-01-01',
    });
    expect(withProg.notice).toContain(
      'Neither a published address nor a calendar designation date, so left out: 1 on ca_terror (every entry the other filters match).',
    );
  });

  it('combines cleanly with program (#196), identifierType + includeIdentifiers, and renders clean Markdown blocks', async () => {
    // Unpublished program fires unpublishedProgram() first unchanged, with no withoutAddress.
    const unpub = await list({
      sources: ['ofac_sdn', 'ca'],
      program: 'NO-SUCH-PROGRAM',
      address: 'Moscow',
    });
    expect(unpub.notice).toContain('No stored entry on the selected lists has the program');
    expect(unpub.notice).not.toContain('No published address');

    // Published program (space-insensitive SouthSudan) emptied by address:
    // names address in emptyNotice(), keeps UK longerPrograms(), and reports ca withoutAddress.
    const emptied = await list({
      sources: ['ofac_sdn', 'uk', 'un', 'ca'],
      program: 'SouthSudan',
      address: 'Antarctica Station 99',
    });
    expect(emptied.totalAvailable).toBe(0);
    expect(emptied.notice).toContain(
      'The program "SouthSudan" is published on the selected lists:',
    );
    expect(emptied.notice).toContain(
      'None of those entries also matches address "Antarctica Station 99".',
    );
    expect(emptied.notice).toContain(
      'uk: "The South Sudan (Sanctions) (EU Exit) Regulations 2019" (1)',
    );
    expect(emptied.notice).toContain(
      'No published address, so left out: 1 on ca (every entry the other filters match).',
    );

    // Combined with identifierType + includeIdentifiers: renders both lists as distinct Markdown blocks.
    const withBoth = await list({
      sources: ['ofac_sdn', 'ofac_consolidated'],
      address: '26/1 Sofiyskaya Embankment',
      identifierType: 'imo',
      includeIdentifiers: true,
    });
    expect(withBoth.ids).toEqual(['ofac_sdn:77001']);
    expect(withBoth.designations[0]?.matchingIdentifiers).toEqual([
      { type: 'IMO Number', value: '9001122' },
    ]);
    expect(withBoth.designations[0]?.matchingAddresses).toHaveLength(2);
    const blocks = readBlocks(withBoth.text);
    expect(blocks.some((b) => b.kind === 'paragraph' && b.text === 'Matching addresses:')).toBe(
      true,
    );
  });

  it('discloses address matching limits and keeps descriptions free of added/addition/additions', () => {
    const desc = listDesignationsTool.input.shape.address.description ?? '';
    expect(desc).toMatch(/building|street number and name/i);
    expect(desc).toMatch(/Wan Chai.*Wanchai|Wanchai.*Wan Chai/);
    expect(desc).toMatch(/St\..*Petersburg|Petersburg/);
    expect(desc).toMatch(/never establishes identity/i);
    expect(desc).toMatch(/never clears an address/i);

    const texts = [
      listDesignationsTool.description,
      ...Object.values(listDesignationsTool.input.shape).map((field) => field.description ?? ''),
      ...(listDesignationsTool.errors ?? []).flatMap(({ when, recovery }) => [when, recovery]),
    ];
    expect(texts.filter((text) => /\badd(ed|ition|itions)\b/i.test(text))).toEqual([]);
  });

  it('uses idx_address_source as a covering index for cross-list no-address counts', async () => {
    const raw = await seeded.service.designations.raw();
    const plan = raw
      .prepare<{ detail: string }>(
        'EXPLAIN QUERY PLAN SELECT d.source, COUNT(DISTINCT d.designation_id) AS with_address FROM designation_address d GROUP BY d.source',
      )
      .all()
      .map((row) => row.detail)
      .join('\n');
    expect(plan).toContain('USING COVERING INDEX idx_address_source');
  });
});

describe('address-index primitives and linear time', () => {
  it('canonicalizes the seven street-word equivalences and guards prototype keys safely', () => {
    expect(canonicalizeAddressWords('Rd Road St Street Ave Avenue Bldg Building')).toEqual([
      'road',
      'road',
      'street',
      'street',
      'avenue',
      'avenue',
      'building',
      'building',
    ]);
    expect(canonicalizeAddressWords('Rm Room Centre Center Ctr Blvd Boulevard')).toEqual([
      'room',
      'room',
      'center',
      'center',
      'center',
      'boulevard',
      'boulevard',
    ]);
    expect(
      canonicalizeAddressWords('__proto__ constructor toString fl dr ste str pl ct no'),
    ).toEqual(['proto', 'constructor', 'tostring', 'fl', 'dr', 'ste', 'str', 'pl', 'ct', 'no']);
    expect(addressTokens({ full: '18 Luard Rd, Wan Chai', country: 'Hong Kong' })).toEqual([
      '18',
      'luard',
      'road',
      'wan',
      'chai',
      'hong',
      'kong',
    ]);
    expect(
      mergeAddresses(
        [{ full: '18 Luard Rd', country: 'HK' }],
        [
          { full: '18 Luard Rd', country: 'HK' },
          { full: '18 Luard Rd', country: 'CN' },
        ],
      ),
    ).toEqual([
      { full: '18 Luard Rd', country: 'HK' },
      { full: '18 Luard Rd', country: 'CN' },
    ]);
  });

  it('caps FTS5 query terms while preserving full token verification', () => {
    const many = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    const parsed = addressQuery(many);
    expect(parsed.tokens).toHaveLength(60);
    expect(parsed.ftsMatch?.split(' AND ')).toHaveLength(32);
    expect(hasAllAddressTokens(parsed.tokens.join(' '), parsed.tokens)).toBe(true);
    expect(hasAllAddressTokens(parsed.tokens.slice(0, 59).join(' '), parsed.tokens)).toBe(false);
  });

  it('costs no more than linear time in caller-sized address text', { timeout: 0 }, async () => {
    const run = (text: string) => {
      const q = addressQuery(text);
      return hasAllAddressTokens('18 luard road wan chai hong kong', q.tokens);
    };
    const shapes: [string, (length: number) => string][] = [
      ['one long word', (n) => 'x'.repeat(n)],
      ['repeated words', (n) => 'rd '.repeat(n / 3)],
      [
        'distinct words',
        (n) => Array.from({ length: n / 8 }, (_, i) => `w${100_000 + i}`).join(' '),
      ],
      ['FTS5 operators and quotes', (n) => '"OR" NOT '.repeat(n / 9)],
      ['punctuation', (n) => '—'.repeat(n)],
      ['repeated openers with newline', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
      ['line breaks', (n) => '  \r\n'.repeat(n / 4)],
    ];
    for (const [, build] of shapes) await expectLinearTime(run, build, 320_000, 1_000);
  });
});
