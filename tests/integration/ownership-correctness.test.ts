/**
 * @fileoverview Integration coverage for ownership traversal termination,
 * direction/depth bounds, missing Level 1 entities, completeness reporting, and
 * the per-node parent status a walk reports from Level 2 and GLEIF's reporting
 * exceptions.
 * @module tests/integration/ownership-correctness.test
 */

import { execFileSync } from 'node:child_process';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCREENING_CAVEAT } from '@/mcp-server/tools/definitions/_shared.js';
import { listSourcesTool } from '@/mcp-server/tools/definitions/list-sources.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import type {
  NormalizedDesignation,
  NormalizedLeiEntity,
  NormalizedLeiRelationship,
} from '@/services/screening/types.js';
import { type SeededService, seededGlobalService } from '../services/_helpers.js';

const ROOT = '5493001KJTIIGC8Y1R12';
const PARENT = '529900T8BM49AURSDO55';
const GRANDPARENT = '11111111111111111111';
const ULTIMATE = '22222222222222222222';
const MISSING = '33333333333333333333';

const ctx = () => createMockContext({ errors: traceOwnershipTool.errors });

/** Render a result through the tool's own `format()` — the content[] surface. */
const render = (result: Parameters<NonNullable<typeof traceOwnershipTool.format>>[0]): string =>
  (traceOwnershipTool.format?.(result) ?? [])
    .map((block) => ('text' in block ? (block.text ?? '') : ''))
    .join('\n');

const entity = (lei: string, legalName: string): NormalizedLeiEntity => ({
  lei,
  legalName,
  otherNames: [],
  status: 'ISSUED',
});

/**
 * Twelve designations published under one graph node's exact legal name, so that
 * node's per-node cross-reference overflows the ten-hit cap while every other
 * node in the same call stays under it.
 */
const cappedNodeDesignations: NormalizedDesignation[] = Array.from(
  { length: 12 },
  (_unused, index): NormalizedDesignation => ({
    id: `un:NODE-CAP-${index}`,
    source: 'un',
    sourceEntryId: `NODE-CAP-${index}`,
    entityType: 'organization',
    primaryName: 'Testland Holdings PLC',
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
);

const relationship = (
  childLei: string,
  parentLei: string,
  relationshipType = 'IS_DIRECTLY_CONSOLIDATED_BY',
): NormalizedLeiRelationship => ({
  childLei,
  parentLei,
  relationshipType,
  relationshipStatus: 'ACTIVE',
});

describe('sanctions_trace_ownership graph behavior', () => {
  let global: SeededService;

  beforeEach(async () => {
    global = await seededGlobalService();
  });

  afterEach(async () => {
    await global.cleanup();
  });

  it('terminates and deduplicates nodes and edges in a cycle', async () => {
    await global.service.ingestLeiRelationships([relationship(PARENT, ROOT)]);
    const result = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({
        lei: ROOT,
        direction: 'both',
        depth: 5,
      }),
      ctx(),
    );

    expect(result.nodes.map((node) => node.lei)).toEqual([ROOT, PARENT]);
    expect(new Set(result.nodes.map((node) => node.lei)).size).toBe(result.nodes.length);
    expect(new Set(result.edges.map((edge) => `${edge.childLei}|${edge.parentLei}`)).size).toBe(
      result.edges.length,
    );
    expect(result.edges).toHaveLength(2);
    // A cycle terminated by dedup is fully explored — never incomplete by itself.
    expect(result).toMatchObject({ complete: true, truncated: false, missingEntityLeis: [] });
  });

  it('honors depth without leaking nodes beyond the requested boundary', async () => {
    await global.service.ingestLeiEntities([
      entity(GRANDPARENT, 'Grandparent Holdings'),
      entity(ULTIMATE, 'Ultimate Holdings'),
    ]);
    // A direct ROOT → PARENT link: the fixture's own row is ultimate-only, and an
    // ultimate edge never extends a walk.
    await global.service.ingestLeiRelationships([
      relationship(ROOT, PARENT),
      relationship(PARENT, GRANDPARENT),
      relationship(GRANDPARENT, ULTIMATE),
    ]);

    const one = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: ROOT, direction: 'parents', depth: 1 }),
      ctx(),
    );
    expect(one.nodes.map((node) => node.lei)).toEqual([ROOT, PARENT]);
    // A boundary node with further published parents is genuine truncation.
    expect(one).toMatchObject({ complete: false, truncated: true, missingEntityLeis: [] });

    const two = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: ROOT, direction: 'parents', depth: 2 }),
      ctx(),
    );
    expect(two.nodes.map((node) => node.lei)).toEqual([ROOT, PARENT, GRANDPARENT]);
    expect(two.nodes.find((node) => node.lei === ULTIMATE)).toBeUndefined();
    expect(two).toMatchObject({ complete: false, truncated: true });

    const three = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: ROOT, direction: 'parents', depth: 3 }),
      ctx(),
    );
    expect(three.nodes.map((node) => node.lei)).toEqual([ROOT, PARENT, GRANDPARENT, ULTIMATE]);
    // The deepest node publishes no further parents, so the chain ends honestly
    // at the boundary rather than reading as cut off.
    expect(three).toMatchObject({ complete: true, truncated: false, missingEntityLeis: [] });
    expect(render(three)).toContain('complete');
  });

  it('returns a root-only graph when no relationships are published', async () => {
    const isolated = '44444444444444444444';
    await global.service.ingestLeiEntities([entity(isolated, 'Isolated Entity')]);
    const result = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: isolated, direction: 'both', depth: 5 }),
      ctx(),
    );
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]).toMatchObject({
      lei: isolated,
      legalName: 'Isolated Entity',
      depth: 0,
    });
    expect(result.edges).toHaveLength(0);
    expect(result).toMatchObject({ complete: true, truncated: false, missingEntityLeis: [] });
  });

  it('reports missing entities and a depth-truncated chain as incomplete', async () => {
    await global.service.ingestLeiEntities([entity(ULTIMATE, 'Ultimate Holdings')]);
    await global.service.ingestLeiRelationships([
      relationship(ROOT, PARENT),
      relationship(PARENT, MISSING),
      relationship(MISSING, ULTIMATE),
    ]);

    const callCtx = ctx();
    const result = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: ROOT, direction: 'parents', depth: 2 }),
      callCtx,
    );
    expect({ ...result, ...getEnrichment(callCtx) }).toMatchObject({
      complete: false,
      truncated: true,
      missingEntityLeis: [MISSING],
    });
    const text = render(result);
    expect(text).toContain(MISSING);
    expect(text).toMatch(/truncated/i);
  });

  it('reports a fully explored chain with an unhydrated node at depth 3 as incomplete', async () => {
    await global.service.ingestLeiEntities([entity(GRANDPARENT, 'Grandparent Holdings')]);
    await global.service.ingestLeiRelationships([
      relationship(ROOT, PARENT),
      relationship(PARENT, GRANDPARENT),
      relationship(GRANDPARENT, MISSING),
    ]);

    const result = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: ROOT, direction: 'parents', depth: 5 }),
      ctx(),
    );

    expect(result.nodes.map((node) => node.lei)).toEqual([ROOT, PARENT, GRANDPARENT, MISSING]);
    expect(result.nodes.find((node) => node.lei === MISSING)?.depth).toBe(3);
    // Nothing lies beyond the traversal, so the only defect is the unhydrated
    // node — the two completeness axes are reported independently.
    expect(result).toMatchObject({
      complete: false,
      truncated: false,
      missingEntityLeis: [MISSING],
    });
    // The hydration outcome identifies the node, never a legalName === lei compare.
    expect(result.nodes.find((node) => node.lei === MISSING)?.legalName).toBe(MISSING);
  });

  it('discloses a per-node screen capped at ten beside an uncapped one', async () => {
    await global.service.ingestDesignations(cappedNodeDesignations);

    const result = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({
        lei: ROOT,
        direction: 'parents',
        depth: 1,
        screenNodes: true,
      }),
      ctx(),
    );

    const parent = result.nodes.find((node) => node.lei === PARENT);
    expect(parent?.sanctionsHits).toHaveLength(10);
    expect(parent?.sanctionsScreen).toEqual({
      totalAvailable: 12,
      totalAvailableBasis: 'exact',
      hasMore: true,
      screenedInputs: [
        { input: 'other_name', value: 'Testland Holdings', nameType: 'TRADING_OR_OPERATING_NAME' },
        { input: 'registration_number', value: 'TEST-REG-2' },
      ],
    });

    // Same call, a node whose whole match set fits: it must not read as capped.
    const root = result.nodes.find((node) => node.lei === ROOT);
    expect(root?.sanctionsHits).toHaveLength(1);
    expect(root?.sanctionsScreen).toEqual({
      totalAvailable: 1,
      totalAvailableBasis: 'exact',
      hasMore: false,
      screenedInputs: [
        { input: 'other_name', value: 'Fictional Trading Co', nameType: 'PREVIOUS_LEGAL_NAME' },
        { input: 'registration_number', value: 'TEST-REG-1' },
      ],
    });

    const text = render(result);
    expect(text).toContain('showing 10 of 12 potential match(es)');
    expect(text).toContain('showing 1 of 1 potential match(es)');
    expect(text).toContain('count basis: exact');
  });

  it('leaves a node with no potential matches uncapped and unflagged', async () => {
    const isolated = '44444444444444444444';
    await global.service.ingestLeiEntities([entity(isolated, 'Zzqxwv Qqpzm Unlisted Ltd')]);

    const result = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: isolated, screenNodes: true }),
      ctx(),
    );

    expect(result.nodes[0]?.sanctionsHits).toEqual([]);
    expect(result.nodes[0]?.sanctionsScreen).toEqual({
      totalAvailable: 0,
      totalAvailableBasis: 'exact',
      hasMore: false,
      screenedInputs: [],
    });
    expect(result.flaggedNodeCount).toBe(0);
    expect(render(result)).toContain(
      '· screen: no potential matches (not a clearance), 0 of 0 (count basis: exact)',
    );
    expect(render(result)).toContain('screened 1 node(s); 0 had potential matches; 0 capped.');
  });

  it('pins the graph shape of a multi-level walk in both directions (characterization)', async () => {
    await global.service.ingestLeiEntities([
      entity(GRANDPARENT, 'Grandparent Holdings'),
      entity(ULTIMATE, 'Ultimate Holdings'),
    ]);
    await global.service.ingestLeiRelationships([
      relationship(ROOT, PARENT),
      relationship(PARENT, GRANDPARENT),
      relationship(GRANDPARENT, ULTIMATE, 'IS_ULTIMATELY_CONSOLIDATED_BY'),
    ]);

    const result = await traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei: ROOT, direction: 'both', depth: 3 }),
      ctx(),
    );

    expect(
      result.nodes.map(({ lei, legalName, depth, role, jurisdiction, status, reachedVia }) => ({
        lei,
        legalName,
        depth,
        role,
        jurisdiction,
        status,
        reachedVia,
      })),
    ).toEqual([
      {
        lei: ROOT,
        legalName: 'Fictional Trading Company LLC',
        depth: 0,
        role: 'root',
        jurisdiction: 'US',
        status: 'ISSUED',
        reachedVia: undefined,
      },
      {
        lei: PARENT,
        legalName: 'Testland Holdings PLC',
        depth: 1,
        role: 'parent',
        jurisdiction: 'GB',
        status: 'ISSUED',
        reachedVia: undefined,
      },
      {
        lei: GRANDPARENT,
        legalName: 'Grandparent Holdings',
        depth: 2,
        role: 'parent',
        jurisdiction: undefined,
        status: 'ISSUED',
        reachedVia: undefined,
      },
      // Only GRANDPARENT's ultimate edge reaches it: a leaf, flagged, its depth that one hop.
      {
        lei: ULTIMATE,
        legalName: 'Ultimate Holdings',
        depth: 3,
        role: 'parent',
        jurisdiction: undefined,
        status: 'ISSUED',
        reachedVia: 'ultimate',
      },
    ]);
    expect(result.edges).toEqual([
      {
        childLei: GRANDPARENT,
        parentLei: ULTIMATE,
        relationshipType: 'IS_ULTIMATELY_CONSOLIDATED_BY',
        relationshipStatus: 'ACTIVE',
      },
      {
        childLei: PARENT,
        parentLei: GRANDPARENT,
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
        relationshipStatus: 'ACTIVE',
      },
      {
        childLei: ROOT,
        parentLei: PARENT,
        relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
        relationshipStatus: 'ACTIVE',
      },
      {
        childLei: ROOT,
        parentLei: PARENT,
        relationshipType: 'IS_ULTIMATELY_CONSOLIDATED_BY',
        relationshipStatus: 'ACTIVE',
      },
    ]);
    expect(result).toMatchObject({
      complete: true,
      truncated: false,
      missingEntityLeis: [],
      screeningStatus: 'not_requested',
      screenedNodeCount: 0,
      flaggedNodeCount: 0,
    });
  });

  it('rejects a malformed root LEI at the input boundary', () => {
    expect(() => traceOwnershipTool.input.parse({ lei: 'not-an-lei' })).toThrow();
    expect(() => traceOwnershipTool.input.parse({ lei: ROOT, depth: 9 })).toThrow();
  });
});

/** A synthetic 20-character LEI: the tag, zero-padded to 18 characters, then two digits. */
const lei = (tag: string): string => `${tag.padEnd(18, '0')}00`;
const DIRECT = 'IS_DIRECTLY_CONSOLIDATED_BY';
const ULT = 'IS_ULTIMATELY_CONSOLIDATED_BY';
const MANAGED = 'IS_FUND-MANAGED_BY';
const SUBFUND_OF = 'IS_SUBFUND_OF';
const FEEDER = 'IS_FEEDER_TO';
const BRANCH_OF = 'IS_INTERNATIONAL_BRANCH_OF';

describe('what sanctions_trace_ownership says its links mean', () => {
  const { nodes, edges } = traceOwnershipTool.output.shape;
  const edge = edges.element.shape;
  const node = nodes.element.shape;

  it('says what the parent is under each GLEIF type, and that two of the six are about consolidation', () => {
    const text = edge.relationshipType.description ?? '';
    const [consolidation, others] = text.split('The others are not:');
    for (const type of [DIRECT, ULT]) expect(consolidation).toContain(type);
    for (const [type, parent] of [
      [MANAGED, "the fund's manager, which can be the fund itself"],
      [SUBFUND_OF, 'its umbrella fund'],
      [FEEDER, 'its master fund'],
      [BRANCH_OF, "the branch's head office, which is the same legal entity"],
    ]) {
      expect(others).toContain(`${type}, ${parent}`);
      expect(consolidation).not.toContain(type);
    }
    expect(others).not.toMatch(/CONSOLIDATED_BY/);
  });

  it('describes the two ends of a link and the sides of a trace without calling them consolidation', () => {
    for (const field of [
      traceOwnershipTool.input.shape.direction,
      edges,
      edges.element,
      edge.childLei,
      edge.parentLei,
      node.role,
    ]) {
      expect(field.description).toBeTruthy();
      expect(field.description).not.toMatch(/consolidat/i);
    }
    expect(node.role.description).toContain('not a corporate relationship');
  });

  it('limits parentStatus to consolidation, and sends the reader of a branch to its head office', () => {
    const text = node.parentStatus.description ?? '';
    expect(text).toContain("consolidate this one's accounts, and about no other parent");
    expect(text).toContain("a fund's manager, umbrella fund, or master fund never counts here");
    expect(text).toMatch(/international branch usually reads none at both levels.*head office/);
  });

  it('defines every status a link can carry, an ended link included', () => {
    expect(edge.relationshipStatus.description).toBe(
      'ACTIVE; INACTIVE, the link has ended; or NULL, GLEIF gives no status. A trace follows a link whatever its status.',
    );
  });

  it('says what includeFundLinks leaves out, what stays in, and when to keep it', () => {
    const text = traceOwnershipTool.input.shape.includeFundLinks.description ?? '';
    for (const type of [MANAGED, SUBFUND_OF, FEEDER]) expect(text).toContain(type);
    expect(text).not.toMatch(/CONSOLIDATED_BY|BRANCH_OF/);
    expect(text).toContain('A fund whose accounts the group consolidates stays in');
    expect(text).toContain('Keep true (default) when the root is itself a fund or a fund manager');
  });

  it('keeps every caveat in the tool description', () => {
    const { description } = traceOwnershipTool;
    for (const caveat of [
      'No link shows who owns a company or gives a percentage, and siblings are not returned.',
      'Read parentStatus before saying that a company has no parent',
      'no hit is not a clearance',
      'not a compliance determination',
    ]) {
      expect(description).toContain(caveat);
    }
    expect(description).not.toContain("which company consolidates another's accounts");
  });

  it('counts the loaded links in sanctions_list_sources as relationships, not ownership', () => {
    const { relationshipCount } = listSourcesTool.output.shape.sources.element.shape;
    expect(relationshipCount.description).toMatch(/^GLEIF Level 2 relationships loaded/);
    expect(relationshipCount.description).not.toMatch(/ownership relationships/);
  });
});

describe('ownership segment pagination', () => {
  let global: SeededService;
  beforeEach(async () => {
    global = await seededGlobalService();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await global.cleanup();
  });
  const trace = (input: Record<string, unknown>) =>
    traceOwnershipTool.handler(traceOwnershipTool.input.parse(input), ctx());
  type TracePage = Parameters<typeof render>[0];

  /** Stream identities of one page, in emission order: nodes, then edges, then boundaries. */
  const recordsOf = (page: TracePage): string[] => [
    ...page.nodes.map((n) => `node:${n.lei}`),
    ...page.edges.map((e) => `edge:${e.childLei}|${e.parentLei}|${e.relationshipType}`),
    ...page.boundaries.map((b) => `boundary:${b.lei}|${b.direction}|${b.reason}`),
  ];

  /** Every value a page's structuredContent carries is also in its content[] text. */
  const expectSurfaceParity = (page: TracePage): void => {
    const text = render(page);
    expect(text).toContain(`# GLEIF graph for \`${page.rootLei}\``);
    expect(text).toContain(`**${page.nodes.length} node(s), ${page.edges.length} edge(s).**`);
    expect(text).toContain(
      `totalAvailable: ${page.totalAvailable} records (nodes + edges + boundaries); totalAvailableBasis: ${page.totalAvailableBasis}; hasMore: ${page.hasMore}; missingEntityCount: ${page.missingEntityCount}; truncationReasons: ${JSON.stringify(page.truncationReasons)}.`,
    );
    if (page.nextCursor) expect(text).toContain(`cursor: ${page.nextCursor}`);
    else expect(text).not.toContain('Continue sanctions_trace_ownership');
    expect(text).toContain(
      page.complete ? '**Graph coverage:** complete' : '**Graph coverage:** incomplete',
    );
    for (const node of page.nodes) {
      expect(text).toContain(
        `- **${node.legalName}** \`${node.lei}\` — ${node.role}, depth ${node.depth}`,
      );
      for (const hit of node.sanctionsHits ?? [])
        expect(text).toContain(`entry ${hit.sourceEntryId}`);
    }
    for (const edge of page.edges) {
      expect(text).toContain(`\`${edge.childLei}\` ${edge.relationshipType} \`${edge.parentLei}\``);
    }
    for (const b of page.boundaries) {
      expect(text).toContain(
        `- ${b.reason}: sanctions_trace_ownership ${JSON.stringify({ lei: b.lei, direction: b.direction, depth: b.depth })}`,
      );
    }
    for (const missing of page.missingEntityLeis) expect(text).toContain(`\`${missing}\``);
    expect(text).toContain(
      page.screeningStatus === 'screened'
        ? `screened ${page.screenedNodeCount} node(s); ${page.flaggedNodeCount} had potential matches`
        : page.screeningStatus === 'not_requested'
          ? 'not requested'
          : 'NOT run',
    );
    expect(text).toContain(page.caveat);
    expect(page).not.toHaveProperty('byteTargetExceeded');
    expect(text).not.toContain('byteTargetExceeded');
  };

  it('reconstructs a deterministic multi-level cycle without repeating nodes or edges', async () => {
    const a = lei('PAGEA');
    const b = lei('PAGEB');
    const c = lei('PAGEC');
    await global.service.ingestLeiEntities([
      entity(a, 'Page A'),
      entity(b, 'Page B'),
      entity(c, 'Page C'),
    ]);
    await global.service.ingestLeiRelationships([
      relationship(c, b),
      relationship(b, a),
      relationship(a, c),
      relationship(c, a),
    ]);
    const query = { lei: a, direction: 'both', depth: 5, screenNodes: true, limit: 2 };
    const nameScreens = vi.spyOn(global.service, 'screenName');
    const identifierScreens = vi.spyOn(global.service, 'screenIdentifier');
    const hydration = vi.spyOn(global.service, 'getLeiEntitiesBatch');
    const pages = [await trace(query)];
    while (pages.at(-1)?.hasMore) {
      const before = [
        nameScreens.mock.calls.length,
        identifierScreens.mock.calls.length,
        hydration.mock.calls.length,
      ];
      pages.push(await trace({ ...query, cursor: pages.at(-1)?.nextCursor }));
      if (!pages.at(-1)?.nodes.length) {
        expect([
          nameScreens.mock.calls.length,
          identifierScreens.mock.calls.length,
          hydration.mock.calls.length,
        ]).toEqual(before);
      }
      expect(pages.length).toBeLessThan(10);
    }
    expect(pages.map((p) => p.nodes.length + p.edges.length + p.boundaries.length)).toEqual([
      2, 2, 2, 1,
    ]);
    // Parents-side placement wins: c is one parent hop, b is two, even though children reaches b first.
    expect(pages.flatMap((p) => p.nodes.map((n) => n.lei))).toEqual([a, c, b]);
    expect(pages.flatMap((p) => p.edges)).toEqual([
      { ...relationship(a, c) },
      { ...relationship(b, a) },
      { ...relationship(c, a) },
      { ...relationship(c, b) },
    ]);
    expect(pages[0]).toMatchObject({
      totalAvailable: 7,
      totalAvailableBasis: 'exact',
      complete: false,
      truncated: true,
      truncationReasons: ['page_limit'],
    });
    expect(pages.at(-1)).toMatchObject({ hasMore: false, complete: true, truncated: false });
    expect(pages.at(-1)).not.toHaveProperty('nextCursor');
    expect(pages.reduce((n, p) => n + p.screenedNodeCount, 0)).toBe(3);
    expect(hydration.mock.calls.flatMap((call) => call[0])).toEqual([a, c, b]);
    for (const page of pages) {
      expect(page.caveat).toBe(SCREENING_CAVEAT);
      expect(render(page)).toContain('totalAvailable: 7');
      expect(render(page)).toContain(`hasMore: ${page.hasMore}`);
      if (page.nextCursor) expect(render(page)).toContain(page.nextCursor);
      if (!page.nodes.length)
        expect(page).toMatchObject({
          screenedNodeCount: 0,
          flaggedNodeCount: 0,
          screeningStatus: 'screened',
        });
    }
    expect(render(pages[0]!)).toContain('edge not on this page');
  });

  it('keeps segment-wide missing hydration on edge-only and empty terminal pages', async () => {
    await global.service.ingestLeiRelationships([relationship(MISSING, ROOT)]);
    const query = { lei: ROOT, direction: 'children', limit: 1 };
    const first = await trace(query);
    const second = await trace({ ...query, cursor: first.nextCursor });
    const last = await trace({ ...query, cursor: second.nextCursor });
    expect(second).toMatchObject({ missingEntityLeis: [MISSING], missingEntityCount: 1 });
    expect(last).toMatchObject({
      nodes: [],
      complete: false,
      missingEntityLeis: [],
      missingEntityCount: 1,
      hasMore: false,
    });
    const payload = JSON.parse(Buffer.from(second.nextCursor!, 'base64url').toString());
    payload.offset = last.totalAvailable;
    const terminal = await trace({
      ...query,
      cursor: Buffer.from(JSON.stringify(payload)).toString('base64url'),
    });
    expect(terminal).toMatchObject({
      nodes: [],
      edges: [],
      boundaries: [],
      hasMore: false,
      complete: false,
    });
    payload.offset++;
    await expect(
      trace({ ...query, cursor: Buffer.from(JSON.stringify(payload)).toString('base64url') }),
    ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
  });

  it('returns side-specific depth-five and ultimate-leaf recovery, including missing Level 1 roots', async () => {
    const chain = [ROOT, ...Array.from({ length: 6 }, (_, i) => lei(`DEPTH${i}`))];
    await global.service.ingestLeiRelationships(
      chain.slice(1).map((id, i) => relationship(chain[i]!, id)),
    );
    const result = await trace({ lei: ROOT, direction: 'parents', depth: 5 });
    expect(result.boundaries).toEqual([
      { lei: chain[5], direction: 'parents', reason: 'depth_limit', depth: 5 },
    ]);
    expect(result.truncationReasons).toEqual(['depth_limit']);
    const boundary = result.boundaries[0]!;
    const branch = await trace({
      lei: boundary.lei,
      direction: boundary.direction,
      depth: boundary.depth,
    });
    expect(branch.nodes.map((n) => n.lei)).toEqual([chain[5], chain[6]]);
    expect(branch.nodes[0]).toMatchObject({ depth: 0, role: 'root', legalName: chain[5] });
    expect(render(result)).toContain(
      JSON.stringify({ lei: chain[5], direction: 'parents', depth: 5 }),
    );
    await global.service.ingestLeiRelationships([relationship(PARENT, MISSING)]);
    const leaf = await trace({ lei: ROOT, direction: 'parents', depth: 1 });
    expect(leaf.boundaries).toContainEqual({
      lei: PARENT,
      direction: 'parents',
      reason: 'ultimate_leaf',
      depth: 1,
    });
    const resumed = await trace({ lei: PARENT, direction: 'parents', depth: 1 });
    expect(resumed.nodes.some((n) => n.lei === MISSING)).toBe(true);
  });

  it('rejects corrupt, query-mismatched and changed-topology cursors, but accepts current-value changes', async () => {
    const query = { lei: ROOT, limit: 1 };
    const first = await trace(query);
    await expect(trace({ ...query, cursor: 'broken' })).rejects.toMatchObject({
      data: { reason: 'invalid_cursor' },
    });
    await expect(trace({ ...query, depth: 4, cursor: first.nextCursor })).rejects.toMatchObject({
      data: { reason: 'invalid_cursor' },
    });
    await global.service.ingestLeiEntities([entity(PARENT, 'Renamed Parent')]);
    expect((await trace({ ...query, cursor: first.nextCursor })).nodes[0]?.legalName).toBe(
      'Renamed Parent',
    );
    await global.service.ingestLeiRelationships([relationship(ROOT, MISSING)]);
    await expect(trace({ ...query, cursor: first.nextCursor })).rejects.toMatchObject({
      data: { reason: 'stale_cursor' },
    });
  });

  it('rejects a cursor carrying a key the server never wrote, at the top level or inside query', async () => {
    const query = { lei: ROOT, limit: 1 };
    const first = await trace(query);
    const issued = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString());
    const encode = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString('base64url');
    await expect(
      trace({ ...query, cursor: encode({ ...issued, note: 'added' }) }),
    ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
    await expect(
      trace({ ...query, cursor: encode({ ...issued, query: { ...issued.query, note: 'added' } }) }),
    ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
    const resumed = await trace({ ...query, cursor: first.nextCursor });
    expect(resumed.nodes.map((n) => n.lei)).toEqual([PARENT]);
  });

  it.each(['', ' \n\t'])(
    'treats a blank optional cursor %j as an initial request',
    async (cursor) => {
      const page = await trace({ lei: ROOT, limit: 1, cursor });
      expect(page.nodes.map((n) => n.lei)).toEqual([ROOT]);
      expect(page).toMatchObject({ hasMore: true, totalAvailable: 3 });
      expect(render(page)).toContain(page.nextCursor!);
      await expect(
        trace({ lei: ROOT, limit: 1, cursor: ` ${page.nextCursor} ` }),
      ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
    },
  );

  it('resumes the same topology in a fresh process without a signing key or cached snapshot', async () => {
    const query = { lei: ROOT, limit: 1 };
    const first = await trace(query);
    const input = { ...query, cursor: first.nextCursor };
    const script = `import {traceOwnershipTool as tool} from './src/mcp-server/tools/definitions/trace-ownership.tool.ts'; import {initScreeningService,getScreeningService} from './src/services/screening/screening-service.ts'; import {createMockContext} from '@cyanheads/mcp-ts-core/testing'; initScreeningService(); try {const page=await tool.handler(tool.input.parse(${JSON.stringify(input)}),createMockContext({errors:tool.errors})); process.stdout.write(JSON.stringify(page));} finally {await getScreeningService().close();}`;
    const page = JSON.parse(
      execFileSync('bun', ['--eval', script], { encoding: 'utf8', timeout: 10_000 }),
    );
    expect(page).toMatchObject({ rootLei: ROOT, totalAvailable: 3, hasMore: true });
    expect(page.nodes.map((node: { lei: string }) => node.lei)).toEqual([PARENT]);
    expect(render(page)).toContain(page.nextCursor);
  });

  it('paginates a dense cyclic graph in canonical order, including the edge-only tail', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => lei(`DENSE${String(i).padStart(2, '0')}`));
    await global.service.ingestLeiEntities(ids.map((id) => entity(id, id)));
    const rows = ids.flatMap((child) =>
      ids.filter((parent) => parent !== child).map((parent) => relationship(child, parent)),
    );
    await global.service.ingestLeiRelationships(rows.toReversed());
    const query = { lei: ids[0], direction: 'both', depth: 5, limit: 50 };
    const pages = [await trace(query)];
    while (pages.at(-1)?.hasMore)
      pages.push(await trace({ ...query, cursor: pages.at(-1)?.nextCursor }));
    expect(pages.map((p) => p.nodes.length + p.edges.length + p.boundaries.length)).toEqual([
      50, 50, 44,
    ]);
    expect(pages.flatMap((p) => p.nodes.map((n) => n.lei))).toEqual(ids);
    expect(pages.flatMap((p) => p.edges)).toEqual(rows);
    expect(pages.flatMap((p) => p.boundaries)).toEqual([]);
    expect(pages.at(-1)).toMatchObject({ complete: true, truncated: false, totalAvailable: 144 });
  });

  it('reports a root-only page and an empty continuation truthfully', async () => {
    const id = lei('ISOLATEDPAGE');
    await global.service.ingestLeiEntities([entity(id, 'Isolated Page')]);
    const first = await trace({ lei: id, limit: 1 });
    expect(first).toMatchObject({
      totalAvailable: 1,
      boundaries: [],
      hasMore: false,
      complete: true,
    });
    expect(render(first)).toContain('hasMore: false');
    expectSurfaceParity(first);
    // Obtain a well-shaped cursor for this topology by the public read-only cursor format.
    // A caller may request its terminal offset; there are no remaining records to repeat.
    const query = { lei: ROOT, limit: 1 };
    const initial = await trace(query);
    const cursor = JSON.parse(Buffer.from(initial.nextCursor!, 'base64url').toString());
    cursor.offset = initial.totalAvailable;
    const terminal = await trace({
      ...query,
      cursor: Buffer.from(JSON.stringify(cursor)).toString('base64url'),
    });
    expect(terminal).toMatchObject({
      nodes: [],
      edges: [],
      boundaries: [],
      complete: true,
      hasMore: false,
      screenedNodeCount: 0,
    });
    expect(render(terminal)).toContain('**0 node(s), 0 edge(s).**');
    expectSurfaceParity(terminal);
  });

  it('returns a page past 64 KiB whole: an oversized first record, then the rest of its limit, screening only page nodes', async () => {
    const name = 'Z'.repeat(40_000);
    const root = lei('OVERSIZEDROOT');
    const children = [0, 1, 2].map((i) => lei(`OVERSIZEDC${i}`));
    await global.service.ingestLeiEntities([
      entity(root, name),
      ...children.map((id, i) => entity(id, `Oversized Child ${i}`)),
    ]);
    await global.service.ingestLeiRelationships(children.map((id) => relationship(id, root)));
    const query = {
      lei: root,
      direction: 'children' as const,
      depth: 1,
      screenNodes: true,
      limit: 3,
    };
    const hydration = vi.spyOn(global.service, 'getLeiEntitiesBatch');
    const lookups = vi.spyOn(global.service, 'screenIdentifier');
    const page = await runToolContract(traceOwnershipTool, query);
    const result = traceOwnershipTool.output.parse(page.structuredContent);
    expect(
      Buffer.byteLength(
        JSON.stringify({ structuredContent: page.structuredContent, content: page.content }),
      ),
    ).toBeGreaterThan(65536);
    // Exactly limit records, the oversized one first; the fourth node waits for the next page.
    expect(recordsOf(result)).toEqual([
      `node:${root}`,
      `node:${children[0]}`,
      `node:${children[1]}`,
    ]);
    expect(result.nodes.map((n) => n.legalName)).toEqual([
      name,
      'Oversized Child 0',
      'Oversized Child 1',
    ]);
    expect(result).toMatchObject({ screenedNodeCount: 3, hasMore: true, totalAvailable: 7 });
    expect(JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString()).offset).toBe(3);
    expect(hydration.mock.calls.flatMap((c) => c[0])).toEqual([root, children[0], children[1]]);
    expect(lookups.mock.calls.map(([input]) => input.value)).toEqual([
      root,
      children[0],
      children[1],
    ]);
    expect(page.structuredContent).not.toHaveProperty('byteTargetExceeded');
    expect(render(result)).toContain(name);
    expectSurfaceParity(result);

    hydration.mockClear();
    lookups.mockClear();
    const rest = [await trace({ ...query, cursor: result.nextCursor })];
    while (rest.at(-1)?.hasMore)
      rest.push(await trace({ ...query, cursor: rest.at(-1)?.nextCursor }));
    const edge = (child: string) => `edge:${child}|${root}|IS_DIRECTLY_CONSOLIDATED_BY`;
    // Every page but the last holds exactly limit records; the last holds the remainder.
    expect(rest.map(recordsOf)).toEqual([
      [`node:${children[2]}`, edge(children[0]!), edge(children[1]!)],
      [edge(children[2]!)],
    ]);
    expect(rest.map((p) => p.screenedNodeCount)).toEqual([1, 0]);
    expect(rest.at(-1)).toMatchObject({ hasMore: false, complete: true });
    expect(hydration.mock.calls.flatMap((c) => c[0])).toEqual([children[2]]);
    expect(lookups.mock.calls.map(([input]) => input.value)).toEqual([children[2]]);
    for (const p of rest) expectSurfaceParity(p);

    const clamped = await runToolContract(traceOwnershipTool, { ...query, limit: 500 });
    expect(clamped.structuredContent).toMatchObject({
      screenedNodeCount: 4,
      hasMore: false,
      notice: expect.stringMatching(/^Requested limit 500 clamped to 100 records\./),
    });
    expect(recordsOf(traceOwnershipTool.output.parse(clamped.structuredContent))).toEqual([
      ...recordsOf(result),
      ...rest.flatMap(recordsOf),
    ]);
    expect(clamped.structuredContent).not.toHaveProperty('byteTargetExceeded');
  });

  it('resumes a 0.6.1 cursor issued at a byte cut at that record, skipping and repeating nothing', async () => {
    /**
     * The cursor 0.6.1 issued for this fixture's first page, which its 64-KiB target
     * cut after the oversized second node (offset 2 of 7). Cursors keep that shape:
     * version 1, the effective query, the topology fingerprint, an absolute offset.
     */
    const CURSOR_0_6_1 =
      'eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6eyJsZWkiOiJCWVRFQ1VUUk9PVDAwMDAwMDAwMCIsImRpcmVjdGlvbiI6ImNoaWxkcmVuIiwiZGVwdGgiOjEsInNjcmVlbk5vZGVzIjp0cnVlLCJsaW1pdCI6NTB9LCJ0b3BvbG9neSI6IjliZjA1MmQxZTk4MWM4YTllMGU4NjY0M2E5OTZlMmM1NmQ0NjcyNzJjZjE4MjQ0YzdhYzI0ZjZkNWZkYjE0MDQiLCJvZmZzZXQiOjJ9';
    const root = lei('BYTECUTROOT');
    const children = [0, 1, 2].map((i) => lei(`BYTECUTC${i}`));
    expect(JSON.parse(Buffer.from(CURSOR_0_6_1, 'base64url').toString())).toEqual({
      version: 1,
      query: { lei: root, direction: 'children', depth: 1, screenNodes: true, limit: 50 },
      topology: '9bf052d1e981c8a9e0e86643a996e2c56d467272cf18244c7ac24f6d5fdb1404',
      offset: 2,
    });
    await global.service.ingestLeiEntities([
      entity(root, 'Byte Cut Root'),
      entity(children[0]!, 'Z'.repeat(40_000)),
      entity(children[1]!, 'Byte Cut Child One'),
      entity(children[2]!, 'Byte Cut Child Two'),
    ]);
    await global.service.ingestLeiRelationships(children.map((id) => relationship(id, root)));
    const query = { lei: root, direction: 'children', depth: 1, screenNodes: true, limit: 50 };

    const whole = await trace(query);
    expect(whole).toMatchObject({ totalAvailable: 7, hasMore: false, screenedNodeCount: 4 });
    const stream = recordsOf(whole);
    expect(stream).toHaveLength(7);

    const hydration = vi.spyOn(global.service, 'getLeiEntitiesBatch');
    const lookups = vi.spyOn(global.service, 'screenIdentifier');
    const resumed = await trace({ ...query, cursor: CURSOR_0_6_1 });
    // 0.6.1's first page carried records 0–1; the resumed page carries 2–6, once each.
    expect(recordsOf(resumed)).toEqual(stream.slice(2));
    expect([...stream.slice(0, 2), ...recordsOf(resumed)]).toEqual(stream);
    expect(resumed.nodes.map((n) => n.legalName)).toEqual([
      'Byte Cut Child One',
      'Byte Cut Child Two',
    ]);
    expect(resumed).toMatchObject({ hasMore: false, complete: true, screenedNodeCount: 2 });
    expect(resumed).not.toHaveProperty('nextCursor');
    expect(hydration.mock.calls.flatMap((c) => c[0])).toEqual([children[1], children[2]]);
    expect(lookups.mock.calls.map(([input]) => input.value)).toEqual([children[1], children[2]]);
    expectSurfaceParity(resumed);
  });

  it('keeps ultimate-leaf recovery actionable on edge-only and boundary-only pages', async () => {
    await global.service.ingestLeiRelationships([relationship(PARENT, MISSING)]);
    const query = { lei: ROOT, direction: 'parents', depth: 5, limit: 1, screenNodes: true };
    const pages = [await trace(query)];
    while (pages.at(-1)?.hasMore)
      pages.push(await trace({ ...query, cursor: pages.at(-1)?.nextCursor }));
    expect(pages.map((p) => [p.nodes.length, p.edges.length, p.boundaries.length])).toEqual([
      [1, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]);
    for (const page of pages) {
      const text = render(page);
      expect(text).toContain('only through an ultimate-parent link, which is not followed');
      expect(text).not.toContain('Re-run with a higher depth');
      expect(text).not.toContain('A higher depth');
      expect(page).toMatchObject({
        screeningStatus: 'screened',
        truncationReasons: expect.arrayContaining(['ultimate_leaf']),
      });
    }
    const boundary = pages.at(-1)!.boundaries[0]!;
    const branch = await trace({
      lei: boundary.lei,
      direction: boundary.direction,
      depth: boundary.depth,
      screenNodes: true,
    });
    expect(branch.nodes.some((n) => n.lei === MISSING)).toBe(true);
    expect(pages.at(-1)).toMatchObject({ hasMore: false, screenedNodeCount: 0 });
  });

  it('probes both sides of an ultimate-only leaf without changing parents-side placement', async () => {
    const root = lei('DUALROOT');
    const leaf = lei('DUALLEAF');
    const omitted = lei('DUALOMITTED');
    await global.service.ingestLeiEntities([entity(root, 'Dual Root'), entity(leaf, 'Dual Leaf')]);
    await global.service.ingestLeiRelationships([
      relationship(root, leaf, ULT),
      relationship(leaf, root, ULT),
      relationship(omitted, leaf),
    ]);
    const result = await trace({ lei: root, direction: 'both', depth: 3 });
    expect(
      result.nodes.map((n) => ({
        lei: n.lei,
        depth: n.depth,
        role: n.role,
        reachedVia: n.reachedVia,
      })),
    ).toEqual([
      { lei: root, depth: 0, role: 'root', reachedVia: undefined },
      { lei: leaf, depth: 1, role: 'parent', reachedVia: 'ultimate' },
    ]);
    expect(result.boundaries).toEqual([
      { lei: leaf, direction: 'children', reason: 'ultimate_leaf', depth: 3 },
    ]);
    expect(result).toMatchObject({ complete: false, truncated: true, hasMore: false });
    const boundary = result.boundaries[0]!;
    const resumed = await trace({
      lei: boundary.lei,
      direction: boundary.direction,
      depth: boundary.depth,
    });
    expect(resumed.nodes.map((n) => n.lei)).toEqual([leaf, omitted, root]);
    expect(resumed.missingEntityLeis).toEqual([omitted]);
  });

  it('enforces default and maximum record counts with a visible clamp notice', async () => {
    const children = Array.from({ length: 120 }, (_, i) =>
      lei(`CHILD${String(i).padStart(3, '0')}`),
    );
    await global.service.ingestLeiRelationships(children.map((id) => relationship(id, ROOT)));
    const initial = await trace({ lei: ROOT, direction: 'children' });
    expect(initial.nodes).toHaveLength(50);
    expect(initial.totalAvailable).toBe(241);
    const capped = await runToolContract(traceOwnershipTool, {
      lei: ROOT,
      direction: 'children',
      limit: 500,
    });
    const domain = traceOwnershipTool.output.parse(capped.structuredContent);
    expect(domain.nodes).toHaveLength(100);
    expect(capped.structuredContent).toMatchObject({
      notice: 'Requested limit 500 clamped to 100 records.',
    });
    const text = capped.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    expect(text).toContain('\n\n> Requested limit 500 clamped to 100 records.');
    expect(capped.structuredContent).not.toHaveProperty('byteTargetExceeded');
    expect(text).not.toContain('byteTargetExceeded');
    expect(() => traceOwnershipTool.input.parse({ lei: ROOT, limit: 0 })).toThrow();
  });
});

describe('sanctions_trace_ownership walk sides and ultimate edges (issues #38, #58)', () => {
  let global: SeededService;

  beforeEach(async () => {
    global = await seededGlobalService();
  });

  afterEach(async () => {
    await global.cleanup();
  });

  const trace = (input: Record<string, unknown>) =>
    traceOwnershipTool.handler(traceOwnershipTool.input.parse(input), ctx());
  type Trace = Awaited<ReturnType<typeof trace>>;
  const nodeOf = (result: Trace, id: string) => result.nodes.find((node) => node.lei === id);
  /** depth, role, and the ultimate flag of every node, keyed by LEI. */
  const placement = (result: Trace) =>
    Object.fromEntries(
      result.nodes.map((node) => [
        node.lei,
        `${node.role} ${node.depth}${node.reachedVia ? ` ${node.reachedVia}` : ''}`,
      ]),
    );
  const expectEdgesJoinNodes = (result: Trace) => {
    const ids = new Set(result.nodes.map((node) => node.lei));
    for (const edge of result.edges) {
      expect([ids.has(edge.childLei), ids.has(edge.parentLei)]).toEqual([true, true]);
    }
  };
  const seed = async (names: Record<string, string>, rows: NormalizedLeiRelationship[]) => {
    await global.service.ingestLeiEntities(
      Object.entries(names).map(([id, name]) => entity(id, name)),
    );
    await global.service.ingestLeiRelationships(rows);
  };

  // Apple-shaped group: the head directly owns AOIL and CHILE, AOIL owns SOUTH
  // ASIA, SOUTH ASIA owns JAPAN, and every member's ultimate parent is the head.
  const HEAD = lei('APPLEINC');
  const AOIL = lei('AOIL');
  const CHILE = lei('APPLECHILE');
  const ASIA = lei('APPLESOUTHASIA');
  const JAPAN = lei('APPLEJAPAN');
  const seedGroup = () =>
    seed(
      {
        [HEAD]: 'Apple Inc.',
        [AOIL]: 'Apple Operations International Limited',
        [CHILE]: 'Apple Chile Comercial Limitada',
        [ASIA]: 'Apple South Asia Pte. Ltd.',
        [JAPAN]: 'Apple Japan',
      },
      [
        // Ultimate rows first, so a children query meets each one before the direct row.
        relationship(AOIL, HEAD, ULT),
        relationship(CHILE, HEAD, ULT),
        relationship(ASIA, HEAD, ULT),
        relationship(JAPAN, HEAD, ULT),
        relationship(AOIL, HEAD),
        relationship(CHILE, HEAD),
        relationship(ASIA, AOIL),
        relationship(JAPAN, ASIA),
      ],
    );

  it('walks only up from the root on the parents side of both, never into siblings', async () => {
    const CANADA = lei('APPLECANADA');
    const UK = lei('APPLEUK');
    await seedGroup();
    await seed({ [CANADA]: 'Apple Canada Inc.', [UK]: 'Apple (UK) Limited' }, [
      relationship(CANADA, HEAD),
      relationship(CANADA, HEAD, ULT),
      relationship(UK, AOIL),
      relationship(UK, HEAD, ULT),
    ]);

    for (const depth of [1, 2]) {
      const result = await trace({ lei: CANADA, direction: 'both', depth });
      expect(placement(result)).toEqual({ [CANADA]: 'root 0', [HEAD]: 'parent 1' });
      expect(result.edges).toHaveLength(2);
      expectEdgesJoinNodes(result);
      // The head's other children are beside the root, not past the depth.
      expect(result).toMatchObject({ complete: true, truncated: false, missingEntityLeis: [] });
    }

    const screened = await trace({ lei: CANADA, direction: 'both', depth: 2, screenNodes: true });
    expect(screened.screenedNodeCount).toBe(screened.nodes.length);
    expect(screened.nodes.every((node) => node.sanctionsScreen !== undefined)).toBe(true);
  });

  it("walks only down on the children side of both, never into a descendant's other parents", async () => {
    const UMBRELLA = lei('UMBRELLAFUND');
    const SUBFUND = lei('SUBFUND');
    const MANAGER = lei('FUNDMANAGER');
    const OTHER_FUND = lei('OTHERFUND');
    const CONSOLIDATOR = lei('CONSOLIDATOR');
    await seed(
      {
        [UMBRELLA]: 'Umbrella Fund SICAV',
        [SUBFUND]: 'Umbrella Fund SICAV - Global Equity',
        [MANAGER]: 'Fund Manager S.A.',
        [OTHER_FUND]: 'Other Managed Fund',
        [CONSOLIDATOR]: 'Consolidating Parent AG',
      },
      [
        relationship(SUBFUND, UMBRELLA, 'IS_SUBFUND_OF'),
        relationship(SUBFUND, MANAGER, 'IS_FUND-MANAGED_BY'),
        relationship(OTHER_FUND, MANAGER, 'IS_FUND-MANAGED_BY'),
        relationship(SUBFUND, CONSOLIDATOR),
      ],
    );

    const result = await trace({ lei: UMBRELLA, direction: 'both', depth: 2 });

    expect(placement(result)).toEqual({ [UMBRELLA]: 'root 0', [SUBFUND]: 'child 1' });
    expect(result.edges).toEqual([
      {
        childLei: SUBFUND,
        parentLei: UMBRELLA,
        relationshipType: 'IS_SUBFUND_OF',
        relationshipStatus: 'ACTIVE',
      },
    ]);
    expect(result).toMatchObject({ complete: true, truncated: false });
    // Its own parent rows are read for its status, without walking them.
    expect(nodeOf(result, SUBFUND)?.parentStatus).toEqual({
      direct: { status: 'relationship' },
      ultimate: { status: 'none' },
    });
    // That published direct parent is not in this graph, and content[] says so.
    expect(render(result)).toContain(
      '· parents — direct: relationship (parent not in this graph); ultimate: none published',
    );

    // The same fund's manager, umbrella, and consolidator are one hop up a parents walk.
    const up = await trace({ lei: SUBFUND, direction: 'parents', depth: 1 });
    expect(placement(up)).toEqual({
      [SUBFUND]: 'root 0',
      [UMBRELLA]: 'parent 1',
      [MANAGER]: 'parent 1',
      [CONSOLIDATOR]: 'parent 1',
    });
  });

  it('returns a node both walks reach once, with the parents role, whatever the row order', async () => {
    const A = lei('CYCLEA');
    const B = lei('CYCLEB');
    await seed({ [A]: 'Cycle A Holdings', [B]: 'Cycle B Holdings' }, [
      relationship(B, A),
      relationship(A, B),
    ]);
    for (const root of [A, B]) {
      const other = root === A ? B : A;
      const result = await trace({ lei: root, direction: 'both', depth: 3 });
      expect(placement(result)).toEqual({ [root]: 'root 0', [other]: 'parent 1' });
      expect(result.edges).toHaveLength(2);
      expect(result).toMatchObject({ complete: true, truncated: false });
    }
  });

  it('counts depth over every relationship type but the ultimate one, flagging what only it reaches', async () => {
    await seedGroup();

    const two = await trace({ lei: HEAD, direction: 'children', depth: 2 });
    expect(placement(two)).toEqual({
      [HEAD]: 'root 0',
      [AOIL]: 'child 1',
      [CHILE]: 'child 1',
      [ASIA]: 'child 2',
      // Two direct links below the depth; only its ultimate edge reaches it here.
      [JAPAN]: 'child 1 ultimate',
    });
    expectEdgesJoinNodes(two);
    expect(two.edges).toHaveLength(7);
    // JAPAN's direct link from ASIA lies past the depth, so the graph is cut off.
    expect(two).toMatchObject({ complete: false, truncated: true });

    const three = await trace({ lei: HEAD, direction: 'children', depth: 3 });
    expect(placement(three)).toEqual({
      [HEAD]: 'root 0',
      [AOIL]: 'child 1',
      [CHILE]: 'child 1',
      [ASIA]: 'child 2',
      [JAPAN]: 'child 3',
    });
    expect(three.edges).toHaveLength(8);
    expect(three).toMatchObject({ complete: true, truncated: false });
  });

  it('places the ultimate parent at its direct-chain depth on a parents walk', async () => {
    await seedGroup();

    const five = await trace({ lei: JAPAN, direction: 'parents', depth: 5 });
    expect(placement(five)).toEqual({
      [JAPAN]: 'root 0',
      [ASIA]: 'parent 1',
      [AOIL]: 'parent 2',
      [HEAD]: 'parent 3',
    });
    expect(five.edges).toHaveLength(6);
    expect(five).toMatchObject({ complete: true, truncated: false });
    expect(nodeOf(five, HEAD)?.parentStatus).toEqual({
      direct: { status: 'none' },
      ultimate: { status: 'none' },
    });

    const two = await trace({ lei: JAPAN, direction: 'parents', depth: 2 });
    expect(placement(two)).toEqual({
      [JAPAN]: 'root 0',
      [ASIA]: 'parent 1',
      [HEAD]: 'parent 1 ultimate',
      [AOIL]: 'parent 2',
    });
    expectEdgesJoinNodes(two);
    // AOIL's direct link to HEAD is beyond the depth, though HEAD is shown flagged.
    expect(two).toMatchObject({ complete: false, truncated: true });
    // A flagged node short of the depth limit still carries its parent status.
    expect(nodeOf(two, HEAD)?.parentStatus).toEqual({
      direct: { status: 'none' },
      ultimate: { status: 'none' },
    });
  });

  it('returns an ultimate-only parent as an unwalked leaf, and never reads that edge as truncation', async () => {
    // The fixture's ROOT → PARENT row is ultimate-only, like 13,675 real entities,
    // and PARENT publishes no parent of its own.
    for (const depth of [1, 3]) {
      const result = await trace({ lei: ROOT, direction: 'parents', depth });
      expect(placement(result)).toEqual({ [ROOT]: 'root 0', [PARENT]: 'parent 1 ultimate' });
      expect(result).toMatchObject({ complete: true, truncated: false });
    }
  });

  it("reports a boundary node's ultimate row to an entity the graph does not return as truncation", async () => {
    // The parent's direct chain is broken: only its ultimate row links it on.
    const START = lei('EDGEROOT');
    const MIDDLE = lei('EDGEPARENT');
    const TOP = lei('EDGEULTIMATE');
    await seed({ [START]: 'Edge Root', [MIDDLE]: 'Edge Parent', [TOP]: 'Edge Ultimate' }, [
      relationship(START, MIDDLE),
      relationship(MIDDLE, TOP, ULT),
    ]);

    const one = await trace({ lei: START, direction: 'parents', depth: 1 });
    expect(placement(one)).toEqual({ [START]: 'root 0', [MIDDLE]: 'parent 1' });
    expect(one).toMatchObject({ complete: false, truncated: true, missingEntityLeis: [] });

    // One hop more returns that entity, as a flagged leaf.
    const two = await trace({ lei: START, direction: 'parents', depth: 2 });
    expect(placement(two)).toEqual({
      [START]: 'root 0',
      [MIDDLE]: 'parent 1',
      [TOP]: 'parent 2 ultimate',
    });
    expectEdgesJoinNodes(two);
    expect(two).toMatchObject({ complete: true, truncated: false });
  });

  it("reads a boundary node's ultimate row to a returned node as no truncation", async () => {
    // The root's ultimate parent is shown already, so the parent's row to it adds no entity.
    const START = lei('SHORTROOT');
    const MIDDLE = lei('SHORTPARENT');
    const TOP = lei('SHORTULTIMATE');
    await seed({ [START]: 'Short Root', [MIDDLE]: 'Short Parent', [TOP]: 'Short Ultimate' }, [
      relationship(START, MIDDLE),
      relationship(START, TOP, ULT),
      relationship(MIDDLE, TOP, ULT),
    ]);

    const one = await trace({ lei: START, direction: 'parents', depth: 1 });
    expect(placement(one)).toEqual({
      [START]: 'root 0',
      [MIDDLE]: 'parent 1',
      [TOP]: 'parent 1 ultimate',
    });
    expect(one).toMatchObject({ complete: true, truncated: false });
  });

  it("reports a flagged parent's unwalked direct parent as truncation, at every depth", async () => {
    // JLT-shaped: the root's direct chain is broken (no direct-parent row), and
    // its ultimate parent has a direct parent of its own the walk never takes.
    await seed({ [GRANDPARENT]: 'Grandparent Holdings' }, [relationship(PARENT, GRANDPARENT)]);

    const three = await trace({ lei: ROOT, direction: 'parents', depth: 3, screenNodes: true });
    expect(placement(three)).toEqual({ [ROOT]: 'root 0', [PARENT]: 'parent 1 ultimate' });
    expect(three.edges).toEqual([
      {
        childLei: ROOT,
        parentLei: PARENT,
        relationshipType: ULT,
        relationshipStatus: 'ACTIVE',
      },
    ]);
    expectEdgesJoinNodes(three);
    // GRANDPARENT owns PARENT and is not shown: the graph is a partial view.
    expect(three).toMatchObject({ complete: false, truncated: true, missingEntityLeis: [] });
    // Its own parents are read for its status, never walked.
    expect(nodeOf(three, PARENT)?.parentStatus).toEqual({
      direct: { status: 'relationship' },
      ultimate: { status: 'none' },
    });
    // A flagged node is screened like any other.
    expect(nodeOf(three, PARENT)?.sanctionsScreen).toBeDefined();
    expect(three.screenedNodeCount).toBe(2);
    const text = render(three);
    expect(text).toMatch(/Testland Holdings PLC.*reached only through an ultimate-parent link/);
    expect(text).toContain('**Graph coverage:** incomplete');
    expect(text).toContain(
      '- Truncated: more links are loaded than this graph shows, past the requested depth or beyond a node reached only through an ultimate-parent link, which is not followed.',
    );
    expect(text).not.toContain('Truncated at the requested depth');

    // At the depth limit the flagged leaf carries no status, and still reports what it hides.
    const one = await trace({ lei: ROOT, direction: 'parents', depth: 1 });
    expect(placement(one)).toEqual({ [ROOT]: 'root 0', [PARENT]: 'parent 1 ultimate' });
    expect(nodeOf(one, PARENT)?.parentStatus).toBeUndefined();
    expect(one).toMatchObject({ complete: false, truncated: true });
  });

  it("reports a flagged child's unwalked children as truncation, and a flagged leaf's shown link as none", async () => {
    // HEAD's direct child AOIL; ORPHAN reaches HEAD only through its ultimate row
    // (its direct parent is outside the group) and owns ORPHAN_SUB directly.
    const ORPHAN = lei('ORPHAN');
    const ORPHAN_SUB = lei('ORPHANSUB');
    const OUTSIDER = lei('OUTSIDER');
    await seed(
      {
        [HEAD]: 'Apple Inc.',
        [AOIL]: 'Apple Operations International Limited',
        [ORPHAN]: 'Orphan Subsidiary',
        [ORPHAN_SUB]: 'Orphan Subsidiary Two',
        [OUTSIDER]: 'Outside Holdings',
      },
      [
        relationship(AOIL, HEAD),
        relationship(AOIL, HEAD, ULT),
        relationship(ORPHAN, HEAD, ULT),
        relationship(ORPHAN, OUTSIDER),
        relationship(ORPHAN_SUB, ORPHAN),
      ],
    );

    const down = await trace({ lei: HEAD, direction: 'children', depth: 3 });
    expect(placement(down)).toEqual({
      [HEAD]: 'root 0',
      [AOIL]: 'child 1',
      [ORPHAN]: 'child 1 ultimate',
    });
    expectEdgesJoinNodes(down);
    // AOIL owns nothing, so only ORPHAN's unwalked child cuts the graph off.
    expect(down).toMatchObject({ complete: false, truncated: true });

    // A flagged parent whose only parent link joins two shown nodes hides nothing.
    const UP = lei('UPROOT');
    const MID = lei('UPMID');
    const TOP = lei('UPTOP');
    const ULTIMATE_PARENT = lei('UPULTIMATE');
    await seed(
      {
        [UP]: 'Up Root',
        [MID]: 'Up Middle',
        [TOP]: 'Up Top',
        [ULTIMATE_PARENT]: 'Up Ultimate',
      },
      [
        relationship(UP, MID),
        relationship(MID, TOP),
        relationship(UP, ULTIMATE_PARENT, ULT),
        relationship(ULTIMATE_PARENT, MID),
      ],
    );
    const up = await trace({ lei: UP, direction: 'parents', depth: 2 });
    expect(placement(up)).toEqual({
      [UP]: 'root 0',
      [MID]: 'parent 1',
      [ULTIMATE_PARENT]: 'parent 1 ultimate',
      [TOP]: 'parent 2',
    });
    expect(up.edges.map((edge) => `${edge.childLei}>${edge.parentLei}`)).toContain(
      `${ULTIMATE_PARENT}>${MID}`,
    );
    expect(up).toMatchObject({ complete: true, truncated: false });
  });
});

describe('sanctions_trace_ownership fund links', () => {
  let global: SeededService;

  // A bank that consolidates SUB (which consolidates DEEP), MANAGER, and OWNED, and has
  // a BRANCH. MANAGER runs an umbrella, its sub-fund, and a fund with no Level 1 record;
  // a feeder and an SPV hang from the sub-fund. STRAY's only consolidation link is its
  // ultimate one, and it has a subsidiary.
  const BANK = lei('FLBANK');
  const SUB = lei('FLSUB');
  const DEEP = lei('FLDEEP');
  const MANAGER = lei('FLMANAGER');
  const OWNED = lei('FLOWNED');
  const BRANCH = lei('FLBRANCH');
  const UMBRELLA = lei('FLUMBRELLA');
  const SUBFUND = lei('FLSUBFUND');
  const FEEDERFUND = lei('FLFEEDER');
  const SPV = lei('FLSPV');
  const NORECORD = lei('FLNORECORD');
  const STRAY = lei('FLSTRAY');
  const STRAYSUB = lei('FLSTRAYSUB');
  const FUND_TYPES = [MANAGED, SUBFUND_OF, FEEDER];

  beforeEach(async () => {
    global = await seededGlobalService();
    await global.service.ingestLeiEntities([
      entity(BANK, 'Quillfeather Bank'),
      entity(SUB, 'Quillfeather Leasing'),
      entity(DEEP, 'Quillfeather Leasing Iberia'),
      entity(MANAGER, 'Quillfeather Asset Management'),
      entity(OWNED, 'Quillfeather Seed Fund'),
      entity(BRANCH, 'Quillfeather Bank Oslo Branch'),
      entity(UMBRELLA, 'Quillfeather Funds SICAV'),
      entity(SUBFUND, 'Quillfeather Funds SICAV Bonds'),
      entity(FEEDERFUND, 'Quillfeather Bonds Feeder'),
      entity(SPV, 'Quillfeather Bonds SPV'),
      entity(STRAY, 'Quillfeather Overseas'),
      entity(STRAYSUB, 'Quillfeather Overseas Trading'),
    ]);
    await global.service.ingestLeiRelationships([
      relationship(SUB, BANK),
      relationship(SUB, BANK, ULT),
      relationship(DEEP, SUB),
      relationship(DEEP, BANK, ULT),
      // A fund link that is a shorter way to DEEP than its consolidation chain.
      relationship(DEEP, BANK, MANAGED),
      relationship(MANAGER, BANK),
      relationship(MANAGER, BANK, ULT),
      relationship(OWNED, BANK),
      relationship(OWNED, BANK, MANAGED),
      relationship(BRANCH, BANK, BRANCH_OF),
      relationship(UMBRELLA, MANAGER, MANAGED),
      relationship(SUBFUND, UMBRELLA, SUBFUND_OF),
      relationship(SUBFUND, MANAGER, MANAGED),
      relationship(NORECORD, MANAGER, MANAGED),
      relationship(FEEDERFUND, SUBFUND, FEEDER),
      relationship(SPV, SUBFUND),
      relationship(STRAY, BANK, ULT),
      relationship(STRAY, BANK, MANAGED),
      relationship(STRAYSUB, STRAY),
    ]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await global.cleanup();
  });

  const trace = (input: Record<string, unknown>) =>
    traceOwnershipTool.handler(traceOwnershipTool.input.parse(input), ctx());
  type Trace = Awaited<ReturnType<typeof trace>>;
  /** Every page of a trace, in order. */
  const pagesOf = async (input: Record<string, unknown>): Promise<Trace[]> => {
    const pages = [await trace(input)];
    while (pages.at(-1)?.hasMore)
      pages.push(await trace({ ...input, cursor: pages.at(-1)?.nextCursor }));
    return pages;
  };
  const placement = (result: Trace) =>
    Object.fromEntries(
      result.nodes.map((node) => [
        node.lei,
        `${node.role} ${node.depth}${node.reachedVia ? ` ${node.reachedVia}` : ''}`,
      ]),
    );
  const edgeKeys = (result: Trace) =>
    result.edges.map((edge) => `${edge.childLei}|${edge.parentLei}|${edge.relationshipType}`);
  const noticeOf = async (input: Record<string, unknown>) => {
    const result = await runToolContract(traceOwnershipTool, input as never);
    const notice = (result.structuredContent as { notice?: string }).notice;
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    // Both surfaces carry the notice, or neither does.
    if (notice) expect(text).toContain(`> ${notice}`);
    else expect(text).not.toContain('includeFundLinks false left out');
    return notice;
  };
  const payloadOf = (cursor: string | undefined) =>
    JSON.parse(Buffer.from(cursor ?? '', 'base64url').toString());
  const encode = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString('base64url');

  it('follows every link type by default, and says nothing of the setting', async () => {
    const query = { lei: BANK, direction: 'children', depth: 5 };
    const result = await trace(query);
    expect(placement(result)).toEqual({
      [BANK]: 'root 0',
      [SUB]: 'child 1',
      [DEEP]: 'child 1',
      [MANAGER]: 'child 1',
      [OWNED]: 'child 1',
      [BRANCH]: 'child 1',
      [STRAY]: 'child 1',
      [UMBRELLA]: 'child 2',
      [SUBFUND]: 'child 2',
      [NORECORD]: 'child 2',
      [STRAYSUB]: 'child 2',
      [FEEDERFUND]: 'child 3',
      [SPV]: 'child 3',
    });
    expect(result.edges).toHaveLength(19);
    expect(result).toMatchObject({ boundaries: [], missingEntityCount: 1 });

    expect(await trace({ ...query, includeFundLinks: true })).toEqual(result);
    const shallow = await trace({ ...query, depth: 2 });
    expect(shallow.boundaries).toEqual([
      { lei: SUBFUND, direction: 'children', reason: 'depth_limit', depth: 2 },
      { lei: UMBRELLA, direction: 'children', reason: 'depth_limit', depth: 2 },
    ]);
    for (const page of [result, shallow]) {
      expect(JSON.stringify(page)).not.toContain('includeFundLinks');
      expect(render(page)).not.toMatch(/fund links/i);
    }
  });

  it('resumes a 0.9.5 cursor over a graph with boundaries, and still writes that cursor', async () => {
    // What 0.9.5 issued for this graph's third page of 7, which leaves 8 of its 29 records.
    const CURSOR_0_9_5 =
      'eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6eyJsZWkiOiJGTEJBTkswMDAwMDAwMDAwMDAwMCIsImRpcmVjdGlvbiI6ImNoaWxkcmVuIiwiZGVwdGgiOjIsInNjcmVlbk5vZGVzIjpmYWxzZSwibGltaXQiOjd9LCJ0b3BvbG9neSI6IjBjOGJlZjRlMDc2NzA5OTdiYmMzMDAwMGIyNjdkYjE0OTI2Y2RmOWUxMzhjYjVjNGNhMWNkOGIwYmUwMGU4ODkiLCJvZmZzZXQiOjIxfQ';
    const query = { lei: BANK, direction: 'children', depth: 2, limit: 7 };
    const pages = await pagesOf(query);
    expect(pages.map((page) => page.nextCursor)[2]).toBe(CURSOR_0_9_5);
    expect((await trace({ ...query, includeFundLinks: true })).nextCursor).toBe(
      pages[0]?.nextCursor,
    );
    const resumed = await trace({ ...query, cursor: CURSOR_0_9_5 });
    expect(resumed).toEqual(pages[3]);
    expect(resumed).toMatchObject({ totalAvailable: 29, hasMore: true });
    expect([resumed.edges.length, resumed.boundaries.length]).toEqual([6, 1]);
    await expect(
      trace({ ...query, includeFundLinks: false, cursor: CURSOR_0_9_5 }),
    ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
  });

  it('leaves out fund links and what only they reach, and keeps a consolidated fund and a branch', async () => {
    const result = await trace({
      lei: BANK,
      direction: 'children',
      depth: 5,
      includeFundLinks: false,
    });
    expect(placement(result)).toEqual({
      [BANK]: 'root 0',
      [SUB]: 'child 1',
      [MANAGER]: 'child 1',
      [OWNED]: 'child 1',
      [BRANCH]: 'child 1',
      // The shorter way to each of these was a fund link.
      [DEEP]: 'child 2',
      [STRAY]: 'child 1 ultimate',
    });
    expect(edgeKeys(result)).toEqual(
      [
        `${BRANCH}|${BANK}|${BRANCH_OF}`,
        `${DEEP}|${BANK}|${ULT}`,
        `${DEEP}|${SUB}|${DIRECT}`,
        `${MANAGER}|${BANK}|${DIRECT}`,
        `${MANAGER}|${BANK}|${ULT}`,
        `${OWNED}|${BANK}|${DIRECT}`,
        `${STRAY}|${BANK}|${ULT}`,
        `${SUB}|${BANK}|${DIRECT}`,
        `${SUB}|${BANK}|${ULT}`,
      ].sort(),
    );
    // NORECORD is not in this graph, so nothing is missing from it.
    expect(result).toMatchObject({
      includeFundLinks: false,
      missingEntityCount: 0,
      truncationReasons: ['ultimate_leaf'],
      boundaries: [
        {
          lei: STRAY,
          direction: 'children',
          reason: 'ultimate_leaf',
          depth: 5,
          includeFundLinks: false,
        },
      ],
    });
    expect(render(result)).toContain(
      '**Fund links:** left out (includeFundLinks: false), with every entity that only a link between a fund and its manager, umbrella fund, or master fund reaches.',
    );
  });

  it('reads a graph as complete without the fund links, and content[] never says none was left out', async () => {
    // SPV is consolidated by the sub-fund, whose own links up are all fund links.
    const query = { lei: SPV, direction: 'parents', depth: 1 };
    const all = await trace(query);
    expect(all).toMatchObject({ complete: false, truncationReasons: ['depth_limit'] });
    const without = await trace({ ...query, includeFundLinks: false });
    expect(placement(without)).toEqual({ [SPV]: 'root 0', [SUBFUND]: 'parent 1' });
    expect(without).toMatchObject({ complete: true, truncated: false, boundaries: [] });
    expect(render(without)).toContain(
      '**Graph coverage:** complete within the loaded relationship data: fund links aside, no link was left out, and every node has a GLEIF record.',
    );
    expect(render(without)).not.toContain('data: no link was left out');

    const unlinked = await trace({ lei: STRAYSUB, direction: 'children', depth: 1 });
    expect(render(unlinked)).toContain('data: no link was left out, and every node');
  });

  it('joins a branch and its head office in both directions', async () => {
    const up = await trace({ lei: BRANCH, direction: 'parents', includeFundLinks: false });
    expect(placement(up)).toEqual({ [BRANCH]: 'root 0', [BANK]: 'parent 1' });
    expect(edgeKeys(up)).toEqual([`${BRANCH}|${BANK}|${BRANCH_OF}`]);
    expect(up.complete).toBe(true);
    // No consolidating parent and no exception: what GLEIF publishes about a branch.
    expect(up.nodes[0]?.parentStatus).toEqual({
      direct: { status: 'none' },
      ultimate: { status: 'none' },
    });
    const down = await trace({ lei: BANK, direction: 'children', includeFundLinks: false });
    expect(placement(down)).toHaveProperty(BRANCH, 'child 1');
  });

  it('continues every boundary with the inputs it gives, reaching all that is left and no fund link', async () => {
    const reached = new Set<string>();
    const types = new Set<string>();
    const pending: Record<string, unknown>[] = [
      { lei: BANK, direction: 'children', depth: 1, includeFundLinks: false },
    ];
    const done = new Set<unknown>();
    while (pending.length > 0) {
      const query = pending.pop()!;
      if (done.has(query.lei)) continue;
      done.add(query.lei);
      const result = await trace(query);
      for (const node of result.nodes) reached.add(node.lei);
      for (const edge of result.edges) types.add(edge.relationshipType);
      for (const { reason: _reason, ...next } of result.boundaries) {
        expect(render(result)).toContain(`sanctions_trace_ownership ${JSON.stringify(next)}`);
        pending.push(next);
      }
    }
    expect([...reached].sort()).toEqual(
      [BANK, SUB, DEEP, MANAGER, OWNED, BRANCH, STRAY, STRAYSUB].sort(),
    );
    expect([...types].sort()).toEqual([DIRECT, BRANCH_OF, ULT]);
    // The asset manager's only links down are fund links, so it is no boundary.
    expect(done).toEqual(new Set([BANK, SUB, STRAY]));
  });

  it('pages a trace without fund links by its own cursor, screening only the nodes it keeps', async () => {
    await global.service.ingestDesignations([
      {
        id: 'un:FL-1',
        source: 'un',
        sourceEntryId: 'FL-1',
        entityType: 'organization',
        primaryName: 'Quillfeather Leasing Iberia',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
    ]);
    const query = {
      lei: BANK,
      direction: 'children',
      depth: 5,
      includeFundLinks: false,
      screenNodes: true,
    };
    const whole = await trace(query);
    const pages = await pagesOf({ ...query, limit: 3 });
    expect(
      pages.map((page) => [page.nodes.length, page.edges.length, page.boundaries.length]),
    ).toEqual([
      [3, 0, 0],
      [3, 0, 0],
      [1, 2, 0],
      [0, 3, 0],
      [0, 3, 0],
      [0, 1, 1],
    ]);
    expect(pages.flatMap((page) => page.nodes)).toEqual(whole.nodes);
    expect(pages.flatMap((page) => page.edges)).toEqual(whole.edges);
    expect(pages.flatMap((page) => page.boundaries)).toEqual(whole.boundaries);
    expect(pages.map((page) => page.screenedNodeCount)).toEqual([3, 3, 1, 0, 0, 0]);
    // DEEP is two levels down without its fund link, so it comes last of the nodes.
    expect(pages[2]?.nodes[0]).toMatchObject({
      lei: DEEP,
      sanctionsHits: [{ sourceEntryId: 'FL-1' }],
    });
    for (const page of pages) {
      expect(page.includeFundLinks).toBe(false);
      const text = render(page);
      expect(text).toContain('**Fund links:** left out (includeFundLinks: false)');
      if (page.nextCursor) {
        expect(payloadOf(page.nextCursor).query).toEqual({ ...query, limit: 3 });
        expect(text).toContain(
          `with the same lei, direction, depth, screenNodes and limit, includeFundLinks: false, and cursor: ${page.nextCursor}`,
        );
      }
    }
  });

  it('refuses a cursor from the other mode, and one holding a value no release wrote', async () => {
    const query = { lei: BANK, direction: 'children', limit: 2 };
    const all = await trace(query);
    const without = await trace({ ...query, includeFundLinks: false });
    const invalid = { data: { reason: 'invalid_cursor' } };
    for (const input of [
      { ...query, cursor: without.nextCursor },
      { ...query, includeFundLinks: true, cursor: without.nextCursor },
      { ...query, includeFundLinks: false, cursor: all.nextCursor },
    ]) {
      await expect(trace(input)).rejects.toMatchObject(invalid);
    }
    const issued = payloadOf(all.nextCursor);
    for (const includeFundLinks of [true, null, 'false']) {
      const cursor = encode({ ...issued, query: { ...issued.query, includeFundLinks } });
      for (const mode of [true, false]) {
        await expect(trace({ ...query, includeFundLinks: mode, cursor })).rejects.toMatchObject(
          invalid,
        );
      }
    }
    // Each resumes in the mode that issued it, the default spelled out or left out.
    for (const input of [query, { ...query, includeFundLinks: true }]) {
      expect((await trace({ ...input, cursor: all.nextCursor })).nodes).toHaveLength(2);
    }
    const resumed = await trace({ ...query, includeFundLinks: false, cursor: without.nextCursor });
    expect(resumed.includeFundLinks).toBe(false);
  });

  it('names each traced side whose links to other entities were all fund links', async () => {
    const SELF = lei('FLSELFMANAGED');
    const SELFPLUS = lei('FLSELFPLUS');
    await global.service.ingestLeiEntities([
      entity(SELF, 'Self Managed Fund'),
      entity(SELFPLUS, 'Self And Co Managed Fund'),
    ]);
    await global.service.ingestLeiRelationships([
      relationship(SELF, SELF, MANAGED),
      relationship(SELFPLUS, SELFPLUS, MANAGED),
      relationship(SELFPLUS, MANAGER, MANAGED),
    ]);
    const notice = (id: string, sides: string) =>
      `includeFundLinks false left out every link between ${id} and another entity on its ${sides}, because all of them are fund links. Set it to true to follow them.`;
    const without = (id: string, direction: string) =>
      noticeOf({ lei: id, direction, includeFundLinks: false });

    expect(await without(FEEDERFUND, 'parents')).toBe(notice(FEEDERFUND, 'parents side'));
    expect(await without(UMBRELLA, 'children')).toBe(notice(UMBRELLA, 'children side'));
    expect(await without(UMBRELLA, 'both')).toBe(notice(UMBRELLA, 'parents and children sides'));
    // SUBFUND consolidates SPV, so its children side has a link that stays.
    expect(await without(SUBFUND, 'both')).toBe(notice(SUBFUND, 'parents side'));
    expect(await without(MANAGER, 'both')).toBe(notice(MANAGER, 'children side'));
    expect(await without(SELFPLUS, 'parents')).toBe(notice(SELFPLUS, 'parents side'));

    // A kept link on that side, a side with no link, or only a link to itself: nothing to say.
    for (const [id, direction] of [
      [SUBFUND, 'children'],
      [OWNED, 'parents'],
      [MANAGER, 'parents'],
      [BANK, 'both'],
      [FEEDERFUND, 'children'],
      [SELF, 'parents'],
      [SELF, 'children'],
      [SELF, 'both'],
    ] as const) {
      expect([id, direction, await without(id, direction)]).toEqual([id, direction, undefined]);
    }
    for (const id of [FEEDERFUND, UMBRELLA, SELF]) {
      expect(await noticeOf({ lei: id })).toBeUndefined();
      expect(await noticeOf({ lei: id, includeFundLinks: true })).toBeUndefined();
    }

    // The root alone is still the whole of the graph asked for, on every page of it.
    expect(
      await trace({ lei: FEEDERFUND, direction: 'parents', includeFundLinks: false }),
    ).toMatchObject({ totalAvailable: 1, edges: [], boundaries: [], complete: true });
    const paged = { lei: SUBFUND, limit: 1, includeFundLinks: false };
    const { nextCursor } = await trace(paged);
    expect(await noticeOf({ ...paged, cursor: nextCursor })).toBe(notice(SUBFUND, 'parents side'));
    expect(
      await noticeOf({ lei: UMBRELLA, direction: 'children', limit: 500, includeFundLinks: false }),
    ).toBe(`Requested limit 500 clamped to 100 records. ${notice(UMBRELLA, 'children side')}`);
  });

  it('holds in every direction, at both ends of depth, with and without node screening', async () => {
    const reads = vi.spyOn(global.service, 'getRelationships');
    /** The trace over all its pages, with the relationship rows and lookups one page costs. */
    const run = async (query: Record<string, unknown>) => {
      reads.mockClear();
      const first = await trace(query);
      const rows = await Promise.all(reads.mock.results.map((call) => call.value));
      const cost = { lookups: rows.length, rows: rows.flat().length };
      const pages = first.hasMore ? await pagesOf(query) : [first];
      return {
        pages,
        cost,
        nodes: pages.flatMap((page) => page.nodes),
        edges: pages.flatMap((page) => page.edges),
        boundaries: pages.flatMap((page) => page.boundaries),
      };
    };
    let savedRows = 0;
    for (const root of [BANK, SUBFUND, OWNED, DEEP, BRANCH])
      for (const direction of ['parents', 'children', 'both'])
        for (const depth of [1, 5])
          for (const screenNodes of [false, true]) {
            const query = { lei: root, direction, depth, screenNodes, limit: 4 };
            const all = await run(query);
            const without = await run({ ...query, includeFundLinks: false });
            const kept = new Set(without.nodes.map((node) => node.lei));
            const known = new Set(all.nodes.map((node) => node.lei));
            expect([...kept].filter((id) => !known.has(id))).toEqual([]);
            for (const edge of without.edges) {
              expect(FUND_TYPES).not.toContain(edge.relationshipType);
              expect([kept.has(edge.childLei), kept.has(edge.parentLei)]).toEqual([true, true]);
            }
            expect(without.boundaries.every((b) => b.includeFundLinks === false)).toBe(true);
            expect(without.cost.rows).toBeLessThanOrEqual(all.cost.rows);
            expect(without.cost.lookups).toBeLessThanOrEqual(all.cost.lookups);
            savedRows += all.cost.rows - without.cost.rows;
            for (const page of without.pages) {
              expect(page.includeFundLinks).toBe(false);
              expect(page.screenedNodeCount).toBe(screenNodes ? page.nodes.length : 0);
            }
            expect(JSON.stringify(all.pages)).not.toContain('includeFundLinks');
          }
    expect(savedRows).toBeGreaterThan(0);
  });
});

describe('sanctions_trace_ownership parent status (issue #26)', () => {
  let global: SeededService;
  const DIRECT_EXC = 'DIRECT_ACCOUNTING_CONSOLIDATION_PARENT';
  const ULTIMATE_EXC = 'ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT';
  const FILER = '254900QORVATHNOM0017';

  beforeEach(async () => {
    global = await seededGlobalService();
  });

  afterEach(async () => {
    await global.cleanup();
  });

  const trace = (input: Record<string, unknown>) =>
    traceOwnershipTool.handler(traceOwnershipTool.input.parse(input), ctx());
  const statusOf = (result: Awaited<ReturnType<typeof trace>>, lei: string) =>
    result.nodes.find((node) => node.lei === lei)?.parentStatus;

  it('returns an exception root with its category and every reason, on both surfaces', async () => {
    await global.service.ingestLeiEntities([entity(FILER, 'Spring Trust Nominees Ltd')]);
    await global.service.ingestReportingExceptions([
      { lei: FILER, category: DIRECT_EXC, reasons: ['NATURAL_PERSONS'] },
      { lei: FILER, category: ULTIMATE_EXC, reasons: ['NATURAL_PERSONS', 'NO_KNOWN_PERSON'] },
    ]);

    const result = await trace({ lei: FILER, direction: 'parents', depth: 2 });

    expect(statusOf(result, FILER)).toEqual({
      direct: { status: 'exception', exceptionReasons: ['NATURAL_PERSONS'] },
      ultimate: { status: 'exception', exceptionReasons: ['NATURAL_PERSONS', 'NO_KNOWN_PERSON'] },
    });
    expect(result).toMatchObject({
      reportingExceptionsLoaded: true,
      complete: true,
      truncated: false,
      missingEntityLeis: [],
    });
    const text = render(result);
    expect(text).toContain(
      '· parents — direct: reporting exception (NATURAL_PERSONS); ultimate: reporting exception (NATURAL_PERSONS, NO_KNOWN_PERSON)',
    );
  });

  it('reads none, never exception, for a node with no parent row and no exception', async () => {
    const isolated = '44444444444444444444';
    await global.service.ingestLeiEntities([entity(isolated, 'Isolated Entity')]);

    const result = await trace({ lei: isolated, direction: 'parents' });

    expect(statusOf(result, isolated)).toEqual({
      direct: { status: 'none' },
      ultimate: { status: 'none' },
    });
    expect(render(result)).toContain(
      '· parents — direct: none published; ultimate: none published',
    );
  });

  it('reads unknown, and says so, on a mirror whose exception data was never loaded', async () => {
    const isolated = '44444444444444444444';
    await global.service.ingestLeiEntities([entity(isolated, 'Isolated Entity')]);
    await global.service.ingestReportingExceptions([
      { lei: isolated, category: DIRECT_EXC, reasons: ['NON_PUBLIC'] },
    ]);
    // Rows in the table, but no recorded load: they cannot be trusted as complete.
    await global.service.markLeiReady(3, {});

    const result = await trace({ lei: isolated, direction: 'parents' });

    expect(statusOf(result, isolated)).toEqual({
      direct: { status: 'unknown' },
      ultimate: { status: 'unknown' },
    });
    expect(result.reportingExceptionsLoaded).toBe(false);
    expect(render(result)).toMatch(/reporting exceptions:\*\* not loaded/i);
  });

  it('reports a relationship where a row exists, even with exception data unloaded', async () => {
    await global.service.markLeiReady(2, {});
    const result = await trace({ lei: ROOT, direction: 'parents', depth: 1 });
    expect(statusOf(result, ROOT)).toEqual({
      direct: { status: 'unknown' },
      ultimate: { status: 'relationship' },
    });
  });

  it('gives every walked node its status, and none to the boundary, past the first level', async () => {
    await global.service.ingestLeiEntities([
      entity(GRANDPARENT, 'Grandparent Holdings'),
      entity(ULTIMATE, 'Ultimate Holdings'),
    ]);
    await global.service.ingestLeiRelationships([
      relationship(ROOT, PARENT),
      relationship(PARENT, GRANDPARENT),
      relationship(GRANDPARENT, ULTIMATE),
    ]);
    await global.service.ingestReportingExceptions([
      { lei: PARENT, category: ULTIMATE_EXC, reasons: ['NON_CONSOLIDATING'] },
      { lei: GRANDPARENT, category: ULTIMATE_EXC, reasons: ['NO_LEI'] },
    ]);

    const two = await trace({ lei: ROOT, direction: 'parents', depth: 2 });
    expect(statusOf(two, ROOT)).toEqual({
      direct: { status: 'relationship' },
      ultimate: { status: 'relationship' },
    });
    expect(statusOf(two, PARENT)).toEqual({
      direct: { status: 'relationship' },
      ultimate: { status: 'exception', exceptionReasons: ['NON_CONSOLIDATING'] },
    });
    // Discovered at the depth limit: its parents were never walked.
    expect(statusOf(two, GRANDPARENT)).toBeUndefined();

    const four = await trace({ lei: ROOT, direction: 'parents', depth: 4 });
    expect(statusOf(four, GRANDPARENT)).toEqual({
      direct: { status: 'relationship' },
      ultimate: { status: 'exception', exceptionReasons: ['NO_LEI'] },
    });
    expect(statusOf(four, ULTIMATE)).toEqual({
      direct: { status: 'none' },
      ultimate: { status: 'none' },
    });
    expect(four).toMatchObject({ complete: true, truncated: false });
  });

  it("carries no parent status on a children walk, and walks children's parents on both", async () => {
    const children = await trace({ lei: PARENT, direction: 'children', depth: 2 });
    expect(children.nodes.map((node) => node.lei)).toEqual([PARENT, ROOT]);
    expect(children.nodes.every((node) => node.parentStatus === undefined)).toBe(true);
    expect(render(children)).not.toContain('direct parent:');
    expect(render(children)).not.toContain('parents —');

    const both = await trace({ lei: PARENT, direction: 'both', depth: 2 });
    expect(statusOf(both, ROOT)).toEqual({
      direct: { status: 'none' },
      ultimate: { status: 'relationship' },
    });
  });

  it('keeps an exception out of missingEntityLeis, and a missing node in it', async () => {
    await global.service.ingestLeiRelationships([
      relationship(ROOT, PARENT),
      relationship(PARENT, MISSING),
    ]);
    await global.service.ingestReportingExceptions([
      { lei: MISSING, category: DIRECT_EXC, reasons: ['NATURAL_PERSONS'] },
      { lei: MISSING, category: ULTIMATE_EXC, reasons: ['NATURAL_PERSONS'] },
    ]);

    const result = await trace({ lei: ROOT, direction: 'parents', depth: 5 });

    expect(result.missingEntityLeis).toEqual([MISSING]);
    expect(statusOf(result, MISSING)).toEqual({
      direct: { status: 'exception', exceptionReasons: ['NATURAL_PERSONS'] },
      ultimate: { status: 'exception', exceptionReasons: ['NATURAL_PERSONS'] },
    });
    expect(result).toMatchObject({ complete: false, truncated: false });
  });

  it('leaves the screening disclosure and the caveat unchanged', async () => {
    await global.service.ingestReportingExceptions([
      { lei: ROOT, category: DIRECT_EXC, reasons: ['NATURAL_PERSONS'] },
    ]);
    const result = await trace({ lei: ROOT, direction: 'parents', depth: 1, screenNodes: true });

    expect(result.screeningStatus).toBe('screened');
    expect(result.nodes.every((node) => node.sanctionsScreen !== undefined)).toBe(true);
    expect(result.caveat).toBe(SCREENING_CAVEAT);
    const text = render(result);
    expect(text).toContain('not a clearance');
    expect(text).toContain('direct parent: reporting exception (NATURAL_PERSONS)');
  });
});
