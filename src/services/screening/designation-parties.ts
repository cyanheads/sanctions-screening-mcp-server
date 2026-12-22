/**
 * @fileoverview What every read over the lists does with the designations it
 * found, whatever found them: the one identity order their sorts end on, and an
 * OFAC party's SDN and Consolidated records made one row naming both lists.
 * @module services/screening/designation-parties
 */

import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { DESIGNATION_TABLE } from '@/services/screening/schema.js';
import {
  isOfacSource,
  type ScreeningHit,
  SOURCE_CODES,
  type SourceCode,
} from '@/services/screening/types.js';

/** What identifies a row and the lists it stands for. */
type PartyRow = Pick<ScreeningHit, 'source' | 'sourceEntryId' | 'sources'>;

/** Compares digit runs by value, so `2677` sorts before `26079`. */
const ENTRY_ID_COLLATOR = new Intl.Collator('en', { numeric: true });

/** Numeric-aware ID order with a code-unit tie-break so zero-padded variants (`RUS0251`, `RUS251`) stay totally ordered. */
export function compareNumericId(a: string, b: string): number {
  return ENTRY_ID_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * The identity order every designation sort ends on: source in
 * {@link SOURCE_CODES} order, then entry ID by numeric collation, then entry ID
 * by code units. Numeric collation equates zero-padded variants (`RUS0251`,
 * `RUS251`); the last key separates them, keeping the order total for offset
 * pagination. It carries no match signal — it only fixes where tied candidates fall.
 */
export function compareDesignationIdentity(
  a: Pick<PartyRow, 'source' | 'sourceEntryId'>,
  b: Pick<PartyRow, 'source' | 'sourceEntryId'>,
): number {
  return (
    SOURCE_CODES.indexOf(a.source) - SOURCE_CODES.indexOf(b.source) ||
    compareNumericId(a.sourceEntryId, b.sourceEntryId)
  );
}

/** The selected lists in {@link SOURCE_CODES} order, each once; every list when none is named. */
export function selectedSources(sources: readonly SourceCode[]): SourceCode[] {
  return sources.length > 0
    ? SOURCE_CODES.filter((code) => sources.includes(code))
    : [...SOURCE_CODES];
}

/**
 * Fold a ranked hit list's records of one OFAC entry into one hit. OFAC
 * publishes a party on both the SDN List and a non-SDN list (SSI, NS-PLC) in
 * `SDN_ADVANCED.XML` and `CONS_ADVANCED.XML` under the same entry ID, so a
 * screen of both lists reaches one party twice. The better-ranked record — the
 * first, which is the SDN record on a tie, since every sort ends on
 * {@link compareDesignationIdentity} — keeps its position and every field, so
 * the hit is attributable to its `source`; the other record adds its list to
 * `sources`. The two records can differ (each file dates the party from its own
 * lists), and the other record stays reachable by entry ID under its own list.
 * A list holding one hit per entry is returned as is, so grouping applies only
 * when both OFAC lists were selected.
 *
 * `absorb` is for a hit that records what matched it rather than only the
 * record (the cross-reference's producers and identifiers): it folds those of
 * the other record into the kept hit. Which records group, which is kept, where
 * it sits, and `sources` stay this function's rule.
 */
export function groupOfacCopies<T extends PartyRow>(
  ranked: readonly T[],
  absorb: (kept: T, other: T) => T = (kept) => kept,
): T[] {
  /** Each OFAC entry's kept hit and its position in `grouped`. */
  const groups = new Map<string, { at: number; kept: T }>();
  const grouped: T[] = [];
  for (const hit of ranked) {
    const ofac = isOfacSource(hit.source);
    const group = ofac ? groups.get(hit.sourceEntryId) : undefined;
    if (!group) {
      if (ofac) {
        groups.set(hit.sourceEntryId, { at: grouped.length, kept: hit });
      }
      grouped.push(hit);
      continue;
    }
    const { kept } = group;
    group.kept = {
      ...absorb(kept, hit),
      sources: SOURCE_CODES.filter(
        (code) => kept.sources.includes(code) || hit.sources.includes(code),
      ),
    };
    grouped[group.at] = group.kept;
  }
  return grouped;
}

/** The other OFAC list, for an OFAC list; undefined for any other list. */
function otherOfacList(source: SourceCode): SourceCode | undefined {
  if (source === 'ofac_sdn') return 'ofac_consolidated';
  if (source === 'ofac_consolidated') return 'ofac_sdn';
  return undefined;
}

/**
 * Add the other OFAC list to each hit's `sources` when that list is selected and
 * stores the hit's entry, so `sources` names every selected list the party is
 * on. {@link groupOfacCopies} folds only the records a pass reached, and a pass
 * can reach one record of a party and not the other: the strict completion
 * skips an OFAC list strict found a hit on, a list's pool budget
 * can keep one record and leave the other, and the two files can publish
 * different names, identifiers, programs, or dates for the party. One query
 * covers every hit; `source` and every other field stay the reached record's.
 */
export function completeOfacSources<T extends PartyRow>(
  handle: SqliteHandle,
  hits: T[],
  selected: readonly SourceCode[],
): T[] {
  const missing = new Map<T, SourceCode>();
  for (const hit of hits) {
    const other = otherOfacList(hit.source);
    if (other && selected.includes(other) && !hit.sources.includes(other)) missing.set(hit, other);
  }
  if (missing.size === 0) return hits;
  const stored = new Set(
    handle
      .prepare<{ id: string }>(
        `SELECT id FROM ${DESIGNATION_TABLE} WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify([...missing].map(([hit, other]) => `${other}:${hit.sourceEntryId}`)))
      .map((row) => row.id),
  );
  return hits.map((hit) => {
    const other = missing.get(hit);
    return other && stored.has(`${other}:${hit.sourceEntryId}`)
      ? {
          ...hit,
          sources: SOURCE_CODES.filter((code) => code === other || hit.sources.includes(code)),
        }
      : hit;
  });
}
