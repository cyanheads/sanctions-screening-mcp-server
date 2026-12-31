/**
 * @fileoverview The sanctions harvest loop and the name-index rebuild — the two
 * unbounded buffers of `mirror init` (issue #13).
 *
 * Two kinds of test live here. The **characterization** blocks pin the contract
 * `createSanctionsSync` has always had — every source harvested in registry
 * order, one shared checkpoint stamp, `toDesignationRow` column shapes, an
 * aborted signal yielding nothing — so a restructuring of the loop is held to
 * the behavior it replaced. The **boundedness** blocks assert the property the
 * restructuring adds: a record reaches the consumer before its source document
 * has finished arriving, and the name-index rebuild reads the designation table
 * in bounded slices rather than materializing it.
 * @module tests/services/sanctions-sync.test
 */

import { conflict } from '@cyanheads/mcp-ts-core/errors';
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SOURCE_URLS, resetServerConfig } from '@/config/server-config.js';
import { CSL_SOURCE_CODES } from '@/services/screening/csl-ingest.js';
import { buildDocumentIngester } from '@/services/screening/document-ingest.js';
import {
  buildSanctionsIngesters,
  createSanctionsSync,
  type HarvestOutcome,
  type SourceSyncFailure,
  type SourceSyncReport,
  toDesignationRow,
} from '@/services/screening/sanctions-ingest.js';
import {
  DESIGNATION_RELATIONSHIP_TABLE,
  IDENTIFIER_TABLE,
  NAME_TABLE,
  SOURCE_HARVEST_TABLE,
} from '@/services/screening/schema.js';
import {
  buildScreeningService,
  type ScreeningService,
} from '@/services/screening/screening-service.js';
import type { SanctionsFreshness } from '@/services/screening/source-harvest.js';
import {
  type NormalizedDesignation,
  SOURCE_CODES,
  SOURCE_LABELS,
  type SourceCode,
} from '@/services/screening/types.js';
import { CSL_RECORDS, cslDocument } from './_csl-fixture.js';
import { DOCUMENT_BODIES, DOCUMENT_IDS, DOCUMENT_LISTS } from './_documents/all.js';
import { freshService, holdRebuild, type SeededService, seededService } from './_helpers.js';

// ─── Source fixtures, one record per source ────────────────────────────────────

/** The reference value sets an OFAC advanced document opens with. */
const OFAC_REFS = `<ReferenceValueSets>
  <AliasTypeValues><AliasType ID="1403">Name</AliasType><AliasType ID="1400">A.K.A.</AliasType></AliasTypeValues>
  <FeatureTypeValues><FeatureType ID="8">Birthdate</FeatureType></FeatureTypeValues>
  <LegalBasisValues><LegalBasis ID="92049" LegalBasisShortRef="Executive Order 14024 (Russia)">Executive Order 14024 (Russia)</LegalBasis></LegalBasisValues>
  <ListValues><List ID="1550">SDN List</List><List ID="91512">Consolidated List</List></ListValues>
  <PartySubTypeValues><PartySubType ID="4" PartyTypeID="1">Unknown</PartySubType></PartySubTypeValues>
</ReferenceValueSets>`;

/** The `ListID` of the one list each OFAC file's parties are dated from here. */
const OFAC_LIST_IDS = { SDN: '1550', CONS: '91512' } as const;

function ofacParty(fixedRef: string, name: string): string {
  return `<DistinctParty FixedRef="${fixedRef}"><Profile ID="${fixedRef}" PartySubTypeID="4"><Identity>
    <Alias AliasTypeID="1403" Primary="true" LowQuality="false"><DocumentedName>
      <DocumentedNamePart><NamePartValue>${name}</NamePartValue></DocumentedNamePart>
    </DocumentedName></Alias>
  </Identity></Profile></DistinctParty>`;
}

function ofacEntry(
  profileId: string,
  program: string,
  year: string,
  listId: string = OFAC_LIST_IDS.SDN,
  legalBasisId = '',
): string {
  return `<SanctionsEntry ID="${profileId}" ProfileID="${profileId}" ListID="${listId}">
    <EntryEvent LegalBasisID="${legalBasisId}"><Date><Year>${year}</Year><Month>3</Month><Day>4</Day></Date></EntryEvent>
    <SanctionsMeasure><Comment>${program}</Comment></SanctionsMeasure>
  </SanctionsEntry>`;
}

function ofacDocument(source: 'SDN' | 'CONS'): string {
  const ref = source === 'SDN' ? '900' : '901';
  return `<?xml version="1.0" encoding="utf-8"?><Sanctions>
  ${OFAC_REFS}
  <Locations><Location ID="1"><LocationCountry><Country>US</Country></LocationCountry></Location></Locations>
  <DistinctParties>${ofacParty(ref, `OFAC ${source} Person`)}</DistinctParties>
  <ProfileRelationships/>
  <SanctionsEntries>${ofacEntry(ref, `PROG-${source}`, '1999', OFAC_LIST_IDS[source])}</SanctionsEntries>
</Sanctions>`;
}

const EU_ENTITY = `<sanctionEntity designationDate="2020-05-06" logicalId="EU-1" euReferenceNumber="EU.1.1">
  <regulation regulationType="amendment" programme="EUPROG" publicationDate="2023-11-14"/>
  <subjectType code="person"/>
  <nameAlias wholeName="Offline EU Person" strong="true"/>
  <nameAlias wholeName="EU Alias" strong="false"/>
</sanctionEntity>`;

const UK_DESIGNATION = `<Designation>
  <UniqueID>UK-1</UniqueID><RegimeName>UKPROG</RegimeName><DateDesignated>01/02/2021</DateDesignated>
  <IndividualEntityShip>Entity</IndividualEntityShip>
  <Names><Name><Name6>Offline UK Entity</Name6><NameType>Primary Name</NameType></Name>
         <Name><Name6>UK Alias Ltd</Name6><NameType>Alias</NameType></Name></Names>
</Designation>`;

const UN_INDIVIDUAL = `<INDIVIDUAL>
  <DATAID>UN-1</DATAID><FIRST_NAME>OFFLINE</FIRST_NAME><SECOND_NAME>UN</SECOND_NAME>
  <UN_LIST_TYPE>UNPROG</UN_LIST_TYPE><LISTED_ON>2015-06-07</LISTED_ON>
</INDIVIDUAL>`;

const SOURCE_BODIES = new Map<string, string>([
  [DEFAULT_SOURCE_URLS.csl, cslDocument()],
  [DEFAULT_SOURCE_URLS.ofacSdn, ofacDocument('SDN')],
  [DEFAULT_SOURCE_URLS.ofacConsolidated, ofacDocument('CONS')],
  [DEFAULT_SOURCE_URLS.euFsf, `<?xml version="1.0"?><export>${EU_ENTITY}</export>`],
  [
    DEFAULT_SOURCE_URLS.ukSanctions,
    `<?xml version="1.0"?><Designations>${UK_DESIGNATION}</Designations>`,
  ],
  [
    DEFAULT_SOURCE_URLS.unSc,
    `<?xml version="1.0"?><CONSOLIDATED_LIST><INDIVIDUALS>${UN_INDIVIDUAL}</INDIVIDUALS></CONSOLIDATED_LIST>`,
  ],
  ...DOCUMENT_BODIES,
]);

function stubSourceFetch(bodies: Map<string, string> = SOURCE_BODIES): ReturnType<typeof vi.fn> {
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = bodies.get(url);
    if (body === undefined) return new Response('not found', { status: 404 });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/xml' } });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

/**
 * Serve `bodies`, and have the caller give up (the returned controller aborts)
 * as the `abortOn` document is requested, as a real fetch sees it.
 */
function stubFetchAbortedOn(bodies: Map<string, string>, abortOn: string): AbortController {
  const controller = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === abortOn) {
        controller.abort();
        init?.signal?.throwIfAborted();
      }
      return new Response(bodies.get(url) as string, { status: 200 });
    }),
  );
  return controller;
}

/** A response body a test feeds by hand, so the tail can be held open. */
function pushStream(): {
  close: () => void;
  push: (text: string) => void;
  stream: ReadableStream<Uint8Array>;
} {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const encoder = new TextEncoder();
  return {
    stream,
    push: (text) => controller?.enqueue(encoder.encode(text)),
    close: () => controller?.close(),
  };
}

const PENDING = Symbol('pending');

/** Resolve `promise`, or the PENDING sentinel if it has not settled in `ms`. */
async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | typeof PENDING> {
  return Promise.race([
    promise,
    new Promise<typeof PENDING>((resolve) => setTimeout(() => resolve(PENDING), ms)),
  ]);
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
}

interface DrainedPage {
  checkpoint?: string | undefined;
  records: Record<string, unknown>[];
  tombstones?: string[] | undefined;
}

/** Drive a sync generator to exhaustion, keeping every page. */
async function drainSync(
  sync: ReturnType<typeof createSanctionsSync>,
  signal = new AbortController().signal,
): Promise<DrainedPage[]> {
  const pages: DrainedPage[] = [];
  for await (const page of sync({ signal })) {
    pages.push({ records: page.records, checkpoint: page.checkpoint, tombstones: page.tombstones });
  }
  return pages;
}

/** Mirror-side wiring that stores nothing: no deferred columns, no stored rows to prune. */
const NO_MIRROR = {
  applyDeferredFields: async () => {},
  storedDeferredFields: async () => new Map(),
  staleDesignationIds: async () => [],
};

function noopSync(): ReturnType<typeof createSanctionsSync> {
  return createSanctionsSync(NO_MIRROR);
}

/** The ids a harvest yielded, and the error that ended it (if any). */
async function harvestOutcome(source: SourceCode): Promise<{ error?: string; ids: string[] }> {
  const ingester = buildSanctionsIngesters().find((i) => i.source === source);
  const ids: string[] = [];
  try {
    for await (const d of ingester!.harvest(new AbortController().signal)) ids.push(d.id);
  } catch (err) {
    return { ids, error: (err as Error).message };
  }
  return { ids };
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetServerConfig();
});

// ─── Characterization: the harvest loop's standing contract ────────────────────

describe('createSanctionsSync — harvest loop contract', () => {
  it('applies every source in registry order, under one checkpoint stamp', async () => {
    stubSourceFetch();
    const pages = await drainSync(noopSync());

    const records = pages.flatMap((p) => p.records);
    expect(records.map((r) => r.source)).toEqual([
      'ofac_sdn',
      'ofac_consolidated',
      'eu',
      'uk',
      'un',
      'bis_el',
      'bis_dpl',
      'bis_uvl',
      'bis_meu',
      'state_dtc',
      'state_acn',
      ...DOCUMENT_IDS.flatMap(([source, ids]) => ids.map(() => source)),
    ]);
    expect(records.map((r) => r.id)).toEqual([
      'ofac_sdn:900',
      'ofac_consolidated:901',
      'eu:EU-1',
      'uk:UK-1',
      'un:UN-1',
      'bis_el:CSL-bis_el',
      'bis_dpl:CSL-bis_dpl',
      'bis_uvl:CSL-bis_uvl',
      'bis_meu:CSL-bis_meu',
      'state_dtc:CSL-state_dtc',
      'state_acn:CSL-state_acn',
      ...DOCUMENT_IDS.flatMap(([, ids]) => ids),
    ]);

    // One run stamps one checkpoint across every page it yields.
    const stamps = new Set(pages.map((p) => p.checkpoint));
    expect(stamps.size).toBe(1);
    expect([...stamps][0]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('yields rows in the designation column shape, nulls included', async () => {
    stubSourceFetch();
    const records = (await drainSync(noopSync())).flatMap((p) => p.records);

    const eu = records.find((r) => r.id === 'eu:EU-1');
    expect(eu).toEqual({
      id: 'eu:EU-1',
      source: 'eu',
      source_entry_id: 'EU-1',
      entity_type: 'person',
      primary_name: 'Offline EU Person',
      normalized_name: 'offline eu person',
      program: 'EUPROG',
      legal_basis: null,
      designation_date: '2020-05-06',
      reference_number: 'EU.1.1',
      un_reference_number: null,
      payload: expect.any(String),
    });
    expect(JSON.parse(String(eu?.payload)).aliases).toEqual([
      { name: 'EU Alias', nameType: 'low-quality-aka' },
    ]);
  });

  it('yields nothing when the run is aborted before it starts', async () => {
    const fetch = stubSourceFetch();
    const controller = new AbortController();
    controller.abort();
    expect(await drainSync(noopSync(), controller.signal)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports what each source accepted and why it rejected the rest', async () => {
    // One good record beside a sibling with no identifier and one with no name.
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(
      DEFAULT_SOURCE_URLS.euFsf,
      `<export>${EU_ENTITY}
        <sanctionEntity><nameAlias wholeName="No Identifier SA"/></sanctionEntity>
        <sanctionEntity logicalId="EU-9"><subjectType code="person"/></sanctionEntity>
      </export>`,
    );
    stubSourceFetch(bodies);

    const reports: SourceSyncReport[] = [];
    await drainSync(
      createSanctionsSync({ ...NO_MIRROR, onSourceReport: (report) => reports.push(report) }),
    );

    expect(reports.map((r) => r.source)).toEqual([
      'ofac_sdn',
      'ofac_consolidated',
      'eu',
      'uk',
      'un',
      'bis_el',
      'bis_dpl',
      'bis_uvl',
      'bis_meu',
      'state_dtc',
      'state_acn',
      ...DOCUMENT_LISTS,
    ]);
    expect(reports.find((r) => r.source === 'eu')).toEqual({
      source: 'eu',
      accepted: 1,
      pruned: 0,
      withheld: 0,
      rejected: { missingIdentifier: 1, unusableName: 1 },
    });
    expect(reports.find((r) => r.source === 'un')).toEqual({
      source: 'un',
      accepted: 1,
      pruned: 0,
      withheld: 0,
      rejected: { missingIdentifier: 0, unusableName: 0 },
    });
  });
});

// ─── Pruning: stale ids become tombstones (issue #30) ──────────────────────────

describe('createSanctionsSync — pruning', () => {
  it("yields a source's stale ids as tombstone pages after its records, under the run's stamp", async () => {
    // EU publishes three records, so removing three stored ids stays within the prune bound.
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(
      DEFAULT_SOURCE_URLS.euFsf,
      `<export>${['EU-1', 'EU-2', 'EU-3'].map((id) => EU_ENTITY.replace('EU-1', id)).join('')}</export>`,
    );
    stubSourceFetch(bodies);
    const asked: [SourceCode, string[]][] = [];
    const reports: SourceSyncReport[] = [];
    const pages = await drainSync(
      createSanctionsSync({
        ...NO_MIRROR,
        staleDesignationIds: async (source, kept) => {
          asked.push([source, [...kept]]);
          return source === 'eu' ? ['eu:GONE-1', 'eu:GONE-2', 'eu:GONE-3'] : [];
        },
        onSourceReport: (report) => reports.push(report),
        pageSize: 2,
      }),
    );

    // Each source is asked once, with exactly the ids its harvest accepted.
    expect(asked).toEqual([
      ['ofac_sdn', ['ofac_sdn:900']],
      ['ofac_consolidated', ['ofac_consolidated:901']],
      ['eu', ['eu:EU-1', 'eu:EU-2', 'eu:EU-3']],
      ['uk', ['uk:UK-1']],
      ['un', ['un:UN-1']],
      ['bis_el', ['bis_el:CSL-bis_el']],
      ['bis_dpl', ['bis_dpl:CSL-bis_dpl']],
      ['bis_uvl', ['bis_uvl:CSL-bis_uvl']],
      ['bis_meu', ['bis_meu:CSL-bis_meu']],
      ['state_dtc', ['state_dtc:CSL-state_dtc']],
      ['state_acn', ['state_acn:CSL-state_acn']],
      ...DOCUMENT_IDS,
    ]);
    // EU's tombstones follow its records, in bounded pages, before UK's records.
    expect(
      pages.map((p) => ({ records: p.records.map((r) => r.id), tombstones: p.tombstones ?? [] })),
    ).toEqual([
      { records: ['ofac_sdn:900'], tombstones: [] },
      { records: ['ofac_consolidated:901'], tombstones: [] },
      { records: ['eu:EU-1', 'eu:EU-2'], tombstones: [] },
      { records: ['eu:EU-3'], tombstones: [] },
      { records: [], tombstones: ['eu:GONE-1', 'eu:GONE-2'] },
      { records: [], tombstones: ['eu:GONE-3'] },
      { records: ['uk:UK-1'], tombstones: [] },
      { records: ['un:UN-1'], tombstones: [] },
      ...['bis_el', 'bis_dpl', 'bis_uvl', 'bis_meu', 'state_dtc', 'state_acn'].map((source) => ({
        records: [`${source}:CSL-${source}`],
        tombstones: [],
      })),
      // Pages hold two records here, and a list never shares one with the next.
      ...DOCUMENT_IDS.flatMap(([, ids]) =>
        ids.flatMap((_, at) =>
          at % 2 === 0 ? [{ records: ids.slice(at, at + 2), tombstones: [] }] : [],
        ),
      ),
    ]);
    expect(new Set(pages.map((p) => p.checkpoint)).size).toBe(1);
    expect(reports.map((r) => [r.source, r.pruned])).toEqual([
      ['ofac_sdn', 0],
      ['ofac_consolidated', 0],
      ['eu', 3],
      ['uk', 0],
      ['un', 0],
      ['bis_el', 0],
      ['bis_dpl', 0],
      ['bis_uvl', 0],
      ['bis_meu', 0],
      ['state_dtc', 0],
      ['state_acn', 0],
      ...DOCUMENT_LISTS.map((source) => [source, 0]),
    ]);
  });

  it('withholds every removal for a source that accepted no record, and asks nothing of one that failed', async () => {
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(DEFAULT_SOURCE_URLS.euFsf, '<export></export>');
    bodies.delete(DEFAULT_SOURCE_URLS.ukSanctions); // served as a 404
    stubSourceFetch(bodies);

    const asked: SourceCode[] = [];
    const reports: SourceSyncReport[] = [];
    const failures: SourceSyncFailure[] = [];
    const sync = createSanctionsSync({
      ...NO_MIRROR,
      staleDesignationIds: async (source) => {
        asked.push(source);
        return source === 'eu' ? ['eu:STORED-1'] : [];
      },
      onSourceReport: (report) => reports.push(report),
      onSourceFailed: (failure) => failures.push(failure),
    });
    await expect(drainSync(sync)).rejects.toThrow(/\buk: .*404/);

    // EU's empty document would remove all it stores, so the removal is withheld
    // and reported. UK never arrived, so it is asked nothing and reported as a
    // failure; the run moves on to UN.
    expect(asked).toEqual([
      'ofac_sdn',
      'ofac_consolidated',
      'eu',
      'un',
      'bis_el',
      'bis_dpl',
      'bis_uvl',
      'bis_meu',
      'state_dtc',
      'state_acn',
      ...DOCUMENT_LISTS,
    ]);
    expect(reports.find((r) => r.source === 'eu')).toMatchObject({
      accepted: 0,
      pruned: 0,
      withheld: 1,
    });
    expect(reports.map((r) => r.source)).toEqual([
      'ofac_sdn',
      'ofac_consolidated',
      'eu',
      'un',
      'bis_el',
      'bis_dpl',
      'bis_uvl',
      'bis_meu',
      'state_dtc',
      'state_acn',
      ...DOCUMENT_LISTS,
    ]);
    expect(failures).toEqual([{ source: 'uk', accepted: 0, error: expect.stringMatching(/404/) }]);
  });

  it('withholds a prune that would remove more than half of what a source stores', async () => {
    stubSourceFetch();
    const reports: SourceSyncReport[] = [];
    const pages = await drainSync(
      createSanctionsSync({
        ...NO_MIRROR,
        // Every source's document accepted one id. UK's one stale id is exactly half
        // of what it stores; EU's two stale ids are two thirds.
        staleDesignationIds: async (source) =>
          source === 'eu' ? ['eu:GONE-1', 'eu:GONE-2'] : source === 'uk' ? ['uk:GONE-1'] : [],
        onSourceReport: (report) => reports.push(report),
      }),
    );

    expect(pages.flatMap((p) => p.tombstones ?? [])).toEqual(['uk:GONE-1']);
    expect(reports.find((r) => r.source === 'uk')).toMatchObject({ pruned: 1, withheld: 0 });
    expect(reports.find((r) => r.source === 'eu')).toMatchObject({ pruned: 0, withheld: 2 });
    // The withheld source's own records still landed.
    expect(pages.flatMap((p) => p.records.map((r) => r.id))).toContain('eu:EU-1');
  });

  it('bounds whole-document lists by net shrinkage against pre-upsert stored count (#152)', async () => {
    const makeDocIngester = (count: number, prefix: string) =>
      buildDocumentIngester({
        source: 'ca',
        url: () => 'https://offline.test/ca.xml',
        read: async () => ({
          designations: Array.from({ length: count }, (_, i) => ({
            id: `ca:${prefix}-${i}`,
            source: 'ca',
            sourceEntryId: `${prefix}-${i}`,
            entityType: 'organization',
            primaryName: `Entity ${i}`,
            payload: {
              addresses: [],
              aliases: [],
              datesOfBirth: [],
              features: [],
              identifiers: [],
              nationalities: [],
            },
          })),
          rejected: { missingIdentifier: 0, unusableName: 0 },
        }),
      });

    const stale100 = Array.from({ length: 100 }, (_, i) => `ca:old-${i}`);
    for (const [keptCount, expectedPruned, expectedWithheld] of [
      [99, 100, 0],
      [50, 100, 0],
      [49, 0, 100],
    ] as const) {
      const reports: SourceSyncReport[] = [];
      const pages = await drainSync(
        createSanctionsSync({
          ...NO_MIRROR,
          ingesters: [makeDocIngester(keptCount, 'new')],
          storedDesignationCount: async () => 100,
          staleDesignationIds: async () => stale100,
          onSourceReport: (report) => reports.push(report),
        }),
      );
      expect(reports[0], `100 -> ${keptCount}`).toMatchObject({
        accepted: keptCount,
        pruned: expectedPruned,
        withheld: expectedWithheld,
      });
      expect(pages.flatMap((p) => p.tombstones ?? [])).toHaveLength(expectedPruned);
    }
  });

  it('fails an unchanged local copy before yielding any page and dates harvested copies by mtime (#159)', async () => {
    const copy = {
      harvestedAt: '2026-03-01T12:00:00.000Z',
      mtimeMs: Date.parse('2026-03-01T12:00:00.000Z'),
      sha256: 'd'.repeat(64),
    };
    const ingester = buildDocumentIngester({
      source: 'ca',
      url: () => 'file:///secret/operator/path/ca.xml',
      read: async () => ({
        localCopy: copy,
        designations: [
          {
            id: 'ca:one',
            source: 'ca',
            sourceEntryId: 'one',
            entityType: 'organization',
            primaryName: 'Local Copy Entity',
            payload: {
              addresses: [],
              aliases: [],
              datesOfBirth: [],
              features: [],
              identifiers: [],
              nationalities: [],
            },
          },
        ],
        rejected: { missingIdentifier: 0, unusableName: 0 },
      }),
    });

    // First harvest succeeds and dates outcome from copy.harvestedAt.
    let firstOutcomes: readonly HarvestOutcome[] = [];
    const pages1 = await drainSync(
      createSanctionsSync({
        ...NO_MIRROR,
        ingesters: [ingester],
        previousHarvest: async () => ({}),
        onHarvestEnd: async (outcomes) => {
          firstOutcomes = outcomes;
        },
      }),
    );
    expect(pages1.flatMap((p) => p.records)).toHaveLength(1);
    expect(firstOutcomes).toEqual([
      {
        source: 'ca',
        status: 'harvested',
        harvestedAt: copy.harvestedAt,
        localCopy: { mtimeMs: copy.mtimeMs, sha256: copy.sha256 },
      },
    ]);

    // Unchanged copy fails BEFORE yielding any page (even with pageSize: 1), with zero accepted and no path leaked.
    const yieldedPages: DrainedPage[] = [];
    const failures: SourceSyncFailure[] = [];
    let staleCalled = false;
    const sync2 = createSanctionsSync({
      ...NO_MIRROR,
      pageSize: 1,
      ingesters: [ingester],
      previousHarvest: async () => ({
        localCopy: { mtimeMs: copy.mtimeMs, sha256: copy.sha256 },
      }),
      staleDesignationIds: async () => {
        staleCalled = true;
        return ['ca:one'];
      },
      onSourceFailed: (failure) => failures.push(failure),
    });
    const err = await (async () => {
      try {
        for await (const page of sync2({ signal: new AbortController().signal })) {
          yieldedPages.push(page);
        }
        return;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err).toBeDefined();
    expect(err?.message).not.toContain('/secret/operator/path');
    expect(yieldedPages).toEqual([]);
    expect(staleCalled).toBe(false);
    expect(failures).toEqual([
      {
        source: 'ca',
        accepted: 0,
        error: expect.stringContaining('the local copy has not changed'),
      },
    ]);
  });

  it('hands each list what is recorded of its own last harvest', async () => {
    const recorded = { publishedAt: '2026-12-18' };
    const handed: [SourceCode, unknown][] = [];
    const lists = (['eu_833', 'ca'] as const).map((source) =>
      buildDocumentIngester({
        source,
        url: () => 'https://lists.test/',
        read: async (_signal, previous) => {
          handed.push([source, previous]);
          throw new Error('read no further');
        },
      }),
    );
    const sync = createSanctionsSync({
      ...NO_MIRROR,
      ingesters: lists,
      previousHarvest: async (source) => (source === 'eu_833' ? recorded : {}),
    });
    await expect(drainSync(sync)).rejects.toThrow('2 of 2 sources');
    expect(handed).toEqual([
      ['eu_833', recorded],
      ['ca', {}],
    ]);
  });
});

// ─── A failing source: every other source still refreshes (issue #32) ─────────

describe('createSanctionsSync — a failing source does not stop the others', () => {
  /** Every source's baseline body, minus the listed ones (served as 404s). */
  function bodiesWithout(...urls: string[]): Map<string, string> {
    const bodies = new Map(SOURCE_BODIES);
    for (const url of urls) bodies.delete(url);
    return bodies;
  }

  it('harvests, prunes, and reports every source between a failing first and last', async () => {
    stubSourceFetch(bodiesWithout(DEFAULT_SOURCE_URLS.ofacSdn, DEFAULT_SOURCE_URLS.unSc));
    const asked: SourceCode[] = [];
    const reports: SourceSyncReport[] = [];
    const failures: SourceSyncFailure[] = [];
    const pages: DrainedPage[] = [];
    const sync = createSanctionsSync({
      ...NO_MIRROR,
      staleDesignationIds: async (source) => {
        asked.push(source);
        return source === 'eu' ? ['eu:GONE-1'] : [];
      },
      onSourceReport: (report) => reports.push(report),
      onSourceFailed: (failure) => failures.push(failure),
    });

    let error: Error | undefined;
    try {
      for await (const page of sync({ signal: new AbortController().signal })) {
        pages.push({ records: page.records, tombstones: page.tombstones });
      }
    } catch (err) {
      error = err as Error;
    }

    // One error after the last source, naming each failed source by its code.
    expect(error?.message).toMatch(/ofac_sdn: .*404[\s\S]*; un: .*404/);
    expect(failures.map((f) => f.source)).toEqual(['ofac_sdn', 'un']);
    // The failed sources are asked nothing, so they prune nothing.
    expect(asked).toEqual([
      'ofac_consolidated',
      'eu',
      'uk',
      'bis_el',
      'bis_dpl',
      'bis_uvl',
      'bis_meu',
      'state_dtc',
      'state_acn',
      ...DOCUMENT_LISTS,
    ]);
    expect(reports.map((r) => r.source)).toEqual([
      'ofac_consolidated',
      'eu',
      'uk',
      'bis_el',
      'bis_dpl',
      'bis_uvl',
      'bis_meu',
      'state_dtc',
      'state_acn',
      ...DOCUMENT_LISTS,
    ]);
    expect(pages.flatMap((p) => p.records.map((r) => r.id))).toEqual([
      'ofac_consolidated:901',
      'eu:EU-1',
      'uk:UK-1',
      'bis_el:CSL-bis_el',
      'bis_dpl:CSL-bis_dpl',
      'bis_uvl:CSL-bis_uvl',
      'bis_meu:CSL-bis_meu',
      'state_dtc:CSL-state_dtc',
      'state_acn:CSL-state_acn',
      ...DOCUMENT_IDS.flatMap(([, ids]) => ids),
    ]);
    expect(pages.flatMap((p) => p.tombstones ?? [])).toEqual(['eu:GONE-1']);
  });

  it('names every source when every one fails', async () => {
    stubSourceFetch(new Map());
    const failures: SourceSyncFailure[] = [];
    const sync = createSanctionsSync({
      ...NO_MIRROR,
      onSourceFailed: (failure) => failures.push(failure),
    });
    const error = await drainSync(sync).then(
      () => undefined,
      (err: Error) => err,
    );
    expect(failures.map((f) => f.source)).toEqual([
      'ofac_sdn',
      'ofac_consolidated',
      'eu',
      'uk',
      'un',
      'bis_el',
      'bis_dpl',
      'bis_uvl',
      'bis_meu',
      'state_dtc',
      'state_acn',
      ...DOCUMENT_LISTS,
    ]);
    for (const source of failures.map((f) => f.source)) {
      expect(error?.message).toContain(`${source}: `);
    }
  });

  it('ends the whole run at once on a caller abort, reporting no source as failed', async () => {
    const controller = new AbortController();
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        requested.push(url);
        if (url === DEFAULT_SOURCE_URLS.euFsf) {
          // The caller gives up while EU is being requested, as a real fetch sees it.
          controller.abort();
          init?.signal?.throwIfAborted();
        }
        const body = SOURCE_BODIES.get(url) as string;
        return new Response(body, { status: 200 });
      }),
    );
    const reports: SourceSyncReport[] = [];
    const failures: SourceSyncFailure[] = [];
    const sync = createSanctionsSync({
      ...NO_MIRROR,
      onSourceReport: (report) => reports.push(report),
      onSourceFailed: (failure) => failures.push(failure),
    });

    const error = await drainSync(sync, controller.signal).then(
      () => undefined,
      (err: Error) => err,
    );

    expect(error).toBeDefined();
    expect(error?.message).not.toMatch(/Sanctions harvest failed/);
    expect(failures).toEqual([]);
    expect(reports.map((r) => r.source)).toEqual(['ofac_sdn', 'ofac_consolidated']);
    expect(requested).not.toContain(DEFAULT_SOURCE_URLS.ukSanctions);
    expect(requested).not.toContain(DEFAULT_SOURCE_URLS.unSc);
  });

  it("carries an OFAC party's stored programme fields on its pages, and applies the deferred block only on success", async () => {
    // SDN is cut before its programme block; Consolidated arrives whole.
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      `<Sanctions>${OFAC_REFS}<DistinctParties>${ofacParty('900', 'Stored Party')}${ofacParty('902', 'New Party')}</DistinctParties>`,
    );
    stubSourceFetch(bodies);
    const storedAsked: string[][] = [];
    const applied: [SourceCode, Record<string, unknown>, string[]][] = [];
    const pages: DrainedPage[] = [];
    const sync = createSanctionsSync({
      ...NO_MIRROR,
      pageSize: 1,
      // The mirror stores programme fields for 900 and nothing for the new 902.
      storedDeferredFields: async (ids) => {
        storedAsked.push([...ids]);
        return new Map(
          ids
            .filter((id) => id !== 'ofac_sdn:902')
            .map((id) => [id, { program: `STORED-${id}`, designationDate: '1990-01-02' }]),
        );
      },
      applyDeferredFields: async (source, fields, kept) => {
        applied.push([source, Object.fromEntries(fields), [...kept]]);
      },
    });
    try {
      for await (const page of sync({ signal: new AbortController().signal })) {
        pages.push({ records: page.records });
      }
    } catch {
      // SDN's truncation is the expected failure.
    }

    const rows = pages.flatMap((p) => p.records);
    expect(rows.filter((r) => r.source === 'ofac_sdn')).toMatchObject([
      { id: 'ofac_sdn:900', program: 'STORED-ofac_sdn:900', designation_date: '1990-01-02' },
      { id: 'ofac_sdn:902', program: null, designation_date: null },
    ]);
    // Only the deferring sources are asked for their stored fields, a page at a time.
    expect(storedAsked).toEqual([['ofac_sdn:900'], ['ofac_sdn:902'], ['ofac_consolidated:901']]);
    // The failed source applies no deferred block; the one that finished does,
    // over every party it kept.
    expect(applied).toEqual([
      [
        'ofac_consolidated',
        { '901': { program: 'PROG-CONS', designationDate: '1999-03-04' } },
        ['ofac_consolidated:901'],
      ],
    ]);
    // A source with no deferred block writes its own programme, untouched.
    expect(rows.find((r) => r.id === 'eu:EU-1')).toMatchObject({ program: 'EUPROG' });
  });
});

describe('createSanctionsSync — the run’s tail', () => {
  /** Drain a sync wired with `onHarvestEnd`, logging the tail and the run's end in the order they happen. */
  async function drainLogged(signal = new AbortController().signal) {
    const events: string[] = [];
    let outcomes: readonly HarvestOutcome[] | undefined;
    const sync = createSanctionsSync({
      ...NO_MIRROR,
      onHarvestEnd: async (recorded) => {
        events.push('tail');
        outcomes = recorded;
      },
    });
    const error = await drainSync(sync, signal).then(
      () => undefined,
      (err: Error) => err,
    );
    events.push(error ? 'threw' : 'returned');
    return { error, events, outcomes };
  }

  it('hands the tail every list’s outcome in harvest order, before the run’s failure is thrown', async () => {
    const bodies = new Map(SOURCE_BODIES);
    bodies.delete(DEFAULT_SOURCE_URLS.ukSanctions);
    stubSourceFetch(bodies);
    const { error, events, outcomes } = await drainLogged();

    expect(error?.message).toMatch(/Sanctions harvest failed for uk \(1 of 18 sources\)/);
    expect(events).toEqual(['tail', 'threw']);
    expect(outcomes?.map(({ source, status }) => [source, status])).toEqual(
      SOURCE_CODES.map((code) => [code, code === 'uk' ? 'failed' : 'harvested']),
    );
    for (const outcome of outcomes ?? []) {
      if (outcome.status === 'harvested') {
        expect(outcome.harvestedAt, outcome.source).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
      }
    }
  });

  it('runs the tail once after a run in which every list harvests', async () => {
    stubSourceFetch();
    const { error, events, outcomes } = await drainLogged();
    expect(error).toBeUndefined();
    expect(events).toEqual(['tail', 'returned']);
    expect(outcomes?.map((outcome) => outcome.status)).toEqual(SOURCE_CODES.map(() => 'harvested'));
  });

  it('runs the tail on a caller abort with the lists that finished, and never after a lost lease', async () => {
    const stopped = await drainLogged(
      stubFetchAbortedOn(SOURCE_BODIES, DEFAULT_SOURCE_URLS.euFsf).signal,
    );
    expect(stopped.error).toBeDefined();
    expect(stopped.events).toEqual(['tail', 'threw']);
    expect(stopped.outcomes?.map(({ source, status }) => [source, status])).toEqual([
      ['ofac_sdn', 'harvested'],
      ['ofac_consolidated', 'harvested'],
    ]);

    // The runner aborts the generator with the takeover as the EU document is requested.
    const lost = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === DEFAULT_SOURCE_URLS.euFsf) {
          lost.abort(conflict('Mirror sync lost its lease.', { reason: 'sync_lease_lost' }));
          init?.signal?.throwIfAborted();
        }
        return new Response(SOURCE_BODIES.get(url) as string, { status: 200 });
      }),
    );
    const taken = await drainLogged(lost.signal);
    expect(taken.error).toBeDefined();
    expect(taken.events).toEqual(['threw']);
  });
});

// ─── Completeness: a document must arrive whole before its source can prune ────

describe('sanctions harvest — document completeness', () => {
  it.each([
    ['eu', DEFAULT_SOURCE_URLS.euFsf, `<export>${EU_ENTITY}`, '</export>', 'eu:EU-1'],
    [
      'uk',
      DEFAULT_SOURCE_URLS.ukSanctions,
      `<Designations>${UK_DESIGNATION}`,
      '</Designations>',
      'uk:UK-1',
    ],
    [
      'un',
      DEFAULT_SOURCE_URLS.unSc,
      `<CONSOLIDATED_LIST><INDIVIDUALS>${UN_INDIVIDUAL}</INDIVIDUALS>`,
      '</CONSOLIDATED_LIST>',
      'un:UN-1',
    ],
    [
      'ofac_sdn',
      DEFAULT_SOURCE_URLS.ofacSdn,
      `<Sanctions>${OFAC_REFS}<DistinctParties>${ofacParty('900', 'OFAC SDN Person')}</DistinctParties>`,
      '</Sanctions>',
      'ofac_sdn:900',
    ],
  ] as const)(
    'fails a %s harvest whose document ends before its root closes, after its whole records',
    async (source, url, body, rootClose, expectedId) => {
      const bodies = new Map(SOURCE_BODIES);
      bodies.set(url, `<?xml version="1.0"?>\n${body}${rootClose}`);
      stubSourceFetch(bodies);
      expect(await harvestOutcome(source)).toEqual({ ids: [expectedId] });

      bodies.set(url, `<?xml version="1.0"?>\n${body}`);
      const truncated = await harvestOutcome(source);
      expect(truncated.ids).toEqual([expectedId]);
      expect(truncated.error).toMatch(/truncated/i);
    },
  );

  /** Serve the EU document as the given chunks, in order. */
  function serveEuChunks(chunks: string[]): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const feed = pushStream();
        for (const chunk of chunks) feed.push(chunk);
        feed.close();
        return new Response(feed.stream, { status: 200 });
      }),
    );
  }

  it('reads the root close across chunk boundaries, past trailing comments and whitespace', async () => {
    const head = [
      '<?xml version="1.0"?>\n<!-- generated -->\n<!DOCTYPE export>\n<ex',
      'port xmlns="http://eu.europa.ec/fpi/fsd/export" generationDate="2026-01-01">',
      EU_ENTITY,
      '</exp',
    ];
    serveEuChunks([...head, 'ort >', '\n<!-- end -->\n']);
    expect(await harvestOutcome('eu')).toEqual({ ids: ['eu:EU-1'] });

    serveEuChunks([...head, 'ort']);
    expect((await harvestOutcome('eu')).error).toMatch(/truncated/i);
  });

  it('accepts a self-closing root as a complete empty document, and fails an unclosed one', async () => {
    serveEuChunks(['<?xml version="1.0"?>\n<export generationDate="2026-01-01"/>\n']);
    expect(await harvestOutcome('eu')).toEqual({ ids: [] });

    serveEuChunks(['<?xml version="1.0"?>\n<export generationDate="2026-01-01">\n']);
    expect((await harvestOutcome('eu')).error).toMatch(/truncated/i);
  });

  it('closes the root only with an end tag of exactly its name', async () => {
    const open = '<?xml version="1.0"?>\n<a.b-c:root>';
    for (const end of ['</a.b-c:root>\n', '</a.b-c:root><!-- </other> -->']) {
      serveEuChunks([open, EU_ENTITY, end]);
      expect(await harvestOutcome('eu')).toEqual({ ids: ['eu:EU-1'] });
    }

    // A name that differs only where a pattern would be lenient (`.` as any
    // character), a longer name, and a root close written inside a trailing comment.
    for (const end of ['</aXb-c:root>', '</a.b-c:rootx>', '</other><!-- </a.b-c:root> -->']) {
      serveEuChunks([open, EU_ENTITY, end]);
      expect((await harvestOutcome('eu')).error).toMatch(/truncated/i);
    }
  });

  it('reads a prolog and an epilog of many comments without backtracking on them', async () => {
    // Each run is judged while it is still incomplete: the prolog before the root
    // tag has arrived, and an epilog cut inside a comment. A pattern that lets one
    // comment span several re-tries every split of the run, doubling per comment.
    const run = '<!-- c --><?pi x?>'.repeat(22);
    const doc = [`<?xml version="1.0"?>\n${run}`, `\n<export>${EU_ENTITY}</export>${run}`];

    serveEuChunks([...doc, '\n']);
    expect(await harvestOutcome('eu')).toEqual({ ids: ['eu:EU-1'] });

    serveEuChunks([...doc, '<!-- cut']);
    expect((await harvestOutcome('eu')).error).toMatch(/truncated/i);
  });

  it('accepts any length of trailing misc, and fails a cut inside a content section after a literal root close (#34)', async () => {
    const whole = `<?xml version="1.0"?>\n<export>${EU_ENTITY}</export>`;
    serveEuChunks([whole, '<!-- c --><?pi x?>'.repeat(1000), '\n']);
    expect(await harvestOutcome('eu')).toEqual({ ids: ['eu:EU-1'] });

    serveEuChunks([`<?xml version="1.0"?>\n<export>${EU_ENTITY}<!-- </export>`]);
    expect((await harvestOutcome('eu')).error).toMatch(/truncated/i);
  });

  it('fails a body that never opens an XML root element', async () => {
    serveEuChunks(['{"error":"service temporarily unavailable"}']);
    expect((await harvestOutcome('eu')).error).toMatch(/root element/i);
  });
});

// ─── Boundedness: records arrive before the document does ──────────────────────

describe('sanctions harvest — bounded memory', () => {
  it.each([
    ['eu', DEFAULT_SOURCE_URLS.euFsf, '<export>', EU_ENTITY, 'eu:EU-1'],
    ['uk', DEFAULT_SOURCE_URLS.ukSanctions, '<Designations>', UK_DESIGNATION, 'uk:UK-1'],
    ['un', DEFAULT_SOURCE_URLS.unSc, '<CONSOLIDATED_LIST><INDIVIDUALS>', UN_INDIVIDUAL, 'un:UN-1'],
    [
      'ofac_sdn',
      DEFAULT_SOURCE_URLS.ofacSdn,
      `<Sanctions>${OFAC_REFS}<DistinctParties>`,
      ofacParty('900', 'OFAC SDN Person'),
      'ofac_sdn:900',
    ],
  ] as const)(
    'emits a %s record before the response body ends',
    async (source, url, prologue, record, expectedId) => {
      const feed = pushStream();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) => {
          const requested =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (requested !== url) return new Response('not found', { status: 404 });
          return new Response(feed.stream, { status: 200 });
        }),
      );

      const ingester = buildSanctionsIngesters().find((i) => i.source === source);
      expect(ingester).toBeDefined();
      const iterator = ingester!.harvest(new AbortController().signal)[Symbol.asyncIterator]();
      const pending = iterator.next();
      feed.push(prologue);
      feed.push(record);

      // The tail of the document is never sent. A buffered parse cannot produce
      // anything here; a streaming one already has a complete record.
      const settled = await settledWithin(pending, 500);
      expect(settled).not.toBe(PENDING);
      expect((settled as IteratorResult<NormalizedDesignation>).value?.id).toBe(expectedId);

      feed.close();
      await iterator.return?.(undefined);
    },
  );

  it('emits the OFAC party before its programme block, and defers those fields', async () => {
    stubSourceFetch();
    const ingester = buildSanctionsIngesters().find((i) => i.source === 'ofac_sdn');
    const streamed = await collect(ingester!.harvest(new AbortController().signal));

    // The party is emitted before <SanctionsEntries> is read, so the programme
    // fields arrive on the deferred side, not on the streamed record.
    expect(streamed.map((d) => d.sourceEntryId)).toEqual(['900']);
    expect(streamed[0]?.program).toBeUndefined();
    expect(ingester!.deferredFields?.()).toEqual(
      new Map([['900', { program: 'PROG-SDN', designationDate: '1999-03-04' }]]),
    );
  });
});

// ─── The deferred join, end to end through the mirror ──────────────────────────

describe('OFAC deferred programme join', () => {
  let harness: SeededService | undefined;

  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
  });

  /** Run a full `init` sync against stubbed sources and read back a row. */
  async function syncAndRead(
    bodies: Map<string, string>,
  ): Promise<(id: string) => Record<string, unknown> | undefined> {
    stubSourceFetch(bodies);
    harness = await freshService();
    await harness.service.designations.runSync({
      mode: 'init',
      signal: new AbortController().signal,
    });
    const handle = await harness.service.designations.raw();
    const rows = handle
      .prepare<Record<string, unknown>>(
        `SELECT id, program, designation_date FROM designation ORDER BY id`,
      )
      .all();
    return (id) => rows.find((r) => r.id === id);
  }

  it('lands the programme fields on rows written before the block was read', async () => {
    const row = await syncAndRead(SOURCE_BODIES);
    expect(row('ofac_sdn:900')).toEqual({
      id: 'ofac_sdn:900',
      program: 'PROG-SDN',
      designation_date: '1999-03-04',
    });
    expect(row('ofac_consolidated:901')).toEqual({
      id: 'ofac_consolidated:901',
      program: 'PROG-CONS',
      designation_date: '1999-03-04',
    });
  });

  it('leaves a party with no programme entry null, and invents no row for an orphan entry', async () => {
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      `<Sanctions>${OFAC_REFS}
        <DistinctParties>
          ${ofacParty('900', 'Party With Programme')}
          ${ofacParty('910', 'Party Without Programme')}
        </DistinctParties>
        <SanctionsEntries>
          ${ofacEntry('900', 'PROG-SDN', '1999')}
          ${ofacEntry('999', 'ORPHAN', '2001')}
        </SanctionsEntries>
      </Sanctions>`,
    );
    const row = await syncAndRead(bodies);

    expect(row('ofac_sdn:900')?.program).toBe('PROG-SDN');
    // Published with no SanctionsEntry — both columns stay null rather than
    // inheriting a neighbour's programme.
    expect(row('ofac_sdn:910')).toEqual({
      id: 'ofac_sdn:910',
      program: null,
      designation_date: null,
    });
    // A programme entry for a profile the document never published as a party
    // patches nothing; an UPDATE cannot mint an entity with no identity.
    expect(row('ofac_sdn:999')).toBeUndefined();
  });

  /** An SDN document of `count` parties from ref 1000 up, each with its programme entry. */
  function manyPartyDocument(count: number, programmes = true): string {
    const refs = Array.from({ length: count }, (_, i) => String(1000 + i));
    const parties = refs.map((ref) => ofacParty(ref, `Party ${ref}`)).join('');
    const entries = programmes
      ? refs.map((ref) => ofacEntry(ref, 'PROG-SDN', '1999')).join('')
      : '';
    return `<Sanctions>${OFAC_REFS}<DistinctParties>${parties}</DistinctParties><SanctionsEntries>${entries}</SanctionsEntries></Sanctions>`;
  }

  /** Every `ofac_sdn` row's programme fields. */
  async function sdnProgrammes(): Promise<{ designation_date: unknown; program: unknown }[]> {
    const handle = await harness!.service.designations.raw();
    return handle
      .prepare<{ designation_date: unknown; program: unknown }>(
        `SELECT program, designation_date FROM designation WHERE source = 'ofac_sdn'`,
      )
      .all();
  }

  it('keeps the stored programme fields of an OFAC source whose harvest fails after committing pages', async () => {
    // More parties than one sync page, so whole pages land before the cut.
    const bodies = new Map(SOURCE_BODIES);
    const complete = manyPartyDocument(2_600);
    bodies.set(DEFAULT_SOURCE_URLS.ofacSdn, complete);
    await syncAndRead(bodies);
    expect(new Set((await sdnProgrammes()).map((r) => r.program))).toEqual(new Set(['PROG-SDN']));

    // The same document, cut before its programme block.
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      complete.slice(0, complete.indexOf('<SanctionsEntries>')),
    );
    stubSourceFetch(bodies);
    await expect(
      harness!.service.designations.runSync({
        mode: 'refresh',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/ofac_sdn/);

    const rows = await sdnProgrammes();
    expect(rows).toHaveLength(2_600);
    expect(
      rows.filter((r) => r.program !== 'PROG-SDN' || r.designation_date !== '1999-03-04'),
    ).toEqual([]);
  });

  it('clears the programme fields of a party whose programme entry is gone, once the harvest succeeds', async () => {
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(DEFAULT_SOURCE_URLS.ofacSdn, manyPartyDocument(3));
    await syncAndRead(bodies);
    expect((await sdnProgrammes()).map((r) => r.program)).toEqual([
      'PROG-SDN',
      'PROG-SDN',
      'PROG-SDN',
    ]);

    bodies.set(DEFAULT_SOURCE_URLS.ofacSdn, manyPartyDocument(3, false));
    stubSourceFetch(bodies);
    await harness!.service.designations.runSync({
      mode: 'refresh',
      signal: new AbortController().signal,
    });
    expect(await sdnProgrammes()).toEqual([
      { program: null, designation_date: null },
      { program: null, designation_date: null },
      { program: null, designation_date: null },
    ]);
  });

  it('lands the legal basis with the programme fields, and keeps it through a harvest that fails', async () => {
    /** The 900 row's deferred columns, legal basis included. */
    async function party(): Promise<Record<string, unknown> | undefined> {
      const handle = await harness!.service.designations.raw();
      return handle
        .prepare<Record<string, unknown>>(
          `SELECT program, legal_basis, designation_date FROM designation WHERE id = 'ofac_sdn:900'`,
        )
        .get();
    }
    const complete = `<Sanctions>${OFAC_REFS}
      <DistinctParties>${ofacParty('900', 'Party With Basis')}</DistinctParties>
      <SanctionsEntries>
        ${ofacEntry('900', 'RUSSIA-EO14024', '2022', OFAC_LIST_IDS.SDN, '92049')}
        ${ofacEntry('900', 'RUSSIA-EO14024', '2014', OFAC_LIST_IDS.CONS, '92049')}
      </SanctionsEntries>
    </Sanctions>`;
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(DEFAULT_SOURCE_URLS.ofacSdn, complete);
    await syncAndRead(bodies);
    const landed = {
      program: 'RUSSIA-EO14024',
      legal_basis: 'Executive Order 14024 (Russia)',
      // The SDN file dates the party from its SDN List entry, not the earlier
      // Consolidated List one.
      designation_date: '2022-03-04',
    };
    expect(await party()).toEqual(landed);

    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      complete.slice(0, complete.indexOf('<SanctionsEntries>')),
    );
    stubSourceFetch(bodies);
    await expect(
      harness!.service.designations.runSync({
        mode: 'refresh',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/ofac_sdn/);
    expect(await party()).toEqual(landed);
  });
});

// ─── rebuildSearchIndexes: bounded read of the designation table ───────────────────

function designation(
  source: SourceCode,
  entryId: string,
  primaryName: string,
  aliases: string[] = [],
): NormalizedDesignation {
  return {
    id: `${source}:${entryId}`,
    source,
    sourceEntryId: entryId,
    entityType: 'person',
    primaryName,
    payload: {
      aliases: aliases.map((name) => ({ name, nameType: 'aka' as const })),
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
    },
  };
}

describe('rebuildSearchIndexes', () => {
  let harness: SeededService | undefined;

  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
  });

  /**
   * More designations than one keyset slice holds, so the walk crosses slice
   * boundaries — where a cursor that failed to advance would loop, and one that
   * over-advanced would skip designations out of the index entirely.
   */
  const ACROSS_SLICES = 4500;

  function designationAt(i: number, aliases: string[] = []): NormalizedDesignation {
    return designation('un', `R${String(i).padStart(4, '0')}`, `Person Number ${i}`, aliases);
  }

  async function seed(
    makeDesignation = (i: number) => designationAt(i, [`Alias ${i}`]),
  ): Promise<SeededService> {
    harness = await freshService();
    const { service } = harness;
    // Open the empty auxiliary indexes first, then write only primary rows as
    // the mirror harvest does. The explicit rebuild projects the test corpus.
    await service.sourceCounts();
    await service.designations.store.applyBatch(
      Array.from({ length: ACROSS_SLICES }, (_, i) => toDesignationRow(makeDesignation(i))),
      [],
    );
    expect(await service.designations.store.count()).toBe(ACROSS_SLICES);
    return harness;
  }

  it('reindexes every designation and alias across slice boundaries, and is idempotent', async () => {
    const { service } = await seed();
    const handle = await service.designations.raw();
    const count = (): number =>
      handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${NAME_TABLE}`).get()?.n ?? 0;

    await service.rebuildSearchIndexes();
    expect(count()).toBe(ACROSS_SLICES * 2); // one primary + one alias per designation
    await service.rebuildSearchIndexes();
    expect(count()).toBe(ACROSS_SLICES * 2);

    // Every designation is indexed exactly twice — no slice skipped, none repeated.
    const perDesignation = handle
      .prepare<{ n: number; rows: number }>(
        `SELECT COUNT(*) AS rows, COUNT(DISTINCT designation_id) AS n FROM ${NAME_TABLE}`,
      )
      .get();
    expect(perDesignation).toEqual({ n: ACROSS_SLICES, rows: ACROSS_SLICES * 2 });

    const sample = handle
      .prepare<{ name: string; name_type: string }>(
        `SELECT name, name_type FROM ${NAME_TABLE} WHERE designation_id = 'un:R0007' ORDER BY name_type`,
      )
      .all();
    expect(sample).toEqual([
      { name: 'Alias 7', name_type: 'aka' },
      { name: 'Person Number 7', name_type: 'primary' },
    ]);
    // A designation from the last slice is indexed too.
    expect(
      handle
        .prepare<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${NAME_TABLE} WHERE designation_id = 'un:R${String(ACROSS_SLICES - 1).padStart(4, '0')}'`,
        )
        .get()?.n,
    ).toBe(2);
  });

  it('rebuilds the identifier index across slice boundaries, and is idempotent', async () => {
    const { service } = await seed((i) => {
      const d = designationAt(i);
      return {
        ...d,
        payload: { ...d.payload, identifiers: [{ type: 'Passport', value: `P-${i}` }] },
      };
    });
    const handle = await service.designations.raw();
    const rows = (): { keys: number; n: number } | undefined =>
      handle
        .prepare<{ keys: number; n: number }>(
          `SELECT COUNT(*) AS n, COUNT(DISTINCT key) AS keys FROM ${IDENTIFIER_TABLE}`,
        )
        .get();
    await service.rebuildSearchIndexes();
    expect(rows()).toEqual({ n: ACROSS_SLICES, keys: ACROSS_SLICES });
    await service.rebuildSearchIndexes();
    expect(rows()).toEqual({ n: ACROSS_SLICES, keys: ACROSS_SLICES });
    expect(
      handle
        .prepare(
          `SELECT designation_id, category, key, type, value FROM ${IDENTIFIER_TABLE} WHERE key = 'P4499'`,
        )
        .get(),
    ).toEqual({
      designation_id: 'un:R4499',
      category: 'passport',
      key: 'P4499',
      type: 'Passport',
      value: 'P-4499',
    });
  });

  it('reads the designation table in bounded slices', async () => {
    const { service } = await seed();
    const handle = (await service.designations.raw()) as SqliteHandle;
    const original = handle.prepare.bind(handle);
    const designationReads: string[] = [];
    handle.prepare = ((sql: string) => {
      if (/^\s*SELECT[\s\S]*FROM designation\b/i.test(sql)) designationReads.push(sql);
      return original(sql);
    }) as typeof handle.prepare;

    try {
      await service.rebuildSearchIndexes();
    } finally {
      handle.prepare = original;
    }

    // One prepared read, re-run per slice — so a single unbounded read would
    // have to be the only one, and the LIMIT assertion cannot pass trivially.
    expect(designationReads).toHaveLength(1);
    // An unbounded `SELECT … FROM designation` materializes the whole corpus.
    expect(designationReads.every((sql) => /\bLIMIT\b/i.test(sql))).toBe(true);
    expect(designationReads[0]).toMatch(/WHERE id > \?/);
  });
});

// ─── Per-list harvest outcomes (issue #88) ─────────────────────────────────────

/** Each CSL list's `source_last_updated`, as the staged trade.gov document publishes them. */
const CSL_LAST_UPDATED: Record<(typeof CSL_SOURCE_CODES)[number], string> = {
  bis_el: '2026-08-21T20:19:33+00:00',
  bis_dpl: '2026-04-28T12:39:28+00:00',
  bis_uvl: '2026-02-10T23:02:53+00:00',
  bis_meu: '2026-02-20T18:34:52+00:00',
  state_dtc: '2026-07-24T00:00:00+00:00',
  state_acn: '2026-10-02T14:20:52+00:00',
};

/** Every source's body, each dated the way its publisher dates it; `eu` sets the EU `generationDate`. */
function datedBodies(eu = '2026-10-23T17:05:43.888+02:00'): Map<string, string> {
  const issued = (day: number) =>
    `<Sanctions><DateOfIssue CalendarTypeID="1"><Year>2026</Year><Month>11</Month><Day>${day}</Day></DateOfIssue>`;
  return new Map([
    [
      DEFAULT_SOURCE_URLS.csl,
      JSON.stringify({
        results: CSL_RECORDS,
        offset: 0,
        total: CSL_RECORDS.length,
        sources_used: CSL_SOURCE_CODES.map((source) => ({
          source: SOURCE_LABELS[source],
          source_last_updated: CSL_LAST_UPDATED[source],
        })),
      }),
    ],
    [DEFAULT_SOURCE_URLS.ofacSdn, ofacDocument('SDN').replace('<Sanctions>', issued(18))],
    [DEFAULT_SOURCE_URLS.ofacConsolidated, ofacDocument('CONS').replace('<Sanctions>', issued(4))],
    [
      DEFAULT_SOURCE_URLS.euFsf,
      `<?xml version="1.0"?><export xmlns="http://eu.europa.ec/fpi/fsd/export" generationDate="${eu}" globalFileId="1">${EU_ENTITY}</export>`,
    ],
    [
      DEFAULT_SOURCE_URLS.ukSanctions,
      `<?xml version="1.0"?><Designations><DateGenerated>17/11/2026</DateGenerated>${UK_DESIGNATION}</Designations>`,
    ],
    [
      DEFAULT_SOURCE_URLS.unSc,
      `<?xml version="1.0"?><CONSOLIDATED_LIST dateGenerated="2026-11-19T00:00:03.388Z"><INDIVIDUALS>${UN_INDIVIDUAL}</INDIVIDUALS></CONSOLIDATED_LIST>`,
    ],
    ...DOCUMENT_BODIES,
  ]);
}

/** The publisher's date each list's {@link datedBodies} document carries, as `publishedAt` reports it. */
const PUBLISHED_AT: Record<SourceCode, string | undefined> = {
  ofac_sdn: '2026-11-18',
  ofac_consolidated: '2026-11-04',
  eu: '2026-10-23T17:05:43.888+02:00',
  uk: '2026-11-17',
  un: '2026-11-19T00:00:03.388Z',
  ...CSL_LAST_UPDATED,
  eu_833: '2024-06-25',
  ca: undefined,
  ca_terror: '2026-11-29',
  dhs_uflpa: '2026-10-28',
  dod_1260h: '2026-06-10',
  fincen_sm: undefined,
  mdb_debarred: undefined,
};

/** The sync state's `startedAt` — the run a refresh's outcomes are recorded under. */
async function runStartedAt(service: ScreeningService): Promise<string> {
  const { startedAt } = await service.designations.store.readState();
  expect(startedAt).toBeDefined();
  return startedAt as string;
}

/** A freshness row by source code. */
function row(freshness: SanctionsFreshness, code: SourceCode) {
  return freshness.sources.find((source) => source.code === code);
}

/** Run a sanctions sync, returning its error (or undefined when it resolved). */
async function syncError(
  service: ScreeningService,
  mode: 'init' | 'refresh',
  signal = new AbortController().signal,
): Promise<Error | undefined> {
  return service.syncSanctions(mode, signal).then(
    () => undefined,
    (err: Error) => err,
  );
}

describe('sanctionsFreshness — per-list harvest outcomes', () => {
  let harness: SeededService | undefined;
  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
  });

  it('reports nothing per list on a mirror no run has recorded, never refreshed or written by an earlier release', async () => {
    harness = await freshService();
    expect(await harness.service.sanctionsFreshness()).toEqual({
      lastRefresh: { status: 'pending' },
      sources: SOURCE_CODES.map((code) => ({ code })),
    });
    await harness.cleanup();

    // A seeded mirror stands in for one an earlier release wrote: complete, populated, no outcomes.
    harness = await seededService();
    expect(await harness.service.sanctionsFreshness()).toEqual({
      lastRefresh: { status: 'complete' },
      sources: SOURCE_CODES.map((code) => ({ code })),
    });
  });

  it("records every list's harvest and its document's own date after a run in which each succeeds", async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    expect(await syncError(harness.service, 'init')).toBeUndefined();
    const startedAt = await runStartedAt(harness.service);

    const freshness = await harness.service.sanctionsFreshness();
    expect(freshness.lastRefresh).toEqual({ status: 'complete', startedAt });
    expect(freshness.sources.map((source) => source.code)).toEqual([...SOURCE_CODES]);
    for (const source of freshness.sources) {
      expect(source.publishedAt, source.code).toBe(PUBLISHED_AT[source.code]);
      expect(source.lastHarvestedAt! >= startedAt, source.code).toBe(true);
      expect(source.lastHarvestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
  });

  it('keeps a failed list at its last harvest while the others advance, and names it in the failed refresh', async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    await syncError(harness.service, 'init');
    const before = await harness.service.sanctionsFreshness();
    const asOf = (await harness.service.sanctionsReadiness()).completedAt;

    // The next run: the UK document is gone, and the EU publishes a new one.
    const bodies = datedBodies('2026-11-20T09:00:00.000+01:00');
    bodies.delete(DEFAULT_SOURCE_URLS.ukSanctions);
    stubSourceFetch(bodies);
    expect((await syncError(harness.service, 'refresh'))?.message).toMatch(
      /Sanctions harvest failed for uk \(1 of 18 sources\)/,
    );
    const startedAt = await runStartedAt(harness.service);

    const after = await harness.service.sanctionsFreshness();
    expect(after.lastRefresh).toEqual({ status: 'error', startedAt, failedSources: ['uk'] });
    expect(row(after, 'uk')).toEqual(row(before, 'uk'));
    expect(row(after, 'uk')?.publishedAt).toBe('2026-11-17');
    for (const code of SOURCE_CODES.filter((c) => c !== 'uk')) {
      expect(row(after, code)!.lastHarvestedAt! >= startedAt, code).toBe(true);
    }
    expect(row(after, 'eu')?.publishedAt).toBe('2026-11-20T09:00:00.000+01:00');
    // The mirror's as-of is the last run in which every list refreshed.
    expect((await harness.service.sanctionsReadiness()).completedAt).toBe(asOf);
  });

  it("drops a list's publisher date when the document it is next harvested from carries none that reads", async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    await syncError(harness.service, 'init');
    const before = await harness.service.sanctionsFreshness();
    expect(row(before, 'eu')?.publishedAt).toBe(PUBLISHED_AT.eu);
    expect(row(before, 'uk')?.publishedAt).toBe(PUBLISHED_AT.uk);

    // The next run: the EU root carries no generationDate, and the UK header no date that reads.
    const bodies = datedBodies();
    const eu = bodies.get(DEFAULT_SOURCE_URLS.euFsf) as string;
    const uk = bodies.get(DEFAULT_SOURCE_URLS.ukSanctions) as string;
    bodies.set(DEFAULT_SOURCE_URLS.euFsf, eu.replace(/ generationDate="[^"]*"/, ''));
    bodies.set(
      DEFAULT_SOURCE_URLS.ukSanctions,
      uk.replace(
        '<DateGenerated>17/11/2026</DateGenerated>',
        '<DateGenerated>yesterday</DateGenerated>',
      ),
    );
    stubSourceFetch(bodies);
    expect(await syncError(harness.service, 'refresh')).toBeUndefined();
    const startedAt = await runStartedAt(harness.service);

    const after = await harness.service.sanctionsFreshness();
    for (const code of ['eu', 'uk'] as const) {
      expect(row(after, code)!.lastHarvestedAt! >= startedAt, code).toBe(true);
      expect(row(after, code), code).not.toHaveProperty('publishedAt');
    }
    for (const code of SOURCE_CODES.filter((c) => c !== 'eu' && c !== 'uk')) {
      expect(row(after, code)?.publishedAt, code).toBe(PUBLISHED_AT[code]);
    }
  });

  it('records a failure of the one CSL document for each of its six lists', async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    await syncError(harness.service, 'init');
    const before = await harness.service.sanctionsFreshness();

    const bodies = datedBodies();
    bodies.delete(DEFAULT_SOURCE_URLS.csl);
    stubSourceFetch(bodies);
    await syncError(harness.service, 'refresh');
    const startedAt = await runStartedAt(harness.service);

    const after = await harness.service.sanctionsFreshness();
    expect(after.lastRefresh).toEqual({
      status: 'error',
      startedAt,
      failedSources: [...CSL_SOURCE_CODES],
    });
    for (const code of CSL_SOURCE_CODES) expect(row(after, code)).toEqual(row(before, code));
    expect(row(after, 'un')!.lastHarvestedAt! >= startedAt).toBe(true);
  });

  it('serves the last finished run per list while a refresh runs, beside that run’s start', async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    await syncError(harness.service, 'init');
    const before = await harness.service.sanctionsFreshness();

    // Hold the EU document open, so the refresh is mid-run when it is read.
    const bodies = datedBodies('2026-11-20T09:00:00.000+01:00');
    const eu = pushStream();
    let euRequested: () => void = () => {};
    const requested = new Promise<void>((resolve) => {
      euRequested = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === DEFAULT_SOURCE_URLS.euFsf) {
          euRequested();
          return new Response(eu.stream, { status: 200 });
        }
        return new Response(bodies.get(url) as string, { status: 200 });
      }),
    );
    const refresh = syncError(harness.service, 'refresh');
    await requested;

    const during = await harness.service.sanctionsFreshness();
    expect(during.lastRefresh).toEqual({
      status: 'in_progress',
      startedAt: await runStartedAt(harness.service),
    });
    // The OFAC lists have already finished in this run; nothing is recorded until it ends.
    expect(during.sources).toEqual(before.sources);

    eu.push(bodies.get(DEFAULT_SOURCE_URLS.euFsf) as string);
    eu.close();
    expect(await refresh).toBeUndefined();
    expect(row(await harness.service.sanctionsFreshness(), 'eu')?.publishedAt).toBe(
      '2026-11-20T09:00:00.000+01:00',
    );
  });

  it.each([
    ['every list harvests', undefined, undefined],
    ['the UK document is gone', DEFAULT_SOURCE_URLS.ukSanctions, ['uk']],
  ] as const)(
    'reads in_progress until the run’s index rebuild commits, then that run’s outcomes, when %s',
    async (_case, missing, failedSources) => {
      harness = await freshService();
      stubSourceFetch(datedBodies());
      await syncError(harness.service, 'init');
      const before = await harness.service.sanctionsFreshness();
      // A second connection opened before the run: a long-running server beside the refresh process.
      const reader = buildScreeningService();
      try {
        expect((await reader.sanctionsFreshness()).sources).toEqual(before.sources);

        const bodies = datedBodies('2026-11-20T09:00:00.000+01:00');
        if (missing) bodies.delete(missing);
        stubSourceFetch(bodies);
        const { held, release } = holdRebuild(harness.service);
        const refresh = syncError(harness.service, 'refresh');
        await held;
        // Every list has finished; neither the outcomes nor the final state are recorded yet.
        const state = await harness.service.designations.store.readState();
        expect(state.status).toBe('in_progress');
        const startedAt = state.startedAt as string;
        for (const view of [harness.service, reader]) {
          expect(await view.sanctionsFreshness()).toEqual({
            lastRefresh: { status: 'in_progress', startedAt },
            sources: before.sources,
          });
        }

        release();
        const error = await refresh;
        if (missing) expect(error?.message).toMatch(/Sanctions harvest failed for uk \(1 of 18/);
        else expect(error).toBeUndefined();
        for (const view of [harness.service, reader]) {
          const after = await view.sanctionsFreshness();
          expect(after.lastRefresh).toEqual(
            failedSources
              ? { status: 'error', startedAt, failedSources }
              : { status: 'complete', startedAt },
          );
          for (const code of SOURCE_CODES) {
            if (code === 'uk' && failedSources) expect(row(after, code)).toEqual(row(before, code));
            else expect(row(after, code)!.lastHarvestedAt! >= startedAt, code).toBe(true);
          }
        }
      } finally {
        await reader.close();
      }
    },
  );

  it('records the lists a caller abort let finish, none as failed, and nothing for the rest', async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    await syncError(harness.service, 'init');
    const before = await harness.service.sanctionsFreshness();

    const controller = stubFetchAbortedOn(datedBodies(), DEFAULT_SOURCE_URLS.euFsf);
    expect(await syncError(harness.service, 'refresh', controller.signal)).toBeDefined();
    const startedAt = await runStartedAt(harness.service);

    const after = await harness.service.sanctionsFreshness();
    expect(after.lastRefresh).toEqual({ status: 'error', startedAt, failedSources: [] });
    for (const code of ['ofac_sdn', 'ofac_consolidated'] as const) {
      expect(row(after, code)!.lastHarvestedAt! >= startedAt, code).toBe(true);
    }
    for (const code of SOURCE_CODES.filter((c) => !c.startsWith('ofac_'))) {
      expect(row(after, code), code).toEqual(row(before, code));
    }
  });

  it('records each run under its own start alone: a list a later run never reached keeps the earlier run’s attempt', async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    await syncError(harness.service, 'init');

    // The first refresh fails OFAC Consolidated and the UK.
    const failing = datedBodies();
    failing.delete(DEFAULT_SOURCE_URLS.ofacConsolidated);
    failing.delete(DEFAULT_SOURCE_URLS.ukSanctions);
    stubSourceFetch(failing);
    expect((await syncError(harness.service, 'refresh'))?.message).toMatch(
      /Sanctions harvest failed for ofac_consolidated, uk \(2 of 18 sources\)/,
    );
    const firstRun = await runStartedAt(harness.service);
    const afterFirst = await harness.service.sanctionsFreshness();

    // The second refresh harvests both OFAC lists; its caller ends it as the EU document is requested.
    const controller = stubFetchAbortedOn(datedBodies(), DEFAULT_SOURCE_URLS.euFsf);
    expect(await syncError(harness.service, 'refresh', controller.signal)).toBeDefined();
    const secondRun = await runStartedAt(harness.service);
    expect(secondRun).not.toBe(firstRun);

    const after = await harness.service.sanctionsFreshness();
    expect(after.lastRefresh).toEqual({ status: 'error', startedAt: secondRun, failedSources: [] });
    expect(row(after, 'ofac_consolidated')!.lastHarvestedAt! >= secondRun).toBe(true);
    expect(row(after, 'uk')).toEqual(row(afterFirst, 'uk'));

    const handle = (await harness.service.designations.raw()) as SqliteHandle;
    const attempts = new Map(
      handle
        .prepare<{ attempt_started_at: string; attempt_status: string; source: string }>(
          `SELECT source, attempt_started_at, attempt_status FROM ${SOURCE_HARVEST_TABLE}`,
        )
        .all()
        .map(({ source, ...attempt }) => [source, attempt]),
    );
    for (const code of ['ofac_sdn', 'ofac_consolidated'] as const) {
      expect(attempts.get(code), code).toEqual({
        attempt_started_at: secondRun,
        attempt_status: 'harvested',
      });
    }
    expect(attempts.get('uk')).toEqual({ attempt_started_at: firstRun, attempt_status: 'failed' });
    for (const code of SOURCE_CODES.filter((c) => !c.startsWith('ofac_') && c !== 'uk')) {
      expect(attempts.get(code), code).toEqual({
        attempt_started_at: firstRun,
        attempt_status: 'harvested',
      });
    }
  });

  it('records nothing for a run that lost its lease, and the next run carries none of its outcomes', async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    await syncError(harness.service, 'init');
    const before = await harness.service.sanctionsFreshness();
    const leases = harness.service.designations.store.syncLease;
    if (!leases) throw new Error('The SQLite store must provide a sync lease.');

    /**
     * The first refresh harvests OFAC SDN and fails OFAC Consolidated. As it
     * requests the EU document its lease has lapsed (the claim reads a clock a day
     * on) and another process takes it over, so the EU page's commit is refused.
     */
    const bodies = datedBodies();
    bodies.delete(DEFAULT_SOURCE_URLS.ofacConsolidated);
    let releaseTakeover: (() => Promise<void>) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === DEFAULT_SOURCE_URLS.euFsf) {
          const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
          try {
            const takeover = await leases.claim('takeover', 60_000);
            if (takeover) releaseTakeover = () => leases.release(takeover);
          } finally {
            clock.mockRestore();
          }
        }
        const body = bodies.get(url);
        return body === undefined
          ? new Response('not found', { status: 404 })
          : new Response(body, { status: 200 });
      }),
    );
    expect(await syncError(harness.service, 'refresh')).toMatchObject({
      data: { reason: 'sync_lease_lost' },
    });
    expect(releaseTakeover).toBeDefined();
    await releaseTakeover?.();
    expect((await harness.service.sanctionsFreshness()).sources).toEqual(before.sources);

    // The next refresh: its caller ends it as the first document is requested, before any list finishes.
    const controller = stubFetchAbortedOn(bodies, DEFAULT_SOURCE_URLS.ofacSdn);
    expect(await syncError(harness.service, 'refresh', controller.signal)).toBeDefined();
    const startedAt = await runStartedAt(harness.service);

    expect(await harness.service.sanctionsFreshness()).toEqual({
      lastRefresh: { status: 'error', startedAt },
      sources: before.sources,
    });
  });

  it('names no failed list for a failed run no outcome was recorded under, such as one an earlier release made', async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    await syncError(harness.service, 'init');
    const before = await harness.service.sanctionsFreshness();
    const state = await harness.service.designations.store.readState();

    // What an earlier release's failed refresh leaves: the error state of a run this table never saw.
    await harness.service.designations.store.writeState({
      ...state,
      status: 'error',
      mode: 'refresh',
      startedAt: '2099-01-01T00:00:00.000Z',
      error: 'Sanctions harvest failed for uk (1 of 18 sources)',
    });

    // A server starting on the mirror that run left: its open rebuilds the name index under this state.
    await harness.service.close();
    const reopened = buildScreeningService();
    try {
      expect(await reopened.sanctionsFreshness()).toEqual({
        lastRefresh: { status: 'error', startedAt: '2099-01-01T00:00:00.000Z' },
        sources: before.sources,
      });
    } finally {
      await reopened.close();
    }
  });

  it('marks no list harvested, and reads the run failed with no list named, when its index rebuild fails', async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    await syncError(harness.service, 'init');
    const before = await harness.service.sanctionsFreshness();
    const asOf = (await harness.service.sanctionsReadiness()).completedAt;

    // Break the rebuild's first statement: its transaction then rolls back whole.
    const handle = (await harness.service.designations.raw()) as SqliteHandle;
    handle.exec(`DROP TRIGGER ${NAME_TABLE}_supplement_ai`);
    stubSourceFetch(datedBodies('2026-11-20T09:00:00.000+01:00'));
    expect((await syncError(harness.service, 'refresh'))?.message).toMatch(/no such trigger/);
    const startedAt = await runStartedAt(harness.service);

    expect(await harness.service.sanctionsFreshness()).toEqual({
      lastRefresh: { status: 'error', startedAt },
      sources: before.sources,
    });
    expect((await harness.service.sanctionsReadiness()).completedAt).toBe(asOf);
  });
});

// ─── The run's own index rebuild, under its lease (issue #100) ─────────────────

describe('the index rebuild a run ends with', () => {
  let harness: SeededService | undefined;
  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
  });

  /** A refreshed mirror: init, then a refresh with `missing` answered 404. */
  async function refreshed(missing?: string): Promise<SeededService> {
    const state = await freshService();
    stubSourceFetch(datedBodies());
    expect(await syncError(state.service, 'init')).toBeUndefined();
    const bodies = datedBodies('2026-11-20T09:00:00.000+01:00');
    if (missing) bodies.delete(missing);
    stubSourceFetch(bodies);
    await syncError(state.service, 'refresh');
    return state;
  }

  /** Leave marks only an index rebuild erases: the EU designation's names gone, one identifier row added. */
  function markIndexes(handle: SqliteHandle): void {
    handle.prepare(`DELETE FROM ${NAME_TABLE} WHERE designation_id = 'eu:EU-1'`).run();
    handle
      .prepare(
        `INSERT INTO ${IDENTIFIER_TABLE} (designation_id, category, key, type, value) VALUES ('un:UN-1', 'passport', 'MARK100', 'Passport', 'MARK 100')`,
      )
      .run();
  }

  /** The marks {@link markIndexes} left, as `handle` reads them. */
  function marks(handle: SqliteHandle): { euNames: number | undefined; mark: number | undefined } {
    return {
      euNames: handle
        .prepare<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${NAME_TABLE} WHERE designation_id = 'eu:EU-1'`,
        )
        .get()?.n,
      mark: handle
        .prepare<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${IDENTIFIER_TABLE} WHERE key = 'MARK100'`,
        )
        .get()?.n,
    };
  }

  it.each([
    ['every list harvests', undefined],
    ['the UK document is gone', DEFAULT_SOURCE_URLS.ukSanctions],
  ] as const)(
    'rebuilds neither index on a first open after a finished run, when %s',
    async (_case, missing) => {
      harness = await refreshed(missing);
      expect((await harness.service.designations.store.readState()).status).toBe(
        missing ? 'error' : 'complete',
      );
      markIndexes((await harness.service.designations.raw()) as SqliteHandle);

      // A process starting on the mirror the run left.
      const reader = buildScreeningService();
      try {
        await reader.sourceCounts();
        expect(marks((await reader.designations.raw()) as SqliteHandle)).toEqual({
          euNames: 0,
          mark: 1,
        });
      } finally {
        await reader.close();
      }
    },
  );

  it.each([
    ['every list harvests', undefined, undefined],
    ['the UK document is gone', DEFAULT_SOURCE_URLS.ukSanctions, ['uk']],
  ] as const)(
    'reads in_progress in a process whose first open lands after the last list and before the rebuild commits, and in the refreshing one, when %s',
    async (_case, missing, failedSources) => {
      harness = await freshService();
      stubSourceFetch(datedBodies());
      await syncError(harness.service, 'init');
      const before = await harness.service.sanctionsFreshness();
      const asOf = (await harness.service.sanctionsReadiness()).completedAt;

      const bodies = datedBodies('2026-11-20T09:00:00.000+01:00');
      if (missing) bodies.delete(missing);
      stubSourceFetch(bodies);
      const { held, release } = holdRebuild(harness.service);
      const refresh = syncError(harness.service, 'refresh');
      await held;
      const startedAt = await runStartedAt(harness.service);

      // A process starting on the mirror now (a server, `mirror verify`).
      const reader = buildScreeningService();
      try {
        for (const view of [reader, harness.service]) {
          expect(await view.sanctionsFreshness()).toEqual({
            lastRefresh: { status: 'in_progress', startedAt },
            sources: before.sources,
          });
          expect((await view.sanctionsReadiness()).completedAt).toBe(asOf);
        }
        // Every list has finished; a run killed here leaves the mirror reading as running.
        expect((await harness.service.designations.store.readState()).status).toBe('in_progress');

        release();
        const error = await refresh;
        if (missing) expect(error?.message).toMatch(/Sanctions harvest failed for uk \(1 of 18/);
        else expect(error).toBeUndefined();
        for (const view of [reader, harness.service]) {
          const after = await view.sanctionsFreshness();
          expect(after.lastRefresh).toEqual(
            failedSources
              ? { status: 'error', startedAt, failedSources }
              : { status: 'complete', startedAt },
          );
          for (const code of SOURCE_CODES) {
            if (code === 'uk' && failedSources) expect(row(after, code)).toEqual(row(before, code));
            else expect(row(after, code)!.lastHarvestedAt! >= startedAt, code).toBe(true);
          }
          // The as-of moves with a run in which every list harvested, once its indexes serve it.
          const { completedAt } = await view.sanctionsReadiness();
          if (missing) expect(completedAt).toBe(asOf);
          else expect(completedAt! > asOf!).toBe(true);
        }
      } finally {
        await reader.close();
      }
    },
  );

  it('keeps a first init from reading ready before its index rebuild commits', async () => {
    harness = await freshService();
    stubSourceFetch(datedBodies());
    const { held, release } = holdRebuild(harness.service);
    const init = syncError(harness.service, 'init');
    await held;

    const handle = (await harness.service.designations.raw()) as SqliteHandle;
    const indexed = (id: string) =>
      handle
        .prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${NAME_TABLE} WHERE designation_id = ?`)
        .get(id)?.n;
    // Every list is stored, but the name index serves none of it yet.
    expect(await harness.service.designations.store.count()).toBeGreaterThan(0);
    expect(indexed('eu:EU-1')).toBe(0);
    const reader = buildScreeningService();
    try {
      for (const view of [harness.service, reader]) {
        expect(await view.sanctionsReady()).toBe(false);
        expect((await view.sanctionsReadiness()).ready).toBe(false);
      }

      release();
      expect(await init).toBeUndefined();
      expect(await reader.sanctionsReady()).toBe(true);
      const screened = await reader.screenName(
        {
          query: 'Offline EU Person',
          entityType: 'any',
          matchMode: 'strict',
          sources: [...SOURCE_CODES],
          limit: 25,
        },
        createMockContext(),
      );
      expect(screened.hits.map((hit) => `${hit.source}:${hit.sourceEntryId}`)).toContain('eu:EU-1');
    } finally {
      await reader.close();
    }
  });
});

describe('OFAC ProfileRelationship sync and bidirectional queries (issue #106)', () => {
  let harness: SeededService | undefined;

  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
  });

  const REL_REFS = `<ReferenceValueSets>
    <AliasTypeValues><AliasType ID="1403">Name</AliasType></AliasTypeValues>
    <ListValues><List ID="1550">SDN List</List><List ID="91512">Consolidated List</List></ListValues>
    <PartySubTypeValues><PartySubType ID="3" PartyTypeID="2">Unknown</PartySubType></PartySubTypeValues>
    <RelationTypeValues>
      <RelationType ID="15003" Symmetrical="false">Owned or Controlled By</RelationType>
      <RelationType ID="92122" Symmetrical="false">Property in the interest of</RelationType>
      <RelationType ID="15001" Symmetrical="false">Providing support to</RelationType>
    </RelationTypeValues>
  </ReferenceValueSets>`;

  function ofacWithRelationships(
    listId: string,
    parties: readonly [string, string][],
    relationships: string,
  ): string {
    return `<?xml version="1.0" encoding="utf-8"?><Sanctions>
      ${REL_REFS}
      <DistinctParties>${parties.map(([id, name]) => ofacParty(id, name)).join('')}</DistinctParties>
      <ProfileRelationships>${relationships}</ProfileRelationships>
      <SanctionsEntries>${parties.map(([id]) => ofacEntry(id, 'PROG', '2024', listId)).join('')}</SanctionsEntries>
    </Sanctions>`;
  }

  it('stores SDN and Consolidated relationships independently even when relationship IDs overlap', async () => {
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      ofacWithRelationships(
        OFAC_LIST_IDS.SDN,
        [
          ['46972', 'NS ANTARCTIC'],
          ['34741', 'JOINT STOCK COMPANY SOVCOMFLOT'],
        ],
        `<ProfileRelationship ID="79" From-ProfileID="46972" To-ProfileID="34741" RelationTypeID="92122" Former="false" />`,
      ),
    );
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacConsolidated,
      ofacWithRelationships(
        OFAC_LIST_IDS.CONS,
        [
          ['19652', 'GAZPROM SUBSIDIARY'],
          ['17250', 'PUBLIC JOINT STOCK COMPANY GAZPROM'],
        ],
        `<ProfileRelationship ID="79" From-ProfileID="19652" To-ProfileID="17250" RelationTypeID="15003" Former="false" />`,
      ),
    );
    stubSourceFetch(bodies);
    harness = await freshService();
    await harness.service.syncSanctions('init', new AbortController().signal);

    const handle = await harness.service.designations.raw();
    const count = handle
      .prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${DESIGNATION_RELATIONSHIP_TABLE}`)
      .get()?.n;
    expect(count).toBe(2);

    expect(await harness.service.getDesignationRelationships('ofac_sdn', '46972')).toEqual({
      total: 1,
      relationships: [
        {
          direction: 'from',
          type: 'Property in the interest of',
          entryId: '34741',
          name: 'JOINT STOCK COMPANY SOVCOMFLOT',
          former: false,
        },
      ],
    });
    expect(await harness.service.getDesignationRelationships('ofac_consolidated', '17250')).toEqual(
      {
        total: 1,
        relationships: [
          {
            direction: 'to',
            type: 'Owned or Controlled By',
            entryId: '19652',
            name: 'GAZPROM SUBSIDIARY',
            former: false,
          },
        ],
      },
    );
  });

  it('replaces a source on successful refresh and preserves stored relationships on harvest failure', async () => {
    const initialSdn = ofacWithRelationships(
      OFAC_LIST_IDS.SDN,
      [
        ['10', 'Alpha Vessel'],
        ['20', 'Beta Owner'],
        ['30', 'Gamma Partner'],
      ],
      `<ProfileRelationship ID="100" From-ProfileID="10" To-ProfileID="20" RelationTypeID="92122" Former="false" />`,
    );
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(DEFAULT_SOURCE_URLS.ofacSdn, initialSdn);
    stubSourceFetch(bodies);
    harness = await freshService();
    await harness.service.syncSanctions('init', new AbortController().signal);
    expect((await harness.service.getDesignationRelationships('ofac_sdn', '10')).total).toBe(1);

    // Truncated SDN harvest fails — stored SDN relationships must survive intact.
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      initialSdn.slice(0, initialSdn.indexOf('<SanctionsEntries>')),
    );
    stubSourceFetch(bodies);
    await expect(
      harness.service.syncSanctions('refresh', new AbortController().signal),
    ).rejects.toThrow(/ofac_sdn/);
    expect(await harness.service.getDesignationRelationships('ofac_sdn', '10')).toEqual({
      total: 1,
      relationships: [
        {
          direction: 'from',
          type: 'Property in the interest of',
          entryId: '20',
          name: 'Beta Owner',
          former: false,
        },
      ],
    });

    // Successful refresh replaces old edge 100 with new edge 101.
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      ofacWithRelationships(
        OFAC_LIST_IDS.SDN,
        [
          ['10', 'Alpha Vessel'],
          ['20', 'Beta Owner'],
          ['30', 'Gamma Partner'],
        ],
        `<ProfileRelationship ID="101" From-ProfileID="10" To-ProfileID="30" RelationTypeID="15001" Former="true" />`,
      ),
    );
    stubSourceFetch(bodies);
    await harness.service.syncSanctions('refresh', new AbortController().signal);
    expect(await harness.service.getDesignationRelationships('ofac_sdn', '10')).toEqual({
      total: 1,
      relationships: [
        {
          direction: 'from',
          type: 'Providing support to',
          entryId: '30',
          name: 'Gamma Partner',
          former: true,
        },
      ],
    });

    // Empty ProfileRelationships clears stored edges for that source.
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      ofacWithRelationships(
        OFAC_LIST_IDS.SDN,
        [
          ['10', 'Alpha Vessel'],
          ['20', 'Beta Owner'],
          ['30', 'Gamma Partner'],
        ],
        '',
      ),
    );
    stubSourceFetch(bodies);
    await harness.service.syncSanctions('refresh', new AbortController().signal);
    expect(await harness.service.getDesignationRelationships('ofac_sdn', '10')).toEqual({
      total: 0,
      relationships: [],
    });
  });

  it('preserves stored OFAC relationships when MAX_PRUNE_SHARE withholds removal on a partial document', async () => {
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      ofacWithRelationships(
        OFAC_LIST_IDS.SDN,
        [
          ['10', 'Alpha Vessel'],
          ['20', 'Beta Owner'],
          ['30', 'Gamma Partner'],
        ],
        `<ProfileRelationship ID="100" From-ProfileID="10" To-ProfileID="20" RelationTypeID="92122" Former="false" />`,
      ),
    );
    stubSourceFetch(bodies);
    harness = await freshService();
    await harness.service.syncSanctions('init', new AbortController().signal);
    expect((await harness.service.getDesignationRelationships('ofac_sdn', '10')).total).toBe(1);

    // A well-formed partial document dropping 2 of 3 stored designations (> MAX_PRUNE_SHARE)
    // withholds pruning; stored relationships for retained designations must not be wiped.
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      ofacWithRelationships(OFAC_LIST_IDS.SDN, [['30', 'Gamma Partner']], ''),
    );
    stubSourceFetch(bodies);
    await harness.service.syncSanctions('refresh', new AbortController().signal);
    expect(await harness.service.getDesignationRelationships('ofac_sdn', '10')).toEqual({
      total: 1,
      relationships: [
        {
          direction: 'from',
          type: 'Property in the interest of',
          entryId: '20',
          name: 'Beta Owner',
          former: false,
        },
      ],
    });
  });

  it('orders bidirectional edges deterministically and drops edges whose peer designation is absent', async () => {
    const bodies = new Map(SOURCE_BODIES);
    bodies.set(
      DEFAULT_SOURCE_URLS.ofacSdn,
      ofacWithRelationships(
        OFAC_LIST_IDS.SDN,
        [
          ['50', 'Hub Corp'],
          ['9', 'Nine Co'],
          ['100', 'Hundred Co'],
        ],
        [
          // Incoming former=false
          `<ProfileRelationship ID="20" From-ProfileID="100" To-ProfileID="50" RelationTypeID="15003" Former="false" />`,
          `<ProfileRelationship ID="10" From-ProfileID="9" To-ProfileID="50" RelationTypeID="15003" Former="false" />`,
          // Outgoing former=true
          `<ProfileRelationship ID="30" From-ProfileID="50" To-ProfileID="9" RelationTypeID="15003" Former="true" />`,
          // Outgoing former=false, two types and numeric entryIds
          `<ProfileRelationship ID="40" From-ProfileID="50" To-ProfileID="100" RelationTypeID="15003" Former="false" />`,
          `<ProfileRelationship ID="41" From-ProfileID="50" To-ProfileID="9" RelationTypeID="92122" Former="false" />`,
          `<ProfileRelationship ID="42" From-ProfileID="50" To-ProfileID="9" RelationTypeID="15003" Former="false" />`,
          // Missing peer designation 99999 — dropped by inner join
          `<ProfileRelationship ID="50" From-ProfileID="50" To-ProfileID="99999" RelationTypeID="15003" Former="false" />`,
        ].join(''),
      ),
    );
    stubSourceFetch(bodies);
    harness = await freshService();
    await harness.service.syncSanctions('init', new AbortController().signal);

    const all = await harness.service.getDesignationRelationships('ofac_sdn', '50');
    expect(all.total).toBe(6);
    expect(all.relationships).toEqual([
      {
        direction: 'from',
        type: 'Owned or Controlled By',
        entryId: '9',
        name: 'Nine Co',
        former: false,
      },
      {
        direction: 'from',
        type: 'Owned or Controlled By',
        entryId: '100',
        name: 'Hundred Co',
        former: false,
      },
      {
        direction: 'from',
        type: 'Property in the interest of',
        entryId: '9',
        name: 'Nine Co',
        former: false,
      },
      {
        direction: 'from',
        type: 'Owned or Controlled By',
        entryId: '9',
        name: 'Nine Co',
        former: true,
      },
      {
        direction: 'to',
        type: 'Owned or Controlled By',
        entryId: '9',
        name: 'Nine Co',
        former: false,
      },
      {
        direction: 'to',
        type: 'Owned or Controlled By',
        entryId: '100',
        name: 'Hundred Co',
        former: false,
      },
    ]);

    const page1 = await harness.service.getDesignationRelationships('ofac_sdn', '50', {
      limit: 2,
      offset: 0,
    });
    const page2 = await harness.service.getDesignationRelationships('ofac_sdn', '50', {
      limit: 2,
      offset: 2,
    });
    const page3 = await harness.service.getDesignationRelationships('ofac_sdn', '50', {
      limit: 2,
      offset: 4,
    });
    expect(page1.total).toBe(6);
    expect([...page1.relationships, ...page2.relationships, ...page3.relationships]).toEqual(
      all.relationships,
    );
  });
});
