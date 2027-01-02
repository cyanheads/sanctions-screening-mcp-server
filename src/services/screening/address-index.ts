/**
 * @fileoverview The sanctions mirror's address search index: one
 * `designation_address` row per distinct published address a designation
 * carries, with canonicalized tokens indexed in FTS5 (`designation_address_fts`)
 * and a stamp recording which release's rules and sync run built it. Like the
 * identifier index, it is a projection of `designation.payload`, rebuilt
 * automatically on upgrade or after a rollback.
 * @module services/screening/address-index
 */

import type { SqliteHandle, SqliteStatement, SyncState } from '@cyanheads/mcp-ts-core/mirror';
import {
  builtFor,
  indexStamp,
  syncStamp,
  walkDesignations,
} from '@/services/screening/index-build.js';
import {
  ADDRESS_FTS_TABLE,
  ADDRESS_STAMP_TABLE,
  ADDRESS_TABLE,
  dropAddressIndex,
  ensureDesignationAuxSchema,
} from '@/services/screening/schema.js';
import { fold, tokenize } from '@/services/screening/text-matching.js';
import type { AddressRecord } from '@/services/screening/types.js';

/**
 * Stamp prefix naming the table shape and word-equivalence rules a build used.
 * Every index an earlier release left (or none) carries another prefix and is
 * rebuilt before a lookup reads it.
 */
const ADDRESS_STAMP_VERSION = 'v1:';

/**
 * Maximum distinct query terms passed into one FTS5 MATCH expression. Every row
 * holding all N query words necessarily holds the first 32, and JS verification
 * checks the full set, so adversarial multi-hundred-word inputs never hit
 * SQLite's FTS5 expression-tree limit.
 */
const MAX_FTS_TERMS = 32;

/**
 * The seven street-word equivalences folded onto one canonical token each.
 * Broader abbreviations (`fl`, `dr`, `ste`, `str`, `pl`, `ct`, `no`) are
 * intentionally excluded due to corpus noise (Florida, Doctor, Sainte, Russian
 * stroenie, Poland/Ploshchad, Catalonia, Norway).
 */
const ADDRESS_WORD_CANONICAL: ReadonlyMap<string, string> = new Map([
  ['rd', 'road'],
  ['st', 'street'],
  ['ave', 'avenue'],
  ['bldg', 'building'],
  ['rm', 'room'],
  ['centre', 'center'],
  ['ctr', 'center'],
  ['blvd', 'boulevard'],
]);

/** Fold `raw` and apply the seven street-word equivalences to each word. */
export function canonicalizeAddressWords(raw: string): string[] {
  const folded = fold(raw);
  if (!folded) return [];
  return tokenize(folded).map((word) => ADDRESS_WORD_CANONICAL.get(word) ?? word);
}

/**
 * Canonical words of a published address: those of `full`, followed by any
 * canonical words of `country` not already present in `full`.
 */
export function addressTokens(address: AddressRecord): string[] {
  const tokens = canonicalizeAddressWords(address.full);
  if (!address.country) return tokens;
  const seen = new Set(tokens);
  for (const token of canonicalizeAddressWords(address.country)) {
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens;
}

/** Prepared query for {@link ADDRESS_FTS_TABLE}: deduplicated canonical tokens and a safe FTS5 MATCH string. */
export interface AddressQuery {
  /** FTS5 MATCH expression over up to {@link MAX_FTS_TERMS} literal tokens, or null when unsearchable. */
  ftsMatch: string | null;
  /** Every distinct canonical word the matching address must contain. */
  tokens: string[];
}

/**
 * Parse a caller's address text into deduplicated canonical tokens and a safe
 * FTS5 `MATCH` expression. Every token comes from {@link fold} (letters and
 * digits only) and is double-quoted so FTS5 operators (`AND`, `OR`, `NOT`,
 * `NEAR`, `*`, `^`, `"`) stay literal. Linear in `raw.length`.
 */
export function addressQuery(raw: string): AddressQuery {
  const tokens = [...new Set(canonicalizeAddressWords(raw))];
  if (tokens.length === 0) return { ftsMatch: null, tokens };
  const ftsMatch = tokens
    .slice(0, MAX_FTS_TERMS)
    .map((token) => `"${token}"`)
    .join(' AND ');
  return { ftsMatch, tokens };
}

/** True when `normalized` (space-separated canonical words) holds every word in `tokens`. */
export function hasAllAddressTokens(normalized: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0 || !normalized) return false;
  const held = new Set(normalized.split(' '));
  return tokens.every((token) => held.has(token));
}

/** Record `stamp` ({@link syncStamp}) as the run the address index now holds, under the current rules. */
export function writeAddressStamp(handle: SqliteHandle, stamp: string): void {
  handle
    .prepare(`INSERT OR REPLACE INTO ${ADDRESS_STAMP_TABLE} (id, stamp) VALUES (1, ?)`)
    .run(`${ADDRESS_STAMP_VERSION}${stamp}`);
}

/**
 * True when the address index has to be rebuilt before it can be read: it was
 * never built, was built under another version's rules, or holds another run's
 * data. While a run is in progress an index under the current rules serves until
 * the rebuild that run ends with. An index holding nothing although a stored
 * designation publishes an address was never filled, whatever its stamp says.
 */
export function addressIndexStale(handle: SqliteHandle, state: SyncState): boolean {
  const built = indexStamp(handle, ADDRESS_STAMP_TABLE);
  if (!built?.startsWith(ADDRESS_STAMP_VERSION)) return true;
  if (state.status !== 'in_progress' && !builtFor(built, ADDRESS_STAMP_VERSION, state)) {
    return true;
  }
  if (handle.prepare(`SELECT 1 FROM ${ADDRESS_TABLE} LIMIT 1`).get()) return false;
  return (
    handle
      .prepare(
        `SELECT 1 FROM designation WHERE json_array_length(payload, '$.addresses') > 0 LIMIT 1`,
      )
      .get() !== undefined
  );
}

/**
 * Rebuild the address index alone from stored payloads — dropped and recreated,
 * bulk-filled without per-row trigger overhead, then indexed in FTS5 in one
 * rebuild — and record `state` as the run it was built after. The caller owns
 * the transaction.
 */
export function rebuildAddressIndex(handle: SqliteHandle, state: SyncState): void {
  dropAddressIndex(handle);
  ensureDesignationAuxSchema(handle);
  handle.exec(`DROP TRIGGER ${ADDRESS_TABLE}_ai; DROP TRIGGER ${ADDRESS_TABLE}_ad;`);
  const insert = prepareAddressInsert(handle);
  walkDesignations(handle, (row, payload) => writeAddresses(insert, row.id, payload.addresses));
  handle.exec(`INSERT INTO ${ADDRESS_FTS_TABLE}(${ADDRESS_FTS_TABLE}) VALUES ('rebuild');`);
  ensureDesignationAuxSchema(handle);
  writeAddressStamp(handle, syncStamp(state));
}

/** The columns of {@link ADDRESS_TABLE} read back for matching address rows. */
export interface IndexedAddressRow {
  country: string | null;
  full: string;
  normalized: string;
}

/** The published address an index row holds. */
export function indexedAddress(row: Pick<IndexedAddressRow, 'country' | 'full'>): AddressRecord {
  return {
    full: row.full,
    ...(row.country ? { country: row.country } : {}),
  };
}

/** Key identifying an exact published `{ full, country }` address pair. */
function addressKey(address: AddressRecord): string {
  return `${address.full}\0${address.country ?? ''}`;
}

/**
 * Merge two lists of published addresses, keeping `first` in order and appending
 * each distinct `{ full, country }` pair from `second`.
 */
export function mergeAddresses(
  first: readonly AddressRecord[],
  second: readonly AddressRecord[],
): AddressRecord[] {
  const seen = new Set<string>();
  const merged: AddressRecord[] = [];
  for (const address of [...first, ...second]) {
    const key = addressKey(address);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(address);
  }
  return merged;
}

/** The insert into {@link ADDRESS_TABLE} that {@link writeAddresses} runs, prepared once per batch. */
export function prepareAddressInsert(handle: SqliteHandle): SqliteStatement {
  return handle.prepare(
    `INSERT INTO ${ADDRESS_TABLE} (designation_id, source, normalized, full, country) VALUES (?, ?, ?, ?, ?)`,
  );
}

/**
 * Index a designation's published addresses, deduplicating exact `{ full, country }`
 * repeats within the same designation while preserving document order.
 */
export function writeAddresses(
  insert: SqliteStatement,
  designationId: string,
  addresses: readonly AddressRecord[],
): void {
  if (addresses.length === 0) return;
  const colon = designationId.indexOf(':');
  const source = colon === -1 ? '' : designationId.slice(0, colon);
  const seen = new Set<string>();
  for (const address of addresses) {
    const key = addressKey(address);
    if (seen.has(key)) continue;
    seen.add(key);
    insert.run(
      designationId,
      source,
      addressTokens(address).join(' '),
      address.full,
      address.country ?? null,
    );
  }
}
