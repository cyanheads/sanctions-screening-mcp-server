/**
 * @fileoverview Input normalization through the MCP tool and resource contracts.
 * @module tests/integration/input-normalization.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { entityResource } from '@/mcp-server/resources/definitions/entity.resource.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import { resolveEntityTool } from '@/mcp-server/tools/definitions/resolve-entity.tool.js';
import { screenIdentifierTool } from '@/mcp-server/tools/definitions/screen-identifier.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import { type SeededService, seededGlobalService } from '../services/_helpers.js';

const ROOT = '5493001KJTIIGC8Y1R12';
const MIXED = '5493001kjtiigc8Y1r12';
const TracePage = z.object({ nextCursor: z.string(), nodes: z.array(z.unknown()) });
let seeded: SeededService;

beforeEach(async () => {
  seeded = await seededGlobalService();
});
afterEach(async () => {
  await seeded.cleanup();
});

it('keeps the canonical entity and ownership root for uppercase input', async () => {
  const entity = await runToolContract(getEntityTool, { lei: ROOT });
  expect(entity.structuredContent).toMatchObject({ lei: ROOT });
  const trace = await runToolContract(traceOwnershipTool, { lei: ROOT, limit: 1 });
  expect(trace.structuredContent).toMatchObject({ rootLei: ROOT, nextCursor: expect.any(String) });
});

it('looks up the canonical LEI on the tool and resource', async () => {
  const entity = await runToolContract(getEntityTool, { lei: MIXED });
  expect(entity.structuredContent).toMatchObject({ lei: ROOT });
  expect(entity.content).toEqual(
    expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(ROOT) })]),
  );
  const params = entityResource.params?.parse({ lei: MIXED });
  if (!params) throw new Error('Expected resource params');
  const ctx = createMockContext({ errors: entityResource.errors });
  await expect(entityResource.handler(params, ctx)).resolves.toMatchObject({ lei: ROOT });
});

it.each([
  [MIXED, ROOT],
  [ROOT, MIXED],
])('continues an ownership cursor from %s with %s', async (firstLei, nextLei) => {
  const first = await runToolContract(traceOwnershipTool, { lei: firstLei, limit: 1 });
  expect(first.structuredContent).toMatchObject({ rootLei: ROOT, nextCursor: expect.any(String) });
  const firstPage = TracePage.parse(first.structuredContent);
  const next = await runToolContract(traceOwnershipTool, {
    lei: nextLei,
    limit: 1,
    cursor: firstPage.nextCursor,
  });
  expect(next.structuredContent).toMatchObject({ rootLei: ROOT, nextCursor: expect.any(String) });
  expect(TracePage.parse(next.structuredContent).nodes).not.toEqual(firstPage.nodes);
});

it.each([
  [screenNameTool, 101, 100],
  [resolveEntityTool, 51, 50],
] as const)(
  'clamps an oversized name limit and keeps the empty-result notice',
  async (tool, requested, effective) => {
    const result = await runToolContract(tool, { name: 'ZZZQXZVQQ', limit: requested });
    expect(result.structuredContent).toMatchObject({
      totalAvailable: 0,
      hasMore: false,
      notice: expect.stringContaining(`Requested limit ${requested} clamped to ${effective}`),
    });
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringMatching(/No (potential match|LEI candidate)/),
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining(`Requested limit ${requested} clamped to ${effective}`),
        }),
      ]),
    );
  },
);

it('uses the effective limits to page name and LEI results', async () => {
  const name = 'Xerqom Paging Works';
  await seeded.service.ingestDesignations(
    Array.from(
      { length: 102 },
      (_, index): NormalizedDesignation => ({
        id: `un:PAGE-${index}`,
        source: 'un',
        sourceEntryId: `PAGE-${index}`,
        entityType: 'organization',
        primaryName: name,
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      }),
    ),
  );
  await seeded.service.ingestLeiEntities(
    Array.from({ length: 52 }, (_, index) => ({
      lei: `XERQOMPAGINGWORK${String(index).padStart(4, '0')}`,
      legalName: name,
      otherNames: [],
      status: 'ISSUED',
    })),
  );
  for (const [tool, filters, cap] of [
    [screenNameTool, { sources: ['un'] }, 100],
    [resolveEntityTool, {}, 50],
  ] as const) {
    const first = await runToolContract(tool, { name, ...filters, limit: cap + 10 });
    expect(first.structuredContent).toMatchObject({
      totalCount: cap,
      hasMore: true,
      nextOffset: cap,
    });
    const second = await runToolContract(tool, { name, ...filters, limit: 2, offset: cap });
    expect(second.structuredContent).toMatchObject({ totalCount: 2, hasMore: false });
    const pastEnd = await runToolContract(tool, {
      name,
      ...filters,
      limit: cap + 10,
      offset: cap + 3,
    });
    expect(pastEnd.structuredContent).toMatchObject({
      totalCount: 0,
      hasMore: false,
      notice: expect.stringMatching(/clamped.*past the end/),
    });
  }

  // `sanctions_list_designations` shares the same limit-clamping contract (cap 100).
  const listFirst = await runToolContract(listDesignationsTool, {
    sources: ['un'],
    limit: 110,
  });
  expect(listFirst.structuredContent).toMatchObject({
    totalCount: 100,
    hasMore: true,
    nextOffset: 100,
    notice: expect.stringContaining('Requested limit 110 clamped to 100 records.'),
  });
  const listPastEnd = await runToolContract(listDesignationsTool, {
    sources: ['un'],
    limit: 110,
    offset: 200,
  });
  expect(listPastEnd.structuredContent).toMatchObject({
    totalCount: 0,
    hasMore: false,
    notice: expect.stringMatching(/clamped.*past the end/),
  });
  const listEmpty = await runToolContract(listDesignationsTool, {
    program: 'ZZZ-NONEXISTENT-PROGRAM',
    limit: 110,
  });
  expect(listEmpty.structuredContent).toMatchObject({
    totalAvailable: 0,
    hasMore: false,
    notice: expect.stringMatching(/Requested limit 110 clamped to 100.*NOT a clearance/),
  });
});

it('rejects malformed LEIs and non-positive, fractional, or string limits', async () => {
  for (const tool of [getEntityTool, traceOwnershipTool]) {
    const result = await runToolContract(tool, { lei: `${MIXED.slice(0, -1)}z` });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_arguments' } },
    });
  }
  expect(entityResource.params?.safeParse({ lei: `${MIXED}a` }).success).toBe(false);
  for (const tool of [screenNameTool, resolveEntityTool]) {
    for (const limit of [0, -1, 1.25]) {
      const result = await runToolContract(tool, { name: 'Xerqom Paging Works', limit });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_arguments' } },
      });
    }
    expect(tool.input.safeParse({ name: 'Xerqom Paging Works', limit: '100' }).success).toBe(false);
  }
  for (const limit of [0, -1, 1.25]) {
    const result = await runToolContract(listDesignationsTool, { limit });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_arguments' } },
    });
  }
  expect(listDesignationsTool.input.safeParse({ limit: '100' }).success).toBe(false);
});

describe('matchMode and mode input alias (issue #104)', () => {
  const TOOL_CASES = [
    ['sanctions_screen_name', screenNameTool, 'Ivan Testovich Volkov', 101],
    ['sanctions_resolve_entity', resolveEntityTool, 'Fictional Trading Company LLC', 51],
  ] as const;

  it.each(TOOL_CASES)(
    'preserves canonical matchMode (strict, fuzzy, omitted) and advertised inputSchema on %s (characterization)',
    async (_label, tool, name) => {
      const schema = z.toJSONSchema(tool.input) as { properties?: Record<string, unknown> };
      expect(schema.properties).toHaveProperty('matchMode');
      expect(schema.properties).not.toHaveProperty('mode');

      const omitted = await runToolContract(tool, { name });
      const strict = await runToolContract(tool, { name, matchMode: 'strict' });
      const fuzzy = await runToolContract(tool, { name, matchMode: 'fuzzy' });

      expect(omitted.isError).toBeFalsy();
      expect(strict.isError).toBeFalsy();
      expect(fuzzy.isError).toBeFalsy();
      expect(omitted.structuredContent).toEqual(strict.structuredContent);
      expect(omitted.content).toEqual(strict.content);
      expect(strict.structuredContent).toMatchObject({ matchModeUsed: 'strict' });
      expect(fuzzy.structuredContent).toMatchObject({ matchModeUsed: 'fuzzy' });
    },
  );

  it.each(TOOL_CASES)(
    'resolves mode identically to matchMode on both surfaces for %s',
    async (_label, tool, name) => {
      for (const value of ['strict', 'fuzzy'] as const) {
        const canonical = await runToolContract(tool, { name, matchMode: value });
        const aliased = await runToolContract(tool, { name, mode: value } as never);
        expect(aliased.isError).toBeFalsy();
        expect(aliased.structuredContent).toEqual(canonical.structuredContent);
        expect(aliased.content).toEqual(canonical.content);
      }
      // Boundary: empty result and offset past end via alias match canonical behavior.
      const emptyCanonical = await runToolContract(tool, { name: 'ZZZQXZVQQ', matchMode: 'fuzzy' });
      const emptyAliased = await runToolContract(tool, {
        name: 'ZZZQXZVQQ',
        mode: 'fuzzy',
      } as never);
      expect(emptyAliased.structuredContent).toEqual(emptyCanonical.structuredContent);
      expect(emptyAliased.content).toEqual(emptyCanonical.content);

      const pastCanonical = await runToolContract(tool, { name, matchMode: 'fuzzy', offset: 99 });
      const pastAliased = await runToolContract(tool, { name, mode: 'fuzzy', offset: 99 } as never);
      expect(pastAliased.structuredContent).toEqual(pastCanonical.structuredContent);
      expect(pastAliased.content).toEqual(pastCanonical.content);
    },
  );

  it.each(TOOL_CASES)(
    'rejects invalid mode value through matchMode enum validation on %s',
    async (_label, tool, name) => {
      const result = await runToolContract(tool, { name, mode: 'auto' } as never);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'invalid_arguments',
            input: { aliased: [{ alias: 'mode', target: 'matchMode' }] },
            recovery: {
              hint: expect.stringContaining('Validated mode as matchMode.'),
            },
          },
        },
      });
      const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
      expect(text).toContain('strict');
      expect(text).toContain('fuzzy');
      expect(text).toContain('Validated mode as matchMode.');
    },
  );

  it.each(TOOL_CASES)(
    'rejects sending both mode and matchMode with collision recovery hint on %s',
    async (_label, tool, name) => {
      const result = await runToolContract(tool, {
        name,
        mode: 'fuzzy',
        matchMode: 'strict',
      } as never);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'invalid_arguments',
            recovery: {
              hint: 'mode is an alias of matchMode; send one of them, not both.',
            },
          },
        },
      });
      const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
      expect(text).toContain('mode is an alias of matchMode; send one of them, not both.');
    },
  );

  it.each(TOOL_CASES)(
    'reads mode in another case as matchMode, and refuses it beside matchMode on %s',
    async (_label, tool, name) => {
      const canonical = await runToolContract(tool, { name, matchMode: 'fuzzy' });
      const aliased = await runToolContract(tool, { name, MODE: 'fuzzy' } as never);
      expect(aliased.isError).toBeFalsy();
      expect(aliased.structuredContent).toEqual(canonical.structuredContent);
      expect(aliased.content).toEqual(canonical.content);

      const both = await runToolContract(tool, {
        name,
        MODE: 'fuzzy',
        matchMode: 'strict',
      } as never);
      expect(both.isError).toBe(true);
      expect(both.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'invalid_arguments',
            recovery: { hint: 'MODE is an alias of matchMode; send one of them, not both.' },
          },
        },
      });
    },
  );

  it('keeps mode working and inputSchema unchanged when SANCTIONS_NORMALIZE_INPUTS=false', async () => {
    const schemaBeforeScreen = JSON.stringify(z.toJSONSchema(screenNameTool.input));
    const schemaBeforeResolve = JSON.stringify(z.toJSONSchema(resolveEntityTool.input));
    vi.stubEnv('SANCTIONS_NORMALIZE_INPUTS', 'false');
    vi.resetModules();
    let freshSeeded: SeededService | undefined;
    try {
      const [
        { screenNameTool: freshScreen },
        { resolveEntityTool: freshResolve },
        { seededGlobalService: freshSeed },
      ] = await Promise.all([
        import('@/mcp-server/tools/definitions/screen-name.tool.js'),
        import('@/mcp-server/tools/definitions/resolve-entity.tool.js'),
        import('../services/_helpers.js'),
      ]);
      freshSeeded = await freshSeed();

      // Advertised schemas omit `mode` in both modes (only `limit` max differs with SANCTIONS_NORMALIZE_INPUTS).
      const offScreenSchema = z.toJSONSchema(freshScreen.input) as {
        properties?: Record<string, unknown>;
      };
      const offResolveSchema = z.toJSONSchema(freshResolve.input) as {
        properties?: Record<string, unknown>;
      };
      expect(offScreenSchema.properties).not.toHaveProperty('mode');
      expect(offResolveSchema.properties).not.toHaveProperty('mode');
      expect(schemaBeforeScreen).not.toContain('"mode"');
      expect(schemaBeforeResolve).not.toContain('"mode"');

      // Schema-level limit cap is active when SANCTIONS_NORMALIZE_INPUTS=false...
      const overScreen = await runToolContract(freshScreen, {
        name: 'Ivan Testovich Volkov',
        limit: 101,
      });
      expect(overScreen.isError).toBe(true);
      const overResolve = await runToolContract(freshResolve, {
        name: 'Fictional Trading Company LLC',
        limit: 51,
      });
      expect(overResolve.isError).toBe(true);

      // ...while declared inputAliases (`mode` -> `matchMode`) still apply unconditionally.
      const aliasedScreen = await runToolContract(freshScreen, {
        name: 'Ivan Testovich Volkov',
        mode: 'fuzzy',
      } as never);
      expect(aliasedScreen.isError).toBeFalsy();
      expect(aliasedScreen.structuredContent).toMatchObject({ matchModeUsed: 'fuzzy' });

      const aliasedResolve = await runToolContract(freshResolve, {
        name: 'Fictional Trading Company LLC',
        mode: 'fuzzy',
      } as never);
      expect(aliasedResolve.isError).toBeFalsy();
      expect(aliasedResolve.structuredContent).toMatchObject({ matchModeUsed: 'fuzzy' });
    } finally {
      await freshSeeded?.cleanup();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('other names for an input with one meaning (issue #127)', () => {
  const VOLKOV = 'Ivan Testovich Volkov';
  const entry = { source: 'ofac_sdn', entryId: 'FX-1001' };
  /** Each alias, the input it stands for, a call sending that input, and the values both must read alike. */
  const ALIASES = [
    [resolveEntityTool, 'query', 'name', { name: 'Fictional Trading Company LLC' }],
    [screenNameTool, 'query', 'name', { name: VOLKOV }],
    [screenNameTool, 'source', 'sources', { name: VOLKOV, sources: ['ofac_sdn'] }],
    [screenIdentifierTool, 'identifier', 'value', { value: 'X1234567' }],
    [screenIdentifierTool, 'query', 'value', { value: 'X1234567' }],
    [screenIdentifierTool, 'identifiers', 'values', { values: ['X1234567', 'ZZ1'] }],
    [screenIdentifierTool, 'source', 'sources', { value: 'X1234567', sources: ['ofac_sdn'] }],
    [listDesignationsTool, 'source', 'sources', { sources: ['un'] }],
    [getDesignationTool, 'list', 'source', entry],
    [getDesignationTool, 'source_list', 'source', entry],
    [getDesignationTool, 'sourceList', 'source', entry],
    [getDesignationTool, 'sourceEntryId', 'entryId', entry],
    [getDesignationTool, 'source_entry_id', 'entryId', entry],
    [traceOwnershipTool, 'maxDepth', 'depth', { lei: ROOT, depth: 1 }],
    [traceOwnershipTool, 'max_depth', 'depth', { lei: ROOT, depth: 1 }],
  ] as const;
  const cases = ALIASES.map(
    ([tool, alias, target, args]) =>
      [
        `${tool.name} ${alias}`,
        { tool, alias, target, args: args as Record<string, unknown> },
      ] as const,
  );
  type AnyTool = Parameters<typeof runToolContract>[0];
  const call = (tool: unknown, args: Record<string, unknown>) =>
    runToolContract(tool as AnyTool, args as never);

  it.each(cases)('reads %s as its input, on both surfaces', async (_label, c) => {
    const { [c.target]: value, ...rest } = c.args;
    const canonical = await call(c.tool, c.args);
    expect(canonical.isError).toBeFalsy();
    const aliased = await call(c.tool, { ...rest, [c.alias]: value });
    expect(aliased.isError).toBeFalsy();
    expect(aliased.structuredContent).toEqual(canonical.structuredContent);
    expect(aliased.content).toEqual(canonical.content);
  });

  it.each(cases)('refuses %s beside its input, and does not advertise it', async (_label, c) => {
    const both = await call(c.tool, { ...c.args, [c.alias]: c.args[c.target] });
    expect(both.isError).toBe(true);
    expect(both.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_arguments',
          recovery: { hint: `${c.alias} is an alias of ${c.target}; send one of them, not both.` },
        },
      },
    });
    const { properties } = z.toJSONSchema(c.tool.input) as { properties: Record<string, unknown> };
    expect(properties).toHaveProperty(c.target);
    expect(properties).not.toHaveProperty(c.alias);
  });

  it('reads every alias of one call together, and a lone source as a list of one', async () => {
    const canonical = await call(getDesignationTool, entry);
    const aliased = await call(getDesignationTool, { list: 'ofac_sdn', sourceEntryId: 'FX-1001' });
    expect(aliased.structuredContent).toEqual(canonical.structuredContent);

    const narrowed = await call(screenNameTool, {
      query: VOLKOV,
      source: 'ofac_sdn',
      mode: 'fuzzy',
    });
    const spelled = await call(screenNameTool, {
      name: VOLKOV,
      sources: ['ofac_sdn'],
      matchMode: 'fuzzy',
    });
    expect(narrowed.isError).toBeFalsy();
    expect(narrowed.structuredContent).toEqual(spelled.structuredContent);
  });

  it.each([
    [getDesignationTool, { list: 'OFAC', entryId: 'FX-1001' }, 'Validated list as source.'],
    [screenNameTool, { name: VOLKOV, source: 'eu,uk' }, 'Validated source as sources.'],
    [traceOwnershipTool, { lei: ROOT, maxDepth: 9 }, 'Validated maxDepth as depth.'],
  ])('converts no value: %#', async (tool, args, hint) => {
    const result = await call(tool, args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_arguments',
          recovery: { hint: expect.stringContaining(hint) },
        },
      },
    });
  });

  it.each([
    [resolveEntityTool, { name: 'Fictional Trading Company LLC', country: 'US' }, 'country'],
    [traceOwnershipTool, { name: 'Testland Holdings PLC' }, 'name'],
    [screenNameTool, { name: VOLKOV, country: 'RU' }, 'country'],
  ])('still rejects a name that could mean something else: %#', async (tool, args, key) => {
    const result = await call(tool, args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { message: expect.stringContaining(`Unrecognized key: "${key}"`) },
    });
  });
});
