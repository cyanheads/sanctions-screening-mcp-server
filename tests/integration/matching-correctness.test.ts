/**
 * @fileoverview Integration coverage for high-risk screening semantics over a
 * real temporary SQLite mirror: transliteration, name-shape noise, ranking,
 * score floors, cross-source duplicates, and same-source replacement.
 * @module tests/integration/matching-correctness.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SCREENING_CAVEAT } from '@/mcp-server/tools/definitions/_shared.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { resolveEntityTool } from '@/mcp-server/tools/definitions/resolve-entity.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import { parseUk, parseUn } from '@/services/screening/sanctions-ingest.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';
import { tokenize } from '@/services/screening/text-matching.js';
import type { NormalizedDesignation, SourceCode } from '@/services/screening/types.js';
import { SOURCE_CODES } from '@/services/screening/types.js';
import { parseXml } from '@/services/screening/xml.js';
import {
  freshService,
  restartGlobalService,
  type SeededService,
  seededGlobalService,
  seededService,
} from '../services/_helpers.js';

const matchingDesignations: NormalizedDesignation[] = [
  {
    id: 'ofac_sdn:TM-1001',
    source: 'ofac_sdn',
    sourceEntryId: 'TM-1001',
    entityType: 'person',
    primaryName: 'Aleksandr Nikolayevich Petrov',
    payload: {
      aliases: [
        { name: 'Alexander Nikolaevich Petrov', nameType: 'aka' },
        { name: 'A. N. Petrov', nameType: 'aka' },
      ],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  },
  {
    id: 'un:TM-1002',
    source: 'un',
    sourceEntryId: 'TM-1002',
    entityType: 'person',
    primaryName: 'Muhammad Abdallah Al-Qadir',
    payload: {
      aliases: [{ name: 'Mohammed Abdullah al Kader', nameType: 'aka' }],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  },
  {
    id: 'eu:TM-1003',
    source: 'eu',
    sourceEntryId: 'TM-1003',
    entityType: 'person',
    primaryName: "Dr. José María O'Neill-Santos",
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  },
  {
    id: 'uk:TM-1004',
    source: 'uk',
    sourceEntryId: 'TM-1004',
    entityType: 'organization',
    primaryName: 'Atlas Handel GmbH',
    payload: {
      aliases: [{ name: 'Atlas-Handel Gesellschaft', nameType: 'aka' }],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  },
  {
    id: 'ofac_consolidated:TM-1005',
    source: 'ofac_consolidated',
    sourceEntryId: 'TM-1005',
    entityType: 'person',
    primaryName: 'Giorgi Ivanov',
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  },
  // TM-1006 sorts lexicographically before TM-1007, so the terminal designation-id
  // tie-break puts the WEAKER candidate first whenever the two tie on score.
  {
    id: 'ofac_sdn:TM-1006',
    source: 'ofac_sdn',
    sourceEntryId: 'TM-1006',
    entityType: 'person',
    primaryName: 'Nicolas Maduro Guerra',
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  },
  {
    id: 'ofac_sdn:TM-1007',
    source: 'ofac_sdn',
    sourceEntryId: 'TM-1007',
    entityType: 'person',
    primaryName: 'MADURO MOROS Nicolas',
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  },
];

const defaults = {
  entityType: 'any' as const,
  matchMode: 'strict' as const,
  sources: [...SOURCE_CODES],
  limit: 25,
};

describe('screenName name-shape correctness', () => {
  let seeded: SeededService;
  let service: ScreeningService;

  beforeEach(async () => {
    seeded = await seededService();
    service = seeded.service;
    await service.ingestDesignations(matchingDesignations);
    await service.markSanctionsReady(matchingDesignations.length);
  });

  afterEach(async () => {
    await seeded.cleanup();
  });

  it.each([
    ['Aleksander Nikolayevich Petrov', 'TM-1001'],
    ['Jose Maria ONeill Santos', 'TM-1003'],
    ['Atlas Handel LLC', 'TM-1004'],
    ['Atlas Handel Ltd', 'TM-1004'],
    ['Atlas Handel OAO', 'TM-1004'],
  ])('matches the fuzzy variant %j above the configured floor', async (query, entryId) => {
    const result = await service.screenName(
      { ...defaults, query, matchMode: 'fuzzy' },
      createMockContext(),
    );
    const hit = result.hits.find((candidate) => candidate.sourceEntryId === entryId);
    expect(hit?.matchType).toBe('approximate');
    expect(hit?.score).toBeGreaterThanOrEqual(0.85);
    expect(result.hits.findIndex((candidate) => candidate.sourceEntryId === entryId)).toBe(0);
  });

  it('matches an Arabic romanization variant above the configured floor', async () => {
    const result = await service.screenName(
      { ...defaults, query: 'Mohamad Abdulla Al Qadir', matchMode: 'fuzzy' },
      createMockContext(),
    );
    const hit = result.hits.find((candidate) => candidate.sourceEntryId === 'TM-1002');
    expect(hit?.matchType).toBe('approximate');
    expect(hit?.score).toBeGreaterThanOrEqual(0.85);
  });

  it.each([
    ['Petrov Aleksandr', 'strong'],
    ['Aleksandr Petrov', 'strong'],
    ['Jose Maria O Neill Santos', 'strong'],
    ['Atlas Handel', 'strong'],
    ["Dr. José María O'Neill-Santos", 'exact'],
  ] as const)(
    'treats order, patronymic, title, punctuation, and suffix noise: %j',
    async (query, kind) => {
      const result = await service.screenName({ ...defaults, query }, createMockContext());
      expect(result.hits[0]?.matchType).toBe(kind);
    },
  );

  it('matches initials through a published alias without outranking a full exact name', async () => {
    const initials = await service.screenName(
      { ...defaults, query: 'A N Petrov' },
      createMockContext(),
    );
    expect(initials.hits[0]).toMatchObject({
      sourceEntryId: 'TM-1001',
      matchedName: 'A. N. Petrov',
      matchedNameType: 'aka',
      matchType: 'exact',
    });

    const full = await service.screenName(
      { ...defaults, query: 'Aleksandr Nikolayevich Petrov', matchMode: 'fuzzy' },
      createMockContext(),
    );
    expect(full.hits[0]).toMatchObject({ sourceEntryId: 'TM-1001', matchType: 'exact' });
  });

  it('admits a close spelling while rejecting a genuinely different name', async () => {
    const result = await service.screenName(
      { ...defaults, query: 'Aleksander Petrov', matchMode: 'fuzzy' },
      createMockContext(),
    );
    expect(
      result.hits.find((hit) => hit.sourceEntryId === 'TM-1001')?.score,
    ).toBeGreaterThanOrEqual(0.85);
    expect(result.hits.find((hit) => hit.sourceEntryId === 'TM-1005')).toBeUndefined();

    const approximateScores = result.hits
      .filter((hit) => hit.matchType === 'approximate')
      .map((hit) => hit.score ?? 0);
    expect(approximateScores).toEqual([...approximateScores].sort((a, b) => b - a));
  });

  // Both candidates share an exact query token, so both surface score 1.0. Rank —
  // not score — is what separates them: the candidate covering all three query
  // tokens outranks the one covering two.
  it('ranks the full transliteration match above a weaker two-token candidate', async () => {
    const result = await service.screenName(
      { ...defaults, query: 'Nikolas Maduro Moros', matchMode: 'fuzzy' },
      createMockContext(),
    );
    const intendedRank = result.hits.findIndex((hit) => hit.sourceEntryId === 'TM-1007');
    const weakerRank = result.hits.findIndex((hit) => hit.sourceEntryId === 'TM-1006');
    expect(intendedRank).toBe(0);
    expect(weakerRank).toBeGreaterThan(intendedRank);
  });

  it('ranks the Arabic full-name variant above a weaker shared-token fixture', async () => {
    const result = await service.screenName(
      { ...defaults, query: 'Mohamad Abdulla Al Qadir', matchMode: 'fuzzy' },
      createMockContext(),
    );
    const intendedRank = result.hits.findIndex((hit) => hit.sourceEntryId === 'TM-1002');
    const weakerRank = result.hits.findIndex((hit) => hit.sourceEntryId === 'FX-6006');
    expect(intendedRank).toBe(0);
    // `Mohammed Al-Testi` shares only `Mohammed` and the article `al` with the
    // query. It once ranked second at 2/4 coverage; an article no longer counts
    // toward admission (#55), so one shared word of three keeps it out.
    expect(weakerRank).toBe(-1);
  });

  it('separates the tied candidates by coverage while leaving both scores raw', async () => {
    // The doctrine constraint: coverage orders the hits, it is never folded into
    // `score`. Both candidates keep the raw Jaro-Winkler 1.0 their shared exact
    // token earns — the ranking rationale lives in its own field.
    const result = await service.screenName(
      { ...defaults, query: 'Nikolas Maduro Moros', matchMode: 'fuzzy' },
      createMockContext(),
    );
    const intended = result.hits.find((hit) => hit.sourceEntryId === 'TM-1007');
    const weaker = result.hits.find((hit) => hit.sourceEntryId === 'TM-1006');
    expect(intended?.score).toBe(1);
    expect(weaker?.score).toBe(1);
    expect(intended?.queryTokenCoverage).toEqual({ covered: 3, total: 3 });
    expect(weaker?.queryTokenCoverage).toEqual({ covered: 2, total: 3 });
  });

  it('orders every approximate hit by score, then by coverage, then by words matched by sound, then by list and entry ID', async () => {
    const result = await service.screenName(
      { ...defaults, query: 'Nikolas Maduro Moros', matchMode: 'fuzzy' },
      createMockContext(),
    );
    const keys: RankKey[] = result.hits
      .filter((hit) => hit.matchType === 'approximate')
      .map((hit) => [
        -(hit.score ?? 0),
        -(hit.queryTokenCoverage?.covered ?? 0),
        hit.queryTokenCoverage?.phonetic ?? 0,
        hit.source,
        hit.sourceEntryId,
      ]);
    expect(keys).toEqual([...keys].sort(compareRankKeys));
  });
});

/**
 * One hit's ranking key, ascending: negated score, negated coverage, words
 * covered by sound alone, list, entry ID.
 */
type RankKey = [number, number, number, SourceCode, string];

const entryIdCollator = new Intl.Collator('en', { numeric: true });

/**
 * Score, coverage, and sound count, then identity: the list in `SOURCE_CODES` order, the entry
 * ID by numeric collation, then the entry ID by code units, which orders the
 * zero-padded variants numeric collation calls equal.
 */
const compareRankKeys = (a: RankKey, b: RankKey): number =>
  a[0] - b[0] ||
  a[1] - b[1] ||
  a[2] - b[2] ||
  SOURCE_CODES.indexOf(a[3]) - SOURCE_CODES.indexOf(b[3]) ||
  entryIdCollator.compare(a[4], b[4]) ||
  (a[4] < b[4] ? -1 : a[4] > b[4] ? 1 : 0);

/**
 * Nine designations under one name, spread over every list, with entry IDs whose
 * string order and numeric order disagree (`26079`/`2677`, `12`/`3`, `10`/`9`)
 * and a zero-padded pair that numeric collation calls equal (`RUS0251`/`RUS251`).
 * Every screen below ties them on match signal, so only identity orders them.
 */
const identityTies: NormalizedDesignation[] = (
  [
    ['un', '10'],
    ['uk', 'RUS251'],
    ['eu', '12'],
    ['ofac_sdn', '26079'],
    ['un', '9'],
    ['ofac_consolidated', '5'],
    ['uk', 'RUS0251'],
    ['eu', '3'],
    ['ofac_sdn', '2677'],
  ] as const
).map(
  ([source, sourceEntryId]): NormalizedDesignation => ({
    id: `${source}:${sourceEntryId}`,
    source,
    sourceEntryId,
    entityType: 'organization',
    primaryName: 'Lattice Probe Varnok',
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  }),
);

/** Lists in `SOURCE_CODES` order; entry IDs by numeric value, `RUS0251` before `RUS251`. */
const IDENTITY_ORDER = [
  'ofac_sdn:2677',
  'ofac_sdn:26079',
  'ofac_consolidated:5',
  'eu:3',
  'eu:12',
  'uk:RUS0251',
  'uk:RUS251',
  'un:9',
  'un:10',
];

describe('designation identity order for tied hits (issue #60)', () => {
  let standalone: SeededService;

  afterEach(async () => {
    await standalone.cleanup();
  });

  const ingest = async (designations: NormalizedDesignation[]): Promise<ScreeningService> => {
    standalone = await freshService();
    await standalone.service.ingestDesignations(designations);
    await standalone.service.markSanctionsReady(designations.length);
    return standalone.service;
  };

  it.each([
    ['as listed', identityTies],
    ['reversed', [...identityTies].reverse()],
  ])(
    'orders a strict tie by list, then entry ID by numeric value (stored %s)',
    async (_stored, designations) => {
      const service = await ingest(designations);
      const result = await service.screenName(
        { ...defaults, query: 'Lattice Probe Varnok' },
        createMockContext(),
      );
      expect(result.hits.map((hit) => hit.matchType)).toEqual(IDENTITY_ORDER.map(() => 'exact'));
      expect(result.hits.map((hit) => hit.designationId)).toEqual(IDENTITY_ORDER);
    },
  );

  it('orders a fuzzy tie on score and coverage by the same identity key', async () => {
    const service = await ingest(identityTies);
    const result = await service.screenName(
      { ...defaults, query: 'Latice Probe Varnok', matchMode: 'fuzzy' },
      createMockContext(),
    );
    const signals = result.hits.map((hit) => [
      hit.matchType,
      hit.score,
      hit.queryTokenCoverage?.covered,
    ]);
    expect(new Set(signals.map((signal) => JSON.stringify(signal))).size).toBe(1);
    expect(signals[0]?.[0]).toBe('approximate');
    expect(result.hits.map((hit) => hit.designationId)).toEqual(IDENTITY_ORDER);
  });

  it('walks disjoint strict pages that reassemble the identity order', async () => {
    const service = await ingest([...identityTies].reverse());
    const pages = await Promise.all(
      [0, 2, 4, 6, 8].map((offset) =>
        service.screenName(
          { ...defaults, query: 'Lattice Probe Varnok', limit: 2, offset },
          createMockContext(),
        ),
      ),
    );
    expect(pages.flatMap((page) => page.hits.map((hit) => hit.designationId))).toEqual(
      IDENTITY_ORDER,
    );
  });
});

describe('sanctions_screen_name identity order on both surfaces (issue #60)', () => {
  let harness: SeededService;

  afterEach(async () => {
    await harness.cleanup();
  });

  it('lists tied hits in the same identity order in structuredContent and content', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations(identityTies);

    const result = await runToolContract(screenNameTool, { name: 'Lattice Probe Varnok' });
    expect(result.isError).toBeFalsy();
    const { hits } = result.structuredContent as {
      hits: { source: SourceCode; sourceEntryId: string }[];
    };
    expect(hits.map((hit) => `${hit.source}:${hit.sourceEntryId}`)).toEqual(IDENTITY_ORDER);

    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    const rendered = [...text.matchAll(/\(`([a-z_]+)`\) \| \*\*Entry ID:\*\* (\S+)/g)].map(
      ([, source, entryId]) => `${source}:${entryId}`,
    );
    expect(rendered).toEqual(IDENTITY_ORDER);
  });
});

describe('cross-script comparison on both tool surfaces', () => {
  let harness: SeededService;
  afterEach(async () => {
    await harness.cleanup();
  });

  it('pages published names with approximate scores and retains strict list completion and score floors', async () => {
    harness = await seededGlobalService();
    const native: NormalizedDesignation = {
      id: 'eu:CYRILLIC',
      source: 'eu',
      sourceEntryId: 'CYRILLIC',
      entityType: 'organization',
      primaryName: 'Совкомфлот',
      payload: { aliases: [], identifiers: [], addresses: [], datesOfBirth: [], nationalities: [] },
    };
    await harness.service.ingestDesignations([
      native,
      {
        ...native,
        id: 'uk:LATIN',
        source: 'uk',
        sourceEntryId: 'LATIN',
        primaryName: 'Sovcomflot',
      },
      { ...native, id: 'eu:SAME-LIST', sourceEntryId: 'SAME-LIST', primaryName: 'Sovcomflot' },
      {
        ...native,
        id: 'un:ALIAS',
        source: 'un',
        sourceEntryId: 'ALIAS',
        primaryName: 'Published Holding',
        payload: { ...native.payload, aliases: [{ name: 'Sovcomflot', nameType: 'fka' }] },
      },
    ]);
    const screen = (extra: Record<string, unknown> = {}) =>
      runToolContract(screenNameTool, {
        name: 'Совкомфлот',
        sources: ['eu', 'uk', 'un'],
        ...extra,
      });
    const completed = await screen();
    expect(completed.isError).toBeFalsy();
    const data = completed.structuredContent as {
      hits: {
        sourceEntryId: string;
        matchedName: string;
        matchedNameType: string;
        matchType: string;
        score?: number;
      }[];
      caveat: string;
    };
    expect(data.hits.map((hit) => hit.sourceEntryId)).toEqual(['CYRILLIC', 'LATIN', 'ALIAS']);
    expect(data.hits[0]?.matchType).toBe('exact');
    expect(data.hits[1]).toMatchObject({
      matchedName: 'Sovcomflot',
      matchType: 'approximate',
      score: 0.9533,
    });
    expect(data.hits[2]).toMatchObject({ matchedName: 'Sovcomflot', matchedNameType: 'fka' });
    expect(data.caveat).toBe(SCREENING_CAVEAT);
    const text = completed.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('**Matched on:** "Sovcomflot" (fka)');
    expect(text).toContain('approximate · score 0.9533 · covers 1/1 query tokens');
    expect(text).toContain(SCREENING_CAVEAT);

    const pages = [];
    for (const offset of [0, 1, 2, 3, 4]) {
      const page = await screen({ matchMode: 'fuzzy', limit: 1, offset });
      expect(page.isError).toBeFalsy();
      const content = page.structuredContent as typeof data;
      const rendered = page.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      for (const hit of content.hits)
        expect(rendered).toContain(`**Entry ID:** ${hit.sourceEntryId}`);
      expect(rendered).toContain(SCREENING_CAVEAT);
      pages.push(...content.hits.map((hit) => hit.sourceEntryId));
    }
    expect(pages).toEqual(['CYRILLIC', 'SAME-LIST', 'LATIN', 'ALIAS']);
    const high = await screen({ minScore: 0.99 });
    expect((high.structuredContent as typeof data).hits.map((hit) => hit.sourceEntryId)).toEqual([
      'CYRILLIC',
    ]);
    const empty = await screen({ name: 'Unrelated Qzqw' });
    expect((empty.structuredContent as typeof data).hits).toEqual([]);
    expect(empty.content.map((block) => ('text' in block ? block.text : '')).join('\n')).toContain(
      'NOT a clearance',
    );
    const invalid = await screen({ name: '---' });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({
      error: {
        code: -32602,
        data: {
          reason: 'name_not_searchable',
          recovery: { hint: expect.stringContaining('letter or digit') },
        },
      },
    });
  });
});

describe('company names on both tool surfaces', () => {
  let harness: SeededService;
  afterEach(async () => {
    await harness.cleanup();
  });

  const organization = (id: string, primaryName: string): NormalizedDesignation => {
    const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
    return {
      id,
      source,
      sourceEntryId,
      entityType: 'organization',
      primaryName,
      payload: { aliases: [], identifiers: [], addresses: [], datesOfBirth: [], nationalities: [] },
    };
  };
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>): string =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

  const loadNames = async (names: string[]) => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations(
      names.map((name, i) => organization(`eu:TEST-${i}`, name)),
    );
    await harness.service.ingestLeiEntities(
      names.map((legalName, i) => ({
        lei: `MATCH${String(i).padStart(13, '0')}42`,
        legalName,
        otherNames: [],
        status: 'ISSUED',
        jurisdiction: 'GB',
      })),
    );
  };

  /** Seed 6 address records on both mirrors so the place segment counts as a mirror-derived place. */
  const seedPlaceAddresses = async (
    tag: string,
    jurisdiction: string,
    address: string,
    leiAddress = address,
  ) => {
    await harness.service.ingestDesignations(
      Array.from({ length: 6 }, (_, i) => {
        const base = organization(`un:${tag}-${i}`, `Unrelated Addr Filler ${i}`);
        return {
          ...base,
          payload: { ...base.payload, addresses: [{ full: `${i + 1} ${address}` }] },
        };
      }),
    );
    await harness.service.ingestLeiEntities(
      Array.from({ length: 6 }, (_, i) => ({
        lei: `${tag}ADDR${String(i).padStart(14 - tag.length, '0')}42`,
        legalName: `Unrelated Addr Filler ${i} Ltd`,
        otherNames: [],
        status: 'ISSUED',
        jurisdiction,
        legalAddress: `${i + 1} ${leiAddress}`,
      })),
    );
    await harness.service.indexLeiFuzzyNames();
  };

  it('pairs a joined query with a dotted company and keeps personal initials separate', async () => {
    await loadNames(['B.P. Holdings', 'V. V. Tikhomirov Institute']);
    await harness.service.ingestDesignations([
      { ...organization('eu:INITIALS', 'V. V. Kozlov'), entityType: 'person' },
      { ...organization('eu:JOINED', 'VV Kozlov'), entityType: 'person' },
    ]);
    const screen = await runToolContract(screenNameTool, { name: 'BP Trading', sources: ['eu'] });
    expect(screen.structuredContent).toMatchObject({
      hits: [
        { matchedName: 'B.P. Holdings', score: 1, queryTokenCoverage: { covered: 1, total: 2 } },
      ],
    });
    const initials = await runToolContract(screenNameTool, {
      name: 'V. V. Plant',
      sources: ['eu'],
    });
    expect(initials.structuredContent).toMatchObject({ hits: [] });
    expect(textOf(initials)).toContain('No potential matches found');
  });

  it.each([
    ['B.P. Trading', 'BP Holdings', 2, 3],
    ['B P Trading', 'BP Holdings', 2, 3],
    ['B-P Trading', 'BP Holdings', 2, 3],
    ['J.S.C. B.P. Singapore', 'BP JSC', 5, 6],
    ['TRINITI JSC Singapore', 'TRINITI', 1, 3],
    ['Rosneft Oil Company Singapore Office', 'Rosneft Oil Company', 3, 5],
    ['marble shipping ltd Singapore Office', 'Marble Shipping Ltd', 3, 5],
    ['Gazprom PAO Singapore', 'Gazprom', 1, 3],
    ['Limited Liabiltiy Company KVT-Rus', 'KVT-Rus', 2, 5],
  ])('finds %j on both tools against %j', async (name, listed, covered, total) => {
    await loadNames([listed]);
    // `trading` reads as a company's word once three companies hold it, on whichever list.
    await harness.service.ingestDesignations(
      Array.from({ length: 3 }, (_, i) =>
        organization(`uk:TEST-${i}`, `Distant Harbour Trading ${i}`),
      ),
    );
    const expected = {
      matchedName: listed,
      matchType: 'approximate',
      score: 1,
      queryTokenCoverage: { covered, total },
    };
    for (const options of [{}, { matchMode: 'fuzzy', minScore: 1 }] as const) {
      const screen = await runToolContract(screenNameTool, { name, sources: ['eu'], ...options });
      const resolve = await runToolContract(resolveEntityTool, {
        name,
        jurisdiction: 'GB',
        ...options,
      });
      expect(screen.structuredContent).toMatchObject({ hits: [expected] });
      expect(resolve.structuredContent).toMatchObject({ matches: [expected] });
      for (const result of [screen, resolve]) {
        expect(textOf(result)).toContain(
          `### ${listed} — approximate · score 1 · covers ${covered}/${total} query tokens`,
        );
      }
    }
  });

  it('ranks a full common-only match ahead of a partial place match when no rare word exists, on each tool', async () => {
    // Over 200 names must hold each common word, and Tehran is a mirror-derived address place.
    // Bare `Tehran` is not admitted (place words never trigger rare-word admission under #148),
    // while `Ansar Bank` keeps `fullNameWords = 2` ahead of `Tehran Bank Holdings` (#161).
    await loadNames([
      'Tehran',
      'Tehran Bank Holdings',
      'Ansar Bank',
      ...Array.from({ length: 200 }, (_, i) => `Ansar Industries ${i}`),
      ...Array.from({ length: 200 }, (_, i) => `Bank Industries ${i}`),
    ]);
    await seedPlaceAddresses('TEH', 'IR', 'Valiasr Ave, Tehran, Iran', 'Valiasr Ave, Tehran, IR');
    for (const [offset, listed] of ['Ansar Bank', 'Tehran Bank Holdings'].entries()) {
      const input = { name: 'Ansar Bank Tehran', limit: 1, offset };
      const screen = await runToolContract(screenNameTool, input);
      const resolve = await runToolContract(resolveEntityTool, input);
      expect(screen.structuredContent).toMatchObject({ hits: [{ matchedName: listed }] });
      expect(resolve.structuredContent).toMatchObject({ matches: [{ matchedName: listed }] });
      for (const result of [screen, resolve]) {
        expect(textOf(result)).toContain(`### ${listed} — approximate · score 1`);
      }
    }
    const past = await runToolContract(resolveEntityTool, { name: 'Ansar Bank Tehran', offset: 2 });
    expect(past.structuredContent).toMatchObject({ matches: [] });
    expect(textOf(past)).toContain('No LEI candidates found');
  });

  /** 201 names that hold `word` and nothing else a query here has, which makes it a common word. */
  const holding = (word: string) => Array.from({ length: 201 }, (_, i) => `${word} Filler ${i}`);

  it('selects a near alias before a higher-scoring loose spelling on both tools (#164)', async () => {
    await loadNames(['MAVERICK GROUP S.R.L.', ...holding('Trading'), ...holding('Group')]);
    const primaryName = 'MEARS GROUP PLC';
    const alias = 'Maersk A/S';
    const row = organization('eu:BEST', primaryName);
    await harness.service.ingestDesignations([
      { ...row, payload: { ...row.payload, aliases: [{ name: alias, nameType: 'aka' }] } },
    ]);
    await harness.service.ingestLeiEntities([
      {
        lei: 'NEAR0000000000000042',
        legalName: primaryName,
        otherNames: [alias],
        status: 'ISSUED',
        jurisdiction: 'GB',
      },
    ]);
    const name = 'Maersc Trading Group';
    const expected = [
      { matchedName: alias, score: 0.9333, queryTokenCoverage: { covered: 1, total: 3 } },
      {
        matchedName: 'MAVERICK GROUP S.R.L.',
        score: 1,
        queryTokenCoverage: { covered: 2, total: 3 },
      },
    ];
    for (const [offset, hit] of expected.entries()) {
      const input = { name, limit: 1, offset };
      const screen = await runToolContract(screenNameTool, input);
      const resolve = await runToolContract(resolveEntityTool, input);
      expect(screen.structuredContent).toMatchObject({ hits: [hit] });
      expect(resolve.structuredContent).toMatchObject({ matches: [hit] });
      for (const response of [screen, resolve]) {
        expect(textOf(response)).toContain(`**Matched on:** "${hit.matchedName}"`);
        expect(textOf(response)).toContain(
          `score ${hit.score} · covers ${hit.queryTokenCoverage.covered}/3`,
        );
      }
    }
  });

  it('chooses the complete common alias ahead of a partial match on a distinctive word (#166)', async () => {
    await loadNames(['Global Cargo', ...holding('Machine'), ...holding('Group')]);
    const row = organization('ofac_sdn:48827', 'Limited Trade Development Machine Group');
    await harness.service.ingestDesignations([
      {
        ...row,
        payload: { ...row.payload, aliases: [{ name: 'Machine Group Ltd', nameType: 'aka' }] },
      },
    ]);
    for (const name of ['Machine Group Ltd Cargo', 'Cargo Machine Group Limited']) {
      const screen = await runToolContract(screenNameTool, { name, limit: 1 });
      expect(screen.structuredContent).toMatchObject({
        hits: [
          {
            matchedName: 'Machine Group Ltd',
            matchedNameType: 'aka',
            score: 1,
            queryTokenCoverage: { covered: 3, total: 4 },
          },
        ],
      });
      expect(textOf(screen)).toContain('**Matched on:** "Machine Group Ltd" (aka)');
    }
  });

  it('admits only complete distinctive company names on a full sanctions pass (#167)', async () => {
    await loadNames(['Rosneft', 'Rosneft Oil Company', 'Rosneff', ...holding('Services')]);
    const row = organization('ofac_sdn:17022', 'Open Joint-Stock Company Rosneft Oil Company');
    const payload = { ...row.payload, aliases: [{ name: 'Rosneft', nameType: 'aka' as const }] };
    await harness.service.ingestDesignations([
      { ...row, payload },
      { ...organization('ofac_consolidated:17022', row.primaryName), payload },
      { ...organization('bis_el:1', 'Rosneft'), entityType: 'unknown' },
      { ...organization('uk:1', 'Rosneft'), entityType: 'vessel' },
      { ...organization('uk:2', 'Rosneft'), entityType: 'aircraft' },
      { ...organization('uk:3', 'John'), entityType: 'person' },
    ]);
    for (const name of [
      'Rosneft Consulting Services',
      'Consulting Роснефть Services',
      'Rosneft Volna Consulting',
    ]) {
      const res = await runToolContract(screenNameTool, { name });
      const match = {
        matchedName: 'Rosneft',
        score: 1,
        queryTokenCoverage: { covered: 1, total: 3 },
      };
      expect(res.structuredContent).toMatchObject({
        hits: [
          { ...match, matchedNameType: 'aka', sources: ['ofac_sdn', 'ofac_consolidated'] },
          { ...match, source: 'eu' },
          { ...match, source: 'bis_el', entityType: 'unknown' },
        ],
        totalAvailable: 3,
        totalAvailableBasis: 'lower_bound',
      });
      expect(textOf(res)).toContain('**Matched on:** "Rosneft" (aka)');
      expect(textOf(res)).toContain('**Type:** unknown');
      const resolve = await runToolContract(resolveEntityTool, { name });
      expect(resolve.structuredContent).toMatchObject({ matches: [] });
      expect(textOf(resolve)).toContain('No LEI candidates found');
    }
    const john = await runToolContract(screenNameTool, {
      name: 'John Michael Smith',
      sources: ['uk'],
    });
    expect(john.structuredContent).toMatchObject({ hits: [] });

    const name = 'Rosneft Consulting Services';
    for (const entityType of ['person', 'vessel', 'aircraft'] as const) {
      const other = await runToolContract(screenNameTool, { name, entityType });
      expect(other.structuredContent).toMatchObject({ hits: [] });
    }
    const typed = await runToolContract(screenNameTool, {
      name,
      entityType: 'organization',
      sources: ['bis_el'],
    });
    expect(typed.structuredContent).toMatchObject({
      hits: [{ matchedName: 'Rosneft', entityType: 'unknown' }],
    });
    await harness.service.ingestDesignations([
      organization('un:1', name),
      organization('un:2', `${name} Europe`),
    ]);
    // A strict hit on a company leaves the lists without one searched for its shorter names.
    // Strict keeps its default floor: nothing that scores under 1 comes with them.
    for (const [matchMode, floor] of [
      ['strict', {}],
      ['fuzzy', { minScore: 1 }],
    ] as const) {
      const beside = await runToolContract(screenNameTool, { name, matchMode, ...floor });
      expect(beside.structuredContent).toMatchObject({
        hits: [
          { source: 'un', matchType: 'exact' },
          { source: 'un', matchType: 'strong' },
          { source: 'ofac_sdn', matchedName: 'Rosneft', matchType: 'approximate' },
          { source: 'eu', matchedName: 'Rosneft', matchType: 'approximate' },
          { source: 'bis_el', matchedName: 'Rosneft', matchType: 'approximate' },
        ],
        matchModeUsed: matchMode,
        totalAvailable: 5,
      });
      expect(textOf(beside).match(/\*\*Matched on:\*\* "Rosneft"/g)).toHaveLength(3);
    }
  });

  it('ranks a misspelled name whose every word pairs above a company whose name is one of its words', async () => {
    const full = 'Freedom Star General Trading Company LLC';
    const partial = 'Freedom General Trading Port';
    await loadNames([partial, ...holding('General'), ...holding('Trading')]);
    const row = organization('ofac_sdn:47579', full);
    const aliases = [{ name: 'Star Company', nameType: 'aka' as const }];
    await harness.service.ingestDesignations([
      { ...row, payload: { ...row.payload, aliases } },
      organization('ofac_sdn:1', 'Joint Stock Company Star'),
      organization('ofac_sdn:2', 'Freedom Star LLC'),
    ]);
    const name = 'Freedom Star Genral Trading Co LLC';
    const expected = [
      // Held in full and half of the query's own words, so more than the exception admits it.
      { matchedName: 'Freedom Star LLC', covered: 3 },
      // Its own alias `Star Company` holds one of the four words, so the full name stands for it.
      { matchedName: full, covered: 6 },
      // Spells 3/4 words with 2 tight distinctive words (`freedom` exact, `genral`~`general` near),
      // so under #184 it ranks ahead of the 1-word #167 company.
      { matchedName: partial, covered: 3 },
      { matchedName: 'Joint Stock Company Star', covered: 1 },
    ].map(({ covered, matchedName }) => ({
      matchedName,
      score: 1,
      queryTokenCoverage: { covered, total: 6 },
    }));
    const whole = await runToolContract(screenNameTool, { name });
    expect(whole.structuredContent).toMatchObject({ hits: expected, totalAvailable: 4 });
    const headings = [...textOf(whole).matchAll(/^\*\*Matched on:\*\* "(.+?)"/gm)];
    expect(headings.map(([, shown]) => shown)).toEqual(expected.map((hit) => hit.matchedName));
    for (const [offset, hit] of expected.entries()) {
      const page = await runToolContract(screenNameTool, { name, limit: 1, offset });
      expect(page.structuredContent).toMatchObject({ hits: [hit], totalAvailable: 4 });
    }
    const past = await runToolContract(screenNameTool, { name, limit: 1, offset: 4 });
    expect(past.structuredContent).toMatchObject({ hits: [], totalAvailable: 4 });
  });

  it('keeps a company typed beside business words above names that share only those words', async () => {
    const partial = 'International Trading Services Bureau';
    await loadNames([
      partial,
      'Meteksim',
      ...['International', 'Trading', 'Consulting', 'Services'].flatMap(holding),
    ]);
    const name = 'Meteksim International Trading Consulting Services';
    const hits = [
      { matchedName: 'Meteksim', queryTokenCoverage: { covered: 1, total: 5 } },
      { matchedName: partial, queryTokenCoverage: { covered: 3, total: 5 } },
    ];
    const screen = await runToolContract(screenNameTool, { name });
    expect(screen.structuredContent).toMatchObject({ hits });
  });

  /** Both the structured names and the rendered headings must follow each tool's ranking. */
  const expectRankedNames = async (name: string, listed: string[], registry = listed) => {
    const limit = listed.length;
    const screen = await runToolContract(screenNameTool, { name, limit });
    const resolve = await runToolContract(resolveEntityTool, { name, limit });
    const { hits } = screen.structuredContent as { hits: { matchedName: string }[] };
    const { matches } = resolve.structuredContent as { matches: { matchedName: string }[] };
    expect(hits.map(({ matchedName }) => matchedName)).toEqual(listed);
    expect(matches.map(({ matchedName }) => matchedName)).toEqual(registry);
    for (const [result, names] of [
      [screen, listed],
      [resolve, registry],
    ] as const) {
      const headings = [...textOf(result).matchAll(/^### (.+?) — /gm)].map(([, title]) => title);
      expect(headings).toEqual(names);
    }
  };

  it('ranks a listed name the query holds in full, three shared words, then a rare word, on each tool (issues #139, #161)', async () => {
    // Loaded with the weaker name first, so an ID tie-break puts it ahead.
    await loadNames([
      'International Pacific Trading',
      'Alrosa Finance',
      'Pacific International Trading Bureau',
      'Alrosa',
      'International Trading',
      ...['International', 'Trading', 'Bureau'].flatMap(holding),
    ]);
    // The secondary sanctions preference follows both fullNameWords and spelledPairs.
    await expectRankedNames(
      'Alrosa International Trading',
      [
        'Alrosa',
        'International Trading',
        'Alrosa Finance',
        'International Pacific Trading',
        'Pacific International Trading Bureau',
      ],
      [
        'Alrosa',
        'Alrosa Finance',
        'International Pacific Trading',
        'Pacific International Trading Bureau',
        'International Trading',
      ],
    );
    await expectRankedNames(
      'Alrosa International Trading Bureau',
      [
        'Alrosa',
        'Pacific International Trading Bureau',
        'International Trading',
        'Alrosa Finance',
        'International Pacific Trading',
      ],
      [
        'Alrosa',
        'Pacific International Trading Bureau',
        'Alrosa Finance',
        'International Pacific Trading',
        'International Trading',
      ],
    );
  });

  it('prefers, of two names held in full, the one whose words the query has in order (issue #139)', async () => {
    await loadNames([
      'Trading Alrosa',
      'Alrosa Trading',
      ...holding('Trading'),
      ...holding('Bank'),
    ]);
    await expectRankedNames('Bank Alrosa Trading', ['Alrosa Trading', 'Trading Alrosa']);
  });

  it('shows, of a record’s names, the one held in full over one that shares two common words (issue #139)', async () => {
    await loadNames([...holding('International'), ...holding('Trading')]);
    const names = ['International Trading House', 'Alrosa'];
    const [primaryName = '', alias = ''] = names;
    await harness.service.ingestDesignations([
      {
        ...organization('eu:ALIASED', primaryName),
        payload: {
          ...organization('eu:ALIASED', primaryName).payload,
          aliases: [{ name: alias, nameType: 'aka' }],
        },
      },
    ]);
    await harness.service.ingestLeiEntities([
      {
        lei: 'ALIASED0000000000042',
        legalName: primaryName,
        otherNames: [alias],
        status: 'ISSUED',
        jurisdiction: 'GB',
      },
    ]);
    const input = { name: 'Alrosa International Trading', limit: 1 };
    const screen = await runToolContract(screenNameTool, input);
    expect(screen.structuredContent).toMatchObject({
      hits: [
        { primaryName, matchedName: alias, score: 1, queryTokenCoverage: { covered: 1, total: 3 } },
      ],
    });
    expect(textOf(screen)).toContain(`**Matched on:** "${alias}" (aka)`);
    const resolve = await runToolContract(resolveEntityTool, input);
    expect(resolve.structuredContent).toMatchObject({ matches: [{ matchedName: alias }] });
  });

  it('keeps the whole company ahead of a name that shares just the place', async () => {
    await loadNames([
      'PCC Singapore Pte Ltd',
      'SINOPA',
      'PJSC Gazprom',
      ...Array.from({ length: 200 }, (_, i) => `Gazprom Industries ${i}`),
    ]);
    // Seed 6 Singapore address records so `singapore` is classified as a mirror-derived place on both tools (#161).
    await seedPlaceAddresses('SG', 'SG', 'Marina Bay, Singapore', 'Marina Bay, Singapore, SG');
    const input = { name: 'Gazprom PAO Singapore', limit: 1 };
    const screen = await runToolContract(screenNameTool, input);
    const resolve = await runToolContract(resolveEntityTool, input);
    expect(screen.structuredContent).toMatchObject({ hits: [{ matchedName: 'PJSC Gazprom' }] });
    expect(resolve.structuredContent).toMatchObject({ matches: [{ matchedName: 'PJSC Gazprom' }] });
  });

  it('keeps a lone common word below a distinctive word even when it is a full name', async () => {
    await loadNames([
      'Général',
      'Surgutneftegas',
      ...Array.from({ length: 200 }, (_, i) => `General Industries ${i}`),
    ]);
    await harness.service.ingestDesignations([
      { ...organization('eu:TITLE', 'Général'), entityType: 'person' },
      { ...organization('eu:SHOIGU', 'Shoigu Sergei Kuzhugetovich'), entityType: 'person' },
    ]);
    const person = await runToolContract(screenNameTool, { name: 'General Shoigu', limit: 1 });
    expect(person.structuredContent).toMatchObject({ hits: [{ sourceEntryId: 'SHOIGU' }] });
    const input = { name: 'Surgutnfetegas General', limit: 1 };
    const screen = await runToolContract(screenNameTool, input);
    const resolve = await runToolContract(resolveEntityTool, input);
    expect(screen.structuredContent).toMatchObject({ hits: [{ matchedName: 'Surgutneftegas' }] });
    expect(resolve.structuredContent).toMatchObject({
      matches: [{ matchedName: 'Surgutneftegas' }],
    });
    for (const result of [screen, resolve]) expect(textOf(result)).toContain('### Surgutneftegas');
  });

  it('keeps an exact rare word ahead of two loose spelling pairs', async () => {
    await loadNames([
      'Operationele basis Karbala van de Islamitische Revolutionaire Garde (IRG)',
      'Basij Resistance Force',
      ...Array.from({ length: 201 }, (_, i) => `IRGC Industries ${i}`),
    ]);
    const input = { name: 'IRGC Basij', limit: 1 };
    const screen = await runToolContract(screenNameTool, input);
    const resolve = await runToolContract(resolveEntityTool, input);
    expect(screen.structuredContent).toMatchObject({
      hits: [{ matchedName: 'Basij Resistance Force' }],
    });
    expect(resolve.structuredContent).toMatchObject({
      matches: [{ matchedName: 'Basij Resistance Force' }],
    });
  });

  it('keeps a spelled acronym ahead of a looser match with an extra sound pair', async () => {
    await loadNames([
      'Група за опазване на светите места',
      'M.S.D.',
      ...Array.from({ length: 201 }, (_, i) => `Group ${i}`),
    ]);
    const screen = await runToolContract(screenNameTool, { name: 'MSD Group', limit: 1 });
    expect(screen.structuredContent).toMatchObject({ hits: [{ matchedName: 'M.S.D.', score: 1 }] });
  });

  it('reports a name equal up to legal-form spelling as strong in structuredContent and content', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      organization('ofac_sdn:16830', 'STG HOLDINGS LIMITED'),
      organization('eu:SPEC-1', 'Limited Liability Company Spectrum'),
    ]);
    const result = await runToolContract(screenNameTool, {
      name: 'STG Holdings Ltd.',
      sources: ['ofac_sdn', 'eu'],
    });
    expect(result.isError).toBeFalsy();
    const data = result.structuredContent as {
      hits: { sourceEntryId: string; matchedName: string; matchType: string; score?: number }[];
    };
    expect(data.hits).toHaveLength(1);
    expect(data.hits[0]).toMatchObject({
      sourceEntryId: '16830',
      matchedName: 'STG HOLDINGS LIMITED',
      matchType: 'strong',
    });
    expect(data.hits[0]?.score).toBeUndefined();
    const text = textOf(result);
    expect(text).toContain('### STG HOLDINGS LIMITED — strong\n');
    expect(text).toContain('**Matched on:** "STG HOLDINGS LIMITED" (primary)');
    expect(text).toContain(SCREENING_CAVEAT);

    // The same words under another form match nothing strict.
    const crossForm = await runToolContract(screenNameTool, {
      name: 'Spectrum Ltd',
      sources: ['eu'],
    });
    const crossHits = (crossForm.structuredContent as typeof data).hits;
    expect(crossHits.filter((hit) => hit.matchType !== 'approximate')).toEqual([]);
  });

  it('cross-references a GLEIF entity whose legal name differs only in legal-form spelling', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      organization('ofac_sdn:44269', 'BUOYANT HOLDINGS LIMITED'),
    ]);
    const lei = '2549009T6MXOLIE32077';
    await harness.service.ingestLeiEntities([
      {
        lei,
        legalName: 'BUOYANT HOLDINGS LTD.',
        otherNames: [],
        jurisdiction: 'KY',
        status: 'ISSUED',
      },
    ]);
    const result = await runToolContract(getEntityTool, { lei });
    expect(result.isError).toBeFalsy();
    const { sanctionsHits } = result.structuredContent as {
      sanctionsHits: { sourceEntryId: string; matchedName?: string; matchType?: string }[];
    };
    expect(sanctionsHits).toEqual([
      expect.objectContaining({
        sourceEntryId: '44269',
        matchedName: 'BUOYANT HOLDINGS LIMITED',
        matchType: 'strong',
      }),
    ]);
    expect(textOf(result)).toContain('matched "BUOYANT HOLDINGS LIMITED"');
  });

  it('reports a form typed joined for a dotted listing as strong in structuredContent and content (issue #111)', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      organization('ofac_sdn:27190', 'TRUST INSURANCE S.A.L.'),
      organization('ofac_sdn:27192', 'TRUST LIFE INSURANCE COMPANY SAL'),
    ]);
    const result = await runToolContract(screenNameTool, { name: 'TRUST INSURANCE SAL' });
    expect(result.isError).toBeFalsy();
    const { hits } = result.structuredContent as {
      hits: { sourceEntryId: string; matchType: string; score?: number }[];
    };
    expect(hits.map((hit) => [hit.sourceEntryId, hit.matchType, hit.score])).toEqual([
      ['27190', 'strong', undefined],
      ['27192', 'strong', undefined],
    ]);
    expect(textOf(result)).toContain('### TRUST INSURANCE S.A.L. — strong\n');
  });

  it.each([
    ['254900F23AOTVJF93825', 'Banco VTB Africa S.A.', 'ofac_sdn:18725', 'BANCO VTB AFRICA SA'],
    ['213800LF6L9EQW7B3547', 'ALTAIR HOLDING S.A.', 'uk:RUS2992', 'ALTAIR HOLDING SA'],
  ])(
    'cross-references %s %j to the listing with the form joined, from both tools (issue #111)',
    async (lei, legalName, id, listedName) => {
      harness = await seededGlobalService();
      await harness.service.ingestDesignations([organization(id, listedName)]);
      await harness.service.ingestLeiEntities([
        { lei, legalName, otherNames: [], jurisdiction: 'AO', status: 'ISSUED' },
      ]);
      const expected = expect.objectContaining({
        sourceEntryId: id.split(':')[1],
        matchedName: listedName,
        matchType: 'strong',
      });
      const entity = await runToolContract(getEntityTool, { lei });
      expect(entity.structuredContent).toMatchObject({ sanctionsHits: [expected] });
      expect(textOf(entity)).toContain(`matched "${listedName}"`);
      const ownership = await runToolContract(traceOwnershipTool, { lei, screenNodes: true });
      expect(ownership.structuredContent).toMatchObject({
        nodes: [{ lei, sanctionsHits: [expected] }],
      });
      expect(textOf(ownership)).toContain(listedName);
    },
  );
});

describe('letters and legal forms beside a name on both tool surfaces (issues #125, #126)', () => {
  let harness: SeededService;
  beforeEach(async () => {
    harness = await seededGlobalService();
    const record = (
      id: string,
      entityType: NormalizedDesignation['entityType'],
      primaryName: string,
    ): NormalizedDesignation => {
      const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
      return {
        id,
        source,
        sourceEntryId,
        entityType,
        primaryName,
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      };
    };
    await harness.service.ingestDesignations([
      record('ofac_sdn:15047', 'vessel', 'DEVON'),
      record('uk:RUS2199', 'vessel', 'Vladimir Tikhonov'),
      record('ofac_sdn:41051', 'person', 'Mazur Vladimir Vladimirovich'),
      record('uk:SYN-GRP', 'organization', 'Kalinka Group'),
    ]);
    await harness.service.ingestLeiEntities([
      {
        lei: 'KVANT000000000000042',
        legalName: 'Kvant',
        otherNames: [],
        jurisdiction: 'CH',
        status: 'ISSUED',
      },
    ]);
  });
  afterEach(async () => {
    await harness.cleanup();
  });
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>): string =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

  it('returns a vessel listed without its prefix, with the coverage as counted', async () => {
    const result = await runToolContract(screenNameTool, { name: 'M/V DEVON' });
    expect(result.structuredContent).toMatchObject({
      hits: [
        {
          sourceEntryId: '15047',
          matchType: 'approximate',
          score: 1,
          queryTokenCoverage: { covered: 1, total: 3 },
        },
      ],
      totalCount: 1,
    });
    // The count that ranks a hit is never surfaced.
    expect(JSON.stringify(result.structuredContent)).not.toMatch(/rankWords|wordsSpelled/);
    const text = textOf(result);
    expect(text).toContain('### DEVON — approximate');
    expect(text).toContain('covers 1/3 query tokens');
    expect(text).toContain(SCREENING_CAVEAT);
  });

  it('lists the vessel above the person its prefix fits, page by page, and nothing past the end', async () => {
    const page = async (offset: number) =>
      runToolContract(screenNameTool, { name: 'M/V Vladimir Tikhonov', limit: 1, offset });
    const names = [];
    for (const offset of [0, 1, 2]) {
      const result = await page(offset);
      const { hits } = result.structuredContent as { hits: { matchedName: string }[] };
      names.push(hits.map((hit) => hit.matchedName));
      for (const { matchedName } of hits) expect(textOf(result)).toContain(`### ${matchedName} — `);
    }
    expect(names).toEqual([['Vladimir Tikhonov'], ['Mazur Vladimir Vladimirovich'], []]);
  });

  it('reads letters that spell no form as the word they join to', async () => {
    const names = async (name: string) =>
      (await runToolContract(screenNameTool, { name })).structuredContent;
    const dotted = (await names('M.S.D. Group')) as { hits: { sourceEntryId: string }[] };
    const joined = (await names('MSD Group')) as { hits: { sourceEntryId: string }[] };
    expect(dotted.hits.map((hit) => hit.sourceEntryId)).toEqual(['SYN-GRP']);
    expect(joined.hits.map((hit) => hit.sourceEntryId)).toEqual(['SYN-GRP']);
  });

  it('resolves an entity registered without the form', async () => {
    const result = await runToolContract(resolveEntityTool, { name: 'A.O. Kvant' });
    expect(result.structuredContent).toMatchObject({
      matches: [
        {
          lei: 'KVANT000000000000042',
          matchType: 'approximate',
          queryTokenCoverage: { covered: 1, total: 3 },
        },
      ],
    });
    expect(textOf(result)).toContain('covers 1/3 query tokens');
  });
});

describe('two separate letters are an acronym or a person’s initials (issue #140)', () => {
  let harness: SeededService;
  const PERSON = 'Eric Ruohimbere';
  const record = (
    id: string,
    entityType: NormalizedDesignation['entityType'],
    primaryName: string,
    aliases: string[] = [],
  ): NormalizedDesignation => {
    const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
    return {
      id,
      source,
      sourceEntryId,
      entityType,
      primaryName,
      payload: {
        aliases: aliases.map((name) => ({ name, nameType: 'aka' as const })),
        identifiers: [],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
      },
    };
  };

  beforeEach(async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      // Each sorts ahead of the party its letters could hide.
      record('ofac_sdn:1', 'aircraft', 'EP-GOL'),
      record('ofac_sdn:2', 'organization', 'BP LLC'),
      record('ofac_sdn:3', 'organization', 'Jama’at-ud-Da’awah'),
      record('ofac_sdn:4', 'organization', 'AN Marine'),
      record('ofac_sdn:5', 'organization', 'RA Marine'),
      record('uk:DRC0014', 'person', PERSON),
      record('uk:1', 'organization', 'Trading LLC'),
      ...Array.from({ length: 2 }, (_, i) =>
        record(`eu:${i}`, 'organization', `Distant Harbour Trading ${i}`),
      ),
      record('uk:2', 'organization', 'Tupolev PJSC'),
      // One ship, on the three lists that name it.
      record('uk:8', 'vessel', 'KELLY GRACE'),
      record('eu_833:1', 'vessel', 'Kelly Grace'),
      record('ca:1', 'vessel', 'Kelly Grace'),
      // One company under four names, and two people under one each.
      record('uk:3', 'organization', 'Kadyrov Foundation', [
        'Fundación Kadyrov',
        'Fondation Kadyrov',
        'Kadyrov Fund',
      ]),
      record('uk:4', 'person', 'Ramzan Kadyrov'),
      record('uk:5', 'person', 'German Kadyrov'),
      // A word as many people hold as companies, and one only an untyped record holds.
      record('uk:6', 'organization', 'Zvezda Works'),
      record('uk:7', 'person', 'Olga Zvezda'),
      record('bis_el:1', 'unknown', 'Kwinana Refinery'),
    ]);
  });
  afterEach(async () => {
    await harness.cleanup();
  });
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>): string =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
  const matched = async (name: string, extra: Record<string, unknown> = {}) => {
    const result = await runToolContract(screenNameTool, { name, ...extra });
    const { hits } = result.structuredContent as { hits: { matchedName: string }[] };
    return hits.map((hit) => hit.matchedName);
  };

  it.each([
    'E.P. Ruohimbere',
    'E. P. Ruohimbere',
    'E P Ruohimbere',
    'E.-P. Ruohimbere',
    'Ruohimbere E.P.',
    'Ruohimbere, E. P.',
    'Eric E.P. Ruohimbere',
    'e.p. ruohimbere',
    // Held by no list.
    'E.P. Ruohimbare',
  ])('reads %j as a person’s initials, and finds no aircraft by them', async (name) => {
    for (const extra of [{}, { entityType: 'person' }, { matchMode: 'fuzzy' }]) {
      expect(await matched(name, extra), JSON.stringify(extra)).toEqual([PERSON]);
    }
  });

  it('finds nothing for a person on no list, on either surface', async () => {
    const result = await runToolContract(screenNameTool, { name: 'D.A. Wetherby' });
    expect(result.structuredContent).toMatchObject({ hits: [], totalAvailable: 0 });
    expect(textOf(result)).toContain('No potential matches found');
    expect(textOf(result)).toContain('NOT a clearance');
  });

  it.each([
    // A word three companies hold, and more of them than people, before the letters or after them.
    ['B.P. Trading', ['Trading LLC', 'BP LLC']],
    ['Trading B P', ['Trading LLC', 'BP LLC']],
    ['B-P Wetherby Trading', ['Trading LLC', 'BP LLC']],
    // A legal form, in letters or in words.
    ['B.P. Wetherby Ltd', ['BP LLC']],
    ['J.S.C. B.P. Wetherby', ['BP LLC']],
    ['B.P. Wetherby AG', ['BP LLC']],
    ['B.P. Wetherby Aktiengesellschaft', ['BP LLC']],
    // No word but a form that could be initials.
    ['B.P. S.A.', ['BP LLC']],
    // Neither: a form that could be initials, a word people hold as often, one held by no typed record.
    ['B.P. Wetherby S.A.', []],
    ['B.P. Wetherby AS', []],
    ['B.P. Zvezda', []],
    ['B.P. Kwinana', []],
    // A surname that only one ship, or one company, holds.
    ['E.P. Kelly', []],
    ['A.N. Tupolev', ['Tupolev PJSC']],
  ])('reads the letters of %j by the rest of the name', async (name, expected) => {
    expect(await matched(name)).toEqual(expected);
  });

  it('reads them as the caller’s entityType says, whatever the rest of the name does', async () => {
    for (const entityType of ['organization', 'vessel', 'aircraft']) {
      const names = await matched('E.P. Ruohimbere', { entityType });
      expect(names, entityType).toEqual(entityType === 'aircraft' ? ['EP-GOL'] : []);
    }
    // An untyped record is eligible beside a person too, and initials do not find it.
    await harness.service.ingestDesignations([record('bis_el:2', 'unknown', 'BP Ltd')]);
    for (const name of ['B.P. Wetherby', 'B.P. Trading', 'B.P. Wetherby Ltd']) {
      expect(await matched(name, { entityType: 'person' }), name).toEqual([]);
      const companies = await matched(name, { entityType: 'organization' });
      expect(companies, name).toEqual(expect.arrayContaining(['BP LLC', 'BP Ltd']));
    }
  });

  it('asks for three differently named companies that hold the word, and for more entries than people', async () => {
    const hold = (entityType: 'organization' | 'person', source: SourceCode, names: string[]) =>
      harness.service.ingestDesignations(
        names.map((name, i) =>
          record(
            `${source}:${entityType}-${i}`,
            entityType,
            name,
            // An entry's other names add no company.
            entityType === 'person' ? [] : [`${name} Works`, `${name} Plant`],
          ),
        ),
      );
    await hold('organization', 'un', ['Orbita North', 'Orbita South']);
    expect(await matched('B.P. Orbita')).toEqual([]);
    // One company on five more lists is still one name, however each writes it.
    for (const source of ['eu', 'uk', 'ofac_sdn', 'bis_el', 'ca'] as const) {
      await hold('organization', source, [source === 'eu' ? 'ORBITA NORTH' : 'Orbita-North']);
    }
    expect(await matched('B.P. Orbita')).toEqual([]);
    await hold('organization', 'un', ['Orbita North', 'Orbita South', 'Orbita East']);
    expect(await matched('B.P. Orbita')).toEqual(['BP LLC']);

    // Those are eight entries, so seven people are fewer and eight are not.
    const people = Array.from({ length: 8 }, (_, i) => `Olga Orbita ${i}`);
    await hold('person', 'un', people.slice(0, 7));
    expect(await matched('B.P. Orbita')).toEqual(['BP LLC']);
    await hold('person', 'un', people);
    expect(await matched('B.P. Orbita')).toEqual([]);
  });

  it('finds a company by its acronym typed beside a place that few companies are named for', async () => {
    await harness.service.ingestDesignations([
      record('ofac_sdn:7', 'organization', 'SK Meridian'),
      ...Array.from({ length: 6 }, (_, i) =>
        record(`uk:SG-${i}`, 'organization', `Distant Harbour Singapore ${i}`),
      ),
    ]);
    const result = await runToolContract(screenNameTool, { name: 'S.K. Singapore' });
    const { hits } = result.structuredContent as { hits: { matchedName: string }[] };
    expect(hits.map((hit) => hit.matchedName)).toContain('SK Meridian');
    expect(textOf(result)).toContain('### SK Meridian — approximate');
  });

  it('takes no word of an untyped company for one a person’s initial opens', async () => {
    await harness.service.ingestDesignations([
      // A form no person has, and one that could be initials but ends the name.
      record('bis_el:3', 'unknown', 'Pamchel Trading Beijing Co., Ltd.'),
      record('bis_el:4', 'unknown', 'Novax Trading S.A.'),
      // A person, and initials that stand before a surname, though `A.S.` is a form too.
      record('bis_el:5', 'unknown', 'Boris P. Zvezdin'),
      record('bis_el:6', 'unknown', 'A.S. Yakovlev Bureau'),
    ]);
    const coverage = async (name: string) => {
      const result = await runToolContract(screenNameTool, { name });
      const { hits } = result.structuredContent as {
        hits: { matchedName: string; queryTokenCoverage?: { covered: number; total: number } }[];
      };
      return Object.fromEntries(
        hits.map((hit) => [hit.matchedName, hit.queryTokenCoverage?.covered]),
      );
    };
    // `B.P.` opens no word of Pamchel or Beijing, which leaves one word of three.
    expect(await coverage('B.P. Trading')).toEqual({ 'Trading LLC': 1, 'BP LLC': 2 });
    // Nor is the `S` of `S.A.` short for Surgutneftegas.
    expect((await coverage('Surgutneftegas Trading'))['Novax Trading S.A.']).toBe(1);
    expect(await coverage('B.P. Zvezdin')).toEqual({ 'Boris P. Zvezdin': 3 });
    expect(await coverage('Alexander Yakovlev')).toEqual({ 'A.S. Yakovlev Bureau': 2 });
  });

  it('ranks a name that holds a word few names hold above one that shares only the letters', async () => {
    expect(await matched('A.N. Tupolev', { entityType: 'organization' })).toEqual([
      'Tupolev PJSC',
      'AN Marine',
    ]);
    const kadyrovs = await matched('R.A. Kadyrov');
    expect(kadyrovs[0]).toBe('Ramzan Kadyrov');
    expect(kadyrovs).not.toContain('RA Marine');
  });

  it('keeps the acronym first beside a common word, with another word or without', async () => {
    await harness.service.ingestDesignations(
      Array.from({ length: 201 }, (_, i) => record(`eu:${i}`, 'organization', `Trading ${i}`)),
    );
    expect(await matched('B.P. Trading')).toEqual(['BP LLC', 'Trading LLC']);
    // The name that holds the rare word, then the acronym, then the common word.
    expect(await matched('B.P. Trading Kwinana')).toEqual([
      'Kwinana Refinery',
      'BP LLC',
      'Trading LLC',
    ]);
  });

  it('finds the initials’ person in the Russian alphabet, in the completion and the romanized read', async () => {
    await harness.service.ingestDesignations([
      record('eu:RU-1', 'person', 'В. А. Никифорова'),
      record('eu:RU-2', 'person', 'V. A. Nikiforova'),
      record('un:RU-3', 'person', 'Viktoria Nikiforova'),
      record('un:RU-4', 'organization', 'ВА Марин'),
    ]);
    for (const name of ['В.А. Никифорова', 'В. А. Никифорова']) {
      expect(await matched(name), name).toEqual(['В. А. Никифорова', 'V. A. Nikiforova']);
    }
    expect(await matched('В.А. Никифорова', { sources: ['un'] })).toEqual(['Viktoria Nikiforova']);
  });

  it('is always an acronym to sanctions_resolve_entity, which holds companies alone', async () => {
    await harness.service.ingestLeiEntities(
      ['EP Marine', 'BP Holdings', 'Tupolev PJSC', 'AN Marine'].map((legalName, i) => ({
        lei: `LETTERS000000000${i}42`,
        legalName,
        otherNames: [],
        status: 'ISSUED',
        jurisdiction: 'GB',
      })),
    );
    const resolved = async (name: string) => {
      const result = await runToolContract(resolveEntityTool, { name });
      const { matches } = result.structuredContent as { matches: { matchedName: string }[] };
      return matches.map((match) => match.matchedName);
    };
    expect(await resolved('E.P. Ruohimbere')).toEqual(['EP Marine']);
    expect(await resolved('B.P. Kwinana')).toEqual(['BP Holdings']);
    expect(await resolved('A.N. Tupolev')).toEqual(['Tupolev PJSC', 'AN Marine']);
  });
});

describe('sound-alike surnames on both tool surfaces (issue #92)', () => {
  let harness: SeededService;
  afterEach(async () => {
    await harness.cleanup();
  });

  const person = (id: string, primaryName: string): NormalizedDesignation => {
    const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
    return {
      id,
      source,
      sourceEntryId,
      entityType: 'person',
      primaryName,
      payload: { aliases: [], identifiers: [], addresses: [], datesOfBirth: [], nationalities: [] },
    };
  };

  it('completes a strict hit with a sound-alike record and reports its sound count in structuredContent and content', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      person('ofac_sdn:12627', 'Hannibal Muammar GADDAFI'),
      person('un:690771', 'Hannibal Muammar Qadhafi'),
    ]);
    const result = await runToolContract(screenNameTool, {
      name: 'Hannibal Gaddafi',
      sources: ['ofac_sdn', 'un'],
    });
    expect(result.isError).toBeFalsy();
    const { hits } = result.structuredContent as {
      hits: {
        source: SourceCode;
        sourceEntryId: string;
        matchType: string;
        score?: number;
        queryTokenCoverage?: { covered: number; phonetic?: number; total: number };
      }[];
    };
    expect(
      hits.map((hit) => [hit.source, hit.sourceEntryId, hit.matchType, hit.queryTokenCoverage]),
    ).toEqual([
      ['ofac_sdn', '12627', 'strong', undefined],
      ['un', '690771', 'approximate', { covered: 2, total: 2, phonetic: 1 }],
    ]);
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain(
      '### Hannibal Muammar Qadhafi — approximate · score 1 · covers 2/2 query tokens (1 by sound)\n',
    );
    expect(text).toContain('### Hannibal Muammar GADDAFI — strong\n');
  });
});

describe('strict completion gives each query word a word of its own (issue #98)', () => {
  let harness: SeededService;
  afterEach(async () => {
    await harness.cleanup();
  });

  /** A published record: its primary name, then aliases, as the lists carry them. */
  const record = (
    id: string,
    entityType: NormalizedDesignation['entityType'],
    primaryName: string,
    aliases: string[] = [],
  ): NormalizedDesignation => {
    const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
    return {
      id,
      source,
      sourceEntryId,
      entityType,
      primaryName,
      payload: {
        aliases: aliases.map((name) => ({ name, nameType: 'aka' as const })),
        identifiers: [],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
      },
    };
  };
  const WONG_YUNG_FAI = 'bis_el:17d40f9e1dad307fb1e50519fe8bef47d1b8172a65c4efc62ea2a0bb';
  const RECORDS = [
    record('ofac_sdn:52347', 'vessel', 'PING AN'),
    record('eu:178426', 'organization', 'Bank of Industry and Mine'),
    record('ofac_consolidated:18283', 'organization', 'SME BANK', [
      'JSC RUSSIAN BANK FOR SMALL AND MEDIUM ENTERPRISES SUPPORT',
    ]),
    record('eu:183321', 'organization', 'Banca Finservice S.A.', ['JSC “Bank Finservice”']),
    record('uk:INU0342', 'organization', 'BANCO INTERNACIONAL DE DESARROLLO CA', [
      'Banco Internacional De Desarrollo, C.A.',
    ]),
    record('ofac_sdn:39693', 'vessel', 'SAINT LIGHT', ['STELLAR ORACLE', 'YOUNG YONG']),
    record('eu:5597', 'person', 'RYOM Yong'),
    record('eu:6847', 'person', 'Yong Chol KIM', ['Young-chul KIM', 'Yong-Chol KIM']),
    record(WONG_YUNG_FAI, 'person', 'Wong Yung Fai'),
    record('ofac_sdn:24514', 'person', 'Qasim Naim', ['Qassem Naim', 'Kassem Naim']),
    record('eu:3361', 'person', 'Musa Hilal Abdalla ALNSIEM', ['Al Nasim', 'AlNasim']),
    record('uk:AQD0276', 'person', 'NESSIM BEN ROMDHANE SAHRAOUI', ['Nasim al-Sahrawi']),
    record('ofac_sdn:12627', 'person', 'GADDAFI Hannibal', ['QADHAFI Hannibal Muammar']),
    record('eu:6093', 'person', 'Hannibal Muammar QADHAFI'),
    record('uk:LIB0051', 'person', 'HANNIBAL MUAMMAR QADHAFI'),
    record('un:690771', 'person', 'HANNIBAL MUAMMAR QADHAFI'),
    record('ofac_sdn:12608', 'person', 'QADHAFI Saif al-Islam', ['GADDAFI Saif al-Islam']),
    record('eu:6097', 'person', 'Saif al-Islam QADHAFI'),
    record('uk:LIB0064', 'person', 'SAIF AL-ISLAM QADHAFI'),
    record('un:690778', 'person', 'SAIF AL-ISLAM QADHAFI'),
    record('eu:128875', 'organization', 'Kaniyat Militia', ['Brygada Kani', 'Brigade Kani']),
    record('ofac_sdn:29368', 'organization', 'Kaniyat militia', ['Kani Brigade']),
    record('uk:LIB0074', 'organization', 'al-Kaniyat', ['Kani Brigade']),
    record('eu:131805', 'person', 'Saleh Mesfer Saleh Al Shaer', ['Saleh Mosfer Saleh al Shaer']),
    record('uk:YEM0009', 'person', 'Saleh Mesfer Saleh Al Shaer', ['Saleh Mosfer Saleh al Shaer']),
    record('un:6908863', 'person', 'SALEH MESFER SALEH AL SHAER', ['Saleh Mosfer Saleh al Shaer']),
    record('ofac_sdn:31192', 'person', 'Alshaer Saleh Mesfer', ['Al-Shaer Salih Misfer']),
    record('eu:150199', 'organization', 'Alfa-Bank JSC', ['Альфа-Банк']),
    record('ofac_sdn:34682', 'organization', 'JOINT STOCK COMPANY ALFA-BANK', [
      'АКЦИОНЕРНОЕ ОБЩЕСТВО АЛЬФА-БАНК',
    ]),
    record('uk:BEL0166', 'organization', 'CJSC Alfa Bank Belarus', ['ЗАО Альфа-Банк']),
    record('uk:RUS1074', 'organization', 'Alfa-Bank JSC', ['Альфа-Банка']),
    record('uk:AQD0158', 'person', 'BOUBEKEUR BOULGHITI', ['Abou Bakr Al Djazairi']),
    record('uk:LIB0006', 'organization', 'Libyan Agricultural Bank', [
      'Al Masraf Al Zirae Agricultural Bank',
    ]),
  ];

  beforeEach(async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations(RECORDS);
  });

  /** One screen through the tool: each hit as `list:id matchType covered/total phonetic`, and the text. */
  const screen = async (name: string, matchMode: 'strict' | 'fuzzy' = 'strict') => {
    const result = await runToolContract(screenNameTool, { name, matchMode, limit: 100 });
    expect(result.isError).toBeFalsy();
    const { hits } = result.structuredContent as {
      hits: {
        source: SourceCode;
        sourceEntryId: string;
        matchType: string;
        queryTokenCoverage?: { covered: number; phonetic?: number; total: number };
      }[];
    };
    return {
      rows: hits.map(({ source, sourceEntryId, matchType, queryTokenCoverage: cov }) =>
        [
          `${source}:${sourceEntryId}`,
          matchType,
          cov && `${cov.covered}/${cov.total}`,
          cov?.phonetic,
        ]
          .filter((part) => part !== undefined)
          .join(' '),
      ),
      ids: hits.map((hit) => `${hit.source}:${hit.sourceEntryId}`),
      text: result.content.map((block) => ('text' in block ? block.text : '')).join('\n'),
    };
  };

  it('PING AN returns ofac_sdn 52347 alone', async () => {
    const { rows, text } = await screen('PING AN');
    expect(rows).toEqual(['ofac_sdn:52347 exact']);
    expect(text).not.toContain('Bank of Industry and Mine');
  });

  it('YOUNG YONG returns no record with one word covering both query words', async () => {
    const { rows, text } = await screen('YOUNG YONG');
    expect(rows).toEqual(['ofac_sdn:39693 exact', `${WONG_YUNG_FAI} approximate 2/2 1`]);
    expect(text).toContain('covers 2/2 query tokens (1 by sound)');
    expect(text).not.toContain('RYOM Yong');
    expect(text).not.toContain('Yong Chol KIM');
  });

  it('Naim Qasim returns no Al Nasim or Nasim al-Sahrawi', async () => {
    const { ids } = await screen('Naim Qasim');
    expect(ids).toEqual(['ofac_sdn:24514']);
  });

  it('Hannibal Gaddafi returns eu 6093, uk LIB0051, un 690771 at 2/2 with one word by sound', async () => {
    const { rows, text } = await screen('Hannibal Gaddafi');
    expect(rows).toEqual([
      'ofac_sdn:12627 strong',
      'eu:6093 approximate 2/2 1',
      'uk:LIB0051 approximate 2/2 1',
      'un:690771 approximate 2/2 1',
    ]);
    expect(text).toContain(
      '### Hannibal Muammar QADHAFI — approximate · score 1 · covers 2/2 query tokens (1 by sound)\n',
    );
  });

  it('Saif al-Islam Gaddafi returns eu 6097, uk LIB0064, un 690778 at 4/4 with one word by sound', async () => {
    const { rows } = await screen('Saif al-Islam Gaddafi');
    expect(rows).toEqual([
      'ofac_sdn:12608 strong',
      'eu:6097 approximate 4/4 1',
      'uk:LIB0064 approximate 4/4 1',
      'un:690778 approximate 4/4 1',
    ]);
  });

  it('Brygada Kani returns Kani Brigade on ofac_sdn 29368 and uk LIB0074 (0.8476 by sound)', async () => {
    const { rows } = await screen('Brygada Kani');
    expect(rows).toEqual([
      'eu:128875 exact',
      'ofac_sdn:29368 approximate 2/2 1',
      'uk:LIB0074 approximate 2/2 1',
    ]);
  });

  it('Saleh Mosfer Saleh al Shaer still returns ofac_sdn 31192', async () => {
    const { rows } = await screen('Saleh Mosfer Saleh al Shaer');
    expect(rows).toEqual([
      'eu:131805 exact',
      'uk:YEM0009 exact',
      'un:6908863 exact',
      'ofac_sdn:31192 approximate 4/5',
    ]);
  });

  it('Saleh Mosfer Saleh al Shaer gives its repeated saleh one name word: no Saleh Saleh Mosfer', async () => {
    // Synthetic: `saleh` twice and `mosfer`, but no `shaer`.
    await harness.service.ingestDesignations([
      record('ofac_sdn:SYN-98', 'person', 'Saleh Saleh Mosfer'),
    ]);
    const { rows, text } = await screen('Saleh Mosfer Saleh al Shaer');
    expect(rows).toEqual([
      'eu:131805 exact',
      'uk:YEM0009 exact',
      'un:6908863 exact',
      'ofac_sdn:31192 approximate 4/5',
    ]);
    expect(text).not.toContain('Saleh Saleh Mosfer');
  });

  it('Альфа-Банк returns no uk AQD0158 or LIB0006, and still uk RUS1074 and BEL0166', async () => {
    const { ids, text } = await screen('Альфа-Банк');
    expect(ids).toEqual(['eu:150199', 'ofac_sdn:34682', 'uk:BEL0166', 'uk:RUS1074']);
    expect(text).not.toContain('Abou Bakr Al Djazairi');
    expect(text).not.toContain('Al Masraf Al Zirae Agricultural Bank');
  });

  it('PING AN in fuzzy mode excludes bank names that share only a form or article and drops sub-floor sound counts (#102)', async () => {
    const { rows, ids, text } = await screen('PING AN', 'fuzzy');
    expect(ids).not.toContain('eu:178426');
    expect(ids).not.toContain('ofac_consolidated:18283');
    expect(rows).toContain('ofac_sdn:52347 exact');
    expect(text).not.toContain('Bank of Industry and Mine');
    expect(text).not.toContain('by sound');
  });

  it('Nikolaj Petrovitj NIKOLAJEV in fuzzy mode excludes KOZITSYN and reports 2/3 on both surfaces (#102)', async () => {
    await harness.service.ingestDesignations([
      record('eu:135080', 'person', 'Nikolaj Petrovitj NIKOLAJEV'),
      record('eu:134191', 'person', 'Nikolaj Petrovitj BURLJAJEV'),
      record('eu:7384', 'person', 'Nikolaj Ivanovitj KOZITSYN'),
    ]);
    const { rows, ids, text } = await screen('Nikolaj Petrovitj NIKOLAJEV', 'fuzzy');
    expect(ids).not.toContain('eu:7384');
    expect(rows).toEqual(['eu:135080 exact', 'eu:134191 approximate 2/3']);
    expect(text).toContain(
      '### Nikolaj Petrovitj BURLJAJEV — approximate · score 1 · covers 2/3 query tokens\n',
    );
    expect(text).not.toContain('KOZITSYN');
  });
});

describe('public-company spellings of PLC on both tool surfaces (issue #101)', () => {
  let harness: SeededService;
  afterEach(async () => {
    await harness.cleanup();
  });

  /** A published organization record: its primary name, then aliases, as the lists carry them. */
  const record = (
    id: string,
    primaryName: string,
    aliases: string[] = [],
  ): NormalizedDesignation => {
    const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
    return {
      id,
      source,
      sourceEntryId,
      entityType: 'organization',
      primaryName,
      payload: {
        aliases: aliases.map((name) => ({ name, nameType: 'aka' as const })),
        identifiers: [],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
      },
    };
  };
  const MEHL = 'a90c8b8a90682c265b5f4fd4da267ace4ad1cb81adc2eb0fdf739c0a';
  const RECORDS = [
    record('ofac_sdn:58644', 'MERITWISE GROUP PUBLIC LTD'),
    record('ofac_sdn:31517', 'Myanma Economic Holdings Public Company Limited', [
      'Myanmar Economic Holding Limited',
      'MEHL',
    ]),
    record(
      'ofac_sdn:50005',
      'Scientific Research Institute for Optoelectronic Instrument Engineering',
      [
        'Public Limited Company Scientific Research Institute For Optoelectronic Instrument Engineering',
        'AO NII OEP',
      ],
    ),
    record('eu:129450', 'Myanmar  Economic  Holdings  Public  Company  Ltd'),
    record('eu:179619', 'Evraz PLC', ['Evraz Nyrt.']),
    record('uk:GHR0080', 'Myanmar Economic Holdings Public Company Ltd', [
      'MEHL',
      'Myanmar Economic Holdings Limited',
    ]),
    record('uk:RUS1027', 'Evraz PLC', ['Евраз']),
    record(`bis_el:${MEHL}`, 'Myanmar Economic Holdings Limited', [
      'MEHL',
      'Myanma Economic Holdings Limited',
      'Myanma Economic Holdings Public Company Limited',
      'Myanmar Business Holdings Public Company Limited',
      'Myanmar Economic Holdings Public Company Limited',
      'UMEH',
      'Union of Myanmar Economic Holdings Company Limited',
      'Union of Myanmar Economic Holdings Limited.',
    ]),
  ];

  beforeEach(async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations(RECORDS);
  });

  /** One screen through the tool: its strict hits as `list:id matchType "matched name"`, and the text. */
  const screen = async (name: string) => {
    const result = await runToolContract(screenNameTool, { name, limit: 100 });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      hits: { source: SourceCode; sourceEntryId: string; matchType: string; matchedName: string }[];
      matchModeUsed: string;
      normalizedQuery: string;
    };
    return {
      ...structured,
      strict: structured.hits
        .filter((hit) => hit.matchType !== 'approximate')
        .map((hit) => `${hit.source}:${hit.sourceEntryId} ${hit.matchType} "${hit.matchedName}"`),
      text: result.content.map((block) => ('text' in block ? block.text : '')).join('\n'),
    };
  };

  it('Meritwise Group PLC returns ofac_sdn 58644 as strong', async () => {
    const { strict, matchModeUsed, text } = await screen('Meritwise Group PLC');
    expect(strict).toEqual(['ofac_sdn:58644 strong "MERITWISE GROUP PUBLIC LTD"']);
    expect(matchModeUsed).toBe('strict');
    expect(text).toContain('### MERITWISE GROUP PUBLIC LTD — strong\n');
  });

  it('Myanmar Economic Holdings PLC returns eu 129450, uk GHR0080 and bis_el MEHL as strong', async () => {
    const { strict, text } = await screen('Myanmar Economic Holdings PLC');
    expect(strict).toEqual([
      'eu:129450 strong "Myanmar  Economic  Holdings  Public  Company  Ltd"',
      'uk:GHR0080 strong "Myanmar Economic Holdings Public Company Ltd"',
      `bis_el:${MEHL} strong "Myanmar Economic Holdings Public Company Limited"`,
    ]);
    expect(text).toContain('### Myanmar Economic Holdings Public Company Ltd — strong\n');
    expect(text).toContain(
      '**Matched on:** "Myanmar Economic Holdings Public Company Limited" (aka)',
    );
  });

  it('Evraz Public Ltd returns eu 179619 and uk RUS1027 as strong', async () => {
    const { strict, text } = await screen('Evraz Public Ltd');
    expect(strict).toEqual(['eu:179619 strong "Evraz PLC"', 'uk:RUS1027 strong "Evraz PLC"']);
    expect(text).toContain('### Evraz PLC — strong\n');
  });

  it('Myanma Economic Holdings Ltd still returns ofac_sdn 31517 as strong', async () => {
    const { strict, text } = await screen('Myanma Economic Holdings Ltd');
    expect(strict).toEqual([
      'ofac_sdn:31517 strong "Myanma Economic Holdings Public Company Limited"',
      `bis_el:${MEHL} strong "Myanma Economic Holdings Limited"`,
    ]);
    expect(text).toContain('### Myanma Economic Holdings Public Company Limited — strong\n');
  });

  it('Myanmar Economic Holdings Company Limited still returns eu 129450 and uk GHR0080 as strong', async () => {
    const { strict } = await screen('Myanmar Economic Holdings Company Limited');
    expect(strict).toEqual([
      'eu:129450 strong "Myanmar  Economic  Holdings  Public  Company  Ltd"',
      'uk:GHR0080 strong "Myanmar Economic Holdings Public Company Ltd"',
      `bis_el:${MEHL} strong "Myanmar Economic Holdings Public Company Limited"`,
    ]);
  });

  it('Myanma Economic Holdings Public Company Limited Ltd still returns ofac_sdn 31517 as strong', async () => {
    const { strict, matchModeUsed, text } = await screen(
      'Myanma Economic Holdings Public Company Limited Ltd',
    );
    expect(strict).toEqual([
      'ofac_sdn:31517 strong "Myanma Economic Holdings Public Company Limited"',
      `bis_el:${MEHL} strong "Myanma Economic Holdings Public Company Limited"`,
    ]);
    expect(matchModeUsed).toBe('strict');
    expect(text).toContain('### Myanma Economic Holdings Public Company Limited — strong\n');
    expect(text).toContain('### Myanmar Economic Holdings Limited — strong\n');
  });

  it('Meritwise Group Ltd still returns ofac_sdn 58644 as strong', async () => {
    const { strict } = await screen('Meritwise Group Ltd');
    expect(strict).toEqual(['ofac_sdn:58644 strong "MERITWISE GROUP PUBLIC LTD"']);
  });

  it('Scientific Research Institute … Ltd does not return ofac_sdn 50005 as strong, and that alias still screens exact', async () => {
    const ltd = await screen(
      'Scientific Research Institute For Optoelectronic Instrument Engineering Ltd',
    );
    expect(ltd.strict).toEqual([]);
    expect(ltd.text).not.toContain('— strong');
    const alias = await screen(
      'Public Limited Company Scientific Research Institute For Optoelectronic Instrument Engineering',
    );
    expect(alias.strict).toEqual([
      'ofac_sdn:50005 exact "Public Limited Company Scientific Research Institute For Optoelectronic Instrument Engineering"',
    ]);
    expect(alias.text).toContain(
      '### Scientific Research Institute for Optoelectronic Instrument Engineering — exact\n',
    );
  });

  it('leaves normalizedQuery and exact as they were', async () => {
    const plc = await screen('Meritwise Group PLC');
    expect(plc.normalizedQuery).toBe('meritwise group plc');
    expect(plc.text).toContain('meritwise group plc');
    const own = await screen('MERITWISE GROUP PUBLIC LTD');
    expect(own.normalizedQuery).toBe('meritwise group public ltd');
    expect(own.strict).toEqual(['ofac_sdn:58644 exact "MERITWISE GROUP PUBLIC LTD"']);
  });

  it('leaves GLEIF resolution as it was: a PLC query never resolves a public-company name strictly', async () => {
    const lei = '2549001MERITWISE0001';
    await harness.service.ingestLeiEntities([
      {
        lei,
        legalName: 'MERITWISE GROUP PUBLIC LTD',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
    ]);
    const result = await runToolContract(resolveEntityTool, { name: 'Meritwise Group PLC' });
    expect(result.isError).toBeFalsy();
    const { matches, matchModeUsed } = result.structuredContent as {
      matches: { lei: string; matchType: string }[];
      matchModeUsed: string;
    };
    expect(matchModeUsed).toBe('fuzzy');
    expect(matches.filter((match) => match.lei === lei).map((match) => match.matchType)).toEqual([
      'approximate',
    ]);
  });
});

describe('designation merge and deduplication', () => {
  let standalone: SeededService;

  afterEach(async () => {
    await standalone.cleanup();
  });

  it('replaces one source ID while retaining the same entity from another list', async () => {
    standalone = await freshService();
    const shared = (source: 'eu' | 'ofac_sdn', alias: string): NormalizedDesignation => ({
      id: `${source}:DUP-1`,
      source,
      sourceEntryId: 'DUP-1',
      entityType: 'organization',
      primaryName: 'Shared Meridian Holdings',
      program: source === 'eu' ? 'EU-REGIME' : 'OFAC-PROGRAM',
      payload: {
        aliases: [{ name: alias, nameType: 'aka' }],
        identifiers: [],
        addresses: [{ full: `${source} published address` }],
        datesOfBirth: [],
        nationalities: [],
      },
    });

    await standalone.service.ingestDesignations([
      shared('eu', 'Old Meridian Alias'),
      shared('ofac_sdn', 'OFAC Meridian Alias'),
    ]);
    await standalone.service.ingestDesignations([shared('eu', 'Current Meridian Alias')]);
    await standalone.service.markSanctionsReady(2);

    const result = await standalone.service.screenName(
      { ...defaults, query: 'Shared Meridian Holdings' },
      createMockContext(),
    );
    expect(result.hits.filter((hit) => hit.sourceEntryId === 'DUP-1')).toHaveLength(2);
    expect(new Set(result.hits.map((hit) => hit.designationId)).size).toBe(2);

    const eu = await standalone.service.getDesignation('eu', 'DUP-1');
    expect(eu?.payload.aliases).toEqual([{ name: 'Current Meridian Alias', nameType: 'aka' }]);
    expect(eu?.payload.aliases).not.toContainEqual({ name: 'Old Meridian Alias', nameType: 'aka' });
    expect((await standalone.service.getDesignation('ofac_sdn', 'DUP-1'))?.program).toBe(
      'OFAC-PROGRAM',
    );
  });
});

// ─── Native-script names (issue #20) ────────────────────────────────────────────

const nativeScriptDesignation = (
  id: string,
  primaryName: string,
  aliases: string[],
): NormalizedDesignation => {
  const [source, sourceEntryId] = id.split(':') as [NormalizedDesignation['source'], string];
  return {
    id,
    source,
    sourceEntryId,
    entityType: 'organization',
    primaryName,
    payload: {
      aliases: aliases.map((name) => ({ name, nameType: 'aka' as const })),
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  };
};

const nativeScriptDesignations: NormalizedDesignation[] = [
  nativeScriptDesignation('eu:514', 'عبد المنان آغا', ['Abdul Manan Agha']),
  nativeScriptDesignation('eu:327', 'Comité de soutien afghan', ['Αφγανική Επιτροπή Στήριξης']),
  nativeScriptDesignation('ofac_sdn:16819', 'WANG, Guoying', ['王 国英']),
  nativeScriptDesignation('ofac_sdn:22986', 'Hwaryo Bank', ['화려은행']),
  // Each of the next three carries a Latin homoglyph or digit run inside another
  // script: a Latin `i` in `Валерiївна`, Latin `OOO`, and `2021`.
  nativeScriptDesignation('eu:118627', 'Ольга Валерiївна ПОЗДНЯКОВА', []),
  nativeScriptDesignation('eu:129952', 'OOO «Ромашка»', []),
  nativeScriptDesignation('eu:130001', 'Интер Трейд 2021', []),
];

describe('native-script names (issue #20)', () => {
  let standalone: SeededService;

  beforeEach(async () => {
    standalone = await freshService();
    await standalone.service.ingestDesignations(nativeScriptDesignations);
    await standalone.service.markSanctionsReady(nativeScriptDesignations.length);
  });

  afterEach(async () => {
    await standalone.cleanup();
  });

  it.each([
    ['عبد المنان آغا', 'eu:514'],
    ['Αφγανική Επιτροπή Στήριξης', 'eu:327'],
    ['ΑΦΓΑΝΙΚΉ ΕΠΙΤΡΟΠΉ ΣΤΉΡΙΞΗΣ', 'eu:327'],
    ['王 国英', 'ofac_sdn:16819'],
    ['화려은행', 'ofac_sdn:22986'],
  ])('matches %j exactly on its published name', async (query, designationId) => {
    const result = await standalone.service.screenName({ ...defaults, query }, createMockContext());
    expect(result.normalizedQuery).not.toBe('');
    expect(result.modeUsed).toBe('strict');
    expect(result.hits[0]).toMatchObject({ designationId, matchType: 'exact' });
  });

  it('indexes every published name, primaries and aliases alike', async () => {
    const handle = await standalone.service.designations.raw();
    const published = nativeScriptDesignations.reduce(
      (n, d) => n + 1 + d.payload.aliases.length,
      0,
    );
    expect(handle.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM name').get()?.n).toBe(
      published,
    );
  });

  it('splits every folded name into exactly its fold tokens in the FTS5 index', async () => {
    const handle = await standalone.service.designations.raw();
    handle.exec(
      `CREATE VIRTUAL TABLE temp.name_terms USING fts5vocab(main, 'name_fts', 'instance')`,
    );
    // `name_fts` holds the `normalized` column alone, which strict matching reads.
    const terms = handle.prepare<{ term: string }>(
      `SELECT term FROM temp.name_terms WHERE doc = ? AND col = 'normalized' ORDER BY "offset"`,
    );
    const indexed = handle
      .prepare<{ rowid: number; normalized: string }>('SELECT rowid, normalized FROM name')
      .all();
    expect(indexed).toHaveLength(11);
    for (const row of indexed) {
      expect(
        terms.all(row.rowid).map((t) => t.term),
        row.normalized,
      ).toEqual(tokenize(row.normalized));
    }
  });

  it.each(['i', 'ooo', '2021'])(
    'never reports %j as an exact match on a name whose other letters were erased',
    async (query) => {
      const result = await standalone.service.screenName(
        { ...defaults, query, autoFallback: false },
        createMockContext(),
      );
      expect(result.hits.filter((hit) => hit.matchType === 'exact')).toEqual([]);
    },
  );

  it('keys no homoglyph residue: a mixed-script name carries no phonetic key', async () => {
    const handle = await standalone.service.designations.raw();
    const row = handle
      .prepare<{ phonetic: string }>(`SELECT phonetic FROM name WHERE designation_id = 'eu:118627'`)
      .get();
    expect(row?.phonetic).toBe('');
  });

  it('runs a native-script fuzzy query as fuzzy', async () => {
    const result = await standalone.service.screenName(
      { ...defaults, query: 'Αφγανική Επιτροπή Στηριξης', matchMode: 'fuzzy' },
      createMockContext(),
    );
    expect(result.modeUsed).toBe('fuzzy');
    expect(result.normalizedQuery).toBe('αφγανικη επιτροπη στηριξησ');
    expect(result.hits.some((hit) => hit.designationId === 'eu:327')).toBe(true);
  });
});

// ─── UK and UN native-script names (issue #87) ──────────────────────────────────
//
// Parsed from published UK and UN record shapes, so the names under test are the
// ones the ingest reads. OFAC 47800 publishes the same Han name, typed primary.

const NATIVE_UK_SOURCE = `<Designations>
  <Designation><UniqueID>GAC0076</UniqueID><IndividualEntityShip>Individual</IndividualEntityShip>
    <Names><Name><Name1>Levan</Name1><Name6>Murusidze</Name6><NameType>Primary Name</NameType></Name></Names>
    <NonLatinNames><NonLatinName><NameNonLatinScript>ლევან მურუსიძე</NameNonLatinScript><NonLatinScriptType>Georgian</NonLatinScriptType></NonLatinName></NonLatinNames>
  </Designation>
  <Designation><UniqueID>GHR0179</UniqueID><IndividualEntityShip>Individual</IndividualEntityShip>
    <Names>
      <Name><Name1>Zhi</Name1><Name6>Chen</Name6><NameType>Primary Name</NameType></Name>
      <Name><Name6>Vincent</Name6><NameType>Alias</NameType></Name>
    </Names>
    <NonLatinNames>
      <NonLatinName><NameNonLatinScript>ចេន ហ្ស៊ី</NameNonLatinScript><NonLatinScriptType>Khmer</NonLatinScriptType></NonLatinName>
      <NonLatinName><NameNonLatinScript>陈志</NameNonLatinScript><NonLatinScriptType>Chinese</NonLatinScriptType></NonLatinName>
    </NonLatinNames>
  </Designation>
  <Designation><UniqueID>CYB0044</UniqueID><IndividualEntityShip>Entity</IndividualEntityShip>
    <Names><Name><Name6>WUHAN XIAORUIZHI SCIENCE AND TECHNOLOGY COMPANY LIMITED </Name6><NameType>Primary Name</NameType></Name></Names>
    <NonLatinNames><NonLatinName><NameNonLatinScript>武汉晓睿智科技有限责任公司</NameNonLatinScript></NonLatinName></NonLatinNames>
  </Designation>
  <Designation><UniqueID>AQD0007</UniqueID><IndividualEntityShip>Entity</IndividualEntityShip>
    <Names>
      <Name><Name6>AL MOULATHAMOUN</Name6><NameType>Primary name</NameType></Name>
      <Name><Name6>Les Enturbannes</Name6><NameType>Alias</NameType></Name>
    </Names>
    <NonLatinNames>
      <NonLatinName><NameNonLatinScript>الملثمون</NameNonLatinScript></NonLatinName>
      <NonLatinName><NameNonLatinScript>Les Enturbannés</NameNonLatinScript></NonLatinName>
    </NonLatinNames>
  </Designation>
</Designations>`;

const NATIVE_UN_SOURCE = `<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL>
  <DATAID>6908048</DATAID><FIRST_NAME>SADDAM</FIRST_NAME><SECOND_NAME>HUSSEIN</SECOND_NAME><THIRD_NAME>AL-TIKRITI</THIRD_NAME>
  <REFERENCE_NUMBER>IQi.001</REFERENCE_NUMBER><NAME_ORIGINAL_SCRIPT>صدام حسين التكريتي</NAME_ORIGINAL_SCRIPT>
  <INDIVIDUAL_ALIAS><QUALITY>Low</QUALITY><ALIAS_NAME>Abu Ali</ALIAS_NAME></INDIVIDUAL_ALIAS>
</INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>`;

const ofacWuhan: NormalizedDesignation = {
  id: 'ofac_sdn:47800',
  source: 'ofac_sdn',
  sourceEntryId: '47800',
  entityType: 'organization',
  primaryName: 'WUHAN XIAORUIZHI SCIENCE AND TECHNOLOGY COMPANY LIMITED',
  payload: {
    aliases: [{ name: '武汉晓睿智科技有限责任公司', nameType: 'primary' }],
    identifiers: [],
    addresses: [],
    datesOfBirth: [],
    nationalities: [],
  },
};

describe('UK and UN native-script names (issue #87)', () => {
  let harness: SeededService;
  const parsed = () => [
    ...parseUk(parseXml(NATIVE_UK_SOURCE)),
    ...parseUn(parseXml(NATIVE_UN_SOURCE)),
  ];

  beforeEach(async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([...parsed(), ofacWuhan]);
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  const screen = (query: string, matchMode: 'strict' | 'fuzzy' = 'strict') =>
    harness.service.screenName({ ...defaults, query, matchMode }, createMockContext());

  it.each([
    ['ლევან მურუსიძე', ['uk:GAC0076'], 'aka'],
    ['ចេន ហ្ស៊ី', ['uk:GHR0179'], 'aka'],
    ['صدام حسين التكريتي', ['un:6908048'], 'primary'],
    ['武汉晓睿智科技有限责任公司', ['ofac_sdn:47800', 'uk:CYB0044'], undefined],
  ])('screens %j exactly onto the record that publishes it', async (query, ids, nameType) => {
    const result = await screen(query);
    expect(result.modeUsed).toBe('strict');
    expect(result.hits.map((hit) => hit.designationId).sort()).toEqual(ids);
    for (const hit of result.hits) {
      expect(hit).toMatchObject({ matchType: 'exact', matchedName: query });
      if (nameType) expect(hit.matchedNameType).toBe(nameType);
    }
  });

  it('indexes a name row for every published native-script name', async () => {
    const handle = await harness.service.designations.raw();
    const rows = handle
      .prepare<{ designation_id: string; name: string; name_type: string }>(
        `SELECT designation_id, name, name_type FROM name WHERE designation_id IN ('uk:GAC0076', 'uk:GHR0179', 'uk:CYB0044', 'uk:AQD0007', 'un:6908048') ORDER BY rowid`,
      )
      .all();
    expect(rows.filter((row) => row.designation_id === 'uk:GHR0179')).toEqual([
      { designation_id: 'uk:GHR0179', name: 'Zhi Chen', name_type: 'primary' },
      { designation_id: 'uk:GHR0179', name: 'Vincent', name_type: 'aka' },
      { designation_id: 'uk:GHR0179', name: 'ចេន ហ្ស៊ី', name_type: 'aka' },
      { designation_id: 'uk:GHR0179', name: '陈志', name_type: 'aka' },
    ]);
    expect(rows).toHaveLength(parsed().reduce((n, d) => n + 1 + d.payload.aliases.length, 0));
  });

  it('keeps the primary name and the Latin match of each record', async () => {
    expect((await harness.service.getDesignation('uk', 'GAC0076'))?.primaryName).toBe(
      'Levan Murusidze',
    );
    expect((await harness.service.getDesignation('un', '6908048'))?.primaryName).toBe(
      'SADDAM HUSSEIN AL-TIKRITI',
    );
    // The Names block's `Les Enturbannes` and the published `Les Enturbannés` fold
    // alike; the earlier row stays the match.
    for (const [query, matchedName] of [
      ['Les Enturbannés', 'Les Enturbannes'],
      ['Levan Murusidze', 'Levan Murusidze'],
      ['Saddam Hussein Al-Tikriti', 'SADDAM HUSSEIN AL-TIKRITI'],
    ] as const) {
      const [hit] = (await screen(query)).hits;
      expect(hit, query).toMatchObject({ matchType: 'exact', matchedName });
    }
    const fuzzy = await screen('Levan Murusidse', 'fuzzy');
    expect(fuzzy.hits.find((hit) => hit.designationId === 'uk:GAC0076')).toMatchObject({
      matchType: 'approximate',
      matchedName: 'Levan Murusidze',
    });
  });

  it('carries the native-script match on both tool surfaces', async () => {
    const result = await runToolContract(screenNameTool, { name: 'ლევან მურუსიძე' });
    expect(result.isError).toBeFalsy();
    const { hits } = result.structuredContent as {
      hits: { matchedName: string; matchedNameType: string; sourceEntryId: string }[];
    };
    expect(hits).toMatchObject([
      { sourceEntryId: 'GAC0076', matchedName: 'ლევან მურუსიძე', matchedNameType: 'aka' },
    ]);
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('"ლევან მურუსიძე" (aka)');
    expect(text).toContain('**Entry ID:** GAC0076');
  });
});

// ─── Transliterated-only records on a list a native-script name settled (issue #99) ──
//
// Published OFAC, EU, and UK records, names as the lists carry them (aliases trimmed),
// except ofac_sdn INT-1, which holds `ao` and `international`.

describe('transliterated-only records on a list a native-script strict hit settled (issue #99)', () => {
  let harness: SeededService;
  afterEach(async () => {
    await harness.cleanup();
  });

  const record = (
    id: string,
    primaryName: string,
    aliases: string[] = [],
  ): NormalizedDesignation => {
    const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
    return {
      id,
      source,
      sourceEntryId,
      entityType: 'organization',
      primaryName,
      payload: {
        aliases: aliases.map((name) => ({ name, nameType: 'aka' as const })),
        identifiers: [],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
      },
    };
  };
  const RECORDS = [
    record(
      'ofac_sdn:35337',
      'IZHEVSK UNMANNED SYSTEMS RESEARCH AND PRODUCTION ASSOCIATED LIMITED LIABILITY COMPANY',
      [
        'OOO NAUCHNO-PROIZVODSTVENNOYE OBYEDINENIYE IZHEVSKIYE BESPILOTNYE SISTEMY',
        'ООО НАУЧНО-ПРОИЗВОДСТВЕННОЕ ОБЪЕДИНЕНИЕ ИЖЕВСКИЕ БЕСПИЛОТНЫЕ СИСТЕМЫ',
      ],
    ),
    record('ofac_sdn:49352', 'LIMITED LIABILITY COMPANY UNMANNED SYSTEMS', ['Bespilotnye Sistemy']),
    record('eu:160491', 'SuperCam Unmanned  Systems Group', ['Беспилотные системы', 'SuperCam']),
    record('eu:175107', 'Limited Liability Company Unmanned Systems', [
      'ООО “Беспилотные Системы”',
    ]),
    record(
      'ofac_sdn:38097',
      'JOINT STOCK COMPANY PROMISING INDUSTRIAL AND INFRASTRUCTURE TECHNOLOGIES',
      ['Акционерное Общество Перспективные Промышленные и Инфраструктурные Технологии'],
    ),
    record('ofac_sdn:46688', 'Aktsionernoe Obshchestvo Promyshlennye Tekhnologii', ['AO Promtekh']),
    record('eu:172742', 'Promtech Joint Stock Company', [
      'Акционерное общество “Промышленные Технологии”',
      'АО “Промтех”',
    ]),
    record('ofac_sdn:48483', 'JOINT STOCK COMPANY INTEGRAL ZAPAD', [
      'Aktsionernoe Obshchestvo Integral Zapad',
    ]),
    record('ofac_sdn:INT-1', 'AO International Trading'),
    record('ofac_sdn:49417', 'JOINT STOCK COMPANY RUSSKIE ELEKTRICHESKIE DVIGATELI', [
      'Red AO',
      'Рэд АО',
    ]),
    record('ofac_sdn:48492', 'RED DOLPHIN JOINT STOCK COMPANY', ['AO Krasnyi Delfin']),
    record('eu:150199', 'Alfa-Bank JSC', ['Альфа-Банк']),
    record('ofac_sdn:34682', 'JOINT STOCK COMPANY ALFA-BANK', [
      'АКЦИОНЕРНОЕ ОБЩЕСТВО АЛЬФА-БАНК',
      'AO ALFA-BANK',
    ]),
    record('uk:BEL0166', 'CJSC Alfa Bank Belarus', ['ЗАО Альфа-Банк']),
    record('uk:RUS1074', 'Alfa-Bank JSC', ['Альфа-Банка']),
  ];

  beforeEach(async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations(RECORDS);
  });

  /** One screen through the tool: each hit as `list:id matchType [score] [covered/total]`, the enrichment, and the text. */
  const screen = async (name: string, sources: SourceCode[] = [...SOURCE_CODES]) => {
    const result = await runToolContract(screenNameTool, { name, sources, limit: 100 });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      hits: {
        source: SourceCode;
        sourceEntryId: string;
        matchType: string;
        matchedName: string;
        score?: number;
        queryTokenCoverage?: { covered: number; total: number };
      }[];
      fuzzySources?: SourceCode[];
      matchModeUsed: string;
      totalAvailable: number;
      totalAvailableBasis: string;
    };
    return {
      structured,
      rows: structured.hits.map(
        ({ source, sourceEntryId, matchType, score, queryTokenCoverage: cov }) =>
          [`${source}:${sourceEntryId}`, matchType, score, cov && `${cov.covered}/${cov.total}`]
            .filter((part) => part !== undefined)
            .join(' '),
      ),
      text: result.content.map((block) => ('text' in block ? block.text : '')).join('\n'),
    };
  };

  it('Беспилотные системы returns ofac_sdn 49352 as approximate beside 35337 as strong, fuzzySources naming ofac_sdn', async () => {
    const { structured, rows, text } = await screen('Беспилотные системы');
    expect(rows).toEqual([
      'eu:160491 exact',
      'ofac_sdn:35337 strong',
      'eu:175107 strong',
      'ofac_sdn:49352 approximate 1 2/2',
    ]);
    expect(structured.hits[3]?.matchedName).toBe('Bespilotnye Sistemy');
    expect(structured).toMatchObject({
      matchModeUsed: 'strict',
      fuzzySources: [...SOURCE_CODES],
      totalAvailable: 4,
      totalAvailableBasis: 'lower_bound',
    });
    expect(text).toContain(
      '### LIMITED LIABILITY COMPANY UNMANNED SYSTEMS — approximate · score 1 · covers 2/2 query tokens\n',
    );
    expect(text).toContain('**Matched on:** "Bespilotnye Sistemy" (aka)');
    expect(text).toContain(`**fuzzySources:** ${SOURCE_CODES.join(', ')}`);
    expect(text.indexOf('**Entry ID:** 35337')).toBeLessThan(text.indexOf('**Entry ID:** 49352'));
    expect(text).toContain(SCREENING_CAVEAT);

    // On OFAC alone the read is the only pass: no candidate budget, so the count is exact.
    const alone = await screen('Беспилотные системы', ['ofac_sdn']);
    expect(alone.rows).toEqual(['ofac_sdn:35337 strong', 'ofac_sdn:49352 approximate 1 2/2']);
    expect(alone.structured).toMatchObject({
      fuzzySources: ['ofac_sdn'],
      totalAvailable: 2,
      totalAvailableBasis: 'exact',
    });
    expect(alone.text).toContain('**fuzzySources:** ofac_sdn');
  });

  it('Акционерное общество “Промышленные Технологии” returns ofac_sdn 46688 beside the 38097 strict hit', async () => {
    const { rows, text } = await screen('Акционерное общество “Промышленные Технологии”');
    expect(rows).toEqual([
      'eu:172742 exact',
      'ofac_sdn:38097 strong',
      'ofac_sdn:46688 approximate 1 4/4',
    ]);
    expect(text).toContain(
      '### Aktsionernoe Obshchestvo Promyshlennye Tekhnologii — approximate · score 1 · covers 4/4 query tokens\n',
    );
  });

  it('ао integral gains no hit matching only International, and Рэд АО no … Red … Joint Stock Company', async () => {
    // Each screen searched OFAC with the read, and found no name holding every word.
    const integral = await screen('ао integral', ['ofac_sdn']);
    expect(integral.rows).toEqual(['ofac_sdn:48483 strong']);
    expect(integral.structured.fuzzySources).toEqual(['ofac_sdn']);
    expect(integral.text).not.toContain('AO International Trading');
    const red = await screen('Рэд АО', ['ofac_sdn']);
    // `JOINT STOCK COMPANY` is `АО`, as in any strict match.
    expect(red.rows).toEqual(['ofac_sdn:49417 exact', 'ofac_sdn:48492 approximate 1 2/2']);
    expect(red.structured.fuzzySources).toEqual(['ofac_sdn']);
    expect(red.text).toContain('RED DOLPHIN JOINT STOCK COMPANY');
  });

  it('a Latin-script screen returns the same hits, match types, scores and totalAvailableBasis (characterization)', async () => {
    const { structured, rows } = await screen('Bespilotnye Sistemy');
    // 35337's own transliteration holds both words: strict. The EU publishes these
    // two only in Cyrillic, which the fuzzy completion compares by romanization (#57).
    expect(rows).toEqual([
      'ofac_sdn:49352 exact',
      'ofac_sdn:35337 strong',
      'eu:160491 approximate 1 2/2',
      'eu:175107 approximate 1 2/2',
    ]);
    expect(structured).toMatchObject({
      fuzzySources: SOURCE_CODES.filter((code) => code !== 'ofac_sdn'),
      totalAvailable: 4,
      totalAvailableBasis: 'lower_bound',
    });
  });

  it('Альфа-Банк still returns uk RUS1074 beside BEL0166', async () => {
    const { rows, text } = await screen('Альфа-Банк');
    expect(rows).toEqual([
      'eu:150199 exact',
      'ofac_sdn:34682 strong',
      'uk:BEL0166 strong',
      'uk:RUS1074 approximate 1 2/2',
    ]);
    expect(text).toContain('**Entry ID:** BEL0166');
    expect(text).toContain('**Entry ID:** RUS1074');
  });
});

describe('address places, exact full-name ranking, common-only order, and dotted-letter typos (issues #148, #154, #156, #157)', () => {
  let harness: SeededService;
  afterEach(async () => {
    await harness.cleanup();
  });

  const record = (
    id: string,
    entityType: NormalizedDesignation['entityType'],
    primaryName: string,
    extra: { aliases?: string[]; addresses?: string[] } = {},
  ): NormalizedDesignation => {
    const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
    return {
      id,
      source,
      sourceEntryId,
      entityType,
      primaryName,
      payload: {
        aliases: (extra.aliases ?? []).map((name) => ({ name, nameType: 'aka' as const })),
        identifiers: [],
        addresses: (extra.addresses ?? []).map((full) => ({ full })),
        datesOfBirth: [],
        nationalities: [],
      },
    };
  };
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>): string =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

  it('ranks a one-word company ahead of city-only names using mirror-derived 1-word and 2-word address places (issue #148)', async () => {
    harness = await seededGlobalService();
    // Seed 6 records with addresses in Tehran, Dubai, Hong Kong, Abu Dhabi, New York, St Petersburg, and Shanghai.
    // Use realistic postal/street prefixes so extraction proves it skips digits and street/floor/district terms.
    const addrFillers = Array.from({ length: 6 }, (_, i) =>
      record(`un:ADDR-${i}`, 'organization', `Unrelated Filler Entity ${i}`, {
        addresses: [
          `No. ${i + 1} Ferdowsi Ave, 3rd Floor, Tehran, 11365, Iran`,
          `PO Box ${700 + i}, Abu Dhabi, United Arab Emirates`,
          `480 Park Avenue, Apt. ${i + 1}B, New York, NY, 10022, United States`,
          `2 Liter a Pl. Rastrelli, St. Petersburg, 191124, Russia`,
          `Flat ${i + 1}, Ground Floor, Haidian District, Hong Kong, China`,
          `No. ${i + 1} Nanjing Road, Shanghai, 200001, China`,
        ],
      }),
    );
    // Alias inflation: 120 Gazprom designations x 3 aliases = 360 name rows (> 200), still rare by distinct designations (#154 + #148).
    const gazpromAliases = Array.from({ length: 120 }, (_, i) =>
      record(`eu:GAZ-${i}`, 'organization', `Gazprom Subsidiary ${i}`, {
        aliases: [`Gazprom Sub Alias A ${i}`, `Gazprom Sub Alias B ${i}`],
      }),
    );
    await harness.service.ingestDesignations([
      ...addrFillers,
      ...gazpromAliases,
      // Place-named competitors that sort ahead by list/ID if tied.
      record('ofac_sdn:100', 'organization', 'MSP Kala Naft Co. Tehran'),
      record('ofac_sdn:101', 'organization', 'Hong Kong Ltd'),
      record('ofac_sdn:102', 'organization', 'Abu Dhabi LLC'),
      record('ofac_sdn:103', 'organization', 'Rim Group Properties of New York'),
      record('ofac_sdn:104', 'organization', 'Joint Stock Company The St. Petersburg Exchange'),
      record('ofac_sdn:105', 'organization', 'Shanghai Electric'),
      record('ofac_sdn:106', 'organization', 'Tehran Pishro Trading Co.'),
      record('ofac_sdn:107', 'organization', 'Behran Trading Company'),
      record('ofac_sdn:108', 'organization', 'Tehran Gostaresh'),
      record('ofac_sdn:109', 'organization', 'Bank of Moscow'),
      record('ofac_sdn:110', 'person', 'Sergei Borissovich Korolev'),
      record('ofac_sdn:111', 'person', 'Sergei Ivanov'),
      record('ofac_sdn:112', 'organization', 'Research Production Association North'),
      // Targets sorting AFTER the place-only entries by list order (`uk` after `ofac_sdn`).
      record('uk:200', 'organization', 'Huawei Technologies Co., Ltd.'),
      record('uk:201', 'organization', 'VTB Bank PJSC'),
      record('uk:202', 'organization', 'Rosneft Oil Company'),
      // Common words for Tehran Trading Group, Bank of Moscow, Sergei Korolev, Research Production Association Shanghai.
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:C-T-${i}`, 'organization', `Trading Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:C-G-${i}`, 'organization', `Group Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:C-B-${i}`, 'organization', `Bank Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:C-S-${i}`, 'person', `Sergei Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:C-R-${i}`, 'organization', `Research Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:C-P-${i}`, 'organization', `Production Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:C-A-${i}`, 'organization', `Association Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:C-ABU-${i}`, 'person', `Abu Filler ${i}`),
      ),
      // 6 addresses in Korolev and Moscow so both are mirror-derived places.
      ...Array.from({ length: 6 }, (_, i) =>
        record(`un:KM-${i}`, 'organization', `Other Place Filler ${i}`, {
          addresses: [`10 Main St, Korolev, Moscow, Russia`],
        }),
      ),
    ]);

    for (const [query, expectedPrefix] of [
      ['Huawei Tehran', 'Huawei Technologies'],
      ['Gazprom Tehran', 'Gazprom Subsidiary'],
      ['Huawei Hong Kong', 'Huawei Technologies'],
      ['VTB Abu Dhabi', 'VTB Bank'],
      ['Gazprom New York', 'Gazprom Subsidiary'],
      ['Rosneft St Petersburg', 'Rosneft Oil Company'],
      ['Tehran Gostaresh', 'Tehran Gostaresh'],
      ['Bank of Moscow', 'Bank of Moscow'],
      ['Tehran Trading Group', 'Tehran Pishro Trading'],
      ['Sergei Korolev', 'Sergei Borissovich Korolev'],
    ] as const) {
      const res = await runToolContract(screenNameTool, { name: query, limit: 5 });
      const { hits } = res.structuredContent as { hits: { matchedName: string }[] };
      expect(hits[0]?.matchedName, query).toContain(expectedPrefix);
      expect(textOf(res), query).toContain(`### ${hits[0]?.matchedName}`);
    }

    // Single-word Shanghai-only hit is NOT admitted for Research Production Association Shanghai.
    const rpa = await runToolContract(screenNameTool, {
      name: 'Research Production Association Shanghai',
      limit: 25,
    });
    const rpaHits = (rpa.structuredContent as { hits: { matchedName: string }[] }).hits;
    expect(rpaHits[0]?.matchedName).toBe('Research Production Association North');
    expect(rpaHits.map((h) => h.matchedName)).not.toContain('Shanghai Electric');

    // Simulating an older v2: mirror rebuilds address_place automatically on reopen via NAME_STAMP_VERSION (v3:).
    const raw = await harness.service.designations.raw();
    raw.exec("DELETE FROM address_place; UPDATE name_index_stamp SET stamp = 'v2:older';");
    harness = await restartGlobalService(harness);
    const reopened = await runToolContract(screenNameTool, { name: 'Huawei Tehran', limit: 3 });
    const reopenedHits = (reopened.structuredContent as { hits: { matchedName: string }[] }).hits;
    expect(reopenedHits[0]?.matchedName).toContain('Huawei Technologies');
    const reopenedRaw = await harness.service.designations.raw();
    expect(
      reopenedRaw.prepare<{ stamp: string }>('SELECT stamp FROM name_index_stamp').get()?.stamp,
    ).toMatch(/^v3:/);
    expect(
      reopenedRaw
        .prepare<{ count: number }>("SELECT count FROM address_place WHERE place = 'tehran'")
        .get()?.count,
    ).toBeGreaterThanOrEqual(6);
  });

  it('ranks exact rare words ahead of loose full names and guards loose-rare admission (issue #154)', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      // Loose `Iran Air` sorts ahead by entry ID if tied.
      record('ofac_sdn:100', 'organization', 'Iran Air'),
      record('ofac_sdn:101', 'organization', 'Niru Battery Mfg. Co.'),
      record('ofac_sdn:11195', 'organization', 'IRAN AIRCRAFT MANUFACTURING INDUSTRIAL COMPANY'),
      // Noise candidates for Idmon.
      record('eu:200', 'person', 'Lajonel Dimon'),
      record('eu:201', 'organization', 'Valstybes Imone Keliu Prieziura'),
      record(
        'mdb_debarred:300',
        'organization',
        'Idmon Engineering and Construction Company Limited',
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:IR-${i}`, 'organization', `Iran Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:EN-${i}`, 'organization', `Engineering Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:CO-${i}`, 'organization', `Construction Filler ${i}`),
      ),
    ]);

    const iran = await runToolContract(screenNameTool, {
      name: 'Iran Aircraft Mfg. In. Co.',
      limit: 5,
    });
    const iranHits = (
      iran.structuredContent as { hits: { sourceEntryId: string; matchedName: string }[] }
    ).hits;
    expect(iranHits[0]?.sourceEntryId).toBe('11195');
    expect(textOf(iran)).toContain('### IRAN AIRCRAFT MANUFACTURING INDUSTRIAL COMPANY');

    const idmon = await runToolContract(screenNameTool, {
      name: 'Idmon Engineering and Construction Company Limited',
      sources: ['ofac_sdn', 'eu'],
      limit: 25,
    });
    const idmonHits = (idmon.structuredContent as { hits: { matchedName: string }[] }).hits;
    expect(idmonHits).toEqual([]);
    expect(textOf(idmon)).toContain('No potential matches found');

    // Near-exact rare typos on multi-word listed entities still match even beside common corporate words.
    await harness.service.ingestDesignations([
      record('ofac_sdn:16911', 'organization', 'Joint Stock Company Concern Kalashnikov'),
      record('ofac_sdn:10762', 'organization', 'BELARUSIAN OIL TRADING HOUSE'),
      record('ofac_sdn:49696', 'organization', 'Sino Trade Co. Ltd.'),
      ...Array.from({ length: 6 }, (_, i) =>
        record(`un:SG-${i}`, 'organization', `Singapore Addr Filler ${i}`, {
          addresses: [`${i + 1} Marina Way, Singapore`],
        }),
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        record(`un:NK-${i}`, 'organization', `DPRK Addr Filler ${i}`, {
          addresses: [`Pyongyang, Korea, North`],
        }),
      ),
      record('ofac_sdn:401', 'organization', 'North Drilling Company'),
      record('ofac_sdn:402', 'organization', 'North Caucasus Logistics'),
      record('ofac_sdn:403', 'organization', 'Dilligas Trading Co., Inc.'),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:OIL-${i}`, 'organization', `Oil Filler ${i}`),
      ),
      ...Array.from({ length: 201 }, (_, i) =>
        record(`ca:TRD-${i}`, 'organization', `Trading Filler ${i}`),
      ),
    ]);

    const kalashnikov = await runToolContract(screenNameTool, {
      name: 'Kalashnikv Engineering Construction',
      limit: 10,
    });
    expect(
      (kalashnikov.structuredContent as { hits: { sourceEntryId: string }[] }).hits.some(
        (h) => h.sourceEntryId === '16911',
      ),
    ).toBe(true);

    // Exact common words (`Oil Trading`) beat double-typo loose place match (`Sino Trade` on `Singapore`).
    const oilSg = await runToolContract(screenNameTool, {
      name: 'Oil Trading Singapore',
      limit: 5,
    });
    const oilSgHits = (oilSg.structuredContent as { hits: { sourceEntryId: string }[] }).hits;
    expect(oilSgHits[0]?.sourceEntryId).toBe('10762');

    // Inverted-comma `Korea, North` does not demote `North` into a place word.
    const raw = await harness.service.designations.raw();
    expect(
      raw.prepare<{ count: number }>("SELECT count FROM address_place WHERE place = 'north'").get(),
    ).toBeUndefined();
  });

  it('ranks a listed person with a rare word ahead of non-contiguous common-only names (issue #156)', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      record('ofac_sdn:10', 'person', 'ABU ALI'),
      record('ofac_sdn:11', 'person', "'ALI Abu"),
      record('ofac_sdn:15692', 'person', 'AL-SAUDI Abu Maryam'),
      ...Array.from({ length: 201 }, (_, i) => record(`ca:ABU-${i}`, 'person', `Abu Filler ${i}`)),
      ...Array.from({ length: 201 }, (_, i) => record(`ca:ALI-${i}`, 'person', `Ali Filler ${i}`)),
    ]);

    const res = await runToolContract(screenNameTool, { name: 'Abu Maryam Ali', limit: 5 });
    const { hits } = res.structuredContent as {
      hits: { sourceEntryId: string; matchedName: string }[];
    };
    expect(hits[0]?.sourceEntryId).toBe('15692');
    expect(textOf(res)).toContain('### AL-SAUDI Abu Maryam');
    // Offset past end returns empty page cleanly.
    const past = await runToolContract(screenNameTool, { name: 'Abu Maryam Ali', offset: 100 });
    expect((past.structuredContent as { hits: unknown[] }).hits).toEqual([]);
  });

  it('finds dotted two-letter ships/companies with a typo via joined lookup while rejecting EP- aircraft on initials (issue #157)', async () => {
    harness = await seededGlobalService();
    // Crowd `ala` past FUZZY_POOL_BUDGET (2000) on ofac_sdn so `Alantis M.Z.` MUST rely on the joined `mz` block!
    const alaCrowd = Array.from({ length: 2005 }, (_, i) =>
      record(`ofac_sdn:CROWD-${i}`, 'organization', `Alabaster Crowd ${i}`),
    );
    await harness.service.ingestDesignations([
      ...alaCrowd,
      record('ofac_sdn:54542', 'vessel', 'Atlantis MZ'),
      record('ofac_sdn:32111', 'organization', 'ADLER BG AD'),
      record('ofac_sdn:15468', 'aircraft', 'EP-MNT'),
      record('ofac_sdn:15469', 'aircraft', 'EP-MNG'),
      record('ofac_sdn:15470', 'organization', 'EP Van den Berg'),
    ]);

    const alantis = await runToolContract(screenNameTool, { name: 'Alantis M.Z.', limit: 25 });
    const alantisHits = (
      alantis.structuredContent as { hits: { sourceEntryId: string; matchedName: string }[] }
    ).hits;
    expect(alantisHits.some((h) => h.sourceEntryId === '54542')).toBe(true);
    expect(textOf(alantis)).toContain('### Atlantis MZ');

    const aler = await runToolContract(screenNameTool, { name: 'Aler B.G. AD', limit: 25 });
    const alerHits = (aler.structuredContent as { hits: { sourceEntryId: string }[] }).hits;
    expect(alerHits.some((h) => h.sourceEntryId === '32111')).toBe(true);

    // E.P. Montague returns ZERO EP- aircraft.
    const montague = await runToolContract(screenNameTool, { name: 'E.P. Montague', limit: 25 });
    const montagueHits = (montague.structuredContent as { hits: { matchedName: string }[] }).hits;
    expect(montagueHits.filter((h) => /^EP-/i.test(h.matchedName))).toEqual([]);

    // E.P. Vandenberg still finds EP Van den Berg via whole-name similarity of remaining words.
    const vandenberg = await runToolContract(screenNameTool, {
      name: 'E.P. Vandenberg',
      limit: 25,
    });
    expect(
      (vandenberg.structuredContent as { hits: { sourceEntryId: string }[] }).hits.some(
        (h) => h.sourceEntryId === '15470',
      ),
    ).toBe(true);

    // Explicit entityType: 'person' skips joined lookup and excludes Atlantis MZ.
    const personOnly = await runToolContract(screenNameTool, {
      name: 'Alantis M.Z.',
      entityType: 'person',
      limit: 25,
    });
    expect((personOnly.structuredContent as { hits: { sourceEntryId: string }[] }).hits).toEqual(
      [],
    );
  });
});

describe('rare-required fullNameWords, broad frequency tier, and one-edit near admission (issues #161, #162, #163)', () => {
  let harness: SeededService;
  afterEach(async () => {
    await harness.cleanup();
  });

  const record = (
    id: string,
    entityType: NormalizedDesignation['entityType'],
    primaryName: string,
    addresses: string[] = [],
  ): NormalizedDesignation => {
    const [source, sourceEntryId] = id.split(':') as [SourceCode, string];
    return {
      id,
      source,
      sourceEntryId,
      entityType,
      primaryName,
      payload: {
        aliases: [],
        identifiers: [],
        addresses: addresses.map((full) => ({ full })),
        datesOfBirth: [],
        nationalities: [],
      },
    };
  };
  const fillers = (
    prefix: string,
    word: string,
    count: number,
    extra: { addresses?: string[]; entityType?: NormalizedDesignation['entityType'] } = {},
  ) =>
    Array.from({ length: count }, (_, i) =>
      record(
        `ca:${prefix}-${i}`,
        extra.entityType ?? 'organization',
        `${word} Filler ${i}`,
        extra.addresses,
      ),
    );
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>): string =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

  it('ranks rare-word targets ahead of place+common and common-only names (issue #161)', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      // 9 Ramenskoye addresses so ramenskoye is a mirror-derived place.
      ...Array.from({ length: 9 }, (_, i) =>
        record(`un:RAM-${i}`, 'organization', `Unrelated Addr Filler ${i}`, [
          `${i + 1} Sovetskaya St, Ramenskoye, Russia`,
        ]),
      ),
      ...fillers('DES', 'Design', 201),
      ...fillers('BUR', 'Bureau', 201),
      ...fillers('ABU', 'Abu', 201, { entityType: 'person' }),
      ...fillers('ALI', 'Ali', 201, { entityType: 'person' }),
      // Competitors sorting ahead by list/ID if tied.
      record('ofac_sdn:100', 'organization', 'Ramenskoye Design Company'),
      record('ofac_sdn:101', 'person', 'Abu Ali'),
      record('ofac_sdn:102', 'organization', 'Design Bureau'),
      // Targets sorting AFTER competitors by list/ID.
      record('uk:47511', 'organization', 'Fidesys'),
      record('uk:29850', 'person', 'Khodr Abu Ali'),
      record('uk:36046', 'organization', 'Malachite Design Bureau'),
    ]);

    for (const [query, expectedId, expectedName] of [
      ['Fidesys Ramenskoye Design', '47511', 'Fidesys'],
      ['Khdor Abu Ali', '29850', 'Khodr Abu Ali'],
      ['Malchite Design Bureau', '36046', 'Malachite Design Bureau'],
    ] as const) {
      const res = await runToolContract(screenNameTool, { name: query, limit: 5 });
      const { hits } = res.structuredContent as {
        hits: { sourceEntryId: string; matchedName: string }[];
      };
      expect(hits[0]?.sourceEntryId, query).toBe(expectedId);
      expect(textOf(res), query).toContain(`### ${expectedName}`);
    }

    const pastEnd = await runToolContract(screenNameTool, {
      name: 'Fidesys Ramenskoye Design',
      offset: 999,
    });
    expect((pastEnd.structuredContent as { hits: unknown[] }).hits).toEqual([]);
    expect(textOf(pastEnd)).toContain('No potential matches found');
  });

  it('admits and ranks distinctive companies beside broad commercial words and one-edit typos (issues #162, #163)', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      // Broad-tier counts (100 < count <= 200 in a <40k DB): security (134), gas (131), logistics (168), huawei (141).
      ...fillers('SEC', 'Security', 134),
      ...fillers('GAS', 'Gas', 131),
      ...fillers('LOG', 'Logistics', 168),
      ...fillers('HUA', 'Huawei', 140),
      // Place with broad-level designation count (150 des, 204 addresses): stays place, NOT broad.
      ...fillers('SHA', 'Shanghai', 149, { addresses: ['10 Nanjing Road, Shanghai, China'] }),
      ...Array.from({ length: 55 }, (_, i) =>
        record(`un:SHA-ADDR-${i}`, 'organization', `Unrelated East Addr ${i}`, [
          `${i + 1} Bund Road, Shanghai, China`,
        ]),
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        record(`un:TEH-ADDR-${i}`, 'organization', `Unrelated West Addr ${i}`, [
          `${i + 1} Valiasr Ave, Tehran, Iran`,
        ]),
      ),
      // Common-tier counts (> 200).
      ...fillers('SRV', 'Services', 201),
      ...fillers('INT', 'International', 201),
      ...fillers('GRP', 'Group', 201),
      ...fillers('OIL', 'Oil', 201),
      ...fillers('TRD', 'Trading', 201),
      ...fillers('BNK', 'Bank', 201),
      ...fillers('RES', 'Research', 201),
      ...fillers('PRD', 'Production', 201),
      ...fillers('ASC', 'Association', 201),
      ...fillers('CYR1', 'Международная', 201),
      ...fillers('CYR2', 'Группа', 201),
      // Broad+common and place competitors sorting ahead by list/ID.
      record('ofac_sdn:10', 'organization', 'Security Services Ltd'),
      record('ofac_sdn:11', 'organization', 'Gas Group LLC'),
      record('ofac_sdn:12', 'organization', 'Logistics International'),
      record('ofac_sdn:13', 'organization', 'International Trading'),
      record('ofac_sdn:14', 'organization', 'Tehran Ltd'),
      record('ofac_sdn:15', 'organization', 'Shanghai Electric'),
      record('ofac_sdn:16', 'organization', 'Security'),
      record('ofac_sdn:17', 'organization', 'Gas'),
      record('ofac_sdn:18', 'organization', 'Research Production Association North'),
      // Targets (including multi-word companies with NO 1-word alias) sorting AFTER competitors (`uk` after `ofac_sdn`).
      record('uk:100', 'organization', 'Hangzhou Hikvision Digital Technology Co., Ltd.'),
      record('uk:101', 'organization', 'Rosneft Oil Company'),
      record('uk:102', 'organization', 'Private Military Company Wagner'),
      record('uk:103', 'organization', 'Fidesys'),
      record('uk:104', 'organization', 'Huawei Technologies Co., Ltd.'),
      record('uk:105', 'organization', 'Public Joint Stock Company Gazprom Neft'),
      record('uk:106', 'organization', 'Sepah Holdings Ltd'),
      record('uk:107', 'organization', 'PJSC Lukoil Holdings'),
      record('uk:108', 'organization', 'ПАО Газпром Нефть'),
    ]);

    for (const [query, expectedId, expectedName, completeId] of [
      // #162: distinctive + broad + common (including multi-word company with no 1-word alias)
      [
        'Hikvision Security Services',
        '100',
        'Hangzhou Hikvision Digital Technology Co., Ltd.',
        '10',
      ],
      ['Rosneft Logistics International', '101', 'Rosneft Oil Company', '12'],
      ['Wagner Security Services', '102', 'Private Military Company Wagner', '10'],
      ['Fidesys Gas Group', '103', 'Fidesys'],
      // #162: 2-word distinctive + broad (no common word)
      ['Hikvision Security', '100', 'Hangzhou Hikvision Digital Technology Co., Ltd.'],
      ['Fidesys Gas', '103', 'Fidesys'],
      // #162: broad + place keeps Huawei #1 ahead of Tehran Ltd
      ['Huawei Tehran', '104', 'Huawei Technologies Co., Ltd.'],
      // #163: 5–7 letter single-letter substitution beside two common words
      ['Huavei International Trading', '104', 'Huawei Technologies Co., Ltd.', '13'],
      ['Gasprom International Trading', '105', 'Public Joint Stock Company Gazprom Neft', '13'],
      ['Sepeh Bank International', '106', 'Sepah Holdings Ltd'],
      ['Lukeil Oil Trading', '107', 'PJSC Lukoil Holdings'],
      // Combined #161 + #162 + #163: misspelled distinctive + broad + common
      ['Huavei Security Services', '104', 'Huawei Technologies Co., Ltd.', '10'],
      ['Gasprom Logistics International', '105', 'Public Joint Stock Company Gazprom Neft', '12'],
    ] as const) {
      const res = await runToolContract(screenNameTool, { name: query, limit: 10 });
      const { hits } = res.structuredContent as {
        hits: { sourceEntryId: string; matchedName: string }[];
      };
      // Only an exact whole phrase may precede the distinctive match in these fixtures.
      const first = completeId ? [completeId, expectedId] : [expectedId];
      expect(
        hits.slice(0, first.length).map((h) => h.sourceEntryId),
        query,
      ).toEqual(first);
      expect(textOf(res), query).toContain(`### ${expectedName}`);
    }

    // Cyrillic single-letter typo admits BOTH native Cyrillic (`108`) and romanized Latin (`105`) multi-word names.
    const cyr = await runToolContract(screenNameTool, {
      name: 'Гаспром Международная Группа',
      limit: 10,
    });
    const cyrHits = (cyr.structuredContent as { hits: { sourceEntryId: string }[] }).hits;
    expect(cyrHits.slice(0, 2).map((h) => h.sourceEntryId)).toEqual(['105', '108']);
    expect(textOf(cyr)).toContain('### ПАО Газпром Нефть');
    expect(textOf(cyr)).toContain('### Public Joint Stock Company Gazprom Neft');

    // Shanghai (150 des, 200 addr) stays place, NOT broad, so Shanghai Electric is not admitted.
    const rpa = await runToolContract(screenNameTool, {
      name: 'Research Production Association Shanghai',
      limit: 25,
    });
    const rpaHits = (rpa.structuredContent as { hits: { matchedName: string }[] }).hits;
    expect(rpaHits[0]?.matchedName).toBe('Research Production Association North');
    expect(rpaHits.map((h) => h.matchedName)).not.toContain('Shanghai Electric');

    for (const name of ['Fidesys Volna Oil Group', 'Fidesys Volna Consulting']) {
      const twoRare = await runToolContract(screenNameTool, { name, sources: ['uk'] });
      expect(twoRare.structuredContent).toMatchObject({
        hits: [{ sourceEntryId: '103', matchedName: 'Fidesys', score: 1 }],
      });
      expect(textOf(twoRare)).toContain('### Fidesys — approximate · score 1');
    }

    // Explicit minScore above JW (0.9222) still rejects the one-edit match.
    const strictFloor = await runToolContract(screenNameTool, {
      name: 'Huavei International Trading',
      sources: ['uk'],
      minScore: 0.95,
      limit: 25,
    });
    expect(
      (strictFloor.structuredContent as { hits: { sourceEntryId: string }[] }).hits.some(
        (h) => h.sourceEntryId === '104',
      ),
    ).toBe(false);
  });

  it('ranks misspelled multi-word parties typed with a city or extra word above short #167 companies (#184)', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      ...fillers('TRD', 'Trading', 201),
      ...fillers('ST', 'State', 201),
      ...fillers('IND', 'Industrial', 201),
      ...fillers('INT', 'International', 201),
      ...fillers('SRV', 'Services', 201),
      // Address places: dubai, iraq, syria
      ...Array.from({ length: 10 }, (_, i) =>
        record(`un:DUB-${i}`, 'organization', `Unrelated Gulf Firm ${i}`, [
          `${i + 1} Sheikh Zayed Road, Dubai, UAE`,
        ]),
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        record(`un:IRQ-${i}`, 'organization', `Unrelated Tigris Firm ${i}`, [
          `${i + 1} Al Mansour, Baghdad, Iraq`,
        ]),
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        record(`un:SYR-${i}`, 'organization', `Unrelated Levant Firm ${i}`, [
          `${i + 1} Mezzeh, Damascus, Syria`,
        ]),
      ),
      // Short #167 competitors sorting ahead by list/ID (`ofac_sdn` before `uk`).
      record('ofac_sdn:10', 'organization', 'Joint Stock Company Star'),
      record('ofac_sdn:11', 'organization', 'AL SHAM COMPANY'),
      record('ofac_sdn:12', 'organization', 'SBIG'),
      record('ofac_sdn:13', 'organization', 'AL-SHAHID CORPORATION'),
      record('ofac_sdn:14', 'organization', 'Neft LLC'),
      // Single-distinctive 4/5 competitor for Meteksim (`ofac_sdn` ahead of `uk`).
      record('ofac_sdn:15', 'organization', 'Foo International Trading Consulting Services'),
      // Misspelled targets sorting AFTER competitors by list/ID.
      record('uk:47579', 'organization', 'Freedom Star General Trading Company LLC'),
      record('uk:8759', 'organization', 'Islamic State of Iraq and al-Sham'),
      record('uk:INU0264', 'organization', 'SHAHID BAGHERI INDUSTRIAL GROUP (SBIG)'),
      record('uk:9001', 'organization', 'Public Joint Stock Company Gazprom Neft'),
      record('uk:52581', 'organization', 'LIMITED LIABILITY COMPANY METEKSIM'),
    ]);

    for (const [query, expectedId, expectedName] of [
      [
        'Freedom Star Genral Trading Co LLC Dubai',
        '47579',
        'Freedom Star General Trading Company LLC',
      ],
      ['Islamec State of Iraq and al-Sham Syria', '8759', 'Islamic State of Iraq and al-Sham'],
      [
        'SHAHID BAGHERI INDUSTRIAL GRUP (SBIG) Dubai',
        'INU0264',
        'SHAHID BAGHERI INDUSTRIAL GROUP (SBIG)',
      ],
      ['Gazprm Neft Dubai', '9001', 'Public Joint Stock Company Gazprom Neft'],
      [
        'Meteksim International Trading Consulting Services',
        '52581',
        'LIMITED LIABILITY COMPANY METEKSIM',
      ],
    ] as const) {
      const res = await runToolContract(screenNameTool, { name: query, limit: 10 });
      const { hits } = res.structuredContent as {
        hits: { sourceEntryId: string; matchedName: string }[];
      };
      expect(hits[0]?.sourceEntryId, query).toBe(expectedId);
      expect(textOf(res).indexOf(`### ${expectedName}`), query).toBeGreaterThan(-1);
      // Rendered markdown puts the top hit first.
      const headings = [...textOf(res).matchAll(/^### (.+?) — /gm)].map(([, title]) => title);
      expect(headings[0], query).toBe(expectedName);
    }

    // Offset past end returns an empty page with no error.
    const past = await runToolContract(screenNameTool, {
      name: 'Gazprm Neft Dubai',
      offset: 99,
    });
    expect((past.structuredContent as { hits: unknown[] }).hits).toEqual([]);
    expect(textOf(past)).toContain('No potential matches found');
  });

  it('keeps joined short forms as name words so RT-GUARD, MT-SYSTEM, and BI.ZONE do not leak into unrelated queries (#185)', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
      ...fillers('SYS', 'System', 201),
      record('ca:202', 'organization', 'System'),
      record('ofac_sdn:1', 'organization', 'Islamic Revolutionary Guard Corps'),
      record('ofac_sdn:2', 'organization', 'CYLINDER SYSTEM L.T.D.'),
      record('ofac_sdn:3', 'organization', 'The Anzali Free Trade Industrial Zone Organisation'),
      record('ofac_sdn:4', 'organization', 'Alpha System LLC'),
      record('ofac_sdn:5', 'organization', 'Zongheng Co., Ltd.'),
      record('ofac_sdn:6', 'organization', 'System LLC'),
      record('ofac_sdn:7', 'organization', 'Alpha Guard LLC'),
      // Joined short-form entities on core (`eu`) and secondary (`eu_833`) lists:
      // MT-SYSTEM LLC lives on `eu_833` (secondary) alongside core-list `uk` MT-SYSTEMS LLC.
      record('eu:101', 'organization', 'JOINT STOCK COMPANY RT-GUARD'),
      record('eu_833:102', 'organization', 'MT-SYSTEM LLC'),
      record('uk:106', 'organization', 'MT-SYSTEMS LLC'),
      record('eu:103', 'organization', 'BI.ZONE'),
      record('eu:104', 'organization', 'Ostek-EK'),
      record('uk:105', 'vessel', 'Mv.Pan Hope'),
    ]);

    for (const [query, forbiddenId] of [
      ['Islamic Revolutionary Guard Corps', '101'],
      ['CYLINDER SYSTEM L.T.D.', '102'],
      ['The Anzali Free Trade Industrial Zone Organisation', '103'],
    ] as const) {
      for (const matchMode of ['strict', 'fuzzy'] as const) {
        const res = await runToolContract(screenNameTool, { name: query, matchMode, limit: 100 });
        const { hits } = res.structuredContent as { hits: { sourceEntryId: string }[] };
        expect(
          hits.map((h) => h.sourceEntryId),
          `${query} (${matchMode})`,
        ).not.toContain(forbiddenId);
      }
    }

    // Query-side on secondary-list MT-SYSTEM LLC (`eu_833`): hits `eu_833` #1 (`strong`),
    // promotes core-list `uk` MT-SYSTEMS LLC #2 ahead of 1-word core `SYSTEM` hits, and drops
    // secondary-list `ca` `SYSTEM` hits (`eu_833` settles secondary lists only, never core lists).
    const mt = await runToolContract(screenNameTool, { name: 'MT-SYSTEM', limit: 100 });
    const mtHits = (
      mt.structuredContent as {
        hits: { source: string; sourceEntryId: string; matchType: string }[];
      }
    ).hits;
    expect(mtHits.slice(0, 2)).toMatchObject([
      { source: 'eu_833', sourceEntryId: '102', matchType: 'strong' },
      { source: 'uk', sourceEntryId: '106', matchType: 'approximate' },
    ]);
    expect(mtHits.map((h) => h.sourceEntryId).indexOf('106')).toBeLessThan(
      mtHits.map((h) => h.sourceEntryId).indexOf('6'),
    );
    expect(mtHits.some((h) => h.source === 'ca')).toBe(false);
    expect(textOf(mt)).toContain('### MT-SYSTEM LLC — strong');
    expect(textOf(mt)).toContain('### MT-SYSTEMS LLC — approximate');

    // Query-side on core-list joined short forms (`eu`): settles core lists and drops unrelated core hits completely.
    const bi = await runToolContract(screenNameTool, { name: 'BI.ZONE', limit: 100 });
    const biHits = (
      bi.structuredContent as { hits: { sourceEntryId: string; matchType: string }[] }
    ).hits;
    expect(biHits.map((h) => h.sourceEntryId)).toEqual(['103']);
    expect(biHits[0]?.matchType).toBe('exact');
    expect(textOf(bi)).toContain('### BI.ZONE — exact');

    const rt = await runToolContract(screenNameTool, { name: 'RT-GUARD', limit: 100 });
    const rtHits = (
      rt.structuredContent as { hits: { sourceEntryId: string; matchType: string }[] }
    ).hits;
    expect(rtHits.map((h) => h.sourceEntryId)).toEqual(['101']);
    expect(rtHits[0]?.matchType).toBe('strong');
    expect(textOf(rt)).toContain('### JOINT STOCK COMPANY RT-GUARD — strong');

    // Preserved vessel match: M/V Pan Hope still strict-matches Mv.Pan Hope.
    const ship = await runToolContract(screenNameTool, { name: 'M/V Pan Hope', limit: 10 });
    expect(ship.structuredContent).toMatchObject({
      hits: [{ sourceEntryId: '105', matchedName: 'Mv.Pan Hope', matchType: 'strong' }],
    });
    expect(textOf(ship)).toContain('### Mv.Pan Hope — strong');
  });

  it('matches spacing-only variants strictly across lists, cross-references them, and keeps person initials and GLEIF unchanged (#182)', async () => {
    harness = await seededGlobalService();
    await harness.service.ingestDesignations([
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
      record('ca_terror:1497778', 'unknown', 'Ansarallah'),
      record('ofac_sdn:47664', 'organization', 'Ansar Allah'),
      record('uk:RUS-NE', 'organization', 'GAZPROMNEFT NORDEAST'),
      record('uk:RUS2383', 'organization', 'GAZPROM NEFT'),
      record('eu_833:annex-xliv-5', 'organization', 'OJSC Sber Bank (Belarus)'),
      record('eu_833:annex-iii-1', 'organization', 'SBERBANK'),
      record('ofac_sdn:55505', 'person', '陈 志'),
      record('uk:GHR0179', 'person', '陈志'),
      record('eu:INIT-P', 'person', 'V. V. Kozlov'),
      record('eu:JOIN-P', 'person', 'VV Kozlov'),
    ]);
    await harness.service.ingestLeiEntities([
      {
        lei: '549300ANSARALLAH0002',
        legalName: 'Ansarallah',
        otherNames: [],
        status: 'ISSUED',
      },
    ]);
    await harness.service.indexLeiFuzzyNames();

    const ansar = await runToolContract(screenNameTool, {
      name: 'Ansar Allah',
      sources: ['ca_terror'],
    });
    expect(ansar.structuredContent).toMatchObject({
      hits: [
        { sourceEntryId: '694393', matchType: 'strong' },
        { sourceEntryId: '1497778', matchedName: 'Ansarallah', matchType: 'strong' },
      ],
    });
    expect(textOf(ansar)).toContain('### Ansarallah — strong');

    for (const [name, sources, expectedId] of [
      ['Gazpromneft', ['uk'], 'RUS2383'],
      ['Sber Bank', ['eu_833'], 'annex-iii-1'],
      ['陈 志', ['uk'], 'GHR0179'],
      ['陈志', ['ofac_sdn'], '55505'],
    ] as const) {
      const res = await runToolContract(screenNameTool, { name, sources: [...sources] });
      const hits = (
        res.structuredContent as { hits: { matchType: string; sourceEntryId: string }[] }
      ).hits;
      expect(hits, name).toContainEqual(
        expect.objectContaining({ sourceEntryId: expectedId, matchType: 'strong' }),
      );
    }

    // Person initials stay separated in strict mode.
    const vvInit = await runToolContract(screenNameTool, { name: 'V. V. Kozlov', sources: ['eu'] });
    expect(
      (vvInit.structuredContent as { hits: { sourceEntryId: string; matchType: string }[] }).hits,
    ).toMatchObject([{ sourceEntryId: 'INIT-P', matchType: 'exact' }]);

    // GLEIF cross-reference inherits space-collapsed strong matching automatically.
    const entity = await runToolContract(getEntityTool, { lei: '549300ANSARALLAH0002' });
    expect(entity.isError).toBeFalsy();
    const xrefs = (
      entity.structuredContent as {
        sanctionsHits?: { matchType?: string; source: string; sourceEntryId: string }[];
      }
    ).sanctionsHits;
    expect(xrefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'ca_terror',
          sourceEntryId: '1497778',
          matchType: 'exact',
        }),
        expect.objectContaining({
          source: 'ofac_sdn',
          sourceEntryId: '47664',
          matchType: 'strong',
        }),
      ]),
    );

    // GLEIF resolve_entity stays unchanged (strict mode does not collapse spacing).
    const gleif = await runToolContract(resolveEntityTool, {
      name: 'Ansar Allah',
      matchMode: 'strict',
    });
    expect(gleif.structuredContent).toMatchObject({ matchModeUsed: 'fuzzy' });
  });
});
