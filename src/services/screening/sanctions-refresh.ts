/**
 * @fileoverview The mirror refresh — the sanctions lists, the entries OFAC has
 * removed from its own, then the GLEIF delta windows — run in a scheduled HTTP child
 * or by hand via `mirror refresh` — and the long-run time bound both share with
 * `mirror init`. Every run goes through {@link refreshMirrors} under a
 * {@link longRunSignal}, so a run that stalls ends as a failure instead of holding
 * the job open.
 * @module services/screening/sanctions-refresh
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { SyncResult } from '@cyanheads/mcp-ts-core/mirror';
import {
  logger,
  type RequestContext,
  requestContextService,
  schedulerService,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { type GleifRefreshOutcome, refreshGleif } from '@/services/screening/gleif-sync.js';
import {
  type RemovalsSyncResult,
  syncOfacRemovals,
} from '@/services/screening/ofac-removals-sync.js';
import { scheduledRefreshProcess } from '@/services/screening/scheduled-refresh-process.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';

/** The scheduler job id of the HTTP server's mirror refresh. */
export const SANCTIONS_REFRESH_JOB = 'sanctions-mirror-refresh';

/** Hours a refresh run, scheduled or `mirror refresh`, may run before it is aborted. */
export const REFRESH_HOURS = 4;

/**
 * An abort signal that fires after `hours` — the time bound a lifecycle run
 * (a sanctions sync, the GLEIF load) runs under, so a run that stalls ends as a
 * failure instead of holding its caller open. Its reason is a `TimeoutError`
 * saying the bound was exceeded, which the sanctions sync records in place of
 * the aborted fetch it interrupted. The timer never holds the process open on
 * its own.
 */
export function longRunSignal(hours: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(
    () =>
      controller.abort(
        new DOMException(
          `The run exceeded its ${hours}-hour time bound and was stopped.`,
          'TimeoutError',
        ),
      ),
    hours * 60 * 60 * 1000,
  ).unref();
  return controller.signal;
}

/** Options for {@link refreshMirrors}. */
export interface RefreshMirrorsOptions {
  context: RequestContext;
  /**
   * Fill in what an earlier release never loaded: the reporting-exceptions golden
   * copy when no load of it is recorded, and the two GLEIF name indexes when they
   * are missing. `mirror refresh` does; the schedule applies deltas only.
   */
  loadMissingExceptions: boolean;
  /** Called when the GLEIF leg finishes, or with `undefined` when skipped via env. */
  onGleif?: (outcome: GleifRefreshOutcome | undefined) => void;
  /** Called when the OFAC removals leg returns, even when another leg fails. */
  onRemovals?: (result: RemovalsSyncResult) => void;
  /** Called when the sanctions lists leg finishes, even when another leg fails. */
  onSanctions?: (result: SyncResult) => void;
}

/** What one {@link refreshMirrors} run did. */
export interface RefreshMirrorsResult {
  /** The GLEIF leg's outcome; absent when `SANCTIONS_REFRESH_SKIP_GLEIF=1` skipped it. */
  gleif?: GleifRefreshOutcome;
  /** What was read of OFAC's change archive, its failures included: they fail nothing here. */
  removals: RemovalsSyncResult;
  sanctions: SyncResult;
}

const legNames = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * One refresh run: re-harvest the sanctions lists (rebuilding the name and
 * identifier indexes), read the entries OFAC has removed since, then bring the GLEIF
 * mirror current from its checkpoint, all under `signal`.
 * `SANCTIONS_REFRESH_SKIP_GLEIF=1` skips the GLEIF leg.
 *
 * A failed leg does not stop the ones after it: the datasets are independent,
 * and a list that stayed down for days would otherwise let the GLEIF mirror fall
 * past its one-month delta window into needing `mirror init`. The index builds are
 * part of that leg, so a list that is down does not hold them back either. A run
 * the signal ended stops there. A gap that needs `mirror init` is reported in the
 * result and logged, never attempted, and so is a change archive that could not be
 * read ({@link syncOfacRemovals}).
 *
 * @throws The failure of the one leg that failed, once the rest have run, or those of
 *   several together as an `AggregateError` naming them.
 */
export async function refreshMirrors(
  service: ScreeningService,
  signal: AbortSignal,
  options: RefreshMirrorsOptions,
): Promise<RefreshMirrorsResult> {
  const failures: { error: unknown; leg: string }[] = [];
  let sanctions: SyncResult | undefined;
  try {
    sanctions = await service.syncSanctions('refresh', signal);
  } catch (err) {
    // Another writer is already refreshing the shared mirror.
    if (err instanceof McpError && err.data?.reason === 'sync_locked') throw err;
    failures.push({ leg: 'the sanctions lists', error: err });
  }
  if (sanctions) options.onSanctions?.(sanctions);
  let removals: RemovalsSyncResult | undefined;
  // A lists run the signal ended has failed with that reason already.
  if (sanctions || !signal.aborted) {
    try {
      removals = await syncOfacRemovals(service, signal, { context: options.context });
    } catch (err) {
      failures.push({ leg: "OFAC's removed entries", error: err });
    }
    if (removals) options.onRemovals?.(removals);
  }
  let gleif: GleifRefreshOutcome | undefined;
  if (!signal.aborted) {
    if (process.env.SANCTIONS_REFRESH_SKIP_GLEIF === '1') {
      logger.notice(
        'Mirror refresh — SANCTIONS_REFRESH_SKIP_GLEIF set; skipping GLEIF',
        options.context,
      );
      options.onGleif?.(undefined);
    } else {
      try {
        const refreshed = await refreshGleif(service, signal, options);
        if (options.loadMissingExceptions) {
          await service.indexLeiFuzzyNames();
          // A mirror that needs `mirror init` gets its exact-name index at the end of that load.
          if (refreshed.needsInit.length === 0) await service.indexLeiExactNames();
        }
        gleif = refreshed;
      } catch (err) {
        failures.push({ leg: 'the GLEIF data', error: err });
      }
      if (gleif) options.onGleif?.(gleif);
    }
  }
  if (failures.length > 1) {
    throw new AggregateError(
      failures.map(({ error }) => error),
      `The refresh failed for ${legNames.format(failures.map(({ leg }) => leg))}.`,
    );
  }
  if (!sanctions || !removals || failures.length === 1) throw failures[0]?.error;
  return { sanctions, removals, ...(gleif ? { gleif } : {}) };
}

/**
 * Register and start the mirror refresh on `SANCTIONS_REFRESH_CRON`. Each run is
 * a supervised compiled child running {@link refreshMirrors}: sanctions lists, OFAC's
 * removed entries, then GLEIF deltas only (never a golden copy), under a fresh time
 * bound. A stall ends as a failure the scheduler logs at error level, and the next
 * tick starts a new run rather than being skipped as an overlap. A failure to
 * register is logged, not thrown: the server keeps serving the mirror it has.
 *
 * @param runSignal The time bound of one run: {@link longRunSignal} of
 *   {@link REFRESH_HOURS}, unless a caller needs a shorter one.
 */
export async function scheduleSanctionsRefresh(
  runSignal: () => AbortSignal = () => longRunSignal(REFRESH_HOURS),
  run: (signal: AbortSignal, context: RequestContext) => Promise<void> = (signal, context) =>
    scheduledRefreshProcess.run(signal, context),
): Promise<void> {
  try {
    await schedulerService.schedule(
      SANCTIONS_REFRESH_JOB,
      getServerConfig().refreshCron,
      async (ctx) => {
        logger.info('Starting scheduled mirror refresh', ctx);
        await run(runSignal(), ctx);
        logger.info('Scheduled mirror refresh complete', ctx);
      },
      "Refreshes the sanctions watchlists and OFAC's removed entries, then applies the GLEIF deltas.",
    );
    schedulerService.start(SANCTIONS_REFRESH_JOB);
  } catch (err) {
    logger.error(
      'Failed to schedule sanctions mirror refresh',
      err as Error,
      requestContextService.createRequestContext({ operation: 'scheduleSanctionsRefresh' }),
    );
  }
}

/** Stop the HTTP refresh writer before the serving mirrors close. */
export async function stopSanctionsRefresh(): Promise<void> {
  /** Core disposes the scheduler after teardown; stop ticks before reaping the writer. */
  const job = schedulerService.listJobs().find((item) => item.id === SANCTIONS_REFRESH_JOB);
  if (job) await job.task.stop();
  await scheduledRefreshProcess.stop();
}
