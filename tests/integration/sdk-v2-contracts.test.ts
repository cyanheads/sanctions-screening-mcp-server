/**
 * @fileoverview SDK v2 wire-contract coverage for the whole screening surface:
 * every tool driven through its public contract boundary (input parse → handler
 * → output parse → format → enrichment → error envelope), the strict root-input
 * rejection that now names an undeclared argument instead of stripping it, the
 * advertised 2020-12 input schemas, the resource cache hints, and a failed
 * `resources/read` carrying its declared recovery to the client.
 * @module tests/integration/sdk-v2-contracts.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { type ErrorContract, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { toolContractSuite } from '@cyanheads/mcp-ts-core/testing/vitest';
import { createWorkerHandler } from '@cyanheads/mcp-ts-core/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  allResourceDefinitions,
  designationResource,
  entityResource,
} from '@/mcp-server/resources/definitions/index.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import { listSourcesTool } from '@/mcp-server/tools/definitions/list-sources.tool.js';
import { resolveEntityTool } from '@/mcp-server/tools/definitions/resolve-entity.tool.js';
import { screenIdentifierTool } from '@/mcp-server/tools/definitions/screen-identifier.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import { type SeededService, seededGlobalService } from '../services/_helpers.js';

/** The subsidiary in the GLEIF fixture — also published on the OFAC consolidated list. */
const SUBSIDIARY_LEI = '5493001KJTIIGC8Y1R12';
/** Its ultimate parent, carrying no watchlist entry of its own. */
const PARENT_LEI = '529900T8BM49AURSDO55';
/** Well-formed, valid check digits, and absent from the mirror. */
const UNKNOWN_LEI = '529900UNKNOWNLEI0009';
/** Well-formed, absent from the mirror, and failing its check digits — a typo of Apple Inc.'s LEI. */
const MISTYPED_LEI = 'HWUPKR0MPOU8FGXBT395';

let seeded: SeededService | undefined;

beforeAll(async () => {
  seeded = await seededGlobalService();
});

afterAll(async () => {
  await seeded?.cleanup();
});

/** Minimal schema-valid input per tool, for the strict-root-input sweep. */
const MINIMAL_INPUTS: Record<string, Record<string, unknown>> = {
  sanctions_screen_name: { name: 'Ivan Testovich Volkov' },
  sanctions_screen_identifier: { value: 'X1234567' },
  sanctions_get_designation: { source: 'ofac_sdn', entryId: 'FX-1001' },
  sanctions_list_designations: {},
  sanctions_list_sources: {},
  sanctions_resolve_entity: { name: 'Fictional Trading Company LLC' },
  sanctions_get_entity: { lei: SUBSIDIARY_LEI },
  sanctions_trace_ownership: { lei: SUBSIDIARY_LEI },
};

/** Concatenate a result's `content[]` text blocks — the non-structured surface. */
const renderContent = (blocks: readonly { type: string; text?: string }[]): string =>
  blocks.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

toolContractSuite(screenNameTool, {
  success: [
    {
      name: 'returns a scored hit carrying the decision-support caveat on both surfaces',
      input: { name: 'Ivan Testovich Volkov' },
      assert: (result) => {
        const structured = result.structuredContent as {
          caveat: string;
          hits: { primaryName: string; source: string }[];
        };
        expect(structured.hits[0]).toMatchObject({
          primaryName: 'Ivan Testovich Volkov',
          source: 'ofac_sdn',
        });
        expect(structured.caveat).toContain('not a compliance determination');
        expect(renderContent(result.content)).toContain('Ivan Testovich Volkov');
      },
    },
    {
      name: 'returns an empty page past the end without calling it a clearance',
      input: { name: 'Ivan Testovich Volkov', offset: 500 },
      assert: (result) => {
        const structured = result.structuredContent as { hits: unknown[] };
        expect(structured.hits).toEqual([]);
        expect(renderContent(result.content)).toContain('past the end');
      },
    },
    {
      name: 'returns no potential match for an unlisted name and says so is not a clearance',
      input: { name: 'Zzzz Nonexistent Counterparty' },
      assert: (result) => {
        expect((result.structuredContent as { hits: unknown[] }).hits).toEqual([]);
        expect(renderContent(result.content)).toContain('NOT a clearance');
      },
    },
  ],
});

toolContractSuite(getDesignationTool, {
  success: [
    {
      name: 'returns the full designation record for a known source + entry ID',
      input: { source: 'ofac_sdn', entryId: 'FX-1001' },
    },
    {
      name: 'resolves the published reference number, any case, and returns it with the entry ID',
      input: { source: 'eu', entryId: 'eu.3003.30' },
      assert: (result) => {
        expect(result.structuredContent).toMatchObject({
          sourceEntryId: 'FX-3003',
          referenceNumber: 'EU.3003.30',
        });
        expect(renderContent(result.content)).toContain('**Reference:** EU.3003.30');
      },
    },
  ],
  errors: [
    {
      name: 'returns the not-found envelope for an unknown entry ID',
      input: { source: 'ofac_sdn', entryId: 'NO-SUCH-ENTRY' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'designation_not_found',
    },
  ],
});

toolContractSuite(screenIdentifierTool, {
  success: [
    {
      name: 'returns the designation publishing a passport number, carrying the caveat on both surfaces',
      input: { value: 'x 123-4567', type: 'passport' },
      assert: (result) => {
        const structured = result.structuredContent as {
          caveat: string;
          hits: { matchedIdentifiers: { value: string }[]; sourceEntryId: string }[];
        };
        expect(structured.hits).toHaveLength(1);
        expect(structured.hits[0]).toMatchObject({
          sourceEntryId: 'FX-1001',
          matchedIdentifiers: [{ type: 'Passport', value: 'X1234567', country: 'Testland' }],
        });
        expect(structured.caveat).toContain('not a compliance determination');
        expect(renderContent(result.content)).toContain('**Passport:** X1234567 (Testland)');
      },
    },
    {
      name: 'matches a branch BIC11 to the institution BIC8 it belongs to',
      input: { value: 'FTCOTL2XXXX', type: 'swift_bic' },
      assert: (result) => {
        const structured = result.structuredContent as { hits: { sourceEntryId: string }[] };
        expect(structured.hits.map((hit) => hit.sourceEntryId)).toEqual(['FX-2002']);
      },
    },
    {
      name: 'returns no designation for an unpublished identifier and says so is not a clearance',
      input: { value: 'ZZ-0000000' },
      assert: (result) => {
        expect((result.structuredContent as { hits: unknown[] }).hits).toEqual([]);
        expect(renderContent(result.content)).toContain('NOT a clearance');
      },
    },
  ],
  errors: [
    {
      name: 'rejects a value that is only separators',
      input: { value: '---' },
      code: JsonRpcErrorCode.InvalidParams,
      reason: 'identifier_not_searchable',
    },
  ],
});

toolContractSuite(listDesignationsTool, {
  success: [
    {
      name: 'lists designations filtered by source, program, and identifierType with caveat on both surfaces',
      input: {
        sources: ['ofac_sdn'],
        program: 'TEST-PROGRAM',
        identifierType: 'digital_currency_address',
      },
      assert: (result) => {
        const structured = result.structuredContent as {
          caveat: string;
          designations: { matchingIdentifierCount?: number; sourceEntryId: string }[];
          totalAvailable: number;
        };
        expect(structured.totalAvailable).toBe(1);
        expect(structured.designations[0]).toMatchObject({
          sourceEntryId: 'FX-1001',
          matchingIdentifierCount: 2,
        });
        expect(structured.caveat).toContain('not a compliance determination');
        expect(renderContent(result.content)).toContain('**Matching identifiers:** 2');
      },
    },
    {
      name: 'filters by published address and returns matchingAddresses on both surfaces',
      input: { address: '1 Test St' },
      assert: (result) => {
        const structured = result.structuredContent as {
          designations: {
            matchingAddresses?: { country?: string; full: string }[];
            sourceEntryId: string;
          }[];
          totalAvailable: number;
        };
        expect(structured.totalAvailable).toBe(1);
        expect(structured.designations[0]).toMatchObject({
          sourceEntryId: 'FX-1001',
          matchingAddresses: [{ full: '1 Test Street, Testograd, Testland', country: 'Testland' }],
        });
        expect(renderContent(result.content)).toContain('**Matching addresses:**');
        expect(renderContent(result.content)).toContain('- 1 Test Street, Testograd, Testland');
      },
    },
    {
      name: 'returns an empty page past the end without calling it a clearance',
      input: { sources: ['ofac_sdn'], offset: 500 },
      assert: (result) => {
        expect((result.structuredContent as { designations: unknown[] }).designations).toEqual([]);
        expect(renderContent(result.content)).toContain('past the end');
      },
    },
    {
      name: 'returns no designation for an unmatched program and says so is not a clearance',
      input: { program: 'NO-SUCH-PROGRAM' },
      assert: (result) => {
        expect((result.structuredContent as { designations: unknown[] }).designations).toEqual([]);
        expect(renderContent(result.content)).toContain('NOT a clearance');
      },
    },
  ],
  errors: [
    {
      name: 'rejects a whitespace-only program filter',
      input: { program: '   ' },
      code: JsonRpcErrorCode.InvalidParams,
      reason: 'program_not_searchable',
    },
    {
      name: 'rejects a whitespace-only address filter',
      input: { address: '   ' },
      code: JsonRpcErrorCode.InvalidParams,
      reason: 'address_not_searchable',
    },
  ],
});

toolContractSuite(listSourcesTool, {
  success: [{ name: 'reports every loaded source with its provenance', input: {} }],
});

toolContractSuite(resolveEntityTool, {
  success: [
    {
      name: 'ranks LEI candidates for a known legal name',
      input: { name: 'Fictional Trading Company LLC' },
      assert: (result) => {
        const structured = result.structuredContent as { matches: { lei: string }[] };
        expect(structured.matches[0]?.lei).toBe(SUBSIDIARY_LEI);
      },
    },
    {
      name: 'returns no candidate for an unresolvable name',
      input: { name: 'Zzzz Nonexistent Holdings' },
      assert: (result) => {
        expect((result.structuredContent as { matches: unknown[] }).matches).toEqual([]);
      },
    },
  ],
});

toolContractSuite(getEntityTool, {
  success: [
    {
      name: 'returns the GLEIF record plus its sanctions cross-reference',
      input: { lei: SUBSIDIARY_LEI },
      assert: (result) => {
        const structured = result.structuredContent as {
          sanctionsHits: { matchedOn: { input: string; value: string }[] }[];
          sanctionsScreen: { screenedInputs: { input: string; value: string }[] };
        };
        // Every hit names what produced it; the screen names what ran beyond
        // the always-screened legal name and LEI.
        expect(structured.sanctionsHits[0]?.matchedOn).toContainEqual({
          input: 'legal_name',
          value: 'Fictional Trading Company LLC',
        });
        expect(structured.sanctionsScreen.screenedInputs.map((input) => input.input)).toEqual([
          'other_name',
          'registration_number',
        ]);
        expect(renderContent(result.content)).toContain(
          `Screened: legal_name "Fictional Trading Company LLC"; lei ${SUBSIDIARY_LEI}`,
        );
      },
    },
  ],
  errors: [
    {
      name: 'returns the not-found envelope for a well-formed but absent LEI',
      input: { lei: UNKNOWN_LEI },
      code: JsonRpcErrorCode.NotFound,
      reason: 'lei_not_found',
    },
    {
      name: 'returns the checksum envelope for an absent LEI whose check digits fail',
      input: { lei: MISTYPED_LEI },
      code: JsonRpcErrorCode.InvalidParams,
      reason: 'invalid_lei_checksum',
    },
  ],
});

toolContractSuite(traceOwnershipTool, {
  success: [
    {
      name: 'walks past the root and screens every node when asked',
      input: { lei: SUBSIDIARY_LEI, direction: 'both', depth: 3, screenNodes: true },
      assert: (result) => {
        const structured = result.structuredContent as {
          edges: { childLei: string; parentLei: string }[];
          nodes: {
            depth: number;
            lei: string;
            sanctionsHits?: { primaryName: string }[];
          }[];
        };
        // The traversal must reach the parent, not stop at the root.
        expect(structured.nodes.map((node) => node.lei).sort()).toEqual(
          [SUBSIDIARY_LEI, PARENT_LEI].sort(),
        );
        expect(structured.nodes.find((node) => node.lei === PARENT_LEI)?.depth).toBe(1);
        expect(structured.edges).toContainEqual(
          expect.objectContaining({ childLei: SUBSIDIARY_LEI, parentLei: PARENT_LEI }),
        );
        // Per-node screening ran on the whole graph: the subsidiary is listed,
        // the parent is not, and neither absence is rendered as a clearance.
        const root = structured.nodes.find((node) => node.lei === SUBSIDIARY_LEI);
        expect(root?.sanctionsHits?.[0]?.primaryName).toBe('Fictional Trading Company LLC');
        expect(structured.nodes.find((node) => node.lei === PARENT_LEI)?.sanctionsHits).toEqual([]);
        expect(renderContent(result.content)).toContain('not a compliance determination');
      },
    },
    {
      name: 'stops at the root when depth 1 is requested in one direction only',
      input: { lei: PARENT_LEI, direction: 'parents', depth: 1 },
      assert: (result) => {
        const structured = result.structuredContent as { edges: unknown[]; nodes: unknown[] };
        expect(structured.nodes).toHaveLength(1);
        expect(structured.edges).toEqual([]);
        // A trace over every link type carries no key that earlier schemas would refuse.
        expect(structured).not.toHaveProperty('includeFundLinks');
      },
    },
    {
      name: 'says on both surfaces that fund links were left out, keeping the consolidation link',
      input: { lei: SUBSIDIARY_LEI, direction: 'parents', includeFundLinks: false },
      assert: (result) => {
        const structured = result.structuredContent as { edges: unknown[] };
        expect(structured).toMatchObject({ includeFundLinks: false, complete: true });
        expect(structured.edges).toHaveLength(1);
        expect(renderContent(result.content)).toContain('includeFundLinks: false');
        expect(renderContent(result.content)).toContain('fund links aside, no link was left out');
      },
    },
  ],
  errors: [
    {
      name: 'returns the not-found envelope for an absent root LEI',
      input: { lei: UNKNOWN_LEI },
      code: JsonRpcErrorCode.NotFound,
      reason: 'lei_not_found',
    },
    {
      name: 'returns the checksum envelope for an absent root LEI whose check digits fail',
      input: { lei: MISTYPED_LEI },
      code: JsonRpcErrorCode.InvalidParams,
      reason: 'invalid_lei_checksum',
    },
  ],
});

describe('strict root inputs', () => {
  for (const definition of allToolDefinitions) {
    it(`${definition.name} rejects an undeclared argument by name`, async () => {
      const result = await runToolContract(definition, {
        ...MINIMAL_INPUTS[definition.name],
        // Undeclared on every tool, and no case-fold of it names a declared
        // key — so nothing rewrites it and the strict root rejects it.
        match_threshold: 0.9,
      } as never);

      expect(result.isError).toBe(true);
      const envelope = result.structuredContent as { error: { code: number; message: string } };
      expect(envelope.error.code).toBe(JsonRpcErrorCode.InvalidParams);
      // Named, not silently stripped — the caller can see which key was wrong.
      expect(envelope.error.message).toContain('match_threshold');
    });
  }

  it('still accepts every declared argument on the tool that owns the rejected name', async () => {
    const result = await runToolContract(screenNameTool, {
      name: 'Ivan Testovich Volkov',
      matchMode: 'fuzzy',
      minScore: 0.9,
    });
    expect(result.isError).toBeFalsy();
  });

  it('accepts a snake_case spelling of a declared argument', async () => {
    // The shape a caller lands on from a snake_case reading of the surface.
    // A one-to-one case fold is rewritten to the declared key rather than
    // rejected, so the same call that used to fail now screens.
    const result = await runToolContract(screenNameTool, {
      name: 'Ivan Testovich Volkov',
      match_mode: 'fuzzy',
      min_score: 0.9,
    } as never);

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { hits: unknown[] }).hits.length).toBeGreaterThan(0);
  });
});

describe('advertised tool schemas', () => {
  it('closes every root input and reserves `error` for the failure envelope', () => {
    for (const definition of allToolDefinitions) {
      const inputSchema = z.toJSONSchema(definition.input) as Record<string, unknown>;
      expect(inputSchema).toMatchObject({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        additionalProperties: false,
        type: 'object',
      });
      expect(definition.output.shape).not.toHaveProperty('error');
      expect(definition.enrichment ?? {}).not.toHaveProperty('error');
    }
  });
});

describe('resource cache hints', () => {
  const hintFor = (uriTemplate: string) =>
    allResourceDefinitions.find((definition) => definition.uriTemplate.toString() === uriTemplate)
      ?.cacheHint;

  it('lets a client hold a designation and an entity record for an hour, privately', () => {
    expect(hintFor('sanctions://designation/{source}/{entryId}')).toEqual({
      ttlMs: 3_600_000,
      cacheScope: 'private',
    });
    expect(hintFor('sanctions://entity/{lei}')).toEqual({
      ttlMs: 3_600_000,
      cacheScope: 'private',
    });
  });

  it('never lets the freshness resource be cached', () => {
    // Mirror readiness and the as-of timestamps ARE this resource's payload.
    expect(hintFor('sanctions://sources')).toEqual({ ttlMs: 0 });
  });
});

describe('resource recovery on the wire', () => {
  /*
   * The framework's HTTP app, in process: `createWorkerHandler` composes the
   * same `createHttpApp` the HTTP transport serves, so a `resources/read` posted
   * to its `fetch` runs the SDK's dispatch, the framework's resource handler
   * factory — where a declared reason's recovery is filled in — and the JSON-RPC
   * serialization a client receives, without binding a port. Calling a
   * definition's `handler` directly skips all three.
   */
  const app = createWorkerHandler({
    name: 'sanctions-screening-mcp-server',
    title: 'sanctions-screening-mcp-server',
    sessionMode: 'stateless',
    resources: allResourceDefinitions,
  });
  /** Process env the handler writes on its first request. */
  const written = ['IS_SERVERLESS', 'MCP_LOG_LEVEL', 'MCP_TRANSPORT_TYPE'] as const;
  const before = Object.fromEntries(written.map((key) => [key, process.env[key]]));

  afterAll(() => {
    for (const key of written) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });

  /** The JSON-RPC message a client receives for `resources/read` of `uri`. */
  async function readOverWire(
    uri: string,
  ): Promise<{ error?: { code: number; data?: unknown; message: string } }> {
    const response = await app.fetch(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } }),
      }),
      { LOG_LEVEL: 'emerg' },
      { waitUntil: () => {}, passThroughOnException: () => {} },
    );
    expect(response.status).toBe(200);
    // The answer arrives as one server-sent event.
    const event = (await response.text()).split('\n').find((line) => line.startsWith('data: '));
    return JSON.parse(event?.slice('data: '.length) ?? 'null');
  }

  const declaredRecovery = (errors: readonly ErrorContract[] | undefined, reason: string) =>
    errors?.find((entry) => entry.reason === reason)?.recovery;

  it.each([
    {
      uri: `sanctions://entity/${MISTYPED_LEI}`,
      errors: entityResource.errors,
      reason: 'invalid_lei_checksum',
      code: JsonRpcErrorCode.InvalidParams,
      named: MISTYPED_LEI,
    },
    {
      uri: 'sanctions://designation/ofac_sdn/NO-SUCH-ENTRY',
      errors: designationResource.errors,
      reason: 'designation_not_found',
      code: JsonRpcErrorCode.NotFound,
      named: 'NO-SUCH-ENTRY',
    },
  ])(
    'delivers the declared $reason recovery for $uri',
    async ({ uri, errors, reason, code, named }) => {
      const recovery = declaredRecovery(errors, reason);
      expect(recovery).toEqual(expect.any(String));

      const { error } = await readOverWire(uri);
      expect(error).toMatchObject({
        code,
        message: expect.stringContaining(named),
        data: { reason, recovery: { hint: recovery }, requestId: expect.any(String) },
      });
    },
  );

  it('delivers the removal of an entry OFAC has removed, and the list that holds one asked for elsewhere (#143)', async () => {
    const changeFileUrl = 'https://sanctionslistservice.ofac.treas.gov/changes/2';
    const { error: removed } = await readOverWire('sanctions://designation/ofac_sdn/FX-1101');
    expect(removed).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('OFAC removed entry FX-1101 (Delisted Mixer Protocol, '),
      data: {
        reason: 'designation_not_found',
        recovery: { hint: expect.stringContaining(changeFileUrl) },
        removal: { sourceEntryId: 'FX-1101', removalDate: '2023-03-21', changeFileUrl },
      },
    });

    const { error: moved } = await readOverWire(
      'sanctions://designation/ofac_consolidated/FX-1001',
    );
    expect(moved).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('Entry FX-1001 is on ofac_sdn, not on ofac_consolidated.'),
      data: {
        reason: 'designation_not_found',
        recovery: { hint: 'Call again with source ofac_sdn.' },
      },
    });
  });
});
