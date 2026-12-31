/**
 * @fileoverview LEI resolution over the GLEIF name index: every published name
 * — legal, other, and transliterated — reaches strict and fuzzy retrieval and is
 * reported with its type (#24); blocking and strict lookups are index lookups
 * with the jurisdiction resolved inside them (#33, #36); the status filter
 * matches exactly the registration state it names (#23); and no plan or page on
 * either path depends on the status index earlier releases built (#52).
 * @module tests/services/lei-resolution.test
 */

import { openSqliteHandle, type SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FUZZY_POOL_BUDGET } from '@/services/screening/candidate-pool.js';
import { FIXTURE_LEI_ENTITIES } from '@/services/screening/fixtures.js';
import { LEI_NAME_NORMALIZED_INDEX, LEI_STATUS_INDEX } from '@/services/screening/schema.js';
import {
  LEGACY_LEI_FUZZY_PREFIX_SCANS,
  LEI_STRICT_SCAN_BOUND,
  type ResolveEntityOptions,
  type ScreeningService,
} from '@/services/screening/screening-service.js';
import { fold, jaroWinkler, tokenize } from '@/services/screening/text-matching.js';
import type { NormalizedLeiEntity } from '@/services/screening/types.js';
import { freshService, type SeededService, seededService } from './_helpers.js';

let seeded: SeededService;
let svc: ScreeningService;
const ctx = createMockContext();

beforeEach(async () => {
  seeded = await seededService();
  svc = seeded.service;
});

afterEach(async () => {
  await seeded.cleanup();
});

/** A well-formed test LEI: the tag padded to 18 characters, then two digits. */
const lei = (tag: string): string => `${tag.padEnd(18, '0')}42`;

const resolve = (opts: Partial<ResolveEntityOptions> & { query: string }) =>
  svc.resolveEntity({ matchMode: 'strict', status: 'any', limit: 50, ...opts }, ctx);

describe('resolveEntity — result shape', () => {
  it('returns an exact strict match on the legal name with its record fields', async () => {
    const res = await svc.resolveEntity(
      { query: 'Fictional Trading Company LLC', matchMode: 'strict', status: 'issued', limit: 10 },
      ctx,
    );
    expect(res.matches[0]).toEqual({
      lei: '5493001KJTIIGC8Y1R12',
      legalName: 'Fictional Trading Company LLC',
      matchedName: 'Fictional Trading Company LLC',
      matchedNameType: 'LEGAL_NAME',
      matchType: 'exact',
      jurisdiction: 'US',
      status: 'ISSUED',
    });
    expect(res).toMatchObject({ modeUsed: 'strict', totalAvailableBasis: 'exact' });
  });

  it('returns an approximate match with its raw score and coverage', async () => {
    const res = await svc.resolveEntity(
      { query: 'Fictionel Trading Compny', matchMode: 'fuzzy', status: 'any', limit: 10 },
      ctx,
    );
    expect(res.matches.find((m) => m.lei === '5493001KJTIIGC8Y1R12')).toEqual({
      lei: '5493001KJTIIGC8Y1R12',
      legalName: 'Fictional Trading Company LLC',
      matchedName: 'Fictional Trading Company LLC',
      matchedNameType: 'LEGAL_NAME',
      matchType: 'approximate',
      score: 1,
      // `compny` (a typo) does not cover the form `company` (#102).
      queryTokenCoverage: { covered: 2, total: 3 },
      jurisdiction: 'US',
      status: 'ISSUED',
    });
  });
});

describe('getLeiEntity — stored payload', () => {
  it('returns the record as ingested, with its alternate names typed', async () => {
    expect(await svc.getLeiEntity('5493001KJTIIGC8Y1R12')).toEqual({
      ...FIXTURE_LEI_ENTITIES[0],
      alternateNames: [{ name: 'Fictional Trading Co', type: 'PREVIOUS_LEGAL_NAME' }],
      // The fixture carries entityStatus ACTIVE, so its payload reads as loaded.
      entityStatusLoaded: true,
    });
  });

  it('reads a record stored with bare-string other names in the same shape, type unknown', async () => {
    await svc.ingestLeiEntities([
      { lei: lei('UNTYPEDREAD'), legalName: 'Untyped Read Ltd', otherNames: ['Untyped Trading'] },
    ]);
    expect(await svc.getLeiEntity(lei('UNTYPEDREAD'))).toEqual({
      lei: lei('UNTYPEDREAD'),
      legalName: 'Untyped Read Ltd',
      otherNames: ['Untyped Trading'],
      alternateNames: [{ name: 'Untyped Trading', type: 'UNKNOWN' }],
      // Stored with no entityStatus, as a release before #94 stored every record.
      entityStatusLoaded: false,
    });
  });
});

// ─── #24: every published name takes part in retrieval ────────────────────────

const TRADING = lei('VERIDANEVACIB');
const PREVIOUS = lei('ZORNEFTPAO');
const TRANSLIT = lei('FENGRUIHK');
const ALT_LANGUAGE = lei('BRIGHTWATERHU');
const UNTYPED = lei('KESTRELNOM');
const MULTI = lei('HARBORLIGHT');

const ALTERNATE_ENTITIES: NormalizedLeiEntity[] = [
  {
    lei: TRADING,
    legalName: 'Veridane Agricole Corporate and Investment Bank',
    otherNames: ['CIB VACIB'],
    alternateNames: [{ name: 'CIB VACIB', type: 'TRADING_OR_OPERATING_NAME' }],
    jurisdiction: 'FR',
    status: 'ISSUED',
  },
  {
    lei: lei('VACIBPENSION'),
    legalName: 'VACIB Pension Limited Partnership',
    otherNames: [],
    jurisdiction: 'FR',
    status: 'ISSUED',
  },
  {
    lei: PREVIOUS,
    legalName: 'Публичное акционерное общество "Нефтяная компания "Зорвельт"',
    otherNames: ['Zorvelt Oil Company', 'Zorvelt'],
    alternateNames: [
      { name: 'Zorvelt Oil Company', type: 'PREVIOUS_LEGAL_NAME' },
      { name: 'Zorvelt', type: 'TRADING_OR_OPERATING_NAME' },
    ],
    jurisdiction: 'RU',
    status: 'ISSUED',
  },
  {
    lei: lei('OKOMUOILPALM'),
    legalName: 'Okomu Oil Palm Company PLC',
    otherNames: [],
    jurisdiction: 'NG',
    status: 'ISSUED',
  },
  {
    lei: TRANSLIT,
    legalName: '豐瑞國際證券有限公司',
    otherNames: [],
    alternateNames: [
      {
        name: 'FENGRUI INTERNATIONAL SECURITIES LIMITED',
        type: 'PREFERRED_ASCII_TRANSLITERATED_LEGAL_NAME',
      },
      {
        name: 'Feng Rui Guo Ji Zheng Quan You Xian Gong Si',
        type: 'AUTO_ASCII_TRANSLITERATED_LEGAL_NAME',
      },
    ],
    jurisdiction: 'HK',
    status: 'ISSUED',
  },
  {
    lei: ALT_LANGUAGE,
    legalName: 'Brightwater Kft',
    otherNames: ['Fényesvíz Korlátolt Felelősségű Társaság'],
    alternateNames: [
      {
        name: 'Fényesvíz Korlátolt Felelősségű Társaság',
        type: 'ALTERNATIVE_LANGUAGE_LEGAL_NAME',
      },
    ],
    jurisdiction: 'HU',
    status: 'ISSUED',
  },
  {
    lei: UNTYPED,
    legalName: 'Kestrel Nominees Ltd',
    otherNames: ['Falconry Trustees'],
    jurisdiction: 'GB',
    status: 'ISSUED',
  },
  {
    lei: MULTI,
    legalName: 'Harbor Light Shipping Ltd',
    otherNames: ['Harbor Light Shipping Limited', 'Harborlight Lines'],
    alternateNames: [
      { name: 'Harbor Light Shipping Limited', type: 'PREVIOUS_LEGAL_NAME' },
      { name: 'Harborlight Lines', type: 'TRADING_OR_OPERATING_NAME' },
    ],
    jurisdiction: 'GB',
    status: 'ISSUED',
  },
];

describe('alternate names in retrieval (#24)', () => {
  beforeEach(async () => {
    await svc.ingestLeiEntities(ALTERNATE_ENTITIES);
  });

  it('resolves an entity by a trading name its legal name does not contain, strict', async () => {
    const res = await resolve({ query: 'VACIB' });
    expect(res.modeUsed).toBe('strict');
    expect(res.matches.find((m) => m.lei === TRADING)).toMatchObject({
      legalName: 'Veridane Agricole Corporate and Investment Bank',
      matchedName: 'CIB VACIB',
      matchedNameType: 'TRADING_OR_OPERATING_NAME',
      matchType: 'strong',
    });
    expect(res.matches.map((m) => m.lei)).toContain(lei('VACIBPENSION'));
  });

  it('resolves the same entity by that trading name through the fuzzy pass', async () => {
    const res = await resolve({ query: 'VACIBB' });
    expect(res.modeUsed).toBe('fuzzy');
    expect(res.matches.find((m) => m.lei === TRADING)).toMatchObject({
      matchedName: 'CIB VACIB',
      matchedNameType: 'TRADING_OR_OPERATING_NAME',
      matchType: 'approximate',
    });
  });

  it('reports a previous legal name as a previous name and keeps the registered legal name', async () => {
    const strict = await resolve({ query: 'Zorvelt Oil Company' });
    expect(strict.matches.find((m) => m.lei === PREVIOUS)).toMatchObject({
      legalName: 'Публичное акционерное общество "Нефтяная компания "Зорвельт"',
      matchedName: 'Zorvelt Oil Company',
      matchedNameType: 'PREVIOUS_LEGAL_NAME',
      matchType: 'exact',
    });

    const fuzzy = await resolve({ query: 'Zorvelt Oil Compny' });
    expect(fuzzy.modeUsed).toBe('fuzzy');
    const match = fuzzy.matches.find((m) => m.lei === PREVIOUS);
    expect(match).toMatchObject({
      matchedName: 'Zorvelt Oil Company',
      matchedNameType: 'PREVIOUS_LEGAL_NAME',
      matchType: 'approximate',
      // `compny` (a typo) does not cover the form `company`, so `Okomu Oil Palm Company PLC` is excluded (#102).
      queryTokenCoverage: { covered: 2, total: 3 },
    });
    expect(fuzzy.matches.map((m) => m.lei)).not.toContain(lei('OKOMUOILPALM'));

    // Ranked by the previous name's own coverage (2/2), ahead of a legal name sharing one word (1/2).
    const ranked = await resolve({ query: 'Zorveltt Oil' });
    const okomu = ranked.matches.findIndex((m) => m.lei === lei('OKOMUOILPALM'));
    expect(okomu).toBeGreaterThan(ranked.matches.findIndex((m) => m.lei === PREVIOUS));
  });

  it('resolves a preferred ASCII transliteration of a legal name in another script', async () => {
    const res = await resolve({ query: 'Fengrui International Securities Limited' });
    expect(res.matches.find((m) => m.lei === TRANSLIT)).toMatchObject({
      legalName: '豐瑞國際證券有限公司',
      matchedName: 'FENGRUI INTERNATIONAL SECURITIES LIMITED',
      matchedNameType: 'PREFERRED_ASCII_TRANSLITERATED_LEGAL_NAME',
      matchType: 'exact',
    });
  });

  it.each([
    ['Harborlight Lines', MULTI, 'TRADING_OR_OPERATING_NAME'],
    ['Zorvelt Oil Company', PREVIOUS, 'PREVIOUS_LEGAL_NAME'],
    ['Fényesvíz Korlátolt Felelősségű Társaság', ALT_LANGUAGE, 'ALTERNATIVE_LANGUAGE_LEGAL_NAME'],
    ['Feng Rui Guo Ji Zheng Quan', TRANSLIT, 'AUTO_ASCII_TRANSLITERATED_LEGAL_NAME'],
    ['Fengrui Securities', TRANSLIT, 'PREFERRED_ASCII_TRANSLITERATED_LEGAL_NAME'],
    ['Falconry Trustees', UNTYPED, 'UNKNOWN'],
  ])('brings %j to retrieval under its type', async (query, target, type) => {
    const res = await resolve({ query });
    expect(res.matches.find((m) => m.lei === target)?.matchedNameType).toBe(type);
  });

  it('reports a name stored without a type as type unknown, never as a trading name', async () => {
    const res = await resolve({ query: 'Falconry Trustees' });
    const match = res.matches.find((m) => m.lei === UNTYPED);
    expect(match).toMatchObject({ matchedName: 'Falconry Trustees', matchedNameType: 'UNKNOWN' });
  });

  it('yields one candidate per LEI when several of its names match, preferring an exact name', async () => {
    const strong = await resolve({ query: 'Harbor Light Shipping' });
    expect(strong.matches.filter((m) => m.lei === MULTI)).toEqual([
      expect.objectContaining({
        matchedName: 'Harbor Light Shipping Ltd',
        matchedNameType: 'LEGAL_NAME',
        matchType: 'strong',
      }),
    ]);

    const exact = await resolve({ query: 'Harbor Light Shipping Limited' });
    expect(exact.matches.filter((m) => m.lei === MULTI)).toEqual([
      expect.objectContaining({
        matchedName: 'Harbor Light Shipping Limited',
        matchedNameType: 'PREVIOUS_LEGAL_NAME',
        matchType: 'exact',
      }),
    ]);
  });

  it('describes one name with matchedName, score, and coverage on a fuzzy candidate', async () => {
    const query = 'Harbor Lite Shipping Limited';
    const res = await resolve({ query, matchMode: 'fuzzy' });
    const matches = res.matches.filter((m) => m.lei === MULTI && m.matchType === 'approximate');
    expect(res.matches.filter((m) => m.lei === MULTI)).toHaveLength(1);
    expect(matches).toHaveLength(1);
    const [match] = matches;
    expect(match?.legalName).toBe('Harbor Light Shipping Ltd');
    // Its previous name measures the same, and a tie goes to the legal name.
    expect(match?.matchedNameType).toBe('LEGAL_NAME');
    const folded = fold(match?.matchedName ?? '');
    const queryTokens = tokenize(fold(query));
    const nameTokens = tokenize(folded);
    const tokenBest = Math.max(
      ...queryTokens.flatMap((q) => nameTokens.map((n) => jaroWinkler(q, n))),
    );
    expect(match?.score).toBe(
      Number(Math.max(tokenBest, jaroWinkler(fold(query), folded)).toFixed(4)),
    );
    // `harbor`, `shipping`, and `limited` match 1-to-1; `lite` (~ `light` 0.8267) no longer double-counts the form `limited` (#102).
    expect(match?.queryTokenCoverage).toEqual({ covered: 3, total: 4 });
  });

  it('pools a Han-script legal name queried without its leading characters', async () => {
    const res = await resolve({ query: '國際證券有限公司', matchMode: 'fuzzy' });
    expect(res.matches.find((m) => m.lei === TRANSLIT)).toMatchObject({
      matchedNameType: 'LEGAL_NAME',
      matchType: 'approximate',
    });
  });

  it('leaves legal-name resolution, its classification, and its count basis unchanged', async () => {
    const res = await resolve({ query: 'Okomu Oil Palm Company PLC', status: 'issued' });
    expect(res.matches).toEqual([
      expect.objectContaining({
        lei: lei('OKOMUOILPALM'),
        matchedNameType: 'LEGAL_NAME',
        matchType: 'exact',
      }),
    ]);
    expect(res).toMatchObject({ totalAvailable: 1, totalAvailableBasis: 'exact' });
  });

  it('reports the alternate-name index as built on a mirror the current release wrote', async () => {
    expect((await resolve({ query: 'VACIB' })).alternateNamesIndexed).toBe(true);
  });

  it('indexes a name that folds like the legal name once, reported as the legal name', async () => {
    await svc.ingestLeiEntities([
      {
        lei: lei('FOLDSAME'),
        legalName: 'Nordvik Shipping A/S',
        otherNames: ['NORDVIK SHIPPING A.S.', '***'],
        alternateNames: [
          { name: 'NORDVIK SHIPPING A.S.', type: 'PREVIOUS_LEGAL_NAME' },
          { name: '***', type: 'TRADING_OR_OPERATING_NAME' },
        ],
      },
    ]);
    const handle = await svc.leiEntities.raw();
    const rows = handle
      .prepare<{ name_type: string }>('SELECT name_type FROM lei_name WHERE lei = ?')
      .all(lei('FOLDSAME'));
    expect(rows.map((r) => r.name_type)).toEqual(['LEGAL_NAME']);
    expect((await resolve({ query: 'Nordvik Shipping A S' })).matches[0]).toMatchObject({
      lei: lei('FOLDSAME'),
      matchedName: 'Nordvik Shipping A/S',
      matchedNameType: 'LEGAL_NAME',
      matchType: 'exact',
    });
  });

  it('replaces an entity’s names when it is written again, leaving none of the old ones', async () => {
    await svc.ingestLeiEntities([
      { ...ALTERNATE_ENTITIES[0]!, alternateNames: [], otherNames: [] } as NormalizedLeiEntity,
    ]);
    const res = await resolve({ query: 'VACIB' });
    expect(res.matches.map((m) => m.lei)).not.toContain(TRADING);
  });

  it('counts one candidate per LEI against the strict row cap, and says when the cap binds', async () => {
    await svc.ingestLeiEntities(
      Array.from({ length: 1100 }, (_unused, i) => ({
        lei: lei(`CAPPED${String(i).padStart(4, '0')}X`),
        legalName: `Capstone Maritime ${i} Ltd`,
        otherNames: [`Capstone Maritime Trading ${i}`],
        alternateNames: [
          { name: `Capstone Maritime Trading ${i}`, type: 'TRADING_OR_OPERATING_NAME' },
        ],
      })),
    );
    const capped = await resolve({ query: 'Capstone Maritime', limit: 5 });
    expect(capped).toMatchObject({ totalAvailableBasis: 'lower_bound' });
    expect(new Set(capped.matches.map((m) => m.lei)).size).toBe(5);
    expect(capped.totalAvailable).toBeLessThanOrEqual(1100);

    // Under the cap, several matching names still count once per LEI, exactly.
    const narrow = await resolve({ query: 'Capstone Maritime 7' });
    expect(narrow).toMatchObject({ totalAvailable: 1, totalAvailableBasis: 'exact' });
    expect(narrow.matches[0]?.matchedNameType).toBe('LEGAL_NAME');
  });

  it('stops serving from the index after a write it did not follow, and says so', async () => {
    // What an earlier release does after a rollback: rows through the store's
    // generic upsert, then a new completion time — the name index never sees them.
    await svc.leiEntities.store.applyBatch(
      [
        {
          lei: lei('ROLLEDBACK'),
          legal_name: 'Rollback Writer Ltd',
          normalized_name: fold('Rollback Writer Ltd'),
          other_names: '[]',
          payload: JSON.stringify({
            lei: lei('ROLLEDBACK'),
            legalName: 'Rollback Writer Ltd',
            otherNames: [],
          }),
        },
      ],
      [],
    );
    await svc.leiEntities.store.writeState({
      status: 'complete',
      completedAt: '2027-01-01T00:00:00.000Z',
      total: 1,
    });

    const res = await resolve({ query: 'Rollback Writer Ltd' });
    expect(res.alternateNamesIndexed).toBe(false);
    expect(res.matches[0]).toMatchObject({ lei: lei('ROLLEDBACK'), matchedNameType: 'LEGAL_NAME' });
    // Only a golden-copy load records a build again.
    await svc.markLeiReady(1);
    expect((await resolve({ query: 'VACIB' })).alternateNamesIndexed).toBe(false);
    await svc.markLeiReady(1, undefined, { namesIndexed: true });
    expect((await resolve({ query: 'VACIB' })).alternateNamesIndexed).toBe(true);
  });
});

// ─── #23: status filters match exactly the state they name ────────────────────

const STATUSES = [
  'ISSUED',
  'LAPSED',
  'RETIRED',
  'DUPLICATE',
  'ANNULLED',
  'PENDING_TRANSFER',
  'PENDING_ARCHIVAL',
  'MERGED',
] as const;

const statusEntity = (status: (typeof STATUSES)[number]): NormalizedLeiEntity => ({
  lei: lei(`LANDOVER${status.replace(/_/g, '').slice(0, 10)}`),
  legalName: `Landover Holdings ${status.toLowerCase().replace(/_/g, ' ')} Limited`,
  otherNames: [],
  jurisdiction: 'GB',
  status,
});

describe('status filter (#23)', () => {
  beforeEach(async () => {
    await svc.ingestLeiEntities(STATUSES.map(statusEntity));
  });

  const statusesFor = async (opts: Partial<ResolveEntityOptions> & { query: string }) => {
    const res = await resolve(opts);
    return { res, statuses: [...new Set(res.matches.map((m) => m.status))].sort() };
  };

  it.each([
    ['strict', 'Landover Holdings'],
    ['fuzzy', 'Landovr Holdngs'],
  ] as const)('lapsed returns only LAPSED candidates on the %s path', async (mode, query) => {
    const { res, statuses } = await statusesFor({ query, status: 'lapsed', matchMode: mode });
    expect(statuses).toEqual(['LAPSED']);
    expect(res.modeUsed).toBe(mode);
  });

  it('applies the same predicate on the strict-to-fuzzy fallback', async () => {
    const { res, statuses } = await statusesFor({ query: 'Landovr Holdngs', status: 'lapsed' });
    expect(res.fuzzyFallbackTriggered).toBe(true);
    expect(statuses).toEqual(['LAPSED']);
  });

  it.each(['strict', 'fuzzy'] as const)(
    'issued returns only ISSUED on the %s path',
    async (mode) => {
      const { statuses } = await statusesFor({
        query: mode === 'strict' ? 'Landover Holdings' : 'Landovr Holdngs',
        status: 'issued',
        matchMode: mode,
      });
      expect(statuses).toEqual(['ISSUED']);
    },
  );

  it('any returns every registration state', async () => {
    const { statuses } = await statusesFor({ query: 'Landover Holdings', status: 'any' });
    expect(statuses).toEqual([...STATUSES].sort());
  });

  it('pages over the filtered set', async () => {
    const res = await resolve({ query: 'Landover Holdings', status: 'lapsed', limit: 1 });
    expect(res).toMatchObject({ totalAvailable: 1, totalAvailableBasis: 'exact' });
    expect(res.matches).toHaveLength(1);
  });
});

describe.each(['indexed', 'legacy'] as const)(
  'strict exclusions under a status filter (%s)',
  (path) => {
    beforeEach(async () => {
      await svc.ingestLeiEntities([
        {
          lei: lei('EXCLUDED1'),
          legalName: 'Quaverstone',
          otherNames: ['Quaverstone Holdings'],
          jurisdiction: 'GB',
          status: 'LAPSED',
        },
        {
          lei: lei('EXCLUDED2'),
          legalName: 'Quaverstone UK',
          otherNames: [],
          jurisdiction: 'GB',
          status: 'LAPSED',
        },
        {
          lei: lei('EXCLUDED3'),
          legalName: 'Quaverstone Registry',
          otherNames: [],
          jurisdiction: 'GB',
        },
        {
          lei: lei('EXCLUDED4'),
          legalName: 'Quaverstone Registry',
          otherNames: [],
          jurisdiction: 'DE',
          status: 'RETIRED',
        },
        {
          lei: lei('ISSUED1'),
          legalName: 'Quaverston',
          otherNames: [],
          jurisdiction: 'GB',
          status: 'ISSUED',
        },
      ]);
      if (path === 'legacy') {
        await svc.leiEntities.store.writeState({
          status: 'complete',
          completedAt: '2027-01-01T00:00:00.000Z',
          total: 5,
        });
      }
    });

    it('returns the issued fuzzy candidate in the same order (characterization)', async () => {
      const result = await resolve({ query: 'Quaverstone', jurisdiction: 'GB', status: 'issued' });
      expect(result.alternateNamesIndexed).toBe(path === 'indexed');
      expect(result.fuzzyFallbackTriggered).toBe(true);
      expect(result.matches.map((match) => [match.lei, match.status, match.matchType])).toEqual([
        [lei('ISSUED1'), 'ISSUED', 'approximate'],
      ]);
    });

    it('reports strict exclusions independently of paging, with one count per LEI', async () => {
      const result = await resolve({
        query: 'Quaverstone',
        jurisdiction: 'GB',
        status: 'issued',
        offset: 99,
      });
      expect(result.matches).toEqual([]);
      expect(result.excludedStrict).toEqual({
        count: 3,
        countBasis: 'exact',
        statuses: [{ status: 'LAPSED', count: 2 }, { count: 1 }],
      });
    });

    it('reports a hidden exact match beside other strict matches, and none once an exact one is left', async () => {
      const bank = (id: string, legalName: string, status: string) => ({
        lei: lei(id),
        legalName,
        otherNames: [],
        jurisdiction: 'CH',
        status,
      });
      await svc.ingestLeiEntities([
        bank('BANK1', 'Halvard Suisse AG', 'RETIRED'),
        bank('BANK2', 'Halvard Suisse (Schweiz) AG', 'ISSUED'),
        bank('BANK3', 'Halvard Suisse Hypotheken AG', 'LAPSED'),
      ]);
      const query = { query: 'Halvard Suisse AG', status: 'issued' } as const;
      const hidden = await resolve(query);
      expect(hidden.matches.map((match) => match.lei)).toEqual([lei('BANK2')]);
      expect(hidden.excludedStrict).toEqual({
        count: 2,
        countBasis: 'exact',
        statuses: [
          { status: 'LAPSED', count: 1 },
          { status: 'RETIRED', count: 1 },
        ],
      });
      // Nothing of that exact name is hidden: the other strict matches are the answer.
      expect((await resolve({ ...query, query: 'Halvard Suisse' })).excludedStrict).toBeUndefined();
      await svc.ingestLeiEntities([bank('BANK4', 'Halvard Suisse AG', 'ISSUED')]);
      expect((await resolve(query)).excludedStrict).toBeUndefined();
    });

    it('reports issued candidates excluded by lapsed', async () => {
      const result = await resolve({ query: 'Quaverston', status: 'lapsed' });
      expect(result.excludedStrict).toEqual({
        count: 1,
        countBasis: 'exact',
        statuses: [{ status: 'ISSUED', count: 1 }],
      });
    });

    it.each([
      [{ status: 'issued', jurisdiction: 'US' }, 2],
      [{ status: 'any' }, 1],
      [{ status: 'lapsed', jurisdiction: 'GB' }, 1],
    ] as const)('omits exclusion metadata for %j after %i strict scans', async (opts, count) => {
      const handle = await svc.leiEntities.raw();
      const statements = await captureStatements(handle, async () => {
        expect((await resolve({ query: 'Quaverstone', ...opts })).excludedStrict).toBeUndefined();
      });
      expect(
        statements.filter(({ sql }) => sql.includes(`LIMIT ${LEI_STRICT_SCAN_BOUND}`)),
      ).toHaveLength(count);
    });
  },
);

// ─── #36: a country includes its subdivisions ─────────────────────────────────

const APPLE_US_CA = 'HWUPKR0MPOU8FGXBT394';
const APPLE_CA_ON = '5493004SYPRAVRVNK561';

const JURISDICTION_ENTITIES: NormalizedLeiEntity[] = [
  {
    lei: APPLE_US_CA,
    legalName: 'Apple Inc.',
    otherNames: [],
    jurisdiction: 'US-CA',
    status: 'ISSUED',
  },
  {
    lei: APPLE_CA_ON,
    legalName: 'Apple Canada Inc.',
    otherNames: [],
    jurisdiction: 'CA-ON',
    status: 'ISSUED',
  },
  {
    lei: lei('APPLEDELAWARE'),
    legalName: 'Apple Delaware Inc.',
    otherNames: [],
    jurisdiction: 'US-DE',
    status: 'ISSUED',
  },
  {
    lei: lei('APPLEBAREUS'),
    legalName: 'Apple Orchard Inc.',
    otherNames: [],
    jurisdiction: 'US',
    status: 'ISSUED',
  },
  {
    lei: lei('CITCOTECH'),
    legalName: 'Citco Technology Management, Inc.',
    otherNames: [],
    jurisdiction: 'US',
    status: 'ISSUED',
  },
];

describe('jurisdiction filter (#36)', () => {
  beforeEach(async () => {
    await svc.ingestLeiEntities(JURISDICTION_ENTITIES);
  });

  it('matches a country and every subdivision under it, strict', async () => {
    const res = await resolve({ query: 'Apple Inc.', jurisdiction: 'US', status: 'issued' });
    expect(res.modeUsed).toBe('strict');
    expect(res.matches[0]).toMatchObject({ lei: APPLE_US_CA, matchType: 'exact' });
    expect(new Set(res.matches.map((m) => m.jurisdiction))).toEqual(
      new Set(['US-CA', 'US-DE', 'US']),
    );
  });

  it('matches a subdivision code exactly', async () => {
    const res = await resolve({ query: 'Apple Inc.', jurisdiction: 'US-DE' });
    expect(res.matches.map((m) => m.lei)).not.toContain(APPLE_US_CA);
    expect(res.matches.length).toBeGreaterThan(0);
    expect(res.matches.every((m) => m.jurisdiction === 'US-DE')).toBe(true);
  });

  it('never matches another country’s subdivision under a country code', async () => {
    const res = await resolve({ query: 'Apple Canada Inc.', jurisdiction: 'CA' });
    expect(res.matches.map((m) => m.lei)).toEqual([APPLE_CA_ON]);
    const apple = await resolve({ query: 'Apple', jurisdiction: 'CA' });
    expect(apple.matches.map((m) => m.jurisdiction)).toEqual(['CA-ON']);
  });

  it('applies the same jurisdiction rule on the fuzzy path', async () => {
    const res = await resolve({ query: 'Appel Inc', jurisdiction: 'US', matchMode: 'fuzzy' });
    expect(res.matches.map((m) => m.lei)).toContain(APPLE_US_CA);
    expect(res.matches.every((m) => m.jurisdiction?.split('-')[0] === 'US')).toBe(true);
  });
});

// ─── #33: every LEI lookup is an index lookup ─────────────────────────────────

interface Captured {
  params: unknown[];
  sql: string;
}

/** Every statement run on `handle` during `run`, with the parameters it was bound to. */
async function captureStatements(
  handle: SqliteHandle,
  run: () => Promise<unknown>,
): Promise<Captured[]> {
  const original = handle.prepare.bind(handle);
  const captured: Captured[] = [];
  handle.prepare = ((sql: string) => {
    const statement = original(sql);
    const wrap =
      (method: 'all' | 'get') =>
      (...params: unknown[]) => {
        captured.push({ sql, params });
        return (statement[method] as (...args: unknown[]) => unknown)(...params);
      };
    return { ...statement, all: wrap('all'), get: wrap('get') };
  }) as typeof handle.prepare;
  try {
    await run();
  } finally {
    handle.prepare = original;
  }
  return captured;
}

/** The query plan SQLite chose for one captured statement. */
function planOf(handle: SqliteHandle, statement: Captured): string[] {
  return handle
    .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement.sql}`)
    .all(...(statement.params as never[]))
    .map((row) => row.detail);
}

/** The statements that read the entity or name tables or the name index — the resolution queries. */
const resolutionQueries = (captured: Captured[]) =>
  captured.filter((c) => /\blei_(entity|name|name_fts)\b/.test(c.sql) && /^\s*SELECT/i.test(c.sql));

/** The FTS prefix terms bound across the blocking lookups, in order. */
const blockedPrefixes = (captured: Captured[]) =>
  captured.flatMap((c) =>
    c.params
      .filter((p): p is string => typeof p === 'string')
      .flatMap((p) => [...p.matchAll(/"([^"]+)"\*/g)].map((m) => m[1])),
  );

describe('index-only LEI lookups (#33, #23, #36)', () => {
  beforeEach(async () => {
    await svc.ingestLeiEntities([
      ...ALTERNATE_ENTITIES,
      ...STATUSES.map(statusEntity),
      ...JURISDICTION_ENTITIES,
    ]);
  });

  const cases: [string, Partial<ResolveEntityOptions>][] = [];
  for (const matchMode of ['strict', 'fuzzy'] as const) {
    for (const status of ['any', 'issued', 'lapsed'] as const) {
      for (const jurisdiction of [undefined, 'US', 'US-DE'] as const) {
        cases.push([
          `${matchMode} · status ${status} · jurisdiction ${jurisdiction ?? 'none'}`,
          { matchMode, status, ...(jurisdiction ? { jurisdiction } : {}) },
        ]);
      }
    }
  }

  it.each(cases)('plans %s as index lookups, never a table scan', async (_label, opts) => {
    const handle = await svc.leiEntities.raw();
    for (const query of ['Apple Inc', 'Landovr Holdngs Zzqx']) {
      const captured = resolutionQueries(
        await captureStatements(handle, () => resolve({ query, ...opts })),
      );
      expect(captured.length).toBeGreaterThan(0);
      for (const statement of captured) {
        const plan = planOf(handle, statement);
        const scans = plan.filter((line) => /^SCAN /.test(line) && !/VIRTUAL TABLE/.test(line));
        expect(scans, `${statement.sql}\n${plan.join('\n')}`).toEqual([]);
        expect(plan.join('\n')).not.toMatch(/lei_entity_status_idx/);
      }
    }
  });

  /**
   * Plans and pages of every probe query on both resolution paths: the name-index
   * path, then the legal-name path an earlier release's write leaves — a
   * completion the name index did not follow. The plans come from a connection of
   * their own: bun:sqlite leaves an `EXPLAIN` statement active, and an active
   * statement on the service's connection would lock the schema against the
   * index change between observations.
   */
  async function observeBothPaths(opts: Partial<ResolveEntityOptions>) {
    const handle = await svc.leiEntities.raw();
    const seen = new Map<string, { pages: unknown[]; statements: Captured[] }>();
    for (const path of ['name index', 'legal name'] as const) {
      if (path === 'name index') {
        await svc.markLeiReady(1, undefined, { namesIndexed: true });
      } else {
        await svc.leiEntities.store.writeState({
          status: 'complete',
          completedAt: '2027-01-01T00:00:00.000Z',
          total: 1,
        });
      }
      for (const query of ['Apple Inc', 'Landover Holdings', 'Landovr Holdngs Zzqx']) {
        const pages: unknown[] = [];
        const statements = resolutionQueries(
          await captureStatements(handle, async () => {
            for (const offset of [0, 2]) {
              pages.push(await resolve({ query, ...opts, limit: 2, offset }));
            }
          }),
        );
        seen.set(`${path} · ${query}`, { pages, statements });
      }
    }
    const file = handle
      .prepare<{ file: string }>("SELECT file FROM pragma_database_list WHERE name = 'main'")
      .get()?.file;
    const planner = await openSqliteHandle(String(file));
    try {
      return new Map(
        [...seen].map(([key, { pages, statements }]) => [
          key,
          {
            pages,
            plans: statements.map((s) => ({ plan: planOf(planner, s), sql: s.sql })),
          },
        ]),
      );
    } finally {
      planner.close();
    }
  }

  it.each(cases)(
    'plans and pages %s alike with and without the status index earlier releases built, on both paths (#52)',
    async (_label, opts) => {
      const handle = await svc.leiEntities.raw();
      handle.exec(`CREATE INDEX IF NOT EXISTS ${LEI_STATUS_INDEX} ON lei_entity(status)`);
      const withIndex = await observeBothPaths(opts);
      handle.exec(`DROP INDEX ${LEI_STATUS_INDEX}`);
      expect(await observeBothPaths(opts)).toEqual(withIndex);

      // Each path ran its own statements: the name index, then the legal-name FTS.
      const statementsOn = (path: string) =>
        [...withIndex]
          .filter(([key]) => key.startsWith(path))
          .flatMap(([, { plans }]) => plans.map((p) => p.sql))
          .join('\n');
      expect(statementsOn('name index')).toMatch(/\blei_name\b/);
      expect(statementsOn('legal name')).toMatch(/\blei_entity_fts\b/);
      expect(statementsOn('legal name')).not.toMatch(/\blei_name\b/);

      for (const [key, { plans }] of withIndex) {
        expect(plans.length, key).toBeGreaterThan(0);
        for (const { plan, sql } of plans) {
          const detail = `${key}\n${sql}\n${plan.join('\n')}`;
          expect(plan.join('\n'), detail).not.toContain(LEI_STATUS_INDEX);
          // The legal-name path's fuzzy pass reads legal names with LIKE, as 0.3.0
          // did: a table scan unless a jurisdiction narrows it through its index.
          const legalNameScan =
            key.startsWith('legal name') && /\bLIKE\b/.test(sql) && !opts.jurisdiction;
          expect(
            plan.filter((line) => /^SCAN /.test(line) && !/VIRTUAL TABLE/.test(line)),
            detail,
          ).toEqual(legalNameScan ? ['SCAN e'] : []);
        }
      }
    },
  );

  it('blocks a 64-word query whose words match nothing by index lookups only', async () => {
    const letters = 'qxzjvkw';
    const words: string[] = [];
    for (const a of letters)
      for (const b of letters)
        for (const c of letters) if (words.length < 64) words.push(`${a}${b}${c}q`);
    const handle = await svc.leiEntities.raw();
    let matches = -1;
    const captured = await captureStatements(handle, async () => {
      matches = (await resolve({ query: words.join(' '), matchMode: 'fuzzy' })).matches.length;
    });
    expect(matches).toBe(0);
    expect(captured.some((c) => /\bLIKE\b/.test(c.sql))).toBe(false);
    expect(new Set(blockedPrefixes(captured))).toEqual(new Set(words.map((w) => w.slice(0, 3))));
    for (const statement of resolutionQueries(captured)) {
      expect(planOf(handle, statement).some((line) => /VIRTUAL TABLE/.test(line))).toBe(true);
    }
  });

  it('resolves the jurisdiction inside the index lookup, not on joined rows', async () => {
    const handle = await svc.leiEntities.raw();
    const captured = resolutionQueries(
      await captureStatements(handle, () =>
        resolve({ query: 'Landovr Holdngs', jurisdiction: 'LI', matchMode: 'fuzzy' }),
      ),
    );
    // Whether a word is common is asked of every name, wherever the entity is.
    const blocking = captured.filter((c) => /\bMATCH\b/.test(c.sql) && !/ OFFSET /.test(c.sql));
    expect(blocking.length).toBeGreaterThan(0);
    for (const statement of blocking) {
      expect(statement.sql).not.toMatch(/\bjurisdiction\s*(=|GLOB|LIKE|>=)/i);
      expect(String(statement.params[0])).toMatch(/jurisdiction_terms\s*:/);
    }
  });

  it('measures each fuzzy block in the name index alone, one name past the budget, before joining a row', async () => {
    const handle = await svc.leiEntities.raw();
    const opts = {
      query: 'Landovr Holdngs',
      jurisdiction: 'GB',
      status: 'issued',
      matchMode: 'fuzzy',
    } as const;
    let statuses: (string | undefined)[] = [];
    const captured = await captureStatements(handle, async () => {
      statuses = (await resolve(opts)).matches.map((m) => m.status);
    });
    const blocks = captured.filter((c) =>
      String(c.params[0]).includes('{normalized suffix_terms}'),
    );
    expect(blocks.map((c) => String(c.params[0]))).toEqual([
      '({normalized suffix_terms} : "lan"*) AND jurisdiction_terms : "jcgb"',
      '({normalized suffix_terms} : "hol"*) AND jurisdiction_terms : "jcgb"',
    ]);
    for (const block of blocks) {
      expect(block.sql).not.toMatch(/\bJOIN\b|\blei_entity\b|\bstatus\b/i);
      expect(block.params[1]).toBe(FUZZY_POOL_BUDGET + 1);
    }
    // Rows are joined only by the rowids a lookup returned, never by a MATCH.
    const joins = captured.filter((c) => /\bJOIN\b/.test(c.sql) && /json_each/.test(c.sql));
    expect(joins.length).toBeGreaterThan(0);
    for (const join of joins) expect(join.sql).not.toMatch(/\bMATCH\b/);
    // The status filter still holds: it applies where the rows are joined.
    expect(new Set(statuses)).toEqual(new Set(['ISSUED']));
  });

  it('blocks two-code-point prefixes through the index', async () => {
    const handle = await svc.leiEntities.raw();
    const captured = await captureStatements(handle, () =>
      resolve({ query: 'Fictionall Tradng Xu X', matchMode: 'fuzzy' }),
    );
    expect(blockedPrefixes(captured)).toEqual(['fic', 'tra', 'xu']);
    expect(captured.some((c) => /\bLIKE\b/.test(c.sql))).toBe(false);
  });
});

// ─── #9: strict resolution takes exact names first, under its bound ──────────

describe('strict resolution — exact names first, under the scan bound (#9)', () => {
  /** `count` entities in `jurisdiction` whose names hold `Quorvane` and one more word. */
  const crowd = (count: number, jurisdiction = 'US'): NormalizedLeiEntity[] =>
    Array.from({ length: count }, (_unused, i) => ({
      lei: lei(`QCROWD${String(i).padStart(5, '0')}X`),
      legalName: `Quorvane Zx${i}`,
      otherNames: [],
      jurisdiction,
      status: 'ISSUED',
    }));
  /** An entity named exactly `Quorvane`. */
  const exactly = (tag: string, jurisdiction: string, status = 'ISSUED'): NormalizedLeiEntity => ({
    lei: lei(tag),
    legalName: 'Quorvane',
    otherNames: [],
    jurisdiction,
    status,
  });
  const EXACT_STATEMENT = /\bnormalized = \?/;

  it('marks status exclusion counts as lower bounds when their strict scan caps', async () => {
    await svc.ingestLeiEntities(
      crowd(LEI_STRICT_SCAN_BOUND + 1).map((entity) => ({ ...entity, status: 'LAPSED' })),
    );
    const result = await resolve({ query: 'Quorvane', status: 'issued', jurisdiction: 'US' });
    expect(result.excludedStrict).toEqual({
      count: LEI_STRICT_SCAN_BOUND,
      countBasis: 'lower_bound',
      statuses: [{ status: 'LAPSED', count: LEI_STRICT_SCAN_BOUND }],
    });
    expect(result.matches).toEqual([]);
  });

  it('returns every exact name ahead of the strong matches when the bound binds', async () => {
    // Written after 2,100 strong names, so no exact name is among the first 2,000 the scan reads.
    await svc.ingestLeiEntities([
      ...crowd(2100),
      exactly('QEXACTUS', 'US'),
      exactly('QEXACTDE', 'DE'),
      exactly('QEXACTLAPSED', 'DE', 'LAPSED'),
    ]);
    const res = await resolve({ query: 'Quorvane', status: 'issued', limit: 5 });
    expect(res.matches.slice(0, 2)).toEqual([
      expect.objectContaining({ lei: lei('QEXACTDE'), matchType: 'exact' }),
      expect.objectContaining({ lei: lei('QEXACTUS'), matchType: 'exact' }),
    ]);
    expect(res.matches.slice(2).every((match) => match.matchType === 'strong')).toBe(true);
    expect(res).toMatchObject({ totalAvailableBasis: 'lower_bound', strictScanBounded: true });

    // Under the bound the count is the whole strict set, and nothing is flagged.
    const narrow = await resolve({ query: 'Quorvane Zx7' });
    expect(narrow).toMatchObject({
      totalAvailable: 1,
      totalAvailableBasis: 'exact',
      strictScanBounded: false,
    });
  });

  it('applies the jurisdiction and status filters to the exact-name lookup', async () => {
    await svc.ingestLeiEntities([
      ...crowd(2100, 'DE'),
      exactly('QEXACTDE', 'DE'),
      exactly('QEXACTLAPSED', 'DE', 'LAPSED'),
      exactly('QEXACTUS', 'US'),
      exactly('QEXACTUSCA', 'US-CA'),
    ]);
    const inGermany = await resolve({ query: 'Quorvane', jurisdiction: 'DE', status: 'issued' });
    expect(inGermany.matches[0]).toMatchObject({ lei: lei('QEXACTDE'), matchType: 'exact' });
    expect(inGermany.matches.slice(1).every((match) => match.matchType === 'strong')).toBe(true);

    const inUs = await resolve({ query: 'Quorvane', jurisdiction: 'US' });
    expect(inUs.matches.map((match) => match.lei)).toEqual([lei('QEXACTUS'), lei('QEXACTUSCA')]);
    expect(inUs).toMatchObject({ totalAvailable: 2, totalAvailableBasis: 'exact' });

    const inCalifornia = await resolve({ query: 'Quorvane', jurisdiction: 'US-CA' });
    expect(inCalifornia.matches.map((match) => match.lei)).toEqual([lei('QEXACTUSCA')]);
  });

  it('looks the exact name up through its index once the bound binds, and never otherwise', async () => {
    await svc.ingestLeiEntities([...crowd(2100), exactly('QEXACTUS', 'US')]);
    const handle = await svc.leiEntities.raw();
    const exactStatements = async (opts: Partial<ResolveEntityOptions> & { query: string }) =>
      (await captureStatements(handle, () => resolve(opts))).filter((c) =>
        EXACT_STATEMENT.test(c.sql),
      );

    const scopes: Partial<ResolveEntityOptions>[] = [
      {},
      { jurisdiction: 'US' },
      { jurisdiction: 'US', status: 'issued' },
    ];
    for (const opts of scopes) {
      const exact = await exactStatements({ query: 'Quorvane', ...opts });
      expect(exact).toHaveLength(1);
      const plan = planOf(handle, exact[0]!);
      expect(plan.join('\n')).toMatch(
        new RegExp(`SEARCH n USING INDEX ${LEI_NAME_NORMALIZED_INDEX} \\(normalized=\\?\\)`),
      );
      expect(plan.filter((line) => /^SCAN /.test(line))).toEqual([]);
    }
    // Under the bound the scan read every exact name already.
    expect(await exactStatements({ query: 'Quorvane Zx7' })).toEqual([]);
  });

  it('keeps the bounded scan on a mirror without the exact-name index, and never looks the name up', async () => {
    const handle = await svc.leiEntities.raw();
    handle.exec(`DROP INDEX IF EXISTS ${LEI_NAME_NORMALIZED_INDEX}`);
    await svc.ingestLeiEntities([...crowd(2100), exactly('QEXACTUS', 'US')]);

    const captured = await captureStatements(handle, async () => {
      const res = await resolve({ query: 'Quorvane', limit: 50 });
      expect(res.matches.map((match) => match.lei)).not.toContain(lei('QEXACTUS'));
      expect(res).toMatchObject({ totalAvailableBasis: 'lower_bound', strictScanBounded: true });
    });
    expect(captured.some((c) => EXACT_STATEMENT.test(c.sql))).toBe(false);
  });

  it('is built by the mirror scripts, never on open or by a resolution', async () => {
    const fresh = await freshService();
    try {
      await fresh.service.ingestLeiEntities([exactly('QEXACTUS', 'US')]);
      await fresh.service.markLeiReady(1, undefined, { namesIndexed: true });
      await fresh.service.resolveEntity(
        { query: 'Quorvane', matchMode: 'strict', status: 'any', limit: 10 },
        ctx,
      );
      expect(await fresh.service.leiExactNamesIndexed()).toBe(false);

      await fresh.service.indexLeiExactNames();
      await fresh.service.indexLeiExactNames();
      expect(await fresh.service.leiExactNamesIndexed()).toBe(true);
    } finally {
      await fresh.cleanup();
    }
  });
});

// ─── #71: the pre-index fuzzy pass runs a bounded number of scans ────────────

describe('pre-index fuzzy pass — a bounded number of LIKE scans (#71)', () => {
  const VEXMORA = lei('VEXMORA');

  beforeEach(async () => {
    await svc.ingestLeiEntities([
      {
        lei: VEXMORA,
        legalName: 'Vexmora Quindle Jarnwick Holdings Ltd',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
      {
        lei: lei('OSWYND'),
        legalName: 'Oswynd Pyxtal Trading Ltd',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
    ]);
    // What an earlier release's write leaves: a completion the name index did not follow.
    await svc.leiEntities.store.writeState({
      status: 'complete',
      completedAt: '2027-01-01T00:00:00.000Z',
      total: 1,
    });
  });

  /** A fuzzy resolution and the `LIKE` patterns its legal-name pass bound, in the order it ran them. */
  async function fuzzyScans(query: string) {
    const handle = await svc.leiEntities.raw();
    let res: Awaited<ReturnType<typeof resolve>> | undefined;
    const captured = await captureStatements(handle, async () => {
      res = await resolve({ query, matchMode: 'fuzzy' });
    });
    if (!res) throw new Error('resolution did not run');
    expect(res.alternateNamesIndexed).toBe(false);
    return { res, scans: captured.filter((c) => /\bLIKE\b/.test(c.sql)).map((c) => c.params[0]) };
  }

  it('finds a joined acronym when the rest of a dotted query shares no prefix', async () => {
    await svc.ingestLeiEntities([{ lei: lei('BP'), legalName: 'BP Holdings', otherNames: [] }]);
    const { res } = await fuzzyScans('B.P. Shipping');
    expect(res.matches).toMatchObject([{ lei: lei('BP'), matchedName: 'BP Holdings', score: 1 }]);
  });

  it('keeps a dotted acronym first where nothing can tell whether the word beside it is rare', async () => {
    await svc.ingestLeiEntities([
      // Its LEI sorts first, so a tie would put it ahead.
      { lei: lei('A'), legalName: 'Quindle Ltd', otherNames: [] },
      { lei: lei('BP'), legalName: 'BP Holdings', otherNames: [] },
    ]);
    const names = (matches: { matchedName: string }[]) => matches.map((m) => m.matchedName);
    const { res } = await fuzzyScans('B.P. Quindle');
    expect(names(res.matches)).toEqual(['BP Holdings', 'Quindle Ltd']);
    // Once the names are indexed, few are known to hold the word.
    await svc.indexLeiFuzzyNames();
    await svc.markLeiReady(1, undefined, { namesIndexed: true });
    const indexed = await resolve({ query: 'B.P. Quindle', matchMode: 'fuzzy' });
    expect(indexed.alternateNamesIndexed).toBe(true);
    expect(names(indexed.matches)).toEqual(['Quindle Ltd', 'BP Holdings']);
  });

  it('scans every own-word prefix of a query within the cap and pools as before', async () => {
    const { res, scans } = await fuzzyScans('Vexmira Quindel Jarnwik');
    expect(scans).toEqual(['%vex%', '%qui%', '%jar%']);
    expect(res.poolBounded).toBe(false);
    expect(res.matches).toEqual([
      {
        lei: VEXMORA,
        legalName: 'Vexmora Quindle Jarnwick Holdings Ltd',
        matchedName: 'Vexmora Quindle Jarnwick Holdings Ltd',
        matchedNameType: 'LEGAL_NAME',
        matchType: 'approximate',
        score: 0.975,
        queryTokenCoverage: { covered: 3, total: 3 },
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
    ]);
  });

  it('still reports the bound when a scan within the cap reaches its row limit', async () => {
    await svc.ingestLeiEntities(
      Array.from({ length: 200 }, (_unused, i) => ({
        lei: lei(`VEXCROWD${String(i).padStart(3, '0')}`),
        legalName: `Vexmora Shipping ${i}`,
        otherNames: [],
      })),
    );
    const { res, scans } = await fuzzyScans('Vexmira');
    expect(scans).toEqual(['%vex%']);
    expect(res.poolBounded).toBe(true);
  });

  it('scans only its first own-word prefixes, in query order, past the cap, and reports the bound', async () => {
    const over = await fuzzyScans('Vexmira Quindel Jarnwik Oswynd Pyxtal');
    expect(over.scans).toEqual(['%vex%', '%qui%', '%jar%']);
    expect(over.scans).toHaveLength(LEGACY_LEI_FUZZY_PREFIX_SCANS);
    expect(over.res).toMatchObject({ poolBounded: true, totalAvailableBasis: 'lower_bound' });

    // The same words in another order scan another first three.
    const reordered = await fuzzyScans('Oswynd Pyxtal Vexmira Quindel Jarnwik');
    expect(reordered.scans).toEqual(['%osw%', '%pyx%', '%vex%']);
    expect(reordered.res.poolBounded).toBe(true);
  });

  it('counts scans, not words: words sharing a prefix take one scan', async () => {
    const shared = await fuzzyScans('Vexmira Vexmora Quindel Jarnwik');
    expect(shared.scans).toEqual(['%vex%', '%qui%', '%jar%']);
    expect(shared.res.poolBounded).toBe(false);

    // 64 words, 26 distinct prefixes (`zqa` … `zqz`), none matching a name.
    const letter = (n: number) => String.fromCharCode(97 + n);
    const words = Array.from(
      { length: 64 },
      (_unused, i) => `zq${letter(i % 26)}${letter(i >> 5)}x`,
    );
    const long = await fuzzyScans(words.join(' '));
    expect(long.scans).toHaveLength(LEGACY_LEI_FUZZY_PREFIX_SCANS);
    expect(long.res.poolBounded).toBe(true);
  });
});

describe('fuzzy LEI coverage is one-to-one, forms aside, with a distinct-word floor (issue #102)', () => {
  beforeEach(async () => {
    await svc.ingestLeiEntities([
      {
        lei: lei('YONGTRADING'),
        legalName: 'Yong Trading Ltd',
        otherNames: [],
        jurisdiction: 'HK',
        status: 'ISSUED',
      },
      {
        lei: lei('GLOBALMARITIME'),
        legalName: 'Global Maritime Services',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
      {
        // Shares blocking prefix `cap` (`capital` ~ `capella` < 0.85), so it enters rankFuzzy's pool;
        // only `alfa` ~ `al` (0.8667, a form or article) could falsely admit it.
        lei: lei('ALFUTTAIM'),
        legalName: 'Al Futtaim Capella',
        otherNames: [],
        jurisdiction: 'AE',
        status: 'ISSUED',
      },
      {
        // Shares blocking prefix `tra` (`trading` ~ `travelex` < 0.85), so it enters rankFuzzy's pool;
        // only `s` ~ `sa` (0.85) + `a` ~ `al` (0.85, a form and an article) could falsely admit it.
        lei: lei('BANCODELSUR'),
        legalName: 'Banco del Sur SA Al-Baraka Travelex',
        otherNames: [],
        jurisdiction: 'ES',
        status: 'ISSUED',
      },
      {
        lei: lei('SBERINSURANCE'),
        legalName: 'Sberbank Insurance LLC',
        otherNames: [],
        jurisdiction: 'RU',
        status: 'ISSUED',
      },
    ]);
  });

  it('gives one name word to at most one query word: Young Yong Trading -> Yong Trading Ltd 2/3', async () => {
    const res = await resolve({ query: 'Young Yong Trading', matchMode: 'fuzzy' });
    const hit = res.matches.find((m) => m.lei === lei('YONGTRADING'));
    expect(hit?.queryTokenCoverage).toEqual({ covered: 2, total: 3 });
  });

  it('excludes Global Maritime Services on Global Globalization Group', async () => {
    const res = await resolve({ query: 'Global Globalization Group', matchMode: 'fuzzy' });
    expect(res.matches.map((m) => m.lei)).not.toContain(lei('GLOBALMARITIME'));
  });

  it('excludes Al Futtaim Capella on Alfa Capital and Banco del Sur SA Al-Baraka Travelex on Acme Trading S.A.', async () => {
    const alfa = await resolve({ query: 'Alfa Capital', matchMode: 'fuzzy' });
    expect(alfa.matches.map((m) => m.lei)).not.toContain(lei('ALFUTTAIM'));

    const acme = await resolve({ query: 'Acme Trading S.A.', matchMode: 'fuzzy' });
    expect(acme.matches.map((m) => m.lei)).not.toContain(lei('BANCODELSUR'));
  });

  it('scores a dotted form’s namesake by its longer word, and admits none that shares only the letters (issue #112)', async () => {
    const entity = (id: string, legalName: string) => ({
      lei: lei(id),
      legalName,
      otherNames: [],
      jurisdiction: 'CH',
      status: 'ISSUED',
    });
    await svc.ingestLeiEntities([
      entity('LOGAICA', 'LOGAICA,S.A'),
      entity('LOGARCHEO', 'LOGARCHEO S.A.'),
      // Pooled by the `log` prefix, and holds an `s` and an `a` alone.
      entity('LOGISTIK', 'S.A. Logistik'),
    ]);
    const res = await resolve({ query: 'Logarcheo S.A.', matchMode: 'fuzzy' });
    expect(
      res.matches.map(({ matchedName, score, queryTokenCoverage }) => [
        matchedName,
        score,
        queryTokenCoverage,
      ]),
    ).toEqual([
      // An exact match, unscored.
      ['LOGARCHEO S.A.', undefined, undefined],
      // `logarcheo` ~ `logaica`; the form they share adds nothing.
      ['LOGAICA,S.A', 0.854, { covered: 3, total: 3 }],
    ]);
  });

  it('never reads the letters of a legal form as initials of an entity’s words (issue #112)', async () => {
    const entity = (id: string, legalName: string) => ({
      lei: lei(id),
      legalName,
      otherNames: [],
      jurisdiction: 'CH',
      status: 'ISSUED',
    });
    await svc.ingestLeiEntities([
      entity('LETTERS', 'Zephyrio S.A. Holding'),
      entity('WORDS', 'Zephyrio Shipping Agency'),
    ]);
    const res = await resolve({ query: 'Zephyria S.A.', matchMode: 'fuzzy' });
    expect(
      res.matches.map(({ matchedName, queryTokenCoverage }) => [
        matchedName,
        queryTokenCoverage?.covered,
      ]),
    ).toEqual([
      ['Zephyrio S.A. Holding', 3],
      // Admitted on `zephyrio` alone (issue #125): neither letter opens a word of it.
      ['Zephyrio Shipping Agency', 1],
    ]);
  });

  it('reads no legal form in letters around an ampersand (issue #125)', async () => {
    const entity = (id: string, legalName: string) => ({
      lei: lei(id),
      legalName,
      otherNames: [],
      jurisdiction: 'CH',
      status: 'ISSUED',
    });
    await svc.ingestLeiEntities([
      entity('AMPALONE', 'Zephyrio AG'),
      entity('AMPOTHER', 'Zephyrio Shipping Agency'),
    ]);
    const names = async (query: string) =>
      (await resolve({ query, matchMode: 'fuzzy' })).matches.map((match) => match.matchedName);
    expect(await names('S & A Zephyrio Ltd')).toEqual(['Zephyrio AG']);
    expect(await names('S.A. Zephyrio Ltd')).toEqual(['Zephyrio AG', 'Zephyrio Shipping Agency']);
  });

  it('resolves an entity registered without the form beside its name, its own words ranked first (issues #125, #126)', async () => {
    const entity = (id: string, legalName: string, otherNames: string[] = []) => ({
      lei: lei(id),
      legalName,
      otherNames,
      jurisdiction: 'CH',
      status: 'ISSUED',
    });
    await svc.ingestLeiEntities([
      entity('KVANT', 'Kvant'),
      entity('KVANTPLUS', 'Kvant Marine Holding'),
      entity('MSD', 'M.S.D. Atlas'),
      entity('GROUP', 'Qorvath Group'),
      // Holds one word of the query and both letters.
      entity('LETTERS', 'Norrland S.A. Terminal'),
      entity('WORDS', 'Marine Services', ['Terminal A. S.', 'Norrland Ore Terminal']),
    ]);
    const names = async (query: string) =>
      (await resolve({ query, matchMode: 'fuzzy' })).matches.map((match) => match.matchedName);
    for (const query of [
      ...['A.O. Kvant', 'kvant s.r.l.', 'Kvant Public Joint Stock Company', 'Kvant Sp. z o.o.'],
      ...['Kvant S. de R.L. de C.V.', 'O.O.O. Kvant'],
    ]) {
      expect(await names(query), query).toEqual(['Kvant', 'Kvant Marine Holding']);
    }
    // Letters that spell no form are a word, `xyq`, as if typed so.
    expect(await names('X.Y.Q. Kvant')).toEqual(await names('XYQ Kvant'));
    // As `MSD Group` does; the name that holds more of what was typed comes first.
    expect(await names('M.S.D. Group')).toEqual(['M.S.D. Atlas', 'Qorvath Group']);
    // The alternate name that holds three of the query's words, above two and both letters.
    expect(await names('Norrland Ore Terminal A.S.')).toEqual([
      'Norrland Ore Terminal',
      'Norrland S.A. Terminal',
    ]);
  });

  it('admits a name that has a word once for a query that repeats it', async () => {
    const res = await resolve({
      query: 'Insurance Company Sberbank Insurance Limited Liability Company',
      matchMode: 'fuzzy',
    });
    const hit = res.matches.find((m) => m.lei === lei('SBERINSURANCE'));
    expect(hit).toBeDefined();
    // The form counts for each word it is typed with.
    expect(hit?.queryTokenCoverage).toEqual({ covered: 5, total: 7 });
  });
});

describe('GLEIF address places, exact full-name ranking, and common-only order (issues #148, #154, #156)', () => {
  const commonFillers = (word: string) =>
    Array.from({ length: 201 }, (_, i) => ({
      lei: lei(`C${word.slice(0, 3).toUpperCase()}${String(i).padStart(3, '0')}`),
      legalName: `${word} Filler ${i} Ltd`,
      otherNames: [],
      jurisdiction: 'GB',
      status: 'ISSUED',
    }));

  it('ranks a company ahead of place-only entities once GLEIF address places are indexed, and degrades cleanly without them (issue #148)', async () => {
    const addrFillers = Array.from({ length: 6 }, (_, i) => ({
      lei: lei(`AFILL${i}`),
      legalName: `Unrelated Holding ${i} Ltd`,
      otherNames: [],
      jurisdiction: 'AE',
      status: 'ISSUED',
      legalAddress: `PO Box ${100 + i}, Dubai, AE`,
      headquartersAddress: `10 Kongens Nytorv, Copenhagen, 1050, DK`,
    }));
    await svc.ingestLeiEntities([
      ...addrFillers,
      // Place-only entities whose LEIs sort ahead of the target companies.
      {
        lei: lei('AAA01'),
        legalName: 'COMMERCIAL BANK OF DUBAI',
        otherNames: [],
        jurisdiction: 'AE',
        status: 'ISSUED',
      },
      {
        lei: lei('AAA02'),
        legalName: 'Dubai Ltd',
        otherNames: [],
        jurisdiction: 'AE',
        status: 'ISSUED',
      },
      {
        lei: lei('AAA03'),
        legalName: 'Copenhagen Bicycles ApS',
        otherNames: [],
        jurisdiction: 'DK',
        status: 'ISSUED',
      },
      {
        lei: lei('AAA04'),
        legalName: 'Copenhagen Infrastructure Growth Markets Fund II',
        otherNames: [],
        jurisdiction: 'DK',
        status: 'ISSUED',
      },
      // Target companies sorting AFTER `AAA*`.
      {
        lei: lei('ZZZ01'),
        legalName: 'PAO Gazprom',
        otherNames: [],
        jurisdiction: 'RU',
        status: 'ISSUED',
      },
      {
        lei: lei('ZZZ02'),
        legalName: 'Maersk A/S',
        otherNames: [],
        jurisdiction: 'DK',
        status: 'ISSUED',
      },
    ]);
    await svc.indexLeiFuzzyNames();

    const gazprom = await resolve({ query: 'Gazprom Dubai', matchMode: 'fuzzy' });
    expect(gazprom.matches[0]?.lei).toBe(lei('ZZZ01'));

    const maersk = await resolve({ query: 'Maersk Copenhagen', matchMode: 'fuzzy' });
    expect(maersk.matches[0]?.lei).toBe(lei('ZZZ02'));

    // Without the GLEIF place index (as on an upgraded 0.9.2 mirror), resolution degrades cleanly without error.
    const handle = await svc.leiEntities.raw();
    handle.exec('DELETE FROM lei_address_place; DELETE FROM lei_address_place_stamp;');
    expect(await svc.leiAddressPlacesIndexed()).toBe(false);
    const degraded = await resolve({ query: 'Gazprom Dubai', matchMode: 'fuzzy' });
    expect(degraded.matches.some((m) => m.lei === lei('ZZZ01'))).toBe(true);
    // Out-of-band indexLeiFuzzyNames() rebuilds lei_address_place and restores ranking.
    await svc.indexLeiFuzzyNames();
    expect(await svc.leiAddressPlacesIndexed()).toBe(true);
    const restored = await resolve({ query: 'Gazprom Dubai', matchMode: 'fuzzy' });
    expect(restored.matches[0]?.lei).toBe(lei('ZZZ01'));

    // Incremental delta replacing addresses updates lei_address_place counts accurately.
    const beforeDubai = handle
      .prepare<{ count: number }>("SELECT count FROM lei_address_place WHERE place = 'dubai'")
      .get()?.count;
    expect(beforeDubai).toBe(6);
    await svc.ingestLeiEntities([
      {
        lei: lei('AFILL0'),
        legalName: 'Unrelated Holding 0 Ltd',
        otherNames: [],
        jurisdiction: 'SG',
        status: 'ISSUED',
        legalAddress: '10 Marina Bay, Singapore, SG',
        headquartersAddress: '10 Marina Bay, Singapore, SG',
      },
    ]);
    const afterDubai = handle
      .prepare<{ count: number }>("SELECT count FROM lei_address_place WHERE place = 'dubai'")
      .get()?.count;
    expect(afterDubai).toBe(5);
  });

  it('ranks exact rare company matches ahead of loose full names and out-of-order common-only names (issues #154, #156)', async () => {
    await svc.ingestLeiEntities([
      ...commonFillers('International'),
      ...commonFillers('Trading'),
      ...commonFillers('Group'),
      // Loose competitors sorting ahead by LEI.
      {
        lei: lei('AAA01'),
        legalName: 'NEWSTONE INTERNATIONAL LIMITED',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
      {
        lei: lei('AAA02'),
        legalName: 'NEST TRADING LIMITED',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
      {
        lei: lei('AAA03'),
        legalName: 'MEARS GROUP PLC',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
      {
        lei: lei('AAA04'),
        legalName: 'MAES GROUP S.R.L.',
        otherNames: [],
        jurisdiction: 'IT',
        status: 'ISSUED',
      },
      // Non-contiguous / out-of-order common-only name (#156).
      {
        lei: lei('AAA05'),
        legalName: 'Group Trading S.R.L.',
        otherNames: [],
        jurisdiction: 'IT',
        status: 'ISSUED',
      },
      // Targets sorting AFTER `AAA*`.
      {
        lei: lei('ZZZ01'),
        legalName: 'NESTLE UK LTD.',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
      {
        lei: lei('ZZZ02'),
        legalName: 'Maersk A/S',
        otherNames: [],
        jurisdiction: 'DK',
        status: 'ISSUED',
      },
    ]);
    await svc.indexLeiFuzzyNames();

    const nestle = await resolve({ query: 'Nestle International Trading', matchMode: 'fuzzy' });
    expect(nestle.matches[0]?.lei).toBe(lei('ZZZ01'));

    const maersk = await resolve({ query: 'Maersk Trading Group', matchMode: 'fuzzy' });
    expect(maersk.matches[0]?.lei).toBe(lei('ZZZ02'));
  });

  it('keeps common-only full names below misspelled rare companies and admits one-edit typos on multi-word GLEIF names (issues #161, #163)', async () => {
    await svc.ingestLeiEntities([
      ...commonFillers('International'),
      ...commonFillers('Trading'),
      ...commonFillers('Group'),
      {
        lei: lei('AAA00'),
        legalName: 'MEARS GROUP PLC',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
      // Contiguous common-only names sorting ahead by LEI.
      {
        lei: lei('AAA01'),
        legalName: 'TRADING GROUP S.R.L.',
        otherNames: [],
        jurisdiction: 'IT',
        status: 'ISSUED',
      },
      {
        lei: lei('AAA02'),
        legalName: 'INTERNATIONAL TRADING LTD.',
        otherNames: [],
        jurisdiction: 'GB',
        status: 'ISSUED',
      },
      // Multi-word targets sorting AFTER `AAA*`.
      {
        lei: lei('ZZZ01'),
        legalName: 'Maersk A/S',
        otherNames: [],
        jurisdiction: 'DK',
        status: 'ISSUED',
      },
      {
        lei: lei('ZZZ02'),
        legalName: 'Maersk Line Holdings Ltd',
        otherNames: [],
        jurisdiction: 'DK',
        status: 'ISSUED',
      },
      {
        lei: lei('ZZZ03'),
        legalName: 'Huawei Technologies Co., Ltd.',
        otherNames: [],
        jurisdiction: 'CN',
        status: 'ISSUED',
      },
    ]);
    await svc.indexLeiFuzzyNames();

    const maersc = await resolve({ query: 'Maersc Trading Group', matchMode: 'fuzzy' });
    const maerscLeis = maersc.matches.map((m) => m.lei);
    expect(maerscLeis.slice(0, 4)).toEqual([
      lei('ZZZ01'),
      lei('ZZZ02'),
      lei('AAA00'),
      lei('AAA01'),
    ]);
    expect(maerscLeis).toContain(lei('ZZZ01'));
    expect(maerscLeis).toContain(lei('ZZZ02'));
    expect(maerscLeis.indexOf(lei('ZZZ01'))).toBeLessThan(maerscLeis.indexOf(lei('AAA01')));
    expect(maerscLeis.indexOf(lei('ZZZ02'))).toBeLessThan(maerscLeis.indexOf(lei('AAA01')));

    const huavei = await resolve({ query: 'Huavei International Trading', matchMode: 'fuzzy' });
    expect(huavei.matches[0]?.lei).toBe(lei('ZZZ03'));

    // Explicit minScore above JW (0.9222) still rejects the one-edit match.
    const highFloor = await resolve({
      query: 'Huavei International Trading',
      matchMode: 'fuzzy',
      minScore: 0.95,
    });
    expect(highFloor.matches.map((m) => m.lei)).not.toContain(lei('ZZZ03'));
  });
});
