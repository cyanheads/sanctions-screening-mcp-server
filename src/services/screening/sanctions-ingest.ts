/**
 * @fileoverview Sanctions ingesters — one per source (OFAC SDN, OFAC
 * Consolidated, EU FSF, UK Sanctions List, UN SC Consolidated, six BIS/State CSL
 * lists, and seven lists published as one small document each). XML adapters stream
 * record fragments; CSL adapters share one complete-download validation and replay
 * bounded temporary spools; the small documents are read whole (`document-ingest`).
 * All map onto the common {@link NormalizedDesignation} schema. The {@link createSanctionsSync}
 * factory wires them into the MirrorService `sync` generator: each refresh
 * re-harvests every source in full (the combined corpus is tens of thousands of
 * rows — no delta logic needed), yielding bounded pages as records arrive, then
 * removes each source's stored designations its complete document no longer
 * published.
 *
 * **Why streaming.** `SDN_ADVANCED.XML` is ~120 MiB of the ~172 MiB sanctions
 * corpus. Buffering a document and DOM-parsing it held the XML string, the
 * parsed tree, the normalized array, and the row array at once, peaking past
 * 2 GiB and OOM-killing `mirror init` before GLEIF started (#13). Each source is
 * now scanned for complete record fragments (`xml-stream`) and each fragment
 * parsed on its own, so peak memory tracks the largest single record and one
 * page, not the document.
 *
 * **The OFAC deferred join.** OFAC advanced is not a flat repeating document:
 * `<ReferenceValueSets>` opens it, but `<SanctionsEntries>` — which supplies
 * `program`, `designationDate`, and `legalBasis` — is published *after* every
 * `<DistinctParty>`. A single forward pass cannot attach those fields inline.
 * The columns are nullable, so parties stream out as they are read and the
 * programme fields are collected behind them into {@link DeferredDesignationFields},
 * applied by the sync as an UPDATE once the source's rows have landed. The other
 * direction is forward: a party's addresses, nationalities, and identity
 * documents point back into `<Locations>` and `<IDRegDocuments>`, which the
 * schema publishes before the parties, so those blocks fold into a small index of
 * rendered strings as they stream past.
 *
 * The XML shapes differ wildly across sources; each parser is defensive about
 * sparsity and arrays-of-one (fast-xml-parser collapses single children to
 * objects), and preserves absence rather than fabricating fields. A record whose
 * source published no stable entry id, or no usable name, is dropped and counted
 * — see `ingest-validation` for why an identifier is never minted.
 * @module services/screening/sanctions-ingest
 */

import { McpError, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { requestContextService, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { buildCaIngester } from '@/services/screening/ca-ingest.js';
import { buildCaTerrorIngester } from '@/services/screening/ca-terror-ingest.js';
import { createCslPreparation } from '@/services/screening/csl-ingest.js';
import type { LocalCopyFingerprint, LocalCopyInfo } from '@/services/screening/document-ingest.js';
import { buildDod1260hIngester } from '@/services/screening/dod-1260h-ingest.js';
import {
  checkRegulations,
  heldCheck,
  type RegulationCheck,
} from '@/services/screening/eu-regulations.js';
import { buildEu833Ingester } from '@/services/screening/eu833-ingest.js';
import { buildFincenIngester } from '@/services/screening/fincen-ingest.js';
import {
  componentText,
  createRejections,
  type IngestRejections,
  isoDocumentDate,
  isUsableName,
} from '@/services/screening/ingest-validation.js';
import { buildMdbIngester } from '@/services/screening/mdb-ingest.js';
import { fetchSourceDownload, SOURCE_USER_AGENT } from '@/services/screening/source-fetch.js';
import { fold, hasOtherScriptLetter } from '@/services/screening/text-matching.js';
import type {
  AddressRecord,
  DobRecord,
  EntityType,
  FeatureRecord,
  IdentifierRecord,
  NameRecord,
  NormalizedDesignation,
  NormalizedDesignationRelationship,
  SourceCode,
} from '@/services/screening/types.js';
import { buildUflpaIngester } from '@/services/screening/uflpa-ingest.js';
import { parseXml } from '@/services/screening/xml.js';
import {
  decodeUtf8Stream,
  requireCompleteDocument,
  scanRecordFragments,
  startTagAttribute,
} from '@/services/screening/xml-stream.js';

/**
 * Columns a source can only publish after the records they belong to — keyed by
 * `sourceEntryId`. Applied as an UPDATE once the source's rows are in the
 * mirror; see the OFAC deferred join in this module's overview. Empty for every
 * source whose document is a flat repeating sequence.
 */
export type DeferredDesignationFields = ReadonlyMap<string, DeferredColumns>;

/** The three columns OFAC publishes after the parties they belong to. */
export interface DeferredColumns {
  designationDate?: string;
  legalBasis?: string;
  program?: string;
}

/** What one source's harvest accepted and dropped, and the date its document carried. */
export interface SourceHarvestReport {
  /** Normalized designations the harvest emitted. */
  accepted: number;
  /** Present when the harvest read from an operator-supplied `file:` copy. */
  localCopy?: LocalCopyInfo;
  /**
   * The publisher's date on the document the harvest read, as {@link
   * isoDocumentDate} keeps it; absent when the document carried none that reads
   * as ISO 8601.
   */
  publishedAt?: string;
  /** Records dropped during the harvest, by reason. */
  rejected: IngestRejections;
  source: SourceCode;
}

/** What the mirror recorded of a list's last successful harvest, for the next one to compare with. */
export interface PreviousHarvest {
  /** The copy it read, when that was a `file:` copy. */
  localCopy?: LocalCopyFingerprint;
  /** {@link SourceHarvestReport.publishedAt} of the document it read. */
  publishedAt?: string;
  /** The EU regulations known to be later than that document, on `eu` alone. */
  regulationCheck?: RegulationCheck;
}

/** A source ingester: streams normalized designations for one list. */
export interface SanctionsIngester {
  /**
   * Look for EU sanctions regulations published after the day of the document the last
   * {@link harvest} read, and add them to those `held`. Present only on `eu`. Resolves
   * to `held` when the look-up fails, and rejects only when `signal` aborts.
   */
  checkRegulations?(
    held: RegulationCheck | undefined,
    signal: AbortSignal,
  ): Promise<RegulationCheck | undefined>;
  /**
   * Columns discovered after the record stream drained — filled only by OFAC
   * advanced, and only meaningful once {@link harvest} has completed.
   */
  deferredFields(): DeferredDesignationFields;
  /**
   * True once the harvest has yielded a record whose {@link deferredFields} arrive
   * after it — an OFAC advanced party. Its streamed record carries no programme
   * fields, so they are not what the source published.
   */
  defersFields(): boolean;
  /**
   * Stream the full list, one normalized designation at a time. A list that can be
   * served in an earlier version than the one stored fails, given `previous`.
   */
  harvest(signal: AbortSignal, previous?: PreviousHarvest): AsyncGenerator<NormalizedDesignation>;
  /**
   * Normalized `<ProfileRelationship>` edges collected during the last
   * {@link harvest}. Present only on OFAC ingesters (`ofac_sdn`,
   * `ofac_consolidated`); only meaningful once {@link harvest} completes.
   */
  relationships?(): readonly NormalizedDesignationRelationship[];
  /** What the last {@link harvest} accepted and dropped. */
  report(): SourceHarvestReport;
  source: SourceCode;
  /** Source file URL (for provenance). */
  url(): string;
  /**
   * True for lists validated and read whole before yielding (`buildDocumentIngester`).
   * Their pruning guard bounds net shrinkage against the pre-upsert stored count
   * rather than stale-ID share.
   */
  wholeDocument?: true;
}

/** Designations accumulated per yielded sync page — bounds one page's memory. */
const SYNC_PAGE_SIZE = 2500;

/** Head characters the HTML rate-limit guard classifies a response body on. */
const HTML_GUARD_CHARS = 64;

/** Coerce fast-xml-parser's "single child → object, many → array" into an array. */
function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * The body of a parsed one-record fragment. An element with no children parses
 * to an empty string rather than an object; normalizing that as an empty record
 * keeps it a *counted* rejection instead of a silent skip.
 */
export function recordBody(doc: Record<string, unknown>, name: string): Record<string, unknown> {
  const body = doc[name];
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

/** Coerce a scalar XML node (string/number/object-with-#text) to a trimmed string. */
export function asText(value: unknown): string | undefined {
  if (value == null) return;
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object' && '#text' in (value as Record<string, unknown>)) {
    return asText((value as Record<string, unknown>)['#text']);
  }
  return;
}

/**
 * Conditional-spread fragment: `{ [key]: value }` when `value` is defined and
 * non-empty, else `{}`. Keeps the normalized objects honest under
 * `exactOptionalPropertyTypes` (absent rather than `undefined`) without a
 * double `asText` call or a non-null assertion.
 */
function opt<K extends string>(key: K, value: string | undefined): Record<K, string> | object {
  return value ? { [key]: value } : {};
}

// ─── Detail groups ──────────────────────────────────────────────────────────────
//
// Shared by every normalizer's identifiers, addresses, dates and places of birth,
// nationalities, and features. Absence stays absence: a component that carries no
// letter or digit, or that is a placeholder, is not published; an entry with no
// published component is skipped; and nothing is inferred from another group. A
// date is ISO 8601 at the precision its source published, never widened to a day
// it did not name; a value with no ISO form stays as published.

/**
 * The elements at `path` below `node` (one element, or an array of them),
 * flattened into one array. Any step may be a single element, a repeated one, or
 * absent, as fast-xml-parser shapes it.
 */
export function elementsAt(node: unknown, ...path: string[]): unknown[] {
  let current = asArray(node);
  for (const key of path) {
    current = current.flatMap((n) =>
      typeof n === 'object' && n !== null ? asArray((n as Record<string, unknown>)[key]) : [],
    );
  }
  return current;
}

/** The published text of every element at `path` below `node`. */
function textsAt(node: unknown, ...path: string[]): string[] {
  return elementsAt(node, ...path)
    .map(componentText)
    .filter((x): x is string => Boolean(x));
}

/** Collapse exact duplicates within one group, keeping first-published order. */
export function dedupe<T>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** An identity document as the UK and UN lists print one, in an element of its own. */
interface PublishedDocument {
  country?: string | undefined;
  expirationDate?: string | undefined;
  issueDate?: string | undefined;
  /** The free text printed beside the number, or without one; empty when there is none. */
  note: string;
  numbers: readonly string[];
  /** The label its identifier carries. */
  type: string;
}

/**
 * The identifiers of published documents, each number with the dates and note
 * printed beside it, and a feature for a note printed without a number, under the
 * label the identifier would have had. A note stays free text: a number or a date
 * in one is not read out, so it is no identifier and no lookup matches it.
 */
function documentDetails(documents: readonly PublishedDocument[]): {
  features: FeatureRecord[];
  identifiers: IdentifierRecord[];
} {
  return {
    identifiers: documents.flatMap(({ country, expirationDate, issueDate, note, numbers, type }) =>
      numbers.map((value) => ({
        type,
        value,
        ...opt('country', country),
        ...opt('issueDate', issueDate),
        ...opt('expirationDate', expirationDate),
        ...opt('note', note),
      })),
    ),
    features: documents.flatMap(({ note, numbers, type }) =>
      note && numbers.length === 0 ? [{ type, value: note }] : [],
    ),
  };
}

/** Published components joined with `, `, most specific first; undefined when none. */
function joinParts(parts: readonly (string | undefined)[]): string | undefined {
  const published = parts.filter((p): p is string => Boolean(p));
  return published.length ? published.join(', ') : undefined;
}

/**
 * Render one address: its components most specific first, the country last, and
 * `country` set when published. Undefined when the source published neither.
 */
function toAddress(
  parts: readonly (string | undefined)[],
  country: string | undefined,
): AddressRecord | undefined {
  const full = joinParts([...parts, country]);
  return full ? { full, ...opt('country', country) } : undefined;
}

/**
 * One published date of birth: ISO 8601 at the precision the source published,
 * and `circa` when the source flags it approximate. A circa year and the same
 * exact year are two published facts.
 */
interface BirthDate {
  circa?: true;
  date: string;
}

/** A {@link BirthDate}, flagged `circa` only when the source said so. */
function birthDate(date: string, circa: boolean): BirthDate {
  return circa ? { date, circa: true } : { date };
}

/**
 * A published year range as an ISO 8601 interval, open (`..`) at an end the
 * source left blank (`../1980`); undefined when neither end is published.
 */
function yearRange(from: string | undefined, to: string | undefined): string | undefined {
  return from || to ? `${from ?? '..'}/${to ?? '..'}` : undefined;
}

/**
 * A name's type from the label its list prints on it: OFAC's alias type (`A.K.A.`,
 * `f.k.a.`), the UN `QUALITY` (`Good`, `Low`, `a.k.a.`, `f.k.a.`), or the UK
 * `AliasStrength` (`Good quality a.k.a`, `Low quality a.k.a`). `f.k.a.` is a former
 * name and a label opening with `low` a weak one; any other label, or none, is a
 * plain a.k.a. `weak` is OFAC's separate mark, which outranks the label.
 */
export function aliasNameType(label: string | undefined, weak = false): NameRecord['nameType'] {
  const folded = label?.toLowerCase().replaceAll('.', '');
  if (weak || folded?.startsWith('low')) return 'low-quality-aka';
  return folded === 'fka' ? 'fka' : 'aka';
}

/** Zero-pad a month or day to two digits. */
function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** The number of days in a month (`month` is 1-based). */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Dates and places of birth a source publishes as two separate lists. The source
 * links a date to a place only when it publishes exactly one of each; any other
 * shape emits every date and every place as its own entry, since pairing them by
 * position would assert a link the source never made.
 */
function birthRecords(dates: readonly BirthDate[], places: readonly string[]): DobRecord[] {
  const uniqueDates = dedupe(dates);
  const uniquePlaces = dedupe(places);
  const [date] = uniqueDates;
  const [place] = uniquePlaces;
  if (date && place && uniqueDates.length === 1 && uniquePlaces.length === 1) {
    return [{ ...date, place }];
  }
  return [...uniqueDates, ...uniquePlaces.map((p) => ({ place: p }))];
}

/**
 * Open a source document as a stream of decoded text chunks: retry
 * around the request, and the HTML-error-page guard applied to the head of the
 * body rather than the whole document. The retry covers establishing the
 * response; a mid-transfer failure surfaces on the consuming iteration, as it
 * does on the GLEIF streaming path — and so does a document that ends before its
 * root element closes ({@link requireCompleteDocument}), so a harvest that
 * returns normally has read its whole document.
 */
function openSourceTextStream(
  url: string,
  signal: AbortSignal,
  source: string,
  onRootStartTag?: (startTag: string) => void,
): Promise<AsyncIterable<string>> {
  const reqCtx = requestContextService.createRequestContext({ operation: `harvest:${source}` });
  return withRetry(
    async () => {
      const response = await fetchSourceDownload(url, {
        source,
        signal,
        context: reqCtx,
        init: {
          headers: { 'User-Agent': SOURCE_USER_AGENT, Accept: 'application/xml, text/xml, */*' },
          redirect: 'follow',
        },
      });
      if (!response.body) {
        throw serviceUnavailable(`${source} returned an empty body.`);
      }
      // The HTML guard reads only enough of the head to classify the document,
      // and does so INSIDE the retry so a rate-limit page is retried rather than
      // surfacing later on the consuming iteration.
      const iterator = decodeUtf8Stream(response.body as AsyncIterable<Uint8Array>)[
        Symbol.asyncIterator
      ]();
      let head = '';
      let drained = false;
      while (head.length < HTML_GUARD_CHARS && !drained) {
        const next = await iterator.next();
        if (next.done) drained = true;
        else head += next.value;
      }
      if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(head)) {
        throw serviceUnavailable(`${source} returned HTML instead of XML — likely rate-limited.`);
      }
      return requireCompleteDocument(
        replayTextStream(head, iterator, drained),
        source,
        onRootStartTag,
      );
    },
    { operation: `harvest:${source}`, baseDelayMs: 2000, signal },
  );
}

/** Re-emit the head consumed by the HTML guard, then the rest of the stream. */
async function* replayTextStream(
  head: string,
  iterator: AsyncIterator<string>,
  drained: boolean,
): AsyncGenerator<string> {
  if (head) yield head;
  while (!drained) {
    const next = await iterator.next();
    if (next.done) return;
    yield next.value;
  }
}

// ─── Streaming spine ───────────────────────────────────────────────────────────

/**
 * Accounting a streaming harvest fills in as it runs — what a record stream
 * cannot express as yielded records: what it dropped, the columns the source
 * published after the records they belong to, and the document's own date.
 */
export interface HarvestState {
  /** Columns to apply once the source's rows have landed. Only OFAC fills this. */
  deferredFields: Map<string, DeferredColumns>;
  /** A record has been yielded whose {@link deferredFields} arrive after it. */
  defersFields: boolean;
  /**
   * The publisher's date on the document, read from its header element (OFAC
   * `DateOfIssue`, UK `DateGenerated`) or root attribute (EU `generationDate`, UN
   * `dateGenerated`) as {@link isoDocumentDate} keeps it; unset when the document
   * carries none that reads.
   */
  publishedAt?: string;
  rejections: IngestRejections;
  /** OFAC `<ProfileRelationship>` edges collected during the harvest. */
  relationships: NormalizedDesignationRelationship[];
}

/** Fresh, zeroed harvest accounting. */
export function createHarvestState(): HarvestState {
  return {
    deferredFields: new Map(),
    defersFields: false,
    rejections: createRejections(),
    relationships: [],
  };
}

/**
 * Scan a text stream for the named record elements and normalize each in turn —
 * the spine of every source whose payload is a flat repeating sequence (EU
 * `<sanctionEntity>`, UN `<INDIVIDUAL>`/`<ENTITY>`). OFAC needs {@link
 * streamOfacFromText} instead, for its reference-set head and its deferred
 * programme tail, and the UK {@link streamUkFromText}, for its text-only date
 * header.
 */
async function* streamFlatRecords(
  textChunks: AsyncIterable<string>,
  tags: readonly string[],
  normalize: (record: Record<string, unknown>, tag: string) => NormalizedDesignation | null,
): AsyncGenerator<NormalizedDesignation> {
  for await (const fragment of scanRecordFragments(textChunks, tags)) {
    const doc = parseXml<Record<string, unknown>>(fragment.xml);
    const record = normalize(recordBody(doc, fragment.name), fragment.name);
    if (record) yield record;
  }
}

/** How to reach one source and normalize its stream. */
interface StreamingSourceSpec {
  /**
   * The root attribute that carries the document's own date (EU `generationDate`,
   * UN `dateGenerated`). A source that dates its document in a header element
   * reads it in its {@link stream} instead.
   */
  rootDateAttribute?: string;
  source: SourceCode;
  stream(
    textChunks: AsyncIterable<string>,
    state: HarvestState,
  ): AsyncGenerator<NormalizedDesignation>;
  /** Expose collected `<ProfileRelationship>` edges on the returned ingester (OFAC only). */
  tracksRelationships?: boolean;
  url(): string;
}

/**
 * Wire a source's normalizing stream to the network: open the document, feed the
 * decoded text through, and keep the run's accounting for {@link
 * SanctionsIngester.report} and {@link SanctionsIngester.deferredFields}. Each
 * harvest resets that accounting, so a re-harvest reports its own run.
 */
function buildStreamingIngester(spec: StreamingSourceSpec): SanctionsIngester {
  let state = createHarvestState();
  let accepted = 0;
  const { rootDateAttribute } = spec;

  return {
    source: spec.source,
    url: spec.url,
    deferredFields: () => state.deferredFields,
    defersFields: () => state.defersFields,
    ...(spec.tracksRelationships ? { relationships: () => state.relationships } : {}),
    report: () => ({
      source: spec.source,
      accepted,
      rejected: state.rejections,
      ...opt('publishedAt', state.publishedAt),
    }),
    async *harvest(signal) {
      const run = createHarvestState();
      state = run;
      accepted = 0;
      const readRootDate = rootDateAttribute
        ? (startTag: string) => {
            const publishedAt = isoDocumentDate(startTagAttribute(startTag, rootDateAttribute));
            if (publishedAt) run.publishedAt = publishedAt;
          }
        : undefined;
      const text = await openSourceTextStream(spec.url(), signal, spec.source, readRootDate);
      for await (const designation of spec.stream(text, state)) {
        accepted += 1;
        yield designation;
      }
    },
  };
}

// ─── OFAC (SDN + Consolidated, advanced UN 1267/1988 schema) ────────────────────

/**
 * Record elements the OFAC scanner lifts out, covering both published schemas.
 * `<DateOfIssue>` (the advanced document's first element, once) dates the file;
 * `<ReferenceValueSets>` (the head of an advanced document) resolves the numeric
 * type ids every party carries; `<Location>` and `<IDRegDocument>` (the two
 * blocks between the head and the parties) are what a party's addresses,
 * nationalities, and identifiers point at; `<SanctionsEntry>` (the tail)
 * supplies the deferred programme fields.
 */
const OFAC_RECORD_TAGS = [
  'DateOfIssue',
  'ReferenceValueSets',
  'Location',
  'IDRegDocument',
  'DistinctParty',
  'ProfileRelationship',
  'SanctionsEntry',
  'sdnEntry',
] as const;

/**
 * Normalize a decoded OFAC text stream, either published schema. The advanced
 * schema (`SDN_ADVANCED.XML` / `CONS_ADVANCED.XML`) is the configured default;
 * the standard `<sdnEntry>` shape rides the same scan, so a deployment that
 * overrides the URL to a standard-schema file streams too.
 *
 * Document order does the sequencing, and the schema fixes it: the root
 * `xsd:sequence` puts `<ReferenceValueSets>`, `<Locations>`, and
 * `<IDRegDocuments>` before `<DistinctParties>`, and `<SanctionsEntries>` after.
 * So the reference sets resolve every type id, then each location and document
 * folds into a cross-reference index as rendered strings, then each party
 * normalizes against both while its programme fields accumulate in
 * `state.deferredFields` for the sync to apply afterwards. The index lives only
 * for this call; it grows with the two cross-referenced blocks, not with the
 * party count.
 *
 * Shares {@link parseOfacAdvanced} / {@link parseOfacStandard} and the fold
 * helpers with the buffered {@link parseOfac}, so both paths normalize a record
 * identically.
 */
export async function* streamOfacFromText(
  textChunks: AsyncIterable<string>,
  source: SourceCode,
  state: HarvestState,
): AsyncGenerator<NormalizedDesignation> {
  let refs = emptyOfacReferenceSets();
  const xrefs = emptyOfacCrossReferences();
  const entries = emptyOfacEntryIndex(state.deferredFields);
  for await (const fragment of scanRecordFragments(textChunks, OFAC_RECORD_TAGS)) {
    const body = recordBody(parseXml<Record<string, unknown>>(fragment.xml), fragment.name);
    switch (fragment.name) {
      case 'DateOfIssue': {
        const publishedAt = ofacDateOfIssue(body);
        if (publishedAt) state.publishedAt = publishedAt;
        continue;
      }
      case 'ReferenceValueSets':
        refs = buildOfacReferenceSets(body);
        continue;
      case 'Location':
        foldOfacLocation(body, refs, xrefs);
        continue;
      case 'IDRegDocument':
        foldOfacIdRegDocument(body, refs, xrefs);
        continue;
      case 'ProfileRelationship': {
        const relationship = parseOfacRelationship(body, source, refs);
        if (relationship) state.relationships.push(relationship);
        continue;
      }
      case 'SanctionsEntry':
        foldOfacSanctionsEntry(body, source, refs, entries);
        continue;
    }
    if (fragment.name === 'sdnEntry') {
      const record = parseOfacStandard(body, source, state.rejections);
      if (record) yield record;
      continue;
    }
    const record = parseOfacAdvanced(
      body,
      source,
      refs,
      xrefs,
      EMPTY_PROGRAM_INDEX,
      state.rejections,
    );
    if (!record) continue;
    state.defersFields = true;
    yield record;
  }
}

/**
 * An advanced document's `<DateOfIssue>` — `Year`, `Month`, and `Day` children,
 * unpadded (`<Day>4</Day>`) — as an ISO 8601 date at the precision it carries.
 */
function ofacDateOfIssue(body: Record<string, unknown>): string | undefined {
  const year = asText(body.Year);
  const month = asText(body.Month);
  const day = month && asText(body.Day);
  return isoDocumentDate(
    [year, month?.padStart(2, '0'), day?.padStart(2, '0')].filter(Boolean).join('-'),
  );
}

function buildOfacIngester(
  source: 'ofac_sdn' | 'ofac_consolidated',
  urlGetter: () => string,
): SanctionsIngester {
  return buildStreamingIngester({
    source,
    url: urlGetter,
    stream: (textChunks, state) => streamOfacFromText(textChunks, source, state),
    tracksRelationships: true,
  });
}

/**
 * Extract all `<ProfileRelationship>` edges from a whole OFAC advanced
 * document. Buffered counterpart of the streaming `ProfileRelationship` branch
 * in {@link streamOfacFromText}; returns `[]` for standard-schema documents.
 */
export function parseOfacRelationships(
  doc: Record<string, unknown>,
  source: SourceCode,
): NormalizedDesignationRelationship[] {
  if (doc.sdnList ?? doc.SDNList) return [];
  const sanctions = (doc.Sanctions ?? doc.sanctions) as Record<string, unknown> | undefined;
  if (!sanctions) return [];
  const refs = buildOfacReferenceSets(
    (sanctions.ReferenceValueSets ?? {}) as Record<string, unknown>,
  );
  return elementsAt(sanctions, 'ProfileRelationships', 'ProfileRelationship')
    .map((raw) => parseOfacRelationship(raw as Record<string, unknown>, source, refs))
    .filter((rel): rel is NormalizedDesignationRelationship => rel !== null);
}

/**
 * Normalize one OFAC advanced `<ProfileRelationship>` element. Returns `null`
 * when any required attribute or `RelationTypeID` lookup is missing.
 */
function parseOfacRelationship(
  raw: Record<string, unknown>,
  source: SourceCode,
  refs: OfacReferenceSets,
): NormalizedDesignationRelationship | null {
  const relationshipId = asText(raw['@_ID']);
  const fromEntryId = asText(raw['@_From-ProfileID']);
  const toEntryId = asText(raw['@_To-ProfileID']);
  const relationType = refs.relationType.get(asText(raw['@_RelationTypeID']) ?? '');
  if (!relationshipId || !fromEntryId || !toEntryId || !relationType) return null;
  const former = asText(raw['@_Former'])?.toLowerCase() === 'true';
  return { source, relationshipId, fromEntryId, toEntryId, relationType, former };
}

/**
 * Parse a whole OFAC document. The buffered counterpart of
 * {@link buildOfacIngester} — the equivalence oracle the streaming path is
 * tested against, and the entry point for fixtures and captured samples.
 */
export function parseOfac(
  doc: Record<string, unknown>,
  source: SourceCode,
  rejections: IngestRejections = createRejections(),
): NormalizedDesignation[] {
  // Standard schema: <sdnList><sdnEntry>. Advanced: <Sanctions><DistinctParties>.
  const sdnList = (doc.sdnList ?? doc.SDNList) as Record<string, unknown> | undefined;
  if (sdnList) {
    return asArray(sdnList.sdnEntry as unknown)
      .map((e) => parseOfacStandard(e as Record<string, unknown>, source, rejections))
      .filter(Boolean) as NormalizedDesignation[];
  }
  // Advanced schema (the configured default — SDN_ADVANCED.XML / CONS_ADVANCED.XML).
  const sanctions = (doc.Sanctions ?? doc.sanctions) as Record<string, unknown> | undefined;
  if (!sanctions) return [];
  const refs = buildOfacReferenceSets(
    (sanctions.ReferenceValueSets ?? {}) as Record<string, unknown>,
  );
  const xrefs = emptyOfacCrossReferences();
  for (const location of elementsAt(sanctions, 'Locations', 'Location')) {
    foldOfacLocation(location as Record<string, unknown>, refs, xrefs);
  }
  for (const document of elementsAt(sanctions, 'IDRegDocuments', 'IDRegDocument')) {
    foldOfacIdRegDocument(document as Record<string, unknown>, refs, xrefs);
  }
  const programsByProfile = buildOfacProgramIndex(sanctions, source, refs);
  return elementsAt(sanctions, 'DistinctParties', 'DistinctParty')
    .map((p) =>
      parseOfacAdvanced(
        p as Record<string, unknown>,
        source,
        refs,
        xrefs,
        programsByProfile,
        rejections,
      ),
    )
    .filter(Boolean) as NormalizedDesignation[];
}

/**
 * The OFAC advanced schema encodes entity, alias, feature, country, location-part,
 * and identity-document types as numeric IDs that resolve through
 * `<ReferenceValueSets>`. This collects the lookups the fold helpers and the
 * party parser need; each resolves an ID to the label the document publishes,
 * so the parsers match on labels rather than on IDs.
 */
interface OfacReferenceSets {
  /** AliasType ID → label (1400 = A.K.A., 1401 = F.K.A., …). */
  aliasType: Map<string, string>;
  /**
   * Country ID → name (11216 = Venezuela). OFAC's `undetermined` placeholder
   * country is left out, so a reference to it reads as absence.
   */
  country: Map<string, string>;
  /** DetailReference ID → label (705 = Tug, 91526 = Male, …): a lookup feature's value. */
  detailReference: Map<string, string>;
  /** FeatureType ID → label (8 = Birthdate, 9 = Place of Birth, 25 = Location, …). */
  featureType: Map<string, string>;
  /** IDRegDocDateType ID → label (1480 = Issue Date, 1481 = Expiration Date). */
  idRegDocDateType: Map<string, string>;
  /** IDRegDocType ID → label (1570 = Cedula No., …). */
  idRegDocType: Map<string, string>;
  /**
   * LegalBasis ID → its `LegalBasisShortRef` (92049 = Executive Order 14024
   * (Russia)). OFAC's `Unknown` basis is left out, so a reference to it reads as
   * absence.
   */
  legalBasis: Map<string, string>;
  /** List ID → label (1550 = SDN List, 91512 = Consolidated List, …). */
  list: Map<string, string>;
  /** LocPartType ID → label (1451 = ADDRESS1, 1454 = CITY, 1 = Unknown, …). */
  locPartType: Map<string, string>;
  /** RelationType ID → label (15003 = Owned or Controlled By, 92122 = Property in the interest of, …). */
  relationType: Map<string, string>;
  /** PartySubType ID → label (Vessel / Aircraft / Unknown). */
  subTypeLabel: Map<string, string>;
  /** PartySubType ID → its PartyType ID (1 = Individual, 2 = Entity, 4 = Transport). */
  subTypeToPartyType: Map<string, string>;
  /** Validity ID → label (1 = Valid, 2 = Fraudulent): the mark on an identity document. */
  validity: Map<string, string>;
}

/** Reference sets before the head of a document has been read — every id unresolved. */
function emptyOfacReferenceSets(): OfacReferenceSets {
  return {
    aliasType: new Map(),
    country: new Map(),
    detailReference: new Map(),
    featureType: new Map(),
    idRegDocDateType: new Map(),
    idRegDocType: new Map(),
    legalBasis: new Map(),
    list: new Map(),
    locPartType: new Map(),
    relationType: new Map(),
    subTypeToPartyType: new Map(),
    subTypeLabel: new Map(),
    validity: new Map(),
  };
}

/**
 * What an advanced party's addresses, nationalities, and identifiers point at,
 * held as rendered strings: the `<Location>` and `<IDRegDocument>` elements are
 * parsed one at a time and discarded, so the index never retains a parse tree.
 * A location that publishes no component has no entry, and a reference to it
 * resolves to nothing — as does a reference to an ID the document never
 * published.
 */
interface OfacCrossReferences {
  /** IdentityID → the identity documents published for it, in document order. */
  documents: Map<string, IdentifierRecord[]>;
  /** Location ID → the location rendered with the address rule. */
  locations: Map<string, AddressRecord>;
}

function emptyOfacCrossReferences(): OfacCrossReferences {
  return { documents: new Map(), locations: new Map() };
}

/**
 * The order an address's parts render in, most specific first, by
 * `LocPartType` label. A part type outside this list (the `Unknown` part that
 * names a nationality target's country) follows them in document order.
 */
const OFAC_ADDRESS_PART_ORDER = [
  'ADDRESS1',
  'ADDRESS2',
  'ADDRESS3',
  'CITY',
  'STATE/PROVINCE',
  'POSTAL CODE',
  'REGION',
];

/**
 * Fold one `<Location>` into the cross-reference index. Each part contributes its
 * `Primary="true"` value (original-script variants are non-primary), in
 * {@link OFAC_ADDRESS_PART_ORDER}, and the `LocationCountry` name comes last.
 * OFAC's no-address placeholder — a location holding only the `undetermined`
 * area code — renders to nothing and gets no entry. Shared by the buffered
 * {@link parseOfac} and the streaming scan.
 */
function foldOfacLocation(
  location: Record<string, unknown>,
  refs: OfacReferenceSets,
  index: OfacCrossReferences,
): void {
  const id = asText(location['@_ID']);
  if (!id) return;
  const rank = (label: string | undefined) => {
    const at = OFAC_ADDRESS_PART_ORDER.indexOf(label ?? '');
    return at === -1 ? OFAC_ADDRESS_PART_ORDER.length : at;
  };
  const parts = asArray(location.LocationPart as unknown)
    .map((raw) => {
      const part = raw as Record<string, unknown>;
      const primary = asArray(part.LocationPartValue as unknown).find(
        (v) => asText((v as Record<string, unknown>)['@_Primary']) === 'true',
      ) as Record<string, unknown> | undefined;
      return {
        rank: rank(refs.locPartType.get(asText(part['@_LocPartTypeID']) ?? '')),
        value: componentText(primary?.Value),
      };
    })
    .sort((a, b) => a.rank - b.rank)
    .map((p) => p.value);
  const country = elementsAt(location, 'LocationCountry')
    .map((c) => refs.country.get(asText((c as Record<string, unknown>)['@_CountryID']) ?? ''))
    .find(Boolean);
  const address = toAddress(parts, country);
  if (address) index.locations.set(id, address);
}

/**
 * Fold one `<IDRegDocument>` into the cross-reference index under the
 * `IdentityID` it belongs to: its type label, `IDRegistrationNo`, issuing
 * country name, published `Issue Date` / `Expiration Date` periods,
 * {@link ofacValidity} mark, and `Comment`, which can say `Expired` of a document
 * the file marks `Valid`. A document whose type ID resolves to no label is a
 * dangling reference and is dropped, like a dangling location; an unknown
 * `IDRegDocDateTypeID` is ignored. Shared by the buffered {@link parseOfac} and
 * the streaming scan.
 */
function foldOfacIdRegDocument(
  document: Record<string, unknown>,
  refs: OfacReferenceSets,
  index: OfacCrossReferences,
): void {
  const identityId = asText(document['@_IdentityID']);
  const type = refs.idRegDocType.get(asText(document['@_IDRegDocTypeID']) ?? '');
  const value = componentText(document.IDRegistrationNo);
  if (!identityId || !type || !value) return;
  const country = refs.country.get(asText(document['@_IssuedBy-CountryID']) ?? '');
  let issueDate: BirthDate | undefined;
  let expirationDate: BirthDate | undefined;
  for (const raw of asArray(document.DocumentDate as unknown)) {
    const docDate = raw as Record<string, unknown>;
    const label = refs.idRegDocDateType
      .get(asText(docDate['@_IDRegDocDateTypeID']) ?? '')
      ?.toLowerCase();
    if (label !== 'issue date' && label !== 'expiration date') continue;
    const parsed = ofacPeriodDate(elementsAt(docDate, 'DatePeriod')[0]);
    if (!parsed) continue;
    if (label === 'issue date') issueDate ??= parsed;
    else expirationDate ??= parsed;
  }
  const documents = index.documents.get(identityId) ?? [];
  documents.push({
    type,
    value,
    ...opt('country', country),
    ...opt('issueDate', issueDate?.date),
    ...(issueDate?.circa ? { issueDateCirca: true as const } : {}),
    ...opt('expirationDate', expirationDate?.date),
    ...(expirationDate?.circa ? { expirationDateCirca: true as const } : {}),
    ...opt('validity', ofacValidity(asText(document['@_ValidityID']), refs)),
    ...opt('note', componentText(document.Comment)),
  });
  index.documents.set(identityId, documents);
}

/**
 * The mark OFAC puts on a document or vessel number (`Fraudulent`); undefined for
 * one it publishes as `Valid` or says nothing about. An ID the file defines no
 * label for is reported as unknown: read as absence, it would pass for valid.
 */
function ofacValidity(id: string | undefined, refs: OfacReferenceSets): string | undefined {
  if (!id) return;
  const label = refs.validity.get(id) ?? `unknown (ValidityID ${id})`;
  return label.toLowerCase() === 'valid' ? undefined : label;
}

/**
 * The programme index a streaming party parse reads: always empty, because the
 * `<SanctionsEntries>` block that fills it is published after every party. The
 * fields arrive later, via {@link SanctionsIngester.deferredFields}.
 */
const EMPTY_PROGRAM_INDEX: DeferredDesignationFields = new Map();

function buildOfacReferenceSets(sets: Record<string, unknown>): OfacReferenceSets {
  const subTypeToPartyType = new Map<string, string>();
  const subTypeLabel = new Map<string, string>();
  for (const s of elementsAt(sets, 'PartySubTypeValues', 'PartySubType')) {
    const sub = s as Record<string, unknown>;
    const id = asText(sub['@_ID']);
    if (!id) continue;
    const partyTypeId = asText(sub['@_PartyTypeID']);
    if (partyTypeId) subTypeToPartyType.set(id, partyTypeId);
    const label = asText(sub['#text'] ?? sub);
    if (label) subTypeLabel.set(id, label);
  }
  const country = ofacLabels(sets, 'CountryValues', 'Country');
  for (const [id, name] of country) if (name.toLowerCase() === 'undetermined') country.delete(id);
  const legalBasis = new Map<string, string>();
  for (const raw of elementsAt(sets, 'LegalBasisValues', 'LegalBasis')) {
    const basis = raw as Record<string, unknown>;
    const id = asText(basis['@_ID']);
    const shortRef = componentText(basis['@_LegalBasisShortRef']);
    if (id && shortRef) legalBasis.set(id, shortRef);
  }
  return {
    aliasType: ofacLabels(sets, 'AliasTypeValues', 'AliasType'),
    country,
    detailReference: ofacLabels(sets, 'DetailReferenceValues', 'DetailReference'),
    featureType: ofacLabels(sets, 'FeatureTypeValues', 'FeatureType'),
    idRegDocDateType: ofacLabels(sets, 'IDRegDocDateTypeValues', 'IDRegDocDateType'),
    idRegDocType: ofacLabels(sets, 'IDRegDocTypeValues', 'IDRegDocType'),
    legalBasis,
    list: ofacLabels(sets, 'ListValues', 'List'),
    locPartType: ofacLabels(sets, 'LocPartTypeValues', 'LocPartType'),
    relationType: ofacLabels(sets, 'RelationTypeValues', 'RelationType'),
    subTypeToPartyType,
    subTypeLabel,
    validity: ofacLabels(sets, 'ValidityValues', 'Validity'),
  };
}

/** One `<…Values>` reference set as an `ID → element text` map. */
function ofacLabels(
  sets: Record<string, unknown>,
  container: string,
  item: string,
): Map<string, string> {
  const labels = new Map<string, string>();
  for (const raw of elementsAt(sets, container, item)) {
    const value = raw as Record<string, unknown>;
    const id = asText(value['@_ID']);
    const label = asText(value['#text'] ?? value);
    if (id && label) labels.set(id, label);
  }
  return labels;
}

/**
 * Build a `profileId → { program, designationDate, legalBasis }` index from the
 * advanced schema's `<SanctionsEntries>` — see {@link foldOfacSanctionsEntry}.
 * Keyed by `ProfileID` (== the DistinctParty `FixedRef`).
 */
function buildOfacProgramIndex(
  sanctions: Record<string, unknown>,
  source: SourceCode,
  refs: OfacReferenceSets,
): Map<string, DeferredColumns> {
  const index = emptyOfacEntryIndex(new Map());
  for (const raw of elementsAt(sanctions, 'SanctionsEntries', 'SanctionsEntry')) {
    foldOfacSanctionsEntry(raw as Record<string, unknown>, source, refs, index);
  }
  return index.columns;
}

/** OFAC's label for the one list `ofac_sdn` publishes; `ofac_consolidated` publishes every other. */
const OFAC_SDN_LIST = 'SDN List';

/**
 * Whether the list labelled `list` is one `source` publishes: the SDN List for
 * `ofac_sdn`, any other list for `ofac_consolidated`. Each file carries a
 * party's entries on lists the other file publishes (a Consolidated party's SDN
 * List entry, an SDN party's Consolidated List entry), and their dates differ.
 */
export function isOfacSourceList(source: SourceCode, list: string): boolean {
  return source === 'ofac_sdn' ? list === OFAC_SDN_LIST : list !== OFAC_SDN_LIST;
}

/**
 * Joins the legal bases a designation publishes. The EU's regulation titles
 * carry commas (`2015/2043 (OJ L 300, p. 1)`), so they cannot be the separator.
 */
const LEGAL_BASIS_SEPARATOR = '; ';

/**
 * The `<SanctionsEntries>` index as it folds: the deferred columns per profile,
 * plus each profile's legal bases as a list, so a basis a later entry repeats
 * collapses into the one already read.
 */
interface OfacEntryIndex {
  /** Profile ID → every legal basis folded so far, in document order, duplicates collapsed. */
  bases: Map<string, string[]>;
  /** Profile ID → the deferred columns the entries folded so far publish. */
  columns: Map<string, DeferredColumns>;
}

/** An empty entry index whose columns land in `columns`. */
function emptyOfacEntryIndex(columns: Map<string, DeferredColumns>): OfacEntryIndex {
  return { bases: new Map(), columns };
}

/**
 * Fold one `<SanctionsEntry>` into the entry index, keyed by `ProfileID`. A party
 * has one entry per OFAC list it is on, and an entry has one `<EntryEvent>` per
 * legal basis it cites.
 *
 * - `program` — the entry's `<SanctionsMeasure><Comment>`s joined; a later entry
 *   that publishes any replaces an earlier one's, on any list.
 * - `designationDate` — the earliest `<EntryEvent><Date>` over the entries on a
 *   list the source publishes ({@link isOfacSourceList}): when OFAC first put
 *   the party on one of that file's lists. A later list's own date reflects a
 *   list reorganization, so a later entry never replaces an earlier date.
 * - `legalBasis` — the `LegalBasisShortRef` of every event on those same
 *   entries, in document order, duplicates collapsed.
 *
 * An entry whose `ListID` resolves to no label dates nothing and cites nothing,
 * and an event whose `LegalBasisID` resolves to none cites nothing. Shared by the
 * buffered {@link buildOfacProgramIndex} and the streaming scan, so both derive
 * the same index from the same document order.
 */
function foldOfacSanctionsEntry(
  entry: Record<string, unknown>,
  source: SourceCode,
  refs: OfacReferenceSets,
  index: OfacEntryIndex,
): void {
  const profileId = asText(entry['@_ProfileID']);
  if (!profileId) return;
  const columns = { ...index.columns.get(profileId) };
  const programs = asArray(entry.SanctionsMeasure as unknown)
    .map((m) => asText((m as Record<string, unknown>).Comment))
    .filter((x): x is string => Boolean(x));
  if (programs.length) columns.program = programs.join(', ');

  const list = refs.list.get(asText(entry['@_ListID']) ?? '');
  if (list && isOfacSourceList(source, list)) {
    const bases = index.bases.get(profileId) ?? [];
    for (const raw of asArray(entry.EntryEvent as unknown)) {
      const event = raw as Record<string, unknown>;
      const date = composeOfacDate(event.Date as Record<string, unknown> | undefined);
      if (date && !(columns.designationDate && columns.designationDate <= date)) {
        columns.designationDate = date;
      }
      const basis = refs.legalBasis.get(asText(event['@_LegalBasisID']) ?? '');
      if (basis && !bases.includes(basis)) bases.push(basis);
    }
    index.bases.set(profileId, bases);
    if (bases.length) columns.legalBasis = bases.join(LEGAL_BASIS_SEPARATOR);
  }
  index.columns.set(profileId, columns);
}

/** A calendar day as `[year, month, day]`, month and day 1-based. */
type CalendarDay = readonly [number, number, number];

/** `day` as `YYYY-MM-DD`. */
function isoDay([year, month, day]: CalendarDay): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * `first`…`last` as the one ISO 8601 unit it spans exactly — a day, a whole
 * month, or a whole year — or undefined when it spans none of them.
 */
function isoUnit(first: CalendarDay, last: CalendarDay): string | undefined {
  const [y1, m1, d1] = first;
  const [y2, m2, d2] = last;
  if (y1 !== y2) return;
  if (m1 === m2 && d1 === d2) return isoDay(first);
  if (m1 === m2 && d1 === 1 && d2 === daysInMonth(y2, m2)) return `${y1}-${pad2(m1)}`;
  if (m1 === 1 && d1 === 1 && m2 === 12 && d2 === 31) return String(y1);
  return;
}

/**
 * The first and last day one OFAC `<From>` / `<To>` point covers. OFAC publishes
 * every point with a Year, Month, and Day; a point that omits the finer parts
 * covers its whole month or year rather than its first day.
 */
function ofacPointDays(point: unknown): [CalendarDay, CalendarDay] | undefined {
  const node = point as Record<string, unknown> | undefined;
  const year = Number(asText(node?.Year));
  if (!Number.isInteger(year)) return;
  const month = Number(asText(node?.Month));
  const day = Number(asText(node?.Day));
  const lastMonth = month || 12;
  return [
    [year, month || 1, day || 1],
    [year, lastMonth, day || daysInMonth(year, lastMonth)],
  ];
}

/** One `DatePeriod` bound (`Start` or `End`) as the days from its `From` to its `To`. */
function ofacWindow(bound: unknown): [CalendarDay, CalendarDay] | undefined {
  const from = ofacPointDays(elementsAt(bound, 'From')[0]);
  if (!from) return;
  const to = ofacPointDays(elementsAt(bound, 'To')[0]) ?? from;
  return [from[0], to[1]];
}

/**
 * An OFAC advanced `<DatePeriod>` as ISO 8601 at the precision it publishes. The
 * period is a `Start` and an `End` bound, each a `From`…`To` window. When the
 * whole period — `Start/From` through `End/To` — is exactly one day, month, or
 * year, it is that unit (`1946-08`, `1938`). Otherwise it is an interval whose
 * ends take the precision of their own windows (`1955/1957`,
 * `1946-09-26/1946-12-07`); a window that is no single unit contributes its outer
 * day. `Approximate="true"` on either bound flags the date circa.
 */
function ofacPeriodDate(period: unknown): BirthDate | undefined {
  const [start] = elementsAt(period, 'Start');
  const [end] = elementsAt(period, 'End');
  const first = ofacWindow(start);
  if (!first) return;
  const last = ofacWindow(end) ?? first;
  const date =
    isoUnit(first[0], last[1]) ??
    `${isoUnit(...first) ?? isoDay(first[0])}/${isoUnit(...last) ?? isoDay(last[1])}`;
  const circa = [start, end].some(
    (bound) => asText((bound as Record<string, unknown> | undefined)?.['@_Approximate']) === 'true',
  );
  return birthDate(date, circa);
}

/** Month abbreviations as OFAC's display text writes them, in calendar order. */
const OFAC_DISPLAY_MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

/** One OFAC display point — `26 Aug 1988`, `Aug 1946`, or `1938` — as ISO 8601. */
function ofacDisplayPoint(text: string): string | undefined {
  const match = /^(?:(\d{1,2})\s+)?(?:([A-Za-z]{3})\s+)?(\d{4})$/.exec(text);
  if (!match) return;
  const [, day, monthName, year = ''] = match;
  if (!monthName) return day ? undefined : year;
  const month = OFAC_DISPLAY_MONTHS.indexOf(monthName.toLowerCase()) + 1;
  if (!month) return;
  if (!day) return `${year}-${pad2(month)}`;
  const d = Number(day);
  return d >= 1 && d <= daysInMonth(Number(year), month)
    ? isoDay([Number(year), month, d])
    : undefined;
}

/**
 * An OFAC standard-schema date of birth — the list's display text: `26 Aug 1988`,
 * `Aug 1946`, `1938`, a `circa` prefix, or two of them joined by `to` — as ISO
 * 8601 at the same precision (`1988-08-26`, `1955/1957`, circa `1951`). Text in
 * any other form stays whole, as published.
 */
function ofacDisplayDate(text: string): BirthDate {
  const circa = /^circa\s+/i.test(text);
  const ends = text
    .replace(/^circa\s+/i, '')
    .split(/\s+to\s+/i)
    .map(ofacDisplayPoint);
  if (ends.length > 2 || ends.some((end) => !end)) return { date: text };
  return birthDate(ends.join('/'), circa);
}

/** Compose an OFAC `<Date><Year>/<Month>/<Day></Date>` node into an ISO-ish string. */
function composeOfacDate(date: Record<string, unknown> | undefined): string | undefined {
  if (!date) return;
  const y = asText(date.Year);
  if (!y) return;
  const m = asText(date.Month);
  const d = asText(date.Day);
  if (m && d) return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  if (m) return `${y}-${m.padStart(2, '0')}`;
  return y;
}

/**
 * Parse one standard-schema `<sdnEntry>`. Null when the entry publishes no `uid`
 * or no usable name — the two fields the mirror key and the name index are built
 * from.
 *
 * The standard schema folds identity documents and every text feature into one
 * `idList`, typed by label. Only the entries the advanced schema reads as
 * identifiers are kept — an identity-document type or an identifier-class
 * feature — plus the vessel call sign, which this schema publishes under
 * `vesselInfo`; gender, sanctions notes, and vessel or aircraft descriptors stay
 * out, and are not read as features either, so this path publishes none. The
 * schema has no designation-date field, so none is set.
 */
function parseOfacStandard(
  e: Record<string, unknown>,
  source: SourceCode,
  rejections: IngestRejections,
): NormalizedDesignation | null {
  const uid = asText(e.uid);
  if (!uid) {
    rejections.missingIdentifier += 1;
    return null;
  }
  const first = asText(e.firstName);
  const last = asText(e.lastName);
  const sdnType = asText(e.sdnType)?.toLowerCase();
  const primaryName = [first, last].filter(Boolean).join(' ').trim() || last || first;
  if (!isUsableName(primaryName)) {
    rejections.unusableName += 1;
    return null;
  }

  const aliases: NameRecord[] = asArray(
    (e.akaList as Record<string, unknown> | undefined)?.aka as unknown,
  )
    .map((aka) => {
      const a = aka as Record<string, unknown>;
      const an = [asText(a.firstName), asText(a.lastName)].filter(Boolean).join(' ').trim();
      return {
        name: an || asText(a.lastName) || '',
        nameType: aliasNameType(asText(a.type), asText(a.category)?.toLowerCase() === 'weak'),
      };
    })
    .filter((a) => isUsableName(a.name));

  const identifiers = dedupe([
    ...elementsAt(e, 'idList', 'id').flatMap((id): IdentifierRecord[] => {
      const i = id as Record<string, unknown>;
      const type = asText(i.idType);
      const value = componentText(i.idNumber);
      if (!type || !value || !isOfacStandardIdentifier(type)) return [];
      const issueText = componentText(i.issueDate);
      const expirationText = componentText(i.expirationDate);
      const issue = issueText ? ofacDisplayDate(issueText) : undefined;
      const expiration = expirationText ? ofacDisplayDate(expirationText) : undefined;
      return [
        {
          type,
          value,
          ...opt('country', componentText(i.idCountry)),
          ...opt('issueDate', issue?.date),
          ...(issue?.circa ? { issueDateCirca: true as const } : {}),
          ...opt('expirationDate', expiration?.date),
          ...(expiration?.circa ? { expirationDateCirca: true as const } : {}),
        },
      ];
    }),
    ...textsAt(e, 'vesselInfo', 'callSign').map((value) => ({ type: 'Vessel Call Sign', value })),
  ]);

  const addresses = dedupe(
    elementsAt(e, 'addressList', 'address').flatMap((addr) => {
      const a = addr as Record<string, unknown>;
      const address = toAddress(
        [a.address1, a.address2, a.address3, a.city, a.stateOrProvince, a.postalCode].map(
          componentText,
        ),
        componentText(a.country),
      );
      return address ? [address] : [];
    }),
  );

  const datesOfBirth = birthRecords(
    textsAt(e, 'dateOfBirthList', 'dateOfBirthItem', 'dateOfBirth').map(ofacDisplayDate),
    textsAt(e, 'placeOfBirthList', 'placeOfBirthItem', 'placeOfBirth'),
  );

  const nationalities = dedupe([
    ...textsAt(e, 'nationalityList', 'nationality', 'country'),
    ...textsAt(e, 'citizenshipList', 'citizenship', 'country'),
  ]);

  const remarks = asText(e.remarks);
  return {
    id: `${source}:${uid}`,
    source,
    sourceEntryId: uid,
    entityType: mapOfacType(sdnType),
    primaryName,
    // Every `programList/program`, joined as the advanced schema joins a
    // SanctionsEntry's measures.
    ...opt('program', joinParts(elementsAt(e, 'programList', 'program').map(asText))),
    payload: {
      aliases,
      identifiers,
      addresses,
      datesOfBirth,
      nationalities,
      features: [],
      ...opt('remarks', remarks),
    },
  };
}

/** One name extracted from an advanced-schema `<Alias>`, with its provenance. */
interface OfacAliasName {
  isPrimary: boolean;
  name: string;
  nameType: NameRecord['nameType'];
}

/**
 * Parse one advanced-schema `<DistinctParty>`. With attributes available this
 * reads the stable `FixedRef` entry id, the entity type (via `PartySubTypeID` →
 * `PartyType`), the primary name and typed aliases (via `AliasTypeID` /
 * `LowQuality`), the detail groups (via `Feature` type labels and the
 * cross-reference index), the identity documents joined on the party's
 * `<Identity ID>`, and the party's own `<Comment>` as its remarks. The programme,
 * designation date, and legal basis come from the `<SanctionsEntries>` index, keyed
 * by profile id. Resilient to the deep nesting and to sparse records; null when the
 * party carries neither a `FixedRef` nor an `ID`, or no usable name. A dangling
 * cross-reference drops only the entry it would have produced.
 */
function parseOfacAdvanced(
  p: Record<string, unknown>,
  source: SourceCode,
  refs: OfacReferenceSets,
  xrefs: OfacCrossReferences,
  programsByProfile: DeferredDesignationFields,
  rejections: IngestRejections,
): NormalizedDesignation | null {
  const profile = (p.Profile ?? p.profile) as Record<string, unknown> | undefined;
  const id = asText(p['@_FixedRef']) ?? asText(p['@_ID']);
  if (!id) {
    rejections.missingIdentifier += 1;
    return null;
  }

  const identities = asArray((profile?.Identity ?? profile?.identity) as unknown);
  const collected: OfacAliasName[] = [];
  for (const ident of identities) {
    for (const aliasRaw of asArray((ident as Record<string, unknown>).Alias as unknown)) {
      const alias = aliasRaw as Record<string, unknown>;
      const aliasLabel = refs.aliasType.get(asText(alias['@_AliasTypeID']) ?? '');
      const lowQuality = asText(alias['@_LowQuality']) === 'true';
      const aliasPrimary = asText(alias['@_Primary']) === 'true';
      for (const dn of asArray(alias.DocumentedName as unknown)) {
        const parts = asArray((dn as Record<string, unknown>).DocumentedNamePart as unknown)
          .map((np) =>
            asText(
              ((np as Record<string, unknown>).NamePartValue as Record<string, unknown>)?.[
                '#text'
              ] ?? (np as Record<string, unknown>).NamePartValue,
            ),
          )
          .filter(Boolean);
        const name = parts.join(' ').trim();
        if (!isUsableName(name)) continue;
        collected.push({
          name,
          isPrimary: aliasPrimary,
          nameType: aliasPrimary ? 'primary' : aliasNameType(aliasLabel, lowQuality),
        });
      }
    }
  }
  const firstName = collected[0];
  if (!firstName) {
    rejections.unusableName += 1;
    return null;
  }

  // Primary = the alias flagged Primary (AliasTypeID 1403 "Name"); fall back to first.
  const primaryEntry = collected.find((n) => n.isPrimary) ?? firstName;
  const aliases: NameRecord[] = collected
    .filter((n) => n !== primaryEntry)
    .map((n) => ({ name: n.name, nameType: n.nameType }));

  const features = extractOfacFeatures(profile, refs, xrefs);
  // Identity documents first, then the identifier-class features, each in document order.
  const identifiers = dedupe([
    ...identities.flatMap(
      (ident) =>
        xrefs.documents.get(asText((ident as Record<string, unknown>)['@_ID']) ?? '') ?? [],
    ),
    ...features.identifiers,
  ]);
  const program = programsByProfile.get(id);

  return {
    id: `${source}:${id}`,
    source,
    sourceEntryId: id,
    entityType: mapOfacPartySubType(asText(profile?.['@_PartySubTypeID']), refs),
    primaryName: primaryEntry.name,
    ...(program?.program ? { program: program.program } : {}),
    ...(program?.legalBasis ? { legalBasis: program.legalBasis } : {}),
    ...(program?.designationDate ? { designationDate: program.designationDate } : {}),
    payload: {
      aliases,
      identifiers,
      addresses: dedupe(features.addresses),
      datesOfBirth: birthRecords(features.datesOfBirth, features.placesOfBirth),
      nationalities: dedupe(features.nationalities),
      features: dedupe(features.features),
      ...opt('remarks', componentText(p.Comment)),
    },
  };
}

/**
 * Map an advanced-schema `PartySubTypeID` to a coarse entity type. Vessel and
 * Aircraft are explicit sub-types; otherwise the parent `PartyType` distinguishes
 * Individual (person) from Entity (organization).
 */
function mapOfacPartySubType(subTypeId: string | undefined, refs: OfacReferenceSets): EntityType {
  if (!subTypeId) return 'unknown';
  const subLabel = refs.subTypeLabel.get(subTypeId)?.toLowerCase();
  if (subLabel === 'vessel') return 'vessel';
  if (subLabel === 'aircraft') return 'aircraft';
  const partyType = refs.subTypeToPartyType.get(subTypeId);
  if (partyType === '1') return 'person';
  if (partyType === '2' || partyType === '5') return 'organization';
  if (partyType === '4') return 'vessel'; // Transport without a specific sub-type
  return 'unknown';
}

/** The detail-group values a profile's `<Feature>`s publish, before dedupe and birth pairing. */
interface OfacFeatureValues {
  addresses: AddressRecord[];
  datesOfBirth: BirthDate[];
  features: FeatureRecord[];
  identifiers: IdentifierRecord[];
  nationalities: string[];
  placesOfBirth: string[];
}

/**
 * Feature labels whose text value identifies the party, as a document number
 * does, rather than describing it (a title, a vessel flag, an aircraft model).
 * Matched on the label OFAC publishes, never on its numeric type id.
 */
const OFAC_IDENTIFIER_FEATURES: ReadonlySet<string> = new Set([
  'SWIFT/BIC',
  'Website',
  'Email Address',
  'Phone Number',
  'Vessel Call Sign',
  'Other Vessel Call Sign',
  'Aircraft Tail Number',
  'Previous Aircraft Tail Number',
  "Aircraft Manufacturer's Serial Number (MSN)",
  'Aircraft Construction Number (also called L/N or S/N or F/N)',
  'Aircraft Mode S Transponder Code',
  'D-U-N-S Number',
  'BIK (RU)',
  'ISIN',
  'Equity Ticker',
  'MICEX Code',
  'UN/LOCODE',
]);

/**
 * OFAC gives each digital currency its own feature label, the currency code
 * after this prefix (`Digital Currency Address - XBT`). Matching the prefix lets a
 * currency OFAC adds later land without a code change, its code kept in the type.
 */
const OFAC_DIGITAL_CURRENCY_PREFIX = 'Digital Currency Address - ';

/**
 * Whether a feature OFAC labels `label` identifies the party
 * ({@link OFAC_IDENTIFIER_FEATURES}). The lists print a straight apostrophe in
 * `Aircraft Manufacturer's Serial Number (MSN)` and the change files a curly one.
 */
export function isOfacIdentifierFeature(label: string): boolean {
  return (
    OFAC_IDENTIFIER_FEATURES.has(label.replaceAll('’', "'")) ||
    (label.startsWith(OFAC_DIGITAL_CURRENCY_PREFIX) &&
      label.length > OFAC_DIGITAL_CURRENCY_PREFIX.length)
  );
}

/**
 * The identity-document types OFAC publishes — every `IDRegDocType` label in the
 * `<ReferenceValueSets>` of `SDN_ADVANCED.XML` and `CONS_ADVANCED.XML` as of the
 * 2026-09-23 publication. The advanced schema resolves these from the document
 * itself; the standard schema carries no reference sets, so its `idList` is
 * classified against this list instead. A type OFAC adds later is dropped from
 * a standard-schema harvest until it is listed here — a missing identifier rather
 * than a descriptive note presented as one.
 */
const OFAC_IDENTITY_DOCUMENT_TYPES: ReadonlySet<string> = new Set([
  'Afghan Money Service Provider License Number',
  'Aircraft Serial Identification',
  'Birth Certificate Number',
  'Bosnian Personal ID No.',
  'Branch Unit Number',
  'British National Overseas Passport',
  'Business Number',
  'Business Registration Document #',
  'Business Registration Number',
  'C.I.F.',
  'C.I.N.',
  'C.R. No.',
  'C.U.I.',
  'C.U.I.P.',
  'C.U.I.T.',
  'C.U.R.P.',
  'CNP (Personal Numerical Code)',
  'Cartilla de Servicio Militar Nacional',
  'Cedula No.',
  'Central Registration System Number',
  'Certificate of Incorporation Number',
  'Chamber of Commerce Number',
  'Chinese Commercial Code',
  "Citizen's Card Number",
  'Commercial Registry Number',
  'Company Number',
  'Credencial electoral',
  'D.N.I.',
  'Diplomatic Passport',
  "Driver's License No.",
  'Dubai Chamber of Commerce Membership No.',
  'Economic Register Number (CBLS)',
  'Electoral Registry No.',
  'Enterprise Number',
  'Entity Code',
  'Federal ID Card',
  'File Number',
  'Fiscal Code',
  'Folio Mercantil No.',
  'Global Intermediary Identification Number',
  'Government Gazette Number',
  'I.F.E.',
  'Identification Number',
  'Immigration No.',
  'Istanbul Chamber of Comm. No.',
  'Italian Fiscal Code',
  'Kenyan ID No.',
  'LE Number',
  'Legal Entity Number',
  'License',
  'MMSI',
  'MSB Registration Number',
  'Matricula Mercantil No',
  'Military Registration Number',
  'Moroccan Personal ID No.',
  'N.I.E.',
  'N.I.F.',
  'NIT #',
  'National Foreign ID Number',
  'National ID No.',
  'Numero Unico de Identificacao Tributaria (NUIT)',
  'Numero de Identidad',
  'Organization Code',
  'Paraguayan tax identification number',
  'Passport',
  'Permit Number',
  'Personal ID Card',
  'Pilot License Number',
  'Public Registration Number',
  'Public Security and Immigration No.',
  'R.F.C.',
  'RFC',
  'RIF #',
  'RTN',
  'RUC #',
  'Refugee ID Card',
  'Registered Charity No.',
  'Registration Certificate Number (Dubai)',
  'Registration ID',
  'Registration Number',
  'Residency Number',
  'Romanian C.R.',
  'Romanian Permanent Resident',
  'Romanian Tax Registration',
  'Russian State Individual Business Registration Number Pattern (OGRNIP)',
  'SRE Permit No.',
  'SSN',
  "Seafarer's Identification Document",
  'Serial No.',
  'Stateless Person ID Card',
  'Stateless Person Passport',
  'Tarjeta de Identidad',
  'Tax ID No.',
  'Tazkira National ID Card',
  'Tourism License No.',
  'Trade License No.',
  'Trademark number',
  'Travel Document Number',
  'Turkish Identification Number',
  'UAE Identification',
  'UK Company Number',
  'US FEIN',
  'Unified Social Credit Code (USCC)',
  'United Social Credit Code Certificate (USCCC)',
  'V.A.T. Number',
  'Vessel Registration Identification',
  'VisaNumberID',
]);

/**
 * Whether a standard-schema `idList` entry is an identifier the advanced schema
 * would also read: an identity document or an identifier-class feature.
 */
function isOfacStandardIdentifier(idType: string): boolean {
  return OFAC_IDENTITY_DOCUMENT_TYPES.has(idType) || isOfacIdentifierFeature(idType);
}

/**
 * Pull the detail-group values out of a profile's `<Feature>`s, matched by
 * feature-type label. A birthdate is a `DatePeriod`; a place of birth is free
 * text in the `VersionDetail`; an address, nationality, or citizenship is a
 * `VersionLocation` resolved through the cross-reference index — a nationality
 * or citizenship target renders to its one country-name part. An
 * identifier-class feature ({@link isOfacIdentifierFeature}) is an identifier
 * typed by its label verbatim, its `VersionDetail` text the value and its
 * version's `Comment` the note, with no country. Every other feature (gender, title, vessel flag, registration
 * country, …) is a descriptive feature typed by its label verbatim
 * ({@link ofacFeatureValues}), so a label OFAC adds later lands without a code
 * change. A feature whose type resolves to no label publishes nothing.
 */
function extractOfacFeatures(
  profile: Record<string, unknown> | undefined,
  refs: OfacReferenceSets,
  xrefs: OfacCrossReferences,
): OfacFeatureValues {
  const values: OfacFeatureValues = {
    addresses: [],
    datesOfBirth: [],
    features: [],
    identifiers: [],
    nationalities: [],
    placesOfBirth: [],
  };
  for (const featRaw of asArray(profile?.Feature as unknown)) {
    const feat = featRaw as Record<string, unknown>;
    const label = refs.featureType.get(asText(feat['@_FeatureTypeID']) ?? '');
    for (const versionRaw of asArray(feat.FeatureVersion as unknown)) {
      const version = versionRaw as Record<string, unknown>;
      const locations = elementsAt(version, 'VersionLocation').flatMap((vl) => {
        const location = xrefs.locations.get(
          asText((vl as Record<string, unknown>)['@_LocationID']) ?? '',
        );
        return location ? [location] : [];
      });
      switch (label?.toLowerCase()) {
        case 'birthdate': {
          const date = ofacPeriodDate(elementsAt(version, 'DatePeriod')[0]);
          if (date) values.datesOfBirth.push(date);
          break;
        }
        case 'place of birth': {
          const place = componentText(version.VersionDetail);
          if (place) values.placesOfBirth.push(place);
          break;
        }
        case 'location':
          values.addresses.push(...locations);
          break;
        case 'nationality country':
        case 'citizenship country':
          values.nationalities.push(...locations.map((l) => l.full));
          break;
        default:
          if (!label) break;
          if (isOfacIdentifierFeature(label)) {
            const value = componentText(version.VersionDetail);
            const note = componentText(version.Comment);
            if (value) values.identifiers.push({ type: label, value, ...opt('note', note) });
          } else {
            values.features.push(...ofacFeatureValues(label, version, refs, locations));
          }
      }
    }
  }
  return values;
}

/**
 * A descriptive feature version's values, typed `type`, in whichever of OFAC's
 * four value shapes it publishes: a `DatePeriod` as ISO 8601 at its published
 * precision (the Birthdate rule), `circa` when flagged approximate; a
 * `VersionLocation` as its rendered location; a `VersionDetail` whose
 * `DetailReferenceID` names a `<DetailReference>`, as that label; or the
 * `VersionDetail` text. A reference that resolves to nothing and an empty value
 * publish nothing.
 */
function ofacFeatureValues(
  type: string,
  version: Record<string, unknown>,
  refs: OfacReferenceSets,
  locations: readonly AddressRecord[],
): FeatureRecord[] {
  const date = ofacPeriodDate(elementsAt(version, 'DatePeriod')[0]);
  const details = elementsAt(version, 'VersionDetail').map((detail) => {
    const referenceId = asText((detail as Record<string, unknown>)['@_DetailReferenceID']);
    return componentText(referenceId ? refs.detailReference.get(referenceId) : detail);
  });
  return [
    ...(date ? [{ type, value: date.date, ...(date.circa ? { circa: date.circa } : {}) }] : []),
    ...locations.map((location) => ({ type, value: location.full })),
    ...details.flatMap((value) => (value ? [{ type, value }] : [])),
  ];
}

/** The entity type for OFAC's plain label (`individual`), as the standard schema and the change files print it. */
export function mapOfacType(t: string | undefined): EntityType {
  switch (t) {
    case 'individual':
      return 'person';
    case 'entity':
      return 'organization';
    case 'vessel':
      return 'vessel';
    case 'aircraft':
      return 'aircraft';
    default:
      return 'unknown';
  }
}

// ─── EU (xmlFullSanctionsList_1_1) ──────────────────────────────────────────────

/** Normalize a decoded EU text stream. Shares {@link parseEuEntity} with {@link parseEu}. */
export function streamEuFromText(
  textChunks: AsyncIterable<string>,
  state: HarvestState,
): AsyncGenerator<NormalizedDesignation> {
  return streamFlatRecords(textChunks, ['sanctionEntity', 'SanctionEntity'], (record) =>
    parseEuEntity(record, state.rejections),
  );
}

function buildEuIngester(): SanctionsIngester {
  const ingester = buildStreamingIngester({
    source: 'eu',
    url: () => getServerConfig().euFsfUrl,
    stream: streamEuFromText,
    rootDateAttribute: 'generationDate',
  });
  return {
    ...ingester,
    checkRegulations: (held, signal) =>
      checkRegulations(ingester.report().publishedAt, held, signal),
  };
}

export function parseEu(
  doc: Record<string, unknown>,
  rejections: IngestRejections = createRejections(),
): NormalizedDesignation[] {
  const root = (doc.export ?? doc) as Record<string, unknown>;
  return asArray((root.sanctionEntity ?? root.SanctionEntity) as unknown)
    .map((raw) => parseEuEntity(raw as Record<string, unknown>, rejections))
    .filter(Boolean) as NormalizedDesignation[];
}

/**
 * Normalize one EU `<sanctionEntity>`: the {@link euPrimaryAlias} names it, and
 * every other alias follows in document order. Null when the entity carries
 * neither a `logicalId` nor an `euReferenceNumber`, or no usable name.
 */
function parseEuEntity(
  e: Record<string, unknown>,
  rejections: IngestRejections,
): NormalizedDesignation | null {
  const id = asText(e['@_logicalId']) ?? asText(e['@_euReferenceNumber']);
  if (!id) {
    rejections.missingIdentifier += 1;
    return null;
  }
  const subjectType = (e.subjectType as Record<string, unknown> | undefined)?.['@_code'];
  const nameAliases = asArray(e.nameAlias as unknown)
    .map((n): EuNameAlias => {
      const na = n as Record<string, unknown>;
      const whole = asText(na['@_wholeName']);
      return {
        name:
          whole ?? [asText(na['@_firstName']), asText(na['@_lastName'])].filter(Boolean).join(' '),
        strong: asText(na['@_strong']) !== 'false',
        language: asText(na['@_nameLanguage']),
        hasFunction: asText(na['@_function']) !== undefined,
      };
    })
    .filter((n) => isUsableName(n.name));
  const [first] = nameAliases;
  if (!first) {
    rejections.unusableName += 1;
    return null;
  }
  const primary = euPrimaryAlias(first, nameAliases);
  const citizenships = asArray(e.citizenship as unknown).flatMap((c) => {
    const country = euText(c, 'countryDescription');
    return country ? [country] : [];
  });
  // The entity's own remark, then the notes on its names (`low quality alias`,
  // `formerly known as`), which repeat from name to name and across languages.
  const remarks = dedupe(
    [...elementsAt(e, 'remark'), ...elementsAt(e, 'nameAlias', 'remark')].flatMap(
      (remark) => asText(remark) ?? [],
    ),
  );

  return {
    id: `eu:${id}`,
    source: 'eu',
    sourceEntryId: id,
    entityType: mapEuType(asText(subjectType)),
    primaryName: primary.name,
    ...opt(
      'program',
      asText((e.regulation as Record<string, unknown> | undefined)?.['@_programme']),
    ),
    // The entity-level regulation's title (`2024/1488 (OJ L27052024)`) — never the
    // `regulationSummary` a detail element carries for its own amendment.
    ...opt(
      'legalBasis',
      dedupe(elementsAt(e, 'regulation').flatMap((r) => euText(r, 'numberTitle') ?? [])).join(
        LEGAL_BASIS_SEPARATOR,
      ),
    ),
    // The entity's own designation date. The entity-level <regulation> is the
    // latest act touching the entry (usually an amendment), so its publication
    // date is not when the entry was designated.
    ...opt('designationDate', asText(e['@_designationDate'])),
    ...opt('referenceNumber', asText(e['@_euReferenceNumber'])),
    // Published on every entity, empty on most (`unitedNationId=""`).
    ...opt('unReferenceNumber', componentText(e['@_unitedNationId'])),
    payload: {
      aliases: nameAliases
        .filter((n) => n !== primary)
        .map((n) => ({
          name: n.name,
          nameType: (n.strong ? 'aka' : 'low-quality-aka') as NameRecord['nameType'],
        })),
      identifiers: dedupe([
        ...asArray(e.identification as unknown).flatMap(euIdentifier),
        ...elementsAt(e, 'address', 'contactInfo').flatMap(euContact),
      ]),
      addresses: dedupe(asArray(e.address as unknown).flatMap(euAddress)),
      datesOfBirth: dedupe(asArray(e.birthdate as unknown).flatMap(euBirth)),
      nationalities: dedupe(citizenships),
      // The role a name's `function` states, in each language the list writes it.
      features: dedupe(
        asArray(e.nameAlias as unknown).flatMap((n) => euText(n, 'function') ?? []),
      ).map((value) => ({ type: 'function', value })),
      ...opt('remarks', remarks.join('\n')),
    },
  };
}

/** One usable EU `<nameAlias>`, with what {@link euPrimaryAlias} reads from it. */
interface EuNameAlias {
  /** The alias carries a `function`, which the list writes on the designee's main entry. */
  hasFunction: boolean;
  /** The `nameLanguage` tag. A tag, not a script: `EN` also marks Cyrillic text. */
  language: string | undefined;
  name: string;
  strong: boolean;
}

/** A letter of the Latin script. */
const LATIN_LETTER = /[^\P{L}\P{Script=Latin}]/u;

/** A name written in the Latin script: some Latin letter, and no letter of another script. */
function isLatinScript(name: string): boolean {
  return LATIN_LETTER.test(name) && !hasOtherScriptLetter(name);
}

/**
 * The alias that names an EU entity. The file publishes no primary name, only
 * aliases in whichever languages it translates them into, so the first is
 * often Greek, Cyrillic, or a Swedish spelling. The main entry is the first
 * Latin-script alias carrying a `function`. With none, an entity whose first
 * alias is written in another script is named by its first Latin-script `EN`
 * alias, else its first untagged one, else its first Latin-script alias; an
 * `EN` alias never outranks a Latin first alias, since the list also tags
 * nicknames and acronyms `EN` (`Pharaoh`, `IG`). Otherwise the first alias
 * stands, as it does when no alias is in Latin script.
 */
function euPrimaryAlias(first: EuNameAlias, aliases: readonly EuNameAlias[]): EuNameAlias {
  const latin = aliases.filter((a) => isLatinScript(a.name));
  const withFunction = latin.find((a) => a.hasFunction);
  if (withFunction) return withFunction;
  if (!hasOtherScriptLetter(first.name)) return first;
  return (
    latin.find((a) => a.language === 'EN') ??
    latin.find((a) => a.language === undefined) ??
    latin[0] ??
    first
  );
}

/**
 * One EU attribute value as published. The list writes `UNKNOWN` (with country
 * code `00`) where it has no country; the shared placeholder rule reads that as
 * absence.
 */
function euText(element: unknown, attribute: string): string | undefined {
  return componentText((element as Record<string, unknown>)[`@_${attribute}`]);
}

/** The flags an EU `<identification>` marks a document with, each `true` or `false` on every one. */
const EU_VALIDITY_FLAGS = ['knownExpired', 'knownFalse', 'reportedLost', 'revokedByIssuer'];

/**
 * An EU `<identification>`: its type description, number, issuing country,
 * published dates (`issueDate`, `validFrom`, and `validTo` as `expirationDate`),
 * and the name of each {@link EU_VALIDITY_FLAGS} flag set on it. A `validTo`
 * date in the past is not a mark: the list says so itself when it knows a
 * document expired.
 */
function euIdentifier(element: unknown): IdentifierRecord[] {
  const type = euText(element, 'identificationTypeDescription');
  const value = euText(element, 'number');
  if (!type || !value) return [];
  const marks = EU_VALIDITY_FLAGS.filter((flag) => euText(element, flag) === 'true');
  return [
    {
      type,
      value,
      ...opt('country', euText(element, 'countryDescription')),
      ...opt('issueDate', euText(element, 'issueDate')),
      ...opt('validFrom', euText(element, 'validFrom')),
      ...opt('expirationDate', euText(element, 'validTo')),
      ...opt('validity', marks.join('; ')),
    },
  ];
}

/** The kinds of `<contactInfo>` the EU list publishes, labelled as OFAC labels the same values. */
const EU_CONTACT_LABELS: ReadonlyMap<string, string> = new Map([
  ['WEB', 'Website'],
  ['PHONE', 'Phone Number'],
  ['EMAIL', 'Email Address'],
  ['FAX', 'Fax Number'],
]);

/**
 * An EU `<contactInfo>` as an identifier, its value whole: the list writes several
 * numbers in one element (`668 33 01; 0300- 820 91 99`). A key outside
 * {@link EU_CONTACT_LABELS} is its own label. It takes no country from the address
 * it sits under: an identifier's country is its issuer's, and the GLEIF
 * cross-reference matches registration numbers by it.
 */
function euContact(element: unknown): IdentifierRecord[] {
  const key = euText(element, 'key');
  const value = euText(element, 'value');
  return key && value ? [{ type: EU_CONTACT_LABELS.get(key) ?? key, value }] : [];
}

/** An EU `<address>`, skipped when it publishes nothing but the `UNKNOWN` country. */
function euAddress(element: unknown): AddressRecord[] {
  const address = toAddress(
    ['street', 'poBox', 'place', 'city', 'region', 'zipCode'].map((a) => euText(element, a)),
    euText(element, 'countryDescription'),
  );
  return address ? [address] : [];
}

/**
 * An EU `<birthdate>`: the full date, else the year (with the month when the
 * list publishes one), else the `yearRangeFrom`/`yearRangeTo` range; `circa`
 * when the element flags the date approximate; and the birthplace published on
 * the same element. The date and place are one published fact, so they stay one
 * entry.
 */
function euBirth(element: unknown): DobRecord[] {
  const year = euText(element, 'year');
  const month = euText(element, 'monthOfYear');
  const date =
    euText(element, 'birthdate') ??
    (year && month ? `${year}-${month.padStart(2, '0')}` : year) ??
    yearRange(euText(element, 'yearRangeFrom'), euText(element, 'yearRangeTo'));
  const birth = date ? birthDate(date, euText(element, 'circa') === 'true') : undefined;
  const place = joinParts(
    ['place', 'city', 'region', 'countryDescription'].map((a) => euText(element, a)),
  );
  return birth || place ? [{ ...birth, ...opt('place', place) }] : [];
}

function mapEuType(code: string | undefined): EntityType {
  if (code === 'P' || code?.toLowerCase() === 'person') return 'person';
  if (code === 'E' || code?.toLowerCase() === 'enterprise') return 'organization';
  return 'unknown';
}

/**
 * The names a record publishes in their native script at `path` below `node` (UK
 * `NonLatinNames/NonLatinName/NameNonLatinScript`, UN `NAME_ORIGINAL_SCRIPT`), as
 * published but trimmed, each typed `nameType`. An empty element, or one a lossy
 * decode left U+FFFD in, adds none. They follow the record's other names, so a
 * name both blocks spell alike stays matched on the earlier one.
 */
function nativeScriptNames(
  node: unknown,
  nameType: NameRecord['nameType'],
  ...path: string[]
): NameRecord[] {
  return elementsAt(node, ...path)
    .map(asText)
    .filter(isUsableName)
    .map((name) => ({ name, nameType }));
}

// ─── UK Sanctions List (UKSL, FCDO) ─────────────────────────────────────────────

/**
 * Normalize a decoded UK text stream. Shares {@link parseUkDesignation} with
 * {@link parseUk}. The list dates itself in `<DateGenerated>` (`DD/MM/YYYY`, once,
 * before the first designation), a text-only element that has no record body,
 * so it is read from its parsed fragment directly.
 */
export async function* streamUkFromText(
  textChunks: AsyncIterable<string>,
  state: HarvestState,
): AsyncGenerator<NormalizedDesignation> {
  const tags = ['DateGenerated', 'Designation', 'designation'];
  for await (const fragment of scanRecordFragments(textChunks, tags)) {
    const doc = parseXml<Record<string, unknown>>(fragment.xml);
    if (fragment.name === 'DateGenerated') {
      const generated = asText(doc.DateGenerated);
      const publishedAt = generated && isoDocumentDate(ukDate(generated));
      if (publishedAt) state.publishedAt = publishedAt;
      continue;
    }
    const record = parseUkDesignation(recordBody(doc, fragment.name), state.rejections);
    if (record) yield record;
  }
}

function buildUkIngester(): SanctionsIngester {
  return buildStreamingIngester({
    source: 'uk',
    url: () => getServerConfig().ukSanctionsUrl,
    stream: streamUkFromText,
  });
}

export function parseUk(
  doc: Record<string, unknown>,
  rejections: IngestRejections = createRejections(),
): NormalizedDesignation[] {
  // UKSL XML root is <Sanctions...><Designations><Designation>. Famously messy;
  // be defensive about every field.
  const root = (doc.Designations ?? doc.UKSanctionsList ?? doc) as Record<string, unknown>;
  const designations = asArray((root.Designation ?? root.designation) as unknown);
  const list = designations.length
    ? designations
    : asArray(
        ((doc as Record<string, unknown>).Designations as Record<string, unknown> | undefined)
          ?.Designation as unknown,
      );
  return list
    .map((raw) => parseUkDesignation(raw as Record<string, unknown>, rejections))
    .filter(Boolean) as NormalizedDesignation[];
}

/**
 * Normalize one UKSL `<Designation>`. Null when the designation carries none of
 * the three identifier spellings, or no usable name.
 */
function parseUkDesignation(
  d: Record<string, unknown>,
  rejections: IngestRejections,
): NormalizedDesignation | null {
  const id = asText(d.UniqueID) ?? asText(d.OFSIGroupID) ?? asText(d['@_UniqueID']);
  if (!id) {
    rejections.missingIdentifier += 1;
    return null;
  }
  const names = asArray((d.Names as Record<string, unknown> | undefined)?.Name as unknown)
    .map((n) => {
      const nm = n as Record<string, unknown>;
      const parts = [
        asText(nm.Name1),
        asText(nm.Name2),
        asText(nm.Name3),
        asText(nm.Name4),
        asText(nm.Name5),
        asText(nm.Name6),
      ].filter(Boolean);
      const whole =
        asText(nm.NameType) && parts.length
          ? parts.join(' ')
          : (asText(nm.WholeName) ?? parts.join(' '));
      return { name: whole, nameType: aliasNameType(asText(nm.AliasStrength)) };
    })
    .filter((n) => isUsableName(n.name));
  const fallbackName =
    asText(d.Name) ?? asText((d.Names as Record<string, unknown> | undefined)?.WholeName);
  // The first name is the primary, whatever its NameType; the rest are its aliases.
  const primary = names[0]?.name ?? fallbackName;
  if (!isUsableName(primary)) {
    rejections.unusableName += 1;
    return null;
  }
  // Person-only details (dates, birthplaces, nationalities, passports, national
  // IDs) are published under IndividualDetails, never directly on Designation.
  const individuals = elementsAt(d, 'IndividualDetails', 'Individual');
  const documents = documentDetails([
    ...ukDocuments('Passport', individuals, 'Passport'),
    ...ukDocuments('National Identifier', individuals, 'NationalIdentifier'),
  ]);
  // `LastUpdated` is when the record last changed, not when it was designated.
  const designated = asText(d.DateDesignated);
  const lastUpdated = componentText(d.LastUpdated);
  const subsidiaries = dedupe(textsAt(d, 'EntityDetails', 'Entity', 'Subsidiaries', 'Subsidiary'));
  const parentCompanies = dedupe(
    textsAt(d, 'EntityDetails', 'Entity', 'ParentCompanies', 'ParentCompany'),
  );

  return {
    id: `uk:${id}`,
    source: 'uk',
    sourceEntryId: id,
    entityType: mapUkType(asText(d.IndividualEntityShip ?? d.GroupType)),
    primaryName: primary,
    ...opt('program', asText(d.RegimeName)),
    // The list names a regime by the regulations it is made under (`The Russia
    // (Sanctions) (EU Exit) Regulations 2019`), so the name is the designation's
    // legal basis as well as its programme.
    ...opt('legalBasis', asText(d.RegimeName)),
    ...opt('designationDate', designated && ukDate(designated)),
    // The legacy OFSI Group ID. The UK list issues none for a designation made
    // after 28 Jan 2026, and one Group ID can cover two designations.
    ...opt('referenceNumber', asText(d.OFSIGroupID)),
    ...opt('unReferenceNumber', componentText(d.UNReferenceNumber)),
    payload: {
      aliases: [
        ...names.slice(1),
        // The list does not say which name each one renders, so none is typed primary.
        ...nativeScriptNames(d, 'aka', 'NonLatinNames', 'NonLatinName', 'NameNonLatinScript'),
      ],
      identifiers: dedupe([
        ...documents.identifiers,
        ...ukIdentifiers(
          'Business Registration Number',
          d,
          'EntityDetails',
          'Entity',
          'BusinessRegistrationNumbers',
          'BusinessRegistrationNumber',
        ),
        ...ukIdentifiers('IMO Number', d, 'ShipDetails', 'Ship', 'IMONumbers', 'IMONumber'),
        // Contact details, labelled as OFAC labels the same values.
        ...ukIdentifiers('Phone Number', d, 'PhoneNumbers', 'PhoneNumber'),
        ...ukIdentifiers('Email Address', d, 'EmailAddresses', 'EmailAddress'),
        ...ukIdentifiers('Website', d, 'Websites', 'Website'),
      ]),
      addresses: dedupe(
        elementsAt(d, 'Addresses', 'Address').flatMap((raw) => {
          const a = raw as Record<string, unknown>;
          const address = toAddress(
            [
              a.AddressLine1,
              a.AddressLine2,
              a.AddressLine3,
              a.AddressLine4,
              a.AddressLine5,
              a.AddressLine6,
              a.AddressPostalCode,
            ].map(componentText),
            componentText(a.AddressCountry),
          );
          return address ? [address] : [];
        }),
      ),
      datesOfBirth: birthRecords(
        textsAt(individuals, 'DOBs', 'DOB').map((dob) => ({ date: ukDate(dob) })),
        elementsAt(individuals, 'BirthDetails', 'Location').flatMap((raw) => {
          const l = raw as Record<string, unknown>;
          const place = joinParts([componentText(l.TownOfBirth), componentText(l.CountryOfBirth)]);
          return place ? [place] : [];
        }),
      ),
      nationalities: dedupe(textsAt(individuals, 'Nationalities', 'Nationality')),
      // Document order. A position holds `|` as text, so only the two elements the
      // list writes as `|`-separated lists are split.
      features: dedupe([
        ...ukTextFeatures('Title', d, 'Titles'),
        ...ukListFeatures(d, 'DesignationSource'),
        ...ukListFeatures(d, 'SanctionsImposed'),
        ...documents.features,
        ...ukTextFeatures('Position', individuals, 'Positions'),
        ...ukTextFeatures('TypeOfEntity', d, 'EntityDetails', 'Entity', 'TypeOfEntities'),
        ...ukShipFeatures(d),
      ]),
      ...opt('lastUpdated', lastUpdated && ukDate(lastUpdated)),
      ...opt('statementOfReasons', componentText(d.UKStatementofReasons)),
      ...(subsidiaries.length > 0 ? { subsidiaries } : {}),
      ...(parentCompanies.length > 0 ? { parentCompanies } : {}),
      ...opt('remarks', asText(d.OtherInformation)),
    },
  };
}

/**
 * One feature per part of a UK element the list publishes as one `|`-separated
 * list (`Asset freeze|Travel Ban`, `UK|UN`), typed by the element name, trimmed,
 * in published order. For `SanctionsImposed` the string is the source, never
 * `SanctionsImposedIndicators`: every indicator is false on a shipping or trade
 * sanction, and no indicator names several of the published measures.
 */
function ukListFeatures(d: Record<string, unknown>, element: string): FeatureRecord[] {
  return textsAt(d, element)
    .flatMap((list) => list.split('|').map(componentText))
    .filter((value): value is string => Boolean(value))
    .map((value) => ({ type: element, value }));
}

/** One feature per `element` in the wrapper at `path`, typed by the element name, its text whole. */
function ukTextFeatures(element: string, node: unknown, ...path: string[]): FeatureRecord[] {
  return textsAt(node, ...path, element).map((value) => ({ type: element, value }));
}

/**
 * A ship's published details but its IMO number (an identifier), typed by the
 * element the list publishes each value in (`CurrentBelievedFlagOfShip`,
 * `TypeOfShip`, `YearBuilt`, …), in document order. Each detail sits in its own
 * wrapper element (`CurrentBelievedFlagOfShips`, `YearsBuilt`), which names no value.
 */
function ukShipFeatures(d: Record<string, unknown>): FeatureRecord[] {
  return elementsAt(d, 'ShipDetails', 'Ship').flatMap((ship) =>
    Object.entries(ship as Record<string, unknown>)
      .filter(([wrapper]) => wrapper !== 'IMONumbers')
      .flatMap(([, wrappers]) => asArray(wrappers))
      .flatMap((wrapper) =>
        typeof wrapper === 'object' && wrapper !== null ? Object.entries(wrapper) : [],
      )
      .filter(([type]) => !type.startsWith('@_') && type !== '#text')
      .flatMap(([type, values]) => textsAt(values).map((value) => ({ type, value }))),
  );
}

/**
 * A UKSL date, published `DD/MM/YYYY`, as ISO 8601. The list writes `dd`, `mm`,
 * or `00` for a component it does not know; that component is absent, so
 * `dd/mm/1952` is `1952` and `dd/08/1961` is `1961-08`. A bare year is already
 * ISO. Any other text — a masked year (`15/08/19yy`), a day with no month, a date
 * that does not exist — has no ISO form and stays as published.
 */
function ukDate(text: string): string {
  const match = /^(\d{2}|dd)\/(\d{2}|mm)\/(\d{4})$/i.exec(text);
  if (!match) return text;
  const [, dd = '', mm = '', year = ''] = match;
  // `Number` reads a placeholder (`dd`, `mm`, `00`) as NaN or 0 — absent.
  const day = Number(dd) || undefined;
  const month = Number(mm) || undefined;
  if (month === undefined) return day === undefined ? year : text;
  if (month > 12) return text;
  if (day === undefined) return `${year}-${mm}`;
  return day <= daysInMonth(Number(year), month) ? `${year}-${mm}-${dd}` : text;
}

/**
 * The UKSL documents printed as `element` (`Passport`, `NationalIdentifier`), each
 * read on its own so that a note stays on the number it is printed with. The
 * issuing country appears only inside that note, `…AdditionalInformation`.
 */
function ukDocuments(
  type: string,
  individuals: readonly unknown[],
  element: 'NationalIdentifier' | 'Passport',
): PublishedDocument[] {
  return elementsAt(individuals, `${element}Details`, element).map((document) => ({
    type,
    numbers: textsAt(document, `${element}Number`),
    note: textsAt(document, `${element}AdditionalInformation`).join('\n'),
  }));
}

/**
 * UKSL identifiers carry no type field and no issuing country — each kind sits in
 * its own element, so the element names the type.
 */
function ukIdentifiers(type: string, node: unknown, ...path: string[]): IdentifierRecord[] {
  return textsAt(node, ...path).map((value) => ({ type, value }));
}

function mapUkType(t: string | undefined): EntityType {
  const v = t?.toLowerCase();
  if (v === 'individual' || v === 'person') return 'person';
  if (v === 'entity' || v === 'organisation' || v === 'organization') return 'organization';
  if (v === 'ship' || v === 'vessel') return 'vessel';
  return 'unknown';
}

// ─── UN Security Council Consolidated List ───────────────────────────────────────

/**
 * Normalize a decoded UN text stream. The list carries its two entity kinds as
 * two record elements, so the tag that matched is what classifies the record.
 * Shares {@link parseUnEntry} with {@link parseUn}.
 */
export function streamUnFromText(
  textChunks: AsyncIterable<string>,
  state: HarvestState,
): AsyncGenerator<NormalizedDesignation> {
  return streamFlatRecords(textChunks, ['INDIVIDUAL', 'ENTITY'], (record, tag) =>
    parseUnEntry(record, tag === 'ENTITY' ? 'organization' : 'person', state.rejections),
  );
}

function buildUnIngester(): SanctionsIngester {
  return buildStreamingIngester({
    source: 'un',
    url: () => getServerConfig().unScUrl,
    stream: streamUnFromText,
    rootDateAttribute: 'dateGenerated',
  });
}

export function parseUn(
  doc: Record<string, unknown>,
  rejections: IngestRejections = createRejections(),
): NormalizedDesignation[] {
  const root = (doc.CONSOLIDATED_LIST ?? doc) as Record<string, unknown>;
  const individuals = asArray(
    (root.INDIVIDUALS as Record<string, unknown> | undefined)?.INDIVIDUAL as unknown,
  ).map((i) => parseUnEntry(i as Record<string, unknown>, 'person', rejections));
  const entities = asArray(
    (root.ENTITIES as Record<string, unknown> | undefined)?.ENTITY as unknown,
  ).map((e) => parseUnEntry(e as Record<string, unknown>, 'organization', rejections));
  return [...individuals, ...entities].filter(Boolean) as NormalizedDesignation[];
}

/**
 * Normalize one UN `<INDIVIDUAL>` / `<ENTITY>`. Null when the record carries
 * neither a `DATAID` nor a `REFERENCE_NUMBER`, or no usable name.
 */
function parseUnEntry(
  e: Record<string, unknown>,
  entityType: EntityType,
  rejections: IngestRejections,
): NormalizedDesignation | null {
  const id = asText(e.DATAID) ?? asText(e.REFERENCE_NUMBER);
  if (!id) {
    rejections.missingIdentifier += 1;
    return null;
  }
  const nameParts = [
    asText(e.FIRST_NAME),
    asText(e.SECOND_NAME),
    asText(e.THIRD_NAME),
    asText(e.FOURTH_NAME),
  ].filter(Boolean);
  const primary =
    entityType === 'organization'
      ? (asText(e.FIRST_NAME) ?? nameParts.join(' '))
      : nameParts.join(' ');
  if (!isUsableName(primary)) {
    rejections.unusableName += 1;
    return null;
  }

  const aliases: NameRecord[] = [
    ...asArray(e.INDIVIDUAL_ALIAS ?? e.ENTITY_ALIAS)
      .map((a) => {
        const al = a as Record<string, unknown>;
        return {
          name: asText(al.ALIAS_NAME) ?? '',
          nameType: aliasNameType(asText(al.QUALITY)),
        };
      })
      .filter((a) => isUsableName(a.name)),
    // The primary name in the script it was published in: typed as OFAC types its
    // native-script rendering of a primary name.
    ...nativeScriptNames(e, 'primary', 'NAME_ORIGINAL_SCRIPT'),
  ];

  // A BETWEEN date publishes only its year range; it renders as an ISO 8601
  // interval (`1973/1974`). TYPE_OF_DATE APPROXIMATELY flags the date circa.
  const dates = asArray(e.INDIVIDUAL_DATE_OF_BIRTH).flatMap((d) => {
    const dd = d as Record<string, unknown>;
    const date =
      componentText(dd.DATE) ??
      componentText(dd.YEAR) ??
      yearRange(componentText(dd.FROM_YEAR), componentText(dd.TO_YEAR));
    return date ? [birthDate(date, asText(dd.TYPE_OF_DATE) === 'APPROXIMATELY')] : [];
  });
  const places = asArray(e.INDIVIDUAL_PLACE_OF_BIRTH).flatMap((p) => {
    const pp = p as Record<string, unknown>;
    const place = joinParts([pp.STREET, pp.CITY, pp.STATE_PROVINCE, pp.COUNTRY].map(componentText));
    return place ? [place] : [];
  });

  const nationalities = dedupe(textsAt(e, 'NATIONALITY', 'VALUE'));
  const documents = documentDetails(
    asArray(e.INDIVIDUAL_DOCUMENT).map((d) => {
      const dd = d as Record<string, unknown>;
      return {
        type: asText(dd.TYPE_OF_DOCUMENT) ?? 'Document',
        numbers: textsAt(dd, 'NUMBER'),
        country: componentText(dd.ISSUING_COUNTRY) ?? componentText(dd.COUNTRY_OF_ISSUE),
        issueDate: unDate(componentText(dd.DATE_OF_ISSUE)),
        expirationDate: unDate(componentText(dd.DATE_OF_EXPIRY)),
        note: textsAt(dd, 'NOTE').join('\n'),
      };
    }),
  );

  return {
    id: `un:${id}`,
    source: 'un',
    sourceEntryId: id,
    entityType,
    primaryName: primary,
    ...opt('program', asText(e.UN_LIST_TYPE)),
    ...opt('designationDate', unDate(asText(e.LISTED_ON))),
    ...opt('referenceNumber', asText(e.REFERENCE_NUMBER)),
    payload: {
      aliases,
      identifiers: dedupe(documents.identifiers),
      addresses: dedupe(
        [...asArray(e.INDIVIDUAL_ADDRESS), ...asArray(e.ENTITY_ADDRESS)].flatMap((a) => {
          const aa = a as Record<string, unknown>;
          const address = toAddress(
            [aa.STREET, aa.CITY, aa.STATE_PROVINCE, aa.ZIP_CODE].map(componentText),
            componentText(aa.COUNTRY),
          );
          return address ? [address] : [];
        }),
      ),
      datesOfBirth: birthRecords(dates, places),
      nationalities,
      features: dedupe([
        ...textsAt(e, 'TITLE', 'VALUE').map((value) => ({ type: 'TITLE', value })),
        // The roles or offices the person holds, not the act of designating them.
        ...textsAt(e, 'DESIGNATION', 'VALUE').map((value) => ({ type: 'DESIGNATION', value })),
        ...documents.features,
      ]),
      // One date per update; ISO dates sort as text.
      ...opt('lastUpdated', textsAt(e, 'LAST_DAY_UPDATED', 'VALUE').map(unDate).sort().at(-1)),
      ...opt('remarks', asText(e.COMMENTS1)),
    },
  };
}

/**
 * A UN date without the UTC offset some `LISTED_ON` values carry
 * (`2015-07-01-04:00` → `2015-07-01`): a calendar date's offset says nothing
 * about the day. Any other text stays as published.
 */
function unDate(text: string | undefined): string | undefined {
  return text?.match(/^(\d{4}-\d{2}-\d{2})(?:Z|[+-]\d{2}:\d{2})$/)?.[1] ?? text;
}

// ─── Registry + sync factory ─────────────────────────────────────────────────

/** All sanctions ingesters, with run-owned CSL scratch cleanup. */
export function buildSanctionsIngesters() {
  const cfg = getServerConfig();
  const csl = createCslPreparation();
  const ingesters: SanctionsIngester[] = [
    buildOfacIngester('ofac_sdn', () => cfg.ofacSdnUrl),
    buildOfacIngester('ofac_consolidated', () => cfg.ofacConsolidatedUrl),
    buildEuIngester(),
    buildUkIngester(),
    buildUnIngester(),
    ...csl.ingesters,
    buildEu833Ingester(cfg),
    buildCaIngester(cfg),
    buildCaTerrorIngester(cfg),
    buildUflpaIngester(cfg),
    buildDod1260hIngester(cfg),
    buildFincenIngester(cfg),
    buildMdbIngester(cfg),
  ];
  return Object.assign(ingesters, { dispose: csl.dispose });
}

/** One source's harvest report plus what the sync removed for it. */
export interface SourceSyncReport extends SourceHarvestReport {
  /** Stored designations of this source its document no longer published, removed. */
  pruned: number;
  /**
   * Stored designations its document no longer published but that the sync kept,
   * because removing them would have crossed {@link MAX_PRUNE_SHARE}.
   */
  withheld: number;
}

/** A source whose harvest failed — reported, then passed over for the rest of the run. */
export interface SourceSyncFailure {
  /** Records its harvest accepted before the failure; each full page of them was committed. */
  accepted: number;
  /** What ended its harvest. */
  error: string;
  source: SourceCode;
}

/** How one list's harvest ended in a run: what that run's index rebuild records for it. */
export type HarvestOutcome =
  | {
      harvestedAt: string;
      /** Present when harvested from a local `file:` copy; absent for HTTP harvests. */
      localCopy?: LocalCopyFingerprint;
      publishedAt?: string;
      /** What {@link SanctionsIngester.checkRegulations} found, or still holds from an earlier run. */
      regulationCheck?: RegulationCheck;
      source: SourceCode;
      status: 'harvested';
      /** {@link SourceSyncReport.withheld}, when the run kept any. */
      withheld?: number;
    }
  | { source: SourceCode; status: 'failed' };

/**
 * The largest share of a source's stored designations one run may remove. The
 * completeness check proves a document arrived whole, not that it is the whole
 * list: a well-formed file that publishes a fraction of the list (a delta or test
 * file behind a URL override, a partial upstream publication) or an upstream
 * schema change that makes the ingest reject most records would otherwise empty
 * the source. Real delistings move a few percent of a list at a time. A run over
 * the bound removes nothing for that source, keeps its upserted records, and
 * records how many it withheld, which every result over the list then says; a
 * genuine mass delisting is applied by rebuilding the sanctions mirror from scratch.
 */
export const MAX_PRUNE_SHARE = 0.5;

/** Wiring {@link createSanctionsSync} needs from the service that owns the mirror. */
export interface SanctionsSyncOptions {
  /**
   * Apply a deferring source's columns once its harvest completed: each kept
   * designation gets its entry in `fields` (keyed by source entry id), or none of
   * the columns when the source published none for it. The runner persists each
   * yielded page before resuming the generator, so every kept row is in the
   * mirror by the time this is called.
   */
  applyDeferredFields(
    source: SourceCode,
    fields: DeferredDesignationFields,
    kept: ReadonlySet<string>,
  ): Promise<void>;
  /** Ingesters to harvest. Defaults to {@link buildSanctionsIngesters}. */
  ingesters?: SanctionsIngester[];
  /**
   * The run's closing work, given each list's outcome in harvest order: called
   * once per run, after the last source or on the caller's abort, and never for a
   * run the runner stopped because another process took its lease over (the
   * run's first abort reason is `sync_lease_lost`). It runs inside the
   * generator, so it commits under the lease before the runner records the run
   * `complete` or `error`; a throw from it fails the run.
   */
  onHarvestEnd?(outcomes: readonly HarvestOutcome[]): Promise<void>;
  /** Called once per failed source, after the failure and before the next source starts. */
  onSourceFailed?(failure: SourceSyncFailure): void;
  /** Called once per source, after its records, deferred columns, and removals are applied. */
  onSourceReport?(report: SourceSyncReport): void;
  /** Designations (or removed ids) per yielded page. Defaults to {@link SYNC_PAGE_SIZE}. */
  pageSize?: number;
  /**
   * What is recorded of `source`'s last successful harvest, read before the next one
   * starts and handed to it. The sync itself fails a `file:` copy that has not changed.
   * Either failure comes before anything is upserted or pruned.
   */
  previousHarvest?(source: SourceCode): Promise<PreviousHarvest>;
  /**
   * Atomically replace all stored relationships for `source` once its harvest
   * completed normally within {@link MAX_PRUNE_SHARE}. Only invoked for sources
   * whose ingester tracks relationships (OFAC SDN and Consolidated); a failed
   * harvest or one whose removal was withheld never calls it, preserving
   * previously stored rows.
   */
  replaceRelationships?(
    source: SourceCode,
    relationships: readonly NormalizedDesignationRelationship[],
  ): Promise<void>;
  /**
   * The ids of a source's stored designations that are not in `kept` — the rows
   * its current document no longer publishes.
   */
  staleDesignationIds(source: SourceCode, kept: ReadonlySet<string>): Promise<string[]>;
  /**
   * The deferred columns the mirror stores for the given designation ids, keyed
   * by id; an id with no stored row, or none stored, is absent.
   */
  storedDeferredFields(ids: readonly string[]): Promise<ReadonlyMap<string, DeferredColumns>>;
  /**
   * How many designations `source` holds before its harvest upserts any page.
   * Used by whole-document ingesters ({@link SanctionsIngester.wholeDocument}) to
   * bound net shrinkage rather than stale-ID share; falls back to stale-ID share
   * when omitted.
   */
  storedDesignationCount?(source: SourceCode): Promise<number>;
}

/**
 * The MirrorService `sync` generator for the sanctions designation mirror. Each
 * run re-harvests every source in full — these corpora are tens of thousands of
 * rows with no delta feed, so `init` and `refresh` behave identically — and
 * yields bounded pages of rows as records stream in, rather than one page per
 * whole source.
 *
 * After a source drains, its deferred columns (the OFAC programme fields, which
 * the source publishes after every party) are applied to the rows just written.
 * Until then each page of such a source carries the programme fields the mirror
 * already stores for its parties, so a harvest that fails after committing pages
 * leaves them as they were rather than blank. Then the source's stored
 * designations its document no longer published are yielded as tombstones, so a
 * delisting leaves the mirror on the next run.
 *
 * Pruning is per source and guarded, because a wrongly-emptied list is the worst
 * failure a screening aid can have. It runs only once the source's harvest has
 * returned normally — which means the document was fetched, arrived whole (a
 * transfer cut short fails on its missing root close), and was parsed to its end
 * — and only when the removal stays within {@link MAX_PRUNE_SHARE} of the
 * source's stored rows, which also holds back a document that yielded no
 * accepted record. The kept set is the ids the harvest accepted, so a
 * designation the source now publishes only in a form the ingest rejects is
 * removed like a delisted one. That set is the only state the loop keeps per
 * source: one id per published designation.
 *
 * A source whose harvest fails keeps the pages it committed, prunes nothing, and
 * is reported; the run moves on to the next source. After the last one, a run
 * with any failed source throws one error naming each by its source code, so the
 * runner records the run as failed and the mirror's completion time — its
 * as-of — stays at the last run in which every source refreshed. A caller abort
 * is not a source failure: it ends the whole run at once. It can reach the
 * harvest as any error (the fetch wraps it), so the signal is what decides.
 *
 * The mirror upserts the `designation` rows and deletes the tombstoned ones; the
 * name and identifier indexes are rebuilt from `designation` by the
 * `onHarvestEnd` hook the run ends with, whether its lists all harvested, some
 * failed, or the caller stopped it. Until then a removed designation's index
 * rows join to no `designation` row, so no screen can surface it. The hook runs
 * in this generator's `finally`, which the runner awaits before it commits the
 * run's final state, so a run reads `in_progress` until its indexes and per-list
 * outcomes are committed; a run whose lease was taken over skips it, leaving
 * both to the run that took the lease.
 */
export function createSanctionsSync(options: SanctionsSyncOptions) {
  const pageSize = options.pageSize ?? SYNC_PAGE_SIZE;

  /**
   * A page as the mirror should hold it until its source completes: a deferring
   * source's rows carry the programme fields already stored for them.
   */
  async function settled(
    ingester: SanctionsIngester,
    rows: Record<string, string | number | null>[],
  ): Promise<Record<string, string | number | null>[]> {
    if (!ingester.defersFields()) return rows;
    const stored = await options.storedDeferredFields(rows.map((row) => String(row.id)));
    for (const row of rows) {
      const fields = stored.get(String(row.id));
      row.program = fields?.program ?? null;
      row.legal_basis = fields?.legalBasis ?? null;
      row.designation_date = fields?.designationDate ?? null;
    }
    return rows;
  }

  return async function* sync(ctx: { signal: AbortSignal }): AsyncGenerator<{
    checkpoint?: string;
    records: Record<string, string | number | null>[];
    tombstones?: string[];
  }> {
    const owned = buildSanctionsIngesters();
    const ingesters = options.ingesters ?? owned;
    const stamp = new Date().toISOString();
    const failures: SourceSyncFailure[] = [];
    const outcomes: HarvestOutcome[] = [];

    try {
      for (const ingester of ingesters) {
        if (ctx.signal.aborted) return;
        try {
          const beforeCount =
            ingester.wholeDocument && options.storedDesignationCount
              ? await options.storedDesignationCount(ingester.source)
              : undefined;
          const previous = await options.previousHarvest?.(ingester.source);
          const kept = new Set<string>();
          let page: Record<string, string | number | null>[] = [];
          let checkedLocalCopy = false;
          for await (const designation of ingester.harvest(ctx.signal, previous)) {
            if (!checkedLocalCopy) {
              checkedLocalCopy = true;
              const currentCopy = ingester.report().localCopy;
              if (
                currentCopy &&
                previous?.localCopy?.mtimeMs === currentCopy.mtimeMs &&
                previous.localCopy.sha256 === currentCopy.sha256
              ) {
                throw serviceUnavailable(
                  `the local copy has not changed since its last harvest (dated ${currentCopy.harvestedAt}).`,
                  { source: ingester.source, reason: 'local_copy_unchanged' },
                );
              }
            }
            kept.add(designation.id);
            page.push(toDesignationRow(designation));
            if (page.length >= pageSize) {
              yield { records: await settled(ingester, page), checkpoint: stamp };
              page = [];
            }
          }
          // The trailing partial page must be yielded before the deferred columns
          // are applied — the runner persists a page before resuming this generator,
          // so this is what puts the source's last rows in reach of the UPDATE.
          if (page.length > 0) yield { records: await settled(ingester, page), checkpoint: stamp };

          if (ingester.defersFields()) {
            await options.applyDeferredFields(ingester.source, ingester.deferredFields(), kept);
          }

          const stale = await options.staleDesignationIds(ingester.source, kept);
          // Whole-document lists derive entry IDs from published text, so a
          // relabel can replace every ID at once; bound their net shrinkage
          // against the pre-upsert stored count instead of stale-ID share.
          // Every other source checks stale-ID share over kept + stale rows.
          const withinBound =
            beforeCount !== undefined
              ? beforeCount === 0 ||
                (kept.size > 0 && beforeCount - kept.size <= MAX_PRUNE_SHARE * beforeCount)
              : stale.length <= MAX_PRUNE_SHARE * (kept.size + stale.length);
          const relationships = ingester.relationships?.();
          if (relationships && withinBound) {
            await options.replaceRelationships?.(ingester.source, relationships);
          }
          const pruned = withinBound ? stale : [];
          for (let at = 0; at < pruned.length; at += pageSize) {
            yield { records: [], tombstones: pruned.slice(at, at + pageSize), checkpoint: stamp };
          }
          const report = ingester.report();
          const withheld = stale.length - pruned.length;
          const held = ingester.checkRegulations
            ? heldCheck(previous?.regulationCheck, report.publishedAt)
            : undefined;
          const outcome: Extract<HarvestOutcome, { status: 'harvested' }> = {
            source: ingester.source,
            status: 'harvested',
            harvestedAt: report.localCopy ? report.localCopy.harvestedAt : new Date().toISOString(),
            ...(report.localCopy
              ? {
                  localCopy: {
                    mtimeMs: report.localCopy.mtimeMs,
                    sha256: report.localCopy.sha256,
                  },
                }
              : {}),
            ...(report.publishedAt ? { publishedAt: report.publishedAt } : {}),
            ...(held ? { regulationCheck: held } : {}),
            ...(withheld > 0 ? { withheld } : {}),
          };
          outcomes.push(outcome);
          options.onSourceReport?.({ ...report, pruned: pruned.length, withheld });
          // After the outcome is kept: a run stopped while this waits has still harvested the list.
          const check = await ingester.checkRegulations?.(held, ctx.signal);
          if (check) outcome.regulationCheck = check;
        } catch (err) {
          if (ctx.signal.aborted) throw abortedHarvest(ctx.signal, ingester.source, err);
          const failure: SourceSyncFailure = {
            source: ingester.source,
            accepted: ingester.report().accepted,
            error: err instanceof Error ? err.message : String(err),
          };
          failures.push(failure);
          outcomes.push({ source: ingester.source, status: 'failed' });
          options.onSourceFailed?.(failure);
        }
      }

      if (failures.length > 0) {
        const codes = failures.map((f) => f.source);
        throw serviceUnavailable(
          `Sanctions harvest failed for ${codes.join(', ')} (${failures.length} of ${ingesters.length} sources); nothing was removed for a failed source. ${failures.map((f) => `${f.source}: ${f.error}`).join('; ')}`,
          { failedSources: codes },
        );
      }
    } finally {
      owned.dispose();
      if (!leaseLost(ctx.signal)) await options.onHarvestEnd?.(outcomes);
    }
  };
}

/**
 * True once the runner has aborted the run because another process took its
 * lease over: that run writes nothing more.
 */
function leaseLost(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return signal.aborted && reason instanceof McpError && reason.data?.reason === 'sync_lease_lost';
}

/**
 * The error a harvest interrupted by the run's signal ends the run with. A time
 * bound (a `TimeoutError` reason) is reported as that, naming the source it
 * stopped in and the bound: the fetch it interrupted names neither. Any
 * other abort is the caller's cancellation and stays as the harvest raised it.
 */
function abortedHarvest(signal: AbortSignal, source: SourceCode, err: unknown): unknown {
  const reason: unknown = signal.reason;
  if (!(reason instanceof DOMException) || reason.name !== 'TimeoutError') return err;
  return timeout(
    `Sanctions harvest of ${source} did not finish. ${reason.message}`,
    { source },
    {
      cause: err,
    },
  );
}

/** Map a normalized designation to its primary-table row (no aux fields). */
export function toDesignationRow(d: NormalizedDesignation): Record<string, string | number | null> {
  return {
    id: d.id,
    source: d.source,
    source_entry_id: d.sourceEntryId,
    entity_type: d.entityType,
    primary_name: d.primaryName,
    normalized_name: fold(d.primaryName),
    program: d.program ?? null,
    legal_basis: d.legalBasis ?? null,
    designation_date: d.designationDate ?? null,
    reference_number: d.referenceNumber ?? null,
    un_reference_number: d.unReferenceNumber ?? null,
    payload: JSON.stringify(d.payload),
  };
}
