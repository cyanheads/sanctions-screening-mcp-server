/**
 * @fileoverview A sanctions refresh removes designations its source stopped
 * publishing (issue #30), and only when that source's document arrived and
 * parsed to completion; and a source that fails no longer stops the sources
 * after it (issue #32). Drives the real harvest → `runSync` → name-index path
 * (`syncSanctions`, the one every caller runs) with every source served by fake
 * responses at the fetch boundary, then reads the result back through the mirror
 * and through the `sanctions_get_designation`, `sanctions_screen_name`, and
 * `sanctions_list_sources` tools — `structuredContent` and `content[]` both.
 *
 * Each boundary case (a failing, truncated, or zero-record source) runs in the
 * same cycle as a source that does prune, so its "nothing removed" assertion is
 * measured against a sync that is demonstrably pruning.
 * @module tests/integration/refresh-pruning.test
 */

import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type ErrorContract, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SOURCE_URLS, resetServerConfig } from '@/config/server-config.js';
import { sourcesResource } from '@/mcp-server/resources/definitions/sources.resource.js';
import type { SourcesPayload } from '@/mcp-server/tools/definitions/_shared.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { listSourcesTool } from '@/mcp-server/tools/definitions/list-sources.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { NAME_TABLE } from '@/services/screening/schema.js';
import { SOURCE_CODES, type SourceCode } from '@/services/screening/types.js';
import { cslDocument } from '../services/_csl-fixture.js';
import { DOCUMENT_BODIES } from '../services/_documents/all.js';
import { CA_SHIP, caDocument } from '../services/_documents/ca.js';
import { responses as uflpaResponses } from '../services/_documents/dhs_uflpa.js';
import {
  annex,
  euText,
  REQUIRED_ANNEXES,
  row,
  table,
  VERSIONS_URL,
  versionsAnswer,
} from '../services/_documents/eu_833.js';
import {
  BLANK,
  dated,
  FOOTNOTES,
  fincenPage,
  row as fincenRow,
  HEADER,
  MEXC_GLOBAL,
} from '../services/_documents/fincen_sm.js';
import { MDB_ROW, mdbDocument } from '../services/_documents/mdb_debarred.js';
import { emptyGlobalService, type SeededService } from '../services/_helpers.js';
import type { XmlSource } from '../services/_lookup-corpus.js';

// ─── Feeds ─────────────────────────────────────────────────────────────────────

/** `[entryId, "Given Family"]` per published designation, by source. */
type Corpus = Record<XmlSource, [string, string][]>;

const BASELINE: Corpus = {
  ofac_sdn: [
    ['SDN-1', 'Alder Quill'],
    ['SDN-2', 'Birch Rook'],
  ],
  ofac_consolidated: [['CONS-1', 'Cedar Wren']],
  eu: [
    ['EU-1', 'Dahlia Finch'],
    ['EU-2', 'Elm Heron'],
  ],
  uk: [
    ['UK-1', 'Fern Lark'],
    ['UK-2', 'Gorse Kite'],
  ],
  un: [
    ['UN-1', 'Hazel Crane'],
    ['UN-2', 'Iris Plover'],
  ],
};

const URLS: Record<XmlSource, string> = {
  ofac_sdn: DEFAULT_SOURCE_URLS.ofacSdn,
  ofac_consolidated: DEFAULT_SOURCE_URLS.ofacConsolidated,
  eu: DEFAULT_SOURCE_URLS.euFsf,
  uk: DEFAULT_SOURCE_URLS.ukSanctions,
  un: DEFAULT_SOURCE_URLS.unSc,
};

function split(name: string): [string, string] {
  const at = name.indexOf(' ');
  return [name.slice(0, at), name.slice(at + 1)];
}

/** Render one source's published document, in that source's own schema. */
function document(source: XmlSource, entries: [string, string][]): string {
  const prolog = '<?xml version="1.0" encoding="utf-8"?>\n';
  switch (source) {
    case 'ofac_sdn':
    case 'ofac_consolidated':
      return `${prolog}<sdnList>${entries
        .map(([id, name]) => {
          const [first, last] = split(name);
          return `<sdnEntry><uid>${id}</uid><firstName>${first}</firstName><lastName>${last}</lastName><sdnType>Individual</sdnType></sdnEntry>`;
        })
        .join('')}</sdnList>`;
    case 'eu':
      return `${prolog}<export>${entries
        .map(
          ([id, name]) =>
            `<sanctionEntity logicalId="${id}"><subjectType code="person"/><nameAlias wholeName="${name}" strong="true"/></sanctionEntity>`,
        )
        .join('')}</export>`;
    case 'uk':
      return `${prolog}<Designations>${entries
        .map(
          ([id, name]) =>
            `<Designation><UniqueID>${id}</UniqueID><IndividualEntityShip>Individual</IndividualEntityShip><Names><Name><Name6>${name}</Name6><NameType>Primary Name</NameType></Name></Names></Designation>`,
        )
        .join('')}</Designations>`;
    case 'un':
      return `${prolog}<CONSOLIDATED_LIST><INDIVIDUALS>${entries
        .map(([id, name]) => {
          const [first, second] = split(name);
          return `<INDIVIDUAL><DATAID>${id}</DATAID><FIRST_NAME>${first}</FIRST_NAME><SECOND_NAME>${second}</SECOND_NAME></INDIVIDUAL>`;
        })
        .join('')}</INDIVIDUALS></CONSOLIDATED_LIST>`;
  }
}

/** A source's response body, or `404` for a source whose request fails. */
type Feed = string | 404;

/** Every source serving its baseline document, with `overrides` replacing some. */
function feeds(overrides: Partial<Record<SourceCode, Feed>> = {}): Map<string, Feed> {
  const out = new Map<string, Feed>();
  for (const source of Object.keys(URLS) as XmlSource[]) {
    out.set(URLS[source], overrides[source] ?? document(source, BASELINE[source]));
  }
  out.set(DEFAULT_SOURCE_URLS.csl, cslDocument());
  for (const [url, body] of DOCUMENT_BODIES) out.set(url, body);
  return out;
}

/** The baseline corpus of `source` minus the named entry ids. */
function without(source: XmlSource, ...ids: string[]): string {
  return document(
    source,
    BASELINE[source].filter(([id]) => !ids.includes(id)),
  );
}

/** Serve `bodies` at the fetch boundary; returns the URLs requested, in order. */
function serve(bodies: Map<string, Feed>): string[] {
  const requested: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      const body = bodies.get(url);
      if (body === undefined || body === 404) return new Response('not found', { status: 404 });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/xml' } });
    }),
  );
  return requested;
}

// ─── Harness ───────────────────────────────────────────────────────────────────

let harness: SeededService;

beforeEach(async () => {
  harness = await emptyGlobalService();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await harness.cleanup();
});

/** One sync cycle over `bodies`, through the sync-then-rebuild path every caller runs. */
async function cycle(mode: 'init' | 'refresh', bodies: Map<string, Feed>): Promise<void> {
  serve(bodies);
  await harness.service.syncSanctions(mode, new AbortController().signal);
}

/** A cycle whose sync is expected to fail; the name index is rebuilt all the same. */
async function failingCycle(bodies: Map<string, Feed>): Promise<void> {
  serve(bodies);
  await expect(
    harness.service.syncSanctions('refresh', new AbortController().signal),
  ).rejects.toThrow();
}

async function storedIds(): Promise<string[]> {
  const handle = await harness.service.designations.raw();
  return handle
    .prepare<{ id: string }>('SELECT id FROM designation ORDER BY id')
    .all()
    .map((r) => r.id);
}

async function indexedNames(designationId: string): Promise<string[]> {
  const handle = await harness.service.designations.raw();
  return handle
    .prepare<{ name: string }>(`SELECT name FROM ${NAME_TABLE} WHERE designation_id = ?`)
    .all(designationId)
    .map((r) => r.name);
}

async function counts(): Promise<Record<string, number>> {
  return Object.fromEntries(
    (await harness.service.sourceCounts()).map((s) => [s.code, s.recordCount]),
  );
}

const BASELINE_COUNTS = {
  ofac_sdn: 2,
  ofac_consolidated: 1,
  eu: 2,
  uk: 2,
  un: 2,
  bis_el: 1,
  bis_dpl: 1,
  bis_uvl: 1,
  bis_meu: 1,
  state_dtc: 1,
  state_acn: 1,
  eu_833: 5,
  ca: 2,
  ca_terror: 2,
  dhs_uflpa: 3,
  dod_1260h: 1,
  fincen_sm: 1,
  mdb_debarred: 1,
};

const ctxFor = <const E extends readonly ErrorContract[] | undefined>(errors: E) =>
  createMockContext({ errors });

/** Screen a name through the tool: its structured hits and its rendered text. */
async function screen(name: string): Promise<{
  hits: { id: string; matchedName: string; matchType: string }[];
  ids: string[];
  text: string;
}> {
  const result = await screenNameTool.handler(
    screenNameTool.input.parse({ name }),
    ctxFor(screenNameTool.errors),
  );
  const text = (screenNameTool.format?.(result) ?? [])
    .map((block) => ('text' in block ? block.text : ''))
    .join('\n');
  const hits = result.hits.map((h) => ({
    id: `${h.source}:${h.sourceEntryId}`,
    matchedName: h.matchedName,
    matchType: h.matchType,
  }));
  return { hits, ids: hits.map((h) => h.id), text };
}

function getDesignation(source: SourceCode, entryId: string) {
  return getDesignationTool.handler(
    getDesignationTool.input.parse({ source, entryId }),
    ctxFor(getDesignationTool.errors),
  );
}

// ─── Pruning ───────────────────────────────────────────────────────────────────

describe('refresh removes designations a source stopped publishing', () => {
  it('drops a delisted designation from the mirror, the name index, and both tools', async () => {
    await cycle('init', feeds());
    expect((await screen('Iris Plover')).ids).toContain('un:UN-2');
    expect(await indexedNames('un:UN-2')).toEqual(['Iris Plover']);

    await cycle('refresh', feeds({ un: without('un', 'UN-2') }));

    expect(await storedIds()).not.toContain('un:UN-2');
    expect(await indexedNames('un:UN-2')).toEqual([]);
    await expect(getDesignation('un', 'UN-2')).rejects.toMatchObject({
      data: { reason: 'designation_not_found' },
    });
    const screened = await screen('Iris Plover');
    expect(screened.ids).not.toContain('un:UN-2');
    expect(screened.text).not.toContain('Iris Plover');
    expect(screened.text).not.toContain('UN-2');

    // Only the delisted row went: the source's other row and every other source stay.
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, un: 1 });
    expect((await getDesignation('un', 'UN-1')).primaryName).toBe('Hazel Crane');
    expect((await harness.service.sanctionsReadiness()).total).toBe(29);
  });

  it('never surfaces a pruned designation, even before the name index is rebuilt', async () => {
    await cycle('init', feeds());

    serve(feeds({ eu: without('eu', 'EU-2') }));
    await harness.service.designations.runSync({
      mode: 'refresh',
      signal: new AbortController().signal,
    });

    expect((await screen('Elm Heron')).ids).not.toContain('eu:EU-2');
  });

  it('removes a stored designation the source now publishes only in a form the ingest rejects', async () => {
    await cycle('init', feeds());

    // UK-2 is still published, but its name arrives as a lossy-decode artifact
    // (U+FFFD), which the ingest drops as unusable.
    const rejectedForm = document('uk', BASELINE.uk).replace(
      '<Name6>Gorse Kite</Name6>',
      `<Name6>Gorse K${String.fromCharCode(0xfffd)}te</Name6>`,
    );
    await cycle('refresh', feeds({ uk: rejectedForm }));

    expect(await storedIds()).not.toContain('uk:UK-2');
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, uk: 1 });
  });

  it('prunes, then re-admits the same id when a later cycle publishes it again', async () => {
    await cycle('init', feeds());

    await cycle('refresh', feeds({ ofac_sdn: without('ofac_sdn', 'SDN-2') }));
    expect(await storedIds()).not.toContain('ofac_sdn:SDN-2');
    expect((await screen('Birch Rook')).ids).not.toContain('ofac_sdn:SDN-2');

    await cycle('refresh', feeds());
    expect(await storedIds()).toContain('ofac_sdn:SDN-2');
    expect(await indexedNames('ofac_sdn:SDN-2')).toEqual(['Birch Rook']);
    expect((await screen('Birch Rook')).ids).toContain('ofac_sdn:SDN-2');
    expect(await counts()).toEqual(BASELINE_COUNTS);
  });

  it('prunes several sources in one cycle, each against its own document', async () => {
    await cycle('init', feeds());

    await cycle(
      'refresh',
      feeds({ ofac_sdn: without('ofac_sdn', 'SDN-1'), eu: without('eu', 'EU-1') }),
    );

    const ids = await storedIds();
    expect(ids).not.toContain('ofac_sdn:SDN-1');
    expect(ids).not.toContain('eu:EU-1');
    expect(ids).toContain('ofac_sdn:SDN-2');
    expect(ids).toContain('eu:EU-2');
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, ofac_sdn: 1, eu: 1 });
  });

  it('prunes on a re-init over a populated mirror too', async () => {
    await cycle('init', feeds());
    await cycle('init', feeds({ uk: without('uk', 'UK-1') }));

    expect(await storedIds()).not.toContain('uk:UK-1');
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, uk: 1 });
  });
});

// ─── Sources that must prune nothing ───────────────────────────────────────────

describe('a source whose document did not fully arrive prunes nothing', () => {
  it('keeps every row of a source whose request fails', async () => {
    await cycle('init', feeds());

    // SDN (harvested first) drops SDN-2 and prunes; UK then fails outright.
    await failingCycle(feeds({ ofac_sdn: without('ofac_sdn', 'SDN-2'), uk: 404 }));

    const ids = await storedIds();
    expect(ids).not.toContain('ofac_sdn:SDN-2');
    expect(ids).toContain('uk:UK-1');
    expect(ids).toContain('uk:UK-2');
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, ofac_sdn: 1 });
  });

  it('fails the harvest of a truncated document and keeps the rows it never reached', async () => {
    await cycle('init', feeds());

    // A cleanly closed response that ends mid-document: EU-1 arrives whole,
    // EU-2's record and the closing </export> never do.
    const euDocument = document('eu', BASELINE.eu);
    const truncated = euDocument.slice(0, euDocument.indexOf('Elm Heron'));
    await failingCycle(feeds({ ofac_sdn: without('ofac_sdn', 'SDN-1'), eu: truncated }));

    const ids = await storedIds();
    expect(ids).not.toContain('ofac_sdn:SDN-1');
    expect(ids).toContain('eu:EU-1');
    expect(ids).toContain('eu:EU-2');
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, ofac_sdn: 1 });
  });

  it('keeps every row of a source whose complete document yields no accepted record', async () => {
    await cycle('init', feeds());

    // A well-formed document whose only entry has no identifier — zero accepted.
    const noAccepted =
      '<?xml version="1.0"?><export><sanctionEntity><nameAlias wholeName="Nameless Only" strong="true"/></sanctionEntity></export>';
    await cycle(
      'refresh',
      feeds({ ofac_sdn: without('ofac_sdn', 'SDN-2'), eu: noAccepted, un: document('un', []) }),
    );

    expect(await counts()).toEqual({ ...BASELINE_COUNTS, ofac_sdn: 1 });
  });

  it('keeps every row of a source whose complete document collapsed below half its stored list', async () => {
    await cycle('init', feeds());

    // EU's whole, well-formed document now carries one new designation and
    // neither stored one: removing both would take two of its three rows.
    await cycle(
      'refresh',
      feeds({
        ofac_sdn: without('ofac_sdn', 'SDN-2'),
        eu: document('eu', [['EU-3', 'Juniper Stork']]),
      }),
    );

    const ids = await storedIds();
    expect(ids).not.toContain('ofac_sdn:SDN-2');
    expect(ids).toEqual(expect.arrayContaining(['eu:EU-1', 'eu:EU-2', 'eu:EU-3']));
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, ofac_sdn: 1, eu: 3 });
    expect((await screen('Elm Heron')).ids).toContain('eu:EU-2');
  });
});

// ─── A failing source does not stall the others (issue #32) ────────────────────

/** The Consolidated feed with CONS-1 published under one alias. */
function consolidatedWithAlias(alias: string): string {
  const [first, last] = split(alias);
  return `<?xml version="1.0" encoding="utf-8"?>\n<sdnList><sdnEntry><uid>CONS-1</uid><firstName>Cedar</firstName><lastName>Wren</lastName><sdnType>Individual</sdnType><akaList><aka><category>strong</category><firstName>${first}</firstName><lastName>${last}</lastName></aka></akaList></sdnEntry></sdnList>`;
}

describe('a failing source does not stop the sources after it', () => {
  it('refreshes every other source, rebuilds the name index, and names the failed source', async () => {
    await cycle('init', feeds({ ofac_consolidated: consolidatedWithAlias('Tayr Quillon') }));
    expect((await screen('Tayr Quillon')).hits).toContainEqual({
      id: 'ofac_consolidated:CONS-1',
      matchedName: 'Tayr Quillon',
      matchType: 'exact',
    });
    const initAsOf = (await harness.service.sanctionsReadiness()).completedAt;

    // Issue #32's repro: Consolidated renames an alias, EU's request fails, and UN
    // (harvested after EU) delists UN-2.
    const requested = serve(
      feeds({
        ofac_consolidated: consolidatedWithAlias('Zorvexkal Quillon'),
        eu: 404,
        un: without('un', 'UN-2'),
      }),
    );
    await expect(
      harness.service.syncSanctions('refresh', new AbortController().signal),
    ).rejects.toThrow(/Sanctions harvest failed for eu \(1 of 18 sources\)[\s\S]*eu: .*404/);

    // The sources after the failure were requested and refreshed.
    expect(requested).toEqual([
      URLS.ofac_sdn,
      URLS.ofac_consolidated,
      URLS.eu,
      URLS.uk,
      URLS.un,
      DEFAULT_SOURCE_URLS.csl,
      ...DOCUMENT_BODIES.keys(),
    ]);
    expect(await storedIds()).not.toContain('un:UN-2');
    // The failed source kept every row and pruned nothing.
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, un: 1 });

    // The name index follows the committed rows: the added alias is an exact hit
    // and the removed one no longer matches anything.
    const added = await screen('Zorvexkal Quillon');
    expect(added.hits[0]).toEqual({
      id: 'ofac_consolidated:CONS-1',
      matchedName: 'Zorvexkal Quillon',
      matchType: 'exact',
    });
    expect(added.text).toContain('**Matched on:** "Zorvexkal Quillon"');
    const removed = await screen('Tayr Quillon');
    expect(removed.hits.map((h) => h.matchedName)).not.toContain('Tayr Quillon');
    expect(removed.text).not.toContain('**Matched on:** "Tayr Quillon"');
    expect(await indexedNames('ofac_consolidated:CONS-1')).toEqual([
      'Cedar Wren',
      'Zorvexkal Quillon',
    ]);

    // The run is recorded as failed, naming the source; the mirror's as-of stays
    // at the last run in which every source refreshed.
    const readiness = await harness.service.sanctionsReadiness();
    expect(readiness).toMatchObject({ ready: true, status: 'error', completedAt: initAsOf });
    expect(readiness.error).toMatch(/\beu: /);
    const sources = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      ctxFor(listSourcesTool.errors),
    );
    expect(sources.sanctionsAsOf).toBe(initAsOf);
    const sourcesText = (listSourcesTool.format?.(sources) ?? [])
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n');
    expect(sourcesText).toContain(`(as of ${initAsOf})`);

    // The next run in which every source refreshes advances it.
    await cycle(
      'refresh',
      feeds({ ofac_consolidated: consolidatedWithAlias('Zorvexkal Quillon') }),
    );
    const next = await harness.service.sanctionsReadiness();
    expect(next.status).toBe('complete');
    expect(next.completedAt).not.toBe(initAsOf);
  });

  it('names every failed source when the first and the last both fail', async () => {
    await cycle('init', feeds());

    await expect(
      (async () => {
        serve(feeds({ ofac_sdn: 404, uk: without('uk', 'UK-2'), un: 404 }));
        await harness.service.syncSanctions('refresh', new AbortController().signal);
      })(),
    ).rejects.toThrow(
      /failed for ofac_sdn, un \(2 of 18 sources\)[\s\S]*ofac_sdn: .*404[\s\S]*; un: .*404/,
    );

    // UK, between the two failures, refreshed and pruned; the failed sources kept everything.
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, uk: 1 });
  });

  it('leaves a first init with a failed source not ready, with every other source loaded and indexed', async () => {
    serve(feeds({ uk: 404 }));
    await expect(
      harness.service.syncSanctions('init', new AbortController().signal),
    ).rejects.toThrow(/\buk: /);

    expect(await harness.service.sanctionsReady()).toBe(false);
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, uk: 0 });
    expect(await indexedNames('un:UN-1')).toEqual(['Hazel Crane']);
    await expect(
      screenNameTool.handler(
        screenNameTool.input.parse({ name: 'Hazel Crane' }),
        ctxFor(screenNameTool.errors),
      ),
    ).rejects.toMatchObject({ data: { reason: 'mirror_not_ready' } });
  });

  it('ends the run at once on a caller abort, as a cancellation that names no source', async () => {
    await cycle('init', feeds());
    const initAsOf = (await harness.service.sanctionsReadiness()).completedAt;

    const controller = new AbortController();
    const requested: string[] = [];
    const bodies = feeds({ ofac_sdn: without('ofac_sdn', 'SDN-2') });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        requested.push(url);
        if (url === URLS.eu) {
          controller.abort();
          init?.signal?.throwIfAborted();
        }
        return new Response(bodies.get(url) as string, { status: 200 });
      }),
    );

    const error = await harness.service.syncSanctions('refresh', controller.signal).then(
      () => undefined,
      (err: Error) => err,
    );
    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(error?.message).not.toMatch(/Sanctions harvest failed/);
    expect(requested).toEqual([URLS.ofac_sdn, URLS.ofac_consolidated, URLS.eu]);
    // What landed before the abort stands, and the index was rebuilt from it.
    expect(await counts()).toEqual({ ...BASELINE_COUNTS, ofac_sdn: 1 });
    expect(await indexedNames('ofac_sdn:SDN-2')).toEqual([]);
    expect((await harness.service.sanctionsReadiness()).completedAt).toBe(initAsOf);
  });
});

// ─── #152: Net-shrinkage pruning for whole-document lists ─────────────────────

function caScheduleXml(schedule: string, count: number): string {
  const people = Array.from({ length: count - 1 }, (_, idx) => ({
    Country: 'Russia / Russie',
    TitleOrShipType: 'Official',
    LastName: 'Testov',
    GivenName: `Person${idx + 1}`,
    Aliases: `Alias${idx + 1} Testov`,
    DateOfBirthOrShipBuildDate: '1970-01-01',
    Schedule: schedule,
    Item: String(idx + 1),
    DateOfListing: '2026-01-01',
  }));
  return caDocument([{ ...CA_SHIP, Schedule: schedule, Item: String(count) }, ...people]);
}

describe('whole-document lists bound net shrinkage on relabel (#152)', () => {
  it('replaces a relabelled Canadian list shrinking 100 -> 99 in one refresh with zero withheld', async () => {
    const first = feeds();
    first.set(DEFAULT_SOURCE_URLS.caSanctions, caScheduleXml('1, Part 1', 100));
    await cycle('init', first);
    expect((await counts()).ca).toBe(100);

    const relabelled = feeds();
    relabelled.set(DEFAULT_SOURCE_URLS.caSanctions, caScheduleXml('1, Part 1A', 99));
    await cycle('refresh', relabelled);

    expect((await counts()).ca).toBe(99);
    const sources = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      ctxFor(listSourcesTool.errors),
    );
    expect(sources.coverageNotice).toBeUndefined();
    const hits = await screen('Person2 Testov');
    expect(hits.ids.filter((id) => id.startsWith('ca:'))).toEqual(['ca:russia-1-part-1a-2']);
  });

  it('still withholds a whole-document list shrinking past 50% (100 -> 49) and recovers on 100', async () => {
    const first = feeds();
    first.set(DEFAULT_SOURCE_URLS.caSanctions, caScheduleXml('1, Part 1', 100));
    await cycle('init', first);

    const shrunk = feeds();
    shrunk.set(DEFAULT_SOURCE_URLS.caSanctions, caScheduleXml('1, Part 1A', 49));
    await cycle('refresh', shrunk);

    expect((await counts()).ca).toBe(149);
    const sources = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      ctxFor(listSourcesTool.errors),
    );
    expect(sources.coverageNotice).toBe(
      'ca still holds 100 entries that its latest document leaves out, kept because they were more than half of the list, so a match on ca may be an earlier copy under another ID or a party it no longer lists.',
    );
    const screenResult = await runToolContract(screenNameTool, {
      name: 'Person2 Testov',
      sources: ['ca'],
    });
    expect((screenResult.structuredContent as { notice?: string }).notice).toContain(
      'an earlier copy under another ID or a party it no longer lists',
    );

    const recovered = feeds();
    recovered.set(DEFAULT_SOURCE_URLS.caSanctions, caScheduleXml('1, Part 1A', 100));
    await cycle('refresh', recovered);
    expect((await counts()).ca).toBe(100);
    const after = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      ctxFor(listSourcesTool.errors),
    );
    expect(after.coverageNotice).toBeUndefined();
  });
});

// ─── A version of a list older than the one stored ─────────────────────────────

describe('a text older than the stored one never replaces it', () => {
  /** Every feed, with Regulation 833/2014 as consolidated on `date` and `banks` in Annex XIV. */
  function consolidated(date: `${string}-${string}-${string}`, banks: readonly string[]) {
    const [year, month, day] = date.split('-');
    const bodies = feeds();
    bodies.set(
      VERSIONS_URL,
      versionsAnswer({ [`02014R0833-${year}${month}${day}`]: '/newest-text' }),
    );
    bodies.set(
      `${DEFAULT_SOURCE_URLS.euPublicationsBase}/newest-text`,
      euText(
        Object.values({
          ...REQUIRED_ANNEXES,
          XIV: annex(
            'XIV',
            'List of legal persons, entities and bodies referred to in article 5h',
            table(
              row('Name of the legal person, entity or body', 'Date of application'),
              ...banks.map((bank) => row(bank, '12 March 2022')),
            ),
          ),
        }),
        `02014R0833 — EN — ${day}.${month}.${year} — 036.001`,
      ),
    );
    return bodies;
  }
  const banksStored = async () =>
    (await storedIds()).filter((id) => id.startsWith('eu_833:annex-xiv-'));
  async function listed() {
    const { sources } = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      ctxFor(listSourcesTool.errors),
    );
    return sources.find(({ code }) => code === 'eu_833');
  }

  it('keeps the stored entries and date, says the list is behind, and loads the next text as new', async () => {
    await cycle('init', consolidated('2024-12-17', ['Kept Bank', 'Added Bank']));
    const stored = await listed();
    expect(stored?.publishedAt).toBe('2024-12-17');

    // The lookup leaves the newest version out, and the text before it had another bank.
    const older = consolidated('2024-06-25', ['Kept Bank', 'Removed Bank']);
    older.set(URLS.un, without('un', 'UN-2'));
    serve(older);
    await expect(
      harness.service.syncSanctions('refresh', new AbortController().signal),
    ).rejects.toThrow(
      /failed for eu_833 \(1 of \d+ sources\).*dated 2024-06-25, older than the stored one, dated 2024-12-17/,
    );
    expect(await banksStored()).toEqual([
      'eu_833:annex-xiv-added-bank',
      'eu_833:annex-xiv-kept-bank',
    ]);
    expect(await listed()).toEqual(stored);
    // Every other list was refreshed.
    expect(await storedIds()).not.toContain('un:UN-2');

    const found = await runToolContract(screenNameTool, {
      name: 'Added Bank',
      sources: ['eu_833'],
    });
    expect(found.structuredContent).toMatchObject({
      hits: [{ sourceEntryId: 'annex-xiv-added-bank' }],
      notice: expect.stringMatching(/^eu_833 was last harvested .* did not complete/),
    });

    await cycle('refresh', consolidated('2024-12-17', ['Kept Bank', 'Added Bank', 'Late Bank']));
    expect(await banksStored()).toHaveLength(3);
    await cycle('refresh', consolidated('2025-02-25', ['Kept Bank']));
    expect(await banksStored()).toEqual(['eu_833:annex-xiv-kept-bank']);
    expect((await listed())?.publishedAt).toBe('2025-02-25');
  });
});

// ─── A list that the release before did not know ───────────────────────────────

describe('a mirror written before the Criminal Code list was read', () => {
  /** The mirror as a release that does not know `ca_terror` leaves it after a complete run. */
  async function loadedWithout(): Promise<void> {
    await cycle('init', feeds());
    const handle = await harness.service.designations.raw();
    handle.exec("DELETE FROM designation WHERE source = 'ca_terror'");
    handle.exec("DELETE FROM source_harvest WHERE source = 'ca_terror'");
    await harness.service.rebuildSearchIndexes();
  }
  const NOT_SEARCHED = 'ca_terror has no stored entries, so it was not searched.';
  const noticeFor = async (input: { name: string; sources?: SourceCode[] }) => {
    const { structuredContent } = await runToolContract(screenNameTool, input);
    return (structuredContent as { notice?: string }).notice ?? '';
  };
  const sources = async () =>
    listSourcesTool.handler(listSourcesTool.input.parse({}), ctxFor(listSourcesTool.errors));

  it('answers, says that the list was not searched, and loads it on the next refresh', async () => {
    await loadedWithout();
    expect(await noticeFor({ name: 'Iris Plover' })).toContain(NOT_SEARCHED);
    expect(await sources()).toMatchObject({
      sanctionsReady: true,
      coverageNotice: expect.stringContaining('No records are loaded for ca_terror, so'),
    });

    await cycle('refresh', feeds());
    expect(await noticeFor({ name: 'Iris Plover' })).not.toContain('ca_terror');
    expect(await counts()).toEqual(BASELINE_COUNTS);
    expect((await screen('James Nolan Mason')).hits).toEqual([
      { id: 'ca_terror:1304746', matchedName: 'James Nolan Mason', matchType: 'exact' },
    ]);
  });

  it('keeps every other list current when a refresh fails on this one alone', async () => {
    await loadedWithout();
    const refused = feeds({ un: without('un', 'UN-2') });
    refused.set(DEFAULT_SOURCE_URLS.caTerror, 404);
    serve(refused);
    await expect(
      harness.service.syncSanctions('refresh', new AbortController().signal),
    ).rejects.toThrow(/failed for ca_terror \(1 of 18 sources\)[\s\S]*ca_terror: .*404/);

    expect(await counts()).toEqual({ ...BASELINE_COUNTS, un: 1, ca_terror: 0 });
    expect(await sources()).toMatchObject({
      sanctionsReady: true,
      lastRefresh: { status: 'error', failedSources: ['ca_terror'] },
    });
    expect(await noticeFor({ name: 'Iris Plover' })).toContain(NOT_SEARCHED);
    const others = SOURCE_CODES.filter((code) => code !== 'ca_terror');
    expect(await noticeFor({ name: 'Hazel Crane', sources: others })).not.toMatch(
      /ca_terror|did not complete/,
    );
  });

  it('keeps its entries when a later document cannot be read', async () => {
    await cycle('init', feeds());
    const damaged = feeds();
    damaged.set(
      DEFAULT_SOURCE_URLS.caTerror,
      (DOCUMENT_BODIES.get(DEFAULT_SOURCE_URLS.caTerror) as string).replace('Mason)', 'Mason'),
    );
    serve(damaged);
    await expect(
      harness.service.syncSanctions('refresh', new AbortController().signal),
    ).rejects.toThrow(/ca_terror: ca_terror: an item has a bracket with no partner: James Mason/);
    expect(await counts()).toEqual(BASELINE_COUNTS);
    expect(await noticeFor({ name: 'James Mason', sources: ['ca_terror'] })).toMatch(
      /^ca_terror was last harvested .* did not complete/,
    );
  });
});

// ─── #159: Local file: copy dating, fromLocalCopy, and unchanged-copy staleness ─

describe('local file: copies date from mtime, flag fromLocalCopy, and fail when unchanged (#159)', () => {
  let copyDir: string;

  beforeEach(async () => {
    copyDir = await mkdtemp(join(tmpdir(), 'local-copy-159-'));
  });

  afterEach(async () => {
    delete process.env.CA_SANCTIONS_URL;
    delete process.env.CA_TERROR_URL;
    delete process.env.DHS_UFLPA_URL;
    delete process.env.FINCEN_SM_URL;
    delete process.env.MDB_DEBARRED_URL;
    resetServerConfig();
    await rm(copyDir, { recursive: true, force: true });
  });

  const OLD_DATE = '2026-03-01T12:00:00.000Z';
  const OLD_TIME = new Date(OLD_DATE);

  async function writeCopy(name: string, content: string, at: Date = OLD_TIME): Promise<string> {
    const filePath = join(copyDir, name);
    await writeFile(filePath, content, 'utf8');
    await utimes(filePath, at, at);
    return filePath;
  }

  it.each([
    [
      'ca',
      'CA_SANCTIONS_URL',
      'ca-copy.xml',
      () => DOCUMENT_BODIES.get(DEFAULT_SOURCE_URLS.caSanctions) as string,
      () => caScheduleXml('1, Part 2', 3),
    ],
    [
      'ca_terror',
      'CA_TERROR_URL',
      'terror-copy.xml',
      () =>
        (DOCUMENT_BODIES.get(DEFAULT_SOURCE_URLS.caTerror) as string).replace(
          'current-date="2026-11-29"',
          'current-date="2026-02-11"',
        ),
      () =>
        (DOCUMENT_BODIES.get(DEFAULT_SOURCE_URLS.caTerror) as string).replace(
          'James Nolan Mason',
          'James N. Mason',
        ),
    ],
    [
      'dhs_uflpa',
      'DHS_UFLPA_URL',
      'uflpa-copy.html',
      () =>
        (uflpaResponses.get(DEFAULT_SOURCE_URLS.dhsUflpa) as string).replace(
          '10/28/2026',
          '02/15/2026',
        ),
      () =>
        (uflpaResponses.get(DEFAULT_SOURCE_URLS.dhsUflpa) as string)
          .replace('10/28/2026', '02/20/2026')
          .replace('Esquel Group', 'Esquel Holdings Group'),
    ],
    [
      'fincen_sm',
      'FINCEN_SM_URL',
      'fincen-copy.html',
      () => DOCUMENT_BODIES.get(DEFAULT_SOURCE_URLS.fincenSm) as string,
      () =>
        fincenPage(
          HEADER,
          MEXC_GLOBAL,
          fincenRow('Second Special Bank', BLANK, BLANK, dated('02/10/2026'), BLANK),
          FOOTNOTES,
        ),
    ],
    [
      'mdb_debarred',
      'MDB_DEBARRED_URL',
      'mdb-copy.json',
      () => DOCUMENT_BODIES.get(DEFAULT_SOURCE_URLS.mdbDebarred) as string,
      () => mdbDocument([MDB_ROW, { ...MDB_ROW, _id: 100357, Title: 'Second Debarred Co' }]),
    ],
  ] as const)(
    '%s: dates from mtime, marks fromLocalCopy, fails unchanged, recovers on mtime/content/HTTP, and leaks no path',
    async (source, envVar, filename, initialBody, editedBody) => {
      const filePath = await writeCopy(filename, initialBody());
      process.env[envVar] = pathToFileURL(filePath).href;
      resetServerConfig();
      await harness.cleanup();
      harness = await emptyGlobalService();

      await cycle('init', feeds());
      const initSources = await listSourcesTool.handler(
        listSourcesTool.input.parse({}),
        ctxFor(listSourcesTool.errors),
      );
      const initText = (listSourcesTool.format?.(initSources) ?? [])
        .map((b) => ('text' in b ? b.text : ''))
        .join('\n');
      const initRow = initSources.sources.find((s) => s.code === source);
      expect(initRow).toMatchObject({ lastHarvestedAt: OLD_DATE, fromLocalCopy: true });
      if (initRow?.publishedAt) expect(initRow.publishedAt <= '2026-03-01').toBe(true);
      expect(initText).toContain(`**Last harvested:** ${OLD_DATE} (from a local copy)`);
      expect(initText).not.toContain(copyDir);
      expect(JSON.stringify(initSources)).not.toContain(copyDir);

      const resourcePayload = (await sourcesResource.handler(
        {},
        ctxFor(sourcesResource.errors),
      )) as SourcesPayload;
      expect(resourcePayload.sources.find((s) => s.code === source)).toMatchObject({
        lastHarvestedAt: OLD_DATE,
        fromLocalCopy: true,
      });

      const handle = await harness.service.designations.raw();
      const dbRow = handle
        .prepare<{ harvested_at: string; local_copy_stamp: string }>(
          'SELECT harvested_at, local_copy_stamp FROM source_harvest WHERE source = ?',
        )
        .get(source);
      expect(dbRow?.harvested_at).toBe(OLD_DATE);
      expect(dbRow?.local_copy_stamp).not.toContain(copyDir);

      // Refresh 2 over the exact same untouched file fails without mutating rows or advancing sanctionsAsOf.
      const initAsOf = initSources.sanctionsAsOf;
      const beforeIds = (await storedIds()).filter((id) => id.startsWith(`${source}:`));
      serve(feeds());
      const err2 = await harness.service
        .syncSanctions('refresh', new AbortController().signal)
        .then(
          () => undefined,
          (err: Error) => err,
        );
      expect(err2).toBeDefined();
      expect(err2?.message).toContain(source);
      expect(err2?.message).not.toContain(copyDir);
      expect((await storedIds()).filter((id) => id.startsWith(`${source}:`))).toEqual(beforeIds);

      const afterFail = await listSourcesTool.handler(
        listSourcesTool.input.parse({}),
        ctxFor(listSourcesTool.errors),
      );
      expect(afterFail.sanctionsAsOf).toBe(initAsOf);
      expect(afterFail.lastRefresh).toMatchObject({ status: 'error', failedSources: [source] });
      expect(afterFail.sources.find((s) => s.code === source)).toMatchObject({
        lastHarvestedAt: OLD_DATE,
        fromLocalCopy: true,
      });

      const screenRes = await runToolContract(screenNameTool, {
        name: 'Nonexistent Probe Party',
        sources: [source],
      });
      const screenNotice = (screenRes.structuredContent as { notice?: string }).notice;
      expect(screenNotice).toContain(`${source} was last harvested 2026-03-01`);
      expect(screenNotice).not.toContain(copyDir);

      // Refresh 3a: same bytes with a newer mtime (e.g. daily curl -o) succeeds and advances date.
      const newerDate = '2026-03-02T12:00:00.000Z';
      await utimes(filePath, new Date(newerDate), new Date(newerDate));
      await cycle('refresh', feeds());
      const afterTouch = await listSourcesTool.handler(
        listSourcesTool.input.parse({}),
        ctxFor(listSourcesTool.errors),
      );
      expect(afterTouch.sources.find((s) => s.code === source)).toMatchObject({
        lastHarvestedAt: newerDate,
        fromLocalCopy: true,
      });

      // Refresh 3b: same mtime with different bytes (same-tick edit) succeeds.
      await writeCopy(filename, editedBody(), new Date(newerDate));
      await cycle('refresh', feeds());
      const afterEdit = await listSourcesTool.handler(
        listSourcesTool.input.parse({}),
        ctxFor(listSourcesTool.errors),
      );
      expect(afterEdit.sources.find((s) => s.code === source)).toMatchObject({
        lastHarvestedAt: newerDate,
        fromLocalCopy: true,
      });

      // Refresh 4: switch back to HTTP on the same mirror clears fromLocalCopy and advances harvestedAt.
      delete process.env[envVar];
      resetServerConfig();
      await cycle('refresh', feeds());
      const afterHttp = await listSourcesTool.handler(
        listSourcesTool.input.parse({}),
        ctxFor(listSourcesTool.errors),
      );
      const httpRow = afterHttp.sources.find((s) => s.code === source);
      expect(httpRow?.fromLocalCopy).toBeUndefined();
      expect(httpRow?.lastHarvestedAt).not.toBe(newerDate);
      expect(afterHttp.lastRefresh).toBeUndefined();
    },
  );

  it('clears fromLocalCopy when switching back to HTTP and clamps future mtimes while still catching unchanged copies', async () => {
    const futureTime = new Date('2035-06-15T00:00:00.000Z');
    const filePath = await writeCopy(
      'future-ca.xml',
      DOCUMENT_BODIES.get(DEFAULT_SOURCE_URLS.caSanctions) as string,
      futureTime,
    );
    process.env.CA_SANCTIONS_URL = pathToFileURL(filePath).href;
    resetServerConfig();
    await harness.cleanup();
    harness = await emptyGlobalService();

    const beforeNow = Date.now();
    await cycle('init', feeds());
    const afterNow = Date.now();

    const first = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      ctxFor(listSourcesTool.errors),
    );
    const caFirst = first.sources.find((s) => s.code === 'ca');
    expect(caFirst?.fromLocalCopy).toBe(true);
    const harvestedMs = Date.parse(caFirst?.lastHarvestedAt ?? '');
    expect(harvestedMs).toBeGreaterThanOrEqual(beforeNow - 1000);
    expect(harvestedMs).toBeLessThanOrEqual(afterNow + 1000);

    // Second refresh over the same untouched future-dated file STILL fails as unchanged.
    serve(feeds());
    await expect(
      harness.service.syncSanctions('refresh', new AbortController().signal),
    ).rejects.toThrow(/\bca:/);

    // Switch back to HTTP on the SAME mirror: clears fromLocalCopy.
    delete process.env.CA_SANCTIONS_URL;
    resetServerConfig();
    await cycle('refresh', feeds());
    const httpAfter = await listSourcesTool.handler(
      listSourcesTool.input.parse({}),
      ctxFor(listSourcesTool.errors),
    );
    const caHttp = httpAfter.sources.find((s) => s.code === 'ca');
    expect(caHttp?.fromLocalCopy).toBeUndefined();
    expect(caHttp?.lastHarvestedAt).toBeDefined();
    const httpText = (listSourcesTool.format?.(httpAfter) ?? [])
      .map((b) => ('text' in b ? b.text : ''))
      .join('\n');
    expect(httpText).not.toContain('(from a local copy)');
  });
});
