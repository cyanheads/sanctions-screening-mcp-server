/**
 * @fileoverview Loads the entries OFAC has removed from its change-file archive.
 * It runs after the sanctions lists in `mirror init`, `mirror refresh`, and the HTTP
 * server's scheduled refresh.
 *
 * The archive's history lists every publication of a year, and each change file is
 * read once. The mirror's own ledger of files is the checkpoint: a run stopped
 * anywhere goes on with the files still unread, a file that failed is tried again,
 * and a refresh of a loaded mirror reads only what is new. Files are read newest
 * first, so a load that is not finished holds the latest removals.
 *
 * These records supplement the lists. An archive that cannot be read leaves its files
 * unread, is logged and reported in the result, and fails nothing: the lists are
 * current without it, and every result over an OFAC list can say what is missing. A
 * failure to store what was read is not the archive's, and is thrown.
 * @module services/screening/ofac-removals-sync
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { z } from '@cyanheads/mcp-ts-core';
import { requestCancelled, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import {
  fetchWithTimeout,
  logger,
  type RequestContext,
  requestContextService,
  withExtra,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { changeFileUrl, readChangeFile } from '@/services/screening/ofac-change-files.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';
import { SOURCE_USER_AGENT } from '@/services/screening/source-fetch.js';
import type { OfacPublication } from '@/services/screening/types.js';
import { decodeUtf8Stream } from '@/services/screening/xml-stream.js';

/** The year of the archive's first uploads. */
const FIRST_UPLOAD_YEAR = 2023;

/** The archive's first publication holds the lists as they stood, not a change to them. */
const BASELINE_PUBLICATION_ID = 1;

/** Options for {@link syncOfacRemovals}. */
export interface RemovalsSyncOptions {
  context?: RequestContext;
  /** How many files in a row may fail before the archive counts as down. */
  failuresInARow?: number;
  /** The time between two files. OFAC states no limit; this pace has met no refusal. */
  pauseMs?: number;
  /** How long one request may take, its body included. */
  requestTimeoutMs?: number;
  /** The wait before a failed request is first repeated, doubled each time after. */
  retryDelayMs?: number;
  /** How long one run goes on starting files. A first load takes most of it. */
  runLimitMs?: number;
}

/** What one {@link syncOfacRemovals} run did. */
export interface RemovalsSyncResult {
  filesRead: number;
  /** Files the archive has listed that are still to be read. */
  filesUnread: number;
  /** Why the archive, or the first file that failed, could not be read; absent when nothing failed. */
  problem?: string;
  /** Removed entries in the files read. */
  removals: number;
  /** Why the run ended with files it had not tried. */
  stopped?: 'archive_unavailable' | 'time_limit';
}

/** One request to the archive, giving what `read` makes of its answer. */
type ArchiveRequest = <T>(url: string, read: (response: Response) => Promise<T>) => Promise<T>;

/** The archive's listing of one year, `datePublished` being the time of upload. */
const HistorySchema = z.array(
  z.object({ publicationID: z.int(), datePublished: z.string().regex(/^\d{4}-/) }),
);

/**
 * Bring the mirror's OFAC removals current: list the archive from the year of its
 * newest known upload, then read each unread change file in turn, storing one before
 * the next is requested.
 *
 * @throws When `signal` aborts, at once and with every stored file kept; and when the
 *   mirror cannot be read or written. A failure of the archive is in the result.
 */
export async function syncOfacRemovals(
  service: ScreeningService,
  signal: AbortSignal,
  options: RemovalsSyncOptions = {},
): Promise<RemovalsSyncResult> {
  const {
    context = requestContextService.createRequestContext({ operation: 'ofac.removals' }),
    failuresInARow = 3,
    pauseMs = 1000,
    requestTimeoutMs = 60_000,
    retryDelayMs = 2000,
    runLimitMs = 30 * 60 * 1000,
  } = options;
  const archiveUrl = getServerConfig().ofacChangesUrl.replace(/\/$/, '');
  const startedAt = Date.now();
  const failures: { publicationId?: number; reason: string }[] = [];
  const result: RemovalsSyncResult = { filesRead: 0, filesUnread: 0, removals: 0 };

  /** Request `url` and read its answer to the end, both inside the retry. */
  const request: ArchiveRequest = (url, read) =>
    withRetry(
      async () =>
        read(
          await fetchWithTimeout(url, requestTimeoutMs, context, {
            headers: { 'User-Agent': SOURCE_USER_AGENT },
            signal,
          }),
        ),
      { operation: 'ofac.removals', baseDelayMs: retryDelayMs, context, signal },
    );
  /** What `read` gives, or undefined when the archive failed, which is recorded. An abort ends the run. */
  const attempt = async <T>(
    read: () => Promise<T>,
    publicationId?: number,
  ): Promise<T | undefined> => {
    if (signal.aborted) throw stoppedRun(signal);
    try {
      return await read();
    } catch (error) {
      if (signal.aborted) throw stoppedRun(signal, error);
      const reason = error instanceof Error ? error.message : String(error);
      failures.push({ ...(publicationId === undefined ? {} : { publicationId }), reason });
      return;
    }
  };

  // Taken before the first request: a file uploaded after it can be missing from the answer.
  const listedAt = new Date().toISOString();
  const newest = await service.newestChangeUpload();
  const publications = await attempt(() =>
    listPublications(request, archiveUrl, newest ? Number(newest.slice(0, 4)) : FIRST_UPLOAD_YEAR),
  );
  if (publications) {
    await service.recordChangePublications(publications, listedAt);
    let failing = 0;
    for (const [at, publicationId] of (await service.unreadChangeFiles()).entries()) {
      if (Date.now() - startedAt >= runLimitMs) {
        result.stopped = 'time_limit';
        break;
      }
      const file = await attempt(async () => {
        if (at > 0) await sleep(pauseMs, undefined, { signal });
        return request(changeFileUrl(archiveUrl, publicationId), (response) =>
          readChangeFile(bodyText(response), publicationId),
        );
      }, publicationId);
      if (!file) {
        await service.markChangeFileUnreadable(publicationId);
        failing += 1;
        if (failing < failuresInARow) continue;
        result.stopped = 'archive_unavailable';
        break;
      }
      failing = 0;
      await service.ingestChangeFile(file);
      result.filesRead += 1;
      result.removals += file.removals.length;
      logger.info(
        'OFAC removals — change file read',
        withExtra(context, {
          publicationId,
          publishedDate: file.publishedDate,
          removals: file.removals.length,
          removedFromOneList: file.removedFromOneList,
          rejected: file.rejected,
        }),
      );
    }
  } else {
    result.stopped = 'archive_unavailable';
  }

  result.filesUnread = (await service.unreadChangeFiles()).length;
  const [first] = failures;
  if (first) result.problem = first.reason;
  if (first || result.stopped) {
    logger.warning(
      'OFAC removals — not every change file could be read, so some removed entries may be missing. The next refresh goes on with the unread files; the sanctions lists are not affected.',
      withExtra(context, { ...result, failures }),
    );
  }
  return result;
}

/**
 * Every publication the archive lists from `fromYear` to the current year, the
 * baseline aside.
 *
 * @throws ServiceUnavailable when an answer is not the listing expected, or lists
 *   nothing in all: the first of those years always has an upload.
 */
async function listPublications(
  request: ArchiveRequest,
  archiveUrl: string,
  fromYear: number,
): Promise<OfacPublication[]> {
  const publications: OfacPublication[] = [];
  for (let year = fromYear; year <= new Date().getUTCFullYear(); year += 1) {
    const listed = await request(`${archiveUrl}/history/${year}`, async (response) => {
      const parsed = HistorySchema.safeParse(await response.json());
      if (parsed.success) return parsed.data;
      throw serviceUnavailable(
        `OFAC's change archive answered for ${year} with something other than its listing.`,
        { year, issues: z.prettifyError(parsed.error) },
      );
    });
    for (const { datePublished, publicationID } of listed) {
      if (publicationID === BASELINE_PUBLICATION_ID) continue;
      publications.push({ publicationId: publicationID, uploadedAt: datePublished });
    }
  }
  if (publications.length === 0) {
    throw serviceUnavailable(`OFAC's change archive lists nothing since ${fromYear}.`);
  }
  return publications;
}

/** A response's body as decoded text. An answer without one is an empty document, which its reader refuses. */
async function* bodyText(response: Response): AsyncGenerator<string> {
  if (response.body) yield* decodeUtf8Stream(response.body as AsyncIterable<Uint8Array>);
}

/** The error a run ended by its signal fails with: its time bound as a timeout, anything else as a cancellation. */
function stoppedRun(signal: AbortSignal, cause?: unknown): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof DOMException && reason.name === 'TimeoutError') {
    return timeout(
      `The load of OFAC's removed entries did not finish. ${reason.message}`,
      {},
      { cause },
    );
  }
  return requestCancelled(`The load of OFAC's removed entries was cancelled.`, {}, { cause });
}
