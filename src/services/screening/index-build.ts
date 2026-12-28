/**
 * @fileoverview What the sanctions mirror's name and identifier indexes are both
 * built with: the walks over the stored designations and OFAC removals they are
 * projected from, and the stamp naming the sync run whose data a build holds.
 * @module services/screening/index-build
 */

import type { SqliteHandle, SyncState } from '@cyanheads/mcp-ts-core/mirror';
import { OFAC_REMOVAL_TABLE } from '@/services/screening/schema.js';
import type { DesignationPayload, OfacRemoval } from '@/services/screening/types.js';

/**
 * Rows read per keyset slice by the index rebuilds and the other whole-table
 * walks. Bounds the rows (and, for the rebuilds, their JSON payloads) resident
 * at once.
 */
export const DESIGNATION_READ_SLICE = 2000;

/** A designation row as the index rebuilds read it. */
export interface DesignationPayloadRow {
  id: string;
  payload: string;
  primary_name: string;
}

/**
 * Visit every stored designation with its parsed payload, in keyset slices of
 * {@link DESIGNATION_READ_SLICE} ordered by id, so only one slice of payloads is
 * resident at a time. Synchronous; the caller owns the transaction.
 */
export function walkDesignations(
  handle: SqliteHandle,
  visit: (row: DesignationPayloadRow, payload: DesignationPayload) => void,
): void {
  const slice = handle.prepare<DesignationPayloadRow>(
    `SELECT id, primary_name, payload FROM designation
     WHERE id > ? ORDER BY id LIMIT ${DESIGNATION_READ_SLICE}`,
  );
  let cursor = '';
  for (;;) {
    const rows = slice.all(cursor);
    if (rows.length === 0) return;
    for (const row of rows) visit(row, JSON.parse(row.payload) as DesignationPayload);
    cursor = rows[rows.length - 1]?.id ?? cursor;
  }
}

/** What `ofac_removal.payload` holds: the parts of a removed entry its two indexes are projected from. */
export type RemovalPayload = Pick<OfacRemoval, 'aliases' | 'identifiers'>;

/**
 * Visit every stored OFAC removal with its parsed payload. The archive holds a few
 * thousand, so they are read at once. Synchronous; the caller owns the transaction.
 */
export function walkRemovals(
  handle: SqliteHandle,
  visit: (row: DesignationPayloadRow, payload: RemovalPayload) => void,
): void {
  const rows = handle
    .prepare<DesignationPayloadRow>(`SELECT id, primary_name, payload FROM ${OFAC_REMOVAL_TABLE}`)
    .all();
  for (const row of rows) visit(row, JSON.parse(row.payload) as RemovalPayload);
}

/**
 * The run a mirror's designation data came from, as the index stamps name it:
 * its `startedAt`, which every run records fresh and keeps through its final
 * state, so the rebuild a run ends with — taken while the run still reads
 * `in_progress` — names the run its final state describes. A state no run wrote
 * (a seeded mirror) is named by its `completedAt`.
 */
export function syncStamp(state: SyncState): string {
  return state.startedAt ?? `|${state.completedAt ?? ''}`;
}

/** The stamp in the one-row `table`, or undefined when that index was never stamped or the table does not exist. */
export function indexStamp(handle: SqliteHandle, table: string): string | undefined {
  const exists = handle
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  if (!exists) return;
  return handle.prepare<{ stamp: string }>(`SELECT stamp FROM ${table} WHERE id = 1`).get()?.stamp;
}

/**
 * Whether `built`, an index stamp under the `version` build rules, records a
 * build for the run `state` describes. 0.7.0 stamped a run's indexes after its
 * final state as `startedAt|completedAt`, so a mirror it wrote names the same run
 * that way.
 */
export function builtFor(built: string, version: string, state: SyncState): boolean {
  return (
    built === `${version}${syncStamp(state)}` ||
    built === `${version}${state.startedAt ?? ''}|${state.completedAt ?? ''}`
  );
}
