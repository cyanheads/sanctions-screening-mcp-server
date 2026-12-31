/**
 * @fileoverview `sanctions_screen_identifier` (issue #41) over a mirror holding
 * the synthetic fixture plus a source-shaped corpus, so each stored identifier is
 * the ingest's own read. Driven through `runToolContract` — input parse, handler,
 * output validation, `format()`, enrichment, error envelope — against the real
 * service and store, nothing stubbed but the upstream fetch in the sync case.
 * @module tests/tools/screen-identifier.test
 */

import { type ErrorContract, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCREENING_CAVEAT } from '@/mcp-server/tools/definitions/_shared.js';
import { screenIdentifierTool } from '@/mcp-server/tools/definitions/screen-identifier.tool.js';
import { parseUk } from '@/services/screening/sanctions-ingest.js';
import { IDENTIFIER_TABLE } from '@/services/screening/schema.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import { parseXml } from '@/services/screening/xml.js';
import { removedEntity, storeRemovals, TORNADO_CASH } from '../services/_change-files.js';
import { DAY_1, harvested, recordRun } from '../services/_harvests.js';
import {
  emptyGlobalService,
  holdRebuild,
  type SeededService,
  seededGlobalService,
} from '../services/_helpers.js';
import {
  ETH_CHECKSUMMED,
  LOOKUP_DOCUMENTS,
  lookupDesignations,
  serveLookupCorpus,
  XBT_BASE58,
  XBT_BECH32,
} from '../services/_lookup-corpus.js';
import { makeDesignation, withIdentifiers } from './_listing.js';

interface Hit {
  matchedIdentifiers: { country?: string; type: string; value: string }[];
  matchedValues?: string[];
  primaryName: string;
  source: string;
  sourceEntryId: string;
  sources: string[];
}

interface Screened {
  caveat: string;
  hits: Hit[];
  ids: string[];
  notice?: string;
  ofacRemovals?: Pick<Hit, 'matchedIdentifiers' | 'matchedValues' | 'sourceEntryId'>[];
  text: string;
  totalCount: number;
  unmatchedValues?: string[];
  unsearchableValues?: string[];
}

/** Run the tool through its contract and return both surfaces. */
async function screen(input: Record<string, unknown>): Promise<Screened> {
  const result = await runToolContract(screenIdentifierTool, input as never);
  expect(result.isError).toBeFalsy();
  const structured = result.structuredContent as unknown as Omit<Screened, 'ids' | 'text'>;
  return {
    ...structured,
    ids: structured.hits.map((hit) => `${hit.source}:${hit.sourceEntryId}`),
    text: result.content.map((c) => ('text' in c ? c.text : '')).join('\n'),
  };
}

const ctxFor = <const E extends readonly ErrorContract[] | undefined>(errors: E) =>
  createMockContext({ errors });

describe('sanctions_screen_identifier (seeded)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations(lookupDesignations());
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  it.each([
    ['7406784', 'any'],
    ['IMO 7406784', 'any'],
    ['imo7406784', 'any'],
    ['7406784', 'imo'],
    ['IMO 7406784', 'imo'],
    ['imo7406784', 'imo'],
  ])('finds the vessel publishing IMO 7406784 from %j (type %s)', async (value, type) => {
    const result = await screen({ value, type });
    expect(result.ids).toEqual(['ofac_sdn:4243']);
    expect(result.hits[0]?.matchedIdentifiers).toEqual([
      { type: 'Vessel Registration Identification', value: 'IMO 7406784' },
    ]);
    expect(result.text).toContain('- **Vessel Registration Identification:** IMO 7406784');
  });

  it('does not match an IMO number filed under another category', async () => {
    expect((await screen({ value: '7406784', type: 'passport' })).hits).toEqual([]);
  });

  it('matches one passport number across three lists, each spelling as published', async () => {
    const result = await screen({ value: 'L191609', type: 'passport' });
    expect(result.ids).toEqual(['ofac_sdn:7203', 'eu:927', 'uk:AQD0239']);
    expect(result.hits.map((hit) => hit.matchedIdentifiers)).toEqual([
      [{ type: 'Passport', value: 'L 191609' }],
      [{ type: 'National passport', value: 'L191609', country: 'TUNISIA' }],
      [{ type: 'Passport', value: 'L 191609' }],
    ]);
    expect(result.totalCount).toBe(3);
    expect(result.text).toContain('3 designation(s) publish a matching identifier');
    for (const line of ['**Passport:** L 191609\n', '**National passport:** L191609 (TUNISIA)']) {
      expect(result.text).toContain(line);
    }
  });

  it('matches one national ID across two lists, and the same person under an OFAC fiscal code via type any', async () => {
    expect((await screen({ value: '04643632', type: 'national_id' })).ids).toEqual([
      'eu:927',
      'uk:AQD0239',
    ]);
    // Only the UK files the Italian fiscal code as a national identifier.
    expect((await screen({ value: 'daommd74t11z352z', type: 'national_id' })).ids).toEqual([
      'uk:AQD0239',
    ]);
    expect((await screen({ value: 'daommd74t11z352z' })).ids).toEqual([
      'ofac_sdn:7203',
      'uk:AQD0239',
    ]);
  });

  it('restricts hits to the requested sources', async () => {
    const result = await screen({ value: 'L191609', type: 'passport', sources: ['eu', 'uk'] });
    expect(result.ids).toEqual(['eu:927', 'uk:AQD0239']);
  });

  it('returns an OFAC party both OFAC lists publish as one hit naming both lists (issue #61)', async () => {
    const copy = (source: 'ofac_sdn' | 'ofac_consolidated'): NormalizedDesignation => ({
      id: `${source}:GRP-17`,
      source,
      sourceEntryId: 'GRP-17',
      entityType: 'organization',
      primaryName: 'Grouped Petroleum Holding',
      program: 'RUSSIA-EO14024',
      payload: {
        aliases: [],
        identifiers: [{ type: 'Tax ID No.', value: '7706999990', country: 'Russia' }],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
      },
    });
    await seeded.service.ingestDesignations([copy('ofac_sdn'), copy('ofac_consolidated')]);

    const both = await screen({ value: '7706999990' });
    expect(both.hits.map((hit) => [hit.source, hit.sources])).toEqual([
      ['ofac_sdn', ['ofac_sdn', 'ofac_consolidated']],
    ]);
    expect(both.totalCount).toBe(1);
    expect(both.text).toContain('1 designation(s) publish a matching identifier');
    expect(both.text).toContain(
      '**List:** OFAC Specially Designated Nationals (SDN) List (`ofac_sdn`) | **Also listed on:** OFAC Consolidated Sanctions List (`ofac_consolidated`) | **Entry ID:** GRP-17',
    );

    const one = await screen({ value: '7706999990', sources: ['ofac_consolidated'] });
    expect(one.hits.map((hit) => [hit.source, hit.sources])).toEqual([
      ['ofac_consolidated', ['ofac_consolidated']],
    ]);
    expect(one.text).not.toContain('Also listed on');
  });

  it('matches a SWIFT/BIC published with a space, from either list that publishes it', async () => {
    expect((await screen({ value: 'dcbkkppy' })).ids).toEqual(['ofac_sdn:16085', 'eu:107842']);
    expect((await screen({ value: 'DCBK-KPPY', type: 'swift_bic' })).ids).toEqual([
      'ofac_sdn:16085',
      'eu:107842',
    ]);
  });

  it('matches a branch BIC11 to every BIC of the institution, in one hit per designation', async () => {
    const result = await screen({ value: 'SCERIRTHXXX' });
    expect(result.ids).toEqual(['eu:180078']);
    expect(result.hits[0]?.matchedIdentifiers).toEqual([
      { type: 'SWIFT BIC', value: 'SCERIRTHKSH', country: 'IRAN (ISLAMIC REPUBLIC OF)' },
      { type: 'SWIFT BIC', value: 'SCERIRTH', country: 'IRAN (ISLAMIC REPUBLIC OF)' },
    ]);
  });

  it('matches an ETH address in lowercase and in its EIP-55 mixed case', async () => {
    for (const value of [ETH_CHECKSUMMED, ETH_CHECKSUMMED.toLowerCase()]) {
      const result = await screen({ value, type: 'digital_currency_address' });
      expect(result.ids).toEqual(['ofac_sdn:FX-WALLET']);
      expect(result.hits[0]?.matchedIdentifiers).toEqual([
        { type: 'Digital Currency Address - ETH', value: ETH_CHECKSUMMED },
      ]);
    }
  });

  it('matches a bech32 address in either case', async () => {
    expect((await screen({ value: XBT_BECH32.toUpperCase() })).ids).toEqual(['ofac_sdn:FX-WALLET']);
  });

  it('matches a base58 address exactly and not with one letter case-flipped', async () => {
    expect((await screen({ value: ` ${XBT_BASE58} ` })).ids).toEqual(['ofac_sdn:FX-WALLET']);
    const flipped = XBT_BASE58.replace('Wa', 'WA');
    expect(flipped).not.toBe(XBT_BASE58);
    expect((await screen({ value: flipped })).hits).toEqual([]);
    expect((await screen({ value: flipped, type: 'digital_currency_address' })).hits).toEqual([]);
  });

  it('matches a national ID whose published label breaks across a line', async () => {
    const result = await screen({ value: '00278640', type: 'national_id' });
    expect(result.ids).toEqual(['un:6908841']);
    expect(result.hits[0]?.matchedIdentifiers).toEqual([
      { type: 'National Identification\nNumber', value: '00278640' },
    ]);
  });

  it('reaches a label the category table does not map through type any', async () => {
    expect((await screen({ value: 'WWW.VTB.AM' })).ids).toEqual(['ofac_consolidated:18722']);
  });

  it('finds the fixture vessel by its UK IMO number', async () => {
    expect((await screen({ value: 'IMO1234567', type: 'imo' })).ids).toEqual(['uk:FX-4004']);
  });

  it('returns an empty result with the caveat and a not-a-clearance notice on both surfaces', async () => {
    const result = await screen({ value: 'ZZ9999999', type: 'passport' });
    expect(result.hits).toEqual([]);
    expect(result.totalCount).toBe(0);
    expect(result.caveat).toMatch(/an empty result is not a clearance/i);
    expect(result.notice).toContain('NOT a clearance');
    expect(result.notice).toContain('retry with type "any"');
    expect(result.text).toContain('**No stored designation publishes a matching identifier.**');
    expect(result.text).toContain('NOT a clearance');
  });

  it('sets a label aside on either surface, whoever wrote it, and shows the value as published', async () => {
    const result = await screen({ value: 'IMO No. 7406784' });
    expect(result.ids).toEqual(['ofac_sdn:4243']);
    expect(result.notice ?? '').not.toContain('label');
    expect(result.text).toContain('- **Vessel Registration Identification:** IMO 7406784');
    expect((await screen({ value: 'Passport No.: L 191609', type: 'passport' })).ids).toEqual([
      'ofac_sdn:7203',
      'eu:927',
      'uk:AQD0239',
    ]);
  });

  it('says to pass the identifier alone only when an empty lookup held words it did not read as a label', async () => {
    const hint =
      'If the value holds a label or other words beside the identifier, pass the identifier without them.';
    const unread = await screen({ value: 'zq 9999999' });
    expect(unread.hits).toEqual([]);
    expect(unread.notice).toContain(hint);
    expect(unread.text).toContain(hint);
    for (const value of ['ZZ9999999', 'INN: 9999999', '99 99 999']) {
      const read = await screen({ value });
      expect(read.hits, value).toEqual([]);
      expect(read.notice, value).not.toContain(hint);
    }
  });

  it('names the category a label points to when the requested type leaves it out', async () => {
    const result = await screen({ value: 'IMO: 7406784', type: 'passport' });
    expect(result.hits).toEqual([]);
    const sentence =
      'The label in the value names the imo category, which type "passport" leaves out.';
    expect(result.notice).toContain(sentence);
    expect(result.text).toContain('names the imo category');
    expect((await screen({ value: 'IMO: 9999999', type: 'imo' })).notice).not.toContain(
      'leaves out',
    );
    expect((await screen({ value: 'IMO: 9999999' })).notice).not.toContain('leaves out');
  });

  it.each([
    ['---', 'any'],
    ['   ', 'any'],
    ['. / -', 'swift_bic'],
    [',:#()+–', 'any'],
    ['IMO', 'imo'],
    ['IMO No.', 'imo'],
  ])('fails identifier_not_searchable for %j (type %s)', async (value, type) => {
    const result = await runToolContract(screenIdentifierTool, { value, type } as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'identifier_not_searchable', recovery: { hint: expect.any(String) } },
      },
    });
    await expect(
      screenIdentifierTool.handler(
        screenIdentifierTool.input.parse({ value, type }),
        ctxFor(screenIdentifierTool.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'identifier_not_searchable' } });
  });

  it('never matches a "not available" placeholder a list printed as an identifier (issue #67)', async () => {
    await seeded.service.ingestDesignations(
      parseUk(
        parseXml(`<Designations><Designation><UniqueID>CTI0008</UniqueID>
          <Names><Name><Name6>PLACEHOLDER PASSPORT PERSON</Name6><NameType>Primary Name</NameType></Name></Names>
          <IndividualEntityShip>Individual</IndividualEntityShip>
          <IndividualDetails><Individual><PassportDetails>
            <Passport><PassportNumber>N/A</PassportNumber></Passport>
            <Passport><PassportNumber>K8801234</PassportNumber></Passport>
          </PassportDetails></Individual></IndividualDetails>
        </Designation></Designations>`),
      ),
    );
    for (const value of ['n.a.', 'N/A', 'NA']) {
      expect((await screen({ value })).hits, value).toEqual([]);
      expect((await screen({ value, type: 'passport' })).hits, value).toEqual([]);
    }
    const real = await screen({ value: 'K8801234', type: 'passport' });
    expect(real.ids).toEqual(['uk:CTI0008']);
    expect(real.hits[0]?.matchedIdentifiers).toEqual([{ type: 'Passport', value: 'K8801234' }]);
  });

  it('returns only these fields for one value, on a hit and on a miss', async () => {
    const hit = await runToolContract(screenIdentifierTool, { value: 'IMO 7406784' });
    expect(hit.structuredContent).toEqual({
      hits: [
        {
          source: 'ofac_sdn',
          sourceLabel: 'OFAC Specially Designated Nationals (SDN) List',
          sourceEntryId: '4243',
          sources: ['ofac_sdn'],
          primaryName: 'EBANO',
          entityType: 'vessel',
          matchedIdentifiers: [
            { type: 'Vessel Registration Identification', value: 'IMO 7406784' },
          ],
        },
      ],
      caveat: SCREENING_CAVEAT,
      totalCount: 1,
      notice: expect.any(String),
    });
    const [block] = hit.content;
    expect(block && 'text' in block ? block.text : '').toBe(
      `**1 designation(s) publish a matching identifier** — candidates to verify, not determinations:\n\n### EBANO\n**List:** OFAC Specially Designated Nationals (SDN) List (\`ofac_sdn\`) | **Entry ID:** 4243 | **Type:** vessel\n**Matched identifiers:**\n- **Vessel Registration Identification:** IMO 7406784\n\n> ${SCREENING_CAVEAT}`,
    );

    const miss = await runToolContract(screenIdentifierTool, { value: 'ZZ 9999999', type: 'imo' });
    expect(miss.structuredContent).toEqual({
      hits: [],
      caveat: SCREENING_CAVEAT,
      totalCount: 0,
      notice: expect.stringContaining(
        'No stored designation on the selected lists publishes an identifier matching "ZZ 9999999" (type: imo). This is NOT a clearance — a list may print the identifier only in free-text remarks or notes, bundle it with other numbers in one field, or file it under another label (retry with type "any"). If the value holds a label or other words beside the identifier, pass the identifier without them. Screen the holder\'s name with sanctions_screen_name, or verify directly against the official source. ',
      ),
    });
  });

  it('keeps the identifier index in step with ingestDesignations re-stating a designation', async () => {
    const [ebano] = lookupDesignations().filter((d) => d.id === 'ofac_sdn:4243');
    if (!ebano) throw new Error('corpus lost EBANO');
    await seeded.service.ingestDesignations([
      {
        ...ebano,
        payload: {
          ...ebano.payload,
          identifiers: [{ type: 'Vessel Registration Identification', value: 'IMO 9999999' }],
        },
      },
    ]);
    expect((await screen({ value: '7406784' })).hits).toEqual([]);
    expect((await screen({ value: '9999999' })).ids).toEqual(['ofac_sdn:4243']);
  });

  it('orders hits within one source by entry ID numerically, on both surfaces', async () => {
    /** Two UN entries sharing a passport, stored 10 before 9. */
    const entry = (sourceEntryId: string, primaryName: string): NormalizedDesignation => ({
      id: `un:${sourceEntryId}`,
      source: 'un',
      sourceEntryId,
      entityType: 'person',
      primaryName,
      payload: {
        aliases: [],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
        identifiers: [{ type: 'Passport', value: 'ORD 4410' }],
      },
    });
    await seeded.service.ingestDesignations([
      entry('10', 'Tenth Holder'),
      entry('9', 'Ninth Holder'),
    ]);

    const result = await screen({ value: 'ORD4410', type: 'passport' });
    expect(result.ids).toEqual(['un:9', 'un:10']);
    expect(result.text.indexOf('**Entry ID:** 9 ')).toBeGreaterThan(-1);
    expect(result.text.indexOf('**Entry ID:** 9 ')).toBeLessThan(
      result.text.indexOf('**Entry ID:** 10 '),
    );
  });

  // Numeric collation calls `RUS0251` and `RUS251` equal; without a final key their
  // order would be whichever the identifier rows were stored in.
  it.each([
    ['RUS251', 'RUS0251'],
    ['RUS0251', 'RUS251'],
  ])(
    'orders entry IDs numeric collation equates the same way, stored %s first',
    async (first, second) => {
      const entry = (sourceEntryId: string): NormalizedDesignation => ({
        id: `uk:${sourceEntryId}`,
        source: 'uk',
        sourceEntryId,
        entityType: 'person',
        primaryName: `Holder ${sourceEntryId}`,
        payload: {
          aliases: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
          identifiers: [{ type: 'Passport', value: 'PAD 0251' }],
        },
      });
      await seeded.service.ingestDesignations([entry(first), entry(second)]);

      const result = await screen({ value: 'PAD0251', type: 'passport' });
      expect(result.ids).toEqual(['uk:RUS0251', 'uk:RUS251']);
      expect(result.text.indexOf('**Entry ID:** RUS0251 ')).toBeGreaterThan(-1);
      expect(result.text.indexOf('**Entry ID:** RUS0251 ')).toBeLessThan(
        result.text.indexOf('**Entry ID:** RUS251 '),
      );
    },
  );
});

describe('entries OFAC has removed, beside the hits of an identifier screen (issue #143)', () => {
  const WALLET = '0x12D66f87A04A9E220743712cE6d9bB1B5616B8Fc';
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations(lookupDesignations());
    await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  it('returns the removal that published the wallet, on both surfaces, and no hit', async () => {
    await storeRemovals(seeded.service, 632, '2025-03-21', [TORNADO_CASH]);
    for (const value of [WALLET, WALLET.toLowerCase()]) {
      const result = await screen({ value });
      expect(result).toMatchObject({ hits: [], totalCount: 0 });
      expect(result.ofacRemovals).toEqual([
        {
          sourceEntryId: '39796',
          sources: ['ofac_sdn'],
          entityType: 'organization',
          primaryName: 'TORNADO CASH',
          program: 'CYBER2, DPRK3',
          designationDate: '2022-11-08',
          removalDate: '2025-03-21',
          changeFileUrl: 'https://sanctionslistservice.ofac.treas.gov/changes/632',
          matchedIdentifiers: [{ type: 'Digital Currency Address - ETH', value: WALLET }],
        },
      ]);
      expect(result.text).toContain('### TORNADO CASH — removed 2025-03-21\n');
      expect(result.text).toContain(
        `**Matched identifiers:** Digital Currency Address - ETH: ${WALLET}\n`,
      );
    }
  });

  it.each([
    ['its category', { type: 'digital_currency_address' }, true],
    ['another category', { type: 'passport' }, false],
    ['the list it was removed from', { sources: ['ofac_sdn'] }, true],
    ['the other OFAC list alone', { sources: ['ofac_consolidated'] }, false],
    ['no OFAC list', { sources: ['eu', 'uk'] }, false],
  ] as const)('is shown to a screen of %s as a hit would be', async (_case, input, shown) => {
    await storeRemovals(seeded.service, 632, '2025-03-21', [TORNADO_CASH]);
    const result = await screen({ value: WALLET, ...input });
    expect(result.ofacRemovals?.map(({ sourceEntryId }) => sourceEntryId)).toEqual(
      shown ? ['39796'] : undefined,
    );
  });

  it('keeps OFAC’s label and its mark on a number that is not valid', async () => {
    await storeRemovals(seeded.service, 700, '2025-06-30', [
      removedEntity({
        id: '90210',
        name: 'T-INV1',
        type: 'Aircraft',
        documents: [
          { type: 'Registration ID', number: 'INV-550', country: 'Testland', valid: false },
        ],
        features: [{ type: 'Aircraft Manufacturer’s Serial Number (MSN)', value: 'INV 550' }],
      }),
    ]);
    const result = await screen({ value: 'inv550' });
    expect(result.ofacRemovals?.[0]?.matchedIdentifiers).toEqual([
      { type: 'Registration ID', value: 'INV-550', country: 'Testland', validity: 'Not valid' },
      { type: 'Aircraft Manufacturer’s Serial Number (MSN)', value: 'INV 550' },
    ]);
    expect(result.text).toContain(
      '**Matched identifiers:** Registration ID: INV-550 (Testland; validity: Not valid); Aircraft Manufacturer’s Serial Number (MSN): INV 550\n',
    );
  });

  it('returns every removal that shared the number, the latest first', async () => {
    const holder = (id: string) =>
      removedEntity({
        id,
        name: `Holder ${id}`,
        documents: [{ type: 'Tax ID No.', number: 'SHARED-77' }],
      });
    await storeRemovals(seeded.service, 10, '2023-10-04', ['30', '4'].map(holder));
    await storeRemovals(
      seeded.service,
      11,
      '2024-10-04',
      Array.from({ length: 30 }, (_, at) => holder(String(100 + at))),
    );
    const { ofacRemovals } = await screen({ value: 'shared 77' });
    expect(ofacRemovals?.map(({ sourceEntryId }) => sourceEntryId)).toEqual([
      ...Array.from({ length: 30 }, (_, at) => String(100 + at)),
      '4',
      '30',
    ]);
  });

  it('changes nothing else in a result: the same calls with the removals stored and without', async () => {
    await storeRemovals(seeded.service, 872, '2026-05-20', [
      removedEntity({
        id: '54707',
        name: 'Former Holder',
        documents: [
          { type: 'Passport', number: 'L191609' },
          { type: 'SWIFT/BIC', number: 'DCBKKPPY' },
          { type: 'Vessel Registration Identification', number: 'IMO 7406784' },
        ],
      }),
    ]);
    const calls = [
      { value: 'L191609' },
      { value: 'L191609', type: 'passport', sources: ['ofac_sdn', 'uk'] },
      { value: 'DCBKKPPY' },
      { value: 'IMO 7406784' },
      { value: 'TEST-DMP-1' },
      { value: 'ZZ99887766' },
    ];
    const before = (notice = '') =>
      notice
        .replace(/ ?ofacRemovals holds entries .* reading it as delisted\./, '')
        .replace(/ ?OFAC's removal records start on .* is not shown\./, '');
    const run = async () => {
      const results = [];
      for (const call of calls) {
        const { notice, ofacRemovals, text, ...rest } = await screen(call);
        const [hitsText] = text.split(
          /\n?\*\*\d+ entr(?:y|ies) OFAC has removed\*\*|> Screening aid/,
        );
        results.push({
          removals: ofacRemovals?.length ?? 0,
          same: { ...rest, notice: before(notice), hitsText: hitsText?.trimEnd() },
        });
      }
      return results;
    };

    const stored = await run();
    const handle = await seeded.service.designations.raw();
    for (const table of ['ofac_removal', 'ofac_removal_name', 'ofac_removal_identifier']) {
      handle.prepare(`DELETE FROM ${table}`).run();
    }
    const without = await run();

    expect(stored.map(({ removals }) => removals)).toEqual([1, 1, 1, 1, 1, 0]);
    expect(without.map(({ removals }) => removals)).toEqual(calls.map(() => 0));
    expect(stored.map(({ same }) => same)).toEqual(without.map(({ same }) => same));
    expect(stored[0]?.same.ids).toEqual(['ofac_sdn:7203', 'eu:927', 'uk:AQD0239']);
  });
});

describe('several identifiers in one call', () => {
  const WALLET = '0x12D66f87A04A9E220743712cE6d9bB1B5616B8Fc';
  const NOT_A_CLEARANCE = 'This is NOT a clearance';
  /** Bank Rossiya and a ship as their lists publish them, with a party whose two OFAC records print different numbers. */
  const CORPUS: NormalizedDesignation[] = [
    makeDesignation({
      source: 'ofac_sdn',
      sourceEntryId: '16681',
      primaryName: 'BANK ROSSIYA',
      payload: withIdentifiers(
        { type: 'Tax ID No.', value: '7831000122', country: 'Russia' },
        { type: 'SWIFT/BIC', value: 'ROSYRU2P' },
      ),
    }),
    makeDesignation({
      source: 'eu',
      sourceEntryId: '135338',
      primaryName: 'Bank Rossiya',
      payload: withIdentifiers({ type: 'National Fiscal Code', value: '7831000122' }),
    }),
    makeDesignation({
      source: 'uk',
      sourceEntryId: 'RUS0232',
      primaryName: 'Bank Rossiya',
      payload: withIdentifiers({ type: 'Business Registration Number', value: 'INN: 7831000122' }),
    }),
    makeDesignation({
      source: 'ofac_sdn',
      sourceEntryId: '46610',
      primaryName: 'NS Champion',
      entityType: 'vessel',
      payload: withIdentifiers({
        type: 'Vessel Registration Identification',
        value: 'IMO 9299719',
      }),
    }),
    makeDesignation({
      source: 'ofac_sdn',
      sourceEntryId: 'SPLIT-1',
      primaryName: 'Split Records Trading',
      payload: withIdentifiers(
        { type: 'Tax ID No.', value: 'SDN-ONLY-1' },
        { type: 'Registration ID', value: 'BOTH-3' },
      ),
    }),
    makeDesignation({
      source: 'ofac_consolidated',
      sourceEntryId: 'SPLIT-1',
      primaryName: 'Split Records Trading',
      payload: withIdentifiers(
        { type: 'Registration ID', value: 'BOTH-3' },
        { type: 'Tax ID No.', value: 'CONS-ONLY-2' },
      ),
    }),
  ];
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations([...lookupDesignations(), ...CORPUS]);
    await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  const matchedValues = (rows: readonly { matchedValues?: string[]; sourceEntryId: string }[]) =>
    Object.fromEntries(rows.map((row) => [row.sourceEntryId, row.matchedValues]));
  const reasonOf = async (input: Record<string, unknown>) => {
    const result = await runToolContract(screenIdentifierTool, input as never);
    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as unknown as {
      error: { data: { reason: string; recovery: { hint: string } }; message: string };
    };
    return { ...error.data, message: error.message };
  };

  it('answers for every value at once: what each hit matched, what matched none, and what could not be searched', async () => {
    const result = await screen({
      values: ['IMO 9299719', '9299718', '---', 'INN: 7831000122', '7831000122'],
    });
    expect(result.ids).toEqual(['ofac_sdn:16681', 'ofac_sdn:46610', 'eu:135338', 'uk:RUS0232']);
    expect(matchedValues(result.hits)).toEqual({
      '16681': ['INN: 7831000122', '7831000122'],
      '46610': ['IMO 9299719'],
      '135338': ['INN: 7831000122', '7831000122'],
      RUS0232: ['INN: 7831000122', '7831000122'],
    });
    expect(result.hits[0]?.matchedIdentifiers).toEqual([
      { type: 'Tax ID No.', value: '7831000122', country: 'Russia' },
    ]);
    expect(result.unmatchedValues).toEqual(['9299718']);
    expect(result.unsearchableValues).toEqual(['---']);
    expect(result.totalCount).toBe(4);

    expect(result.text).toContain('**4 designation(s) publish a matching identifier**');
    expect(result.text).toContain('**Matched values:** "INN: 7831000122", "7831000122"\n');
    expect(result.text).toContain(
      '**1 value with no hit** — not a clearance:\n\n- "9299718"\n\n**1 value not looked up** — nothing is left to compare once whitespace and separators are removed:\n\n- "---"\n\n> ',
    );
  });

  it('says once, beside the hits, that a miss is no clearance and what was not looked up', async () => {
    const values = ['7831000122', '9299718', '9299717', '---', ' '];
    const { notice = '', text } = await screen({ values });
    for (const surface of [notice, text]) {
      expect(surface.split(NOT_A_CLEARANCE)).toHaveLength(2);
    }
    expect(notice).toContain(
      'No stored designation on the selected lists publishes an identifier matching any value in unmatchedValues (type: any). This is NOT a clearance — a list may print',
    );
    expect(notice).toContain(
      'The values in unsearchableValues were not looked up: nothing is left of them to compare once whitespace and separators are removed.',
    );
    expect(text.split(SCREENING_CAVEAT)).toHaveLength(2);

    const all = await screen({ values: ['7831000122', 'IMO 9299719'] });
    expect(all.notice ?? '').not.toContain('clearance');
    expect(all).not.toHaveProperty('unmatchedValues');
    expect(all).not.toHaveProperty('unsearchableValues');
    expect(all.text).not.toMatch(/with no hit|not looked up/);
  });

  it('makes one hit of a party reached by two of its numbers, whichever OFAC record prints each', async () => {
    const values = ['CONS-ONLY-2', 'SDN-ONLY-1', 'both 3', 'ROSYRU2P', '7831000122'];
    const result = await screen({ values });
    expect(result.ids).toEqual(['ofac_sdn:16681', 'ofac_sdn:SPLIT-1', 'eu:135338', 'uk:RUS0232']);
    expect(result.hits[1]).toMatchObject({
      source: 'ofac_sdn',
      sources: ['ofac_sdn', 'ofac_consolidated'],
    });
    expect(result.hits[1]?.matchedIdentifiers).toHaveLength(3);
    expect(result.hits[1]?.matchedIdentifiers).toEqual(
      expect.arrayContaining([
        { type: 'Tax ID No.', value: 'SDN-ONLY-1' },
        { type: 'Registration ID', value: 'BOTH-3' },
        { type: 'Tax ID No.', value: 'CONS-ONLY-2' },
      ]),
    );
    expect(result.hits[1]?.matchedValues?.toSorted()).toEqual([
      'CONS-ONLY-2',
      'SDN-ONLY-1',
      'both 3',
    ]);
    expect(result.hits[0]?.matchedIdentifiers).toHaveLength(2);
    expect(result.totalCount).toBe(4);
    expect(result).not.toHaveProperty('unmatchedValues');

    // Neither value reaches the SDN record, so the hit is the Consolidated one.
    const [consolidated] = (await screen({ values: ['CONS-ONLY-2', 'zz-1'] })).hits;
    expect(consolidated).toMatchObject({
      source: 'ofac_consolidated',
      sources: ['ofac_sdn', 'ofac_consolidated'],
      matchedValues: ['CONS-ONLY-2'],
    });
    expect((await screen({ values: ['CONS-ONLY-2'], sources: ['ofac_sdn'] })).hits).toEqual([]);
  });

  it.each([
    ['every list', {}],
    ['one category', { type: 'passport' }],
    ['some lists', { sources: ['uk', 'ofac_consolidated'] }],
  ])('returns what one call per value returns, over %s', async (_case, narrowing) => {
    const values = [
      'IMO 7406784',
      '7406784',
      'l191609',
      'L 191609',
      'Passport No.: L191609',
      '04643632',
      'DCBKKPPY',
      'SCERIRTHXXX',
      ETH_CHECKSUMMED.toLowerCase(),
      XBT_BASE58,
      XBT_BASE58.toLowerCase(),
      'INN: 7831000122',
      'SDN-ONLY-1',
      'CONS-ONLY-2',
      'zq 9999999',
    ];
    const together = await screen({ values, ...narrowing });
    const seen = new Map<string, { identifiers: Set<string>; values: string[] }>();
    const missed: string[] = [];
    for (const value of values) {
      const alone = await screen({ value, ...narrowing });
      if (alone.hits.length === 0) missed.push(value);
      for (const hit of alone.hits) {
        const held = seen.get(hit.sourceEntryId) ?? { identifiers: new Set(), values: [] };
        held.values.push(value);
        for (const identifier of hit.matchedIdentifiers) {
          held.identifiers.add(JSON.stringify(identifier));
        }
        seen.set(hit.sourceEntryId, held);
      }
    }
    expect(together.unmatchedValues ?? []).toEqual(missed);
    expect(
      Object.fromEntries(
        together.hits.map((hit) => [
          hit.sourceEntryId,
          {
            values: hit.matchedValues?.toSorted(),
            identifiers: hit.matchedIdentifiers.map((i) => JSON.stringify(i)).toSorted(),
          },
        ]),
      ),
    ).toEqual(
      Object.fromEntries(
        [...seen].map(([id, held]) => [
          id,
          { values: held.values.toSorted(), identifiers: [...held.identifiers].toSorted() },
        ]),
      ),
    );
    expect(together.totalCount).toBe(seen.size);
    expect(seen.size).toBeGreaterThan(0);
    expect(missed.length).toBeGreaterThan(0);
  });

  it('reads value and values together as one lookup, value first, and an exact repeat once', async () => {
    const both = await screen({ value: 'miss-1', values: ['miss-2', 'miss-1', '7831000122'] });
    expect(both.unmatchedValues).toEqual(['miss-1', 'miss-2']);
    expect(both).toEqual(await screen({ values: ['miss-1', 'miss-2', '7831000122'] }));
    expect(both).toEqual(
      await screen({ values: ['miss-1', 'miss-2', 'miss-1', '7831000122', '7831000122'] }),
    );
    for (const alias of ['identifier', 'query']) {
      expect(await screen({ [alias]: 'miss-1', values: ['miss-2', '7831000122'] })).toEqual(both);
    }
    expect(await screen({ value: '---', values: ['7831000122'] })).toMatchObject({
      unsearchableValues: ['---'],
    });
    // Two spellings of one number are two values: the caller looks for its own text.
    const spelled = await screen({ values: ['9299718', 'IMO 9299718', '929-9718'] });
    expect(spelled.unmatchedValues).toEqual(['9299718', 'IMO 9299718', '929-9718']);
  });

  it('reads a list of one as a list, and value beside an empty list as value alone', async () => {
    const alone = await screen({ value: '7831000122' });
    for (const values of ['', []]) {
      expect(await screen({ value: '7831000122', values })).toEqual(alone);
    }
    const missed = await screen({ value: 'miss-1' });
    for (const result of [alone, missed]) {
      expect(JSON.stringify(result)).not.toMatch(
        /matchedValues|unmatchedValues|unsearchableValues|Matched values|with no hit/,
      );
    }
    const listed = await screen({ values: ['7831000122'] });
    expect(listed.ids).toEqual(alone.ids);
    expect(matchedValues(listed.hits)).toEqual({
      '16681': ['7831000122'],
      '135338': ['7831000122'],
      RUS0232: ['7831000122'],
    });
    for (const input of [
      { value: '', values: ['7831000122'] },
      { identifiers: ['7831000122'] },
      { values: '7831000122' },
    ]) {
      expect(await screen(input)).toEqual(listed);
    }
  });

  it('fails identifier_required when neither input holds an identifier', async () => {
    for (const input of [
      {},
      { value: '' },
      { identifier: '' },
      { query: '' },
      { values: '' },
      { values: [] },
      { value: '', values: '' },
      { value: '', values: [] },
      { type: 'imo' },
    ]) {
      const { message, reason, recovery } = await reasonOf(input);
      expect(reason, JSON.stringify(input)).toBe('identifier_required');
      expect(message).toBe('Neither value nor values holds an identifier to look up.');
      expect(recovery.hint).toBe(
        'Pass one identifier in value, or a list of up to 500 in values, or both.',
      );
    }
  });

  it('fails identifier_not_searchable only when no value can be searched', async () => {
    const none = await reasonOf({ values: ['---', '', '  ', '---'] });
    expect(none.reason).toBe('identifier_not_searchable');
    expect(none.message).toBe(
      'None of the 3 values has anything left to compare once whitespace and separators are removed.',
    );
    expect((await reasonOf({ value: 'IMO', values: ['IMO No.'], type: 'imo' })).message).toBe(
      'None of the 2 values has anything left to compare once whitespace and separators are removed (type: imo).',
    );
    // One value reads the same whichever input held it.
    expect(await reasonOf({ values: ['---'] })).toEqual(await reasonOf({ value: '---' }));

    const some = await screen({ values: ['IMO', '', '9299719'], type: 'imo' });
    expect(some.unsearchableValues).toEqual(['IMO', '']);
    expect(some.ids).toEqual(['ofac_sdn:46610']);
    expect(some.notice).toContain('separators are removed (type: imo).');
    expect(some.text).toContain('- "IMO"\n- ""\n');
  });

  it('names the unmatched values whose label or other words may be what missed', async () => {
    const words = await screen({ values: ['zq 9999999', 'ZZ1', '7831000122', 'INN: 9', 'qz 8'] });
    expect(words.notice).toContain(
      'If "zq 9999999" or "qz 8" holds a label or other words beside the identifier, pass the identifier without them.',
    );
    const labels = await screen({
      values: ['IMO: 7406784', 'BIC: DCBKKPPY', 'IMO: 9299719', 'L191609'],
      type: 'passport',
    });
    expect(labels.unmatchedValues).toEqual(['IMO: 7406784', 'BIC: DCBKKPPY', 'IMO: 9299719']);
    expect(labels.notice).toContain(
      'The label in "IMO: 7406784" and "IMO: 9299719" names the imo category, which type "passport" leaves out. The label in "BIC: DCBKKPPY" names the swift_bic category, which type "passport" leaves out. ',
    );
    expect(labels.notice).toContain('retry with type "any"');
    // A value that matched is never named, whatever words it holds.
    const matched = await screen({ values: ['IMO 7406784', 'ZZ1'] });
    expect(matched.notice).not.toContain('IMO 7406784');
  });

  it('names what each removed entry matched, and still counts those values as unmatched', async () => {
    await storeRemovals(seeded.service, 632, '2025-03-21', [TORNADO_CASH]);
    const GROUP = 'ofacRemovals holds entries that OFAC has removed from its lists';
    // The seeded mirror holds an earlier change file.
    const START = "OFAC's removal records start on 2023-03-21, so an entry removed before then";

    const mixed = await screen({ values: [WALLET.toLowerCase(), WALLET, '7831000122', 'miss-1'] });
    expect(matchedValues(mixed.ofacRemovals ?? [])).toEqual({
      '39796': [WALLET.toLowerCase(), WALLET],
    });
    expect(mixed.ofacRemovals?.[0]?.matchedIdentifiers).toEqual([
      { type: 'Digital Currency Address - ETH', value: WALLET },
    ]);
    expect(mixed.unmatchedValues).toEqual([WALLET.toLowerCase(), WALLET, 'miss-1']);
    expect(mixed.totalCount).toBe(3);
    expect(mixed.text).toContain(
      `**Matched values:** "${WALLET.toLowerCase()}", "${WALLET}"\n**Matched identifiers:** Digital Currency Address - ETH: ${WALLET}\n`,
    );
    // `miss-1` reached neither group, so what the records cannot show applies to it.
    expect(mixed.notice).toContain(GROUP);
    expect(mixed.notice).toContain(START);

    const removedOnly = await screen({ values: [WALLET, '7831000122'] });
    expect(removedOnly.unmatchedValues).toEqual([WALLET]);
    expect(removedOnly.notice).toContain(GROUP);
    expect(removedOnly.notice).not.toContain(START);

    const noRemoval = await screen({ values: ['7831000122', 'miss-1'] });
    expect(noRemoval).not.toHaveProperty('ofacRemovals');
    expect(noRemoval.notice).toContain(START);
    expect((await screen({ values: ['7831000122'] })).notice ?? '').not.toContain(START);
  });

  it('makes one removed entry of the records its numbers were printed on', async () => {
    const copy = (label: string, number: string) =>
      removedEntity({
        id: '90300',
        name: 'Former Twice Listed',
        lists: [{ label, date: '2020-01-15' }],
        documents: [{ type: 'Tax ID No.', number }],
      });
    await storeRemovals(seeded.service, 40, '2024-05-01', [copy('SDN List', 'OLD-SDN')]);
    await storeRemovals(seeded.service, 41, '2024-05-02', [
      copy('Sectoral Sanctions Identifications List', 'OLD-SSI'),
    ]);
    const { ofacRemovals } = await screen({ values: ['old ssi', 'old sdn'] });
    expect(ofacRemovals).toHaveLength(1);
    expect(ofacRemovals?.[0]).toMatchObject({ sources: ['ofac_sdn', 'ofac_consolidated'] });
    expect(ofacRemovals?.[0]?.matchedValues?.toSorted()).toEqual(['old sdn', 'old ssi']);
    expect(ofacRemovals?.[0]?.matchedIdentifiers.map(({ value }) => value).toSorted()).toEqual([
      'OLD-SDN',
      'OLD-SSI',
    ]);
  });

  it('answers 500 labelled values, and other requests while it looks them up', async () => {
    const values = Array.from({ length: 499 }, (_, at) => `INN: ${7_000_000_000 + at}`);
    const answered: string[] = [];
    let turns = 0;
    const count = () => {
      turns += 1;
      if (!answered.includes('batch')) setImmediate(count);
    };
    setImmediate(count);
    const batch = screen({ values: [...values, 'INN: 7831000122'] }).then((result) => {
      answered.push('batch');
      return result;
    });
    // Sent once the lookup is under way.
    await new Promise((resolve) => setImmediate(resolve));
    const other = await screen({ value: 'IMO 7406784' });
    answered.push('other');

    const result = await batch;
    expect(answered).toEqual(['other', 'batch']);
    expect(turns).toBeGreaterThan(400);
    expect(other.ids).toEqual(['ofac_sdn:4243']);
    expect(result.ids).toEqual(['ofac_sdn:16681', 'eu:135338', 'uk:RUS0232']);
    expect(result.unmatchedValues).toEqual(values);
  });

  it('stops between two values when the caller cancels', async () => {
    const handle = await seeded.service.designations.raw();
    const reads = vi.spyOn(handle, 'prepare');
    const controller = new AbortController();
    const reason = new Error('the caller went away');
    const run = screenIdentifierTool.handler(
      screenIdentifierTool.input.parse({
        values: Array.from({ length: 500 }, (_, at) => `miss-${at}`),
      }),
      createMockContext({ errors: screenIdentifierTool.errors, signal: controller.signal }),
    );
    setImmediate(() => controller.abort(reason));
    await expect(run).rejects.toBe(reason);
    expect(reads.mock.calls.length).toBeLessThan(50);
    reads.mockRestore();
  });
});

describe('sanctions_screen_identifier over a synced mirror', () => {
  let harness: SeededService;
  beforeEach(async () => {
    harness = await emptyGlobalService();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await harness.cleanup();
  });

  it('fails mirror_not_ready before the sanctions mirror has ever synced', async () => {
    await expect(
      screenIdentifierTool.handler(
        screenIdentifierTool.input.parse({ value: 'IMO 7406784' }),
        ctxFor(screenIdentifierTool.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'mirror_not_ready', retryable: true } });
  });

  it('indexes what a sync harvests and never surfaces a designation a refresh removed', async () => {
    serveLookupCorpus();
    await harness.service.syncSanctions('init', new AbortController().signal);
    expect((await screen({ value: 'IMO 7406784' })).ids).toEqual(['ofac_sdn:4243']);

    // The next publication drops EBANO; everything else is unchanged.
    serveLookupCorpus({
      ofac_sdn: LOOKUP_DOCUMENTS.ofac_sdn.replace(
        /<sdnEntry><uid>4243<\/uid>[\s\S]*?<\/sdnEntry>/,
        '',
      ),
    });
    // The mirror's own sync ends with the index rebuild; hold it there.
    const { held, release } = holdRebuild(harness.service);
    const run = harness.service.designations.runSync({
      mode: 'refresh',
      signal: new AbortController().signal,
    });
    await held;
    // Before the rebuild the stale identifier row is still there; the join hides it.
    const handle = await harness.service.designations.raw();
    const stale = () =>
      handle
        .prepare<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${IDENTIFIER_TABLE} WHERE designation_id = 'ofac_sdn:4243'`,
        )
        .get()?.n;
    expect(stale()).toBe(1);
    expect((await screen({ value: 'IMO 7406784' })).hits).toEqual([]);

    release();
    await run;
    expect(stale()).toBe(0);
    expect((await screen({ value: 'L191609', type: 'passport' })).ids).toEqual([
      'ofac_sdn:7203',
      'eu:927',
      'uk:AQD0239',
    ]);
  });
});
