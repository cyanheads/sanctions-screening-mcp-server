/**
 * @fileoverview Opening a sanctions mirror written by the 0.2.0 release. Hosted
 * instances run on a populated mirror that deploys never re-initialize, so the
 * first open under new code is an upgrade in place. The file here is built the
 * way 0.2.0 built one — schema version 1, the store's own tables plus the `name`
 * index and nothing else, rows written through the store's generic upsert — and
 * then opened by the current service, which must serve every existing tool from
 * it unchanged. The upgraded file must stay readable by the release that wrote
 * it: after a rollback, that release's strict query sees the `name_fts` it
 * built, and the names it writes reach fuzzy blocking once the current service
 * opens the file again. The GLEIF mirror 0.3.0 wrote records no checkpoint and
 * no reporting exceptions: the current service must degrade on it — parent
 * status `unknown`, a refresh that asks for `mirror init` — never break. A GLEIF
 * mirror 0.3.0 or 0.4.0 wrote loses the status index no query reads on first
 * open, a fresh one never builds it, and the release that wrote it still opens it.
 * @module tests/integration/mirror-upgrade.test
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ErrorContract } from '@cyanheads/mcp-ts-core/errors';
import {
  type SchemaSpec,
  type SqliteHandle,
  type SqliteMirrorStoreSpec,
  sqliteMirrorStore,
} from '@cyanheads/mcp-ts-core/mirror';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { designationResource } from '@/mcp-server/resources/definitions/designation.resource.js';
import { entityResource } from '@/mcp-server/resources/definitions/entity.resource.js';
import type { SourcesPayload } from '@/mcp-server/tools/definitions/_shared.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import { listSourcesTool } from '@/mcp-server/tools/definitions/list-sources.tool.js';
import { resolveEntityTool } from '@/mcp-server/tools/definitions/resolve-entity.tool.js';
import { screenIdentifierTool } from '@/mcp-server/tools/definitions/screen-identifier.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import {
  FIXTURE_CHANGE_FILES,
  FIXTURE_DESIGNATIONS,
  FIXTURE_LEI_ENTITIES,
} from '@/services/screening/fixtures.js';
import { loadGleifGoldenCopies, refreshGleif } from '@/services/screening/gleif-sync.js';
import {
  ADDRESS_FTS_TABLE,
  ADDRESS_STAMP_TABLE,
  ADDRESS_TABLE,
  designationAuxSchemaIncomplete,
  designationStoreSpec,
  IDENTIFIER_TABLE,
  LEI_STATUS_INDEX,
  NAME_COMPACT_INDEX,
  OFAC_REMOVAL_NAME_COMPACT_INDEX,
  REFERENCE_NUMBER_INDEX,
  SOURCE_HARVEST_TABLE,
  UN_REFERENCE_NUMBER_INDEX,
} from '@/services/screening/schema.js';
import {
  buildScreeningService,
  getScreeningService,
  initScreeningService,
  resetScreeningService,
} from '@/services/screening/screening-service.js';
import { buildFtsMatch, doubleMetaphone, fold } from '@/services/screening/text-matching.js';
import type { NormalizedDesignation } from '@/services/screening/types.js';
import {
  type GleifStandIn,
  leiFile,
  repexFile,
  rrFile,
  startGleifStandIn,
} from '../services/_gleif-publication.js';
import { lookupDesignations, serveLookupCorpus } from '../services/_lookup-corpus.js';

/** The designation store spec as 0.2.0 declared it: no `version`, no migrations. */
const V1_SPEC: Omit<SchemaSpec, 'path'> = {
  table: 'designation',
  primaryKey: 'id',
  columns: {
    id: 'TEXT',
    source: 'TEXT',
    source_entry_id: 'TEXT',
    entity_type: 'TEXT',
    primary_name: 'TEXT',
    normalized_name: 'TEXT',
    program: 'TEXT',
    legal_basis: 'TEXT',
    designation_date: 'TEXT',
    payload: 'TEXT',
  },
  fts: ['normalized_name'],
  indexes: [{ columns: ['source'] }, { columns: ['source', 'source_entry_id'] }],
};

/** 0.2.0's auxiliary DDL: the per-alias `name` index and its FTS, nothing more. */
const V1_AUX_DDL = `
  CREATE TABLE IF NOT EXISTS name (
    designation_id TEXT NOT NULL,
    name           TEXT NOT NULL,
    normalized     TEXT NOT NULL,
    phonetic       TEXT NOT NULL,
    name_type      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_name_designation ON name(designation_id);
  CREATE INDEX IF NOT EXISTS idx_name_phonetic ON name(phonetic);
  CREATE INDEX IF NOT EXISTS idx_name_normalized ON name(normalized);
  CREATE VIRTUAL TABLE IF NOT EXISTS name_fts
    USING fts5(normalized, content='name', content_rowid='rowid',
               tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER IF NOT EXISTS name_ai AFTER INSERT ON name BEGIN
    INSERT INTO name_fts(rowid, normalized) VALUES (new.rowid, new.normalized);
  END;
  CREATE TRIGGER IF NOT EXISTS name_ad AFTER DELETE ON name BEGIN
    INSERT INTO name_fts(name_fts, rowid, normalized) VALUES ('delete', old.rowid, old.normalized);
  END;
`;

/** Write a populated, ready 0.2.0-shaped sanctions mirror at `path`. */
async function writeV1Mirror(path: string, designations: NormalizedDesignation[]): Promise<void> {
  const store = sqliteMirrorStore({ path, ...V1_SPEC });
  await store.applyBatch(
    designations.map((d) => ({
      id: d.id,
      source: d.source,
      source_entry_id: d.sourceEntryId,
      entity_type: d.entityType,
      primary_name: d.primaryName,
      normalized_name: fold(d.primaryName),
      program: d.program ?? null,
      legal_basis: d.legalBasis ?? null,
      designation_date: d.designationDate ?? null,
      payload: JSON.stringify(d.payload),
    })),
    [],
  );
  const handle = await store.raw();
  handle.exec(V1_AUX_DDL);
  writeReleasedNames(handle, designations);
  await store.writeState({
    status: 'complete',
    completedAt: '2026-09-24T04:00:00.000Z',
    total: designations.length,
  });
  await store.close();
}

/** Index designations' names the way every release before the current one writes them. */
function writeReleasedNames(handle: SqliteHandle, designations: NormalizedDesignation[]): void {
  const insertName = handle.prepare(
    'INSERT INTO name (designation_id, name, normalized, phonetic, name_type) VALUES (?, ?, ?, ?, ?)',
  );
  handle.transaction(() => {
    for (const d of designations) {
      for (const rec of [{ name: d.primaryName, nameType: 'primary' }, ...d.payload.aliases]) {
        const normalized = fold(rec.name);
        if (normalized) {
          insertName.run(d.id, rec.name, normalized, doubleMetaphone(normalized), rec.nameType);
        }
      }
    }
  });
}

/**
 * The strict query every release before the current one runs: each query token
 * in any column `name_fts` holds. The matched names, as `id · name`, sorted.
 */
function releasedStrictHits(handle: SqliteHandle, query: string): string[] {
  return handle
    .prepare<{ id: string; name: string }>(
      'SELECT n.designation_id AS id, n.name FROM name_fts f JOIN name n ON n.rowid = f.rowid WHERE name_fts MATCH ?',
    )
    .all(buildFtsMatch(query))
    .map((row) => `${row.id} · ${row.name}`)
    .sort();
}

const ctxFor = <const E extends readonly ErrorContract[] | undefined>(errors: E) =>
  createMockContext({ errors });

let dir: string;
let path: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sanctions-upgrade-'));
  path = join(dir, 'sanctions.db');
  await writeV1Mirror(path, [...FIXTURE_DESIGNATIONS, ...lookupDesignations()]);
  process.env.SANCTIONS_MIRROR_PATH = path;
  resetServerConfig();
  resetScreeningService();
  initScreeningService();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await getScreeningService().close();
  resetScreeningService();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.SANCTIONS_MIRROR_PATH;
  resetServerConfig();
});

describe('a 0.2.0 mirror opened by the current service', () => {
  it('rebuilds fuzzy-only comparison terms from published names without widening released strict FTS', async () => {
    const published: NormalizedDesignation = {
      id: 'eu:UPGRADE-ROMAN',
      source: 'eu',
      sourceEntryId: 'UPGRADE-ROMAN',
      entityType: 'organization',
      primaryName: 'Роснефть',
      payload: { aliases: [], identifiers: [], addresses: [], datesOfBirth: [], nationalities: [] },
    };
    await switchToV1Mirror(join(dir, 'romanized.db'), [published]);
    const result = await runToolContract(screenNameTool, { name: 'Rpsneft', matchMode: 'fuzzy' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      hits: [{ matchedName: 'Роснефть', matchType: 'approximate' }],
    });
    const handle = await getScreeningService().designations.raw();
    expect(releasedStrictHits(handle, 'Rosneft')).toEqual([]);
    expect(
      handle.prepare<{ stamp: string }>('SELECT stamp FROM name_index_stamp').get()?.stamp,
    ).toMatch(/^v3:/);
    expect(handle.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM name').get()?.n).toBe(1);
  });
  it('serves existing name-hit fields and corroborating details from a 0.2.0 mirror', async () => {
    const result = await screenNameTool.handler(
      screenNameTool.input.parse({ name: 'Ivan Testovich Volkov' }),
      ctxFor(screenNameTool.errors),
    );
    expect(result.hits[0]).toEqual({
      source: 'ofac_sdn',
      sourceLabel: 'OFAC Specially Designated Nationals (SDN) List',
      sourceEntryId: 'FX-1001',
      sources: ['ofac_sdn'],
      entityType: 'person',
      primaryName: 'Ivan Testovich Volkov',
      matchedName: 'Ivan Testovich Volkov',
      matchedNameType: 'primary',
      matchType: 'exact',
      program: 'TEST-PROGRAM',
      designationDate: '2021-03-15',
      birthDates: [{ date: '1970-01-01' }],
      nationalities: ['Testland'],
      addressCountries: ['Testland'],
    });
  });

  it('serves sanctions_get_designation and the designation resource by exact entry ID', async () => {
    const tool = await getDesignationTool.handler(
      getDesignationTool.input.parse({ source: 'uk', entryId: 'RUS0251' }),
      ctxFor(getDesignationTool.errors),
    );
    expect(tool).toMatchObject({
      source: 'uk',
      sourceEntryId: 'RUS0251',
      primaryName: 'Vladimir Vladimirovich PUTIN',
    });
    const params = designationResource.params?.parse({ source: 'ofac_sdn', entryId: 'FX-1001' });
    if (!params) throw new Error('the designation resource declares no params schema');
    const resource = (await designationResource.handler(
      params,
      ctxFor(designationResource.errors),
    )) as Record<string, unknown>;
    expect(resource).toMatchObject({
      sourceEntryId: 'FX-1001',
      primaryName: 'Ivan Testovich Volkov',
    });
  });

  it('reports the stored per-source counts and the as-of of the 0.2.0 sync', async () => {
    const result = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      createMockContext(),
    );
    expect(result.sanctionsAsOf).toBe('2026-09-24T04:00:00.000Z');
    expect(Object.fromEntries(result.sources.map((s) => [s.code, s.recordCount]))).toMatchObject({
      ofac_sdn: 6,
      ofac_consolidated: 2,
      eu: 5,
      uk: 7,
      un: 7,
    });
  });
});

/** The v2 schema facts a migration must leave behind, read off a raw handle. */
function schemaFacts(handle: SqliteHandle) {
  const columns = (name: string) =>
    handle
      .prepare<{ n: number }>(
        "SELECT COUNT(*) AS n FROM pragma_table_info('designation') WHERE name = ?",
      )
      .get(name)?.n ?? 0;
  return {
    version: handle.prepare<{ v: number }>('SELECT MAX(version) AS v FROM schema_version').get()?.v,
    referenceColumns: columns('reference_number'),
    unReferenceColumns: columns('un_reference_number'),
    // Both lookup indexes: the pattern matches `un_reference_number` too.
    referenceIndexes: handle
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'designation' AND sql LIKE '%reference_number%'",
      )
      .all()
      .map((row) => row.name)
      .sort(),
  };
}

/** What every current open of a designation store reports, however it was created. */
const CURRENT_SCHEMA = {
  version: 3,
  referenceColumns: 1,
  unReferenceColumns: 1,
  referenceIndexes: [REFERENCE_NUMBER_INDEX, UN_REFERENCE_NUMBER_INDEX],
};

async function screenIdentifier(value: string, type = 'any') {
  const result = await runToolContract(screenIdentifierTool, { value, type } as never);
  expect(result.isError).toBeFalsy();
  return (
    result.structuredContent as { hits: { source: string; sourceEntryId: string }[] }
  ).hits.map((hit) => `${hit.source}:${hit.sourceEntryId}`);
}

/** A designation whose lists also publish a Han name, reached only past its leading characters. */
const LIMBACH: NormalizedDesignation = {
  id: 'eu:171379',
  source: 'eu',
  sourceEntryId: '171379',
  entityType: 'organization',
  primaryName: 'Xiamen Limbach Aviation Engine Co., Ltd',
  payload: {
    aliases: [{ name: '厦门林巴贺航空发动机股份有限公司', nameType: 'aka' }],
    identifiers: [],
    addresses: [],
    datesOfBirth: [],
    nationalities: [],
  },
};

/** Point a fresh, unopened service at a 0.2.0 mirror of `designations` written at `mirrorPath`. */
async function switchToV1Mirror(
  mirrorPath: string,
  designations: NormalizedDesignation[],
): Promise<void> {
  await getScreeningService().close();
  resetScreeningService();
  await writeV1Mirror(mirrorPath, designations);
  process.env.SANCTIONS_MIRROR_PATH = mirrorPath;
  resetServerConfig();
  initScreeningService();
}

describe('the upgrade itself', () => {
  it('migrates the file to schema version 3 with both reference columns and their indexes', async () => {
    const handle = await getScreeningService().designations.raw();
    expect(schemaFacts(handle)).toEqual(CURRENT_SCHEMA);
    // Every row the release wrote is still there, with no reference yet.
    expect(
      handle
        .prepare<{ n: number; refs: number; unRefs: number }>(
          'SELECT COUNT(*) AS n, COUNT(reference_number) AS refs, COUNT(un_reference_number) AS unRefs FROM designation',
        )
        .get(),
    ).toEqual({ n: 27, refs: 0, unRefs: 0 });
  });

  it('serves sanctions_screen_identifier from the stored payloads on first open', async () => {
    // No sync has run: the identifier index exists only because the first open built it.
    expect(await screenIdentifier('IMO 7406784')).toEqual(['ofac_sdn:4243']);
    expect(await screenIdentifier('l191609', 'passport')).toEqual([
      'ofac_sdn:7203',
      'eu:927',
      'uk:AQD0239',
    ]);
    expect(await screenIdentifier('X1234567')).toEqual(['ofac_sdn:FX-1001']);
    const handle = await getScreeningService().designations.raw();
    const rows = (): number =>
      handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${IDENTIFIER_TABLE}`).get()?.n ?? 0;
    const built = rows();
    expect(built).toBeGreaterThan(0);

    // A second process opening the upgraded file finds the index built and keeps it.
    const second = buildScreeningService();
    try {
      await second.sourceCounts();
      expect(rows()).toBe(built);
    } finally {
      await second.close();
    }
  });

  it('rebuilds the identifier index on open when a 0.2.0 run wrote designations after it was built', async () => {
    expect(await screenIdentifier('X1234567')).toEqual(['ofac_sdn:FX-1001']);
    await getScreeningService().close();
    resetScreeningService();

    // Rolled back to 0.2.0, which syncs: rows land through the generic upsert and
    // the run is recorded in the sync state, but 0.2.0 knows no identifier index.
    const rolledBack = sqliteMirrorStore({ path, ...V1_SPEC });
    await rolledBack.applyBatch(
      [
        {
          id: 'un:RB-1',
          source: 'un',
          source_entry_id: 'RB-1',
          entity_type: 'person',
          primary_name: 'Rowan Birch',
          normalized_name: fold('Rowan Birch'),
          program: null,
          legal_basis: null,
          designation_date: null,
          payload: JSON.stringify({
            aliases: [],
            identifiers: [{ type: 'Passport', value: 'RB900100' }],
            addresses: [],
            datesOfBirth: [],
            nationalities: [],
          }),
        },
      ],
      [],
    );
    await rolledBack.writeState({
      status: 'complete',
      startedAt: '2026-09-26T04:00:00.000Z',
      completedAt: '2026-09-26T04:00:09.000Z',
      total: 28,
    });
    await rolledBack.close();

    // Upgraded again: the first open finds an index built before that run.
    initScreeningService();
    expect(await screenIdentifier('rb900100', 'passport')).toEqual(['un:RB-1']);
    expect(await screenIdentifier('X1234567')).toEqual(['ofac_sdn:FX-1001']);
  });

  it('rebuilds the name index in the current shape on first open, before a fuzzy screen reads it', async () => {
    const designations = [...FIXTURE_DESIGNATIONS, LIMBACH];
    await switchToV1Mirror(join(dir, 'han.db'), designations);

    // The first call after the upgrade is a fuzzy screen.
    const result = await runToolContract(screenNameTool, {
      name: '林巴贺航空发动机股份有限公司',
      matchMode: 'fuzzy',
    } as never);
    expect(result.isError).toBeFalsy();
    expect(
      (result.structuredContent as { hits: { source: string; sourceEntryId: string }[] }).hits[0],
    ).toMatchObject({ source: 'eu', sourceEntryId: '171379' });

    const handle = await getScreeningService().designations.raw();
    const columns = (table: string) =>
      handle
        .prepare<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
        .all()
        .map((column) => column.name);
    // `name_fts` keeps the shape every release reads; fuzzy blocking has its own index.
    expect(columns('name_fts')).toEqual(['normalized']);
    expect(columns('name_blocking_fts')).toEqual(['normalized', 'suffix_terms', 'phonetic']);
    expect(columns('name')).toContain('suffix_terms');
    // Rebuilt from `designation`: every name 0.2.0 indexed, each with its terms.
    const nameRows = (where = '') =>
      handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM name ${where}`).get()?.n;
    expect(nameRows()).toBe(
      designations.reduce(
        (n, d) => n + [d.primaryName, ...d.payload.aliases.map((a) => a.name)].filter(fold).length,
        0,
      ),
    );
    expect(
      handle
        .prepare<{ terms: string }>(
          "SELECT suffix_terms AS terms FROM name WHERE designation_id = 'eu:171379' AND suffix_terms != ''",
        )
        .get()?.terms,
    ).toContain('林巴贺航空发动机股份有限公司');

    // A second process opening the upgraded file keeps the index it finds there.
    handle.prepare("DELETE FROM name WHERE designation_id = 'ofac_sdn:FX-1001'").run();
    const second = buildScreeningService();
    try {
      await second.sourceCounts();
    } finally {
      await second.close();
    }
    expect(nameRows("WHERE designation_id = 'ofac_sdn:FX-1001'")).toBe(0);
  });

  it('gives a release before this one the strict hits on the upgraded file it gets on its own', async () => {
    const hanPath = join(dir, 'han.db');
    await switchToV1Mirror(hanPath, [...FIXTURE_DESIGNATIONS, LIMBACH]);
    // A word's phonetic key, a Han name's tail, a common short token, and names as listed.
    const queries = [
      'k0rn ptrf',
      '巴贺航空发动机股份有限公司',
      'al',
      'Catherine Pyotrov',
      'Xiamen Limbach',
      'Volkov Ivan',
    ];
    const released = sqliteMirrorStore({ path: hanPath, ...V1_SPEC });
    const releasedHandle = await released.raw();
    const before = Object.fromEntries(
      queries.map((q) => [q, releasedStrictHits(releasedHandle, q)]),
    );
    await released.close();

    await getScreeningService().sourceCounts(); // the first open upgrades the file
    const upgraded = await getScreeningService().designations.raw();
    expect(Object.fromEntries(queries.map((q) => [q, releasedStrictHits(upgraded, q)]))).toEqual(
      before,
    );
    expect(before['k0rn ptrf']).toEqual([]);
    expect(before.巴贺航空发动机股份有限公司).toEqual([]);
    expect(before['Catherine Pyotrov']).toContain('un:FX-7007 · Catherine Pyotrov');
  });

  it('makes the names a release before this one wrote reachable by fuzzy blocking at the next open', async () => {
    await getScreeningService().sourceCounts(); // upgraded
    await getScreeningService().close();
    resetScreeningService();

    // Rolled back: the earlier release writes a designation and its names, which
    // carry no suffix terms, and records its run.
    const catic: NormalizedDesignation = {
      id: 'un:RB-2',
      source: 'un',
      sourceEntryId: 'RB-2',
      entityType: 'organization',
      primaryName: 'China National Aero-Technology Import and Export Corporation',
      payload: {
        aliases: [{ name: '中航技进出口有限责任公司', nameType: 'aka' }],
        identifiers: [],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
      },
    };
    const rolledBack = sqliteMirrorStore({ path, ...V1_SPEC });
    await rolledBack.applyBatch(
      [
        {
          id: catic.id,
          source: catic.source,
          source_entry_id: catic.sourceEntryId,
          entity_type: catic.entityType,
          primary_name: catic.primaryName,
          normalized_name: fold(catic.primaryName),
          program: null,
          legal_basis: null,
          designation_date: null,
          payload: JSON.stringify(catic.payload),
        },
      ],
      [],
    );
    writeReleasedNames(await rolledBack.raw(), [catic]);
    await rolledBack.writeState({
      status: 'complete',
      startedAt: '2026-09-26T04:00:00.000Z',
      completedAt: '2026-09-26T04:00:09.000Z',
      total: 28,
    });
    await rolledBack.close();

    // Upgraded again: the Han name is reached past its leading characters.
    initScreeningService();
    const result = await runToolContract(screenNameTool, {
      name: '技进出口有限责任公司',
      matchMode: 'fuzzy',
    } as never);
    expect(result.isError).toBeFalsy();
    expect(
      (result.structuredContent as { hits: { source: string; sourceEntryId: string }[] }).hits[0],
    ).toMatchObject({ source: 'un', sourceEntryId: 'RB-2' });
  });

  it('gains reference numbers after one sanctions refresh, and resolves them', async () => {
    const lookup = (source: 'un' | 'uk', entryId: string) =>
      getDesignationTool.handler(
        getDesignationTool.input.parse({ source, entryId }),
        ctxFor(getDesignationTool.errors),
      );
    // Before the refresh the column is empty: an entry ID resolves, a reference does not.
    await expect(lookup('un', '113458')).resolves.not.toHaveProperty('referenceNumber');
    await expect(lookup('un', 'QDe.004')).rejects.toMatchObject({
      data: { reason: 'designation_not_found' },
    });

    serveLookupCorpus();
    await getScreeningService().syncSanctions('refresh', new AbortController().signal);

    await expect(lookup('un', 'qde.004')).resolves.toMatchObject({
      sourceEntryId: '113458',
      referenceNumber: 'QDe.004',
    });
    await expect(lookup('uk', 'rus0251')).resolves.toMatchObject({ referenceNumber: '14196' });
    const screened = await screenNameTool.handler(
      screenNameTool.input.parse({ name: 'AL-QAIDA', sources: ['un'] }),
      ctxFor(screenNameTool.errors),
    );
    expect(screened.hits[0]).toMatchObject({ sourceEntryId: '113458', referenceNumber: 'QDe.004' });
    // The refresh rebuilt the identifier index from what the lists now publish.
    expect(await screenIdentifier('X1234567')).toEqual([]);
    expect(await screenIdentifier('IMO 7406784')).toEqual(['ofac_sdn:4243']);
  });
});

describe('a mirror created by the current service', () => {
  it('gets both reference columns and their indexes exactly once, however often it is reopened', async () => {
    const freshPath = join(dir, 'fresh.db');
    process.env.SANCTIONS_MIRROR_PATH = freshPath;
    resetServerConfig();
    for (let open = 0; open < 3; open++) {
      const service = buildScreeningService();
      try {
        await service.sourceCounts();
        expect(schemaFacts(await service.designations.raw())).toEqual(CURRENT_SCHEMA);
      } finally {
        await service.close();
      }
    }
  });
});

/** The designation store spec as 0.6.1 declared it: v2 adds `reference_number` and its index. */
const V2_SPEC: Omit<SqliteMirrorStoreSpec, 'path'> = {
  ...V1_SPEC,
  columns: { ...V1_SPEC.columns, reference_number: 'TEXT' },
  version: 2,
  migrations: [
    {
      version: 2,
      up(handle) {
        const hasColumn = handle
          .prepare<{ n: number }>(
            "SELECT COUNT(*) AS n FROM pragma_table_info('designation') WHERE name = 'reference_number'",
          )
          .get()?.n;
        if (!hasColumn) handle.exec('ALTER TABLE designation ADD COLUMN reference_number TEXT');
        handle.exec(
          `CREATE INDEX IF NOT EXISTS ${REFERENCE_NUMBER_INDEX} ON designation(source, reference_number COLLATE NOCASE)`,
        );
      },
    },
  ],
};

/**
 * Bring the 0.2.0 file `beforeEach` wrote to what 0.6.1 leaves after a refresh:
 * opened under 0.6.1's spec (schema version 2) and its reference numbers stored.
 * Returns the stored rows, for the current open to keep.
 */
async function upgradeToV2(designations: NormalizedDesignation[]) {
  await getScreeningService().close();
  resetScreeningService();
  const store = sqliteMirrorStore({ path, ...V2_SPEC });
  const handle = await store.raw();
  const setReference = handle.prepare('UPDATE designation SET reference_number = ? WHERE id = ?');
  handle.transaction(() => {
    for (const d of designations) {
      if (d.referenceNumber) setReference.run(d.referenceNumber, d.id);
    }
  });
  const facts = schemaFacts(handle);
  const rows = storedReferences(handle);
  await store.close();
  initScreeningService();
  return { facts, rows };
}

function storedReferences(handle: SqliteHandle) {
  return handle
    .prepare<{ id: string; reference_number: string | null }>(
      'SELECT id, reference_number FROM designation ORDER BY id',
    )
    .all();
}

/** The UK and EU records the UN references and UK measures are read from, as published. */
const UN_LINK_DOCUMENTS = {
  uk: `<?xml version="1.0" encoding="utf-8"?>
<Designations>
  <Designation><UniqueID>AFG0001</UniqueID><OFSIGroupID>12703</OFSIGroupID><UNReferenceNumber>TAe.010</UNReferenceNumber><IndividualEntityShip>Entity</IndividualEntityShip>
    <Names><Name><Name6>HAJI KHAIRULLAH HAJI SATTAR MONEY EXCHANGE</Name6><NameType>Primary Name</NameType></Name></Names>
    <DesignationSource>UN</DesignationSource><SanctionsImposed>Asset freeze</SanctionsImposed></Designation>
  <Designation><UniqueID>SYR0200</UniqueID><OFSIGroupID>13410</OFSIGroupID><UNReferenceNumber>N/A</UNReferenceNumber><IndividualEntityShip>Individual</IndividualEntityShip>
    <Names><Name><Name6>Sa'ad</Name6><NameType>Primary name</NameType></Name></Names>
    <DesignationSource>UK</DesignationSource><SanctionsImposed>Asset freeze|Travel Ban|Director Disqualification Sanction</SanctionsImposed></Designation>
</Designations>`,
  eu: `<?xml version="1.0" encoding="UTF-8"?>
<export>
  <sanctionEntity designationDetails="" unitedNationId="LYi.28" euReferenceNumber="EU.4801.12" logicalId="118593"><subjectType code="person"/><nameAlias wholeName="Salah Badi" strong="true"/></sanctionEntity>
  <sanctionEntity designationDetails="" unitedNationId="" euReferenceNumber="EU.27.28" logicalId="13"><subjectType code="person"/><nameAlias wholeName="Saddam Hussein Al-Tikriti" strong="true"/></sanctionEntity>
</export>`,
};

describe('a 0.6.1 mirror (schema version 2) opened by the current service', () => {
  const designations = () => [...FIXTURE_DESIGNATIONS, ...lookupDesignations()];

  it('migrates to schema version 3, keeping every designation and its reference number, with no UN reference', async () => {
    const before = await upgradeToV2(designations());
    expect(before.facts).toEqual({
      version: 2,
      referenceColumns: 1,
      unReferenceColumns: 0,
      referenceIndexes: [REFERENCE_NUMBER_INDEX],
    });
    expect(before.rows).toHaveLength(27);
    expect(before.rows.filter((row) => row.reference_number).length).toBeGreaterThan(0);

    const handle = await getScreeningService().designations.raw();
    expect(schemaFacts(handle)).toEqual(CURRENT_SCHEMA);
    expect(storedReferences(handle)).toEqual(before.rows);
    expect(
      handle
        .prepare<{ n: number }>('SELECT COUNT(un_reference_number) AS n FROM designation')
        .get(),
    ).toEqual({ n: 0 });
  });

  it('looks a UN reference up case-insensitively through its index', async () => {
    await upgradeToV2(designations());
    const handle = await getScreeningService().designations.raw();
    const plan = handle
      .prepare<{ detail: string }>(
        'EXPLAIN QUERY PLAN SELECT id FROM designation WHERE source = ? AND un_reference_number = ? COLLATE NOCASE',
      )
      .all('uk', 'tae.010')
      .map((row) => row.detail)
      .join('\n');
    expect(plan).toContain(`USING INDEX ${UN_REFERENCE_NUMBER_INDEX}`);
  });

  it('reads NULL until a sanctions refresh, then the UN references and UK features the lists publish, none of them indexed as a name or identifier', async () => {
    await upgradeToV2(designations());
    const service = getScreeningService();
    const handle = await service.designations.raw();
    const stored = (id: string) => {
      const row = handle
        .prepare<{ un: string | null; payload: string }>(
          'SELECT un_reference_number AS un, payload FROM designation WHERE id = ?',
        )
        .get(id);
      return row && { un: row.un, features: JSON.parse(row.payload).features };
    };
    expect(stored('uk:RUS0251')).toEqual({ un: null, features: [] });

    serveLookupCorpus(UN_LINK_DOCUMENTS);
    await service.syncSanctions('refresh', new AbortController().signal);

    expect(stored('uk:AFG0001')).toEqual({
      un: 'TAe.010',
      features: [
        { type: 'DesignationSource', value: 'UN' },
        { type: 'SanctionsImposed', value: 'Asset freeze' },
      ],
    });
    expect(stored('uk:SYR0200')?.un).toBeNull();
    expect(stored('eu:118593')).toEqual({ un: 'LYi.28', features: [] });
    expect(stored('eu:13')?.un).toBeNull();

    const published = ['TAe.010', 'LYi.28', 'UN', 'UK', 'Asset freeze', 'Travel Ban'];
    const indexed = [
      ...handle.prepare<{ v: string }>('SELECT name AS v FROM name').all(),
      ...handle.prepare<{ v: string }>(`SELECT value AS v FROM ${IDENTIFIER_TABLE}`).all(),
    ].map((row) => row.v);
    expect(indexed.length).toBeGreaterThan(0);
    for (const value of published) expect(indexed, value).not.toContain(value);
  });

  it('reports neither date for any list and a valid sources output until a refresh records each harvest (#88)', async () => {
    await upgradeToV2(designations());
    const service = getScreeningService();
    const before = await runToolContract(listSourcesTool, {});
    expect(before.isError).toBeFalsy();
    const handle = await service.designations.raw();
    const recorded = () =>
      handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${SOURCE_HARVEST_TABLE}`).get()?.n;
    expect(recorded()).toBe(0);

    const stored = before.structuredContent as SourcesPayload;
    expect(stored).not.toHaveProperty('lastRefresh');
    expect(stored.sanctionsAsOf).toBe('2026-09-24T04:00:00.000Z');
    for (const row of stored.sources) {
      expect(row, row.code).not.toHaveProperty('lastHarvestedAt');
      expect(row, row.code).not.toHaveProperty('publishedAt');
    }
    const text = (before.content ?? []).map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).toContain('**Per-list harvest:** not recorded yet for any list — ');

    serveLookupCorpus();
    await service.syncSanctions('refresh', new AbortController().signal);
    const { startedAt } = await service.designations.store.readState();
    const after = await runToolContract(listSourcesTool, {});
    expect(after.isError).toBeFalsy();
    const refreshed = after.structuredContent as SourcesPayload;
    expect(recorded()).toBe(18);
    expect(refreshed).not.toHaveProperty('lastRefresh');
    for (const row of refreshed.sources.filter((source) => source.code !== 'gleif')) {
      expect(row.lastHarvestedAt! >= startedAt!, row.code).toBe(true);
    }
  });
});

describe('a 0.7.0 mirror opened by the current service', () => {
  it('keeps the name index of the run that wrote it, rebuilds the identifier index under the current rules, and reads that run as it ended', async () => {
    serveLookupCorpus();
    await getScreeningService().syncSanctions('refresh', new AbortController().signal);
    await getScreeningService().close();
    resetScreeningService();

    // 0.7.0 stamps both indexes after the run's final state, with its start and completion.
    const store = sqliteMirrorStore({ path, ...designationStoreSpec });
    const { startedAt, completedAt } = await store.readState();
    expect(startedAt).toBeDefined();
    const handle = await store.raw();
    handle.prepare('UPDATE name_index_stamp SET stamp = ?').run(`v3:${startedAt}|${completedAt}`);
    handle
      .prepare('UPDATE designation_identifier_stamp SET stamp = ?')
      .run(`v1:${startedAt}|${completedAt}`);
    // Marks only a rebuild erases.
    handle.prepare("DELETE FROM name WHERE designation_id = 'ofac_sdn:7203'").run();
    handle.prepare(`DELETE FROM ${IDENTIFIER_TABLE} WHERE designation_id = 'ofac_sdn:4243'`).run();
    await store.close();

    initScreeningService();
    const result = await runToolContract(listSourcesTool, {});
    expect(result.isError).toBeFalsy();
    const payload = result.structuredContent as SourcesPayload;
    expect(payload).not.toHaveProperty('lastRefresh');
    expect(payload.sanctionsAsOf).toBe(completedAt);

    const upgraded = await getScreeningService().designations.raw();
    const count = (sql: string) => upgraded.prepare<{ n: number }>(sql).get()?.n;
    expect(count("SELECT COUNT(*) AS n FROM name WHERE designation_id = 'ofac_sdn:7203'")).toBe(0);
    expect(
      count(`SELECT COUNT(*) AS n FROM ${IDENTIFIER_TABLE} WHERE designation_id = 'ofac_sdn:4243'`),
    ).toBe(1);
    expect(
      upgraded.prepare<{ stamp: string }>('SELECT stamp FROM designation_identifier_stamp').get(),
    ).toEqual({ stamp: `v4:${startedAt}` });
  });
});

/** The identifier index and its stamp as 0.8.0 creates them. */
const V080_IDENTIFIER_DDL = `
  CREATE TABLE IF NOT EXISTS designation_identifier (
    designation_id TEXT NOT NULL,
    category       TEXT NOT NULL,
    key            TEXT NOT NULL,
    type           TEXT NOT NULL,
    value          TEXT NOT NULL,
    country        TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_identifier_key ON designation_identifier(key, category);
  CREATE INDEX IF NOT EXISTS idx_identifier_designation ON designation_identifier(designation_id);
  CREATE INDEX IF NOT EXISTS idx_identifier_category ON designation_identifier(category, designation_id);
  CREATE TABLE IF NOT EXISTS designation_identifier_stamp (
    id    INTEGER PRIMARY KEY CHECK (id = 1),
    stamp TEXT NOT NULL
  );
`;

/** A vessel whose payload marks one of its two identifiers. */
const MARKED_VESSEL: NormalizedDesignation = {
  id: 'ofac_sdn:MARKED-1',
  source: 'ofac_sdn',
  sourceEntryId: 'MARKED-1',
  entityType: 'vessel',
  primaryName: 'Marked Voyager',
  payload: {
    aliases: [],
    identifiers: [
      {
        type: 'Vessel Registration Identification',
        value: 'IMO 9900112',
        validity: 'Fraudulent',
      },
      { type: 'MMSI', value: '990011200' },
    ],
    addresses: [],
    datesOfBirth: [],
    nationalities: [],
  },
};

describe('a 0.8.0 mirror opened by the current service', () => {
  /**
   * What 0.8.0's open leaves of the identifier index when its stamp is not one
   * it wrote: its own DDL over whatever table is there, every row deleted, and
   * one six-column row per stored identifier, stamped `v1:`.
   */
  function openAsV080(handle: SqliteHandle): void {
    handle.exec(V080_IDENTIFIER_DDL);
    handle.exec('DELETE FROM designation_identifier');
    const insert = handle.prepare(
      'INSERT INTO designation_identifier (designation_id, category, key, type, value, country) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const rows = handle
      .prepare<{ id: string; payload: string }>('SELECT id, payload FROM designation')
      .all();
    for (const { id, payload } of rows) {
      for (const { type, value, country } of (
        JSON.parse(payload) as NormalizedDesignation['payload']
      ).identifiers) {
        const key = value
          .normalize('NFKC')
          .toUpperCase()
          .replace(/[\s\-./]/gu, '');
        const imo = /^IMO[0-9]{7}$/u.test(key);
        insert.run(
          id,
          imo ? 'imo' : 'other',
          imo ? key.slice(3) : key,
          type,
          value,
          country ?? null,
        );
      }
    }
    handle.exec(
      "INSERT OR REPLACE INTO designation_identifier_stamp (id, stamp) VALUES (1, 'v1:|2026-09-24T04:00:00.000Z')",
    );
  }

  /** Close the service, hand the file to `write` under 0.8.0's spec, and reopen it unopened. */
  async function betweenReleases(write: (handle: SqliteHandle) => void): Promise<void> {
    await getScreeningService().close();
    resetScreeningService();
    const store = sqliteMirrorStore({
      path: process.env.SANCTIONS_MIRROR_PATH ?? path,
      ...designationStoreSpec,
    });
    write(await store.raw());
    await store.close();
    initScreeningService();
  }

  const markedRows = (handle: SqliteHandle) =>
    handle
      .prepare(
        `SELECT category, key, type, value, validity FROM ${IDENTIFIER_TABLE} WHERE designation_id = 'ofac_sdn:MARKED-1' ORDER BY rowid`,
      )
      .all();
  const stamp = (handle: SqliteHandle) =>
    handle
      .prepare<{ stamp: string }>('SELECT stamp FROM designation_identifier_stamp WHERE id = 1')
      .get()?.stamp;
  const MARKED_ROWS = [
    {
      category: 'imo',
      key: '9900112',
      type: 'Vessel Registration Identification',
      value: 'IMO 9900112',
      validity: 'Fraudulent',
    },
    { category: 'other', key: '990011200', type: 'MMSI', value: '990011200', validity: null },
  ];

  beforeEach(async () => {
    await switchToV1Mirror(join(dir, 'v080.db'), [...FIXTURE_DESIGNATIONS, MARKED_VESSEL]);
    await betweenReleases((handle) => {
      handle.exec('DROP TABLE IF EXISTS designation_identifier');
      openAsV080(handle);
    });
  });

  it('gives the identifier table its current columns on first open and fills them from the stored payloads', async () => {
    expect(await screenIdentifier('IMO 9900112')).toEqual(['ofac_sdn:MARKED-1']);
    const handle = await getScreeningService().designations.raw();
    expect(markedRows(handle)).toEqual(MARKED_ROWS);
    expect(stamp(handle)).toBe('v4:|2026-09-24T04:00:00.000Z');

    // The mark reaches the lookup's hit; an unmarked identifier has no such field.
    const lookUp = (value: string) =>
      getScreeningService().screenIdentifier({ value, type: 'any', sources: ['ofac_sdn'] });
    expect((await lookUp('9900112'))[0]?.matchedIdentifiers).toEqual([
      MARKED_VESSEL.payload.identifiers[0],
    ]);
    expect((await lookUp('990011200'))[0]?.matchedIdentifiers).toEqual([
      MARKED_VESSEL.payload.identifiers[1],
    ]);
  });

  it('stays writable by 0.8.0 after a rollback, and is rebuilt when upgraded again', async () => {
    expect(await screenIdentifier('IMO 9900112')).toEqual(['ofac_sdn:MARKED-1']);

    await betweenReleases((handle) => {
      openAsV080(handle);
      expect(markedRows(handle)).toEqual(MARKED_ROWS.map((row) => ({ ...row, validity: null })));
    });

    expect(await screenIdentifier('IMO 9900112')).toEqual(['ofac_sdn:MARKED-1']);
    const handle = await getScreeningService().designations.raw();
    expect(markedRows(handle)).toEqual(MARKED_ROWS);
    expect(stamp(handle)).toBe('v4:|2026-09-24T04:00:00.000Z');
  });

  describe('while the current service is serving it (#124)', () => {
    let other: SqliteHandle;
    let closeOther: () => Promise<void>;

    /** The marked vessel's first matched identifier on both surfaces of the lookup tool. */
    const markedHit = async () => {
      const result = await runToolContract(screenIdentifierTool, { value: 'IMO 9900112' } as never);
      expect(result.isError).toBeFalsy();
      const { hits } = result.structuredContent as {
        hits: { matchedIdentifiers: { validity?: string }[]; sourceEntryId: string }[];
      };
      return {
        entries: hits.map((hit) => hit.sourceEntryId),
        validity: hits[0]?.matchedIdentifiers[0]?.validity,
        rendered: result.content.some((c) => 'text' in c && c.text.includes('Fraudulent')),
      };
    };
    const MARKED_HIT = { entries: ['MARKED-1'], validity: 'Fraudulent', rendered: true };

    const volkov = async () => {
      const result = await runToolContract(screenNameTool, { name: 'Ivan Testovich Volkov' });
      return (result.structuredContent as { hits: { sourceEntryId: string }[] }).hits.map(
        (hit) => hit.sourceEntryId,
      );
    };

    const setRun = (status: 'complete' | 'in_progress', startedAt: string) =>
      other
        .prepare('UPDATE mirror_sync_state SET status = ?, started_at = ? WHERE id = 1')
        .run(status, startedAt);

    beforeEach(async () => {
      const store = sqliteMirrorStore({
        path: process.env.SANCTIONS_MIRROR_PATH ?? path,
        ...designationStoreSpec,
      });
      other = await store.raw();
      closeOther = () => store.close();
      expect(await markedHit()).toEqual(MARKED_HIT);
    });
    afterEach(() => closeOther());

    it('rebuilds the identifier index each time 0.8.0 rewrites it, before the lookup answers', async () => {
      for (let round = 0; round < 3; round++) {
        openAsV080(other);
        expect(stamp(other)).toBe('v1:|2026-09-24T04:00:00.000Z');
        expect(await markedHit()).toEqual(MARKED_HIT);
        expect(markedRows(other)).toEqual(MARKED_ROWS);
        expect(stamp(other)).toBe('v4:|2026-09-24T04:00:00.000Z');
      }
    });

    it('answers every lookup waiting on the same rebuild in full', async () => {
      openAsV080(other);
      expect(await Promise.all([markedHit(), markedHit(), markedHit(), markedHit()])).toEqual([
        MARKED_HIT,
        MARKED_HIT,
        MARKED_HIT,
        MARKED_HIT,
      ]);
    });

    it('rebuilds a name index alone that another process left under other rules', async () => {
      const before = await volkov();
      expect(before.length).toBeGreaterThan(0);
      other.exec("DELETE FROM name; UPDATE name_index_stamp SET stamp = 'v1:other rules'");
      expect(await volkov()).toEqual(before);
    });

    it('follows a run another process finished without building the indexes for it', async () => {
      other.exec(
        "UPDATE designation SET payload = json_set(payload, '$.identifiers[0].value', 'IMO 9900124') WHERE id = 'ofac_sdn:MARKED-1'",
      );
      setRun('complete', '2026-09-25T04:00:00.000Z');
      expect(await screenIdentifier('9900124')).toEqual(['ofac_sdn:MARKED-1']);
      expect(await screenIdentifier('9900112')).toEqual([]);
      expect(stamp(other)).toBe('v4:2026-09-25T04:00:00.000Z');
    });

    it('serves an index under the current rules through a run, neither rebuilding it nor waiting for the writer', async () => {
      setRun('in_progress', '2026-09-25T04:00:00.000Z');
      // A row a rebuild would restore, so finding it gone shows that none ran.
      other.exec("DELETE FROM designation_identifier WHERE key = '990011200'");
      other.exec('BEGIN IMMEDIATE');
      try {
        expect(await markedHit()).toEqual(MARKED_HIT);
        expect(await screenIdentifier('990011200')).toEqual([]);
      } finally {
        other.exec('ROLLBACK');
      }
      expect(stamp(other)).toBe('v4:|2026-09-24T04:00:00.000Z');
    });

    it('rebuilds an index an earlier release rewrote during a run', async () => {
      setRun('in_progress', '2026-09-25T04:00:00.000Z');
      openAsV080(other);
      expect(await markedHit()).toEqual(MARKED_HIT);
    });

    it('adds a column an earlier release did not write while another process adds it too', async () => {
      other.exec('PRAGMA busy_timeout = 0');
      other.exec('ALTER TABLE source_harvest DROP COLUMN withheld_stamp');
      const raw = await getScreeningService().designations.raw();
      const transaction = raw.transaction.bind(raw);
      vi.spyOn(raw, 'transaction').mockImplementationOnce((run, mode) =>
        transaction(() => {
          // The first read fixes what this transaction sees. Then the other process gets its turn.
          raw.prepare('SELECT 1 FROM source_harvest').get();
          try {
            other.exec('ALTER TABLE source_harvest ADD COLUMN withheld_stamp TEXT');
          } catch {
            // It found the file locked, and in its own process would wait here.
          }
          return run();
        }, mode),
      );
      expect(await markedHit()).toEqual(MARKED_HIT);
      expect(
        other
          .prepare(
            "SELECT 1 FROM pragma_table_info('source_harvest') WHERE name = 'withheld_stamp'",
          )
          .all(),
      ).toHaveLength(1);
    });

    it('adds local_copy_stamp to a 0.9.2 mirror in place and stays rollback-safe for 0.9.2 (#159)', async () => {
      other.exec('PRAGMA busy_timeout = 0');
      other.exec('ALTER TABLE source_harvest DROP COLUMN local_copy_stamp');
      expect(await markedHit()).toEqual(MARKED_HIT);
      expect(
        other
          .prepare(
            "SELECT 1 FROM pragma_table_info('source_harvest') WHERE name = 'local_copy_stamp'",
          )
          .all(),
      ).toHaveLength(1);

      // Record a local-copy harvest on ca, then simulate 0.9.2 rewriting the row without local_copy_stamp.
      const started1 = '2026-09-24T04:00:00.000Z';
      const harvested1 = '2026-03-01T12:00:00.000Z';
      const mtimeMs = Date.parse(harvested1);
      const sha256 = 'b'.repeat(64);
      other
        .prepare(
          `INSERT OR REPLACE INTO source_harvest
           (source, harvested_at, published_at, attempt_started_at, attempt_status, parser_stamp, withheld_stamp, local_copy_stamp)
           VALUES ('ca', ?, NULL, ?, 'harvested', NULL, NULL, ?)`,
        )
        .run(harvested1, started1, `${mtimeMs}:${sha256}:${harvested1}|${started1}`);
      setRun('complete', started1);
      expect(
        (await getScreeningService().sanctionsFreshness()).sources.find((s) => s.code === 'ca'),
      ).toMatchObject({ lastHarvestedAt: harvested1, fromLocalCopy: true });

      // 0.9.2 updates source_harvest without touching local_copy_stamp.
      const started2 = '2026-09-25T04:00:00.000Z';
      const harvested2 = '2026-09-25T04:01:00.000Z';
      other
        .prepare(
          `INSERT INTO source_harvest
           (source, harvested_at, published_at, attempt_started_at, attempt_status, parser_stamp, withheld_stamp)
           VALUES ('ca', ?, NULL, ?, 'harvested', NULL, NULL)
           ON CONFLICT(source) DO UPDATE SET
             harvested_at = excluded.harvested_at,
             published_at = excluded.published_at,
             attempt_started_at = excluded.attempt_started_at,
             attempt_status = excluded.attempt_status,
             parser_stamp = excluded.parser_stamp,
             withheld_stamp = excluded.withheld_stamp`,
        )
        .run(harvested2, started2);
      setRun('complete', started2);

      const afterRollback = (await getScreeningService().sanctionsFreshness()).sources.find(
        (s) => s.code === 'ca',
      );
      expect(afterRollback?.lastHarvestedAt).toBe(harvested2);
      expect(afterRollback?.fromLocalCopy).toBeUndefined();
    });

    it('checks nothing again until another process commits', async () => {
      const service = getScreeningService();
      const look = () =>
        service.screenIdentifier({ value: '9900112', type: 'any', sources: ['ofac_sdn'] });
      const readState = vi.spyOn(service.designations.store, 'readState');
      await look();
      await service.ingestDesignations([MARKED_VESSEL]); // this connection's own write
      await look();
      expect(readState).not.toHaveBeenCalled();
      other.exec("UPDATE designation SET program = 'X' WHERE id = 'ofac_sdn:MARKED-1'");
      await look();
      await look();
      expect(readState).toHaveBeenCalledTimes(1);
    });

    it('checks again on the next lookup when another process commits during a check', async () => {
      const service = getScreeningService();
      const { store } = service.designations;
      const look = () =>
        service.screenIdentifier({ value: '9900112', type: 'any', sources: ['ofac_sdn'] });
      const commit = (program: string) =>
        other
          .prepare("UPDATE designation SET program = ? WHERE id = 'ofac_sdn:MARKED-1'")
          .run(program);
      const read = store.readState.bind(store);
      commit('X');
      const readState = vi.spyOn(store, 'readState').mockImplementationOnce(() => {
        commit('Y');
        return read();
      });
      await look();
      expect(readState).toHaveBeenCalledTimes(1);
      await look();
      await look();
      expect(readState).toHaveBeenCalledTimes(2);
    });
  });
});

describe('a 0.9.1 mirror opened by the current service', () => {
  /** The tables 0.9.1 does not have; everything else in the file it creates alike. */
  const REMOVAL_TABLES = [
    'ofac_change_check',
    'ofac_change_file',
    'ofac_removal',
    'ofac_removal_identifier',
    'ofac_removal_name',
    'ofac_removal_name_fts',
  ];
  const removalObjects = (handle: SqliteHandle) =>
    handle
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'ofac\\_%' ESCAPE '\\' AND name NOT GLOB '*_fts_*' ORDER BY name",
      )
      .all()
      .map((row) => row.name);
  const open = () => sqliteMirrorStore({ path, ...designationStoreSpec });

  beforeEach(async () => {
    await getScreeningService().sourceCounts();
    await getScreeningService().close();
    resetScreeningService();
    const store = open();
    const handle = await store.raw();
    handle.exec(REMOVAL_TABLES.map((table) => `DROP TABLE ${table};`).join(''));
    expect(removalObjects(handle)).toEqual([]);
    // Marks only a rebuild erases.
    handle.exec("DELETE FROM name WHERE designation_id = 'ofac_sdn:FX-8008'");
    handle.exec(`DELETE FROM ${IDENTIFIER_TABLE} WHERE designation_id = 'uk:FX-4004'`);
    await store.close();
    initScreeningService();
  });

  it('gains the empty removal tables with no reload or rebuild, and reads removals as not loaded', async () => {
    const service = getScreeningService();
    expect(await service.removalCoverage()).toEqual({ status: 'not_loaded' });
    expect(await service.removalCount()).toBe(0);
    expect(await service.getRemoval('39796')).toBeNull();
    const handle = await service.designations.raw();
    expect(removalObjects(handle)).toEqual(REMOVAL_TABLES);
    const count = (sql: string) => handle.prepare<{ n: number }>(sql).get()?.n;
    expect(count("SELECT COUNT(*) AS n FROM name WHERE designation_id = 'ofac_sdn:FX-8008'")).toBe(
      0,
    );
    expect(
      count(`SELECT COUNT(*) AS n FROM ${IDENTIFIER_TABLE} WHERE designation_id = 'uk:FX-4004'`),
    ).toBe(0);
    expect(schemaFacts(handle)).toEqual(CURRENT_SCHEMA);

    const screen = await runToolContract(screenNameTool, { name: 'Ivan Testovich Volkov' });
    expect(screen.structuredContent).toMatchObject({ hits: [{ sourceEntryId: 'FX-1001' }] });
    await service.recordChangePublications(
      [{ publicationId: 2, uploadedAt: '2023-03-21T00:00:00' }],
      '2026-12-28T04:00:00.000Z',
    );
    for (const file of FIXTURE_CHANGE_FILES) await service.ingestChangeFile(file);
    expect((await service.getRemoval('FX-1101'))?.removal.removalDate).toBe('2023-03-21');
  });

  it('gains them while another process adds them too', async () => {
    const raw = await getScreeningService().designations.raw();
    const store = open();
    const other = await store.raw();
    try {
      other.exec('PRAGMA busy_timeout = 0');
      const transaction = raw.transaction.bind(raw);
      vi.spyOn(raw, 'transaction').mockImplementationOnce((run, mode) =>
        transaction(() => {
          // The first read fixes what this transaction sees. Then the other process gets its turn.
          raw.prepare('SELECT 1 FROM source_harvest').get();
          try {
            other.exec('CREATE TABLE ofac_change_check (id INTEGER PRIMARY KEY, listed_at TEXT)');
          } catch {
            // It found the file locked, and in its own process would wait here.
          }
          return run();
        }, mode),
      );
      expect(await getScreeningService().removalCoverage()).toEqual({ status: 'not_loaded' });
      expect(removalObjects(other)).toEqual(REMOVAL_TABLES);
    } finally {
      await store.close();
    }
  });
});

describe('a 0.9.5 mirror opened by the current service', () => {
  /** Both identifier indexes in the columns 0.9.5 gives them, which hold no note. */
  const V095_IDENTIFIER_DDL = ['designation_identifier', 'ofac_removal_identifier']
    .map(
      (table) => `
  DROP TABLE IF EXISTS ${table};
  CREATE TABLE ${table} (
    designation_id TEXT NOT NULL,
    category       TEXT NOT NULL,
    key            TEXT NOT NULL,
    number_key     TEXT,
    type           TEXT NOT NULL,
    value          TEXT NOT NULL,
    country        TEXT,
    validity       TEXT
  );`,
    )
    .join('');

  /** The columns an earlier open left on `table`. */
  const columnsOf = (handle: SqliteHandle, table: string) =>
    handle
      .prepare<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
      .all()
      .map((column) => column.name);

  /** Hand the closed file to `write`, then leave an unopened service on it. */
  async function asEarlierRelease(write: (handle: SqliteHandle) => void): Promise<void> {
    await getScreeningService().close();
    resetScreeningService();
    const store = sqliteMirrorStore({ path, ...designationStoreSpec });
    write(await store.raw());
    await store.close();
    initScreeningService();
  }

  /** What 0.9.5's open leaves of both indexes: its own tables, and one row to find the removal by. */
  function openAsV095(handle: SqliteHandle): void {
    handle.exec(V095_IDENTIFIER_DDL);
    handle.exec(
      "INSERT INTO ofac_removal_identifier (designation_id, category, key, type, value) SELECT id, 'digital_currency_address', '0xfedcba9876543210fedcba9876543210fedcba98', 'Digital Currency Address - ETH', '0xfedcba9876543210fedcba9876543210fedcba98' FROM ofac_removal WHERE source_entry_id = 'FX-1101' LIMIT 1",
    );
    handle.exec(
      "INSERT OR REPLACE INTO designation_identifier_stamp (id, stamp) VALUES (1, 'v2:|2026-09-24T04:00:00.000Z')",
    );
  }

  const REMOVED_WALLET = '0xfedcba9876543210fedcba9876543210fedcba98';
  const removalsOf = async (value: string) =>
    (
      await getScreeningService().screenRemovedIdentifier({
        value,
        type: 'any',
        sources: ['ofac_sdn', 'ofac_consolidated'],
      })
    ).map((match) => match.sourceEntryId);

  beforeEach(async () => {
    const service = getScreeningService();
    await service.recordChangePublications(
      [{ publicationId: 2, uploadedAt: '2023-03-21T00:00:00' }],
      '2026-12-28T04:00:00.000Z',
    );
    for (const file of FIXTURE_CHANGE_FILES) await service.ingestChangeFile(file);
    await asEarlierRelease(openAsV095);
  });

  it('answers a lookup of a listed entry and of one OFAC removed, without a reload', async () => {
    expect(await screenIdentifier('X1234567')).toEqual(['ofac_sdn:FX-1001']);
    expect(await removalsOf(REMOVED_WALLET)).toEqual(['FX-1101']);
    const handle = await getScreeningService().designations.raw();
    expect(columnsOf(handle, 'designation_identifier')).toContain('note');
    expect(columnsOf(handle, 'ofac_removal_identifier')).toContain('note');
  });

  it('gains the column for newer EU regulations in place, keeping its harvest dates', async () => {
    await getScreeningService().rebuildSearchIndexes([
      { source: 'eu', status: 'harvested', harvestedAt: '2026-12-30T04:01:00.000Z' },
    ]);
    await asEarlierRelease((handle) => {
      handle.exec('ALTER TABLE source_harvest DROP COLUMN regulations_stamp');
      expect(columnsOf(handle, 'source_harvest')).not.toContain('regulations_stamp');
    });
    const eu = (await getScreeningService().sanctionsFreshness()).sources.find(
      ({ code }) => code === 'eu',
    );
    expect(eu).toEqual({ code: 'eu', lastHarvestedAt: '2026-12-30T04:01:00.000Z' });
    const handle = await getScreeningService().designations.raw();
    expect(columnsOf(handle, 'source_harvest')).toContain('regulations_stamp');
  });

  it('can still store a removal after the upgrade', async () => {
    const service = getScreeningService();
    for (const file of FIXTURE_CHANGE_FILES) await service.ingestChangeFile(file);
    expect(await removalsOf(REMOVED_WALLET)).toEqual(['FX-1101']);
  });

  it('is rebuilt with its notes after 0.9.5 has opened it again', async () => {
    const noted: NormalizedDesignation = {
      id: 'uk:NOTED-1',
      source: 'uk',
      sourceEntryId: 'NOTED-1',
      entityType: 'person',
      primaryName: 'Noted Holder',
      payload: {
        aliases: [],
        identifiers: [{ type: 'Passport', value: 'NT700700', note: 'Officially cancelled.' }],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
      },
    };
    const service = getScreeningService();
    await service.ingestDesignations([noted]);
    const held = async () =>
      (
        await getScreeningService().screenIdentifier({
          value: 'NT700700',
          type: 'passport',
          sources: ['uk'],
        })
      ).map((hit) => hit.matchedIdentifiers);
    expect(await held()).toEqual([noted.payload.identifiers]);

    await asEarlierRelease(openAsV095);
    expect(await held()).toEqual([noted.payload.identifiers]);
    expect(await removalsOf(REMOVED_WALLET)).toEqual(['FX-1101']);
  });
});

describe('a 0.9.6 mirror opened by the current service (#194)', () => {
  /** Both identifier indexes in the nine-column shape 0.9.6 gives them, with no date columns. */
  const V096_IDENTIFIER_DDL = ['designation_identifier', 'ofac_removal_identifier']
    .map(
      (table) => `
  DROP TABLE IF EXISTS ${table};
  CREATE TABLE ${table} (
    designation_id TEXT NOT NULL,
    category       TEXT NOT NULL,
    key            TEXT NOT NULL,
    number_key     TEXT,
    type           TEXT NOT NULL,
    value          TEXT NOT NULL,
    country        TEXT,
    validity       TEXT,
    note           TEXT
  );`,
    )
    .join('');

  const DATE_COLUMNS = [
    'issue_date',
    'issue_date_circa',
    'valid_from',
    'expiration_date',
    'expiration_date_circa',
  ];

  const columnsOf = (handle: SqliteHandle, table: string) =>
    handle
      .prepare<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
      .all()
      .map((column) => column.name);

  async function asEarlierRelease(write: (handle: SqliteHandle) => void): Promise<void> {
    await getScreeningService().close();
    resetScreeningService();
    const store = sqliteMirrorStore({ path, ...designationStoreSpec });
    write(await store.raw());
    await store.close();
    initScreeningService();
  }

  /** What 0.9.6's open leaves of both indexes: nine-column tables stamped `v3:`. */
  function openAsV096(handle: SqliteHandle): void {
    handle.exec(V096_IDENTIFIER_DDL);
    handle.exec(
      "INSERT INTO ofac_removal_identifier (designation_id, category, key, type, value) SELECT id, 'digital_currency_address', '0xfedcba9876543210fedcba9876543210fedcba98', 'Digital Currency Address - ETH', '0xfedcba9876543210fedcba9876543210fedcba98' FROM ofac_removal WHERE source_entry_id = 'FX-1101' LIMIT 1",
    );
    handle.exec(
      "INSERT OR REPLACE INTO designation_identifier_stamp (id, stamp) VALUES (1, 'v3:|2026-09-24T04:00:00.000Z')",
    );
  }

  const REMOVED_WALLET = '0xfedcba9876543210fedcba9876543210fedcba98';
  const removalsOf = async (value: string) =>
    (
      await getScreeningService().screenRemovedIdentifier({
        value,
        type: 'any',
        sources: ['ofac_sdn', 'ofac_consolidated'],
      })
    ).map((match) => match.sourceEntryId);

  beforeEach(async () => {
    const service = getScreeningService();
    await service.recordChangePublications(
      [{ publicationId: 2, uploadedAt: '2023-03-21T00:00:00' }],
      '2026-12-28T04:00:00.000Z',
    );
    for (const file of FIXTURE_CHANGE_FILES) await service.ingestChangeFile(file);
    await asEarlierRelease(openAsV096);
  });

  it('upgrades both identifier tables in place to v4: without a reload', async () => {
    expect(await screenIdentifier('X1234567')).toEqual(['ofac_sdn:FX-1001']);
    expect(await removalsOf(REMOVED_WALLET)).toEqual(['FX-1101']);
    const handle = await getScreeningService().designations.raw();
    for (const table of ['designation_identifier', 'ofac_removal_identifier']) {
      expect(columnsOf(handle, table), table).toEqual(expect.arrayContaining(DATE_COLUMNS));
    }
    expect(
      handle
        .prepare<{ stamp: string }>('SELECT stamp FROM designation_identifier_stamp WHERE id = 1')
        .get(),
    ).toEqual({ stamp: 'v4:|2026-09-24T04:00:00.000Z' });
  });

  it('rebuilds document dates from stored payloads after a rollback to 0.9.6 and reopen', async () => {
    const dated: NormalizedDesignation = {
      id: 'eu:DATED-1',
      source: 'eu',
      sourceEntryId: 'DATED-1',
      entityType: 'person',
      primaryName: 'Dated Rollback Holder',
      payload: {
        aliases: [],
        identifiers: [
          {
            type: 'National passport',
            value: 'DT700700',
            country: 'FRANCE',
            issueDate: '2012-07-31',
            issueDateCirca: true,
            validFrom: '2022-07-30',
            expirationDate: '2025-07-31',
            expirationDateCirca: true,
          },
        ],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
      },
    };
    const service = getScreeningService();
    await service.ingestDesignations([dated]);
    const held = async () =>
      (
        await getScreeningService().screenIdentifier({
          value: 'DT700700',
          type: 'passport',
          sources: ['eu'],
        })
      ).map((hit) => hit.matchedIdentifiers);
    expect(await held()).toEqual([dated.payload.identifiers]);

    await asEarlierRelease(openAsV096);
    expect(await held()).toEqual([dated.payload.identifiers]);
    expect(await removalsOf(REMOVED_WALLET)).toEqual(['FX-1101']);
  });
});

describe('a 0.9.6 mirror upgraded in place for compact name indexes (#182)', () => {
  async function asV096WithoutCompactIndexes(
    write?: (handle: SqliteHandle) => void,
  ): Promise<void> {
    await getScreeningService().close();
    resetScreeningService();
    const store = sqliteMirrorStore({ path, ...designationStoreSpec });
    const handle = await store.raw();
    handle.exec(`DROP INDEX IF EXISTS ${NAME_COMPACT_INDEX}`);
    handle.exec(`DROP INDEX IF EXISTS ${OFAC_REMOVAL_NAME_COMPACT_INDEX}`);
    write?.(handle);
    await store.close();
    initScreeningService();
  }

  it('builds both compact expression indexes in place without rebuilding name or altering name_fts', async () => {
    const service = getScreeningService();
    await service.recordChangePublications(
      [{ publicationId: 2, uploadedAt: '2023-03-21T00:00:00' }],
      '2026-12-28T04:00:00.000Z',
    );
    for (const file of FIXTURE_CHANGE_FILES) await service.ingestChangeFile(file);
    await service.ingestDesignations([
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

    // Simulate a 0.9.6 mirror whose stamps are current (`v3:` names, `v4:` identifiers)
    // but which lacks both compact expression indexes, plus a sentinel deletion in `name`
    // that only a full name-index rebuild would erase.
    let incompleteBefore = false;
    await asV096WithoutCompactIndexes((handle) => {
      handle.prepare("DELETE FROM name WHERE designation_id = 'ofac_sdn:FX-1001'").run();
      incompleteBefore = designationAuxSchemaIncomplete(handle);
    });
    expect(incompleteBefore).toBe(true);

    // First read upgrades in place and answers space-collapsed queries immediately.
    const res = await runToolContract(screenNameTool, {
      name: 'Ansar Allah',
      sources: ['ca_terror'],
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      hits: [{ sourceEntryId: '1497778', matchedName: 'Ansarallah', matchType: 'strong' }],
    });

    const upgraded = await getScreeningService().designations.raw();
    expect(designationAuxSchemaIncomplete(upgraded)).toBe(false);
    // Name index was NOT rebuilt and NAME_STAMP_VERSION stayed `v3:`.
    expect(
      upgraded
        .prepare<{ n: number }>(
          "SELECT COUNT(*) AS n FROM name WHERE designation_id = 'ofac_sdn:FX-1001'",
        )
        .get()?.n,
    ).toBe(0);
    expect(
      upgraded.prepare<{ stamp: string }>('SELECT stamp FROM name_index_stamp WHERE id = 1').get()
        ?.stamp,
    ).toMatch(/^v3:/);
    // `name_fts` stays single-column.
    expect(
      upgraded
        .prepare<{ name: string }>("SELECT name FROM pragma_table_info('name_fts')")
        .all()
        .map((column) => column.name),
    ).toEqual(['normalized']);
    // Both expression indexes exist and are used by EXPLAIN QUERY PLAN.
    const namePlan = upgraded
      .prepare<{ detail: string }>(
        `EXPLAIN QUERY PLAN
         SELECT n.designation_id FROM name n JOIN designation d ON d.id = n.designation_id
         WHERE REPLACE(n.normalized, ' ', '') = ? ORDER BY n.rowid`,
      )
      .all('ansarallah')
      .map((row) => row.detail)
      .join('\n');
    expect(namePlan).toContain(`USING INDEX ${NAME_COMPACT_INDEX}`);

    const removalPlan = upgraded
      .prepare<{ detail: string }>(
        `EXPLAIN QUERY PLAN
         SELECT n.designation_id FROM ofac_removal_name n JOIN ofac_removal d ON d.id = n.designation_id
         WHERE REPLACE(n.normalized, ' ', '') = ? ORDER BY n.rowid`,
      )
      .all('delistedmixerprotocol')
      .map((row) => row.detail)
      .join('\n');
    expect(removalPlan).toContain(`USING INDEX ${OFAC_REMOVAL_NAME_COMPACT_INDEX}`);

    // Space-collapsed removal match works via the upgraded index.
    const removal = await runToolContract(screenNameTool, {
      name: 'DelistedMixerProtocol',
      sources: ['ofac_sdn'],
    });
    expect(removal.structuredContent).toMatchObject({
      ofacRemovals: [{ sourceEntryId: 'FX-1101', matchType: 'strong' }],
    });
  });

  it('keeps expression indexes maintained across rollback writes from 0.9.6', async () => {
    const service = getScreeningService();
    await service.recordChangePublications(
      [{ publicationId: 2, uploadedAt: '2023-03-21T00:00:00' }],
      '2026-12-28T04:00:00.000Z',
    );
    for (const file of FIXTURE_CHANGE_FILES) await service.ingestChangeFile(file);
    // Force initial schema upgrade so both expression indexes exist on disk.
    await service.sanctionsReady();
    await service.close();
    resetScreeningService();

    // Simulate a rolled-back 0.9.6 process writing directly to `designation`, `name`,
    // `ofac_removal`, and `ofac_removal_name` without knowing about the compact indexes.
    const rolledBack = sqliteMirrorStore({ path, ...designationStoreSpec });
    const rbHandle = await rolledBack.raw();
    await rolledBack.applyBatch(
      [
        {
          id: 'eu:RB-COMPACT',
          source: 'eu',
          source_entry_id: 'RB-COMPACT',
          entity_type: 'organization',
          primary_name: 'SBERBANK',
          normalized_name: 'sberbank',
          program: null,
          legal_basis: null,
          designation_date: null,
          reference_number: null,
          un_reference_number: null,
          payload: JSON.stringify({
            aliases: [],
            identifiers: [],
            addresses: [],
            datesOfBirth: [],
            nationalities: [],
          }),
        },
      ],
      [],
    );
    rbHandle
      .prepare(
        'INSERT INTO name (designation_id, name, normalized, phonetic, name_type) VALUES (?, ?, ?, ?, ?)',
      )
      .run('eu:RB-COMPACT', 'SBERBANK', 'sberbank', doubleMetaphone('sberbank'), 'primary');
    rbHandle
      .prepare(
        `INSERT INTO ofac_removal
           (id, source, source_entry_id, entity_type, primary_name, removal_date, publication_id, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'ofac_sdn:RB-REM-1',
        'ofac_sdn',
        'RB-REM-1',
        'organization',
        'MOSHES FARM',
        '2025-05-01',
        2,
        JSON.stringify({ aliases: [], identifiers: [] }),
      );
    rbHandle
      .prepare(
        'INSERT INTO ofac_removal_name (designation_id, name, normalized, name_type) VALUES (?, ?, ?, ?)',
      )
      .run('ofac_sdn:RB-REM-1', 'MOSHES FARM', 'moshes farm', 'primary');

    // 0.9.6's own strict FTS query still sees what it wrote through single-column `name_fts`.
    expect(releasedStrictHits(rbHandle, 'SBERBANK')).toContain('eu:RB-COMPACT · SBERBANK');
    await rolledBack.close();

    // Reopen on current code: SQLite maintained both expression indexes automatically.
    initScreeningService();
    const res = await runToolContract(screenNameTool, { name: 'Sber Bank', sources: ['eu'] });
    expect(res.structuredContent).toMatchObject({
      hits: [{ sourceEntryId: 'RB-COMPACT', matchedName: 'SBERBANK', matchType: 'strong' }],
    });
    const rem = await runToolContract(screenNameTool, {
      name: "Moshe's Farm",
      sources: ['ofac_sdn'],
    });
    expect(rem.structuredContent).toMatchObject({
      ofacRemovals: [
        { sourceEntryId: 'RB-REM-1', matchedName: 'MOSHES FARM', matchType: 'strong' },
      ],
    });
  });
});

describe('a 0.9.6 mirror upgraded in place for the address index (#192)', () => {
  async function dropAddressTables(write?: (handle: SqliteHandle) => void): Promise<void> {
    await getScreeningService().close();
    resetScreeningService();
    const store = sqliteMirrorStore({ path, ...designationStoreSpec });
    const handle = await store.raw();
    handle.exec(`DROP TABLE IF EXISTS ${ADDRESS_FTS_TABLE}`);
    handle.exec(`DROP TABLE IF EXISTS ${ADDRESS_TABLE}`);
    handle.exec(`DROP TABLE IF EXISTS ${ADDRESS_STAMP_TABLE}`);
    write?.(handle);
    await store.close();
    initScreeningService();
  }

  it('backfills designation_address and designation_address_fts in place without rebuilding name or identifiers', async () => {
    const service = getScreeningService();
    await service.ingestDesignations([
      {
        id: 'bis_el:ADDR-UPG-1',
        source: 'bis_el',
        sourceEntryId: 'ADDR-UPG-1',
        entityType: 'organization',
        primaryName: 'Address 01',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [
            {
              full: 'Unit D, 16/F One Capital Place, 18 Luard Rd, Wan Chai, Hong Kong',
              country: 'HK',
            },
          ],
          datesOfBirth: [],
          nationalities: [],
        },
      },
    ]);

    // Remove address tables and delete a sentinel row from `name` to prove only the
    // address index rebuilds on upgrade, leaving `name` and `designation_identifier` untouched.
    let incompleteBefore = false;
    await dropAddressTables((handle) => {
      handle.prepare("DELETE FROM name WHERE designation_id = 'ofac_sdn:FX-1001'").run();
      incompleteBefore = designationAuxSchemaIncomplete(handle);
    });
    expect(incompleteBefore).toBe(true);

    const res = await runToolContract(listDesignationsTool, {
      sources: ['bis_el'],
      address: '18 Luard Road',
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      totalAvailable: 1,
      designations: [
        {
          source: 'bis_el',
          sourceEntryId: 'ADDR-UPG-1',
          matchingAddresses: [
            {
              full: 'Unit D, 16/F One Capital Place, 18 Luard Rd, Wan Chai, Hong Kong',
              country: 'HK',
            },
          ],
        },
      ],
    });

    const upgraded = await getScreeningService().designations.raw();
    expect(designationAuxSchemaIncomplete(upgraded)).toBe(false);
    // Name index was NOT rebuilt; sentinel deletion survived and name_fts stays 1-column.
    expect(
      upgraded
        .prepare<{ n: number }>(
          "SELECT COUNT(*) AS n FROM name WHERE designation_id = 'ofac_sdn:FX-1001'",
        )
        .get()?.n,
    ).toBe(0);
    expect(
      upgraded
        .prepare<{ stamp: string }>(`SELECT stamp FROM ${ADDRESS_STAMP_TABLE} WHERE id = 1`)
        .get()?.stamp,
    ).toMatch(/^v1:/);
    expect(
      upgraded
        .prepare<{ name: string }>("SELECT name FROM pragma_table_info('name_fts')")
        .all()
        .map((column) => column.name),
    ).toEqual(['normalized']);
  });

  it('stays readable after rollback to 0.9.6 and rebuilds addresses on reopen after a 0.9.6 sync', async () => {
    const service = getScreeningService();
    // Ensure address index is populated and stamped.
    await service.sanctionsReady();
    await service.close();
    resetScreeningService();

    // Simulate a rolled-back 0.9.6 process syncing a new designation and updating sync_state
    // without touching designation_address or designation_address_stamp.
    const rolledBack = sqliteMirrorStore({ path, ...designationStoreSpec });
    const rbHandle = await rolledBack.raw();
    await rolledBack.applyBatch(
      [
        {
          id: 'bis_el:RB-ADDR-1',
          source: 'bis_el',
          source_entry_id: 'RB-ADDR-1',
          entity_type: 'organization',
          primary_name: 'Address 11',
          normalized_name: 'address 11',
          program: null,
          legal_basis: null,
          designation_date: null,
          reference_number: null,
          un_reference_number: null,
          payload: JSON.stringify({
            aliases: [],
            identifiers: [],
            addresses: [
              { full: 'Flat/Rm A 12/F, 135 Bonham Strand, Sheung Wan, Hong Kong', country: 'HK' },
            ],
            datesOfBirth: [],
            nationalities: [],
          }),
        },
      ],
      [],
    );
    rbHandle
      .prepare(
        'INSERT INTO name (designation_id, name, normalized, phonetic, name_type) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        'bis_el:RB-ADDR-1',
        'Address 11',
        'address 11',
        doubleMetaphone('address 11'),
        'primary',
      );
    await rolledBack.writeState({
      status: 'complete',
      startedAt: '2026-12-30T04:00:00.000Z',
      completedAt: '2026-12-30T04:05:00.000Z',
      total: FIXTURE_DESIGNATIONS.length + 1,
    });
    // 0.9.6 reads its own strict FTS index cleanly despite the extra address tables.
    expect(releasedStrictHits(rbHandle, 'Address 11')).toContain('bis_el:RB-ADDR-1 · Address 11');
    await rolledBack.close();

    // Reopen on current code: stamp mismatch rebuilds designation_address automatically.
    initScreeningService();
    const res = await runToolContract(listDesignationsTool, {
      sources: ['bis_el'],
      address: '135 Bonham Strand',
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      totalAvailable: 1,
      designations: [{ source: 'bis_el', sourceEntryId: 'RB-ADDR-1' }],
    });
  });
});

/** The GLEIF entity store as 0.3.0 and 0.4.0 declared it. */
const V030_LEI_SPEC: Omit<SchemaSpec, 'path'> = {
  table: 'lei_entity',
  primaryKey: 'lei',
  columns: {
    lei: 'TEXT',
    legal_name: 'TEXT',
    normalized_name: 'TEXT',
    other_names: 'TEXT',
    jurisdiction: 'TEXT',
    status: 'TEXT',
    legal_address: 'TEXT',
    headquarters_address: 'TEXT',
    registration_authority_id: 'TEXT',
    registration_authority_entity_id: 'TEXT',
    last_update: 'TEXT',
    payload: 'TEXT',
  },
  fts: ['normalized_name'],
  indexes: [{ columns: ['jurisdiction'] }, { columns: ['status'] }],
};

const CHILD = '5493001KJTIIGC8Y1R12';
const PARENT = '529900T8BM49AURSDO55';
const LONE = '254900QORVATHNOM0017';

/** Write a ready 0.3.0-shaped GLEIF mirror: entities, one relationship, no checkpoint. */
async function writeV030Gleif(gleifPath: string): Promise<void> {
  const store = sqliteMirrorStore({ path: gleifPath, ...V030_LEI_SPEC });
  const entity = (
    lei: string,
    legalName: string,
    extra: { jurisdiction?: string; otherNames?: string[]; status?: string } = {},
  ) => {
    const { jurisdiction, otherNames = [], status = 'ISSUED' } = extra;
    return {
      lei,
      legal_name: legalName,
      normalized_name: fold(legalName),
      other_names: JSON.stringify(otherNames),
      jurisdiction: jurisdiction ?? null,
      status,
      legal_address: null,
      headquarters_address: null,
      registration_authority_id: null,
      registration_authority_entity_id: null,
      last_update: null,
      payload: JSON.stringify({
        lei,
        legalName,
        otherNames,
        ...(jurisdiction ? { jurisdiction } : {}),
        status,
      }),
    };
  };
  await store.applyBatch(
    [
      entity(CHILD, 'Fictional Trading Company LLC', {
        jurisdiction: 'US-DE',
        otherNames: ['Qorlane Brands'],
      }),
      entity(PARENT, 'Testland Holdings PLC'),
      entity(LONE, 'Spring Trust Nominees Ltd', { status: 'RETIRED' }),
    ],
    [],
  );
  const handle = await store.raw();
  handle.exec(`
    CREATE TABLE IF NOT EXISTS lei_relationship (
      child_lei TEXT NOT NULL, parent_lei TEXT NOT NULL, relationship_type TEXT NOT NULL,
      relationship_status TEXT, relationship_period TEXT,
      PRIMARY KEY (child_lei, parent_lei, relationship_type));
    CREATE INDEX IF NOT EXISTS idx_rel_child ON lei_relationship(child_lei);
    CREATE INDEX IF NOT EXISTS idx_rel_parent ON lei_relationship(parent_lei);
  `);
  handle
    .prepare(
      'INSERT INTO lei_relationship (child_lei, parent_lei, relationship_type, relationship_status) VALUES (?, ?, ?, ?)',
    )
    .run(CHILD, PARENT, 'IS_ULTIMATELY_CONSOLIDATED_BY', 'ACTIVE');
  await store.writeState({
    status: 'complete',
    completedAt: '2026-07-17T12:37:20.000Z',
    total: 3,
  });
  await store.close();
}

/**
 * Write a ready 0.4.0-shaped GLEIF mirror at the configured mirror's GLEIF path:
 * the fixture entities with their name index built. 0.4.0 declared the 0.3.0
 * entity store and the current auxiliary tables, so a file the current service
 * writes differs from one 0.4.0 wrote only in what that store adds on open: the
 * status index, at schema version 1.
 */
async function writeV040Gleif(): Promise<void> {
  const writer = buildScreeningService();
  await writer.ingestLeiEntities(FIXTURE_LEI_ENTITIES);
  await writer.markLeiReady(FIXTURE_LEI_ENTITIES.length, undefined, { namesIndexed: true });
  await writer.close();
  const store = sqliteMirrorStore({ path: join(dir, 'sanctions.gleif.db'), ...V030_LEI_SPEC });
  (await store.raw()).exec('UPDATE schema_version SET version = 1');
  await store.close();
}

/** The GLEIF entity table's declared indexes and triggers, its legal-name FTS, and the schema version. */
function gleifSchemaFacts(handle: SqliteHandle) {
  const objects = (type: 'index' | 'trigger') =>
    handle
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = 'lei_entity' AND sql IS NOT NULL ORDER BY name",
      )
      .all(type)
      .map((row) => row.name);
  return {
    version: handle.prepare<{ v: number }>('SELECT MAX(version) AS v FROM schema_version').get()?.v,
    indexes: objects('index'),
    legalNameFts:
      handle
        .prepare<{ n: number }>(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'lei_entity_fts'",
        )
        .get()?.n ?? 0,
    triggers: objects('trigger'),
  };
}

/** What schema version 2 leaves on every GLEIF mirror: the jurisdiction index and the legal-name FTS, no status index. */
const GLEIF_V2_FACTS = {
  version: 2,
  indexes: ['lei_entity_jurisdiction_idx'],
  legalNameFts: 1,
  triggers: ['lei_entity_ad', 'lei_entity_ai', 'lei_entity_au'],
};

/** The same file as the release that wrote it left it: the status index beside the jurisdiction index. */
const GLEIF_V1_FACTS = {
  ...GLEIF_V2_FACTS,
  version: 1,
  indexes: ['lei_entity_jurisdiction_idx', LEI_STATUS_INDEX],
};

/**
 * Open the GLEIF file as 0.3.0 and 0.4.0 open it — through their entity store,
 * whose open builds every index it declares — and read its schema facts.
 */
async function openedByEarlierRelease(): Promise<ReturnType<typeof gleifSchemaFacts>> {
  const store = sqliteMirrorStore({ path: join(dir, 'sanctions.gleif.db'), ...V030_LEI_SPEC });
  try {
    return gleifSchemaFacts(await store.raw());
  } finally {
    await store.close();
  }
}

describe('a 0.3.0 GLEIF mirror opened by the current service', () => {
  beforeEach(async () => {
    await getScreeningService().close();
    resetScreeningService();
    await writeV030Gleif(join(dir, 'sanctions.gleif.db'));
    initScreeningService();
  });

  const trace = (lei: string) =>
    traceOwnershipTool.handler(
      traceOwnershipTool.input.parse({ lei, direction: 'parents', depth: 2 }),
      ctxFor(traceOwnershipTool.errors),
    );

  it('reads parent status unknown where no relationship is published, and says why', async () => {
    const lone = await trace(LONE);
    expect(lone.reportingExceptionsLoaded).toBe(false);
    expect(lone.nodes[0]?.parentStatus).toEqual({
      direct: { status: 'unknown' },
      ultimate: { status: 'unknown' },
    });
    expect(lone).toMatchObject({ complete: true, truncated: false, missingEntityLeis: [] });

    const child = await trace(CHILD);
    expect(child.nodes.map((node) => node.lei)).toEqual([CHILD, PARENT]);
    expect(child.nodes[0]?.parentStatus).toEqual({
      direct: { status: 'unknown' },
      ultimate: { status: 'relationship' },
    });
  });

  it('lists GLEIF with no exception count and the stored as-of', async () => {
    const result = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      createMockContext(),
    );
    expect(result).toMatchObject({
      leiReady: true,
      leiAsOf: '2026-07-17T12:37:20.000Z',
      reportingExceptionsLoaded: false,
    });
    expect(result.sources.find((source) => source.code === 'gleif')).toMatchObject({
      recordCount: 3,
    });
    expect(result.sources.find((source) => source.code === 'gleif')).not.toHaveProperty(
      'reportingExceptionCount',
    );
  });

  it('refreshes nothing and asks for mirror init, leaving leiAsOf where it was', async () => {
    const fetch = vi.fn(async () => new Response('unreachable', { status: 500 }));
    vi.stubGlobal('fetch', fetch);

    const outcome = await refreshGleif(getScreeningService(), new AbortController().signal, {
      loadMissingExceptions: true,
    });

    expect(outcome.needsInit).toEqual(['lei2', 'rr']);
    expect(fetch).not.toHaveBeenCalled();
    expect((await getScreeningService().leiReadiness()).completedAt).toBe(
      '2026-07-17T12:37:20.000Z',
    );
  });

  const resolveWith = async (input: Record<string, unknown>) => {
    const ctx = ctxFor(resolveEntityTool.errors);
    const result = await resolveEntityTool.handler(resolveEntityTool.input.parse(input), ctx);
    return { result, notice: getEnrichment(ctx).notice };
  };

  it('resolves legal names as before, and says alternate names are not yet indexed (#24)', async () => {
    const { result, notice } = await resolveWith({ name: 'Fictional Trading Company LLC' });
    expect(result.matches[0]).toMatchObject({
      lei: CHILD,
      matchedName: 'Fictional Trading Company LLC',
      matchedNameType: 'LEGAL_NAME',
      matchType: 'exact',
    });
    expect(notice).toMatch(/alternate names/i);
    expect(notice).toMatch(/not yet indexed/i);
    expect(notice).toMatch(/mirror:init/);

    // The notice reaches both response surfaces.
    const wire = await runToolContract(resolveEntityTool, { name: 'Testland Holdings PLC' });
    expect(wire.isError).toBeFalsy();
    const text = wire.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect((wire.structuredContent as { notice?: string }).notice).toMatch(/not yet indexed/i);
    expect(text).toMatch(/not yet indexed/i);
    expect(text).toContain('(LEGAL_NAME)');
  });

  it('scores other names 0.3.0 stored for an entity its legal name pools, typed unknown', async () => {
    const { result } = await resolveWith({ name: 'Fictional Qorlane Brands', matchMode: 'fuzzy' });
    expect(result.matches.find((m) => m.lei === CHILD)).toMatchObject({
      matchedName: 'Qorlane Brands',
      matchedNameType: 'UNKNOWN',
      matchType: 'approximate',
      queryTokenCoverage: { covered: 2, total: 3 },
    });
  });

  it('applies the #23 status and #36 jurisdiction predicates before the index exists', async () => {
    const country = await resolveWith({ name: 'Fictional Trading Company', jurisdiction: 'us' });
    expect(country.result.matches.map((m) => m.lei)).toEqual([CHILD]);
    const subdivision = await resolveWith({
      name: 'Fictional Trading Company',
      jurisdiction: 'US-CA',
    });
    expect(subdivision.result.matches.map((m) => m.lei)).not.toContain(CHILD);
    const lapsed = await resolveWith({ name: 'Spring Trust Nominees', status: 'lapsed' });
    expect(lapsed.result.matches.map((m) => m.lei)).not.toContain(LONE);
    const retired = await resolveWith({ name: 'Spring Trust Nominees', status: 'any' });
    expect(retired.result.matches[0]).toMatchObject({ lei: LONE, status: 'RETIRED' });
  });

  it('drops the status index no query reads on first open, keeping the legal-name FTS (#52)', async () => {
    expect(await openedByEarlierRelease()).toEqual(GLEIF_V1_FACTS);

    // The first GLEIF read opens the store, which upgrades the file.
    const { result } = await resolveWith({ name: 'Fictional Trading Company LLC' });
    expect(result.matches[0]).toMatchObject({ lei: CHILD, matchType: 'exact' });
    expect(gleifSchemaFacts(await getScreeningService().leiEntities.raw())).toEqual(GLEIF_V2_FACTS);
  });

  it('stays openable by the release that wrote it, which rebuilds its status index (#52)', async () => {
    const before = (await resolveWith({ name: 'Testland Holdings PLC' })).result; // upgraded
    await getScreeningService().close();
    resetScreeningService();

    // Rolled back: that release's store builds the index again and leaves the
    // version where the migration set it. Its strict query reads the legal-name FTS.
    const released = sqliteMirrorStore({ path: join(dir, 'sanctions.gleif.db'), ...V030_LEI_SPEC });
    const releasedHandle = await released.raw();
    const releasedFacts = gleifSchemaFacts(releasedHandle);
    const legalNameHits = releasedHandle
      .prepare<{ lei: string }>(
        'SELECT e.lei FROM lei_entity_fts f JOIN lei_entity e ON e.rowid = f.rowid WHERE lei_entity_fts MATCH ?',
      )
      .all(buildFtsMatch('Testland Holdings PLC'))
      .map((row) => row.lei);
    await released.close();
    initScreeningService(); // upgraded again
    expect(releasedFacts).toEqual({ ...GLEIF_V1_FACTS, version: 2 });
    expect(legalNameHits).toEqual([PARENT]);

    // The migration is recorded as applied and does not run again, so the rebuilt
    // index stays, unread — and resolution answers as it did.
    expect((await resolveWith({ name: 'Testland Holdings PLC' })).result).toEqual(before);
    expect(gleifSchemaFacts(await getScreeningService().leiEntities.raw()).indexes).toContain(
      LEI_STATUS_INDEX,
    );
  });

  it('serves a record 0.3.0 wrote in the current shape, its bare other names typed unknown', async () => {
    const tool = await getEntityTool.handler(
      getEntityTool.input.parse({ lei: CHILD }),
      ctxFor(getEntityTool.errors),
    );
    expect(tool).toMatchObject({
      otherNames: ['Qorlane Brands'],
      alternateNames: [{ name: 'Qorlane Brands', type: 'UNKNOWN' }],
    });
    const params = entityResource.params?.parse({ lei: CHILD });
    if (!params) throw new Error('the entity resource declares no params schema');
    expect(await entityResource.handler(params, ctxFor(entityResource.errors))).toMatchObject({
      otherNames: ['Qorlane Brands'],
      alternateNames: [{ name: 'Qorlane Brands', type: 'UNKNOWN' }],
    });
  });

  it('serves a record 0.3.0 wrote as not carrying entity status, with no new field and a valid output (#94)', async () => {
    // Every field 0.3.0 stored, as it stored it, and neither entityStatus nor successors.
    expect(await getScreeningService().getLeiEntity(LONE)).toEqual({
      lei: LONE,
      legalName: 'Spring Trust Nominees Ltd',
      otherNames: [],
      status: 'RETIRED',
      alternateNames: [],
      entityStatusLoaded: false,
    });

    const wire = await runToolContract(getEntityTool, { lei: LONE });
    expect(wire.isError).toBeFalsy();
    const structured = wire.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      lei: LONE,
      legalName: 'Spring Trust Nominees Ltd',
      status: 'RETIRED',
      entityStatusLoaded: false,
    });
    expect(structured).not.toHaveProperty('entityStatus');
    expect(structured).not.toHaveProperty('successors');
    const text = wire.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).toContain('**Entity status and successors:** not loaded for this record');

    const sources = await runToolContract(listSourcesTool, {});
    expect(sources.isError).toBeFalsy();
    expect(sources.structuredContent).toMatchObject({ leiReady: true, entityStatusLoaded: false });
  });

  describe('once mirror init loads the golden copies', () => {
    let standIn: GleifStandIn;
    const golden = (contentDate: string) => ({
      lei2: {
        full: leiFile({ contentDate }, [
          {
            lei: CHILD,
            legalName: 'Fictional Trading Company LLC',
            jurisdiction: 'US-DE',
            otherNames: [{ name: 'Qorlane Brands', type: 'TRADING_OR_OPERATING_NAME' }],
          },
          { lei: PARENT, legalName: 'Testland Holdings PLC' },
          {
            lei: LONE,
            legalName: 'Spring Trust Nominees Ltd',
            status: 'RETIRED',
            entityStatus: 'INACTIVE',
            successors: [{ lei: PARENT }],
          },
        ]),
        deltas: {},
      },
      rr: { full: rrFile({ contentDate }, []), deltas: {} },
      repex: { full: repexFile({ contentDate }, []), deltas: {} },
    });

    beforeEach(async () => {
      standIn = await startGleifStandIn();
      process.env.GLEIF_GOLDEN_COPY_BASE_URL = standIn.base;
      resetServerConfig();
    });

    afterEach(async () => {
      await standIn.close();
      delete process.env.GLEIF_GOLDEN_COPY_BASE_URL;
      resetServerConfig();
    });

    it('does not count the index as built while a load is only part-way through', async () => {
      const full = golden('2026-09-25T08:08:49Z').lei2.full;
      standIn.serve(golden('2026-09-25T08:08:49Z'), {
        '/files/lei2-full.xml': full.slice(0, full.indexOf('</lei:LEIRecord>') + 16),
      });
      await expect(
        loadGleifGoldenCopies(getScreeningService(), new AbortController().signal),
      ).rejects.toThrow();
      const { result, notice } = await resolveWith({ name: 'Qorlane Brands' });
      expect(notice).toMatch(/not yet indexed/i);
      expect(result.matches.map((m) => m.lei)).not.toContain(CHILD);
    });

    it('builds the index, after which alternate names resolve and the notice is gone', async () => {
      standIn.serve(golden('2026-09-25T08:08:49Z'));
      await loadGleifGoldenCopies(getScreeningService(), new AbortController().signal);

      const { result, notice } = await resolveWith({ name: 'Qorlane Brands' });
      expect(result.matches[0]).toMatchObject({
        lei: CHILD,
        legalName: 'Fictional Trading Company LLC',
        matchedName: 'Qorlane Brands',
        matchedNameType: 'TRADING_OR_OPERATING_NAME',
        matchType: 'exact',
      });
      expect(notice).toBeUndefined();

      // The index survives the process: a second service reads the recorded build.
      await getScreeningService().close();
      resetScreeningService();
      initScreeningService();
      expect((await resolveWith({ name: 'Qorlane Brands' })).notice).toBeUndefined();
    });

    /** sanctions_get_entity for one LEI and sanctions_list_sources, both through output validation. */
    const entityStatusSurfaces = async (lei: string) => {
      const entity = await runToolContract(getEntityTool, { lei });
      const sources = await runToolContract(listSourcesTool, {});
      expect(entity.isError).toBeFalsy();
      expect(sources.isError).toBeFalsy();
      return {
        entity: entity.structuredContent as Record<string, unknown>,
        mirrorWide: (sources.structuredContent as { entityStatusLoaded: boolean })
          .entityStatusLoaded,
      };
    };

    it('loads entity status and successors on every record, and turns the mirror-wide flag true (#94)', async () => {
      standIn.serve(golden('2026-09-25T08:08:49Z'));
      await loadGleifGoldenCopies(getScreeningService(), new AbortController().signal);

      const retired = await entityStatusSurfaces(LONE);
      expect(retired.mirrorWide).toBe(true);
      expect(retired.entity).toMatchObject({
        status: 'RETIRED',
        entityStatus: 'INACTIVE',
        successors: [{ lei: PARENT }],
        entityStatusLoaded: true,
      });
      const active = (await entityStatusSurfaces(CHILD)).entity;
      expect(active).toMatchObject({ entityStatus: 'ACTIVE', entityStatusLoaded: true });
      expect(active).not.toHaveProperty('successors');
    });

    it('leaves both flags false while a load is only part-way through (#94)', async () => {
      const full = golden('2026-09-25T08:08:49Z').lei2.full;
      standIn.serve(golden('2026-09-25T08:08:49Z'), {
        '/files/lei2-full.xml': full.slice(0, full.indexOf('</lei:LEIRecord>') + 16),
      });
      await expect(
        loadGleifGoldenCopies(getScreeningService(), new AbortController().signal),
      ).rejects.toThrow();

      const { entity, mirrorWide } = await entityStatusSurfaces(LONE);
      expect(mirrorWide).toBe(false);
      expect(entity).toMatchObject({ status: 'RETIRED', entityStatusLoaded: false });
      expect(entity).not.toHaveProperty('entityStatus');
    });
  });
});

describe('a 0.4.0 GLEIF mirror opened by the current service', () => {
  beforeEach(async () => {
    await getScreeningService().close();
    resetScreeningService();
    await writeV040Gleif();
    initScreeningService();
  });

  it('drops the status index on first open and resolves from the name index as before (#52)', async () => {
    expect(await openedByEarlierRelease()).toEqual(GLEIF_V1_FACTS);

    const ctx = ctxFor(resolveEntityTool.errors);
    const result = await resolveEntityTool.handler(
      resolveEntityTool.input.parse({ name: 'PAO NK Zorneft' }),
      ctx,
    );
    expect(result.matches[0]).toMatchObject({
      lei: '253400ZORNEFTPAO0042',
      matchedName: 'PAO NK ZORNEFT',
      matchedNameType: 'PREFERRED_ASCII_TRANSLITERATED_LEGAL_NAME',
      matchType: 'exact',
    });
    expect(getEnrichment(ctx).notice).toBeUndefined();
    expect(gleifSchemaFacts(await getScreeningService().leiEntities.raw())).toEqual(GLEIF_V2_FACTS);
  });
});

describe('a GLEIF mirror created by the current service', () => {
  it('never builds the status index, however often it is reopened (#52)', async () => {
    process.env.SANCTIONS_MIRROR_PATH = join(dir, 'fresh.db');
    resetServerConfig();
    for (let open = 0; open < 3; open++) {
      const service = buildScreeningService();
      try {
        if (open === 0) await service.ingestLeiEntities(FIXTURE_LEI_ENTITIES);
        expect(gleifSchemaFacts(await service.leiEntities.raw())).toEqual(GLEIF_V2_FACTS);
      } finally {
        await service.close();
      }
    }
  });
});
