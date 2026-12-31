/**
 * @fileoverview The read behind `sanctions_list_designations`: stored
 * designations by list, program, identifier category, and designation date, one
 * row per party, in a total order that offsets page through.
 * @module services/screening/designation-listing
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import {
  compareDesignationIdentity,
  completeOfacSources,
  groupOfacCopies,
} from '@/services/screening/designation-parties.js';
import {
  type IndexedIdentifierRow,
  indexedIdentifier,
} from '@/services/screening/identifier-index.js';
import { type IdentifierType, mergeIdentifiers } from '@/services/screening/identifier-matching.js';
import {
  askedPrograms,
  compareProgram,
  type ProgramReading,
  programFilter,
  readListPrograms,
} from '@/services/screening/program-values.js';
import { DESIGNATION_TABLE, IDENTIFIER_TABLE } from '@/services/screening/schema.js';
import {
  type EntityType,
  type ListedDesignation,
  SOURCE_CODES,
  type SourceCode,
} from '@/services/screening/types.js';

const isoDate = z.iso.date();

/** Whether `text` is a day the calendar has, written `YYYY-MM-DD`. Such texts compare as the days do. */
export function isCalendarDate(text: string): boolean {
  return isoDate.safeParse(text).success;
}

/** The designation dates to list, each bound a calendar date ({@link isCalendarDate}) and inclusive. */
export interface DateWindow {
  from?: string;
  to?: string;
}

/** What to list; the filters combine. */
export interface ListDesignationsOptions {
  /** List only entries designated in this window, newest first. */
  designated?: DateWindow;
  /** Require at least one published identifier in this category. */
  identifierType?: IdentifierType;
  /** Return each entry's identifiers in `identifierType`, not only their number. */
  includeIdentifiers?: boolean;
  limit: number;
  /** Zero-based index of the first designation to return; defaults to 0. */
  offset?: number;
  /** List only entries under this one published program — see {@link programFilter}. */
  program?: string;
  sources: SourceCode[];
}

/** The entries of one list that every filter but the date window matches, by why no window can place them. */
export interface UnplacedEntries {
  /** All the entries of the list those filters match, dated ones included. */
  matching: number;
  source: SourceCode;
  /** Entries with no published date. */
  undated: number;
  /** Entries whose published date is text that is not a calendar date. */
  unreadable: number;
}

/** Result of a paged designation listing. */
export interface ListDesignationsResult {
  designations: ListedDesignation[];
  /** Where the program asked for stands among the published ones; present on every listing by program. */
  program?: ProgramReading;
  /** Total matching designations across all pages (OFAC copies collapsed). */
  totalAvailable: number;
  /** Each list with entries the date window left out for want of a date; empty without a window. */
  unplaced: UnplacedEntries[];
}

/** A matching entry before its page is read: what filters, groups, and orders it. */
interface ThinRow {
  /** Read only for a date window. */
  designationDate?: string;
  source: SourceCode;
  sourceEntryId: string;
  sources: SourceCode[];
}

/**
 * List the designations every filter matches. Reads a thin row per entry first
 * and the fields of the returned page after, so listing the whole corpus stays
 * fast; folds an OFAC party's two records into one ({@link groupOfacCopies},
 * {@link completeOfacSources}); and orders by {@link compareDesignationIdentity},
 * or newest designation first within a date window. A listing by program also says
 * where that program stands among the published ones. One by identifier category
 * reads the page's identifiers from every list a row names, so their number is
 * that of the identifiers `includeIdentifiers` returns.
 *
 * `opts.sources` names each selected list once, and `sourceFilter` is the SQL
 * predicate restricting `d` to them: ` AND …`, or empty for every list.
 */
export function listDesignations(
  handle: SqliteHandle,
  opts: ListDesignationsOptions,
  sourceFilter: string,
): ListDesignationsResult {
  const { designated, identifierType } = opts;
  const asked = opts.program === undefined ? undefined : askedPrograms(opts.program);
  const columns = [
    'd.source',
    'd.source_entry_id',
    ...(designated === undefined ? [] : ['d.designation_date']),
    ...(asked === undefined ? [] : ['d.program']),
  ].join(', ');
  const hasProgram = asked === undefined ? '' : ' AND d.program IS NOT NULL';
  const rows = handle
    .prepare<{
      designation_date?: string | null;
      program?: string;
      source: SourceCode;
      source_entry_id: string;
    }>(
      identifierType === undefined
        ? `SELECT ${columns} FROM ${DESIGNATION_TABLE} d WHERE TRUE${sourceFilter}${hasProgram}`
        : `SELECT ${columns} FROM ${IDENTIFIER_TABLE} i
           JOIN ${DESIGNATION_TABLE} d ON d.id = i.designation_id
           WHERE i.category = ?${sourceFilter}${hasProgram}
           GROUP BY i.designation_id`,
    )
    .all(...(identifierType === undefined ? [] : [identifierType]));

  const underProgram = asked && programFilter(asked);
  const matching: ThinRow[] = rows
    .filter((row) => !underProgram || underProgram(row.source, row.program ?? ''))
    .map((row) => ({
      source: row.source,
      sourceEntryId: row.source_entry_id,
      sources: [row.source],
      ...(row.designation_date ? { designationDate: row.designation_date } : {}),
    }));
  const { placed, unplaced } = designated
    ? placeInWindow(matching, designated)
    : { placed: matching, unplaced: [] };

  const parties = groupOfacCopies(placed.sort(compareDesignationIdentity));
  // A party is dated by the record it is shown by, so its two records fold before
  // this sort: after it, the newer one would be kept. The sort is stable, so
  // entries of one day stay in identity order and offsets page through them.
  if (designated) parties.sort(compareNewestFirst);
  const offset = opts.offset ?? 0;
  const page = completeOfacSources(
    handle,
    parties.slice(offset, offset + opts.limit),
    opts.sources,
  );
  const designations = readPage(handle, page);
  return {
    designations:
      identifierType === undefined
        ? designations
        : withIdentifiers(handle, designations, identifierType, opts.includeIdentifiers ?? false),
    totalAvailable: parties.length,
    unplaced,
    ...(asked ? { program: compareProgram(asked, readListPrograms(handle, sourceFilter)) } : {}),
  };
}

/** The entries of `rows` dated inside `window`, and per list the ones no window can place. */
function placeInWindow(
  rows: readonly ThinRow[],
  { from, to }: DateWindow,
): { placed: ThinRow[]; unplaced: UnplacedEntries[] } {
  const placed: ThinRow[] = [];
  const lists = new Map<SourceCode, UnplacedEntries>();
  for (const row of rows) {
    const { designationDate: date, source } = row;
    let list = lists.get(source);
    if (!list) {
      list = { source, matching: 0, undated: 0, unreadable: 0 };
      lists.set(source, list);
    }
    list.matching += 1;
    if (date === undefined) list.undated += 1;
    else if (!isCalendarDate(date)) list.unreadable += 1;
    else if ((from === undefined || date >= from) && (to === undefined || date <= to)) {
      placed.push(row);
    }
  }
  return {
    placed,
    unplaced: SOURCE_CODES.flatMap((code) => {
      const list = lists.get(code);
      return list && list.undated + list.unreadable > 0 ? list : [];
    }),
  };
}

/** Latest designation date first; equal for two entries of one day. */
function compareNewestFirst(a: ThinRow, b: ThinRow): number {
  const [dayA = '', dayB = ''] = [a.designationDate, b.designationDate];
  return dayA < dayB ? 1 : dayA > dayB ? -1 : 0;
}

/** The published fields of each entry of a page, in the page's order. */
function readPage(handle: SqliteHandle, page: readonly ThinRow[]): ListedDesignation[] {
  const stored = handle
    .prepare<{
      designation_date: string | null;
      entity_type: EntityType;
      id: string;
      primary_name: string;
      program: string | null;
      reference_number: string | null;
      un_reference_number: string | null;
    }>(
      `SELECT id, entity_type, primary_name, reference_number, un_reference_number, program, designation_date
       FROM ${DESIGNATION_TABLE} WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(page.map((entry) => `${entry.source}:${entry.sourceEntryId}`)));
  const byId = new Map(stored.map((row) => [row.id, row]));
  return page.flatMap((entry) => {
    const row = byId.get(`${entry.source}:${entry.sourceEntryId}`);
    if (!row) return [];
    return {
      source: entry.source,
      sourceEntryId: entry.sourceEntryId,
      sources: entry.sources,
      entityType: row.entity_type,
      primaryName: row.primary_name,
      ...(row.reference_number ? { referenceNumber: row.reference_number } : {}),
      ...(row.un_reference_number ? { unReferenceNumber: row.un_reference_number } : {}),
      ...(row.program ? { program: row.program } : {}),
      ...(row.designation_date ? { designationDate: row.designation_date } : {}),
    };
  });
}

/**
 * Each entry with the number of its identifiers in `category` and, when `include` is
 * set, the identifiers themselves, as published. They are those of every list the
 * entry names in `sources`, its own record's first and each once
 * ({@link mergeIdentifiers}): the two OFAC files are refreshed apart, so one record can
 * publish an identifier, or a mark on one, that the other does not hold yet.
 */
function withIdentifiers(
  handle: SqliteHandle,
  page: readonly ListedDesignation[],
  category: IdentifierType,
  include: boolean,
): ListedDesignation[] {
  const recordIds = ({ source, sourceEntryId, sources }: ListedDesignation) =>
    [...new Set([source, ...sources])].map((code) => `${code}:${sourceEntryId}`);
  const rows = handle
    .prepare<IndexedIdentifierRow & { designation_id: string }>(
      `SELECT designation_id, type, value, country, validity, note FROM ${IDENTIFIER_TABLE}
       WHERE category = ? AND designation_id IN (SELECT value FROM json_each(?))
       ORDER BY rowid`,
    )
    .all(category, JSON.stringify(page.flatMap(recordIds)));
  const byRecord = Map.groupBy(rows, (row) => row.designation_id);
  return page.map((entry) => {
    const identifiers = recordIds(entry)
      .map((id) => (byRecord.get(id) ?? []).map(indexedIdentifier))
      .reduce(mergeIdentifiers);
    return {
      ...entry,
      matchingIdentifierCount: identifiers.length,
      ...(include ? { matchingIdentifiers: identifiers } : {}),
    };
  });
}
