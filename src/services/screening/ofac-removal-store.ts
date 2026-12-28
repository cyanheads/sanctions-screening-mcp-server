/**
 * @fileoverview The entries OFAC has removed from its lists, as the sanctions mirror
 * stores them: the ledger of change files the load works through, the removals each
 * file held, and the reads behind the removal lookups.
 *
 * They are kept apart from the listed designations, and the current lists decide
 * what counts as removed. An entry ID that is on an OFAC list now is left out of
 * every read ({@link NOT_LISTED_NOW}), so it makes no difference whether the lists
 * or the archive were refreshed first, or that a list kept entries its document
 * dropped. A party OFAC lists again under a new ID is a hit and a removal at once:
 * no published field joins the two.
 * @module services/screening/ofac-removal-store
 */

import type { SqliteHandle, SqliteStatement } from '@cyanheads/mcp-ts-core/mirror';
import {
  compareDesignationIdentity,
  compareNumericId,
} from '@/services/screening/designation-parties.js';
import {
  prepareIdentifierInsert,
  writeIdentifiers,
} from '@/services/screening/identifier-index.js';
import { type RemovalPayload, walkRemovals } from '@/services/screening/index-build.js';
import { changeFileUrl } from '@/services/screening/ofac-change-files.js';
import {
  DESIGNATION_TABLE,
  NAME_TABLE,
  OFAC_CHANGE_CHECK_TABLE,
  OFAC_CHANGE_FILE_TABLE,
  OFAC_REMOVAL_IDENTIFIER_TABLE,
  OFAC_REMOVAL_NAME_TABLE,
  OFAC_REMOVAL_TABLE,
  SOURCE_HARVEST_TABLE,
} from '@/services/screening/schema.js';
import { fold } from '@/services/screening/text-matching.js';
import {
  type EntityType,
  isOfacSource,
  type NameRecord,
  type OfacChangeFile,
  type OfacPublication,
  type OfacSource,
  type RemovalCoverage,
  type RemovedEntry,
  type SourceCode,
} from '@/services/screening/types.js';

const OFAC_SOURCES = "('ofac_sdn', 'ofac_consolidated')";

/** The predicate, over a removal aliased `d`, that no OFAC list holds its entry ID now. */
export const NOT_LISTED_NOW = `NOT EXISTS (SELECT 1 FROM ${DESIGNATION_TABLE} x WHERE x.source IN ${OFAC_SOURCES} AND x.source_entry_id = d.source_entry_id)`;

/** A stored removal without its names and identifiers, in the shape `groupOfacCopies` folds. */
export interface StoredRemoval {
  designationDate?: string;
  entityType: EntityType;
  id: string;
  primaryName: string;
  program?: string;
  publicationId: number;
  removalDate: string;
  source: OfacSource;
  sourceEntryId: string;
  sources: SourceCode[];
}

// ─── The ledger of change files ──────────────────────────────────────────────

/** Add the publications the archive's history lists, those not yet known as unread, and record when it was read. */
export function recordPublications(
  handle: SqliteHandle,
  publications: readonly OfacPublication[],
  listedAt: string,
): void {
  handle.transaction(() => {
    const add = handle.prepare(
      `INSERT INTO ${OFAC_CHANGE_FILE_TABLE} (publication_id, uploaded_at) VALUES (?, ?)
       ON CONFLICT(publication_id) DO NOTHING`,
    );
    for (const { publicationId, uploadedAt } of publications) add.run(publicationId, uploadedAt);
    handle
      .prepare(`INSERT OR REPLACE INTO ${OFAC_CHANGE_CHECK_TABLE} (id, listed_at) VALUES (1, ?)`)
      .run(listedAt);
  });
}

/** The latest upload time of any known publication; undefined when none is known. */
export function newestUpload(handle: SqliteHandle): string | undefined {
  const row = handle
    .prepare<{ newest: string | null }>(
      `SELECT MAX(uploaded_at) AS newest FROM ${OFAC_CHANGE_FILE_TABLE}`,
    )
    .get();
  return row?.newest ?? undefined;
}

/**
 * The publications still to be read, newest first, those that failed before last. A
 * file OFAC no longer serves then holds back none of the others, however many fail
 * together.
 */
export function unreadPublications(handle: SqliteHandle): number[] {
  return handle
    .prepare<{ publication_id: number }>(
      `SELECT publication_id FROM ${OFAC_CHANGE_FILE_TABLE} WHERE read_at IS NULL
       ORDER BY failed_at IS NOT NULL, publication_id DESC`,
    )
    .all()
    .map((row) => row.publication_id);
}

/** Record that a publication could not be read at `failedAt`. It stays unread. */
export function markUnreadable(
  handle: SqliteHandle,
  publicationId: number,
  failedAt: string,
): void {
  handle
    .prepare(`UPDATE ${OFAC_CHANGE_FILE_TABLE} SET failed_at = ? WHERE publication_id = ?`)
    .run(failedAt, publicationId);
}

/**
 * Store the removals of a listed change file and mark it read, in one transaction, so
 * a file is recorded only when all of it was stored. Files can come in any order: an
 * entry removed twice keeps the later publication's record. Idempotent.
 */
export function storeChangeFile(handle: SqliteHandle, file: OfacChangeFile, readAt: string): void {
  handle.transaction(() => {
    const upsert = handle.prepare(
      `INSERT INTO ${OFAC_REMOVAL_TABLE}
         (id, source, source_entry_id, entity_type, primary_name, program,
          designation_date, removal_date, publication_id, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         entity_type=excluded.entity_type, primary_name=excluded.primary_name,
         program=excluded.program, designation_date=excluded.designation_date,
         removal_date=excluded.removal_date, publication_id=excluded.publication_id,
         payload=excluded.payload
       WHERE excluded.publication_id >= ${OFAC_REMOVAL_TABLE}.publication_id`,
    );
    const deleteNames = handle.prepare(
      `DELETE FROM ${OFAC_REMOVAL_NAME_TABLE} WHERE designation_id = ?`,
    );
    const deleteIdentifiers = handle.prepare(
      `DELETE FROM ${OFAC_REMOVAL_IDENTIFIER_TABLE} WHERE designation_id = ?`,
    );
    const insertName = prepareNameInsert(handle);
    const insertIdentifier = prepareIdentifierInsert(handle, OFAC_REMOVAL_IDENTIFIER_TABLE);
    for (const removal of file.removals) {
      const { aliases, id, identifiers, primaryName } = removal;
      const { changes } = upsert.run(
        id,
        removal.source,
        removal.sourceEntryId,
        removal.entityType,
        primaryName,
        removal.program ?? null,
        removal.designationDate ?? null,
        removal.removalDate,
        file.publicationId,
        JSON.stringify({ aliases, identifiers } satisfies RemovalPayload),
      );
      if (changes === 0) continue; // a later file removed the entry again
      deleteNames.run(id);
      writeNames(insertName, id, primaryName, aliases);
      deleteIdentifiers.run(id);
      writeIdentifiers(insertIdentifier, id, identifiers);
    }
    handle
      .prepare(
        `UPDATE ${OFAC_CHANGE_FILE_TABLE} SET published_date = ?, read_at = ?, failed_at = NULL
         WHERE publication_id = ?`,
      )
      .run(file.publishedDate, readAt, file.publicationId);
  });
}

/** Write the name index of the removed entries again from their payloads. The caller owns the transaction. */
export function rebuildRemovalNames(handle: SqliteHandle): void {
  handle.exec(`DELETE FROM ${OFAC_REMOVAL_NAME_TABLE}`);
  const insert = prepareNameInsert(handle);
  walkRemovals(handle, (row, payload) =>
    writeNames(insert, row.id, row.primary_name, payload.aliases),
  );
}

function prepareNameInsert(handle: SqliteHandle): SqliteStatement {
  return handle.prepare(
    `INSERT INTO ${OFAC_REMOVAL_NAME_TABLE} (designation_id, name, normalized, name_type)
     VALUES (?, ?, ?, ?)`,
  );
}

/** Index a removed entry's names, primary first, as the strict pass reads them; one that folds to nothing is skipped. */
function writeNames(
  insert: SqliteStatement,
  id: string,
  primaryName: string,
  aliases: readonly NameRecord[],
): void {
  for (const { name, nameType } of [{ name: primaryName, nameType: 'primary' }, ...aliases]) {
    const normalized = fold(name);
    if (normalized) insert.run(id, name, normalized, nameType);
  }
}

// ─── Reads ───────────────────────────────────────────────────────────────────

/** How much of the archive has been read ({@link RemovalCoverage}). */
export function readRemovalCoverage(handle: SqliteHandle): RemovalCoverage {
  const files = handle
    .prepare<{ first: string | null; last: string | null; listed: number; unread: number }>(
      `SELECT MIN(published_date) AS first, MAX(published_date) AS last,
              COUNT(*) AS listed, COUNT(*) - COUNT(read_at) AS unread
       FROM ${OFAC_CHANGE_FILE_TABLE}`,
    )
    .get();
  const check = handle
    .prepare<{ harvested: string | null; listed_at: string }>(
      `SELECT listed_at, (SELECT MAX(harvested_at) FROM ${SOURCE_HARVEST_TABLE}
                          WHERE source IN ${OFAC_SOURCES}) AS harvested
       FROM ${OFAC_CHANGE_CHECK_TABLE} WHERE id = 1`,
    )
    .get();
  if (!files?.first || !files.last || !check) return { status: 'not_loaded' };
  return {
    status: 'loaded',
    behind: check.harvested !== null && check.listed_at < check.harvested,
    coversFrom: files.first,
    coversThrough: files.last,
    filesListed: files.listed,
    filesUnread: files.unread,
    lastCheckedAt: check.listed_at,
  };
}

/** How many entry IDs the lookups can return: those removed and not listed now. */
export function countRemovals(handle: SqliteHandle): number {
  return (
    handle
      .prepare<{ n: number }>(
        `SELECT COUNT(DISTINCT d.source_entry_id) AS n FROM ${OFAC_REMOVAL_TABLE} d WHERE ${NOT_LISTED_NOW}`,
      )
      .get()?.n ?? 0
  );
}

/** The removals stored under `ids`, by ID, whatever the lists hold now. */
export function readRemovals(
  handle: SqliteHandle,
  ids: readonly string[],
): Map<string, StoredRemoval> {
  const removals = selectRemovals(
    handle,
    'd.id IN (SELECT value FROM json_each(?))',
    JSON.stringify(ids),
  );
  return new Map(removals.map((removal) => [removal.id, removal]));
}

/** The removals of one entry ID, a record per OFAC feed, latest first; none while an OFAC list holds it. */
export function removalsOfEntry(handle: SqliteHandle, entryId: string): StoredRemoval[] {
  return selectRemovals(
    handle,
    `d.source_entry_id = ? COLLATE NOCASE AND ${NOT_LISTED_NOW}`,
    entryId,
  ).sort(compareRemovals);
}

/**
 * The listed OFAC entries of the same type whose primary name is the removed entry's.
 * They may be the same party under another entry ID, or namesakes: nothing OFAC
 * publishes tells which.
 */
export function sameNameEntries(
  handle: SqliteHandle,
  removal: StoredRemoval,
): { source: SourceCode; sourceEntryId: string }[] {
  return handle
    .prepare<{ source: SourceCode; source_entry_id: string }>(
      `SELECT DISTINCT d.source, d.source_entry_id
       FROM ${NAME_TABLE} n JOIN ${DESIGNATION_TABLE} d ON d.id = n.designation_id
       WHERE n.normalized = ? AND n.name_type = 'primary'
         AND d.source IN ${OFAC_SOURCES} AND d.entity_type = ?`,
    )
    .all(fold(removal.primaryName), removal.entityType)
    .map((row) => ({ source: row.source, sourceEntryId: row.source_entry_id }))
    .sort(compareDesignationIdentity);
}

/** Latest removal first, then by entry ID, an entry's SDN record before its other one: a total order. */
export function compareRemovals(a: StoredRemoval, b: StoredRemoval): number {
  if (a.removalDate !== b.removalDate) return a.removalDate > b.removalDate ? -1 : 1;
  return compareNumericId(a.sourceEntryId, b.sourceEntryId) || compareDesignationIdentity(a, b);
}

/** A removal as a lookup returns it, with the change file's address in the archive at `archiveUrl`. */
export function toRemovedEntry(removal: StoredRemoval, archiveUrl: string): RemovedEntry {
  const { designationDate, program } = removal;
  return {
    sourceEntryId: removal.sourceEntryId,
    sources: removal.sources.filter(isOfacSource),
    entityType: removal.entityType,
    primaryName: removal.primaryName,
    ...(program ? { program } : {}),
    ...(designationDate ? { designationDate } : {}),
    removalDate: removal.removalDate,
    changeFileUrl: changeFileUrl(archiveUrl, removal.publicationId),
  };
}

function selectRemovals(handle: SqliteHandle, where: string, param: string): StoredRemoval[] {
  return handle
    .prepare<{
      designation_date: string | null;
      entity_type: EntityType;
      id: string;
      primary_name: string;
      program: string | null;
      publication_id: number;
      removal_date: string;
      source: OfacSource;
      source_entry_id: string;
    }>(
      `SELECT d.id, d.source, d.source_entry_id, d.entity_type, d.primary_name, d.program,
              d.designation_date, d.removal_date, d.publication_id
       FROM ${OFAC_REMOVAL_TABLE} d WHERE ${where}`,
    )
    .all(param)
    .map((row) => ({
      id: row.id,
      source: row.source,
      sourceEntryId: row.source_entry_id,
      sources: [row.source],
      entityType: row.entity_type,
      primaryName: row.primary_name,
      ...(row.program ? { program: row.program } : {}),
      ...(row.designation_date ? { designationDate: row.designation_date } : {}),
      removalDate: row.removal_date,
      publicationId: row.publication_id,
    }));
}
