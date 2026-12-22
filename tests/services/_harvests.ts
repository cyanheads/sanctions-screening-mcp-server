/**
 * @fileoverview Per-list harvest states at fixed times, for tests of what a
 * result says about the lists behind it. A run is recorded through the public
 * rebuild a real sync ends with, so the rows are the ones the service writes; a
 * row an earlier release wrote is written with that release's own statement.
 * @module tests/services/_harvests
 */

import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import type { HarvestOutcome } from '@/services/screening/sanctions-ingest.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';
import { SOURCE_CODES, type SourceCode } from '@/services/screening/types.js';

/** One refresh: `start` is its sync state's `startedAt`, `end` when it finished. */
export interface Run {
  end: string;
  start: string;
}

export const DAY_1: Run = { start: '2026-12-01T04:00:00.000Z', end: '2026-12-01T04:01:00.000Z' };
export const DAY_2: Run = { start: '2026-12-02T04:00:00.000Z', end: '2026-12-02T04:01:00.000Z' };
export const DAY_3: Run = { start: '2026-12-03T04:00:00.000Z', end: '2026-12-03T04:01:00.000Z' };

/** What a result says of the lists a release through 0.8.0 harvested. */
export const EU_UNREAD =
  'eu was last harvested by an earlier version of this server, so document validity, contact details, remarks, and functions may be missing from its entries until its next successful refresh.';
export const OFAC_UNREAD =
  'ofac_sdn and ofac_consolidated were last harvested by an earlier version of this server, so document validity may be missing from their entries until their next successful refresh.';
export const UK_UNREAD =
  'uk was last harvested by an earlier version of this server, so low-quality alias marks may be missing from its entries until its next successful refresh.';
export const UN_UNREAD =
  'un was last harvested by an earlier version of this server, so former-name marks, roles, and last-updated dates may be missing from its entries until its next successful refresh.';

/** Each of `codes` harvested in `run`. */
export const harvested = (
  run: Run,
  codes: readonly SourceCode[] = SOURCE_CODES,
): HarvestOutcome[] =>
  codes.map((source) => ({ source, status: 'harvested', harvestedAt: run.end }));

/** Each of `codes` failed. */
export const failed = (...codes: SourceCode[]): HarvestOutcome[] =>
  codes.map((source) => ({ source, status: 'failed' }));

/** Store one fictional designation, entry ID `HARVEST-1`, on each of `codes`. */
export async function storeOnEach(
  service: ScreeningService,
  codes: readonly SourceCode[] = SOURCE_CODES,
): Promise<void> {
  await service.ingestDesignations(
    codes.map((source) => ({
      id: `${source}:HARVEST-1`,
      source,
      sourceEntryId: 'HARVEST-1',
      entityType: 'organization',
      primaryName: `Fictional ${source} Party`,
      payload: {
        aliases: [],
        identifiers: [],
        addresses: [],
        datesOfBirth: [],
        nationalities: [],
        features: [],
      },
    })),
  );
}

/** Record a finished run the way a sync does: outcomes while it reads `in_progress`, then its final state. */
export async function recordRun(
  service: ScreeningService,
  run: Run,
  status: 'complete' | 'error',
  outcomes: readonly HarvestOutcome[],
): Promise<void> {
  const { store } = service.designations;
  const { completedAt } = await store.readState();
  const held = completedAt ? { completedAt } : {};
  await store.writeState({ status: 'in_progress', mode: 'refresh', startedAt: run.start, ...held });
  await service.rebuildSearchIndexes(outcomes);
  await store.writeState({
    status,
    mode: 'refresh',
    startedAt: run.start,
    ...(status === 'complete' ? { completedAt: run.end } : held),
  });
}

/** `source_harvest` written as releases 0.7.0 through 0.8.0 write it, column for column. */
export function recordAsV080(
  handle: SqliteHandle,
  run: Run,
  outcomes: readonly HarvestOutcome[],
): void {
  for (const outcome of outcomes) {
    if (outcome.status === 'harvested') {
      handle
        .prepare(
          `INSERT INTO source_harvest (source, harvested_at, published_at, attempt_started_at, attempt_status) VALUES (?, ?, ?, ?, 'harvested') ON CONFLICT(source) DO UPDATE SET harvested_at = excluded.harvested_at, published_at = excluded.published_at, attempt_started_at = excluded.attempt_started_at, attempt_status = excluded.attempt_status`,
        )
        .run(outcome.source, outcome.harvestedAt, null, run.start);
    } else {
      handle
        .prepare(
          `INSERT INTO source_harvest (source, attempt_started_at, attempt_status) VALUES (?, ?, 'failed') ON CONFLICT(source) DO UPDATE SET attempt_started_at = excluded.attempt_started_at, attempt_status = excluded.attempt_status`,
        )
        .run(outcome.source, run.start);
    }
  }
}
