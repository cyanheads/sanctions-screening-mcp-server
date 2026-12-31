/**
 * @fileoverview `sanctions_list_designations` (issue #105) contract, query-plan,
 * per-source program splitting, identifier-category filtering, OFAC copy
 * collapse, deterministic paging, input normalization, and Markdown readback
 * coverage against real SQLite mirrors.
 * @module tests/tools/list-designations.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import { IDENTIFIER_TYPES, publishedKeys } from '@/services/screening/identifier-matching.js';
import type { NormalizedDesignation, SourceCode } from '@/services/screening/types.js';
import {
  emptyGlobalService,
  type SeededService,
  seededGlobalService,
} from '../services/_helpers.js';
import { list, makeDesignation, walk, withIdentifiers } from './_listing.js';
import { CONSTRUCT_VALUES, expectReadBack } from './_markdown-readback.js';

/** Corpus covering all program delimiters, identifier categories, and OFAC copy overlaps. */
const LIST_CORPUS: NormalizedDesignation[] = [
  makeDesignation({
    source: 'ofac_sdn',
    sourceEntryId: '27307',
    primaryName: 'Lazarus Group',
    program: 'DPRK3',
    designationDate: '2019-09-13',
    payload: {
      aliases: [],
      identifiers: [
        {
          type: 'Digital Currency Address - ETH',
          value: '0x098B716B8Aaf21512996dC57EB0615e2383E2f96',
        },
        {
          type: 'Digital Currency Address - ETH',
          value: '0xa0e1c89Ef1a489c9C7dE96311eD5Ce5D32c20E4B',
        },
        { type: 'Digital Currency Address - XBT', value: '1KAt6STtisWMMVo5XGdos9P7DBNNsFfjx7' },
        { type: 'Tax ID No.', value: 'KP-999' },
      ],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
  makeDesignation({
    source: 'ofac_sdn',
    sourceEntryId: '30001',
    primaryName: 'Multi-Program Cyber Org',
    program: 'DPRK3, CYBER2',
    designationDate: '2022-04-14',
    payload: {
      aliases: [],
      identifiers: [
        {
          type: 'Digital Currency Address - ETH',
          value: '0x1111111111111111111111111111111111111111',
        },
      ],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
  makeDesignation({
    source: 'ofac_sdn',
    sourceEntryId: '30002',
    primaryName: 'Base DPRK Org',
    program: 'DPRK',
    designationDate: '2016-03-02',
  }),
  // Shared OFAC party: BOTH copies match `SHARED-PROG` and `digital_currency_address`,
  // with different identifier counts (SDN has 2, Consolidated has 4) and different dates.
  makeDesignation({
    source: 'ofac_sdn',
    sourceEntryId: '17022',
    primaryName: 'Shared OFAC Corp',
    program: 'SHARED-PROG, RUSSIA-EO14024',
    designationDate: '2025-10-22',
    payload: {
      aliases: [],
      identifiers: [
        {
          type: 'Digital Currency Address - ETH',
          value: '0x2222222222222222222222222222222222222222',
        },
        {
          type: 'Digital Currency Address - ETH',
          value: '0x3333333333333333333333333333333333333333',
        },
      ],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
  makeDesignation({
    source: 'ofac_consolidated',
    sourceEntryId: '17022',
    primaryName: 'Shared OFAC Corp',
    program: 'SHARED-PROG, CONS-ONLY-PROG',
    designationDate: '2014-07-16',
    payload: {
      aliases: [],
      identifiers: [
        {
          type: 'Digital Currency Address - ETH',
          value: '0x2222222222222222222222222222222222222222',
        },
        {
          type: 'Digital Currency Address - ETH',
          value: '0x3333333333333333333333333333333333333333',
        },
        {
          type: 'Digital Currency Address - ETH',
          value: '0x4444444444444444444444444444444444444444',
        },
        {
          type: 'Digital Currency Address - ETH',
          value: '0x5555555555555555555555555555555555555555',
        },
        { type: 'SWIFT/BIC', value: 'SHAROF2X' },
      ],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
  // CSL state_acn multi-program joined with "; " (plus a single element containing ", ")
  makeDesignation({
    source: 'state_acn',
    sourceEntryId: 'ACN-1',
    primaryName: 'Proliferation Supplier Ltd',
    program: 'Export-Import Bank Act; Nuclear Proliferation Prevention Act',
  }),
  makeDesignation({
    source: 'state_acn',
    sourceEntryId: 'ACN-2',
    primaryName: 'Comma Program CSL Entity',
    program: 'Iran, North Korea, and Syria Nonproliferation Act; Chemical Act',
  }),
  // CSL list with no program published (five CSL lists publish no program)
  makeDesignation({
    source: 'bis_el',
    sourceEntryId: 'EL-100',
    primaryName: 'Export Control Entity',
  }),
  // EU / UK / UN whole-string programs — including punctuation that must NOT split
  makeDesignation({
    source: 'uk',
    sourceEntryId: 'RUS0251',
    primaryName: 'UK Whole-String Regime Entity',
    referenceNumber: '15001',
    unReferenceNumber: 'KPe.001',
    program: 'The Russia (Sanctions) (EU Exit) Regulations 2019, Part 2; Schedule 1',
    designationDate: '2022-03-15',
    payload: {
      aliases: [],
      identifiers: [{ type: 'National Identification Number', value: 'NID-777' }],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
  makeDesignation({
    source: 'uk',
    sourceEntryId: 'RUS251',
    primaryName: 'UK Numeric Tie Entity',
    program: 'The Russia (Sanctions) (EU Exit) Regulations 2019',
  }),
  makeDesignation({
    source: 'eu',
    sourceEntryId: 'EU-99',
    primaryName: 'EU Whole-String Program Entity',
    referenceNumber: 'EU.99.99',
    unReferenceNumber: 'QDe.099',
    program: 'PRK',
    payload: {
      aliases: [],
      identifiers: [{ type: 'Passport', value: 'EUPASS-1' }],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
  makeDesignation({
    source: 'un',
    sourceEntryId: 'UN-2',
    primaryName: 'UN Entry Two',
    referenceNumber: 'KPe.002',
    program: 'DPRK',
    payload: {
      aliases: [],
      identifiers: [
        { type: 'Passport', value: 'UNPASS-1' },
        { type: 'Diplomatic Passport', value: 'UNPASS-2' },
      ],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
  makeDesignation({
    source: 'un',
    sourceEntryId: 'UN-10',
    primaryName: 'UN Entry Ten',
    program: 'DPRK',
  }),
];

describe('sanctions_list_designations (empty / unready mirror)', () => {
  let empty: SeededService;

  beforeEach(async () => {
    empty = await emptyGlobalService();
  });

  afterEach(async () => {
    await empty.cleanup();
  });

  it('fails with mirror_not_ready (ServiceUnavailable, retryable) before querying', async () => {
    const result = await runToolContract(listDesignationsTool, {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'mirror_not_ready',
          retryable: true,
          recovery: { hint: expect.stringContaining('mirror init') },
        },
      },
    });
  });

  it('reads an empty program as no program filter, so it fails on readiness like any other call', async () => {
    const result = await runToolContract(listDesignationsTool, { program: '' });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'mirror_not_ready' } },
    });
  });

  it.each(['   ', '\t\n '])(
    'rejects whitespace-only program %j as program_not_searchable before mirror readiness',
    async (program) => {
      const result = await runToolContract(listDesignationsTool, { program });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'program_not_searchable',
            recovery: { hint: expect.stringContaining('program') },
          },
        },
      });
    },
  );
});

describe('sanctions_list_designations (seeded + custom corpus)', () => {
  let seeded: SeededService;

  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations(LIST_CORPUS);
  });

  afterEach(async () => {
    await seeded.cleanup();
  });

  it('creates idx_identifier_category and uses it as a covering index for identifierType queries', async () => {
    const raw = await seeded.service.designations.raw();
    const index = raw
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_identifier_category'",
      )
      .get();
    expect(index?.name).toBe('idx_identifier_category');

    // The plan of the statement the tool runs, not of a copy of it.
    const prepared = vi.spyOn(raw, 'prepare');
    await list({ identifierType: 'digital_currency_address' });
    const listing = prepared.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => sql.includes('GROUP BY i.designation_id'));
    prepared.mockRestore();
    expect(listing).toHaveLength(1);
    const plan = raw
      .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${listing[0]}`)
      .all('digital_currency_address');
    const details = plan.map((row) => row.detail).join('\n');
    expect(details).toContain('idx_identifier_category');
    expect(details).not.toContain('TEMP B-TREE');
  });

  it('lists as if program were omitted when it is an empty string', async () => {
    const blank = await list({ sources: ['un', 'bis_el'], program: '' });
    // bis_el publishes no program, so its entry shows no program filter ran.
    expect(blank.ids).toEqual([
      'un:FX-5005',
      'un:FX-6006',
      'un:FX-7007',
      'un:UN-2',
      'un:UN-10',
      'bis_el:EL-100',
    ]);
    expect(blank.notice).not.toMatch(/program/);
    const omitted = await list({ sources: ['un', 'bis_el'] });
    expect(blank).toEqual(omitted);

    // Beside another filter, and on an empty page, it is still no filter.
    expect((await list({ program: '', identifierType: 'imo' })).ids).toEqual(['uk:FX-4004']);
    const empty = await list({ sources: ['bis_el'], program: '', identifierType: 'imo' });
    expect(empty.designations).toEqual([]);
    expect(empty.notice).toContain('identifierType "imo"');
    expect(empty.notice).not.toMatch(/program/);
  });

  it.each(['   ', '\t\n'])(
    'rejects whitespace-only program %j as program_not_searchable on a ready mirror',
    async (program) => {
      const result = await runToolContract(listDesignationsTool, { program });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'program_not_searchable' },
        },
      });
    },
  );

  it.each(['any', 'other', 'unknown_type'])(
    'rejects unsupported identifierType %j at the input schema boundary',
    async (identifierType) => {
      const result = await runToolContract(listDesignationsTool, { identifierType } as never);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments' },
        },
      });
    },
  );

  it('matches OFAC program elements split on ", " case-insensitively and trimmed, never prefixes', async () => {
    const dprk3 = await list({ sources: ['ofac_sdn'], program: '  dprk3  ' });
    expect(dprk3.ids).toEqual(['ofac_sdn:27307', 'ofac_sdn:30001']);
    expect(dprk3.totalAvailable).toBe(2);
    expect(dprk3.totalCount).toBe(2);
    expect(dprk3.hasMore).toBe(false);
    expect(dprk3.nextOffset).toBeUndefined();
    expect(dprk3.designations.every((row) => row.matchingIdentifierCount === undefined)).toBe(true);
    expect(dprk3.text).not.toContain('Matching identifiers:');
    expect(dprk3.text).toContain('### Lazarus Group');
    expect(dprk3.text).toContain('**Entry ID:** 27307');
    expect(dprk3.text).not.toContain('`27307`');

    // Prefix non-match: "DPRK" matches only exact element "DPRK" (30002), NOT "DPRK3".
    const dprk = await list({ sources: ['ofac_sdn'], program: 'DPRK' });
    expect(dprk.ids).toEqual(['ofac_sdn:30002']);

    // Second element after ", " also matches.
    const cyber2 = await list({ sources: ['ofac_sdn'], program: 'cyber2' });
    expect(cyber2.ids).toEqual(['ofac_sdn:30001']);

    // Combined raw string is not a single element.
    const combined = await list({ sources: ['ofac_sdn'], program: 'DPRK3, CYBER2' });
    expect(combined.designations).toEqual([]);
    expect(combined.totalAvailable).toBe(0);
  });

  it('matches CSL state_acn elements split on "; " without splitting on ", ", and excludes programless CSL lists', async () => {
    const npa = await list({
      sources: ['state_acn', 'bis_el'],
      program: 'nuclear proliferation prevention act',
    });
    expect(npa.ids).toEqual(['state_acn:ACN-1']);

    // A CSL element containing commas stays intact when split on "; ".
    const commaElement = await list({
      sources: ['state_acn'],
      program: 'Iran, North Korea, and Syria Nonproliferation Act',
    });
    expect(commaElement.ids).toEqual(['state_acn:ACN-2']);
    expect((await list({ sources: ['state_acn'], program: 'Iran' })).designations).toEqual([]);

    // Programless bis_el entry appears unfiltered but never under a program filter.
    const unfilteredBis = await list({ sources: ['bis_el'] });
    expect(unfilteredBis.ids).toEqual(['bis_el:EL-100']);
    const filteredBis = await list({ sources: ['bis_el'], program: 'DPRK3' });
    expect(filteredBis.designations).toEqual([]);
  });

  it('matches EU, UK, and UN programs as whole trimmed strings without splitting on ", " or "; "', async () => {
    const ukWhole = await list({
      sources: ['uk'],
      program: '  the russia (sanctions) (eu exit) regulations 2019, part 2; schedule 1  ',
    });
    expect(ukWhole.ids).toEqual(['uk:RUS0251']);
    expect(ukWhole.designations[0]).toMatchObject({
      referenceNumber: '15001',
      unReferenceNumber: 'KPe.001',
    });
    expect(ukWhole.text).toContain('**Reference:** 15001');
    expect(ukWhole.text).toContain('**UN reference:** KPe.001');

    // Punctuation inside UK regime title does NOT split into sub-elements.
    expect((await list({ sources: ['uk'], program: 'Part 2' })).designations).toEqual([]);
    expect((await list({ sources: ['uk'], program: 'Schedule 1' })).designations).toEqual([]);
    // Exact match on the sibling UK entry without ", Part 2; Schedule 1".
    const ukSibling = await list({
      sources: ['uk'],
      program: 'The Russia (Sanctions) (EU Exit) Regulations 2019',
    });
    expect(ukSibling.ids).toEqual(['uk:RUS251']);

    // EU & UN whole-value exact match (never prefix).
    expect((await list({ sources: ['eu'], program: 'prk' })).ids).toEqual(['eu:EU-99']);
    expect((await list({ sources: ['eu'], program: 'PR' })).designations).toEqual([]);
    expect((await list({ sources: ['un'], program: 'dprk' })).ids).toEqual(['un:UN-2', 'un:UN-10']);
  });

  it('filters by identifierType across all five categories and returns matchingIdentifierCount only when supplied', async () => {
    const wallets = await list({
      sources: ['ofac_sdn'],
      program: 'DPRK3',
      identifierType: 'digital_currency_address',
    });
    expect(wallets.ids).toEqual(['ofac_sdn:27307', 'ofac_sdn:30001']);
    // Lazarus has 3 digital currency addresses + 1 Tax ID (ignored).
    expect(wallets.designations[0]?.matchingIdentifierCount).toBe(3);
    expect(wallets.designations[1]?.matchingIdentifierCount).toBe(1);
    expect(wallets.text).toContain('**Matching identifiers:** 3');
    expect(wallets.text).toContain('**Matching identifiers:** 1');

    // Passports (including Diplomatic Passport variant)
    const passports = await list({ sources: ['un'], identifierType: 'passport' });
    expect(passports.ids).toEqual(['un:UN-2']);
    expect(passports.designations[0]?.matchingIdentifierCount).toBe(2);

    // IMO (from seeded fixture uk:FX-4004)
    expect((await list({ identifierType: 'imo' })).ids).toEqual(['uk:FX-4004']);
    // National ID (uk:RUS0251)
    expect((await list({ identifierType: 'national_id' })).ids).toEqual(['uk:RUS0251']);
    // SWIFT/BIC (fixture ofac_consolidated:FX-2002 + ofac_consolidated:17022)
    expect(
      (await list({ sources: ['ofac_consolidated'], identifierType: 'swift_bic' })).ids,
    ).toEqual(['ofac_consolidated:17022', 'ofac_consolidated:FX-2002']);
  });

  it('collapses shared OFAC copies, counts them once, and completes sources when only Consolidated matched', async () => {
    // 1. Both OFAC lists selected, both copies match SHARED-PROG + digital_currency_address:
    //    keeps ofac_sdn (date 2025-10-22), sources names both lists, totalAvailable = 1, and the
    //    count covers both records: the 2 wallets they share and the Consolidated record's 2 more.
    const bothMatch = await list({
      sources: ['ofac_sdn', 'ofac_consolidated'],
      program: 'SHARED-PROG',
      identifierType: 'digital_currency_address',
    });
    expect(bothMatch.totalAvailable).toBe(1);
    expect(bothMatch.designations).toHaveLength(1);
    expect(bothMatch.designations[0]).toMatchObject({
      source: 'ofac_sdn',
      sourceEntryId: '17022',
      sources: ['ofac_sdn', 'ofac_consolidated'],
      designationDate: '2025-10-22',
      matchingIdentifierCount: 4,
    });
    expect(bothMatch.text).toContain(
      '**Also listed on:** OFAC Consolidated Sanctions List (`ofac_consolidated`)',
    );
    expect(bothMatch.text).toContain('**Designated:** 2025-10-22 (the `ofac_sdn` record)');

    // 2. Both OFAC lists selected, ONLY ofac_consolidated matches CONS-ONLY-PROG:
    //    keeps ofac_consolidated (4 wallets, date 2014-07-16), completeOfacSources still
    //    reports sources: ['ofac_sdn', 'ofac_consolidated'].
    const consOnlyProg = await list({
      sources: ['ofac_sdn', 'ofac_consolidated'],
      program: 'CONS-ONLY-PROG',
      identifierType: 'digital_currency_address',
    });
    expect(consOnlyProg.totalAvailable).toBe(1);
    expect(consOnlyProg.designations[0]).toMatchObject({
      source: 'ofac_consolidated',
      sourceEntryId: '17022',
      sources: ['ofac_sdn', 'ofac_consolidated'],
      designationDate: '2014-07-16',
      matchingIdentifierCount: 4,
    });
    expect(consOnlyProg.text).toContain(
      '**Also listed on:** OFAC Specially Designated Nationals (SDN) List (`ofac_sdn`)',
    );

    // 3. Both OFAC lists selected, ONLY ofac_consolidated has SWIFT/BIC:
    const consOnlyId = await list({
      sources: ['ofac_sdn', 'ofac_consolidated'],
      identifierType: 'swift_bic',
    });
    const sharedSwift = consOnlyId.designations.find((row) => row.sourceEntryId === '17022');
    expect(sharedSwift).toMatchObject({
      source: 'ofac_consolidated',
      sources: ['ofac_sdn', 'ofac_consolidated'],
      matchingIdentifierCount: 1,
    });

    // 4. Only one OFAC list selected: sources NEVER includes the unselected OFAC list.
    const sdnOnly = await list({ sources: ['ofac_sdn'], program: 'SHARED-PROG' });
    expect(sdnOnly.designations[0]?.sources).toEqual(['ofac_sdn']);
    expect(sdnOnly.text).not.toContain('Also listed on');

    const consOnly = await list({ sources: ['ofac_consolidated'], program: 'SHARED-PROG' });
    expect(consOnly.designations[0]?.sources).toEqual(['ofac_consolidated']);
  });

  describe('with includeIdentifiers', () => {
    const wallet = (digit: number) => ({
      type: 'Digital Currency Address - ETH',
      value: `0x${String(digit).repeat(40)}`,
    });

    it('returns the identifiers of the category as published, on both surfaces', async () => {
      const result = await list({
        sources: ['ofac_sdn'],
        program: 'DPRK3',
        identifierType: 'digital_currency_address',
        includeIdentifiers: true,
      });
      expect(result.designations.map((row) => row.matchingIdentifiers)).toEqual([
        [
          {
            type: 'Digital Currency Address - ETH',
            value: '0x098B716B8Aaf21512996dC57EB0615e2383E2f96',
          },
          {
            type: 'Digital Currency Address - ETH',
            value: '0xa0e1c89Ef1a489c9C7dE96311eD5Ce5D32c20E4B',
          },
          { type: 'Digital Currency Address - XBT', value: '1KAt6STtisWMMVo5XGdos9P7DBNNsFfjx7' },
        ],
        [wallet(1)],
      ]);
      expect(result.text).toContain(
        '**Matching identifiers:** 3\n- **Digital Currency Address - ETH:** 0x098B716B8Aaf21512996dC57EB0615e2383E2f96\n- **Digital Currency Address - ETH:** 0xa0e1c89Ef1a489c9C7dE96311eD5Ce5D32c20E4B\n- **Digital Currency Address - XBT:** 1KAt6STtisWMMVo5XGdos9P7DBNNsFfjx7\n\n### Multi-Program Cyber Org\n',
      );
      expect(result.text).not.toContain('KP-999');
    });

    it('shows the country, the mark, and the note of each, and counts one number marked and unmarked as two', async () => {
      const published = [
        { type: 'Passport', value: 'P 100', country: 'Testland', validity: 'Fraudulent' },
        { type: 'Passport', value: 'P 100', country: 'Testland' },
        { type: 'Stateless Person Passport', value: 'S-9', note: 'Expired 25 June 2014.' },
      ];
      await seeded.service.ingestDesignations([
        makeDesignation({
          source: 'un',
          sourceEntryId: 'UN-MARKED',
          primaryName: 'Marked Holder',
          program: 'MARKED',
          payload: withIdentifiers(...published, { type: 'Tax ID No.', value: 'T-1' }),
        }),
      ]);
      const result = await list({
        program: 'MARKED',
        identifierType: 'passport',
        includeIdentifiers: true,
      });
      expect(result.designations[0]).toMatchObject({
        matchingIdentifierCount: 3,
        matchingIdentifiers: published,
      });
      expect(result.text).toContain(
        '**Matching identifiers:** 3\n- **Passport:** P 100 (Testland; validity: Fraudulent)\n- **Passport:** P 100 (Testland)\n- **Stateless Person Passport:** S-9 (note: Expired 25 June 2014.)\n',
      );
    });

    it('carries every one of a row’s identifiers, past 100, on both surfaces', async () => {
      const addresses = Array.from({ length: 134 }, (_, at) => ({
        type: 'Digital Currency Address - XBT',
        value: `1Fixture${String(at).padStart(4, '0')}Wa11et`,
      }));
      await seeded.service.ingestDesignations([
        makeDesignation({
          source: 'ofac_sdn',
          sourceEntryId: '18647',
          primaryName: 'Many Wallets',
          program: 'MANY',
          payload: withIdentifiers(...addresses),
        }),
      ]);
      const { designations, text } = await list({
        program: 'MANY',
        identifierType: 'digital_currency_address',
        includeIdentifiers: true,
        limit: 1,
      });
      expect(designations[0]?.matchingIdentifierCount).toBe(134);
      expect(designations[0]?.matchingIdentifiers).toEqual(addresses);
      for (const { value } of addresses) expect(text).toContain(`:** ${value}\n`);
    });

    it('joins the identifiers of a party’s two OFAC records, each once, and counts the same set', async () => {
      const shared = {
        program: 'SHARED-PROG',
        identifierType: 'digital_currency_address',
        includeIdentifiers: true,
      };
      const both = await list({ ...shared, sources: ['ofac_sdn', 'ofac_consolidated'] });
      expect(both.designations).toHaveLength(1);
      expect(both.designations[0]).toMatchObject({
        source: 'ofac_sdn',
        matchingIdentifierCount: 4,
        matchingIdentifiers: [wallet(2), wallet(3), wallet(4), wallet(5)],
      });

      const sdn = await list({ ...shared, sources: ['ofac_sdn'] });
      expect(sdn.designations[0]).toMatchObject({
        matchingIdentifierCount: 2,
        matchingIdentifiers: [wallet(2), wallet(3)],
      });
      const consolidated = await list({ ...shared, sources: ['ofac_consolidated'] });
      expect(consolidated.designations[0]).toMatchObject({
        matchingIdentifierCount: 4,
        matchingIdentifiers: [wallet(2), wallet(3), wallet(4), wallet(5)],
      });

      // Only the Consolidated record is under this program; the row names both lists.
      const reached = await list({ ...shared, program: 'CONS-ONLY-PROG' });
      expect(reached.designations[0]).toMatchObject({
        source: 'ofac_consolidated',
        sources: ['ofac_sdn', 'ofac_consolidated'],
        matchingIdentifierCount: 4,
      });
      expect(reached.designations[0]?.matchingIdentifiers).toHaveLength(4);
    });

    it.each(['imo', 'swift_bic', 'digital_currency_address', 'passport', 'national_id'] as const)(
      'lists the same rows in the same order for %s with and without it, on every page of every filter',
      async (identifierType) => {
        for (const filter of [
          {},
          { sources: ['ofac_sdn', 'ofac_consolidated'] },
          { sources: ['uk', 'eu', 'un'] },
          { program: 'SHARED-PROG' },
          { designatedFrom: '2014-01-01' },
          { designatedTo: '2022-12-31', sources: ['ofac_consolidated', 'uk'] },
        ]) {
          for (const limit of [1, 2, 100]) {
            const query = { ...filter, identifierType };
            const plain = await walk(query, limit);
            const shown = await walk({ ...query, includeIdentifiers: true }, limit);
            const rows = shown.flatMap((page) => page.designations);
            for (const row of rows) {
              expect(row.matchingIdentifiers).toHaveLength(row.matchingIdentifierCount ?? 0);
            }
            expect(
              shown.map(({ designations, notice: _notice, text: _text, ...page }) => ({
                ...page,
                designations: designations.map(({ matchingIdentifiers: _shown, ...row }) => row),
              })),
            ).toEqual(plain.map(({ notice: _notice, text: _text, ...page }) => page));
            for (const [at, page] of shown.entries()) {
              expect(page.notice?.startsWith(plain[at]?.notice ?? '')).toBe(true);
            }
          }
        }
      },
    );

    it('equals the identifiers of that category on each record it names', async () => {
      for (const identifierType of IDENTIFIER_TYPES) {
        const { designations } = await list({
          identifierType,
          includeIdentifiers: true,
          limit: 100,
        });
        expect(designations.length, identifierType).toBeGreaterThan(0);
        for (const row of designations) {
          const published = new Set<string>();
          for (const source of row.sources) {
            const record = await seeded.service.getDesignation(
              source as SourceCode,
              row.sourceEntryId,
            );
            for (const identifier of record?.payload.identifiers ?? []) {
              if (publishedKeys(identifier.type, identifier.value).category === identifierType) {
                published.add(JSON.stringify(identifier));
              }
            }
          }
          expect(row.matchingIdentifiers?.map((held) => JSON.stringify(held)).toSorted()).toEqual(
            [...published].toSorted(),
          );
        }
      }
    });

    it('fails identifier_type_required without identifierType', async () => {
      for (const input of [
        { includeIdentifiers: true },
        { includeIdentifiers: true, identifierType: '' },
        { includeIdentifiers: true, program: 'DPRK3' },
      ]) {
        const result = await runToolContract(listDesignationsTool, input as never);
        expect(result.isError, JSON.stringify(input)).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            message: 'includeIdentifiers returns the identifiers of one category, and none is set.',
            data: {
              reason: 'identifier_type_required',
              recovery: { hint: expect.stringContaining('Set identifierType') },
            },
          },
        });
      }
    });

    it('returns no identifier when left out, false, or blank', async () => {
      const query = { identifierType: 'digital_currency_address' };
      const omitted = await list(query);
      expect(omitted.designations[0]).toHaveProperty('matchingIdentifierCount', 4);
      for (const row of omitted.designations) expect(row).not.toHaveProperty('matchingIdentifiers');
      expect(omitted.text).toContain('**Matching identifiers:** 4\n\n');
      expect(omitted.text).not.toContain('0x');
      for (const includeIdentifiers of [false, '']) {
        expect(await list({ ...query, includeIdentifiers })).toEqual(omitted);
      }
      // Nor does it matter without a category while it is off.
      expect(await list({ includeIdentifiers: false })).toEqual(await list());
    });

    it('keeps the answers of an empty page and of an offset past the end', async () => {
      const query = { identifierType: 'imo', includeIdentifiers: true };
      const empty = await list({ ...query, sources: ['bis_el'] });
      expect(empty.designations).toEqual([]);
      expect(empty.notice).toContain('No designations found on the selected lists');
      const past = await list({ ...query, offset: 50 });
      expect(past.designations).toEqual([]);
      expect(past.notice).toContain('Offset 50 is past the end');
    });
  });

  it('deduplicates sources, defaults empty sources to all lists, and pages deterministically in compareDesignationIdentity order', async () => {
    const dedup = await list({ sources: ['un', 'uk', 'un'], limit: 100 });
    const ukIdx = dedup.designations.findIndex((row) => row.source === 'uk');
    const unIdx = dedup.designations.findIndex((row) => row.source === 'un');
    expect(ukIdx).toBeGreaterThanOrEqual(0);
    expect(unIdx).toBeGreaterThan(ukIdx);
    // Numeric collation + code-unit tiebreak: RUS0251 vs RUS251 and UN-2 before UN-10.
    const ukIds = dedup.designations
      .filter((row) => row.source === 'uk')
      .map((row) => row.sourceEntryId);
    expect(ukIds.indexOf('RUS0251')).toBeLessThan(ukIds.indexOf('RUS251'));
    const unIds = dedup.designations
      .filter((row) => row.source === 'un')
      .map((row) => row.sourceEntryId);
    expect(unIds.indexOf('UN-2')).toBeLessThan(unIds.indexOf('UN-10'));

    // Empty sources array behaves identically to omitted sources.
    const omitted = await list({ limit: 100 });
    const emptyArr = await list({ sources: [], limit: 100 });
    expect(emptyArr.ids).toEqual(omitted.ids);
    expect(emptyArr.totalAvailable).toBe(omitted.totalAvailable);

    // Multi-page traversal across 4+ pages reassembles the exact full set with no skips/dupes.
    const collected: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const page = await list({ limit: 4, offset });
      pages++;
      expect(page.totalAvailable).toBe(omitted.totalAvailable);
      expect(page.totalCount).toBe(page.designations.length);
      collected.push(...page.ids);
      if (!page.hasMore) {
        expect(page.nextOffset).toBeUndefined();
        break;
      }
      expect(page.nextOffset).toBe(offset + page.designations.length);
      offset = page.nextOffset!;
    }
    expect(pages).toBeGreaterThanOrEqual(4);
    expect(collected).toEqual(omitted.ids);
    expect(new Set(collected).size).toBe(collected.length);
  });

  it('distinguishes empty-result not-a-clearance notice from past-the-end offset notice, and escapes Markdown in echoed filters', async () => {
    const hostileProgram = 'NO-MATCH [go](https://example.invalid) *word*';
    const empty = await list({ program: hostileProgram });
    expect(empty.designations).toEqual([]);
    expect(empty.totalCount).toBe(0);
    expect(empty.totalAvailable).toBe(0);
    expect(empty.hasMore).toBe(false);
    expect(empty.nextOffset).toBeUndefined();
    expect(empty.notice).toContain('NOT a clearance');
    expect(empty.notice).toContain(`"${hostileProgram}"`);
    expect(empty.notice).not.toContain('past the end');
    expect(empty.text).toContain(String.raw`NO-MATCH \[go\](https://example.invalid) \*word\*`);
    expect(empty.text).not.toContain(hostileProgram);

    const pastEnd = await list({ sources: ['ofac_sdn'], program: 'DPRK3', offset: 10 });
    expect(pastEnd.designations).toEqual([]);
    expect(pastEnd.totalCount).toBe(0);
    expect(pastEnd.totalAvailable).toBe(2);
    expect(pastEnd.hasMore).toBe(false);
    expect(pastEnd.nextOffset).toBeUndefined();
    expect(pastEnd.notice).toContain('past the end');
    expect(pastEnd.notice).toContain('2 designation(s)');
    expect(pastEnd.notice).not.toContain('NOT a clearance');
    expect(pastEnd.text).toContain('past the end');
  });

  it('clamps oversized limit under SANCTIONS_NORMALIZE_INPUTS=true and rejects >100 under false', async () => {
    const clamped = await list({ sources: ['ofac_sdn'], program: 'DPRK3', limit: 150 });
    expect(clamped.notice).toContain('Requested limit 150 clamped to 100 records.');
    expect(clamped.text).toContain('Requested limit 150 clamped to 100 records.');

    vi.stubEnv('SANCTIONS_NORMALIZE_INPUTS', 'false');
    vi.resetModules();
    let freshSeeded: SeededService | undefined;
    try {
      const [{ listDesignationsTool: freshTool }, { seededGlobalService: freshSeed }] =
        await Promise.all([
          import('@/mcp-server/tools/definitions/list-designations.tool.js'),
          import('../services/_helpers.js'),
        ]);
      freshSeeded = await freshSeed();

      const rejected = await runToolContract(freshTool, { limit: 101 });
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments' },
        },
      });

      const accepted = await runToolContract(freshTool, { limit: 100 });
      expect(accepted.isError).toBeFalsy();
    } finally {
      await freshSeeded?.cleanup();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('preserves Markdown-hostile values through CommonMark readback with no backticks around sourceEntryId', () => {
    expectReadBack(
      listDesignationsTool,
      (fill) => ({
        designations: [
          {
            source: 'ofac_sdn',
            sourceLabel: 'OFAC Specially Designated Nationals (SDN) List',
            sourceEntryId: fill(),
            sources: ['ofac_sdn', 'ofac_consolidated'],
            referenceNumber: fill(),
            unReferenceNumber: fill(),
            entityType: 'organization',
            primaryName: fill('heading'),
            program: fill(),
            designationDate: fill(),
            matchingIdentifierCount: 3,
          },
        ],
        caveat: 'Screening aid, not a compliance determination.',
      }),
      CONSTRUCT_VALUES,
    );
  });
});
