/**
 * @fileoverview Tool-level tests over the seeded global service: handler output,
 * format() parity (the caveat and key fields reach content[]), the
 * decision-support framing, and the mirror-not-ready error contract.
 * @module tests/tools/screening-tools.test
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type ErrorContract, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { listSourcesTool } from '@/mcp-server/tools/definitions/list-sources.tool.js';
import { resolveEntityTool } from '@/mcp-server/tools/definitions/resolve-entity.tool.js';
import { screenIdentifierTool } from '@/mcp-server/tools/definitions/screen-identifier.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import { FIXTURE_DESIGNATIONS } from '@/services/screening/fixtures.js';
import {
  parseEu,
  parseOfac,
  parseOfacRelationships,
  parseUk,
  parseUn,
} from '@/services/screening/sanctions-ingest.js';
import { LEI_STRICT_SCAN_BOUND } from '@/services/screening/screening-service.js';
import { parseXml } from '@/services/screening/xml.js';
import { removedEntity, storeRemovals, TORNADO_CASH } from '../services/_change-files.js';
import { DAY_1, harvested, recordRun, storeOnEach } from '../services/_harvests.js';
import {
  emptyGlobalService,
  type SeededService,
  seededGlobalService,
} from '../services/_helpers.js';
import { readBlocks, readText } from './_markdown-readback.js';

/**
 * A mock context whose typed `ctx.fail` is wired against a tool's error
 * contract. `const E` keeps the reason union intact, so the returned context
 * satisfies the `HandlerContext<Reason>` the handler declares.
 */
const ctxFor = <const E extends readonly ErrorContract[] | undefined>(errors: E) =>
  createMockContext({ errors });

/**
 * Assert a name tool rejects `name` with `reason` on the wire. Driven through
 * `runToolContract`, where the framework fills the declared recovery hint as
 * production does — a direct handler call returns the throw without it.
 */
async function expectNameRejected(
  tool: typeof screenNameTool | typeof resolveEntityTool,
  name: string,
  reason: string,
  hint: RegExp,
): Promise<void> {
  const result = await runToolContract(tool, { name });
  expect(result.isError, tool.name).toBe(true);
  expect(result.structuredContent, tool.name).toMatchObject({
    error: {
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason, recovery: { hint: expect.stringMatching(hint) } },
    },
  });
}

describe('screening tools (seeded)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  it('screen_name returns scored hits and the decision-support caveat', async () => {
    const input = screenNameTool.input.parse({ name: 'Ivan Testovich Volkov' });
    const result = await screenNameTool.handler(input, ctxFor(screenNameTool.errors));
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.caveat).toMatch(/screening aid|not a compliance determination/i);

    const text = renderFormat(screenNameTool, result);
    expect(text).toContain('Ivan Testovich Volkov');
    expect(text).toMatch(/not a compliance determination/i);
  });

  it('screen_name surfaces the raw JW score for approximate hits in format()', async () => {
    const input = screenNameTool.input.parse({ name: 'Ivan Volkow', matchMode: 'fuzzy' });
    const result = await screenNameTool.handler(input, ctxFor(screenNameTool.errors));
    const approx = result.hits.find((h) => h.matchType === 'approximate');
    expect(approx?.score).toBeDefined();
    const text = renderFormat(screenNameTool, result);
    expect(text).toMatch(/score/i);
  });

  it('get_designation returns the full record with the caveat', async () => {
    const input = getDesignationTool.input.parse({ source: 'ofac_sdn', entryId: 'FX-1001' });
    const result = await getDesignationTool.handler(input, ctxFor(getDesignationTool.errors));
    expect(result.primaryName).toBe('Ivan Testovich Volkov');
    expect(result.aliases.length).toBeGreaterThan(0);
    expect(result.caveat).toBeTruthy();
  });

  it('get_designation preserves input resolution across trimmed, case-folded, reference, and UN zero-padded entry IDs', async () => {
    for (const [source, entryId, expectedId] of [
      ['ofac_sdn', ' fx-1001 ', 'FX-1001'],
      ['eu', '  eu.3003.30  ', 'FX-3003'],
      ['un', 'qdi.0606', 'FX-6006'],
      ['uk', ' qde.0110 ', 'FX-1010'],
    ] as const) {
      const result = await runToolContract(getDesignationTool, { source, entryId });
      expect(result.isError, `${source}:${entryId}`).toBeFalsy();
      expect(result.structuredContent, `${source}:${entryId}`).toMatchObject({
        source,
        sourceEntryId: expectedId,
      });
    }
    const ambiguous = await runToolContract(getDesignationTool, {
      source: 'eu',
      entryId: ' qdi.939 ',
    });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.structuredContent).toMatchObject({
      error: { data: { reason: 'reference_ambiguous', sourceEntryIds: ['FX-3003', 'FX-9009'] } },
    });
    const blank = await runToolContract(getDesignationTool, { source: 'ofac_sdn', entryId: '   ' });
    expect(blank.isError).toBe(true);
    expect(blank.structuredContent).toMatchObject({
      error: { data: { reason: 'designation_not_found' } },
    });
  });

  it('get_designation throws the typed not-found error for an unknown entry', async () => {
    const input = getDesignationTool.input.parse({ source: 'ofac_sdn', entryId: 'MISSING' });
    await expect(
      getDesignationTool.handler(input, ctxFor(getDesignationTool.errors)),
    ).rejects.toMatchObject({ data: { reason: 'designation_not_found' } });
  });

  it('list_sources reports counts, readiness, and licenses', async () => {
    const result = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      createMockContext(),
    );
    expect(result.sanctionsReady).toBe(true);
    expect(result.leiReady).toBe(true);
    const uk = result.sources.find((s) => s.code === 'uk');
    expect(uk?.license).toMatch(/Open Government Licence/i);
    expect(result.sources.find((s) => s.code === 'gleif')?.license).toMatch(/CC0/i);
  });

  it('resolve_entity returns ranked LEI candidates', async () => {
    const input = resolveEntityTool.input.parse({ name: 'Fictional Trading Company LLC' });
    const result = await resolveEntityTool.handler(input, ctxFor(resolveEntityTool.errors));
    expect(result.matches[0]?.lei).toBe('5493001KJTIIGC8Y1R12');
  });

  it('get_entity returns the record fields of the stored entity', async () => {
    const result = await getEntityTool.handler(
      getEntityTool.input.parse({ lei: '529900T8BM49AURSDO55' }),
      ctxFor(getEntityTool.errors),
    );
    expect(result).toMatchObject({
      lei: '529900T8BM49AURSDO55',
      legalName: 'Testland Holdings PLC',
      otherNames: ['Testland Holdings'],
      jurisdiction: 'GB',
      status: 'ISSUED',
    });
  });

  it('get_entity returns the GLEIF record plus a sanctions cross-reference', async () => {
    const input = getEntityTool.input.parse({ lei: '5493001KJTIIGC8Y1R12' });
    const result = await getEntityTool.handler(input, ctxFor(getEntityTool.errors));
    expect(result.legalName).toBe('Fictional Trading Company LLC');
    // Its legal name matches the OFAC consolidated fixture designation.
    expect(result.sanctionsHits.length).toBeGreaterThan(0);
    expect(result.caveat).toBeTruthy();
  });

  it('trace_ownership walks the graph and screens nodes when asked', async () => {
    const input = traceOwnershipTool.input.parse({
      lei: '5493001KJTIIGC8Y1R12',
      direction: 'both',
      screenNodes: true,
    });
    const result = await traceOwnershipTool.handler(input, ctxFor(traceOwnershipTool.errors));
    expect(result.nodes.length).toBeGreaterThanOrEqual(2); // root + parent
    expect(result.edges.length).toBeGreaterThanOrEqual(1);
    expect(result.screenedNodeCount).toBe(result.nodes.length);
    // The root entity's name collides with a fixture designation → flagged.
    expect(result.flaggedNodeCount).toBeGreaterThan(0);
  });

  it('trace_ownership throws not-found for an unknown root LEI', async () => {
    // Check digits valid, so the miss reads as not found rather than a typo (#62).
    const input = traceOwnershipTool.input.parse({ lei: '529900UNKNOWNLEI0009' });
    await expect(
      traceOwnershipTool.handler(input, ctxFor(traceOwnershipTool.errors)),
    ).rejects.toMatchObject({ data: { reason: 'lei_not_found' } });
  });

  it('trace_ownership returns cursor failure reasons and actionable restart recovery on both surfaces', async () => {
    const query = { lei: '5493001KJTIIGC8Y1R12', limit: 1 };
    const first = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse(query),
      ctxFor(traceOwnershipTool.errors),
    );
    await seeded.service.ingestLeiRelationships([
      {
        childLei: query.lei,
        parentLei: 'MISSING00000000000000',
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
      },
    ]);
    for (const [cursor, reason] of [
      ['corrupt', 'invalid_cursor'],
      [first.nextCursor!, 'stale_cursor'],
    ]) {
      const result = await runToolContract(traceOwnershipTool, { ...query, cursor });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason, recovery: { hint: expect.stringContaining('no cursor') } },
        },
      });
      const text = result.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain('Start sanctions_trace_ownership again');
      expect(text).toContain('no cursor');
    }
  });
});

describe('GLEIF entity status and successor entities (issue #94)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  it('leaves trace cursors and nodes and resolve rows as they were before the new payload keys', async () => {
    const paged = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: '5493001KJTIIGC8Y1R12', limit: 1 }),
      ctxFor(traceOwnershipTool.errors),
    );
    expect(paged.nextCursor).toBe(
      'eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6eyJsZWkiOiI1NDkzMDAxS0pUSUlHQzhZMVIxMiIsImRpcmVjdGlvbiI6ImJvdGgiLCJkZXB0aCI6Mywic2NyZWVuTm9kZXMiOmZhbHNlLCJsaW1pdCI6MX0sInRvcG9sb2d5IjoiZDljYzhjMjMxNTZhN2ZiYmFkNWVkNjNmZTYyY2VjZjNhMDA3MTRhYmRiMWNjNTg2NDM4Nzc3ODA2OTdiNjBlYyIsIm9mZnNldCI6MX0',
    );
    const retired = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: '254900SPRNGRETIRD042' }),
      ctxFor(traceOwnershipTool.errors),
    );
    expect(retired.nodes).toEqual([
      {
        lei: '254900SPRNGRETIRD042',
        legalName: 'Qorvath Nominee Services Holdings Ltd',
        jurisdiction: 'NG',
        status: 'RETIRED',
        depth: 0,
        role: 'root',
        parentStatus: { direct: { status: 'none' }, ultimate: { status: 'none' } },
      },
    ]);
    const resolved = await resolveEntityTool.handler(
      resolveEntityTool.input.parse({ name: 'Qorvath Nominee Services', status: 'any' }),
      ctxFor(resolveEntityTool.errors),
    );
    expect(resolved.matches).toEqual([
      {
        lei: '254900SPRNGRETIRD042',
        legalName: 'Qorvath Nominee Services Holdings Ltd',
        matchedName: 'Qorvath Nominee Services Holdings Ltd',
        matchedNameType: 'LEGAL_NAME',
        matchType: 'strong',
        jurisdiction: 'NG',
        status: 'RETIRED',
      },
      {
        lei: '254900SPRNGTRUST0028',
        legalName: 'Qorvath Nominee Services Ltd',
        matchedName: 'Qorvath Nominee Services Ltd',
        matchedNameType: 'LEGAL_NAME',
        matchType: 'strong',
        jurisdiction: 'NG',
        status: 'LAPSED',
      },
    ]);
  });

  it('get_entity returns an inactive entity and its successor on both surfaces', async () => {
    const result = await runToolContract(getEntityTool, { lei: '254900SPRNGRETIRD042' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: 'RETIRED',
      entityStatus: 'INACTIVE',
      successors: [{ lei: '254900SPRNGTRUST0028' }],
      entityStatusLoaded: true,
    });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('**Registration status:** RETIRED\n**Entity status:** INACTIVE\n');
    expect(text).toContain('**Successor entities:** `254900SPRNGTRUST0028` — pass a successor LEI');
  });

  it('get_entity returns an active entity with no successors key on both surfaces', async () => {
    const result = await runToolContract(getEntityTool, { lei: '529900T8BM49AURSDO55' });
    expect(result.structuredContent).toMatchObject({
      entityStatus: 'ACTIVE',
      entityStatusLoaded: true,
    });
    expect(result.structuredContent).not.toHaveProperty('successors');
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('**Entity status:** ACTIVE');
    expect(text).toContain('**Successor entities:** none published');
  });

  it('get_entity reads a record stored before entity status was read as not loaded, every other field unchanged', async () => {
    const lei = '254900SPRNGOLDREC042';
    // The payload an earlier release stored: no entityStatus, no successors.
    await seeded.service.ingestLeiEntities([
      {
        lei,
        legalName: 'Qorvath Legacy Holdings Ltd',
        otherNames: ['Qorvath Legacy'],
        jurisdiction: 'NG',
        status: 'RETIRED',
        lastUpdate: '2025-03-01T10:00:00Z',
      },
    ]);
    const result = await runToolContract(getEntityTool, { lei });
    expect(result.isError).toBeFalsy();
    const {
      sanctionsHits: _hits,
      sanctionsScreen: _screen,
      screeningStatus: _status,
      caveat: _caveat,
      notice: _notice,
      ...entity
    } = result.structuredContent as Record<string, unknown>;
    expect(entity).toStrictEqual({
      lei,
      legalName: 'Qorvath Legacy Holdings Ltd',
      otherNames: ['Qorvath Legacy'],
      alternateNames: [{ name: 'Qorvath Legacy', type: 'UNKNOWN' }],
      jurisdiction: 'NG',
      status: 'RETIRED',
      entityStatusLoaded: false,
      lastUpdate: '2025-03-01T10:00:00Z',
    });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('**Entity status and successors:** not loaded for this record');
    expect(text).not.toContain('none published');
    expect(text).not.toContain('**Entity status:**');
  });
});

describe('query-token coverage on both client surfaces (issue #15)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  it('screen_name carries coverage in structuredContent and renders it in format()', async () => {
    const input = screenNameTool.input.parse({ name: 'Ivan Volkow', matchMode: 'fuzzy' });
    const result = await screenNameTool.handler(input, ctxFor(screenNameTool.errors));
    const approx = result.hits.find((h) => h.matchType === 'approximate');
    expect(approx?.queryTokenCoverage).toEqual({ covered: 2, total: 2 });
    expect(renderFormat(screenNameTool, result)).toContain('covers 2/2 query tokens');
  });

  it('screen_name omits coverage for an exact hit on both surfaces', async () => {
    const input = screenNameTool.input.parse({ name: 'Ivan Testovich Volkov' });
    const result = await screenNameTool.handler(input, ctxFor(screenNameTool.errors));
    expect(result.hits.every((h) => h.queryTokenCoverage === undefined)).toBe(true);
    expect(renderFormat(screenNameTool, result)).not.toContain('query tokens');
  });

  it('screen_name renders no coverage for an empty result or a page past the end', async () => {
    const empty = await screenNameTool.handler(
      screenNameTool.input.parse({ name: 'Zzqxwv Qqpzm Unlisted' }),
      ctxFor(screenNameTool.errors),
    );
    expect(empty.hits).toHaveLength(0);
    expect(renderFormat(screenNameTool, empty)).not.toContain('query tokens');

    const pastEnd = await screenNameTool.handler(
      screenNameTool.input.parse({ name: 'Ivan Volkow', matchMode: 'fuzzy', offset: 99 }),
      ctxFor(screenNameTool.errors),
    );
    expect(pastEnd.hits).toHaveLength(0);
    expect(renderFormat(screenNameTool, pastEnd)).not.toContain('query tokens');
  });

  it('screen_name keeps coverage on every hit of a capped page', async () => {
    // Three designations tie at score 1.0 on the exact token "marenko" and each
    // cover 2 of 3 query tokens, so the page cap binds with the tie still live.
    await seeded.service.ingestDesignations(
      ['Sorel', 'Torres', 'Vasquez'].map((surname) => ({
        id: `un:CAP-${surname}`,
        source: 'un' as const,
        sourceEntryId: `CAP-${surname}`,
        entityType: 'person' as const,
        primaryName: `Ludvik Marenko ${surname}`,
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      })),
    );

    const input = screenNameTool.input.parse({
      name: 'Ludvig Marenko Qqzz',
      matchMode: 'fuzzy',
      limit: 2,
    });
    const result = await screenNameTool.handler(input, ctxFor(screenNameTool.errors));
    expect(result.hits).toHaveLength(2);
    for (const hit of result.hits) {
      expect(hit.queryTokenCoverage).toEqual({ covered: 2, total: 3 });
    }
    expect(renderFormat(screenNameTool, result)).toContain('covers 2/3 query tokens');
  });

  it('rejects an out-of-range minScore before the handler ever runs', () => {
    expect(() => screenNameTool.input.parse({ name: 'Ivan Volkow', minScore: 2 })).toThrow();
    expect(() => resolveEntityTool.input.parse({ name: 'Fictional', minScore: -1 })).toThrow();
  });

  it('resolve_entity carries coverage in structuredContent and renders it in format()', async () => {
    const input = resolveEntityTool.input.parse({
      name: 'Fictionel Trading Compny',
      matchMode: 'fuzzy',
      status: 'any',
    });
    const result = await resolveEntityTool.handler(input, ctxFor(resolveEntityTool.errors));
    const approx = result.matches.find((m) => m.matchType === 'approximate');
    expect(approx?.queryTokenCoverage?.total).toBe(3);
    expect(approx!.queryTokenCoverage!.covered).toBeGreaterThan(0);
    expect(approx!.queryTokenCoverage!.covered).toBeLessThanOrEqual(3);
    expect(renderFormat(resolveEntityTool, result)).toContain(
      `covers ${approx!.queryTokenCoverage!.covered}/3 query tokens`,
    );
  });

  it('resolve_entity reports the matched name’s type on both surfaces (#24)', async () => {
    const input = resolveEntityTool.input.parse({ name: 'Fictional Trading Co' });
    const result = await resolveEntityTool.handler(input, ctxFor(resolveEntityTool.errors));
    const match = result.matches.find((m) => m.lei === '5493001KJTIIGC8Y1R12');
    expect(match).toMatchObject({
      legalName: 'Fictional Trading Company LLC',
      matchedName: 'Fictional Trading Co',
      matchedNameType: 'PREVIOUS_LEGAL_NAME',
      matchType: 'exact',
    });
    expect(renderFormat(resolveEntityTool, result)).toContain(
      'Matched on:** "Fictional Trading Co" (PREVIOUS_LEGAL_NAME)',
    );
  });

  it('get_entity keeps otherNames and adds the typed alternate names beside it (#24)', async () => {
    const result = await getEntityTool.handler(
      getEntityTool.input.parse({ lei: '5493001KJTIIGC8Y1R12' }),
      ctxFor(getEntityTool.errors),
    );
    expect(result.otherNames).toEqual(['Fictional Trading Co']);
    expect(result.alternateNames).toEqual([
      { name: 'Fictional Trading Co', type: 'PREVIOUS_LEGAL_NAME' },
    ]);
    expect(renderFormat(getEntityTool, result)).toContain(
      'Fictional Trading Co (PREVIOUS_LEGAL_NAME)',
    );
  });

  it('resolve_entity accepts a subdivision code case-insensitively and upper-cases it (#36)', async () => {
    await seeded.service.ingestLeiEntities([
      {
        lei: 'HWUPKR0MPOU8FGXBT394',
        legalName: 'Apple Inc.',
        otherNames: [],
        jurisdiction: 'US-CA',
        status: 'ISSUED',
      },
    ]);
    const result = await resolveEntityTool.handler(
      resolveEntityTool.input.parse({ name: 'Apple Inc.', jurisdiction: 'us-ca' }),
      ctxFor(resolveEntityTool.errors),
    );
    expect(result.matches.map((m) => m.lei)).toEqual(['HWUPKR0MPOU8FGXBT394']);
    const country = await resolveEntityTool.handler(
      resolveEntityTool.input.parse({ name: 'Apple Inc.', jurisdiction: 'us' }),
      ctxFor(resolveEntityTool.errors),
    );
    expect(country.matches[0]).toMatchObject({ lei: 'HWUPKR0MPOU8FGXBT394', matchType: 'exact' });
  });

  it.each(['USA', 'US-', 'US-ABCD', 'U', 'US_CA'])(
    'resolve_entity rejects the malformed jurisdiction %j at the input schema (#36)',
    (jurisdiction) => {
      expect(() => resolveEntityTool.input.parse({ name: 'Apple', jurisdiction })).toThrow();
    },
  );

  it('resolve_entity status lapsed returns LAPSED only; any reaches retired records (#23)', async () => {
    const lapsed = await resolveEntityTool.handler(
      resolveEntityTool.input.parse({ name: 'Qorvath Nominee Services', status: 'lapsed' }),
      ctxFor(resolveEntityTool.errors),
    );
    expect(lapsed.matches.map((m) => [m.lei, m.status])).toEqual([
      ['254900SPRNGTRUST0028', 'LAPSED'],
    ]);
    const any = await resolveEntityTool.handler(
      resolveEntityTool.input.parse({ name: 'Qorvath Nominee Services', status: 'any' }),
      ctxFor(resolveEntityTool.errors),
    );
    expect(new Set(any.matches.map((m) => m.status))).toEqual(new Set(['LAPSED', 'RETIRED']));
  });

  it('resolve_entity reaches the fixture entity published only under alternate names (#24)', async () => {
    const result = await resolveEntityTool.handler(
      resolveEntityTool.input.parse({ name: 'Zorneft Oil Company' }),
      ctxFor(resolveEntityTool.errors),
    );
    expect(result.matches[0]).toMatchObject({
      lei: '253400ZORNEFTPAO0042',
      matchedName: 'Zorneft Oil Company',
      matchedNameType: 'PREVIOUS_LEGAL_NAME',
      matchType: 'exact',
    });
  });

  it('adds excluded strict registration statuses to both result surfaces', async () => {
    const result = await runToolContract(resolveEntityTool, { name: 'Qorvath Nominee Services' });
    const counts = 'hid 2 records whose name holds every word of it (LAPSED: 1, RETIRED: 1)';
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(counts) });
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(counts) })]),
    );
  });

  it('discloses bounded registration-status exclusions on both result surfaces', async () => {
    await seeded.service.ingestLeiEntities(
      Array.from({ length: LEI_STRICT_SCAN_BOUND + 1 }, (_, index) => ({
        lei: `QORVATHSTATUS${String(index).padStart(5, '0')}42`,
        legalName: `Qorvath Bounded Registry ${index}`,
        otherNames: [],
        status: 'LAPSED',
      })),
    );
    const result = await runToolContract(resolveEntityTool, { name: 'Qorvath Bounded Registry' });
    const notice = 'hid at least 2000 records whose name holds every word of it (LAPSED: 2000)';
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(notice) });
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(notice) })]),
    );
  });

  it('returns published identifying details on both name-screen surfaces', async () => {
    const result = await runToolContract(screenNameTool, {
      name: 'Ivan Testovich Volkov',
      sources: ['ofac_sdn'],
    });
    expect(result.structuredContent).toMatchObject({
      hits: [
        {
          birthDates: [{ date: '1970-01-01' }],
          nationalities: ['Testland'],
          addressCountries: ['Testland'],
        },
      ],
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('**Birth dates:** 1970-01-01');
    expect(text).toContain('**Nationalities:** Testland');
    expect(text).toContain('**Address countries:** Testland');
  });

  it('describes the status and jurisdiction filters as they now apply (#23, #36)', () => {
    const shape = resolveEntityTool.input.shape;
    expect(shape.status.description).toMatch(/lapsed.*exactly.*LAPSED/i);
    expect(shape.status.description).toMatch(/any/);
    expect(shape.jurisdiction.description).toMatch(/subdivision/i);
    expect(shape.jurisdiction.description).toMatch(/US-DE/);
    expect(resolveEntityTool.description).toMatch(/subdivision/i);
    expect(resolveEntityTool.description).toMatch(/transliterat/i);
  });

  it('resolve_entity omits coverage for an exact match on both surfaces', async () => {
    const input = resolveEntityTool.input.parse({ name: 'Fictional Trading Company LLC' });
    const result = await resolveEntityTool.handler(input, ctxFor(resolveEntityTool.errors));
    expect(result.matches[0]?.matchType).toBe('exact');
    expect(result.matches[0]?.queryTokenCoverage).toBeUndefined();
    expect(renderFormat(resolveEntityTool, result)).not.toContain('query tokens');
  });
});

describe('names with no searchable token (issue #20)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  const unsearchable = ['   ', '---', '«»', '̖́'];

  it.each(unsearchable)(
    'screen_name rejects %j with the declared reason and recovery',
    async (name) => {
      await expectNameRejected(screenNameTool, name, 'name_not_searchable', /letter or digit/);
    },
  );

  it.each(unsearchable)(
    'resolve_entity rejects %j with the declared reason and recovery',
    async (name) => {
      await expectNameRejected(resolveEntityTool, name, 'name_not_searchable', /letter or digit/);
    },
  );

  it('reports the rejection on the wire as an error, never as a zero-hit success', async () => {
    for (const tool of [screenNameTool, resolveEntityTool]) {
      const result = await runToolContract(tool, { name: '---' });
      expect(result.isError, tool.name).toBe(true);
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text, tool.name).toMatch(/letter or digit/);
      expect(JSON.stringify(result.structuredContent ?? {}), tool.name).not.toContain(
        '"normalizedQuery":""',
      );
    }
  });

  it('leaves the internal cross-reference screen of a symbol-only legal name to answer empty', async () => {
    await seeded.service.ingestLeiEntities([
      { lei: '529900SYMBOLONLY0001', legalName: '***', otherNames: [] },
    ]);
    const result = await getEntityTool.handler(
      getEntityTool.input.parse({ lei: '529900SYMBOLONLY0001' }),
      ctxFor(getEntityTool.errors),
    );
    expect(result.legalName).toBe('***');
    expect(result.sanctionsHits).toEqual([]);
  });

  it('declares the reason on both name tools', () => {
    for (const tool of [screenNameTool, resolveEntityTool]) {
      expect(tool.errors?.find((e) => e.reason === 'name_not_searchable')?.code, tool.name).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
    }
  });

  it('still screens a native-script name on both surfaces', async () => {
    await seeded.service.ingestDesignations([
      {
        id: 'eu:514',
        source: 'eu',
        sourceEntryId: '514',
        entityType: 'person',
        primaryName: 'عبد المنان آغا',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
    ]);
    const ctx = ctxFor(screenNameTool.errors);
    const result = await screenNameTool.handler(
      screenNameTool.input.parse({ name: 'عبد المنان آغا' }),
      ctx,
    );
    expect(result.hits[0]).toMatchObject({ sourceEntryId: '514', matchType: 'exact' });
    expect(getEnrichment(ctx)).toMatchObject({ normalizedQuery: 'عبد المنان اغا' });
    expect(renderFormat(screenNameTool, result)).toContain('### عبد المنان آغا — exact');
  });

  it('keeps the not-a-clearance notice on a native-script query that matches nothing', async () => {
    const ctx = ctxFor(screenNameTool.errors);
    const result = await screenNameTool.handler(
      screenNameTool.input.parse({ name: 'Несуществующий Человек', matchMode: 'fuzzy' }),
      ctx,
    );
    expect(result.hits).toHaveLength(0);
    expect(getEnrichment(ctx)).toMatchObject({
      matchModeUsed: 'fuzzy',
      normalizedQuery: 'несуществующии человек',
    });
    expect(getEnrichment(ctx).notice).toMatch(/NOT a clearance/);
  });
});

describe('names past the matching bound', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  /** `n` distinct words, so each one would cost its own fuzzy blocking scan. */
  const words = (n: number): string => Array.from({ length: n }, (_, i) => `w${i}q`).join(' ');
  const tooLong: [label: string, name: string][] = [
    ['65 words', words(65)],
    ['1,025 characters', 'a'.repeat(1025)],
  ];
  it.each(tooLong)(
    'screen_name rejects %s with the declared reason and recovery',
    async (_l, name) => {
      await expectNameRejected(screenNameTool, name, 'name_too_long', /64 words/);
    },
  );

  it.each(tooLong)(
    'resolve_entity rejects %s with the declared reason and recovery',
    async (_l, name) => {
      await expectNameRejected(resolveEntityTool, name, 'name_too_long', /64 words/);
    },
  );

  it('matches a name at the bound on both tools', async () => {
    for (const name of [words(64), 'a'.repeat(1024)]) {
      const screened = await screenNameTool.handler(
        screenNameTool.input.parse({ name, matchMode: 'fuzzy' }),
        ctxFor(screenNameTool.errors),
      );
      expect(screened.caveat).toBeTruthy();
      const resolved = await resolveEntityTool.handler(
        resolveEntityTool.input.parse({ name, matchMode: 'fuzzy' }),
        ctxFor(resolveEntityTool.errors),
      );
      expect(resolved.matches).toBeInstanceOf(Array);
    }
  });

  it('reports the rejection on the wire as an error', async () => {
    for (const tool of [screenNameTool, resolveEntityTool]) {
      const result = await runToolContract(tool, { name: words(65) });
      expect(result.isError, tool.name).toBe(true);
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text, tool.name).toMatch(/64 words/);
    }
  });

  it('declares the reason on both name tools', () => {
    for (const tool of [screenNameTool, resolveEntityTool]) {
      expect(tool.errors?.find((e) => e.reason === 'name_too_long')?.code, tool.name).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
    }
  });
});

describe('decoded entity references on both surfaces (issue #21)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
    // Parsed from source-shaped XML, so the decode under test is the parser's own.
    await seeded.service.ingestDesignations([
      ...parseOfac(
        parseXml(`<Sanctions>
          <ReferenceValueSets><AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues></ReferenceValueSets>
          <DistinctParties><DistinctParty FixedRef="40972"><Profile ID="40972"><Identity ID="1">
            <Alias AliasTypeID="1403" Primary="true"><DocumentedName ID="1">
              <DocumentedNamePart><NamePartValue>Greenland Oil &amp; Gas Trading FZE</NamePartValue></DocumentedNamePart>
            </DocumentedName></Alias>
            <Alias AliasTypeID="1403" Primary="false"><DocumentedName ID="2">
              <DocumentedNamePart><NamePartValue>جرينلاند اويل &amp; غاز تريدينغ م م ح</NamePartValue></DocumentedNamePart>
            </DocumentedName></Alias>
          </Identity></Profile></DistinctParty></DistinctParties>
        </Sanctions>`),
        'ofac_sdn',
      ),
      ...parseEu(
        parseXml(`<export><sanctionEntity logicalId="140494">
          <subjectType code="enterprise"/><nameAlias wholeName="ПАО &quot;КАМАЗ&quot;" strong="true"/>
        </sanctionEntity></export>`),
      ),
      ...parseUk(
        parseXml(`<Designations><Designation><UniqueID>AQD0011</UniqueID>
          <Names><Name><Name6>AL-HARAMAIN &amp; AL MASJED AL-AQSA</Name6><NameType>Primary Name</NameType></Name></Names>
          <OtherInformation>Formerly A &amp; B</OtherInformation>
        </Designation></Designations>`),
      ),
    ]);
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  it.each([
    ['ofac_sdn', '40972', 'Greenland Oil & Gas Trading FZE'],
    ['eu', '140494', 'ПАО "КАМАЗ"'],
    ['uk', 'AQD0011', 'AL-HARAMAIN & AL MASJED AL-AQSA'],
  ] as const)(
    'get_designation returns %s/%s decoded on both surfaces',
    async (source, entryId, primaryName) => {
      const result = await getDesignationTool.handler(
        getDesignationTool.input.parse({ source, entryId }),
        ctxFor(getDesignationTool.errors),
      );
      expect(result.primaryName).toBe(primaryName);
      expect(JSON.stringify(result)).not.toMatch(/&(amp|quot);/);
      const text = renderFormat(getDesignationTool, result);
      expect(text).toContain(primaryName);
      expect(text).not.toMatch(/&(amp|quot);/);
    },
  );

  it('get_designation decodes the remarks on both surfaces', async () => {
    const result = await getDesignationTool.handler(
      getDesignationTool.input.parse({ source: 'uk', entryId: 'AQD0011' }),
      ctxFor(getDesignationTool.errors),
    );
    expect(result.remarks).toBe('Formerly A & B');
    expect(renderFormat(getDesignationTool, result)).toContain('**Remarks:** Formerly A & B');
  });

  it('screen_name reaches exact on the correctly spelled name', async () => {
    const result = await screenNameTool.handler(
      screenNameTool.input.parse({ name: 'Greenland Oil & Gas Trading FZE' }),
      ctxFor(screenNameTool.errors),
    );
    expect(result.hits[0]).toMatchObject({
      sourceEntryId: '40972',
      matchType: 'exact',
      matchedName: 'Greenland Oil & Gas Trading FZE',
    });
    expect(renderFormat(screenNameTool, result)).toContain(
      'Matched on:** "Greenland Oil & Gas Trading FZE" (primary)',
    );
  });

  it.each(['amp', 'quot'])('screen_name %j matches no name through an entity', async (name) => {
    const result = await screenNameTool.handler(
      screenNameTool.input.parse({ name, matchMode: 'fuzzy' }),
      ctxFor(screenNameTool.errors),
    );
    const decodedIds = new Set(['40972', '140494', 'AQD0011']);
    expect(result.hits.filter((hit) => decodedIds.has(hit.sourceEntryId))).toEqual([]);
  });
});

describe('published designation details on both surfaces (issue #22)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
    // Parsed from source-shaped XML, so each group is the normalizer's own read.
    await seeded.service.ingestDesignations([
      ...parseOfac(
        parseXml(`<Sanctions>
          <ReferenceValueSets>
            <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
            <CountryValues><Country ID="11216" ISO2="VE">Venezuela</Country></CountryValues>
            <FeatureTypeValues>
              <FeatureType ID="8">Birthdate</FeatureType><FeatureType ID="9">Place of Birth</FeatureType>
              <FeatureType ID="11">Citizenship Country</FeatureType><FeatureType ID="25">Location</FeatureType>
            </FeatureTypeValues>
            <IDRegDocTypeValues><IDRegDocType ID="1570">Cedula No.</IDRegDocType></IDRegDocTypeValues>
            <LocPartTypeValues>
              <LocPartType ID="1">Unknown</LocPartType><LocPartType ID="1454">CITY</LocPartType><LocPartType ID="1455">STATE/PROVINCE</LocPartType>
            </LocPartTypeValues>
            <ValidityValues><Validity ID="1">Valid</Validity><Validity ID="2">Fraudulent</Validity></ValidityValues>
          </ReferenceValueSets>
          <Locations>
            <Location ID="34442"><LocationCountry CountryID="11216" CountryRelevanceID="1413" />
              <LocationPart LocPartTypeID="1454"><LocationPartValue Primary="true"><Value>Caracas</Value></LocationPartValue></LocationPart>
              <LocationPart LocPartTypeID="1455"><LocationPartValue Primary="true"><Value>Capital District</Value></LocationPartValue></LocationPart>
            </Location>
            <Location ID="186216"><LocationPart LocPartTypeID="1"><LocationPartValue Primary="true"><Value>Venezuela</Value></LocationPartValue></LocationPart></Location>
          </Locations>
          <IDRegDocuments>
            <IDRegDocument ID="14375" IDRegDocTypeID="1570" IdentityID="14494" IssuedBy-CountryID="11216" ValidityID="1"><IDRegistrationNo>5892464</IDRegistrationNo></IDRegDocument>
          </IDRegDocuments>
          <DistinctParties>
            <DistinctParty FixedRef="22790"><Profile ID="22790"><Identity ID="14494">
              <Alias AliasTypeID="1403" Primary="true"><DocumentedName ID="1">
                <DocumentedNamePart><NamePartValue>MADURO MOROS</NamePartValue></DocumentedNamePart>
                <DocumentedNamePart><NamePartValue>Nicolas</NamePartValue></DocumentedNamePart>
              </DocumentedName></Alias></Identity>
              <Feature FeatureTypeID="8"><FeatureVersion ID="1"><DatePeriod CalendarTypeID="1">
                <Start Approximate="false"><From><Year>1962</Year><Month>11</Month><Day>23</Day></From><To><Year>1962</Year><Month>11</Month><Day>23</Day></To></Start>
                <End Approximate="false"><From><Year>1962</Year><Month>11</Month><Day>23</Day></From><To><Year>1962</Year><Month>11</Month><Day>23</Day></To></End>
              </DatePeriod></FeatureVersion></Feature>
              <Feature FeatureTypeID="9"><FeatureVersion ID="2"><VersionDetail DetailTypeID="1432">Caracas, Venezuela</VersionDetail></FeatureVersion></Feature>
              <Feature FeatureTypeID="11"><FeatureVersion ID="3"><VersionLocation LocationID="186216" /></FeatureVersion></Feature>
              <Feature FeatureTypeID="25"><FeatureVersion ID="4"><VersionLocation LocationID="34442" /></FeatureVersion></Feature>
            </Profile></DistinctParty>
            <DistinctParty FixedRef="30002"><Profile ID="30002"><Identity ID="7001">
              <Alias AliasTypeID="1403" Primary="true"><DocumentedName ID="2"><DocumentedNamePart><NamePartValue>SPARSE Party</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
              </Identity>
              <Feature FeatureTypeID="25"><FeatureVersion ID="5"><VersionLocation LocationID="424242" /></FeatureVersion></Feature>
            </Profile></DistinctParty>
          </DistinctParties>
        </Sanctions>`),
        'ofac_sdn',
      ),
      ...parseEu(
        parseXml(`<export><sanctionEntity logicalId="507" euReferenceNumber="EU.513.75">
          <subjectType code="person" classificationCode="P"/>
          <nameAlias wholeName="Abdul Rahman Yasin" strong="true"/>
          <citizenship countryIso2Code="US" countryDescription="UNITED STATES"/>
          <birthdate city="Bloomington, Indiana" birthdate="1960-04-10" year="1960" region="" place="" countryIso2Code="US" countryDescription="UNITED STATES"/>
          <address city="" street="" poBox="" zipCode="" region="" place="" countryIso2Code="00" countryDescription="UNKNOWN"/>
          <identification number="27082171" identificationTypeDescription="National passport" countryIso2Code="US" countryDescription="UNITED STATES"/>
        </sanctionEntity></export>`),
      ),
      ...parseUk(
        parseXml(`<Designations><Designation><UniqueID>AFG0055</UniqueID>
          <Names><Name><Name1>NAJIBULLAH</Name1><Name2>HAQQANI</Name2><NameType>Primary Name</NameType></Name></Names>
          <IndividualEntityShip>Individual</IndividualEntityShip>
          <Addresses><Address><AddressLine1>Kabul</AddressLine1><AddressCountry>Afghanistan</AddressCountry></Address></Addresses>
          <IndividualDetails><Individual>
            <DOBs><DOB>dd/mm/1971</DOB><DOB>24/10/1972</DOB></DOBs>
            <PassportDetails><Passport><PassportNumber>D0009871</PassportNumber></Passport></PassportDetails>
            <Nationalities><Nationality>Afghanistan</Nationality></Nationalities>
            <BirthDetails><Location><TownOfBirth>Moni village</TownOfBirth><CountryOfBirth>Afghanistan</CountryOfBirth></Location></BirthDetails>
          </Individual></IndividualDetails>
        </Designation></Designations>`),
      ),
      ...parseUn(
        parseXml(`<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
          <DATAID>6908002</DATAID><FIRST_NAME>IRUTA DOUGLAS</FIRST_NAME><SECOND_NAME>MPAMO</SECOND_NAME>
          <NATIONALITY><VALUE>Democratic Republic of the Congo</VALUE></NATIONALITY>
          <INDIVIDUAL_ADDRESS><CITY>Gisenyi</CITY><COUNTRY>Rwanda</COUNTRY></INDIVIDUAL_ADDRESS>
          <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1965-12-28</DATE></INDIVIDUAL_DATE_OF_BIRTH>
          <INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1965-12-29</DATE></INDIVIDUAL_DATE_OF_BIRTH>
          <INDIVIDUAL_PLACE_OF_BIRTH><CITY>Goma</CITY><COUNTRY>Democratic Republic of the Congo</COUNTRY></INDIVIDUAL_PLACE_OF_BIRTH>
          <INDIVIDUAL_DOCUMENT/>
        </INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>`),
      ),
    ]);
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  const getDesignation = (source: 'ofac_sdn' | 'eu' | 'uk' | 'un', entryId: string) =>
    getDesignationTool.handler(
      getDesignationTool.input.parse({ source, entryId }),
      ctxFor(getDesignationTool.errors),
    );

  it.each([
    [
      'ofac_sdn',
      '22790',
      {
        identifiers: [{ type: 'Cedula No.', value: '5892464', country: 'Venezuela' }],
        addresses: [{ full: 'Caracas, Capital District, Venezuela', country: 'Venezuela' }],
        datesOfBirth: [{ date: '1962-11-23', place: 'Caracas, Venezuela' }],
        nationalities: ['Venezuela'],
      },
      [
        '**Cedula No.:** 5892464 (Venezuela)',
        '- Caracas, Capital District, Venezuela\n',
        '- 1962-11-23 at Caracas, Venezuela',
        '**Nationalities:** Venezuela',
      ],
    ],
    [
      'eu',
      '507',
      {
        identifiers: [{ type: 'National passport', value: '27082171', country: 'UNITED STATES' }],
        addresses: [],
        datesOfBirth: [{ date: '1960-04-10', place: 'Bloomington, Indiana, UNITED STATES' }],
        nationalities: ['UNITED STATES'],
      },
      [
        '**National passport:** 27082171 (UNITED STATES)',
        '- 1960-04-10 at Bloomington, Indiana, UNITED STATES',
      ],
    ],
    [
      'uk',
      'AFG0055',
      {
        identifiers: [{ type: 'Passport', value: 'D0009871' }],
        addresses: [{ full: 'Kabul, Afghanistan', country: 'Afghanistan' }],
        datesOfBirth: [
          { date: '1971' },
          { date: '1972-10-24' },
          { place: 'Moni village, Afghanistan' },
        ],
        nationalities: ['Afghanistan'],
      },
      [
        '**Passport:** D0009871',
        '- Kabul, Afghanistan\n',
        '- 1971\n',
        '- 1972-10-24\n',
        '- Born in Moni village, Afghanistan',
        '**Nationalities:** Afghanistan',
      ],
    ],
    [
      'un',
      '6908002',
      {
        identifiers: [],
        addresses: [{ full: 'Gisenyi, Rwanda', country: 'Rwanda' }],
        datesOfBirth: [
          { date: '1965-12-28' },
          { date: '1965-12-29' },
          { place: 'Goma, Democratic Republic of the Congo' },
        ],
        nationalities: ['Democratic Republic of the Congo'],
      },
      ['- Gisenyi, Rwanda\n', '- 1965-12-29\n', '- Born in Goma, Democratic Republic of the Congo'],
    ],
  ] as const)(
    'get_designation returns %s/%s with every published group on both surfaces',
    async (source, entryId, groups, lines) => {
      const result = await getDesignation(source, entryId);
      expect({
        identifiers: result.identifiers,
        addresses: result.addresses,
        datesOfBirth: result.datesOfBirth,
        nationalities: result.nationalities,
      }).toEqual(groups);
      const text = renderFormat(getDesignationTool, result);
      for (const line of lines) expect(text).toContain(line);
      // content[] carries no placeholder the structured record does not.
      expect(text).not.toContain('Unknown date');
    },
  );

  it('get_designation returns every group empty for a sparse record, and format() renders none', async () => {
    const headings = ['## Identifiers', '## Addresses', '## Dates of birth', 'Nationalities:'];
    const sparse = await getDesignation('ofac_sdn', '30002');
    expect(sparse).toMatchObject({
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    });
    const text = renderFormat(getDesignationTool, sparse);
    for (const heading of headings) expect(text).not.toContain(heading);
    // The populated sibling from the same document renders every group.
    const full = renderFormat(getDesignationTool, await getDesignation('ofac_sdn', '22790'));
    for (const heading of headings) expect(full).toContain(heading);
  });
});

describe('published precision and feature identifiers on both surfaces (issues #39, #40, #45)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
    // Parsed from source-shaped XML, so each field is the normalizer's own read.
    const period = (start: string[], end: string[], approximate: boolean) => {
      const point = (tag: string, ymd: string) => {
        const [y, m, d] = ymd.split('-');
        return `<${tag}><Year>${y}</Year><Month>${Number(m)}</Month><Day>${Number(d)}</Day></${tag}>`;
      };
      return `<Feature FeatureTypeID="8"><FeatureVersion><DatePeriod CalendarTypeID="1">
        <Start Approximate="${approximate}">${point('From', start[0] ?? '')}${point('To', start[1] ?? '')}</Start>
        <End Approximate="${approximate}">${point('From', end[0] ?? '')}${point('To', end[1] ?? '')}</End>
      </DatePeriod></FeatureVersion></Feature>`;
    };
    await seeded.service.ingestDesignations([
      ...parseOfac(
        parseXml(`<Sanctions>
          <ReferenceValueSets>
            <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
            <CountryValues><Country ID="11247">United Kingdom</Country></CountryValues>
            <FeatureTypeValues>
              <FeatureType ID="8">Birthdate</FeatureType><FeatureType ID="9">Place of Birth</FeatureType>
              <FeatureType ID="13">SWIFT/BIC</FeatureType><FeatureType ID="14">Website</FeatureType>
              <FeatureType ID="344">Digital Currency Address - XBT</FeatureType>
            </FeatureTypeValues>
            <IDRegDocTypeValues><IDRegDocType ID="1583">Company Number</IDRegDocType></IDRegDocTypeValues>
          </ReferenceValueSets>
          <IDRegDocuments>
            <IDRegDocument IDRegDocTypeID="1583" IdentityID="4267" IssuedBy-CountryID="11247"><IDRegistrationNo>01074897</IDRegistrationNo></IDRegDocument>
          </IDRegDocuments>
          <DistinctParties>
            <DistinctParty FixedRef="7782"><Profile ID="7782"><Identity ID="2186">
              <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>CIRCA YEAR PERSON</NamePartValue></DocumentedNamePart></DocumentedName></Alias></Identity>
              ${period(['1951-01-01', '1951-01-01'], ['1951-12-31', '1951-12-31'], true)}
              <Feature FeatureTypeID="9"><FeatureVersion><VersionDetail DetailTypeID="1432">Mosul, Iraq</VersionDetail></FeatureVersion></Feature>
            </Profile></DistinctParty>
            <DistinctParty FixedRef="8868"><Profile ID="8868"><Identity ID="6593">
              <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>YEAR RANGE PERSON</NamePartValue></DocumentedNamePart></DocumentedName></Alias></Identity>
              ${period(['1955-01-01', '1955-12-31'], ['1957-01-01', '1957-12-31'], false)}
              ${period(['1946-08-01', '1946-08-01'], ['1946-08-31', '1946-08-31'], false)}
            </Profile></DistinctParty>
            <DistinctParty FixedRef="906"><Profile ID="906"><Identity ID="4267">
              <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>HAVANA INTERNATIONAL BANK LTD</NamePartValue></DocumentedNamePart></DocumentedName></Alias></Identity>
              <Feature FeatureTypeID="13"><FeatureVersion><VersionDetail DetailTypeID="1432">HAVIGB2L</VersionDetail></FeatureVersion></Feature>
              <Feature FeatureTypeID="14"><FeatureVersion><VersionDetail DetailTypeID="1432">www.havanaintbank.co.uk</VersionDetail></FeatureVersion></Feature>
              <Feature FeatureTypeID="344"><FeatureVersion><VersionDetail DetailTypeID="1432">12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL</VersionDetail></FeatureVersion></Feature>
            </Profile></DistinctParty>
          </DistinctParties>
        </Sanctions>`),
        'ofac_sdn',
      ),
      ...parseUk(
        parseXml(`<Designations><Designation>
          <LastUpdated>09/04/2025</LastUpdated><DateDesignated>25/02/2022</DateDesignated>
          <UniqueID>RUS0251</UniqueID>
          <Names><Name><Name1>Vladimir</Name1><Name6>PUTIN</Name6><NameType>Primary Name</NameType></Name></Names>
          <IndividualEntityShip>Individual</IndividualEntityShip>
          <PhoneNumbers><PhoneNumber>+7 495 606 36 02</PhoneNumber></PhoneNumbers>
          <EmailAddresses><EmailAddress>info@example.test</EmailAddress></EmailAddresses>
          <Websites><Website>http://kremlin.example</Website></Websites>
          <IndividualDetails><Individual><DOBs><DOB>07/10/1952</DOB><DOB>dd/mm/1952</DOB></DOBs></Individual></IndividualDetails>
        </Designation></Designations>`),
      ),
      ...parseEu(
        parseXml(`<export><sanctionEntity designationDate="2002-06-18" logicalId="201">
          <regulation regulationType="amendment" publicationDate="2025-01-31" programme="TERR"/>
          <subjectType code="enterprise"/><nameAlias wholeName="Example Organisation 201" strong="true"/>
        </sanctionEntity></export>`),
      ),
      ...parseUn(
        parseXml(`<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
          <DATAID>6908457</DATAID><FIRST_NAME>OFFSET</FIRST_NAME><SECOND_NAME>LISTING</SECOND_NAME>
          <LISTED_ON>2015-07-01-04:00</LISTED_ON>
        </INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>`),
      ),
    ]);
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  const getDesignation = (source: 'ofac_sdn' | 'eu' | 'uk' | 'un', entryId: string) =>
    getDesignationTool.handler(
      getDesignationTool.input.parse({ source, entryId }),
      ctxFor(getDesignationTool.errors),
    );

  it('get_designation carries a circa year with its place, and renders it as circa', async () => {
    const result = await getDesignation('ofac_sdn', '7782');
    expect(result.datesOfBirth).toEqual([{ date: '1951', circa: true, place: 'Mosul, Iraq' }]);
    expect(renderFormat(getDesignationTool, result).split('\n')).toContain(
      '- circa 1951 at Mosul, Iraq',
    );
  });

  it('get_designation carries a range as an ISO interval and a month at month precision', async () => {
    const result = await getDesignation('ofac_sdn', '8868');
    expect(result.datesOfBirth).toEqual([{ date: '1955/1957' }, { date: '1946-08' }]);
    const lines = renderFormat(getDesignationTool, result).split('\n');
    expect(lines).toContain('- 1955/1957');
    expect(lines).toContain('- 1946-08');
    expect(lines.join('\n')).not.toContain('circa');
  });

  it('get_designation lists feature identifiers after the identity documents on both surfaces', async () => {
    const result = await getDesignation('ofac_sdn', '906');
    expect(result.identifiers).toEqual([
      { type: 'Company Number', value: '01074897', country: 'United Kingdom' },
      { type: 'SWIFT/BIC', value: 'HAVIGB2L' },
      { type: 'Website', value: 'www.havanaintbank.co.uk' },
      { type: 'Digital Currency Address - XBT', value: '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL' },
    ]);
    const text = renderFormat(getDesignationTool, result);
    expect(text).toContain('**Company Number:** 01074897 (United Kingdom)');
    expect(text).toContain('**SWIFT/BIC:** HAVIGB2L\n');
    expect(text).toContain('**Website:** www.havanaintbank.co.uk\n');
    expect(text).toContain(
      '**Digital Currency Address - XBT:** 12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL',
    );
  });

  it('get_designation returns a UK record with ISO dates and its contact details as identifiers', async () => {
    const result = await getDesignation('uk', 'RUS0251');
    expect(result).toMatchObject({
      designationDate: '2022-02-25',
      datesOfBirth: [{ date: '1952-10-07' }, { date: '1952' }],
      identifiers: [
        { type: 'Phone Number', value: '+7 495 606 36 02' },
        { type: 'Email Address', value: 'info@example.test' },
        { type: 'Website', value: 'http://kremlin.example' },
      ],
    });
    const text = renderFormat(getDesignationTool, result);
    expect(text).toContain('**Designated:** 2022-02-25');
    expect(text).toContain('**Phone Number:** +7 495 606 36 02');
    expect(text).toContain('**Email Address:** info@example.test');
    expect(text).toContain('**Website:** http://kremlin.example');
  });

  it.each([
    ['eu', '201', '2002-06-18'],
    ['un', '6908457', '2015-07-01'],
  ] as const)('get_designation returns %s/%s designated %s', async (source, entryId, date) => {
    const result = await getDesignation(source, entryId);
    expect(result.designationDate).toBe(date);
    expect(renderFormat(getDesignationTool, result)).toContain(`**Designated:** ${date}`);
  });

  it('keeps circa and the feature identifiers in structuredContent through the output schema', async () => {
    const circa = await runToolContract(getDesignationTool, {
      source: 'ofac_sdn',
      entryId: '7782',
    });
    expect(circa.isError).toBeFalsy();
    expect(circa.structuredContent).toMatchObject({
      datesOfBirth: [{ date: '1951', circa: true, place: 'Mosul, Iraq' }],
    });
    const features = await runToolContract(getDesignationTool, {
      source: 'ofac_sdn',
      entryId: '906',
    });
    expect((features.structuredContent as { identifiers: unknown[] }).identifiers).toHaveLength(4);
    const content = features.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(content).toContain('**SWIFT/BIC:** HAVIGB2L');
  });

  it('screen_name reports the UK designation date as YYYY-MM-DD on both surfaces', async () => {
    const result = await screenNameTool.handler(
      screenNameTool.input.parse({ name: 'Vladimir PUTIN', sources: ['uk'] }),
      ctxFor(screenNameTool.errors),
    );
    expect(result.hits[0]).toMatchObject({
      sourceEntryId: 'RUS0251',
      designationDate: '2022-02-25',
    });
    expect(renderFormat(screenNameTool, result)).toContain('**Designated:** 2022-02-25');
  });

  it('still rejects an empty entry ID and reports an unknown one as designation_not_found', async () => {
    const empty = await runToolContract(getDesignationTool, { source: 'uk', entryId: '' });
    expect(empty.isError).toBe(true);
    await expect(getDesignation('uk', 'RUS9999')).rejects.toMatchObject({
      data: { reason: 'designation_not_found' },
    });
  });
});

describe('legal basis and per-list OFAC designation dates on both surfaces (issues #63, #66)', () => {
  let seeded: SeededService;
  /** Party 17022 as both OFAC files publish it: entries on the SDN, SSI, and Consolidated lists. */
  const OFAC_17022 = `<Sanctions>
    <ReferenceValueSets>
      <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
      <LegalBasisValues>
        <LegalBasis ID="91503" LegalBasisShortRef="Executive Order 13662 (Ukraine)">Executive Order 13662 (Ukraine)</LegalBasis>
        <LegalBasis ID="92049" LegalBasisShortRef="Executive Order 14024 (Russia)">Executive Order 14024 (Russia)</LegalBasis>
      </LegalBasisValues>
      <ListValues>
        <List ID="1550">SDN List</List><List ID="91507">Sectoral Sanctions Identifications List</List><List ID="91512">Consolidated List</List>
      </ListValues>
    </ReferenceValueSets>
    <DistinctParties><DistinctParty FixedRef="17022"><Profile ID="17022"><Identity ID="1">
      <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>GAZPROM NEFT EXAMPLE</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
    </Identity></Profile></DistinctParty></DistinctParties>
    <SanctionsEntries>${[
      ['1550', '2025'],
      ['91507', '2014'],
      ['91512', '2015'],
    ]
      .map(
        ([list, year]) =>
          `<SanctionsEntry ProfileID="17022" ListID="${list}">${['91503', '92049']
            .map(
              (basis) =>
                `<EntryEvent LegalBasisID="${basis}"><Date><Year>${year}</Year><Month>10</Month><Day>22</Day></Date></EntryEvent>`,
            )
            .join(
              '',
            )}<SanctionsMeasure><Comment>UKRAINE-EO13662</Comment></SanctionsMeasure><SanctionsMeasure><Comment>RUSSIA-EO14024</Comment></SanctionsMeasure></SanctionsEntry>`,
      )
      .join('')}</SanctionsEntries>
  </Sanctions>`;

  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations([
      ...parseOfac(parseXml(OFAC_17022), 'ofac_sdn'),
      ...parseOfac(parseXml(OFAC_17022), 'ofac_consolidated'),
      ...parseEu(
        parseXml(`<export><sanctionEntity designationDate="2014-03-17" logicalId="7290">
          <regulation regulationType="amendment" numberTitle="2015/2043 (OJ L 300, p. 1)" programme="UKR"/>
          <subjectType code="person"/><nameAlias wholeName="Example EU Person 7290" strong="true"/>
        </sanctionEntity></export>`),
      ),
      ...parseUk(
        parseXml(`<Designations><Designation><UniqueID>RUS0001</UniqueID>
          <RegimeName>The Russia (Sanctions) (EU Exit) Regulations 2019</RegimeName>
          <Names><Name><Name6>EXAMPLE UK ENTITY</Name6><NameType>Primary Name</NameType></Name></Names>
          <IndividualEntityShip>Entity</IndividualEntityShip>
        </Designation></Designations>`),
      ),
    ]);
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  it.each([
    [
      'ofac_sdn',
      '17022',
      '2025-10-22',
      'Executive Order 13662 (Ukraine); Executive Order 14024 (Russia)',
    ],
    [
      'ofac_consolidated',
      '17022',
      '2014-10-22',
      'Executive Order 13662 (Ukraine); Executive Order 14024 (Russia)',
    ],
    ['eu', '7290', '2014-03-17', '2015/2043 (OJ L 300, p. 1)'],
    ['uk', 'RUS0001', undefined, 'The Russia (Sanctions) (EU Exit) Regulations 2019'],
  ] as const)(
    '%s/%s: designated %s under %s, through the output schema and format()',
    async (source, entryId, date, legalBasis) => {
      const result = await runToolContract(getDesignationTool, { source, entryId });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.legalBasis).toBe(legalBasis);
      expect(structured.designationDate).toBe(date);
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain(`**Legal basis:** ${legalBasis}`);
      if (date) expect(text).toContain(`**Designated:** ${date}`);
    },
  );

  it('screens the party both OFAC files publish as one hit, dated from its SDN record (issue #61)', async () => {
    const result = await runToolContract(screenNameTool, { name: 'Gazprom Neft Example' });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      hits: Record<string, unknown>[];
      totalAvailable: number;
    };
    expect(structured.hits).toHaveLength(1);
    expect(structured.hits[0]).toMatchObject({
      source: 'ofac_sdn',
      sourceLabel: 'OFAC Specially Designated Nationals (SDN) List',
      sourceEntryId: '17022',
      sources: ['ofac_sdn', 'ofac_consolidated'],
      designationDate: '2025-10-22',
    });
    expect(structured.totalAvailable).toBe(1);
    const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).toContain('**1 potential match(es)**');
    expect(text).toContain(
      '**List:** OFAC Specially Designated Nationals (SDN) List (`ofac_sdn`) | **Also listed on:** OFAC Consolidated Sanctions List (`ofac_consolidated`) | **Entry ID:** 17022',
    );
    expect(text).toContain('**Designated:** 2025-10-22 (the `ofac_sdn` record)');
  });

  it('carries no legal basis for a UN designation', async () => {
    await seeded.service.ingestDesignations(
      parseUn(
        parseXml(`<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
          <DATAID>6908457</DATAID><FIRST_NAME>NO</FIRST_NAME><SECOND_NAME>INSTRUMENT</SECOND_NAME>
          <UN_LIST_TYPE>DRC</UN_LIST_TYPE><LISTED_ON>2015-07-01</LISTED_ON>
        </INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>`),
      ),
    );
    const result = await runToolContract(getDesignationTool, { source: 'un', entryId: '6908457' });
    expect(result.structuredContent).not.toHaveProperty('legalBasis');
    const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).not.toContain('Legal basis');
  });
});

describe('descriptive features on both surfaces (issue #64)', () => {
  let seeded: SeededService;
  /** Vessel 52251 as the 2026-10-02 publication gives it, and an aircraft with a date and a location feature. */
  const OFAC_FEATURES = `<Sanctions>
    <ReferenceValueSets>
      <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
      <DetailReferenceValues>
        <DetailReference ID="704">General Cargo</DetailReference>
        <DetailReference ID="92764">See Section 11 of Executive Order 14024.</DetailReference>
      </DetailReferenceValues>
      <FeatureTypeValues>
        <FeatureType ID="1">Vessel Call Sign</FeatureType><FeatureType ID="2">VESSEL TYPE</FeatureType>
        <FeatureType ID="3">Vessel Flag</FeatureType><FeatureType ID="504">Secondary sanctions risk:</FeatureType>
        <FeatureType ID="125">Aircraft Manufacture Date</FeatureType><FeatureType ID="135">Registration Country</FeatureType>
      </FeatureTypeValues>
      <LocPartTypeValues><LocPartType ID="1">Unknown</LocPartType></LocPartTypeValues>
    </ReferenceValueSets>
    <Locations>
      <Location ID="186190"><LocationPart LocPartTypeID="1"><LocationPartValue Primary="true"><Value>Iran</Value></LocationPartValue></LocationPart></Location>
    </Locations>
    <DistinctParties>
      <DistinctParty FixedRef="52251"><Profile ID="52251"><Identity ID="43843">
        <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>OCEAN 28</NamePartValue></DocumentedNamePart></DocumentedName></Alias></Identity>
        <Feature FeatureTypeID="504"><FeatureVersion><VersionDetail DetailTypeID="1431" DetailReferenceID="92764" /></FeatureVersion></Feature>
        <Feature FeatureTypeID="2"><FeatureVersion><VersionDetail DetailTypeID="1431" DetailReferenceID="704" /></FeatureVersion></Feature>
        <Feature FeatureTypeID="1"><FeatureVersion><VersionDetail DetailTypeID="1432">3E6850</VersionDetail></FeatureVersion></Feature>
        <Feature FeatureTypeID="3"><FeatureVersion><VersionDetail DetailTypeID="1432">Panama</VersionDetail></FeatureVersion></Feature>
      </Profile></DistinctParty>
      <DistinctParty FixedRef="70010"><Profile ID="70010"><Identity ID="70010">
        <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>EXAMPLE AIRCRAFT</NamePartValue></DocumentedNamePart></DocumentedName></Alias></Identity>
        <Feature FeatureTypeID="125"><FeatureVersion><DatePeriod CalendarTypeID="1">
          <Start Approximate="true"><From><Year>1990</Year><Month>1</Month><Day>1</Day></From><To><Year>1990</Year><Month>1</Month><Day>1</Day></To></Start>
          <End Approximate="true"><From><Year>1990</Year><Month>12</Month><Day>31</Day></From><To><Year>1990</Year><Month>12</Month><Day>31</Day></To></End>
        </DatePeriod></FeatureVersion></Feature>
        <Feature FeatureTypeID="135"><FeatureVersion><VersionDetail DetailTypeID="1433" /><VersionLocation LocationID="186190" /></FeatureVersion></Feature>
      </Profile></DistinctParty>
    </DistinctParties>
  </Sanctions>`;

  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestDesignations([
      ...parseOfac(parseXml(OFAC_FEATURES), 'ofac_sdn'),
      ...parseUk(
        parseXml(`<Designations><Designation><UniqueID>DPR0075</UniqueID>
          <Names><Name><Name6>Petrel 8</Name6><NameType>Primary name</NameType></Name></Names>
          <IndividualEntityShip>Ship</IndividualEntityShip>
          <ShipDetails><Ship>
            <IMONumbers><IMONumber>IMO9562233</IMONumber></IMONumbers>
            <CurrentOwnerOperators><CurrentOwnerOperator>Global United Shipping India </CurrentOwnerOperator></CurrentOwnerOperators>
            <CurrentBelievedFlagOfShips><CurrentBelievedFlagOfShip>Comoros</CurrentBelievedFlagOfShip></CurrentBelievedFlagOfShips>
            <TypeOfShipDetails><TypeOfShip>Bulk Carrier</TypeOfShip></TypeOfShipDetails>
          </Ship></ShipDetails>
        </Designation></Designations>`),
      ),
      // The payload an earlier release stored: every group but features.
      {
        id: 'un:STORED-1',
        source: 'un',
        sourceEntryId: 'STORED-1',
        entityType: 'person',
        primaryName: 'Stored Before Features',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
    ]);
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((c) => ('text' in c ? c.text : '')).join('\n');

  it.each([
    [
      'ofac_sdn',
      '52251',
      [
        { type: 'Secondary sanctions risk:', value: 'See Section 11 of Executive Order 14024.' },
        { type: 'VESSEL TYPE', value: 'General Cargo' },
        { type: 'Vessel Flag', value: 'Panama' },
      ],
      [
        '- **Secondary sanctions risk:** See Section 11 of Executive Order 14024.',
        '- **VESSEL TYPE:** General Cargo',
        '- **Vessel Flag:** Panama',
      ],
    ],
    [
      'ofac_sdn',
      '70010',
      [
        { type: 'Aircraft Manufacture Date', value: '1990', circa: true },
        { type: 'Registration Country', value: 'Iran' },
      ],
      ['- **Aircraft Manufacture Date:** circa 1990', '- **Registration Country:** Iran'],
    ],
    [
      'uk',
      'DPR0075',
      [
        { type: 'CurrentOwnerOperator', value: 'Global United Shipping India' },
        { type: 'CurrentBelievedFlagOfShip', value: 'Comoros' },
        { type: 'TypeOfShip', value: 'Bulk Carrier' },
      ],
      [
        '- **CurrentOwnerOperator:** Global United Shipping India',
        '- **CurrentBelievedFlagOfShip:** Comoros',
        '- **TypeOfShip:** Bulk Carrier',
      ],
    ],
  ] as const)(
    '%s/%s: features through the output schema and format()',
    async (source, entryId, features, lines) => {
      const result = await runToolContract(getDesignationTool, { source, entryId });
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { features: unknown }).features).toEqual(features);
      const text = textOf(result).split('\n');
      expect(text).toContain('## Features');
      for (const line of lines) expect(text).toContain(line);
    },
  );

  it('leaves the identifiers as they were: the call sign and the IMO number, nothing descriptive', async () => {
    const vessel = await runToolContract(getDesignationTool, {
      source: 'ofac_sdn',
      entryId: '52251',
    });
    expect((vessel.structuredContent as { identifiers: unknown }).identifiers).toEqual([
      { type: 'Vessel Call Sign', value: '3E6850' },
    ]);
    const ship = await runToolContract(getDesignationTool, { source: 'uk', entryId: 'DPR0075' });
    expect((ship.structuredContent as { identifiers: unknown }).identifiers).toEqual([
      { type: 'IMO Number', value: 'IMO9562233' },
    ]);
  });

  it('returns no features, and passes output validation, for a record stored before the group existed', async () => {
    const result = await runToolContract(getDesignationTool, { source: 'un', entryId: 'STORED-1' });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { features: unknown }).features).toEqual([]);
    expect(textOf(result)).not.toContain('## Features');
  });

  it('never matches a feature value: neither screen_identifier nor screen_name finds one', async () => {
    const lookup = (value: string) =>
      screenIdentifierTool.handler(
        screenIdentifierTool.input.parse({ value }),
        ctxFor(screenIdentifierTool.errors),
      );
    // The call sign and the IMO number are identifiers; the values beside them are not.
    expect((await lookup('3E6850')).hits.map((h) => h.sourceEntryId)).toEqual(['52251']);
    expect((await lookup('IMO9562233')).hits.map((h) => h.sourceEntryId)).toEqual(['DPR0075']);
    for (const value of ['General Cargo', 'Panama', 'Comoros', 'Bulk Carrier', '1990']) {
      expect((await lookup(value)).hits, value).toEqual([]);
    }
    for (const name of ['Global United Shipping India', 'General Cargo']) {
      const result = await screenNameTool.handler(
        screenNameTool.input.parse({ name, sources: ['ofac_sdn', 'uk'] }),
        ctxFor(screenNameTool.errors),
      );
      expect(
        result.hits.filter((h) => ['52251', 'DPR0075'].includes(h.sourceEntryId)),
        name,
      ).toEqual([]);
    }
  });
});

describe('UN reference numbers on both surfaces (issue #89)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
  const hitsOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { hits: Record<string, unknown>[] }).hits;

  it('get_designation resolves a UK designation by the UN reference it carries alone', async () => {
    const result = await runToolContract(getDesignationTool, { source: 'uk', entryId: 'qde.110' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      sourceEntryId: 'FX-1010',
      unReferenceNumber: 'QDe.110',
    });
    expect(result.structuredContent).not.toHaveProperty('referenceNumber');
    expect(textOf(result)).toContain('**Entry ID:** FX-1010 | **UN reference:** QDe.110');
  });

  it('get_designation fails reference_ambiguous on the UN reference two EU designations carry', async () => {
    const result = await runToolContract(getDesignationTool, { source: 'eu', entryId: 'QDi.939' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'reference_ambiguous', sourceEntryIds: ['FX-3003', 'FX-9009'] },
      },
    });
    expect(textOf(result)).toContain(
      'UN reference number "QDi.939" is carried by 2 eu designations: FX-3003, FX-9009.',
    );
    // Each still answers by its entry ID, carrying the shared value.
    const own = await runToolContract(getDesignationTool, { source: 'eu', entryId: 'FX-9009' });
    expect(own.structuredContent).toMatchObject({ unReferenceNumber: 'QDi.939' });
    expect(textOf(own)).toContain('**Entry ID:** FX-9009 | **UN reference:** QDi.939');
  });

  it('screen_name carries a hit’s UN reference on both surfaces, strict and fuzzy, and omits it otherwise', async () => {
    const strict = await runToolContract(screenNameTool, { name: 'Van Der Berg Shipping' });
    const hit = hitsOf(strict).find((h) => h.sourceEntryId === 'FX-1010');
    expect(hit).toMatchObject({ matchType: 'exact', unReferenceNumber: 'QDe.110' });
    expect(textOf(strict)).toContain(
      '**Entry ID:** FX-1010 | **UN reference:** QDe.110 | **Type:** organization',
    );

    const compact = await runToolContract(screenNameTool, {
      name: 'vanderbergshipping',
      matchMode: 'strict',
    });
    expect(hitsOf(compact).find((h) => h.sourceEntryId === 'FX-1010')).toMatchObject({
      matchType: 'strong',
      unReferenceNumber: 'QDe.110',
    });
    expect(textOf(compact)).toContain('| **UN reference:** QDe.110 |');

    const fuzzy = await runToolContract(screenNameTool, {
      name: 'vanderbergshiping',
      matchMode: 'fuzzy',
    });
    expect(hitsOf(fuzzy).find((h) => h.sourceEntryId === 'FX-1010')).toMatchObject({
      matchType: 'approximate',
      unReferenceNumber: 'QDe.110',
    });
    expect(textOf(fuzzy)).toContain('| **UN reference:** QDe.110 |');

    const none = await runToolContract(screenNameTool, { name: 'Ivan Testovich Volkov' });
    expect(hitsOf(none)[0]).toMatchObject({ sourceEntryId: 'FX-1001' });
    expect(hitsOf(none)[0]).not.toHaveProperty('unReferenceNumber');
    expect(textOf(none)).not.toContain('UN reference');
  });
});

describe('entries OFAC has removed, beside the hits of a name screen (issue #143)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
    await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  type Input = Parameters<typeof runToolContract<typeof screenNameTool>>[1];
  interface Screened {
    hits: { sourceEntryId: string }[];
    notice?: string;
    ofacRemovals?: { matchType: string; sourceEntryId: string }[];
    ofacRemovalsTotal?: number;
    totalAvailable: number;
  }

  async function screen(input: Input): Promise<Screened & { text: string }> {
    const result = await runToolContract(screenNameTool, input);
    expect(result.isError, contentOf(result)).toBeFalsy();
    return { ...(result.structuredContent as unknown as Screened), text: contentOf(result) };
  }

  const removedIds = async (input: Input) =>
    (await screen(input)).ofacRemovals?.map((entry) => `${entry.matchType} ${entry.sourceEntryId}`);

  it('returns the removal with its date and change file on both surfaces, and no hit', async () => {
    await storeRemovals(seeded.service, 632, '2025-03-21', [TORNADO_CASH]);
    const result = await screen({ name: 'Tornado Cash', minScore: 1 });
    expect(result).toMatchObject({ hits: [], totalAvailable: 0, ofacRemovalsTotal: 1 });
    expect(result.ofacRemovals).toEqual([
      {
        sourceEntryId: '39796',
        sources: ['ofac_sdn'],
        entityType: 'organization',
        primaryName: 'TORNADO CASH',
        matchedName: 'TORNADO CASH',
        matchedNameType: 'primary',
        matchType: 'exact',
        program: 'CYBER2, DPRK3',
        designationDate: '2022-11-08',
        removalDate: '2025-03-21',
        changeFileUrl: 'https://sanctionslistservice.ofac.treas.gov/changes/632',
      },
    ]);
    expect(result.text).toContain('### TORNADO CASH — exact · removed 2025-03-21\n');
    expect(result.text).toContain('**ofacRemovalsTotal:** 1');
  });

  it('names the alias that matched, and matches no approximate name', async () => {
    expect((await screen({ name: 'DMP Exchange' })).ofacRemovals).toMatchObject([
      { sourceEntryId: 'FX-1101', matchedName: 'DMP Exchange', matchedNameType: 'aka' },
    ]);
    for (const matchMode of ['strict', 'fuzzy'] as const) {
      const result = await screen({ name: 'Delisted Mixr Protocol', matchMode, minScore: 0.1 });
      expect(result, matchMode).not.toHaveProperty('ofacRemovals');
      expect(result, matchMode).not.toHaveProperty('ofacRemovalsTotal');
      expect(result.text, matchMode).not.toContain('OFAC has removed');
    }
  });

  it.each([
    ['an OFAC list it was removed from', { sources: ['ofac_sdn'] }, ['exact FX-1101']],
    ['the other OFAC list alone', { sources: ['ofac_consolidated'] }, undefined],
    ['no OFAC list', { sources: ['eu', 'uk', 'un'] }, undefined],
    ['an empty sources, which is every list', { sources: [] }, ['exact FX-1101']],
    ['its own class', { entityType: 'organization' }, ['exact FX-1101']],
    ['another class', { entityType: 'person' }, undefined],
    ['a later page', { offset: 1 }, undefined],
  ] as [string, Partial<Input>, string[] | undefined][])(
    'is shown to a screen of %s as the hits would be',
    async (_case, input, expected) => {
      expect(await removedIds({ name: 'Delisted Mixer Protocol', ...input })).toEqual(expected);
    },
  );

  it('holds at most limit entries, exact first and then the latest, with the total beside it', async () => {
    await storeRemovals(seeded.service, 10, '2023-10-04', [
      removedEntity({ id: '901', name: 'Invented Mixer' }),
      removedEntity({ id: '902', name: 'Invented Mixer Alpha' }),
    ]);
    await storeRemovals(seeded.service, 11, '2024-10-04', [
      removedEntity({ id: '903', name: 'Invented Mixer Beta' }),
      removedEntity({ id: '904', name: 'Invented Mixer Gamma' }),
    ]);
    const all = ['exact 901', 'strong 903', 'strong 904', 'strong 902'];
    for (const [limit, shown] of [
      [25, 4],
      [4, 4],
      [3, 3],
      [1, 1],
    ] as const) {
      const result = await screen({ name: 'Invented Mixer', limit });
      expect(result.ofacRemovalsTotal, `limit ${limit}`).toBe(4);
      expect(
        result.ofacRemovals?.map((entry) => `${entry.matchType} ${entry.sourceEntryId}`),
        `limit ${limit}`,
      ).toEqual(all.slice(0, shown));
      expect(result.text).toContain('**ofacRemovalsTotal:** 4');
    }
  });

  it('shows a party OFAC lists again under a new ID as a hit and as a removal', async () => {
    await storeRemovals(seeded.service, 872, '2026-05-20', [
      removedEntity({ id: '54707', name: 'Ivan Testovich Volkov', type: 'Individual' }),
    ]);
    const result = await screen({ name: 'Ivan Testovich Volkov' });
    expect(result.hits[0]).toMatchObject({ sourceEntryId: 'FX-1001' });
    expect(result.ofacRemovals).toMatchObject([{ sourceEntryId: '54707' }]);
  });

  it('drops an entry from the group once an OFAC list holds its ID', async () => {
    const [listed] = FIXTURE_DESIGNATIONS.filter(
      ({ sourceEntryId }) => sourceEntryId === 'FX-2002',
    );
    if (!listed) throw new Error('the fixture lost FX-2002');
    await seeded.service.ingestDesignations([
      {
        ...listed,
        id: 'ofac_consolidated:FX-1101',
        sourceEntryId: 'FX-1101',
        primaryName: 'Delisted Mixer Protocol',
      },
    ]);
    const result = await screen({ name: 'Delisted Mixer Protocol' });
    expect(result.hits).toMatchObject([{ sourceEntryId: 'FX-1101' }]);
    expect(result).not.toHaveProperty('ofacRemovals');
    // Nor when the list that holds it was not searched.
    expect(
      await removedIds({ name: 'Delisted Mixer Protocol', sources: ['ofac_sdn'] }),
    ).toBeUndefined();
  });

  it('leaves a removal out of the tools that describe current listings, which say where to look', async () => {
    const lei = '5493001KJTIIGC8Y1R12';
    await storeRemovals(seeded.service, 929, '2026-07-27', [
      removedEntity({ id: '54708', name: 'Fictional Trading Company LLC' }),
    ]);
    expect(await removedIds({ name: 'Fictional Trading Company LLC' })).toEqual(['exact 54708']);
    for (const result of [
      await runToolContract(getEntityTool, { lei }),
      await runToolContract(traceOwnershipTool, { lei, screenNodes: true }),
    ]) {
      const structured = JSON.stringify(result.structuredContent);
      expect(structured).toContain('FX-2002');
      expect(`${structured} ${contentOf(result)}`).not.toMatch(/54708|ofacRemovals|has removed/);
    }
    for (const { description } of [getEntityTool, traceOwnershipTool]) {
      expect(description).toMatch(
        /sanctions_screen_name[^.]*\. Entries OFAC has removed are not shown|Entries OFAC has removed are not shown: screen the name with sanctions_screen_name/,
      );
    }
  });

  it('changes nothing else in a result: the same calls with the removals stored and without', async () => {
    await storeRemovals(seeded.service, 872, '2026-05-20', [
      removedEntity({ id: '54707', name: 'Ivan Testovich Volkov', type: 'Individual' }),
      removedEntity({ id: '54708', name: 'Fictional Trading Company LLC' }),
      removedEntity({ id: '54709', name: 'Katarina Volkov Beispiel', type: 'Individual' }),
      removedEntity({ id: '54710', name: 'Van Der Berg Shipping' }),
      removedEntity({ id: '54711', name: 'Fictional Party' }),
    ]);
    // One party on every list, each matched by the same words, so that a screen has pages.
    await storeOnEach(seeded.service);
    const calls: Input[] = [
      { name: 'Fictional Party' },
      { name: 'Fictional Party', limit: 5 },
      { name: 'Fictional Party', limit: 5, offset: 5 },
      { name: 'Fictional Party', limit: 5, offset: 90 },
      { name: 'Fictional Party', matchMode: 'fuzzy', limit: 4 },
      { name: 'Ivan Testovich Volkov' },
      { name: 'Volkov' },
      { name: 'Volkov', limit: 1 },
      { name: 'Volkov', limit: 1, offset: 1 },
      { name: 'Volkov', offset: 40 },
      { name: 'Volkov', matchMode: 'fuzzy', minScore: 0.5 },
      { name: 'Ivan Testovich Wolkov' },
      { name: 'Beispiel', entityType: 'person', minScore: 0.6 },
      { name: 'Fictional Trading Company Limited' },
      { name: 'Van Der Berg Shipping', limit: 500 },
      { name: 'Delisted Mixer Protocol', minScore: 1 },
      { name: 'Volkov', sources: ['eu', 'uk', 'un'] },
    ];
    /** The notice without what the removals add to it. */
    const before = (notice = '') =>
      notice
        .replace(/ ?ofacRemovals holds entries .* reading it as delisted\./, '')
        .replace(/ ?OFAC's removal records start on .* may not be\./, '');
    const run = async () => {
      const results = [];
      for (const call of calls) {
        const { notice, ofacRemovals, ofacRemovalsTotal, text, ...rest } = await screen(call);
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
    const handle = (await seeded.service.designations.raw()) as SqliteHandle;
    for (const table of ['ofac_removal', 'ofac_removal_name', 'ofac_removal_identifier']) {
      handle.exec(`DELETE FROM ${table}`);
    }
    const without = await run();

    expect(stored.map(({ removals }) => removals)).toEqual([
      1, 1, 0, 0, 1, 1, 2, 1, 0, 0, 2, 0, 1, 0, 1, 1, 0,
    ]);
    expect(without.map(({ removals }) => removals)).toEqual(calls.map(() => 0));
    expect(stored.map(({ same }) => same)).toEqual(without.map(({ same }) => same));
    // The calls cover what a removal could have moved: pages, and the approximate search.
    // Eighteen lists, and the party on both of OFAC's is one hit.
    expect(stored[1]?.same).toMatchObject({ totalAvailable: 17, hasMore: true, nextOffset: 5 });
    expect(stored.some(({ same }) => 'fuzzySources' in same)).toBe(true);
  });
});

describe('screening tools (not ready)', () => {
  let empty: SeededService;
  beforeEach(async () => {
    empty = await emptyGlobalService();
  });
  afterEach(async () => {
    await empty.cleanup();
  });

  it('screen_name throws the mirror-not-ready contract before any sync', async () => {
    const input = screenNameTool.input.parse({ name: 'anyone' });
    await expect(
      screenNameTool.handler(input, ctxFor(screenNameTool.errors)),
    ).rejects.toMatchObject({ data: { reason: 'mirror_not_ready' } });
  });

  it('resolve_entity throws the mirror-not-ready contract before any sync', async () => {
    const input = resolveEntityTool.input.parse({ name: 'anyone' });
    await expect(
      resolveEntityTool.handler(input, ctxFor(resolveEntityTool.errors)),
    ).rejects.toMatchObject({ data: { reason: 'mirror_not_ready' } });
  });
});

describe('GLEIF text with Markdown syntax on both surfaces (issue #96)', () => {
  /** A synthetic 20-character LEI: the tag, zero-padded to 18 characters, then two digits. */
  const lei = (tag: string): string => `${tag.padEnd(18, '0')}00`;
  const ROOT = lei('QVARNROOT');
  const PARENT = lei('QVARNPARENT');
  const GROUP = lei('QVARNGROUP');
  const ROOT_NAME = 'Qvarn *Star* Holdings Ltd';
  const LISTED_NAME = 'QVARN _STAR_ HOLDINGS LTD';
  const LEGAL_ADDRESS = '7. Brigade Way\n- Unit 2';
  const HQ_ADDRESS = '> Harbour <b>Road</b>';
  const PARENT_NAME = 'Qvarn ~~Parent~~ PLC';
  const GROUP_NAME = 'Qvarn [Group](https://example.invalid) SE #';

  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
    await seeded.service.ingestLeiEntities([
      {
        lei: ROOT,
        legalName: ROOT_NAME,
        otherNames: ['Qvarn `Star` Trading'],
        alternateNames: [{ name: 'Qvarn `Star` Trading', type: 'TRADING_OR_OPERATING_NAME' }],
        jurisdiction: 'GB',
        status: 'ISSUED',
        entityStatus: 'ACTIVE',
        legalAddress: LEGAL_ADDRESS,
        headquartersAddress: HQ_ADDRESS,
      },
      { lei: PARENT, legalName: PARENT_NAME, otherNames: [], jurisdiction: 'GB', status: 'ISSUED' },
      { lei: GROUP, legalName: GROUP_NAME, otherNames: [], jurisdiction: 'DE', status: 'ISSUED' },
    ]);
    await seeded.service.ingestLeiRelationships([
      {
        childLei: ROOT,
        parentLei: PARENT,
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
        relationshipStatus: 'ACTIVE',
      },
      {
        childLei: PARENT,
        parentLei: GROUP,
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
        relationshipStatus: 'ACTIVE',
      },
    ]);
    await seeded.service.ingestDesignations([
      {
        id: 'uk:QV-1',
        source: 'uk',
        sourceEntryId: 'QV-1',
        entityType: 'organization',
        primaryName: LISTED_NAME,
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
    ]);
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  /** Inline marks the templates author: bold labels and LEI / source-code spans, nothing a value introduced. */
  const marksOf = (markdown: string) => new Set(readBlocks(markdown).flatMap((b) => b.marks));

  it('get_entity carries the record as published and reads it back from content[]', async () => {
    const result = await runToolContract(getEntityTool, { lei: ROOT });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      legalName: ROOT_NAME,
      otherNames: ['Qvarn `Star` Trading'],
      legalAddress: LEGAL_ADDRESS,
      headquartersAddress: HQ_ADDRESS,
      sanctionsHits: [
        { sourceEntryId: 'QV-1', primaryName: LISTED_NAME, matchedName: LISTED_NAME },
      ],
    });

    const text = contentOf(result);
    const lines = readText(text).split('\n');
    expect(lines[0]).toBe(ROOT_NAME);
    expect(lines).toContain('Other names: Qvarn `Star` Trading');
    expect(readText(text)).toContain(`Legal address: ${LEGAL_ADDRESS}\nHQ address: ${HQ_ADDRESS}`);
    expect(lines.find((line) => line.startsWith(`${LISTED_NAME} — `))).toContain(
      `(uk, entry QV-1), exact, matched "${LISTED_NAME}" — matched on: legal_name "${ROOT_NAME}"`,
    );
    expect(lines).toContain(
      `Screened: legal_name "${ROOT_NAME}"; lei ${ROOT}; other_name "Qvarn \`Star\` Trading" (TRADING_OR_OPERATING_NAME)`,
    );
    expect(marksOf(text)).toEqual(new Set(['strong', 'code_inline']));
    expect(
      readBlocks(text)
        .filter((b) => b.kind === 'heading')
        .map((b) => b.tag),
    ).toEqual(['h1', 'h2']);
  });

  it('resolve_entity carries the candidate as published and reads it back from content[]', async () => {
    const result = await runToolContract(resolveEntityTool, { name: 'Qvarn Star Holdings' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      matches: [{ lei: ROOT, legalName: ROOT_NAME, matchedName: ROOT_NAME }],
    });

    const text = contentOf(result);
    const lines = readText(text).split('\n');
    expect(lines).toContain(`Matched on: "${ROOT_NAME}" (LEGAL_NAME)`);
    expect(lines.some((line) => line.startsWith(`${ROOT_NAME} — `))).toBe(true);
    expect(marksOf(text)).toEqual(new Set(['strong', 'code_inline']));
  });

  it('trace_ownership carries every node to depth 2 as published and reads each back from content[]', async () => {
    const result = await runToolContract(traceOwnershipTool, {
      lei: ROOT,
      direction: 'parents',
      depth: 2,
      screenNodes: true,
    });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      nodes: { depth: number; legalName: string; lei: string }[];
    };
    expect(structured.nodes.map(({ lei: id, legalName, depth }) => [id, legalName, depth])).toEqual(
      [
        [ROOT, ROOT_NAME, 0],
        [PARENT, PARENT_NAME, 1],
        [GROUP, GROUP_NAME, 2],
      ],
    );

    const text = contentOf(result);
    const lines = readText(text).split('\n');
    expect(lines).toContain(`${ROOT_NAME} ${ROOT} — root, depth 0 (GB, ISSUED)`);
    expect(
      lines.some((line) => line.startsWith(`${PARENT_NAME} ${PARENT} — parent, depth 1`)),
    ).toBe(true);
    expect(lines.some((line) => line.startsWith(`${GROUP_NAME} ${GROUP} — parent, depth 2`))).toBe(
      true,
    );
    expect(lines.find((line) => line.startsWith(`⚠ ${LISTED_NAME} — `))).toContain(
      `(uk, entry QV-1): matched "${LISTED_NAME}" — exact — matched on: legal_name "${ROOT_NAME}"`,
    );
    expect(marksOf(text)).toEqual(new Set(['strong', 'code_inline']));
  });
});

describe('OFAC ProfileRelationship links and UK entity details on sanctions_get_designation (issues #106, #107)', () => {
  const ofacFixtureXml = readFileSync(
    resolve(import.meta.dirname, '../fixtures/ofac-relationships.xml'),
    'utf8',
  );
  const ukFixtureXml = readFileSync(
    resolve(import.meta.dirname, '../fixtures/uk-entity-details.xml'),
    'utf8',
  );
  let seeded: SeededService;

  beforeEach(async () => {
    seeded = await seededGlobalService();
    const ofacDoc = parseXml<Record<string, unknown>>(ofacFixtureXml);
    await seeded.service.ingestDesignations([
      ...parseOfac(ofacDoc, 'ofac_sdn'),
      // Add extra SDN peers so 34741 has 3 incoming edges + 1 synthetic former edge for paging tests.
      {
        id: 'ofac_sdn:46973',
        source: 'ofac_sdn',
        sourceEntryId: '46973',
        entityType: 'vessel',
        primaryName: 'NS BALTIC',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
      {
        id: 'ofac_sdn:46974',
        source: 'ofac_sdn',
        sourceEntryId: '46974',
        entityType: 'vessel',
        primaryName: 'NS CORAL',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
      {
        id: 'ofac_consolidated:19652',
        source: 'ofac_consolidated',
        sourceEntryId: '19652',
        entityType: 'organization',
        primaryName: 'GAZPROM SUBSIDIARY',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
      {
        id: 'ofac_consolidated:17250',
        source: 'ofac_consolidated',
        sourceEntryId: '17250',
        entityType: 'organization',
        primaryName: 'PUBLIC JOINT STOCK COMPANY GAZPROM',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
      ...parseUk(parseXml(ukFixtureXml)),
    ]);
    await seeded.service.replaceDesignationRelationships('ofac_sdn', [
      ...parseOfacRelationships(ofacDoc, 'ofac_sdn'),
      {
        source: 'ofac_sdn',
        relationshipId: '18451',
        fromEntryId: '46973',
        toEntryId: '34741',
        relationType: 'Property in the interest of',
        former: false,
      },
      {
        source: 'ofac_sdn',
        relationshipId: '18452',
        fromEntryId: '46974',
        toEntryId: '34741',
        relationType: 'Property in the interest of',
        former: true,
      },
    ]);
    await seeded.service.replaceDesignationRelationships('ofac_consolidated', [
      {
        source: 'ofac_consolidated',
        relationshipId: '18450',
        fromEntryId: '19652',
        toEntryId: '17250',
        relationType: 'Owned or Controlled By',
        former: false,
      },
    ]);
    await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
  });

  afterEach(async () => {
    await seeded.cleanup();
  });

  it('returns bidirectional OFAC relationships with paging, enrichment, and former indicator on both surfaces', async () => {
    const outgoing = await runToolContract(getDesignationTool, {
      source: 'ofac_sdn',
      entryId: '46972',
    });
    expect(outgoing.isError).toBeFalsy();
    expect(outgoing.structuredContent).toMatchObject({
      source: 'ofac_sdn',
      sourceEntryId: '46972',
      relationships: [
        {
          direction: 'from',
          type: 'Property in the interest of',
          entryId: '34741',
          name: 'JOINT STOCK COMPANY SOVCOMFLOT',
          former: false,
        },
      ],
      relationshipsTotal: 1,
      hasMore: false,
    });
    expect(outgoing.structuredContent).not.toHaveProperty('nextOffset');
    const outText = contentOf(outgoing);
    expect(outText).toContain('## Relationships');
    expect(outText).toContain(
      '- this entry — **Property in the interest of** → JOINT STOCK COMPANY SOVCOMFLOT (entry 34741)',
    );

    // Paging incoming edges on 34741: 3 total (2 current, 1 former).
    const page1 = await runToolContract(getDesignationTool, {
      source: 'ofac_sdn',
      entryId: '34741',
      relationshipsLimit: 2,
      relationshipsOffset: 0,
    });
    expect(page1.structuredContent).toMatchObject({
      relationships: [
        { direction: 'to', entryId: '46972', name: 'NS ANTARCTIC', former: false },
        { direction: 'to', entryId: '46973', name: 'NS BALTIC', former: false },
      ],
      relationshipsTotal: 3,
      hasMore: true,
      nextOffset: 2,
    });

    const page2 = await runToolContract(getDesignationTool, {
      source: 'ofac_sdn',
      entryId: '34741',
      relationshipsLimit: 2,
      relationshipsOffset: 2,
    });
    expect(page2.structuredContent).toMatchObject({
      relationships: [{ direction: 'to', entryId: '46974', name: 'NS CORAL', former: true }],
      relationshipsTotal: 3,
      hasMore: false,
    });
    expect(page2.structuredContent).not.toHaveProperty('nextOffset');
    const page2Text = contentOf(page2);
    expect(page2Text).toContain(
      '- NS CORAL (entry 46974, former) — **Property in the interest of** → this entry',
    );

    // ofac_consolidated works independently with an overlapping relationship ID.
    const cons = await runToolContract(getDesignationTool, {
      source: 'ofac_consolidated',
      entryId: '17250',
    });
    expect(cons.structuredContent).toMatchObject({
      relationships: [
        {
          direction: 'to',
          type: 'Owned or Controlled By',
          entryId: '19652',
          name: 'GAZPROM SUBSIDIARY',
          former: false,
        },
      ],
      relationshipsTotal: 1,
      hasMore: false,
    });
  });

  it('handles OFAC empty relationships, clamped relationshipsLimit, past-the-end offset, and invalid paging args', async () => {
    // OFAC entry with zero relationships
    const empty = await runToolContract(getDesignationTool, {
      source: 'ofac_sdn',
      entryId: 'FX-1001',
    });
    expect(empty.structuredContent).toMatchObject({
      relationships: [],
      relationshipsTotal: 0,
      hasMore: false,
    });
    expect(empty.structuredContent).not.toHaveProperty('nextOffset');
    expect(empty.structuredContent).not.toHaveProperty('notice');
    expect(contentOf(empty)).not.toContain('## Relationships');

    // Clamped limit (>100) + past-the-end offset together
    const clampedAndPastEnd = await runToolContract(getDesignationTool, {
      source: 'ofac_sdn',
      entryId: '34741',
      relationshipsLimit: 150,
      relationshipsOffset: 10,
    });
    expect(clampedAndPastEnd.structuredContent).toMatchObject({
      relationships: [],
      relationshipsTotal: 3,
      hasMore: false,
      notice: expect.stringMatching(
        /Requested limit 150 clamped to 100.*Offset 10 is past the end/,
      ),
    });
    const trailerText = contentOf(clampedAndPastEnd);
    expect(trailerText).toContain('Requested limit 150 clamped to 100');
    expect(trailerText).toContain('Offset 10 is past the end');

    // Invalid paging inputs rejected by schema
    for (const bad of [
      { relationshipsLimit: 0 },
      { relationshipsLimit: -5 },
      { relationshipsLimit: 1.5 },
      { relationshipsOffset: -1 },
      { relationshipsOffset: 2.5 },
    ]) {
      const res = await runToolContract(getDesignationTool, {
        source: 'ofac_sdn',
        entryId: '34741',
        ...bad,
      });
      expect(res.isError, JSON.stringify(bad)).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_arguments' } },
      });
    }
  });

  it('rejects relationshipsLimit > 100 at schema validation when SANCTIONS_NORMALIZE_INPUTS=false', async () => {
    vi.stubEnv('SANCTIONS_NORMALIZE_INPUTS', 'false');
    vi.resetModules();
    try {
      const { getDesignationTool: strictTool } = await import(
        '@/mcp-server/tools/definitions/get-designation.tool.js'
      );
      expect(
        strictTool.input.safeParse({
          source: 'ofac_sdn',
          entryId: '34741',
          relationshipsLimit: 101,
        }).success,
      ).toBe(false);
      expect(
        strictTool.input.safeParse({
          source: 'uk',
          entryId: 'RUS1097',
          relationshipsLimit: 101,
        }).success,
      ).toBe(false);
      expect(
        strictTool.input.safeParse({
          source: 'ofac_sdn',
          entryId: '34741',
          relationshipsLimit: 100,
        }).success,
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('omits relationships and relationship enrichment on non-OFAC sources, and exposes UK details on uk only', async () => {
    const rus1097 = await runToolContract(getDesignationTool, {
      source: 'uk',
      entryId: 'RUS1097',
      relationshipsLimit: 150,
    });
    expect(rus1097.isError).toBeFalsy();
    expect(rus1097.structuredContent).toMatchObject({
      source: 'uk',
      sourceEntryId: 'RUS1097',
      designationDate: '2022-03-24',
      lastUpdated: '2025-04-09',
      subsidiaries: [
        'OOO SCF Arctic; SCF Management Services (Cyprus) Ltd; PAO Novoship; SCF management Services (St. Petersburg) Ltd; Sovcomflot (UK) Ltd; SCF Management Services (St. Petersburg) Ltd  subdivision in Yuzhno-Sakhalinsk;',
        'Sovcomflot (Cyprus) Ltd; SCF Management Services (Novorossiysk) Ltd; SCF GEO',
      ],
      statementOfReasons: expect.stringContaining('SOVCOMFLOT is or has been involved'),
    });
    for (const omitted of [
      'parentCompanies',
      'relationships',
      'relationshipsTotal',
      'hasMore',
      'nextOffset',
      'notice',
    ]) {
      expect(rus1097.structuredContent, omitted).not.toHaveProperty(omitted);
    }
    const rusText = contentOf(rus1097);
    expect(rusText).toContain('**Last updated:** 2025-04-09');
    expect(rusText).toContain('## Subsidiaries');
    expect(rusText).toContain('## Statement of reasons');
    expect(rusText).not.toContain('## Parent companies');
    expect(rusText).not.toContain('## Relationships');

    const caf0020 = await runToolContract(getDesignationTool, {
      source: 'uk',
      entryId: 'CAF0020',
    });
    expect(caf0020.structuredContent).toMatchObject({
      lastUpdated: '2025-04-09',
      parentCompanies: ['M-Finans'],
      subsidiaries: ['Sewa Security Services'],
      statementOfReasons: expect.stringContaining('Lobaye Invest Sarlu (LOBAYE)'),
    });
    const cafText = contentOf(caf0020);
    expect(cafText).toContain('## Parent companies');
    expect(cafText).toContain('- M-Finans');
    expect(cafText).toContain('## Subsidiaries');
    expect(cafText).toContain('- Sewa Security Services');

    const irq0097 = await runToolContract(getDesignationTool, { source: 'uk', entryId: 'IRQ0097' });
    expect(irq0097.structuredContent).toMatchObject({ lastUpdated: '2021-12-18' });
    expect(irq0097.structuredContent).not.toHaveProperty('statementOfReasons');
    expect(irq0097.structuredContent).not.toHaveProperty('subsidiaries');
    expect(irq0097.structuredContent).not.toHaveProperty('parentCompanies');

    const rus1708 = await runToolContract(getDesignationTool, { source: 'uk', entryId: 'RUS1708' });
    expect(rus1708.structuredContent).not.toHaveProperty('parentCompanies');

    // Non-UK lists omit all four UK fields; EU and UN omit relationships too.
    for (const [source, entryId] of [
      ['eu', 'FX-3003'],
      ['un', 'FX-6006'],
    ] as const) {
      const res = await runToolContract(getDesignationTool, { source, entryId });
      for (const field of [
        'lastUpdated',
        'statementOfReasons',
        'subsidiaries',
        'parentCompanies',
        'relationships',
        'relationshipsTotal',
        'hasMore',
        'nextOffset',
      ]) {
        expect(res.structuredContent, `${source}:${field}`).not.toHaveProperty(field);
      }
    }
    const ofac = await runToolContract(getDesignationTool, {
      source: 'ofac_sdn',
      entryId: '46972',
    });
    for (const ukField of [
      'lastUpdated',
      'statementOfReasons',
      'subsidiaries',
      'parentCompanies',
    ]) {
      expect(ofac.structuredContent, `ofac:${ukField}`).not.toHaveProperty(ukField);
    }
  });
});

describe('screen_name — space-collapsed strict matches on both surfaces (issue #182)', () => {
  let seeded: SeededService;
  beforeEach(async () => {
    seeded = await seededGlobalService();
    await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
    await seeded.service.ingestDesignations([
      {
        id: 'ca_terror:694393',
        source: 'ca_terror',
        sourceEntryId: '694393',
        entityType: 'unknown',
        primaryName: 'Hizballah',
        payload: {
          aliases: [
            {
              name: 'Ansar al-Allah (Followers of God/Partisans of God/God’s Helpers)',
              nameType: 'aka',
            },
          ],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
      {
        id: 'ca_terror:1497778',
        source: 'ca_terror',
        sourceEntryId: '1497778',
        entityType: 'unknown',
        primaryName: 'Ansarallah',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
    ]);
    await storeRemovals(seeded.service, 950, '2025-05-01', [
      removedEntity({ id: '48244', name: 'MOSHES FARM', type: 'Entity' }),
    ]);
  });
  afterEach(async () => {
    await seeded.cleanup();
  });

  it('returns spacing-only variants as strong on settled lists and in ofacRemovals on both surfaces, with paging', async () => {
    const res = await runToolContract(screenNameTool, {
      name: 'Ansar Allah',
      sources: ['ca_terror'],
    });
    expect(res.isError).toBeFalsy();
    const structured = res.structuredContent as {
      fuzzySources?: string[];
      hits: { matchType: string; matchedName: string; sourceEntryId: string }[];
      totalAvailable: number;
    };
    expect(structured.totalAvailable).toBe(2);
    expect(structured.fuzzySources).toBeUndefined();
    expect(structured.hits).toMatchObject([
      { sourceEntryId: '694393', matchType: 'strong' },
      { sourceEntryId: '1497778', matchedName: 'Ansarallah', matchType: 'strong' },
    ]);
    const text = contentOf(res);
    expect(text).toContain('### Ansarallah — strong');
    expect(text).toContain('**Matched on:** "Ansarallah" (primary)');

    // Cap & offset boundaries over compact hits.
    const capped = await runToolContract(screenNameTool, {
      name: 'Ansar Allah',
      sources: ['ca_terror'],
      limit: 1,
    });
    expect(capped.structuredContent).toMatchObject({
      hasMore: true,
      nextOffset: 1,
      totalAvailable: 2,
      hits: [{ sourceEntryId: '694393', matchType: 'strong' }],
    });
    const page2 = await runToolContract(screenNameTool, {
      name: 'Ansar Allah',
      sources: ['ca_terror'],
      limit: 1,
      offset: 1,
    });
    expect(page2.structuredContent).toMatchObject({
      hasMore: false,
      totalAvailable: 2,
      hits: [{ sourceEntryId: '1497778', matchedName: 'Ansarallah', matchType: 'strong' }],
    });
    const pastEnd = await runToolContract(screenNameTool, {
      name: 'Ansar Allah',
      sources: ['ca_terror'],
      offset: 10,
    });
    expect(pastEnd.structuredContent).toMatchObject({
      hits: [],
      hasMore: false,
      totalAvailable: 2,
    });
    expect(contentOf(pastEnd)).toContain('No potential matches found');

    // Space-collapsed OFAC removal surfaces as strong on both structuredContent and content[].
    const removal = await runToolContract(screenNameTool, {
      name: "Moshe's Farm",
      sources: ['ofac_sdn'],
    });
    expect(removal.isError).toBeFalsy();
    expect(removal.structuredContent).toMatchObject({
      ofacRemovalsTotal: 1,
      ofacRemovals: [
        {
          sourceEntryId: '48244',
          primaryName: 'MOSHES FARM',
          matchedName: 'MOSHES FARM',
          matchType: 'strong',
        },
      ],
    });
    const removalText = contentOf(removal);
    expect(removalText).toContain('### MOSHES FARM — strong · removed 2025-05-01');
    expect(removalText).toContain('**Matched on:** "MOSHES FARM" (primary)');

    // Later page omits ofacRemovals.
    const removalPage2 = await runToolContract(screenNameTool, {
      name: "Moshe's Farm",
      sources: ['ofac_sdn'],
      offset: 1,
    });
    expect(removalPage2.structuredContent).not.toHaveProperty('ofacRemovals');
  });
});

/** Join all text blocks from a `runToolContract` result for content[] assertions. */
function contentOf(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

/** Render a tool's format() output to a single string for content[] assertions. */
function renderFormat<T>(
  tool: { format?: (result: T) => Array<{ type: string; text?: string }> },
  result: T,
): string {
  if (!tool.format) return '';
  return tool
    .format(result)
    .map((c) => c.text ?? '')
    .join('\n');
}
