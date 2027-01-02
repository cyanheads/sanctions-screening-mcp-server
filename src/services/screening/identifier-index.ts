/**
 * @fileoverview The sanctions mirror's identifier index: one
 * `designation_identifier` row per identifier a designation publishes, keyed by
 * the rules in `identifier-matching`, and the stamp that says which release's
 * rules and which sync run it was built under. It is a projection of the stored
 * payloads, so an index in an older shape, or built by older rules, is dropped
 * and rebuilt from them rather than altered in place.
 * @module services/screening/identifier-index
 */

import type { SqliteHandle, SqliteStatement, SyncState } from '@cyanheads/mcp-ts-core/mirror';
import { type IdentifierProbe, publishedKeys } from '@/services/screening/identifier-matching.js';
import {
  builtFor,
  indexStamp,
  syncStamp,
  walkDesignations,
  walkRemovals,
} from '@/services/screening/index-build.js';
import {
  dropIdentifierIndexes,
  ensureDesignationAuxSchema,
  IDENTIFIER_STAMP_TABLE,
  IDENTIFIER_TABLE,
  OFAC_REMOVAL_IDENTIFIER_TABLE,
} from '@/services/screening/schema.js';
import type { IdentifierRecord } from '@/services/screening/types.js';

/**
 * Stamp prefix naming the table shape and the classification and key rules a
 * build used. Every index an earlier release wrote carries another prefix, or
 * none, and is rebuilt before a lookup reads it.
 */
const IDENTIFIER_STAMP_VERSION = 'v4:';

/** Record `stamp` ({@link syncStamp}) as the run the index now holds, under the current rules. */
export function writeIdentifierStamp(handle: SqliteHandle, stamp: string): void {
  handle
    .prepare(`INSERT OR REPLACE INTO ${IDENTIFIER_STAMP_TABLE} (id, stamp) VALUES (1, ?)`)
    .run(`${IDENTIFIER_STAMP_VERSION}${stamp}`);
}

/**
 * True when the identifier index has to be rebuilt before it can be read: it was
 * never built, was built under another version's rules, or holds another run's
 * data. While a run is in progress an index under the current rules serves until
 * the rebuild that run ends with. An index holding nothing although a stored
 * designation publishes an identifier was never filled, whatever its stamp says.
 *
 * Read this before {@link ensureDesignationAuxSchema}: `CREATE TABLE IF NOT
 * EXISTS` never adds a column, so creating an index over a new column fails on
 * the table an earlier release left.
 */
export function identifierIndexStale(handle: SqliteHandle, state: SyncState): boolean {
  const built = indexStamp(handle, IDENTIFIER_STAMP_TABLE);
  if (!built?.startsWith(IDENTIFIER_STAMP_VERSION)) return true;
  if (state.status !== 'in_progress' && !builtFor(built, IDENTIFIER_STAMP_VERSION, state)) {
    return true;
  }
  if (handle.prepare(`SELECT 1 FROM ${IDENTIFIER_TABLE} LIMIT 1`).get()) return false;
  return (
    handle
      .prepare(
        `SELECT 1 FROM designation WHERE json_array_length(payload, '$.identifiers') > 0 LIMIT 1`,
      )
      .get() !== undefined
  );
}

/**
 * Rebuild the identifier index alone from the stored payloads — dropped and
 * recreated, so whatever shape or rows it held before — and record the run
 * `state` describes as the one it was built after. The index of OFAC's removed
 * entries is dropped and written again with it, so one stamp speaks for the
 * columns and key rules of both. The caller owns the transaction.
 */
export function rebuildIdentifierIndex(handle: SqliteHandle, state: SyncState): void {
  dropIdentifierIndexes(handle);
  ensureDesignationAuxSchema(handle);
  const insert = prepareIdentifierInsert(handle);
  walkDesignations(handle, (row, payload) => writeIdentifiers(insert, row.id, payload.identifiers));
  const insertRemoved = prepareIdentifierInsert(handle, OFAC_REMOVAL_IDENTIFIER_TABLE);
  walkRemovals(handle, (row, payload) =>
    writeIdentifiers(insertRemoved, row.id, payload.identifiers),
  );
  writeIdentifierStamp(handle, syncStamp(state));
}

/** An identifier index: the listed designations', or that of OFAC's removed entries. */
export type IdentifierTable = typeof IDENTIFIER_TABLE | typeof OFAC_REMOVAL_IDENTIFIER_TABLE;

/** The columns of either identifier index that hold an identifier as published. */
export interface IndexedIdentifierRow {
  country: string | null;
  expiration_date: string | null;
  expiration_date_circa: number | null;
  issue_date: string | null;
  issue_date_circa: number | null;
  note: string | null;
  type: string;
  valid_from: string | null;
  validity: string | null;
  value: string;
}

/** The published identifier an index row holds: a column that is null is a field the list left out. */
export function indexedIdentifier(row: IndexedIdentifierRow): IdentifierRecord {
  return {
    type: row.type,
    value: row.value,
    ...(row.country ? { country: row.country } : {}),
    ...(row.issue_date ? { issueDate: row.issue_date } : {}),
    ...(row.issue_date && row.issue_date_circa ? { issueDateCirca: true as const } : {}),
    ...(row.valid_from ? { validFrom: row.valid_from } : {}),
    ...(row.expiration_date ? { expirationDate: row.expiration_date } : {}),
    ...(row.expiration_date && row.expiration_date_circa
      ? { expirationDateCirca: true as const }
      : {}),
    ...(row.validity ? { validity: row.validity } : {}),
    ...(row.note ? { note: row.note } : {}),
  };
}

/**
 * A subquery of the rows of `table` any probe matches, under a whole value's key or
 * the key of its number alone, each row once, with its parameters. One read per key
 * column rather than one `OR` over both, which SQLite answers by walking a whole
 * category or list instead of the key indexes.
 */
export function matchingRows(
  probes: readonly IdentifierProbe[],
  table: IdentifierTable,
): {
  params: string[];
  sql: string;
} {
  const matching = (column: 'key' | 'number_key') =>
    `SELECT rowid FROM ${table} WHERE ${probes.map(() => `(${column} = ? AND category = ?)`).join(' OR ')}`;
  const params = probes.flatMap((probe) => [probe.key, probe.category]);
  return {
    sql: `${matching('key')} UNION ${matching('number_key')}`,
    params: [...params, ...params],
  };
}

/** The insert into `table` that {@link writeIdentifiers} runs, prepared once per batch of designations. */
export function prepareIdentifierInsert(
  handle: SqliteHandle,
  table: IdentifierTable = IDENTIFIER_TABLE,
): SqliteStatement {
  return handle.prepare(
    `INSERT INTO ${table} (designation_id, category, key, number_key, type, value, country, validity, note, issue_date, issue_date_circa, valid_from, expiration_date, expiration_date_circa)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
}

/**
 * Index a designation's identifiers under their categories' keys, one row each:
 * a labelled value's second key sits in its own column, so a row still counts one
 * published identifier. One that normalizes to nothing is skipped.
 */
export function writeIdentifiers(
  insert: SqliteStatement,
  designationId: string,
  identifiers: readonly IdentifierRecord[],
): void {
  for (const identifier of identifiers) {
    const { category, key, numberKey } = publishedKeys(identifier.type, identifier.value);
    if (!key) continue;
    insert.run(
      designationId,
      category,
      key,
      numberKey ?? null,
      identifier.type,
      identifier.value,
      identifier.country ?? null,
      identifier.validity ?? null,
      identifier.note ?? null,
      identifier.issueDate ?? null,
      identifier.issueDateCirca ? 1 : null,
      identifier.validFrom ?? null,
      identifier.expirationDate ?? null,
      identifier.expirationDateCirca ? 1 : null,
    );
  }
}
