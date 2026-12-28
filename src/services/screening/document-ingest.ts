/**
 * @fileoverview What the lists published as one small document share: Canada's
 * XML, the development banks' JSON, the EU regulation's consolidated text, and
 * the Homeland Security, Defense, and FinCEN pages and notices. Each is read and
 * checked whole before its first entry is yielded. The sync commits pages as they
 * arrive, so a layout change found halfway through a stream would leave part of a
 * list behind; here it fails the list with nothing stored and nothing pruned.
 *
 * None of these publishers gives an entry an ID that lasts, so {@link entryKey}
 * makes one from what the entry publishes. That is not a minted ID: the same
 * published text gives the same key on every harvest, and an edit to that text
 * changes it.
 * @module services/screening/document-ingest
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { type McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { requestContextService, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { createRejections, type IngestRejections } from '@/services/screening/ingest-validation.js';
import type { SanctionsIngester } from '@/services/screening/sanctions-ingest.js';
import { fetchSourceDownload, SOURCE_USER_AGENT } from '@/services/screening/source-fetch.js';
import type { NormalizedDesignation, SourceCode } from '@/services/screening/types.js';

/** How long one of these documents, 11 MB at most, may take to arrive whole. */
const DOCUMENT_TIMEOUT_MS = 180_000;

/**
 * The largest share of a document's records that may lack a key or a usable name.
 * A publisher's slip costs its own record; more than this means that a column moved.
 */
const MAX_REJECTED_SHARE = 0.01;

/** One list's document, read to its end. */
export interface ListDocument {
  designations: readonly NormalizedDesignation[];
  /** The publisher's date on the document, when it carries one. */
  publishedAt?: string;
  /** Records dropped for want of a key or a usable name. */
  rejected: IngestRejections;
}

/** How to reach one list's document and read it. */
export interface DocumentSourceSpec {
  /** Fetch and read the whole document. Throws {@link layoutChanged} where it is not the one expected. */
  read(signal: AbortSignal): Promise<ListDocument>;
  source: SourceCode;
  /** The address the list is read from, for provenance. */
  url(): string;
}

/** The failure of a document that arrived but is not the one its reader knows. */
export function layoutChanged(source: SourceCode, detail: string, cause?: unknown): McpError {
  const data = { source, reason: 'layout_changed' };
  return serviceUnavailable(
    `${source}: ${detail}`,
    data,
    cause === undefined ? undefined : { cause },
  );
}

/** Options for {@link fetchDocument}. */
export interface FetchDocumentOptions {
  headers: Record<string, string>;
  /** `manual` fails a redirect instead of following it. */
  redirect?: 'manual';
  signal: AbortSignal;
  source: SourceCode;
}

/**
 * Fetch a document as text, retrying a transient failure. The whole download is
 * bounded, unlike the large lists', which only the run's own limit bounds. What the
 * text holds is the reader's to check: a bot-check page can answer 200.
 *
 * A `file:` URL reads a copy that the operator keeps, for a publisher whose host the
 * server's own runtime can't reach.
 */
export function fetchDocument(url: string, options: FetchDocumentOptions): Promise<string> {
  const { headers, redirect, signal, source } = options;
  if (isLocalCopy(url)) return readLocalCopy(url, source, signal);
  const operation = `harvest:${source}`;
  const context = requestContextService.createRequestContext({ operation });
  return withRetry(
    async () => {
      const response = await fetchSourceDownload(url, {
        source,
        context,
        signal: AbortSignal.any([signal, AbortSignal.timeout(DOCUMENT_TIMEOUT_MS)]),
        init: {
          headers: { 'User-Agent': SOURCE_USER_AGENT, ...headers },
          ...(redirect && { redirect }),
        },
      });
      return await response.text();
    },
    { operation, baseDelayMs: 2000, signal },
  );
}

/** True for a list address that names a file on this machine. */
export function isLocalCopy(url: string): boolean {
  return /^file:/iu.test(url);
}

/** The failure leaves the path out, since a caller of the server can read a list's last failure. */
async function readLocalCopy(
  url: string,
  source: SourceCode,
  signal: AbortSignal,
): Promise<string> {
  try {
    return await readFile(new URL(url), { encoding: 'utf8', signal });
  } catch (cause) {
    signal.throwIfAborted();
    const { code = 'invalid address' } = cause as NodeJS.ErrnoException;
    throw serviceUnavailable(
      `${source}: the local copy could not be read (${code}).`,
      { source, reason: 'local_copy_unreadable' },
      { cause },
    );
  }
}

/**
 * An entry's key from the text it publishes: `COFCO Sugar Holdings Co., Ltd.` is
 * `cofco-sugar-holdings-co-ltd`, and `Part 1.1` is `part-1.1`. Case, accents, and
 * punctuation don't count, so a publisher tidying those leaves the key alone.
 * Kept apart from the matcher's `fold`, since a change to matching must not give
 * every entry a new ID.
 */
export function entryKey(...parts: readonly string[]): string {
  return parts
    .map((part) =>
      part
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}.]+/gu, '-')
        .replace(/(?<!\p{N})\.|\.(?!\p{N})/gu, '-')
        .split('-')
        .filter(Boolean)
        .join('-'),
    )
    .filter(Boolean)
    .join('-');
}

/** What tells apart two entries whose {@link entryKey} is the same: eight digits hashed from their own content. */
export function contentSuffix(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 8);
}

/**
 * Wire a list read as one document into the harvest loop. The document fails, before
 * any entry is yielded, when it holds no entry, when two entries share an ID, or when
 * more than {@link MAX_REJECTED_SHARE} of its records were dropped.
 */
export function buildDocumentIngester(spec: DocumentSourceSpec): SanctionsIngester {
  const { source } = spec;
  let accepted = 0;
  let publishedAt: string | undefined;
  let rejected = createRejections();
  return {
    source,
    url: spec.url,
    deferredFields: () => new Map(),
    defersFields: () => false,
    report: () => ({ source, accepted, rejected, ...(publishedAt ? { publishedAt } : {}) }),
    async *harvest(signal) {
      accepted = 0;
      publishedAt = undefined;
      rejected = createRejections();
      const document = await spec.read(signal);
      checkDocument(source, document);
      publishedAt = document.publishedAt;
      rejected = document.rejected;
      for (const designation of document.designations) {
        signal.throwIfAborted();
        accepted += 1;
        yield designation;
      }
    },
  };
}

function checkDocument(source: SourceCode, { designations, rejected }: ListDocument): void {
  if (designations.length === 0) throw layoutChanged(source, 'the document holds no entry.');
  const dropped = rejected.missingIdentifier + rejected.unusableName;
  const published = designations.length + dropped;
  if (dropped > MAX_REJECTED_SHARE * published) {
    throw layoutChanged(source, `${dropped} of ${published} records have no key or no name.`);
  }
  const ids = new Set<string>();
  for (const { id } of designations) {
    if (ids.has(id)) throw layoutChanged(source, `two entries share the ID ${id}.`);
    ids.add(id);
  }
}
