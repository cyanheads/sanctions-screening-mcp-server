/**
 * @fileoverview Blank optional inputs (issue #117), through the tool boundary. A
 * form-based client sends `""` for every field left empty, and each one must read
 * as left out: the default applies, or the filter is off. Some inputs accept `""`
 * in their own schema and the rest are unset by the framework, so every optional
 * input of every tool is listed here, under both `SANCTIONS_NORMALIZE_INPUTS`
 * settings, which differ in the schemas they advertise.
 * @module tests/integration/blank-optional-inputs.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SOURCE_CODES } from '@/services/screening/types.js';
import type { SeededService } from '../services/_helpers.js';

type Args = Record<string, unknown>;
type AnyTool = Parameters<typeof runToolContract>[0];

const SUBSIDIARY_LEI = '5493001KJTIIGC8Y1R12';

/** A call per tool that leaves every optional input out. */
const CALLS: Record<string, Args> = {
  sanctions_screen_name: { name: 'Ivan Testovich Volkov' },
  sanctions_screen_identifier: { value: 'X1234567' },
  sanctions_get_designation: { source: 'ofac_sdn', entryId: 'FX-1001' },
  sanctions_list_designations: {},
  sanctions_list_sources: {},
  sanctions_resolve_entity: { name: 'Fictional Trading Company LLC' },
  sanctions_get_entity: { lei: SUBSIDIARY_LEI },
  sanctions_trace_ownership: { lei: SUBSIDIARY_LEI },
};

/**
 * Tool, optional input, the value that leaving it out stands for, a value that
 * answers differently, and what the call needs for that value to matter.
 */
const OPTIONAL_INPUTS: [
  tool: string,
  field: string,
  unset: unknown,
  other?: unknown,
  given?: Args,
][] = [
  ['sanctions_screen_name', 'entityType', 'any', 'vessel'],
  ['sanctions_screen_name', 'matchMode', 'strict', 'fuzzy'],
  ['sanctions_screen_name', 'minScore', 0.85, 0.3],
  ['sanctions_screen_name', 'sources', [...SOURCE_CODES], ['uk']],
  ['sanctions_screen_name', 'limit', 25, 1000],
  ['sanctions_screen_name', 'offset', 0, 1],
  // One of the two is needed, so each is left out beside the other.
  [
    'sanctions_screen_identifier',
    'value',
    undefined,
    'IMO 1234567',
    { value: undefined, values: ['X1234567'] },
  ],
  ['sanctions_screen_identifier', 'values', [], ['IMO 1234567']],
  ['sanctions_screen_identifier', 'type', 'any', 'imo'],
  ['sanctions_screen_identifier', 'sources', [...SOURCE_CODES], ['uk']],
  ['sanctions_get_designation', 'relationshipsLimit', 50, 1000],
  // The fixtures carry no OFAC relationships, so every offset answers alike.
  ['sanctions_get_designation', 'relationshipsOffset', 0],
  ['sanctions_list_designations', 'sources', [...SOURCE_CODES], ['uk']],
  ['sanctions_list_designations', 'program', undefined, 'TEST-CONS'],
  ['sanctions_list_designations', 'address', undefined, 'Test Street'],
  ['sanctions_list_designations', 'identifierType', undefined, 'imo'],
  [
    'sanctions_list_designations',
    'includeIdentifiers',
    false,
    true,
    { identifierType: 'passport' },
  ],
  ['sanctions_list_designations', 'designatedFrom', undefined, '2022-01-01'],
  ['sanctions_list_designations', 'designatedTo', undefined, '2022-01-01'],
  ['sanctions_list_designations', 'limit', 50, 1],
  ['sanctions_list_designations', 'offset', 0, 1],
  ['sanctions_resolve_entity', 'jurisdiction', undefined, 'GB'],
  ['sanctions_resolve_entity', 'matchMode', 'strict', 'fuzzy'],
  ['sanctions_resolve_entity', 'status', 'issued', 'lapsed'],
  // The floor applies to approximate matches alone.
  ['sanctions_resolve_entity', 'minScore', 0.85, 0.99, { name: 'Fictionel Tradng' }],
  ['sanctions_resolve_entity', 'limit', 10, 1000],
  ['sanctions_resolve_entity', 'offset', 0, 1],
  ['sanctions_trace_ownership', 'direction', 'both', 'children'],
  ['sanctions_trace_ownership', 'depth', 3, 1],
  ['sanctions_trace_ownership', 'includeFundLinks', true, false],
  ['sanctions_trace_ownership', 'screenNodes', false, true],
  ['sanctions_trace_ownership', 'limit', 50, 1],
  ['sanctions_trace_ownership', 'cursor', undefined],
];

describe.each(['true', 'false'])('with SANCTIONS_NORMALIZE_INPUTS=%s', (setting) => {
  let tools: ReadonlyMap<string, AnyTool>;
  let seeded: SeededService;

  beforeAll(async () => {
    // The definitions read the setting while they load, so each run loads its own.
    vi.stubEnv('SANCTIONS_NORMALIZE_INPUTS', setting);
    vi.resetModules();
    const [{ allToolDefinitions }, { seededGlobalService }] = await Promise.all([
      import('@/mcp-server/tools/definitions/index.js'),
      import('../services/_helpers.js'),
    ]);
    tools = new Map(allToolDefinitions.map((tool) => [tool.name, tool as unknown as AnyTool]));
    seeded = await seededGlobalService();
  });

  afterAll(async () => {
    await seeded.cleanup();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  /** Run a tool through its full contract, with `changes` over its call from {@link CALLS}. */
  async function call(name: string, changes: Args = {}) {
    const tool = tools.get(name);
    if (!tool) throw new Error(`No tool ${name}`);
    const { content, isError, structuredContent } = await runToolContract(tool, {
      ...CALLS[name],
      ...changes,
    } as never);
    return { content, isError: isError ?? false, structuredContent };
  }

  it('lists every optional input of every tool', () => {
    const optional = [...tools].flatMap(([name, tool]) =>
      Object.entries((tool.input as unknown as { shape: Record<string, AnyTool['input']> }).shape)
        .filter(([, field]) => field.safeParse(undefined).success)
        .map(([field]) => `${name}.${field}`),
    );
    expect(optional.sort()).toEqual(
      OPTIONAL_INPUTS.map(([tool, field]) => `${tool}.${field}`).sort(),
    );
  });

  it.each(OPTIONAL_INPUTS)(
    '%s reads a blank %s as left out',
    async (name, field, unset, other, given = {}) => {
      const omitted = await call(name, given);
      expect(omitted.isError).toBe(false);

      const blank = await call(name, { ...given, [field]: '' });
      expect(blank).toEqual(omitted);
      if (unset !== undefined) {
        expect(blank).toEqual(await call(name, { ...given, [field]: unset }));
      }
      if (other !== undefined) {
        expect(blank).not.toEqual(await call(name, { ...given, [field]: other }));
      }
    },
  );

  it.each(Object.keys(CALLS))('%s reads a form left empty as its call alone', async (name) => {
    const blanks = OPTIONAL_INPUTS.filter(
      ([tool, field]) => tool === name && !(field in (CALLS[name] ?? {})),
    ).map(([, field]) => [field, '']);
    expect(await call(name, Object.fromEntries(blanks))).toEqual(await call(name));
  });

  it('sanctions_screen_identifier says which inputs it needs when a form leaves both blank', async () => {
    for (const changes of [{ value: '' }, { value: '', values: '' }, { value: '', values: [] }]) {
      const result = await call('sanctions_screen_identifier', changes);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'identifier_required' } },
      });
    }
  });

  it('sanctions_screen_identifier takes 500 values, and refuses 501 naming the bound', async () => {
    const values = Array.from({ length: 501 }, (_, at) => `ZQ-${at}`);
    const most = await call('sanctions_screen_identifier', { values: values.slice(1) });
    expect(most.structuredContent).toMatchObject({ totalCount: 1 });

    const over = await call('sanctions_screen_identifier', { values });
    expect(over.isError).toBe(true);
    expect(over.structuredContent).toMatchObject({
      error: {
        data: { reason: 'invalid_arguments' },
        message: expect.stringContaining('values: Too big: expected array to have <=500 items'),
      },
    });
  });

  it.each([
    ['sanctions_screen_name', { entityType: 'company' }],
    ['sanctions_screen_name', { matchMode: 'auto' }],
    ['sanctions_screen_identifier', { type: 'lei' }],
    ['sanctions_list_designations', { identifierType: 'any' }],
    ['sanctions_resolve_entity', { status: 'active' }],
    ['sanctions_resolve_entity', { matchMode: 'auto' }],
    ['sanctions_trace_ownership', { direction: 'up' }],
    // Whitespace is a value, never an empty field.
    ['sanctions_screen_name', { entityType: ' ' }],
    ['sanctions_resolve_entity', { jurisdiction: ' ' }],
    // Nor does a blank stand for a required input, or drop out of a list.
    ['sanctions_screen_name', { name: '' }],
    ['sanctions_get_entity', { lei: '' }],
    ['sanctions_screen_name', { sources: ['', 'uk'] }],
  ])('%s still rejects %j', async (name, changes) => {
    const result = await call(name, changes);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_arguments' } },
    });
  });
});
