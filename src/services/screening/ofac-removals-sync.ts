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
import {
  JsonRpcErrorCode,
  McpError,
  requestCancelled,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import {
  defaultIsTransient,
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

/** How many files in a row may fail before the archive counts as down. */
const MAX_FAILURES_IN_A_ROW = 3;

/** How many consecutive HTTP 429 Retry-After waits without progress before stopping. */
const MAX_RATE_LIMIT_WAITS_IN_A_ROW = 3;

/** Options for {@link syncOfacRemovals}. */
export interface RemovalsSyncOptions {
  context?: RequestContext;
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
type ArchiveRequest = <T>(
  url: string,
  read: (response: Response) => Promise<T>,
  publicationId?: number,
) => Promise<T>;

/** Internal signal that an explicit HTTP 429 Retry-After wait cannot proceed within this run. */
class RateLimitStop extends Error {
  readonly stopped: 'archive_unavailable' | 'time_limit';

  constructor(stopped: 'archive_unavailable' | 'time_limit', message: string, cause: unknown) {
    super(message, { cause });
    this.stopped = stopped;
  }
}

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
    pauseMs = 1000,
    requestTimeoutMs = 60_000,
    retryDelayMs = 2000,
    runLimitMs = 30 * 60 * 1000,
  } = options;
  const archiveUrl = getServerConfig().ofacChangesUrl.replace(/\/$/, '');
  const startedAt = Date.now();
  const failures: { publicationId?: number; reason: string }[] = [];
  const result: RemovalsSyncResult = { filesRead: 0, filesUnread: 0, removals: 0 };
  let rateLimitWaits = 0;

  /**
   * Request `url` and read its answer to the end, both inside the retry. An HTTP 429
   * with a numeric `Retry-After` exits `withRetry` immediately and is waited out here
   * in one place within `runLimitMs`, capped across consecutive waits without progress.
   */
  const request: ArchiveRequest = async (url, read, publicationId) => {
    for (;;) {
      signal.throwIfAborted();
      try {
        const value = await withRetry(
          async () =>
            read(
              await fetchWithTimeout(url, requestTimeoutMs, context, {
                headers: { 'User-Agent': SOURCE_USER_AGENT },
                signal,
              }),
            ),
          {
            operation: 'ofac.removals',
            baseDelayMs: retryDelayMs,
            context,
            signal,
            isTransient: (error) =>
              rateLimitRetryAfterSeconds(error) === undefined && defaultIsTransient(error),
          },
        );
        rateLimitWaits = 0;
        return value;
      } catch (error) {
        if (signal.aborted) throw error;
        const retryAfterSeconds = rateLimitRetryAfterSeconds(error);
        if (retryAfterSeconds === undefined) throw error;

        const reason = error instanceof Error ? error.message : String(error);
        if (rateLimitWaits >= MAX_RATE_LIMIT_WAITS_IN_A_ROW) {
          throw new RateLimitStop('archive_unavailable', reason, error);
        }

        const waitMs = retryAfterSeconds * 1000;
        const remainingMs = runLimitMs - (Date.now() - startedAt);
        if (waitMs >= remainingMs) {
          throw new RateLimitStop('time_limit', reason, error);
        }

        rateLimitWaits += 1;
        logger.info(
          `OFAC removals — rate limited (HTTP 429); waiting ${retryAfterSeconds}s before retrying`,
          withExtra(context, {
            ...(publicationId === undefined ? {} : { publicationId }),
            url: safeUrlForLog(url),
            retryAfterSeconds,
            waitMs,
            attempt: rateLimitWaits,
            maxWaits: MAX_RATE_LIMIT_WAITS_IN_A_ROW,
          }),
        );
        await sleep(waitMs, undefined, { signal });
      }
    }
  };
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
      if (error instanceof RateLimitStop) {
        result.stopped = error.stopped;
        if (error.stopped === 'archive_unavailable') {
          failures.push({
            ...(publicationId === undefined ? {} : { publicationId }),
            reason: error.message,
          });
        }
        return;
      }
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
        if (at > 0 && pauseMs > 0) await sleep(pauseMs, undefined, { signal });
        return request(
          changeFileUrl(archiveUrl, publicationId),
          (response) => readChangeFile(bodyText(response), publicationId),
          publicationId,
        );
      }, publicationId);
      if (!file) {
        if (result.stopped) break;
        await service.markChangeFileUnreadable(publicationId);
        failing += 1;
        if (failing < MAX_FAILURES_IN_A_ROW) continue;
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
    result.stopped ??= 'archive_unavailable';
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

/** Whole seconds from an HTTP 429 response's `Retry-After` header, or undefined when absent. */
function rateLimitRetryAfterSeconds(error: unknown): number | undefined {
  if (!(error instanceof McpError) || error.code !== JsonRpcErrorCode.RateLimited) return;
  const seconds = error.data?.retryAfter;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? seconds
    : undefined;
}

/** Strip userinfo, query parameters, and fragments before logging an archive URL. */
function safeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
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
