/**
 * @fileoverview What the lists published as one small document share: Canada's two
 * XML files, the development banks' JSON, the EU regulation's consolidated text, and
 * the Homeland Security, Defense, and FinCEN pages and notices. Each is read and
 * checked whole before its first entry is yielded. The sync commits pages as they
 * arrive, so a layout change found halfway through a stream would leave part of a
 * list behind; here it fails the list with nothing stored and nothing pruned.
 *
 * Only Canada's Criminal Code list gives an entry an ID that lasts. For the others
 * {@link entryKey} makes one from what the entry publishes. That is not a minted ID:
 * the same published text gives the same key on every harvest, and an edit to that
 * text changes it.
 * @module services/screening/document-ingest
 */

import { createHash } from 'node:crypto';
import { type FileHandle, open } from 'node:fs/promises';
import { type McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { requestContextService, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { createRejections, type IngestRejections } from '@/services/screening/ingest-validation.js';
import type { PreviousHarvest, SanctionsIngester } from '@/services/screening/sanctions-ingest.js';
import { fetchSourceDownload, SOURCE_USER_AGENT } from '@/services/screening/source-fetch.js';
import type { NormalizedDesignation, SourceCode } from '@/services/screening/types.js';

/** How long one of these documents, 11 MB at most, may take to arrive whole. */
const DOCUMENT_TIMEOUT_MS = 180_000;

/**
 * The largest share of a document's records that may lack a key or a usable name.
 * A publisher's slip costs its own record; more than this means that a column moved.
 */
const MAX_REJECTED_SHARE = 0.01;

/** What identifies one saved local copy across refreshes, with no file path. */
export interface LocalCopyFingerprint {
  /** Raw file modification time in milliseconds since Unix epoch (from `fh.stat().mtimeMs`). */
  mtimeMs: number;
  /** Lowercase hex SHA-256 digest of the file bytes as read from that handle. */
  sha256: string;
}

/** Local-copy metadata read from a `file:` document, including its clamped harvest date. */
export interface LocalCopyInfo extends LocalCopyFingerprint {
  /** UTC ISO 8601 harvest timestamp derived from `min(mtimeMs, Date.now())`. */
  harvestedAt: string;
}

/** A fetched document's text, plus local-copy metadata when read from a `file:` address. */
export interface FetchedDocument {
  localCopy?: LocalCopyInfo;
  text: string;
}

/** One list's document, read to its end. */
export interface ListDocument {
  designations: readonly NormalizedDesignation[];
  /** Present when the document was read from a `file:` copy. */
  localCopy?: LocalCopyInfo;
  /** The publisher's date on the document, when it carries one. */
  publishedAt?: string;
  /** Records dropped for want of a key or a usable name. */
  rejected: IngestRejections;
}

/** How to reach one list's document and read it. */
export interface DocumentSourceSpec {
  /** Fetch and read the whole document. Throws {@link layoutChanged} where it is not the one expected. */
  read(signal: AbortSignal, previous?: PreviousHarvest): Promise<ListDocument>;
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

/** Options for {@link fetchDocument} and {@link fetchDocumentContent}. */
export interface FetchDocumentOptions {
  headers: Record<string, string>;
  /** `manual` fails a redirect instead of following it. */
  redirect?: 'manual';
  signal: AbortSignal;
  source: SourceCode;
}

/**
 * Fetch a document and return its text plus local-copy metadata when read from a
 * `file:` address. Retries transient HTTP failures under the whole-document bound.
 */
export async function fetchDocumentContent(
  url: string,
  options: FetchDocumentOptions,
): Promise<FetchedDocument> {
  const { headers, redirect, signal, source } = options;
  if (isLocalCopy(url)) return readLocalCopy(url, source, signal);
  const operation = `harvest:${source}`;
  const context = requestContextService.createRequestContext({ operation });
  const text = await withRetry(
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
  return { text };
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
  return fetchDocumentContent(url, options).then((doc) => doc.text);
}

/** True for a list address that names a file on this machine. */
export function isLocalCopy(url: string): boolean {
  return /^file:/iu.test(url);
}

/**
 * Read a local `file:` copy through one open handle so `mtime` and bytes belong to
 * the same inode. The failure leaves the path out, since a caller of the server can
 * read a list's last failure.
 */
async function readLocalCopy(
  url: string,
  source: SourceCode,
  signal: AbortSignal,
): Promise<FetchedDocument> {
  signal.throwIfAborted();
  let handle: FileHandle | undefined;
  try {
    handle = await open(new URL(url), 'r');
    const stats = await handle.stat();
    const bytes = await handle.readFile({ signal });
    const mtimeMs = stats.mtimeMs;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const harvestedAt = new Date(Math.min(mtimeMs, Date.now())).toISOString();
    return {
      text: bytes.toString('utf8'),
      localCopy: { harvestedAt, mtimeMs, sha256 },
    };
  } catch (cause) {
    signal.throwIfAborted();
    const { code = 'invalid address' } = cause as NodeJS.ErrnoException;
    throw serviceUnavailable(
      `${source}: the local copy could not be read (${code}).`,
      { source, reason: 'local_copy_unreadable' },
      { cause },
    );
  } finally {
    await handle?.close().catch(() => undefined);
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
  let localCopy: LocalCopyInfo | undefined;
  let publishedAt: string | undefined;
  let rejected = createRejections();
  return {
    source,
    url: spec.url,
    wholeDocument: true,
    deferredFields: () => new Map(),
    defersFields: () => false,
    report: () => ({
      source,
      accepted,
      rejected,
      ...(publishedAt ? { publishedAt } : {}),
      ...(localCopy ? { localCopy } : {}),
    }),
    async *harvest(signal, previous) {
      accepted = 0;
      localCopy = undefined;
      publishedAt = undefined;
      rejected = createRejections();
      const document = await spec.read(signal, previous);
      checkDocument(source, document);
      localCopy = document.localCopy;
      publishedAt = document.publishedAt;
      rejected = document.rejected;
      for (const designation of document.designations) {
        signal.throwIfAborted();
        yield designation;
        accepted += 1;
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
