/**
 * @fileoverview The read behind `sanctions_list_designations`: stored
 * designations by list, program, address, identifier category, and designation
 * date, one row per party, in a total order that offsets page through.
 * @module services/screening/designation-listing
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import {
  addressQuery,
  hasAllAddressTokens,
  type IndexedAddressRow,
  indexedAddress,
  mergeAddresses,
} from '@/services/screening/address-index.js';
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
import {
  ADDRESS_FTS_TABLE,
  ADDRESS_TABLE,
  DESIGNATION_TABLE,
  IDENTIFIER_TABLE,
} from '@/services/screening/schema.js';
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
  /** Require at least one published address holding every folded word of this text. */
  address?: string;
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

/** The entries of one list that every filter except `address` matches, left out for having no published address. */
export interface WithoutAddressEntries {
  /** All the entries of the list those other filters match, ones with addresses included. */
  matching: number;
  source: SourceCode;
  /** Entries with no published address. */
  withoutAddress: number;
}

/** The entries of one list passing `sources`, `program`, and `identifierType`, left out for having neither a published address nor a calendar designation date. */
export interface WithoutAddressAndDateEntries {
  /** All the entries of the list passing `sources`, `program`, and `identifierType`. */
  matching: number;
  source: SourceCode;
  /** Entries with no published address and no calendar designation date. */
  withoutAddressAndDate: number;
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
  /** Each list with entries the address filter left out for having no published address; empty without `address`. */
  withoutAddress: WithoutAddressEntries[];
  /** Each list with entries left out for having neither a published address nor a calendar date; empty unless both `address` and `designated` are set. */
  withoutAddressAndDate: WithoutAddressAndDateEntries[];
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
  const { address, designated, identifierType } = opts;
  const asked = opts.program === undefined ? undefined : askedPrograms(opts.program);
  const underProgram = asked && programFilter(asked);
  const parsedAddress = address === undefined ? undefined : addressQuery(address);

  const matching =
    parsedAddress === undefined
      ? readMatchingWithoutAddress(handle, sourceFilter, identifierType, designated, underProgram)
      : readMatchingByAddress(
          handle,
          sourceFilter,
          parsedAddress.ftsMatch,
          parsedAddress.tokens,
          identifierType,
          designated,
          underProgram,
        );

  const { placed, unplaced } = designated
    ? placeInWindow(matching, designated)
    : { placed: matching, unplaced: [] };
  const { withoutAddress, withoutAddressAndDate } =
    parsedAddress === undefined || parsedAddress.ftsMatch === null
      ? { withoutAddress: [], withoutAddressAndDate: [] }
      : countWithoutAddress(handle, sourceFilter, identifierType, designated, underProgram);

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
  let designations = readPage(handle, page);
  if (identifierType !== undefined) {
    designations = withIdentifiers(
      handle,
      designations,
      identifierType,
      opts.includeIdentifiers ?? false,
    );
  }
  if (parsedAddress !== undefined && designations.length > 0) {
    designations = withAddresses(handle, designations, parsedAddress.tokens);
  }
  return {
    designations,
    totalAvailable: parties.length,
    unplaced,
    withoutAddress,
    withoutAddressAndDate,
    ...(asked ? { program: compareProgram(asked, readListPrograms(handle, sourceFilter)) } : {}),
  };
}

/** Thin rows matching `sources`, `identifierType`, and `program` when no `address` filter is set. */
function readMatchingWithoutAddress(
  handle: SqliteHandle,
  sourceFilter: string,
  identifierType: IdentifierType | undefined,
  designated: DateWindow | undefined,
  underProgram: ((source: SourceCode, cell: string) => boolean) | undefined,
): ThinRow[] {
  const columns = [
    'd.source',
    'd.source_entry_id',
    ...(designated === undefined ? [] : ['d.designation_date']),
    ...(underProgram === undefined ? [] : ['d.program']),
  ].join(', ');
  const hasProgram = underProgram === undefined ? '' : ' AND d.program IS NOT NULL';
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

  return rows
    .filter((row) => !underProgram || underProgram(row.source, row.program ?? ''))
    .map((row) => ({
      source: row.source,
      sourceEntryId: row.source_entry_id,
      sources: [row.source],
      ...(row.designation_date ? { designationDate: row.designation_date } : {}),
    }));
}

/** Thin rows matching `address` (via FTS5 + full canonical token check), `sources`, `identifierType`, and `program`. */
function readMatchingByAddress(
  handle: SqliteHandle,
  sourceFilter: string,
  ftsMatch: string | null,
  tokens: readonly string[],
  identifierType: IdentifierType | undefined,
  designated: DateWindow | undefined,
  underProgram: ((source: SourceCode, cell: string) => boolean) | undefined,
): ThinRow[] {
  if (ftsMatch === null) return [];
  const columns = [
    'a.designation_id',
    'a.normalized',
    'd.source',
    'd.source_entry_id',
    ...(designated === undefined ? [] : ['d.designation_date']),
    ...(underProgram === undefined ? [] : ['d.program']),
  ].join(', ');
  const hasProgram = underProgram === undefined ? '' : ' AND d.program IS NOT NULL';
  const hasIdentifier =
    identifierType === undefined
      ? ''
      : ` AND EXISTS (SELECT 1 FROM ${IDENTIFIER_TABLE} i WHERE i.category = ? AND i.designation_id = d.id)`;
  const rows = handle
    .prepare<{
      designation_date?: string | null;
      designation_id: string;
      normalized: string;
      program?: string;
      source: SourceCode;
      source_entry_id: string;
    }>(
      `SELECT ${columns}
       FROM ${ADDRESS_FTS_TABLE} f
       JOIN ${ADDRESS_TABLE} a ON a.rowid = f.rowid
       JOIN ${DESIGNATION_TABLE} d ON d.id = a.designation_id
       WHERE ${ADDRESS_FTS_TABLE} MATCH ?${sourceFilter}${hasProgram}${hasIdentifier}`,
    )
    .all(ftsMatch, ...(identifierType === undefined ? [] : [identifierType]));

  const seen = new Set<string>();
  const matching: ThinRow[] = [];
  for (const row of rows) {
    if (seen.has(row.designation_id)) continue;
    if (underProgram && !underProgram(row.source, row.program ?? '')) continue;
    if (!hasAllAddressTokens(row.normalized, tokens)) continue;
    seen.add(row.designation_id);
    matching.push({
      source: row.source,
      sourceEntryId: row.source_entry_id,
      sources: [row.source],
      ...(row.designation_date ? { designationDate: row.designation_date } : {}),
    });
  }
  return matching;
}

/** True when calendar date `date` falls within the inclusive `window` bounds. */
function withinDateBounds(date: string, { from, to }: DateWindow): boolean {
  return (from === undefined || date >= from) && (to === undefined || date <= to);
}

/**
 * Per-list counts of entries left out for lacking a published address:
 * - `withoutAddress`: entries passing every other filter (`sources`, `program`,
 *   `identifierType`, and `designated`) yet publishing no address.
 * - `withoutAddressAndDate`: when `designated` is set, entries passing `sources`,
 *   `program`, and `identifierType` that have neither a published address nor a
 *   calendar designation date (empty when `designated` is unset). Entries with a
 *   calendar date outside `designated` belong in neither bucket.
 */
function countWithoutAddress(
  handle: SqliteHandle,
  sourceFilter: string,
  identifierType: IdentifierType | undefined,
  designated: DateWindow | undefined,
  underProgram: ((source: SourceCode, cell: string) => boolean) | undefined,
): {
  withoutAddress: WithoutAddressEntries[];
  withoutAddressAndDate: WithoutAddressAndDateEntries[];
} {
  const noAddressExpr = `NOT EXISTS (SELECT 1 FROM ${ADDRESS_TABLE} a WHERE a.designation_id = d.id)`;
  let bySource: Map<SourceCode, WithoutAddressEntries>;
  const neitherBySource = new Map<SourceCode, WithoutAddressAndDateEntries>();

  if (underProgram === undefined && designated === undefined && identifierType === undefined) {
    // Fast covering-index aggregation when no other row filter needs table/JS reads.
    const totals = handle
      .prepare<{ matching: number; source: SourceCode }>(
        `SELECT d.source, COUNT(*) AS matching FROM ${DESIGNATION_TABLE} d WHERE TRUE${sourceFilter} GROUP BY d.source`,
      )
      .all();
    const withAddr = new Map(
      handle
        .prepare<{ source: SourceCode; with_address: number }>(
          `SELECT d.source, COUNT(DISTINCT d.designation_id) AS with_address
           FROM ${ADDRESS_TABLE} d
           WHERE TRUE${sourceFilter}
           GROUP BY d.source`,
        )
        .all()
        .map((row) => [row.source, row.with_address]),
    );
    bySource = new Map(
      totals.map((row) => [
        row.source,
        {
          source: row.source,
          matching: row.matching,
          withoutAddress: row.matching - (withAddr.get(row.source) ?? 0),
        },
      ]),
    );
  } else if (
    underProgram === undefined &&
    designated === undefined &&
    identifierType !== undefined
  ) {
    // Fast SQL aggregation when identifierType is set and neither program nor date needs JS checks.
    const rows = handle
      .prepare<{ matching: number; source: SourceCode; without_address: number }>(
        `SELECT source, COUNT(*) AS matching, SUM(no_addr) AS without_address
         FROM (
           SELECT d.source,
                  CASE WHEN ${noAddressExpr} THEN 1 ELSE 0 END AS no_addr
           FROM ${IDENTIFIER_TABLE} i
           JOIN ${DESIGNATION_TABLE} d ON d.id = i.designation_id
           WHERE i.category = ?${sourceFilter}
           GROUP BY i.designation_id
         )
         GROUP BY source`,
      )
      .all(identifierType);
    bySource = new Map(
      rows.map((row) => [
        row.source,
        {
          source: row.source,
          matching: row.matching,
          withoutAddress: row.without_address,
        },
      ]),
    );
  } else {
    const columns = [
      'd.source',
      `CASE WHEN ${noAddressExpr} THEN 1 ELSE 0 END AS no_addr`,
      ...(designated === undefined ? [] : ['d.designation_date']),
      ...(underProgram === undefined ? [] : ['d.program']),
    ].join(', ');
    const hasProgram = underProgram === undefined ? '' : ' AND d.program IS NOT NULL';
    const rows = handle
      .prepare<{
        designation_date?: string | null;
        no_addr: number;
        program?: string;
        source: SourceCode;
      }>(
        identifierType === undefined
          ? `SELECT ${columns} FROM ${DESIGNATION_TABLE} d WHERE TRUE${sourceFilter}${hasProgram}`
          : `SELECT ${columns} FROM ${IDENTIFIER_TABLE} i
             JOIN ${DESIGNATION_TABLE} d ON d.id = i.designation_id
             WHERE i.category = ?${sourceFilter}${hasProgram}
             GROUP BY i.designation_id`,
      )
      .all(...(identifierType === undefined ? [] : [identifierType]));

    bySource = new Map();
    for (const row of rows) {
      if (underProgram && !underProgram(row.source, row.program ?? '')) continue;
      if (designated) {
        let neither = neitherBySource.get(row.source);
        if (!neither) {
          neither = { source: row.source, matching: 0, withoutAddressAndDate: 0 };
          neitherBySource.set(row.source, neither);
        }
        neither.matching += 1;

        const date = row.designation_date ?? undefined;
        if (!date || !isCalendarDate(date)) {
          if (row.no_addr) neither.withoutAddressAndDate += 1;
          continue;
        }
        if (!withinDateBounds(date, designated)) continue;
      }
      let list = bySource.get(row.source);
      if (!list) {
        list = { source: row.source, matching: 0, withoutAddress: 0 };
        bySource.set(row.source, list);
      }
      list.matching += 1;
      if (row.no_addr) list.withoutAddress += 1;
    }
  }

  return {
    withoutAddress: SOURCE_CODES.flatMap((code) => {
      const entry = bySource.get(code);
      return entry && entry.withoutAddress > 0 ? entry : [];
    }),
    withoutAddressAndDate: SOURCE_CODES.flatMap((code) => {
      const entry = neitherBySource.get(code);
      return entry && entry.withoutAddressAndDate > 0 ? entry : [];
    }),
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
      `SELECT designation_id, type, value, country, validity, note,
              issue_date, issue_date_circa, valid_from, expiration_date, expiration_date_circa
       FROM ${IDENTIFIER_TABLE}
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

/**
 * Attach each entry's matching published addresses from every list `entry.sources`
 * names (in `SOURCE_CODES` order, so `ofac_sdn` always precedes `ofac_consolidated`),
 * deduplicated by `{ full, country }`.
 */
function withAddresses(
  handle: SqliteHandle,
  page: readonly ListedDesignation[],
  tokens: readonly string[],
): ListedDesignation[] {
  const recordIds = ({ sourceEntryId, sources }: ListedDesignation) =>
    sources.map((code) => `${code}:${sourceEntryId}`);
  const rows = handle
    .prepare<IndexedAddressRow & { designation_id: string }>(
      `SELECT designation_id, normalized, full, country
       FROM ${ADDRESS_TABLE}
       WHERE designation_id IN (SELECT value FROM json_each(?))
       ORDER BY rowid`,
    )
    .all(JSON.stringify(page.flatMap(recordIds)));
  const byRecord = Map.groupBy(rows, (row) => row.designation_id);
  return page.map((entry) => {
    const matchingAddresses = recordIds(entry)
      .map((id) =>
        (byRecord.get(id) ?? [])
          .filter((row) => hasAllAddressTokens(row.normalized, tokens))
          .map(indexedAddress),
      )
      .reduce(mergeAddresses);
    return { ...entry, matchingAddresses };
  });
}
