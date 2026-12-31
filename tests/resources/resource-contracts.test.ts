/**
 * @fileoverview Unit coverage for the three URI resources: the per-mirror
 * readiness gate on `sanctions://designation/{source}/{entryId}` and
 * `sanctions://entity/{lei}`, and the provenance parity `sanctions://sources`
 * owes `sanctions_list_sources`. The two mirrors gate independently, so each
 * resource is exercised against a mirror state where only the OTHER one is
 * ready — a gate keyed to the wrong mirror passes a single-mirror test.
 * @module tests/resources/resource-contracts.test
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import type { ErrorContract } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SOURCE_URLS, resetServerConfig } from '@/config/server-config.js';
import { designationResource } from '@/mcp-server/resources/definitions/designation.resource.js';
import { entityResource } from '@/mcp-server/resources/definitions/entity.resource.js';
import { sourcesResource } from '@/mcp-server/resources/definitions/sources.resource.js';
import { SOURCE_LICENSES, sourceUrls } from '@/mcp-server/tools/definitions/_shared.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { listSourcesTool } from '@/mcp-server/tools/definitions/list-sources.tool.js';
import {
  FIXTURE_DESIGNATIONS,
  FIXTURE_LEI_ENTITIES,
  FIXTURE_LEI_RELATIONSHIPS,
} from '@/services/screening/fixtures.js';
import { parseOfac, parseUk } from '@/services/screening/sanctions-ingest.js';
import { SOURCE_CODES, SOURCE_LABELS } from '@/services/screening/types.js';
import { parseXml } from '@/services/screening/xml.js';
import { removedEntity, storeRemovals, TORNADO_CASH } from '../services/_change-files.js';
import {
  emptyGlobalService,
  holdRebuild,
  restartGlobalService,
  type SeededService,
  seededGlobalService,
} from '../services/_helpers.js';
import { serveLookupCorpus } from '../services/_lookup-corpus.js';

const ctxFor = <const E extends readonly ErrorContract[] | undefined>(errors: E) =>
  createMockContext({ errors });

function parseParams<P>(definition: { params?: { parse: (raw: unknown) => P } }, raw: unknown): P {
  if (!definition.params) throw new Error('resource declares no params schema');
  return definition.params.parse(raw);
}

/** Resource payloads are untyped (resources declare no output schema). */
const SourcesPayload = z.object({
  sanctionsReady: z.boolean(),
  sanctionsAsOf: z.string().optional(),
  leiReady: z.boolean(),
  leiAsOf: z.string().optional(),
  reportingExceptionsLoaded: z.boolean(),
  alternateNamesIndexed: z.boolean(),
  entityStatusLoaded: z.boolean(),
  sources: z.array(z.looseObject({ code: z.string() })),
});

let global: SeededService | undefined;

afterEach(async () => {
  await global?.cleanup();
  global = undefined;
});

/** Mirror state where GLEIF completed a sync but the sanctions lists never did. */
async function gleifOnlyService(): Promise<SeededService> {
  const state = await emptyGlobalService();
  await state.service.ingestLeiEntities(FIXTURE_LEI_ENTITIES);
  await state.service.ingestLeiRelationships(FIXTURE_LEI_RELATIONSHIPS);
  await state.service.markLeiReady(FIXTURE_LEI_ENTITIES.length);
  return state;
}

/** Mirror state where the sanctions lists completed a sync but GLEIF never did. */
async function sanctionsOnlyService(): Promise<SeededService> {
  const state = await emptyGlobalService();
  await state.service.ingestDesignations(FIXTURE_DESIGNATIONS);
  await state.service.markSanctionsReady(FIXTURE_DESIGNATIONS.length);
  return state;
}

/** Both mirrors synced, but no GLEIF reporting-exception load recorded. */
async function exceptionsUnloadedService(): Promise<SeededService> {
  const state = await sanctionsOnlyService();
  await state.service.ingestLeiEntities(FIXTURE_LEI_ENTITIES);
  await state.service.ingestLeiRelationships(FIXTURE_LEI_RELATIONSHIPS);
  await state.service.markLeiReady(FIXTURE_LEI_ENTITIES.length);
  return state;
}

/**
 * A seeded mirror whose GLEIF sync state an earlier release then rewrote — the
 * way a mirror loaded before the alternate-name index existed reads: its entities
 * are there, but no name-index build is recorded for the current sync.
 */
async function namesUnindexedService(): Promise<SeededService> {
  const state = await seededGlobalService();
  const { checkpoint } = await state.service.leiEntities.store.readState();
  await state.service.leiEntities.store.writeState({
    status: 'complete',
    completedAt: '2027-01-01T00:00:00.000Z',
    total: FIXTURE_LEI_ENTITIES.length,
    ...(checkpoint ? { checkpoint } : {}),
  });
  return state;
}

/**
 * A sanctions mirror the lookup corpus initialized, then — with `fail` —
 * refreshed with one list's URL answering 404, or the run aborted when that URL
 * is requested (#88).
 */
async function refreshedService(fail?: { url: string; abort?: boolean }): Promise<SeededService> {
  const state = await emptyGlobalService();
  const sync = async (mode: 'init' | 'refresh') => {
    serveLookupCorpus();
    const served = globalThis.fetch;
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (mode === 'init' || url !== fail?.url) return served(input, init);
        if (fail.abort) {
          controller.abort();
          init?.signal?.throwIfAborted();
        }
        return new Response('not found', { status: 404 });
      }),
    );
    try {
      return await state.service.syncSanctions(mode, controller.signal).then(
        () => undefined,
        (err: Error) => err,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  };
  expect(await sync('init')).toBeUndefined();
  if (fail) expect(await sync('refresh')).toBeDefined();
  return state;
}

/**
 * A refreshed mirror whose sync state reads as `status`, for a run no outcome was
 * recorded under, as this release's server opens it on a restart.
 */
async function rewrittenRefreshService(status: 'in_progress' | 'error'): Promise<SeededService> {
  const state = await refreshedService();
  const current = await state.service.designations.store.readState();
  await state.service.designations.store.writeState({
    ...current,
    status,
    mode: 'refresh',
    startedAt: '2099-01-01T00:00:00.000Z',
    ...(status === 'error' ? { error: 'Sanctions harvest failed for uk (1 of 18 sources)' } : {}),
  });
  return restartGlobalService(state);
}

/**
 * A refreshed mirror whose next refresh, in which every list harvests, has
 * harvested its last list and is held before its index rebuild, its sync state
 * still running. Cleanup lets it finish.
 */
async function finishingRefreshService(): Promise<SeededService> {
  const state = await refreshedService();
  serveLookupCorpus();
  const { held, release } = holdRebuild(state.service);
  const run = state.service.syncSanctions('refresh', new AbortController().signal);
  await held;
  expect((await state.service.designations.store.readState()).status).toBe('in_progress');
  return {
    service: state.service,
    cleanup: async () => {
      release();
      await run;
      vi.unstubAllGlobals();
      await state.cleanup();
    },
  };
}

/** Every text block of a full tool result. */
function contentText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return (result.content ?? [])
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
}

describe('sanctions://designation/{source}/{entryId} readiness gate', () => {
  it('reports mirror_not_ready before the sanctions mirror has ever synced', async () => {
    global = await emptyGlobalService();
    await expect(
      designationResource.handler(
        parseParams(designationResource, { source: 'ofac_sdn', entryId: '22790' }),
        ctxFor(designationResource.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'mirror_not_ready', retryable: true } });
  });

  it('gates on the sanctions mirror alone, not on GLEIF readiness', async () => {
    global = await gleifOnlyService();
    await expect(
      designationResource.handler(
        parseParams(designationResource, { source: 'ofac_sdn', entryId: 'FX-1001' }),
        ctxFor(designationResource.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'mirror_not_ready' } });
  });

  it('still reports designation_not_found for an unknown ID on a ready mirror', async () => {
    global = await seededGlobalService();
    await expect(
      designationResource.handler(
        parseParams(designationResource, { source: 'ofac_sdn', entryId: 'NO-SUCH-ENTRY' }),
        ctxFor(designationResource.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'designation_not_found' } });
  });

  it('declares the readiness, not-found, and ambiguous-reference reasons in its error contract', () => {
    expect(designationResource.errors?.map((entry) => entry.reason).sort()).toEqual([
      'designation_not_found',
      'mirror_not_ready',
      'reference_ambiguous',
    ]);
  });

  it('returns the same published detail groups as sanctions_get_designation', async () => {
    global = await seededGlobalService();
    // An OFAC advanced party whose groups resolve through the cross-referenced blocks.
    await global.service.ingestDesignations(
      parseOfac(
        parseXml(`<Sanctions>
          <ReferenceValueSets>
            <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
            <CountryValues><Country ID="11216">Venezuela</Country></CountryValues>
            <DetailReferenceValues><DetailReference ID="91526">Male</DetailReference></DetailReferenceValues>
            <FeatureTypeValues>
              <FeatureType ID="8">Birthdate</FeatureType><FeatureType ID="10">Nationality Country</FeatureType>
              <FeatureType ID="13">SWIFT/BIC</FeatureType><FeatureType ID="25">Location</FeatureType>
              <FeatureType ID="224">Gender</FeatureType>
            </FeatureTypeValues>
            <IDRegDocTypeValues><IDRegDocType ID="1570">Cedula No.</IDRegDocType></IDRegDocTypeValues>
            <LocPartTypeValues><LocPartType ID="1">Unknown</LocPartType><LocPartType ID="1454">CITY</LocPartType></LocPartTypeValues>
          </ReferenceValueSets>
          <Locations>
            <Location ID="1"><LocationCountry CountryID="11216" CountryRelevanceID="1413" />
              <LocationPart LocPartTypeID="1454"><LocationPartValue Primary="true"><Value>Caracas</Value></LocationPartValue></LocationPart>
            </Location>
            <Location ID="2"><LocationPart LocPartTypeID="1"><LocationPartValue Primary="true"><Value>Venezuela</Value></LocationPartValue></LocationPart></Location>
          </Locations>
          <IDRegDocuments>
            <IDRegDocument ID="1" IDRegDocTypeID="1570" IdentityID="14494" IssuedBy-CountryID="11216"><IDRegistrationNo>5892464</IDRegistrationNo></IDRegDocument>
          </IDRegDocuments>
          <DistinctParties><DistinctParty FixedRef="22790"><Profile ID="22790"><Identity ID="14494">
            <Alias AliasTypeID="1403" Primary="true"><DocumentedName><DocumentedNamePart><NamePartValue>MADURO MOROS Nicolas</NamePartValue></DocumentedNamePart></DocumentedName></Alias>
            </Identity>
            <Feature FeatureTypeID="25"><FeatureVersion ID="1"><VersionLocation LocationID="1" /></FeatureVersion></Feature>
            <Feature FeatureTypeID="10"><FeatureVersion ID="2"><VersionLocation LocationID="2" /></FeatureVersion></Feature>
            <Feature FeatureTypeID="13"><FeatureVersion ID="3"><VersionDetail DetailTypeID="1432">BCVEVECA</VersionDetail></FeatureVersion></Feature>
            <Feature FeatureTypeID="224"><FeatureVersion ID="5"><VersionDetail DetailTypeID="1431" DetailReferenceID="91526" /></FeatureVersion></Feature>
            <Feature FeatureTypeID="8"><FeatureVersion ID="4"><DatePeriod CalendarTypeID="1">
              <Start Approximate="true"><From><Year>1962</Year><Month>1</Month><Day>1</Day></From><To><Year>1962</Year><Month>1</Month><Day>1</Day></To></Start>
              <End Approximate="true"><From><Year>1962</Year><Month>12</Month><Day>31</Day></From><To><Year>1962</Year><Month>12</Month><Day>31</Day></To></End>
            </DatePeriod></FeatureVersion></Feature>
          </Profile></DistinctParty></DistinctParties>
        </Sanctions>`),
        'ofac_sdn',
      ),
    );
    const params = { source: 'ofac_sdn', entryId: '22790' } as const;
    const payload = (await designationResource.handler(
      parseParams(designationResource, params),
      ctxFor(designationResource.errors),
    )) as Record<string, unknown>;
    const tool = await getDesignationTool.handler(
      getDesignationTool.input.parse(params),
      ctxFor(getDesignationTool.errors),
    );

    const groups = {
      identifiers: [
        { type: 'Cedula No.', value: '5892464', country: 'Venezuela' },
        { type: 'SWIFT/BIC', value: 'BCVEVECA' },
      ],
      addresses: [{ full: 'Caracas, Venezuela', country: 'Venezuela' }],
      datesOfBirth: [{ date: '1962', circa: true }],
      nationalities: ['Venezuela'],
      features: [{ type: 'Gender', value: 'Male' }],
    };
    expect(payload).toMatchObject(groups);
    expect(tool).toMatchObject(groups);
  });

  it('reads a designation stored before the features group existed as publishing none', async () => {
    global = await seededGlobalService();
    // The payload an earlier release stored: every group but features.
    await global.service.ingestDesignations([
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
    const payload = (await designationResource.handler(
      parseParams(designationResource, { source: 'un', entryId: 'STORED-1' }),
      ctxFor(designationResource.errors),
    )) as Record<string, unknown>;
    expect(payload.features).toEqual([]);
  });
});

describe('sanctions://designation/{source}/{entryId} UN reference numbers (issue #89)', () => {
  const read = async (source: string, entryId: string) =>
    JSON.parse(
      JSON.stringify(
        await designationResource.handler(
          parseParams(designationResource, { source, entryId }),
          ctxFor(designationResource.errors),
        ),
      ),
    ) as Record<string, unknown>;

  it('carries the UN reference sanctions_get_designation returns, and resolves by it', async () => {
    global = await seededGlobalService();
    const payload = await read('uk', ' QDE.110 ');
    const tool = await getDesignationTool.handler(
      getDesignationTool.input.parse({ source: 'uk', entryId: 'FX-1010' }),
      ctxFor(getDesignationTool.errors),
    );
    expect(payload).toMatchObject({ sourceEntryId: 'FX-1010', unReferenceNumber: 'QDe.110' });
    expect(tool.unReferenceNumber).toBe(payload.unReferenceNumber);
  });

  it('omits it on the wire for a designation that carries none', async () => {
    global = await seededGlobalService();
    const payload = await read('uk', 'FX-4004');
    expect(payload).toMatchObject({ sourceEntryId: 'FX-4004' });
    expect(payload).not.toHaveProperty('unReferenceNumber');
  });

  it('fails reference_ambiguous on a UN reference two designations carry, naming both', async () => {
    global = await seededGlobalService();
    const error = await read('eu', 'qdi.939').catch((e: unknown) => e);
    expect(error).toMatchObject({
      data: { reason: 'reference_ambiguous', sourceEntryIds: ['FX-3003', 'FX-9009'] },
    });
    expect((error as Error).message).toBe(
      'UN reference number "qdi.939" is carried by 2 eu designations: FX-3003, FX-9009.',
    );
  });
});

describe('sanctions://designation/{source}/{entryId} percent-encoded entry IDs (#44)', () => {
  it.each(['%46X-1001', 'FX%2D1001', '%46%58%2D%31%30%30%31'])(
    'decodes %j once before the lookup',
    async (entryId) => {
      global = await seededGlobalService();
      await expect(
        designationResource.handler(
          parseParams(designationResource, { source: 'ofac_sdn', entryId }),
          ctxFor(designationResource.errors),
        ),
      ).resolves.toMatchObject({ sourceEntryId: 'FX-1001', primaryName: 'Ivan Testovich Volkov' });
    },
  );

  it('decodes once only — an escaped percent sign stays a literal percent sign', async () => {
    global = await seededGlobalService();
    // `%2546X-1001` decodes to `%46X-1001`; a second pass would reach FX-1001.
    await expect(
      designationResource.handler(
        parseParams(designationResource, { source: 'ofac_sdn', entryId: '%2546X-1001' }),
        ctxFor(designationResource.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'designation_not_found' } });
  });

  it.each(['%E0%A4%A', '%', 'FX-1001%'])(
    'answers the malformed escape %j as designation_not_found, not a URIError',
    async (entryId) => {
      global = await seededGlobalService();
      const error = await Promise.resolve()
        .then(() =>
          designationResource.handler(
            parseParams(designationResource, { source: 'ofac_sdn', entryId }),
            ctxFor(designationResource.errors),
          ),
        )
        .catch((e: unknown) => e);
      expect(error).not.toBeInstanceOf(URIError);
      expect(error).toMatchObject({ data: { reason: 'designation_not_found' } });
    },
  );
});

describe('sanctions://entity/{lei} readiness gate', () => {
  it('reports mirror_not_ready before the GLEIF mirror has ever synced', async () => {
    global = await emptyGlobalService();
    await expect(
      entityResource.handler(
        parseParams(entityResource, { lei: '5493001KJTIIGC8Y1R12' }),
        ctxFor(entityResource.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'mirror_not_ready', retryable: true } });
  });

  it('gates on the GLEIF mirror alone, not on sanctions readiness', async () => {
    global = await sanctionsOnlyService();
    await expect(
      entityResource.handler(
        parseParams(entityResource, { lei: '5493001KJTIIGC8Y1R12' }),
        ctxFor(entityResource.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'mirror_not_ready' } });
  });

  it('still reports lei_not_found for an unknown LEI on a ready mirror', async () => {
    global = await seededGlobalService();
    await expect(
      entityResource.handler(
        // Check digits valid, so the miss reads as not found rather than a typo (#62).
        parseParams(entityResource, { lei: '999900ABSENTENTITY49' }),
        ctxFor(entityResource.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'lei_not_found' } });
  });

  it('reports invalid_lei_checksum for an unknown LEI whose check digits fail', async () => {
    global = await seededGlobalService();
    await expect(
      entityResource.handler(
        parseParams(entityResource, { lei: '999900XXXXXXXXXXXX99' }),
        ctxFor(entityResource.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_lei_checksum' } });
  });

  it('returns a held record whose LEI fails the check digits', async () => {
    global = await seededGlobalService();
    // The fixture's Cyrillic-named entity is held under an LEI that fails the check.
    await expect(
      entityResource.handler(
        parseParams(entityResource, { lei: '253400ZORNEFTPAO0042' }),
        ctxFor(entityResource.errors),
      ),
    ).resolves.toMatchObject({ lei: '253400ZORNEFTPAO0042', status: 'ISSUED' });
  });

  it('returns the entity record for a known LEI', async () => {
    global = await seededGlobalService();
    const payload = await entityResource.handler(
      parseParams(entityResource, { lei: '5493001KJTIIGC8Y1R12' }),
      ctxFor(entityResource.errors),
    );
    expect(payload).toEqual({ ...FIXTURE_LEI_ENTITIES[0], entityStatusLoaded: true });
  });

  it("serves sanctions_get_entity's entity payload, entity status and successors included (#94)", async () => {
    global = await seededGlobalService();
    const lei = '254900SPRNGRETIRD042';
    const payload = await entityResource.handler(
      parseParams(entityResource, { lei }),
      ctxFor(entityResource.errors),
    );
    expect(payload).toMatchObject({
      lei,
      status: 'RETIRED',
      entityStatus: 'INACTIVE',
      successors: [{ lei: '254900SPRNGTRUST0028' }],
      entityStatusLoaded: true,
    });
    const tool = await runToolContract(getEntityTool, { lei });
    // The tool adds the cross-reference; the rest is the resource's record.
    const {
      sanctionsHits: _hits,
      sanctionsScreen: _screen,
      screeningStatus: _status,
      caveat: _caveat,
      notice: _notice,
      ...entity
    } = tool.structuredContent as Record<string, unknown>;
    expect(entity).toStrictEqual(payload);
  });

  it('declares the readiness, not-found, and checksum reasons in its error contract', () => {
    expect(entityResource.errors?.map((entry) => entry.reason).sort()).toEqual([
      'invalid_lei_checksum',
      'lei_not_found',
      'mirror_not_ready',
    ]);
  });
});

describe('sanctions://sources provenance parity', () => {
  it.each([
    ['seeded', seededGlobalService],
    ['GLEIF-only', gleifOnlyService],
    ['unsynced', emptyGlobalService],
    ['reporting-exceptions-unloaded', exceptionsUnloadedService],
    ['alternate-names-unindexed', namesUnindexedService],
  ] as const)(
    'serves the sanctions_list_sources structuredContent unchanged on a %s mirror',
    async (_state, build) => {
      global = await build();
      const tool = await runToolContract(listSourcesTool, {});
      expect(tool.isError).toBeFalsy();
      const payload = await sourcesResource.handler(
        parseParams(sourcesResource, {}),
        createMockContext(),
      );
      // The whole payload, not a field list: a key one surface adds or drops fails here.
      expect(payload).toStrictEqual(tool.structuredContent);
    },
  );

  it.each([
    ['refreshed by this release', () => refreshedService(), undefined, undefined],
    ['running a refresh', () => rewrittenRefreshService('in_progress'), 'in_progress', undefined],
    [
      'finishing a refresh whose index rebuild has not committed',
      finishingRefreshService,
      'in_progress',
      undefined,
    ],
    [
      'after a refresh in which one list failed',
      () => refreshedService({ url: DEFAULT_SOURCE_URLS.ukSanctions }),
      'error',
      ['uk'],
    ],
    [
      'after a refresh stopped with no list failed',
      () => refreshedService({ url: DEFAULT_SOURCE_URLS.euFsf, abort: true }),
      'error',
      [],
    ],
    [
      'after a failed refresh no outcome was recorded under',
      () => rewrittenRefreshService('error'),
      'error',
      undefined,
    ],
  ] as const)(
    'serves the sanctions_list_sources structuredContent unchanged on a mirror %s (#88)',
    async (_state, build, status, failedSources) => {
      global = await build();
      const tool = await runToolContract(listSourcesTool, {});
      expect(tool.isError).toBeFalsy();
      const structured = tool.structuredContent as {
        lastRefresh?: { failedSources?: string[]; status: string };
        sources: { lastHarvestedAt?: string }[];
      };
      // The state under test is the one the payload reports.
      expect(structured.lastRefresh?.status).toBe(status);
      expect(structured.lastRefresh?.failedSources).toStrictEqual(failedSources);
      expect(structured.sources.some((source) => source.lastHarvestedAt)).toBe(true);

      const payload = await sourcesResource.handler(
        parseParams(sourcesResource, {}),
        createMockContext(),
      );
      expect(payload).toStrictEqual(tool.structuredContent);
    },
  );

  it('reports the GLEIF Level 2 relationship count beside its Level 1 record count', async () => {
    global = await seededGlobalService();
    const result = await runToolContract(listSourcesTool, {});
    const { sources } = result.structuredContent as {
      sources: { code: string; recordCount: number; relationshipCount?: number }[];
    };

    expect(sources.find((source) => source.code === 'gleif')).toMatchObject({
      recordCount: FIXTURE_LEI_ENTITIES.length,
      relationshipCount: FIXTURE_LEI_RELATIONSHIPS.length,
    });
    for (const source of sources.filter((s) => s.code !== 'gleif')) {
      expect(source).not.toHaveProperty('relationshipCount');
    }
    expect(contentText(result)).toContain(
      `**Records:** ${FIXTURE_LEI_ENTITIES.length} Level 1 entities · ${FIXTURE_LEI_RELATIONSHIPS.length} Level 2 relationships`,
    );
  });

  it('reports the configured GLEIF golden-copy endpoint alone as the gleif url', async () => {
    global = await seededGlobalService();
    const tool = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      createMockContext(),
    );
    const url = tool.sources.find((source) => source.code === 'gleif')?.url ?? '';

    expect(url).toBe(DEFAULT_SOURCE_URLS.gleifGoldenCopyBase);
    expect(new URL(url).href).toBe('https://goldencopy.gleif.org/');
  });

  it('reports an operator-configured GLEIF endpoint verbatim, as each sanctions row reports its own', async () => {
    global = await seededGlobalService();
    process.env.GLEIF_GOLDEN_COPY_BASE_URL = 'https://gleif-mirror.example.test/golden';
    resetServerConfig();
    try {
      const tool = await listSourcesTool.handler(
        listSourcesTool.input.parse({}),
        createMockContext(),
      );
      expect(tool.sources.find((source) => source.code === 'gleif')?.url).toBe(
        'https://gleif-mirror.example.test/golden',
      );
    } finally {
      delete process.env.GLEIF_GOLDEN_COPY_BASE_URL;
      resetServerConfig();
    }
  });

  it('states whether the GLEIF alternate-name index is built, and says so on content[] when it is not', async () => {
    global = await namesUnindexedService();
    const before = await runToolContract(listSourcesTool, {});
    expect(before.structuredContent).toMatchObject({
      alternateNamesIndexed: false,
      // Distinct from the reporting-exception state, which the rewrite kept.
      reportingExceptionsLoaded: true,
    });
    expect(contentText(before)).toContain('**GLEIF alternate-name index:** not built');
    expect(contentText(before)).toContain('sanctions_resolve_entity searches legal names only');

    // What a golden-copy load (mirror init) records once it has rewritten every entity.
    await global.service.markLeiReady(FIXTURE_LEI_ENTITIES.length, undefined, {
      namesIndexed: true,
    });
    const after = await runToolContract(listSourcesTool, {});
    expect(after.structuredContent).toMatchObject({ alternateNamesIndexed: true });
    expect(contentText(after)).toContain('**GLEIF alternate-name index:** built');
    expect(contentText(after)).not.toContain('not built');
  });

  it('claims no alternate-name index over a GLEIF mirror that has never loaded', async () => {
    global = await emptyGlobalService();
    const result = await runToolContract(listSourcesTool, {});
    // The field keeps its value: an empty index is complete, and every load keeps it so.
    expect(result.structuredContent).toMatchObject({
      leiReady: false,
      alternateNamesIndexed: true,
    });
    const text = contentText(result);
    expect(text).toContain('**GLEIF mirror:** NOT ready');
    expect(text).toContain(
      '**GLEIF alternate-name index:** none yet — the GLEIF mirror has never completed a load. It needs a full GLEIF load, which takes hours and which whoever runs this server starts with npx -y @cyanheads/sanctions-screening-mcp-server mirror init (in the Docker image or a clone: bun run mirror:init).',
    );
    expect(text).not.toContain('**GLEIF alternate-name index:** built');
  });

  it.each([
    ['seeded', seededGlobalService, true],
    ['GLEIF-only (loaded without a recorded golden copy)', gleifOnlyService, false],
    ['earlier-release-rewritten', namesUnindexedService, false],
    ['unsynced', emptyGlobalService, false],
  ] as const)(
    'reports entity status as loaded only after a recorded full load, on a %s mirror (#94)',
    async (_state, build, loaded) => {
      global = await build();
      const result = await runToolContract(listSourcesTool, {});
      expect(result.structuredContent).toMatchObject({ entityStatusLoaded: loaded });
    },
  );

  it('carries the recorded entity-status load across a later commit, and an earlier release clears it (#94)', async () => {
    global = await seededGlobalService();
    // Each commit stamps its own completedAt, so each gets a distinct clock reading.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // A refresh commit: no option, so the stamp is carried because it matched.
      vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
      await global.service.markLeiReady(FIXTURE_LEI_ENTITIES.length);
      expect(await global.service.leiEntityStatusLoaded()).toBe(true);
      expect(contentText(await runToolContract(listSourcesTool, {}))).toContain(
        '**GLEIF entity status and successors:** loaded for every entity in the last full GLEIF load\n',
      );

      // An earlier release's commit moves completedAt without re-stamping.
      const { checkpoint } = await global.service.leiEntities.store.readState();
      await global.service.leiEntities.store.writeState({
        status: 'complete',
        completedAt: '2027-01-02T00:00:00.000Z',
        total: FIXTURE_LEI_ENTITIES.length,
        ...(checkpoint ? { checkpoint } : {}),
      });
      expect(await global.service.leiEntityStatusLoaded()).toBe(false);
      // Once dropped, a later commit without a full load does not bring it back.
      vi.setSystemTime(new Date('2027-01-03T00:00:00.000Z'));
      await global.service.markLeiReady(FIXTURE_LEI_ENTITIES.length);
      expect(await global.service.leiEntityStatusLoaded()).toBe(false);
      expect(contentText(await runToolContract(listSourcesTool, {}))).toContain(
        '**GLEIF entity status and successors:** not loaded for every entity',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      'seeded',
      seededGlobalService,
      (code: string) => FIXTURE_DESIGNATIONS.filter((d) => d.source === code).length,
    ],
    ['unsynced', emptyGlobalService, () => 0],
  ] as const)('keeps every sanctions row on a %s mirror', async (_state, build, countFor) => {
    global = await build();
    const tool = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      createMockContext(),
    );
    const urls = sourceUrls();
    expect(tool.sources.filter((source) => source.code !== 'gleif')).toStrictEqual(
      SOURCE_CODES.map((code) => ({
        code,
        label: SOURCE_LABELS[code],
        recordCount: countFor(code),
        url: urls[code],
        license: SOURCE_LICENSES[code],
      })),
    );
  });

  it('gives the publisher’s address for a list read from a local copy', () => {
    vi.stubEnv('CA_SANCTIONS_URL', 'file:///data/sema-lmes.xml');
    vi.stubEnv('CA_TERROR_URL', 'file:///data/SOR-2002-284.xml');
    vi.stubEnv('MDB_DEBARRED_URL', 'https://copy.example/debarred.json');
    resetServerConfig();
    try {
      expect(sourceUrls()).toMatchObject({
        ca: DEFAULT_SOURCE_URLS.caSanctions,
        ca_terror: DEFAULT_SOURCE_URLS.caTerror,
        mdb_debarred: 'https://copy.example/debarred.json',
      });
    } finally {
      vi.unstubAllEnvs();
      resetServerConfig();
    }
  });

  it('carries the same url and license per source code as sanctions_list_sources', async () => {
    global = await seededGlobalService();
    const tool = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      createMockContext(),
    );
    const payload = SourcesPayload.parse(
      await sourcesResource.handler(parseParams(sourcesResource, {}), createMockContext()),
    );

    expect(payload.sources.map((source) => source.code)).toEqual(
      tool.sources.map((source) => source.code),
    );
    for (const expected of tool.sources) {
      expect(payload.sources.find((source) => source.code === expected.code)).toMatchObject({
        label: expected.label,
        recordCount: expected.recordCount,
        url: expected.url,
        license: expected.license,
      });
    }
    // The GLEIF row's Level 2 count is on both surfaces, not the resource alone.
    for (const surface of [tool.sources, payload.sources]) {
      expect(surface.find((source) => source.code === 'gleif')).toMatchObject({
        relationshipCount: FIXTURE_LEI_RELATIONSHIPS.length,
      });
    }
  });

  it('reports the reporting-exception count on both surfaces once the dataset is loaded', async () => {
    global = await seededGlobalService();
    const tool = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      createMockContext(),
    );
    const payload = SourcesPayload.parse(
      await sourcesResource.handler(parseParams(sourcesResource, {}), createMockContext()),
    );

    const expected = (await global.service.leiReadiness()).exceptionCount;
    expect(expected).toBeGreaterThan(0);
    expect(tool.reportingExceptionsLoaded).toBe(true);
    expect(payload).toMatchObject({ reportingExceptionsLoaded: true });
    expect(tool.sources.find((source) => source.code === 'gleif')).toMatchObject({
      reportingExceptionCount: expected,
    });
    expect(payload.sources.find((source) => source.code === 'gleif')).toMatchObject({
      reportingExceptionCount: expected,
    });
  });

  it('omits the count on both surfaces, and says so, when the dataset has no recorded load', async () => {
    global = await gleifOnlyService();
    const tool = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      createMockContext(),
    );
    const payload = SourcesPayload.parse(
      await sourcesResource.handler(parseParams(sourcesResource, {}), createMockContext()),
    );

    expect(tool.reportingExceptionsLoaded).toBe(false);
    expect(payload).toMatchObject({ reportingExceptionsLoaded: false });
    expect(tool.sources.find((source) => source.code === 'gleif')).not.toHaveProperty(
      'reportingExceptionCount',
    );
    expect(payload.sources.find((source) => source.code === 'gleif')).not.toHaveProperty(
      'reportingExceptionCount',
    );
  });

  it('preserves the top-level readiness and freshness fields', async () => {
    global = await seededGlobalService();
    const raw = await sourcesResource.handler(
      parseParams(sourcesResource, {}),
      createMockContext(),
    );
    const payload = SourcesPayload.parse(raw);
    expect(payload).toMatchObject({ sanctionsReady: true, leiReady: true });
    expect(payload.sanctionsAsOf).toEqual(expect.any(String));
    expect(payload.leiAsOf).toEqual(expect.any(String));
    // The GLEIF endpoint is the gleif row's url; no second top-level copy of it.
    expect(raw).not.toHaveProperty('gleifBaseUrl');
    expect(String(payload.sources.find((source) => source.code === 'gleif')?.url)).toMatch(
      /^https?:\/\//,
    );
  });

  it('says how much of the record of removed entries is loaded, on both surfaces (#143)', async () => {
    global = await seededGlobalService();
    const { service } = global;
    const license = 'US Government public domain';
    const url = 'https://sanctionslistservice.ofac.treas.gov/changes';
    const removals = async () => {
      const tool = await runToolContract(listSourcesTool, {});
      const { ofacRemovals } = tool.structuredContent as { ofacRemovals: unknown };
      const payload = (await sourcesResource.handler(
        parseParams(sourcesResource, {}),
        createMockContext(),
      )) as { ofacRemovals: unknown };
      expect(payload.ofacRemovals).toEqual(ofacRemovals);
      return { ofacRemovals, text: contentText(tool).split('### Entries OFAC has removed\n')[1] };
    };

    // The fixture's removal, one more file read, two not, and one entry OFAC lists again.
    await storeRemovals(service, 632, '2025-03-21', [
      TORNADO_CASH,
      removedEntity({ id: 'FX-1001', name: 'Ivan Testovich Volkov' }),
    ]);
    await service.recordChangePublications(
      [640, 644].map((publicationId) => ({ publicationId, uploadedAt: '2025-04-02T10:00:00' })),
      '2025-04-02T12:00:00.000Z',
    );
    const loaded = await removals();
    expect(loaded.ofacRemovals).toEqual({
      loaded: true,
      recordCount: 2,
      coversFrom: '2023-03-21',
      coversThrough: '2025-03-21',
      lastCheckedAt: '2025-04-02T12:00:00.000Z',
      unreadFiles: 2,
      url,
      license,
    });
    expect(loaded.text).toContain(
      '**Covers:** 2023-03-21 to 2025-03-21 | **Last checked:** 2025-04-02T12:00:00.000Z | **Unread change files:** 2\n',
    );

    // Listed by the archive and not read yet is not loaded: how many are unread says nothing then.
    const handle = await service.designations.raw();
    for (const table of ['ofac_removal', 'ofac_removal_name', 'ofac_removal_identifier']) {
      handle.prepare(`DELETE FROM ${table}`).run();
    }
    handle.prepare('UPDATE ofac_change_file SET read_at = NULL, published_date = NULL').run();
    const listed = await removals();
    expect(listed.ofacRemovals).toEqual({ loaded: false, recordCount: 0, url, license });
    expect(listed.text).toContain('**Not loaded** — an entry that OFAC listed and later removed');
  });

  it('reports the configured change archive, and links each removal to it (#143)', async () => {
    vi.stubEnv('OFAC_CHANGES_URL', 'https://copy.example/changes/');
    try {
      global = await seededGlobalService();
      const { ofacRemovals } = (await runToolContract(listSourcesTool, {})).structuredContent as {
        ofacRemovals: { url: string };
      };
      expect(ofacRemovals.url).toBe('https://copy.example/changes/');
      await expect(
        designationResource.handler(
          parseParams(designationResource, { source: 'ofac_sdn', entryId: 'fx%2D1101' }),
          ctxFor(designationResource.errors),
        ),
      ).rejects.toMatchObject({
        data: { removal: { changeFileUrl: 'https://copy.example/changes/2' } },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports an unsynced mirror as data instead of refusing to run', async () => {
    global = await emptyGlobalService();
    const payload = SourcesPayload.parse(
      await sourcesResource.handler(parseParams(sourcesResource, {}), createMockContext()),
    );
    expect(payload).toMatchObject({ sanctionsReady: false, leiReady: false });
    expect(payload.sanctionsAsOf).toBeUndefined();
    for (const source of payload.sources) {
      expect(source).toMatchObject({ recordCount: 0, url: expect.any(String) });
      expect(String(source.license)).not.toHaveLength(0);
    }
  });
});

describe('sanctions://designation/{source}/{entryId} OFAC relationships and UK details (issues #106, #107)', () => {
  const ukFixtureXml = readFileSync(
    resolve(import.meta.dirname, '../fixtures/uk-entity-details.xml'),
    'utf8',
  );
  let global: SeededService | undefined;

  afterEach(async () => {
    await global?.cleanup();
    global = undefined;
  });

  const readUri = async (source: string, entryId: string) =>
    JSON.parse(
      JSON.stringify(
        await designationResource.handler(
          parseParams(designationResource, { source, entryId }),
          ctxFor(designationResource.errors),
        ),
      ),
    ) as Record<string, unknown>;

  it('returns full unpaged OFAC relationships (past the tool default page size) and [] when none, omitting elsewhere', async () => {
    global = await seededGlobalService();
    const peers = Array.from({ length: 60 }, (_, idx) => ({
      id: `ofac_sdn:${1000 + idx}`,
      source: 'ofac_sdn' as const,
      sourceEntryId: String(1000 + idx),
      entityType: 'vessel' as const,
      primaryName: `VESSEL ${idx}`,
      payload: {
        aliases: [],
        identifiers: [],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
      },
    }));
    await global.service.ingestDesignations([
      {
        id: 'ofac_sdn:900',
        source: 'ofac_sdn',
        sourceEntryId: '900',
        entityType: 'organization',
        primaryName: 'FLEET OWNER',
        payload: {
          aliases: [],
          identifiers: [],
          addresses: [],
          datesOfBirth: [],
          nationalities: [],
        },
      },
      ...peers,
    ]);
    await global.service.replaceDesignationRelationships(
      'ofac_sdn',
      peers.map((peer, idx) => ({
        source: 'ofac_sdn',
        relationshipId: String(5000 + idx),
        fromEntryId: peer.sourceEntryId,
        toEntryId: '900',
        relationType: 'Property in the interest of',
        former: idx === 59,
      })),
    );

    const full = await readUri('ofac_sdn', '900');
    expect(full.relationships).toHaveLength(60);
    expect((full.relationships as Array<{ former: boolean }>).at(-1)).toMatchObject({
      direction: 'to',
      entryId: '1059',
      former: true,
    });

    const emptyOfac = await readUri('ofac_sdn', 'FX-1001');
    expect(emptyOfac.relationships).toEqual([]);

    const nonOfac = await readUri('eu', 'FX-3003');
    expect(nonOfac).not.toHaveProperty('relationships');
  });

  it('surfaces UK lastUpdated, statementOfReasons, subsidiaries, and parentCompanies matching sanctions_get_designation', async () => {
    global = await seededGlobalService();
    await global.service.ingestDesignations(parseUk(parseXml(ukFixtureXml)));

    const cafUri = await readUri('uk', 'CAF0020');
    const cafTool = await getDesignationTool.handler(
      getDesignationTool.input.parse({ source: 'uk', entryId: 'CAF0020' }),
      ctxFor(getDesignationTool.errors),
    );
    expect(cafUri).toMatchObject({
      lastUpdated: '2025-04-09',
      parentCompanies: ['M-Finans'],
      subsidiaries: ['Sewa Security Services'],
      statementOfReasons: cafTool.statementOfReasons,
    });
    expect(cafUri).not.toHaveProperty('relationships');

    const rusUri = await readUri('uk', 'RUS1097');
    expect(rusUri).toMatchObject({
      lastUpdated: '2025-04-09',
      subsidiaries: [
        'OOO SCF Arctic; SCF Management Services (Cyprus) Ltd; PAO Novoship; SCF management Services (St. Petersburg) Ltd; Sovcomflot (UK) Ltd; SCF Management Services (St. Petersburg) Ltd  subdivision in Yuzhno-Sakhalinsk;',
        'Sovcomflot (Cyprus) Ltd; SCF Management Services (Novorossiysk) Ltd; SCF GEO',
      ],
    });
    expect(rusUri).not.toHaveProperty('parentCompanies');

    const irqUri = await readUri('uk', 'IRQ0097');
    expect(irqUri).toMatchObject({ lastUpdated: '2021-12-18' });
    expect(irqUri).not.toHaveProperty('statementOfReasons');
    expect(irqUri).not.toHaveProperty('subsidiaries');
    expect(irqUri).not.toHaveProperty('parentCompanies');

    const ofacUri = await readUri('ofac_sdn', 'FX-1001');
    for (const ukField of [
      'lastUpdated',
      'statementOfReasons',
      'subsidiaries',
      'parentCompanies',
    ]) {
      expect(ofacUri, ukField).not.toHaveProperty(ukField);
    }
  });
});
