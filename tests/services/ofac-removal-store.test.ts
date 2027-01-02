/**
 * @fileoverview Looking up the entries OFAC has removed: which names and identifiers
 * reach one, that an entry ID OFAC lists now never reads as removed, and that the
 * lookups of listed parties answer the same whether removals are stored or not.
 * @module tests/services/ofac-removal-store.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildScreeningService,
  type ScreeningService,
} from '@/services/screening/screening-service.js';
import {
  type EntityType,
  type NormalizedDesignation,
  type OfacSource,
  SOURCE_CODES,
  type SourceCode,
} from '@/services/screening/types.js';
import { removedEntity, storeRemovals, TORNADO_CASH } from './_change-files.js';
import { freshService, type SeededService, seededService } from './_helpers.js';

const ARCHIVE = 'https://archive.test/changes';
const WALLET = '0x12D66f87A04A9E220743712cE6d9bB1B5616B8Fc';

let seeded: SeededService;
let svc: ScreeningService;

beforeEach(async () => {
  process.env.OFAC_CHANGES_URL = ARCHIVE;
  seeded = await freshService();
  svc = seeded.service;
});

afterEach(async () => {
  await seeded.cleanup();
  delete process.env.OFAC_CHANGES_URL;
});

/** {@link storeRemovals} into this test's mirror, the listing read on the file's own date. */
const remove = (publicationId: number, date: string, ...entities: string[]) =>
  storeRemovals(svc, publicationId, date, entities, `${date}T12:00:00.000Z`);

const list = (
  source: SourceCode,
  sourceEntryId: string,
  primaryName: string,
  entityType: EntityType = 'organization',
): NormalizedDesignation => ({
  id: `${source}:${sourceEntryId}`,
  source,
  sourceEntryId,
  entityType,
  primaryName,
  payload: {
    addresses: [],
    aliases: [],
    datesOfBirth: [],
    features: [],
    identifiers: [{ type: 'Registration Number', value: `REG-${sourceEntryId}` }],
    nationalities: [],
  },
});

const byName = (
  query: string,
  options: { entityType?: EntityType; limit?: number; sources?: SourceCode[] } = {},
) =>
  svc.screenRemovedName({
    query,
    entityType: options.entityType ?? 'any',
    limit: options.limit ?? 25,
    sources: options.sources ?? [...SOURCE_CODES],
  });

const namesOf = async (...args: Parameters<typeof byName>) =>
  (await byName(...args)).matches.map(
    ({ matchType, primaryName }) => `${matchType}: ${primaryName}`,
  );

const byIdentifier = (
  value: string,
  type: Parameters<ScreeningService['screenRemovedIdentifier']>[0]['type'] = 'any',
  sources: SourceCode[] = [...SOURCE_CODES],
) => svc.screenRemovedIdentifier({ value, type, sources });

describe('screenRemovedName', () => {
  it('returns the removal with its date and the change file to check', async () => {
    await remove(632, '2025-03-21', TORNADO_CASH);
    expect(await byName('Tornado Cash')).toEqual({
      total: 1,
      matches: [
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
          changeFileUrl: `${ARCHIVE}/632`,
        },
      ],
    });
  });

  it.each([
    ['tornado cash', ['exact: TORNADO CASH']],
    ['Cash, Tornado', ['strong: TORNADO CASH']],
    ['Tornado', ['strong: TORNADO CASH']],
    ['Tornado Csh', []],
    ['Tornadocash', ['strong: TORNADO CASH']],
    ['Tornadocsh', []],
    ['Tornado Cash Classic', []],
    ['!!!', []],
    // One legal form in another spelling, as for a listed party.
    ['Polema JSC', ['strong: JOINT STOCK COMPANY POLEMA']],
    ['Polema LLC', []],
    ['Полема', ['exact: JOINT STOCK COMPANY POLEMA']],
  ])('matches %s as the strict pass matches a listed name', async (query, expected) => {
    await remove(
      632,
      '2025-03-21',
      TORNADO_CASH,
      removedEntity({
        id: '34001',
        name: 'JOINT STOCK COMPANY POLEMA',
        aliases: [{ name: 'Полема' }],
      }),
    );
    expect(await namesOf(query)).toEqual(expected);
  });

  it('names the alias that matched, and its type', async () => {
    await remove(
      40,
      '2024-01-10',
      removedEntity({
        id: '7',
        name: 'QUILLMARSH TRADING',
        aliases: [{ name: 'FENWICK SUPPLY', label: 'F.K.A.' }],
      }),
    );
    expect((await byName('Fenwick Supply')).matches).toMatchObject([
      { primaryName: 'QUILLMARSH TRADING', matchedName: 'FENWICK SUPPLY', matchedNameType: 'fka' },
    ]);
  });

  it('filters by list and by type, an entry of unknown type under every one', async () => {
    const sdn = [{ label: 'SDN List', date: '2020-01-01' }];
    const other = [{ label: 'Consolidated List', date: '2020-01-01' }];
    await remove(
      40,
      '2024-01-10',
      removedEntity({ id: '1', name: 'QUILL A', lists: sdn, type: 'Individual' }),
      removedEntity({ id: '2', name: 'QUILL B', lists: other, type: 'Vessel' }),
      removedEntity({ id: '3', name: 'QUILL C', lists: sdn, type: 'Submarine' }),
    );
    const ids = async (options: Parameters<typeof byName>[1]) =>
      (await byName('Quill', options)).matches.map(({ sourceEntryId }) => sourceEntryId);
    expect(await ids({})).toEqual(['1', '2', '3']);
    expect(await ids({ sources: [] })).toEqual(['1', '2', '3']);
    expect(await ids({ sources: ['ofac_sdn', 'eu'] })).toEqual(['1', '3']);
    expect(await ids({ sources: ['ofac_consolidated'] })).toEqual(['2']);
    expect(await ids({ sources: ['eu', 'un'] })).toEqual([]);
    expect(await ids({ entityType: 'person' })).toEqual(['1', '3']);
    expect(await ids({ entityType: 'vessel', sources: ['ofac_sdn'] })).toEqual(['3']);
  });

  it('orders exact before strong, then latest first, then by entry ID, and counts past the limit', async () => {
    await remove(
      40,
      '2024-01-10',
      removedEntity({ id: '900', name: 'QUILLMARSH' }),
      removedEntity({ id: '100', name: 'QUILLMARSH NORTH' }),
      removedEntity({ id: '20', name: 'QUILLMARSH SOUTH' }),
    );
    await remove(50, '2024-06-10', removedEntity({ id: '300', name: 'QUILLMARSH EAST' }));
    const ids = (matches: { sourceEntryId: string }[]) =>
      matches.map((match) => match.sourceEntryId);
    const all = await byName('Quillmarsh');
    expect(ids(all.matches)).toEqual(['900', '300', '20', '100']);
    const capped = await byName('Quillmarsh', { limit: 2 });
    expect(ids(capped.matches)).toEqual(['900', '300']);
    expect(capped.total).toBe(4);
  });

  it('makes an entry removed from both OFAC feeds one match, with the lists searched', async () => {
    await remove(
      40,
      '2024-01-10',
      removedEntity({
        id: '18715',
        name: 'QUILLMARSH BANK',
        lists: [
          { label: 'SDN List', date: '2022-04-06' },
          { label: 'Sectoral Sanctions Identifications List', date: '2014-09-12' },
        ],
        documents: [{ type: 'Registration Number', number: 'QB-1' }],
      }),
    );
    const both = {
      sourceEntryId: '18715',
      sources: ['ofac_sdn', 'ofac_consolidated'],
      designationDate: '2022-04-06',
    };
    expect(await byName('Quillmarsh Bank')).toMatchObject({ total: 1, matches: [both] });
    expect(await byIdentifier('QB-1')).toMatchObject([
      { ...both, matchedIdentifiers: [{ type: 'Registration Number', value: 'QB-1' }] },
    ]);
    expect((await svc.getRemoval('18715'))?.removal).toMatchObject(both);
    expect(await svc.removalCount()).toBe(1);
    expect(await byName('Quillmarsh Bank', { sources: ['ofac_consolidated'] })).toMatchObject({
      matches: [{ sources: ['ofac_consolidated'], designationDate: '2014-09-12' }],
    });
  });
});

describe('screenRemovedIdentifier', () => {
  beforeEach(async () => {
    await remove(
      632,
      '2025-03-21',
      TORNADO_CASH,
      removedEntity({
        id: '52327',
        name: 'QUILLMARSH TIDE',
        type: 'Vessel',
        documents: [{ type: 'Vessel Registration Identification', number: 'IMO 9313149' }],
        features: [{ type: 'Aircraft Manufacturer’s Serial Number (MSN)', value: '17311406' }],
      }),
      removedEntity({
        id: '7',
        name: 'MARSH, Quill',
        type: 'Individual',
        documents: [
          { type: 'Passport', number: 'QM-000001', country: 'Testland', valid: false },
          { type: 'Cedula No.', number: '9313149', country: 'Testland' },
        ],
        features: [{ type: 'SWIFT/BIC', value: 'QMRSTL2X' }],
      }),
    );
  });

  it('returns the removal with every identifier of its own that matched', async () => {
    expect(await byIdentifier(WALLET.toLowerCase())).toEqual([
      {
        sourceEntryId: '39796',
        sources: ['ofac_sdn'],
        entityType: 'organization',
        primaryName: 'TORNADO CASH',
        program: 'CYBER2, DPRK3',
        designationDate: '2022-11-08',
        removalDate: '2025-03-21',
        changeFileUrl: `${ARCHIVE}/632`,
        matchedIdentifiers: [{ type: 'Digital Currency Address - ETH', value: WALLET }],
      },
    ]);
    expect(await byIdentifier('qm 000001', 'passport')).toMatchObject([
      {
        matchedIdentifiers: [
          { type: 'Passport', value: 'QM-000001', country: 'Testland', validity: 'Not valid' },
        ],
      },
    ]);
  });

  it.each([
    ['IMO 9313149', 'any', ['52327']],
    ['9313149', 'any', ['7', '52327']],
    ['9313149', 'imo', ['52327']],
    ['9313149', 'national_id', ['7']],
    ['QMRSTL2XXXX', 'swift_bic', ['7']],
    ['17311406', 'any', ['52327']],
    ['tornado.cash', 'any', ['39796']],
    [WALLET, 'passport', []],
    [WALLET.slice(0, -1), 'any', []],
    ['--', 'any', []],
  ] as const)('looks %s up under %s as for a listed party', async (value, type, expected) => {
    expect((await byIdentifier(value, type)).map((match) => match.sourceEntryId)).toEqual(expected);
  });

  it('returns none when no OFAC list is selected', async () => {
    expect(await byIdentifier(WALLET, 'any', ['eu', 'uk'])).toEqual([]);
    expect(await byIdentifier(WALLET, 'any', ['ofac_consolidated'])).toEqual([]);
    expect(await byIdentifier(WALLET, 'any', ['eu', 'ofac_sdn'])).toHaveLength(1);
  });
});

describe('an entry ID that OFAC lists now', () => {
  const lookups = async () => ({
    name: (await byName('Quillmarsh')).total,
    identifier: (await byIdentifier('QM-1')).length,
    entry: await svc.getRemoval('7'),
    count: await svc.removalCount(),
  });
  const removal = removedEntity({
    id: '7',
    name: 'QUILLMARSH',
    documents: [{ type: 'Registration Number', number: 'QM-1' }],
  });
  const none = { name: 0, identifier: 0, entry: null, count: 0 };

  it.each<[OfacSource]>([['ofac_sdn'], ['ofac_consolidated']])(
    'never reads as removed while %s holds it, whichever was stored first',
    async (source) => {
      await remove(40, '2024-01-10', removal);
      expect(await lookups()).toMatchObject({ name: 1, identifier: 1, count: 1 });
      await svc.ingestDesignations([list(source, '7', 'QUILLMARSH')]);
      expect(await lookups()).toEqual(none);

      await svc.designations.store.applyBatch([], [`${source}:7`]);
      expect(await lookups()).toMatchObject({ name: 1, identifier: 1, count: 1 });

      await svc.ingestDesignations([list(source, '8', 'QUILLMARSH EIGHT')]);
      await remove(41, '2024-01-11', removedEntity({ id: '8', name: 'QUILLMARSH EIGHT' }));
      expect(await svc.getRemoval('8')).toBeNull();
      expect(await namesOf('Quillmarsh Eight')).toEqual([]);
    },
  );

  it('is not hidden by the same ID on another publisher’s list', async () => {
    await remove(40, '2024-01-10', removal);
    await svc.ingestDesignations([list('eu', '7', 'QUILLMARSH')]);
    expect(await lookups()).toMatchObject({ name: 1, identifier: 1, count: 1 });
  });
});

describe('getRemoval', () => {
  it('finds an entry by ID, spaces and case aside, and nothing for an unknown one', async () => {
    await remove(632, '2025-03-21', TORNADO_CASH, removedEntity({ id: 'FX-7', name: 'QUILL' }));
    expect(await svc.getRemoval(' 39796 ')).toMatchObject({
      removal: { primaryName: 'TORNADO CASH', removalDate: '2025-03-21' },
      sameName: [],
    });
    expect((await svc.getRemoval('fx-7'))?.removal.sourceEntryId).toBe('FX-7');
    expect(await svc.getRemoval('3979')).toBeNull();
    expect(await svc.getRemoval('')).toBeNull();
  });

  it('names a party listed again under a new ID, which stays a hit beside its removal', async () => {
    await remove(
      872,
      '2026-05-20',
      removedEntity({ id: '54707', name: 'MARSH, Quill Fenwick', type: 'Individual' }),
    );
    await svc.ingestDesignations([
      list('ofac_sdn', '57795', 'MARSH, Quill Fenwick', 'person'),
      list('ofac_consolidated', '57795', 'MARSH, Quill Fenwick', 'person'),
      // Not the same: another type, an alias only, more words, another publisher.
      list('ofac_sdn', '100', 'MARSH, Quill Fenwick', 'vessel'),
      {
        ...list('ofac_sdn', '101', 'SOMEONE ELSE', 'person'),
        payload: {
          ...list('ofac_sdn', '101', '').payload,
          aliases: [{ name: 'MARSH, Quill Fenwick', nameType: 'aka' }],
        },
      },
      list('ofac_sdn', '102', 'MARSH, Quill Fenwick Jr', 'person'),
      list('eu', '103', 'MARSH, Quill Fenwick', 'person'),
    ]);
    expect((await svc.getRemoval('54707'))?.sameName).toEqual([
      { source: 'ofac_sdn', sourceEntryId: '57795' },
      { source: 'ofac_consolidated', sourceEntryId: '57795' },
    ]);
    expect(await namesOf('Quill Fenwick Marsh')).toEqual(['strong: MARSH, Quill Fenwick']);
  });
});

describe('the lookups of listed parties', () => {
  it('answer the same before and after a matching removal is stored', async () => {
    await svc.ingestDesignations([
      list('ofac_sdn', '1', 'QUILLMARSH TRADING'),
      list('eu', '2', 'QUILMARSH HOLDINGS'),
    ]);
    const ctx = createMockContext();
    const screens = async () => ({
      strict: await svc.screenName(
        { query: 'Quillmarsh', entityType: 'any', limit: 25, matchMode: 'strict', sources: [] },
        ctx,
      ),
      onlyRemoved: await svc.screenName(
        { query: 'Tornado Cash', entityType: 'any', limit: 25, matchMode: 'strict', sources: [] },
        ctx,
      ),
      fuzzy: await svc.screenName(
        { query: 'Quillmarsh', entityType: 'any', limit: 25, matchMode: 'fuzzy', sources: [] },
        ctx,
      ),
      identifier: await svc.screenIdentifier({ value: 'REG-1', type: 'any', sources: [] }),
      counts: await svc.sourceCounts(),
    });
    const before = await screens();
    expect(before.strict.hits).toHaveLength(2);
    expect(before.strict.fuzzySources).not.toContain('ofac_sdn');
    await remove(
      632,
      '2025-03-21',
      TORNADO_CASH,
      removedEntity({
        id: '9',
        name: 'QUILLMARSH',
        documents: [{ type: 'Registration Number', number: 'REG-1' }],
      }),
    );
    expect((await byName('Quillmarsh')).total).toBe(1);
    expect(await screens()).toEqual(before);
  });
});

describe('the removal indexes', () => {
  /** Reopen the file as a server starting on it does. */
  async function reopen(): Promise<void> {
    await svc.close();
    svc = buildScreeningService();
    seeded.service = svc;
  }

  it('are written again from the stored entries when the rules of either index change', async () => {
    await remove(632, '2025-03-21', TORNADO_CASH);
    const handle = await svc.designations.raw();
    handle.exec(`
      UPDATE ofac_removal_identifier SET key = 'as an older rule keyed it';
      DELETE FROM ofac_removal_name;
      INSERT INTO ofac_removal_name (designation_id, name, normalized, name_type)
        VALUES ('ofac_sdn:39796', 'TORNADO CASH', 'folded otherwise', 'primary');
    `);
    await reopen();
    expect((await byName('Tornado Cash')).total).toBe(0);
    expect(await byIdentifier(WALLET)).toEqual([]);

    (await svc.designations.raw()).exec("UPDATE name_index_stamp SET stamp = 'v0:earlier'");
    await reopen();
    expect((await byName('Tornado Cash')).total).toBe(1);
    expect((await byName('folded otherwise')).total).toBe(0);
    expect(await byIdentifier(WALLET)).toEqual([]);

    (await svc.designations.raw()).exec(
      "UPDATE designation_identifier_stamp SET stamp = 'v0:earlier'",
    );
    await reopen();
    expect(await byIdentifier(WALLET)).toHaveLength(1);
    expect(await byIdentifier('tornado.cash')).toHaveLength(1);
  });

  it('are left alone by the rebuild a sanctions run ends with', async () => {
    await remove(632, '2025-03-21', TORNADO_CASH);
    await svc.rebuildSearchIndexes();
    expect((await byName('Tornado Cash')).total).toBe(1);
    expect(await byIdentifier(WALLET)).toHaveLength(1);
  });
});

describe('the seeded removal', () => {
  it('is found by name, wallet, and entry ID, and reads as loaded', async () => {
    const mirror = await seededService();
    try {
      const { service } = mirror;
      const sources = [...SOURCE_CODES];
      expect(
        await service.screenRemovedName({
          query: 'Delisted Mixer Protocol',
          entityType: 'any',
          limit: 5,
          sources,
        }),
      ).toMatchObject({ total: 1 });
      expect(
        await service.screenRemovedIdentifier({
          value: '0xfedcba9876543210fedcba9876543210fedcba98',
          type: 'digital_currency_address',
          sources,
        }),
      ).toHaveLength(1);
      expect(await service.getRemoval('FX-1101')).not.toBeNull();
      expect(await service.removalCoverage()).toMatchObject({
        status: 'loaded',
        behind: false,
        coversFrom: '2023-03-21',
        filesUnread: 0,
      });
    } finally {
      await mirror.cleanup();
      process.env.OFAC_CHANGES_URL = ARCHIVE;
    }
  });
});
