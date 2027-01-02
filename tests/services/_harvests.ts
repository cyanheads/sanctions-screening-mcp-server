/**
 * @fileoverview Per-list harvest states at fixed times, for tests of what a
 * result says about the lists behind it. A run is recorded through the public
 * rebuild a real sync ends with, so the rows are the ones the service writes; a
 * row an earlier release wrote is written with that release's own statement.
 * @module tests/services/_harvests
 */

import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import type { RegulationCheck } from '@/services/screening/eu-regulations.js';
import type { HarvestOutcome } from '@/services/screening/sanctions-ingest.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';
import { SOURCE_CODES, type SourceCode } from '@/services/screening/types.js';
import { FILE_DATE } from './_eu-regulations.js';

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
  'eu was last harvested by an earlier version of this server, so document validity, contact details, document dates, remarks, and functions may be missing from its entries until its next successful refresh.';
export const OFAC_UNREAD =
  'ofac_sdn and ofac_consolidated were last harvested by an earlier version of this server, so document validity, notes on identifiers, document dates, and remarks may be missing from their entries until their next successful refresh.';
export const UK_UNREAD =
  'uk was last harvested by an earlier version of this server, so notes on identifiers, low-quality alias marks, positions, titles, and entity types may be missing from its entries until its next successful refresh.';
export const UN_UNREAD =
  'un was last harvested by an earlier version of this server, so notes on identifiers, document dates, former-name marks, roles, last-updated dates, and titles may be missing from its entries until its next successful refresh.';

/** What a result says of the lists 0.8.1 through 0.9.5 harvested. */
export const V095_UNREAD = {
  ofac: 'ofac_sdn and ofac_consolidated were last harvested by an earlier version of this server, so notes on identifiers, document dates, and remarks may be missing from their entries until their next successful refresh.',
  eu: 'eu was last harvested by an earlier version of this server, so document dates may be missing from its entries until its next successful refresh.',
  uk: 'uk was last harvested by an earlier version of this server, so notes on identifiers, positions, titles, and entity types may be missing from its entries until its next successful refresh.',
  un: 'un was last harvested by an earlier version of this server, so notes on identifiers, document dates, and titles may be missing from its entries until its next successful refresh.',
};

/** What a result says of the lists 0.9.6 harvested that gained document dates. */
export const V096_ALL_UNREAD =
  'ofac_sdn, ofac_consolidated, eu, and un were last harvested by an earlier version of this server, so document dates may be missing from their entries until their next successful refresh.';

/** What a result says of one list 0.9.6 harvested that gained document dates. */
export const v096Single = (code: SourceCode): string =>
  `${code} was last harvested by an earlier version of this server, so document dates may be missing from its entries until its next successful refresh.`;

function stampParserVersion(handle: SqliteHandle, version: 1 | 2): void {
  handle.exec(
    `UPDATE source_harvest SET parser_stamp = '${version}:' || harvested_at || '|' || attempt_started_at WHERE harvested_at IS NOT NULL`,
  );
}

/** Restamp every recorded harvest as read by parser version 1, as 0.8.1 through 0.9.5 record it. */
export function stampParserV1(handle: SqliteHandle): void {
  stampParserVersion(handle, 1);
}

/** Restamp every recorded harvest as read by parser version 2, as 0.9.6 records it. */
export function stampParserV2(handle: SqliteHandle): void {
  stampParserVersion(handle, 2);
}

/** Each of `codes` harvested in `run`. */
export const harvested = (
  run: Run,
  codes: readonly SourceCode[] = SOURCE_CODES,
): HarvestOutcome[] =>
  codes.map((source) => ({ source, status: 'harvested', harvestedAt: run.end }));

/** Every list harvested in `run`, `eu` from a file dated {@link FILE_DATE} with `check` beside it. */
export const checkedOn = (run: Run, check?: RegulationCheck): HarvestOutcome[] =>
  harvested(run).map((outcome) =>
    outcome.source === 'eu'
      ? { ...outcome, publishedAt: FILE_DATE, ...(check ? { regulationCheck: check } : {}) }
      : outcome,
  );

/** What a result says of `eu` once `checkOf()` is recorded beside its file. */
export const EU_NEWER =
  'eu was read from a file dated 2026-12-16. At least 8 EU sanctions regulations were published after that, the latest known one on 2026-12-21, so parties they add, change, or remove are not reflected here.';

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
