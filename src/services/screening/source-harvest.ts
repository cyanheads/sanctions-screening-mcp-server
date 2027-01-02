/**
 * @fileoverview What each sanctions list's stored entries came from, and what a
 * caller has to be told about it. `source_harvest` holds one row per list: its
 * last successful harvest, its last attempt, and the parser version that read it,
 * written by the rebuild a sanctions run ends with. Read beside the sync state,
 * it says which lists a refresh left behind, which have no recorded harvest or
 * nothing stored, and which an earlier release harvested without reading every
 * field this one does. The notices here put each of those into one sentence.
 * @module services/screening/source-harvest
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { SqliteHandle, SyncState } from '@cyanheads/mcp-ts-core/mirror';
import type { LocalCopyFingerprint } from '@/services/screening/document-ingest.js';
import type { EuRegulation, RegulationCheck } from '@/services/screening/eu-regulations.js';
import type { HarvestOutcome } from '@/services/screening/sanctions-ingest.js';
import { DESIGNATION_TABLE, SOURCE_HARVEST_TABLE } from '@/services/screening/schema.js';
import { entryIdCanChange, SOURCE_CODES, type SourceCode } from '@/services/screening/types.js';

/** What one parser version began to read on a list, as a notice names it. */
interface ParserAddition {
  /** Fields of a published identifier, or identifiers themselves. */
  identifiers?: readonly string[];
  /** The marks that type a name (former, low-quality). */
  names?: readonly string[];
  /** Everything else on the record. */
  record?: readonly string[];
}

/**
 * What each parser version reads that the ones before it did not, per list:
 * version 1 first. A harvest that records no version came from a release before
 * version 1, which read none of it. A parser change that fills a field on
 * entries it left empty before appends a version here, so the lists harvested
 * without it are named until each is harvested again.
 */
const PARSER_ADDITIONS: readonly Partial<Record<SourceCode, ParserAddition>>[] = [
  {
    ofac_sdn: { identifiers: ['document validity'] },
    ofac_consolidated: { identifiers: ['document validity'] },
    eu: {
      identifiers: ['document validity', 'contact details'],
      record: ['remarks', 'functions'],
    },
    uk: { names: ['low-quality alias marks'] },
    un: { names: ['former-name marks'], record: ['roles', 'last-updated dates'] },
  },
  {
    ofac_sdn: { identifiers: ['notes on identifiers'], record: ['remarks'] },
    ofac_consolidated: { identifiers: ['notes on identifiers'], record: ['remarks'] },
    uk: {
      identifiers: ['notes on identifiers'],
      record: ['positions', 'titles', 'entity types'],
    },
    un: { identifiers: ['notes on identifiers'], record: ['titles'] },
  },
  {
    ofac_sdn: { identifiers: ['document dates'] },
    ofac_consolidated: { identifiers: ['document dates'] },
    eu: { identifiers: ['document dates'] },
    un: { identifiers: ['document dates'] },
  },
];

/** The parser version this release records on each list it harvests. */
export const LIST_PARSER_VERSION = PARSER_ADDITIONS.length;

/** One sanctions list's recorded harvest, from {@link readSanctionsFreshness}. */
export interface SourceFreshness {
  code: SourceCode;
  /**
   * True when the list's stored entries were harvested from a local `file:` copy,
   * whose {@link lastHarvestedAt} is the file's modification time (clamped at harvest time).
   * Absent for HTTP harvests and unrecorded harvests.
   */
  fromLocalCopy?: true;
  /**
   * When the list's last successful harvest completed (UTC ISO 8601). Absent
   * until a run that records harvests completes the list — a mirror a release
   * before 0.7.0 wrote records none.
   */
  lastHarvestedAt?: string;
  /**
   * The publisher's date on the document that harvest read, ISO 8601 at the
   * precision and offset published (a date stays `YYYY-MM-DD`). Absent with
   * {@link lastHarvestedAt}, or when that document carried no date this server
   * reads.
   */
  publishedAt?: string;
  /**
   * The EU sanctions regulations published after the day of {@link publishedAt}, and
   * when that was last looked up. On `eu` alone, once a look-up has finished.
   */
  regulationCheck?: RegulationCheck;
  /**
   * Stored entries that harvest's document no longer published and the run kept,
   * since they were more than half of the list. Absent when there are none.
   */
  withheld?: number;
}

/**
 * The last sanctions refresh, as the framework sync state records it: `pending`
 * (never run), `in_progress` (running, until its index rebuild commits, or
 * killed while running), `complete` (every list harvested), or `error`.
 * `startedAt` is that run's start, present on every state a run wrote. On
 * `error`, `failedSources` names the lists whose harvest failed in the run that
 * started at `startedAt`, in registry order — empty when the run ended for
 * another reason (a caller abort or time bound), and absent when no list's
 * outcome was recorded for that run (its index rebuild failed, or an earlier
 * release made it).
 */
export type SanctionsLastRefresh =
  | { status: 'pending' }
  | { startedAt?: string; status: 'complete' | 'in_progress' }
  | { failedSources?: SourceCode[]; startedAt?: string; status: 'error' };

/** Per-list freshness and the last refresh, from {@link readSanctionsFreshness}. */
export interface SanctionsFreshness {
  lastRefresh: SanctionsLastRefresh;
  /** One row per {@link SOURCE_CODES} entry, in that order. */
  sources: SourceFreshness[];
}

/**
 * How far a list's stored entries can be relied on to be current:
 *
 * - `current`: the last refresh that ran harvested it.
 * - `behind`: its last successful harvest is recorded, and a later refresh failed
 *   on it, ended before finishing it, or was made by a release that does not know it.
 * - `unrecorded`: it has entries, and no run recorded harvesting them.
 *   `lastCompleteAt` is the end of the last refresh in which every list
 *   succeeded; `refreshFailed`, whether the latest one did not complete.
 * - `not_stored`: it has no entries at all, whatever its record says.
 */
export type HarvestStanding =
  | { status: 'behind'; harvestedAt: string }
  | { status: 'current' }
  | { status: 'not_stored' }
  | { status: 'unrecorded'; lastCompleteAt?: string; refreshFailed: boolean };

/** One list's {@link HarvestStanding}, and what its harvest did not read. */
export interface SourceHarvestState {
  code: SourceCode;
  /**
   * The parser version its stored entries were harvested by, 0 for a release
   * that recorded none; {@link LIST_PARSER_VERSION} for a list with no entries.
   */
  parserVersion: number;
  /** {@link SourceFreshness.publishedAt} and its later regulations, when there are any. */
  regulationsSince?: { fileDate: string; regulations: readonly EuRegulation[] };
  standing: HarvestStanding;
  /** {@link SourceFreshness.withheld}. */
  withheld?: number;
}

/** A `source_harvest` row as stored. */
interface HarvestRow {
  attempt_started_at: string | null;
  attempt_status: 'failed' | 'harvested';
  harvested_at: string | null;
  local_copy_stamp: string | null;
  parser_stamp: string | null;
  published_at: string | null;
  regulations_stamp: string | null;
  source: string;
  withheld_stamp: string | null;
}

const HARVEST_COLUMNS =
  'source, harvested_at, published_at, attempt_started_at, attempt_status, parser_stamp, withheld_stamp, local_copy_stamp, regulations_stamp';

/** Every recorded row by list. A list no run has recorded has none. */
function readRows(handle: SqliteHandle): Map<string, HarvestRow> {
  const rows = handle
    .prepare<HarvestRow>(`SELECT ${HARVEST_COLUMNS} FROM ${SOURCE_HARVEST_TABLE}`)
    .all();
  return new Map(rows.map((row) => [row.source, row]));
}

/**
 * The rows that describe what is stored now. A completed run that recorded nothing
 * makes every row history: a release before 0.7.0 refreshed the mirror after a
 * rollback. One that recorded some lists harvested only those, and the row of any
 * other list still dates its entries: that release did not know the list.
 */
function readCurrentRows(
  handle: SqliteHandle,
  state: Pick<SyncState, 'startedAt' | 'status'>,
): Map<string, HarvestRow> {
  const rows = readRows(handle);
  if (state.status !== 'complete') return rows;
  return [...rows.values()].some((row) => attemptOf(row) === state.startedAt) ? rows : new Map();
}

/** The start of the run that last attempted a list; undefined when none is recorded. */
const attemptOf = (row: HarvestRow | undefined): string | undefined =>
  row?.attempt_started_at ?? undefined;

/** The part of a row that says which harvest it records and which run last attempted it. */
type StampedRow = Pick<HarvestRow, 'attempt_started_at' | 'harvested_at'>;

/** What every stamp ends or opens with, so that it counts beside that row alone. */
const rowKey = (row: StampedRow): string =>
  `${row.harvested_at ?? ''}|${row.attempt_started_at ?? ''}`;

/**
 * The stamp that ties a number to the row it was written with: the parser version
 * that read a harvest, or the entries that harvest withheld. A release that does
 * not know the column keeps an existing stamp when it updates a row after a
 * rollback, but changes the attempt beside it, whether its harvest succeeded or
 * failed after committing pages. The stamp then no longer matches its row and
 * stops counting.
 */
function rowStamp(value: number, row: StampedRow): string {
  return `${value}:${rowKey(row)}`;
}

/** The number a row's `column` holds, or 0 when it holds none written with that row. */
function stampedValue(
  row: HarvestRow | undefined,
  column: 'parser_stamp' | 'withheld_stamp',
): number {
  const stamp = row?.[column];
  if (!row?.harvested_at || !stamp) return 0;
  const value = Number.parseInt(stamp, 10);
  return stamp === rowStamp(value, row) ? value : 0;
}

/** The stamp that ties a local `file:` copy's `(mtimeMs, sha256)` to the row it was written with. */
function localCopyRowStamp(copy: LocalCopyFingerprint, row: StampedRow): string {
  return `${copy.mtimeMs}:${copy.sha256}:${rowKey(row)}`;
}

/** What `regulations_stamp` holds: a {@link RegulationCheck}, and the row it was written with. */
const RegulationStampSchema = z.object({
  checkedAt: z.string(),
  regulations: z.array(z.object({ celex: z.string(), publishedOn: z.string() })),
  row: z.string(),
});

/**
 * The regulation check a row holds, or undefined when none was written with that row.
 * A stamp in any other form is none, as for the other stamps, and the next `eu` harvest
 * writes it again. Read any other way, that one row would fail every harvest and most screens.
 */
function stampedRegulations(row: HarvestRow | undefined): RegulationCheck | undefined {
  if (!row?.harvested_at || !row.regulations_stamp) return;
  let stamp: unknown;
  try {
    stamp = JSON.parse(row.regulations_stamp);
  } catch {
    return;
  }
  const { data } = RegulationStampSchema.safeParse(stamp);
  if (data?.row !== rowKey(row)) return;
  return { checkedAt: data.checkedAt, regulations: data.regulations };
}

/** The local-copy fingerprint a row holds, or undefined when none was written with that row. */
function stampedLocalCopy(row: HarvestRow | undefined): LocalCopyFingerprint | undefined {
  const stamp = row?.local_copy_stamp;
  if (!row?.harvested_at || !stamp) return;
  const first = stamp.indexOf(':');
  const second = first === -1 ? -1 : stamp.indexOf(':', first + 1);
  if (first <= 0 || second === -1) return;
  const mtimeMs = Number(stamp.slice(0, first));
  const sha256 = stamp.slice(first + 1, second);
  if (!Number.isFinite(mtimeMs) || sha256.length !== 64) return;
  const copy: LocalCopyFingerprint = { mtimeMs, sha256 };
  return stamp === localCopyRowStamp(copy, row) ? copy : undefined;
}

/**
 * The local-copy fingerprint stored for `source` from its last harvest, or
 * undefined when the list has no valid local-copy stamp (HTTP harvest, unrecorded,
 * or rewritten by an earlier release after rollback).
 */
export function readLocalCopyStamp(
  handle: SqliteHandle,
  source: SourceCode,
): LocalCopyFingerprint | undefined {
  const row = handle
    .prepare<HarvestRow>(`SELECT ${HARVEST_COLUMNS} FROM ${SOURCE_HARVEST_TABLE} WHERE source = ?`)
    .get(source);
  return stampedLocalCopy(row ?? undefined);
}

/**
 * Record each list's result in a run under that run's `startedAt`. A harvested
 * list replaces its harvest time, publisher date, parser version, withheld count,
 * local-copy stamp, and newer regulations; a failed one records only the attempt, so
 * all six keep what its last success wrote (re-stamped with the new attempt start).
 * The caller owns the transaction.
 */
export function writeHarvestOutcomes(
  handle: SqliteHandle,
  outcomes: readonly HarvestOutcome[],
  startedAt: string | undefined,
): void {
  if (outcomes.length === 0) return;
  const held = readRows(handle);
  const write = handle.prepare(
    `INSERT INTO ${SOURCE_HARVEST_TABLE} (${HARVEST_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source) DO UPDATE SET harvested_at = excluded.harvested_at, published_at = excluded.published_at, attempt_started_at = excluded.attempt_started_at, attempt_status = excluded.attempt_status, parser_stamp = excluded.parser_stamp, withheld_stamp = excluded.withheld_stamp, local_copy_stamp = excluded.local_copy_stamp, regulations_stamp = excluded.regulations_stamp`,
  );
  for (const outcome of outcomes) {
    const before = held.get(outcome.source);
    const harvested = outcome.status === 'harvested';
    const version = harvested ? LIST_PARSER_VERSION : stampedValue(before, 'parser_stamp');
    const withheld = harvested ? (outcome.withheld ?? 0) : stampedValue(before, 'withheld_stamp');
    const localCopy = harvested ? outcome.localCopy : stampedLocalCopy(before);
    const regulations = harvested ? outcome.regulationCheck : stampedRegulations(before);
    const row = {
      harvested_at: harvested ? outcome.harvestedAt : (before?.harvested_at ?? null),
      published_at: harvested ? (outcome.publishedAt ?? null) : (before?.published_at ?? null),
      attempt_started_at: startedAt ?? null,
    };
    write.run(
      outcome.source,
      row.harvested_at,
      row.published_at,
      row.attempt_started_at,
      outcome.status,
      version > 0 ? rowStamp(version, row) : null,
      withheld > 0 ? rowStamp(withheld, row) : null,
      localCopy && row.harvested_at ? localCopyRowStamp(localCopy, row) : null,
      regulations ? JSON.stringify({ ...regulations, row: rowKey(row) }) : null,
    );
  }
}

/**
 * Each list's last successful harvest and its document's date, and the last
 * refresh. `state` must have been read first: a run commits its rows before its
 * final state, so rows read after the state that reports the run finished are
 * that run's.
 */
export function readSanctionsFreshness(
  handle: SqliteHandle,
  state: Pick<SyncState, 'startedAt' | 'status'>,
): SanctionsFreshness {
  const rows = readCurrentRows(handle, state);
  return {
    lastRefresh: lastRefreshOf(state, rows),
    sources: SOURCE_CODES.map((code) => {
      const row = rows.get(code);
      if (!row?.harvested_at) return { code };
      const withheld = stampedValue(row, 'withheld_stamp');
      const fromLocalCopy = stampedLocalCopy(row) !== undefined;
      const regulationCheck = stampedRegulations(row);
      return {
        code,
        lastHarvestedAt: row.harvested_at,
        ...(fromLocalCopy ? { fromLocalCopy: true as const } : {}),
        ...(row.published_at ? { publishedAt: row.published_at } : {}),
        ...(regulationCheck ? { regulationCheck } : {}),
        ...(withheld > 0 ? { withheld } : {}),
      };
    }),
  };
}

/**
 * The last refresh from the sync state, with the lists that failed in it when
 * any list's outcome was recorded under its `startedAt`.
 *
 * A run's index rebuild records its outcomes before the run writes `complete`
 * or `error`, so the state reads as recorded: `in_progress` until the rebuild
 * has committed, and a final state only beside that run's rows. An `error` with
 * no row of the run is one whose rebuild failed, or one an earlier release made,
 * and names no list.
 */
function lastRefreshOf(
  state: Pick<SyncState, 'startedAt' | 'status'>,
  rows: ReadonlyMap<string, HarvestRow>,
): SanctionsLastRefresh {
  const { startedAt, status } = state;
  const started = startedAt ? { startedAt } : {};
  switch (status) {
    case 'pending':
      return { status };
    case 'complete':
    case 'in_progress':
      return { status, ...started };
    case 'error': {
      const ofRun = (code: string) => {
        const row = rows.get(code);
        return startedAt !== undefined && attemptOf(row) === startedAt ? row : undefined;
      };
      if (![...rows.keys()].some(ofRun)) return { status, ...started };
      return {
        status,
        ...started,
        failedSources: SOURCE_CODES.filter((code) => ofRun(code)?.attempt_status === 'failed'),
      };
    }
    default: {
      const unreachable: never = status;
      throw new Error(`Unknown sanctions sync status ${String(unreachable)}`);
    }
  }
}

/**
 * The state of each of `sources`, once each, in registry order. `state` must
 * have been read first, as for {@link readSanctionsFreshness}. Read it before the
 * screen it qualifies: a refresh that finishes in between then leaves a notice
 * the screen no longer needed rather than hiding one it did.
 */
export function readHarvestStates(
  handle: SqliteHandle,
  state: Pick<SyncState, 'completedAt' | 'startedAt' | 'status'>,
  sources: readonly SourceCode[],
): SourceHarvestState[] {
  const rows = readCurrentRows(handle, state);
  const stored = new Set(
    handle
      .prepare<{ source: string }>(
        `SELECT list.value AS source FROM json_each(?) AS list WHERE EXISTS (SELECT 1 FROM ${DESIGNATION_TABLE} WHERE source = list.value)`,
      )
      .all(JSON.stringify(sources))
      .map((row) => row.source),
  );
  /**
   * The run every list should have been attempted in. A run in progress has
   * recorded nothing yet, so until it ends the last one is the newest any row names.
   */
  const lastRun =
    state.status === 'error'
      ? state.startedAt
      : [...rows.values()]
          .flatMap((row) => attemptOf(row) ?? [])
          .sort()
          .at(-1);
  const missedLastRun = (row: HarvestRow | undefined) =>
    row?.attempt_status === 'failed' ||
    ((row || state.status !== 'complete') && attemptOf(row) !== lastRun);

  const standingOf = (code: SourceCode): HarvestStanding => {
    if (!stored.has(code)) return { status: 'not_stored' };
    const row = rows.get(code);
    if (!row?.harvested_at) {
      return {
        status: 'unrecorded',
        refreshFailed: missedLastRun(row),
        ...(state.completedAt ? { lastCompleteAt: state.completedAt } : {}),
      };
    }
    return missedLastRun(row)
      ? { status: 'behind', harvestedAt: row.harvested_at }
      : { status: 'current' };
  };

  return SOURCE_CODES.filter((code) => sources.includes(code)).map((code) => {
    const row = rows.get(code);
    const withheld = stampedValue(row, 'withheld_stamp');
    const regulations = stored.has(code) ? (stampedRegulations(row)?.regulations ?? []) : [];
    return {
      code,
      standing: standingOf(code),
      parserVersion: stored.has(code) ? stampedValue(row, 'parser_stamp') : LIST_PARSER_VERSION,
      ...(row?.published_at && regulations.length > 0
        ? { regulationsSince: { fileDate: row.published_at, regulations } }
        : {}),
      ...(withheld > 0 ? { withheld } : {}),
    };
  });
}

const inWords = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * The day a recorded time or a document's date prints. A list is refreshed about daily,
 * so the hour says nothing.
 */
const dayOf = (at: string): string => at.slice(0, 10);

/**
 * One sentence per group of lists it reads the same for, opening with their
 * codes, in the order each group's first list appears. `predicate` is the rest of
 * the sentence for a list, or undefined for one there is nothing to say about.
 */
function groupBySentence(
  states: readonly SourceHarvestState[],
  predicate: (state: SourceHarvestState, plural: boolean) => string | undefined,
): string[] {
  const groups = new Map<string, { codes: SourceCode[]; first: SourceHarvestState }>();
  for (const state of states) {
    const singular = predicate(state, false);
    if (singular === undefined) continue;
    const held = groups.get(singular);
    if (held) held.codes.push(state.code);
    else groups.set(singular, { codes: [state.code], first: state });
  }
  return [...groups].map(([singular, { codes, first }]) =>
    codes.length === 1
      ? `${codes[0]} ${singular}`
      : `${inWords.format(codes)} ${predicate(first, true)}`,
  );
}

/**
 * What every result over the lists says of them: the lists that are not current
 * ({@link standingNotices}), then those that kept entries their latest document
 * dropped ({@link withheldNotices}). Empty when there is nothing to say.
 */
export function harvestNotices(states: readonly SourceHarvestState[]): string[] {
  return [...standingNotices(states), ...withheldNotices(states)];
}

/**
 * That `eu` was read from a file older than EU sanctions regulations since published,
 * how many of those are known, and the day of the latest known. Empty when none is, and
 * for a result that does not cover the list. It holds of the list, not of a page, so a
 * paged tool passes whether this is its `firstPage`, and later pages leave it out.
 *
 * It claims what the dates prove: the parties of those regulations are not in the file.
 * Not that there are any, and not how many regulations there are in all.
 */
export function regulationNotices(
  states: readonly Pick<SourceHarvestState, 'code' | 'regulationsSince'>[],
  firstPage = true,
): string[] {
  if (!firstPage) return [];
  return states.flatMap(({ code, regulationsSince }) => {
    const latest = regulationsSince?.regulations.at(-1)?.publishedOn;
    if (!regulationsSince || !latest) return [];
    const { fileDate, regulations } = regulationsSince;
    const file = `${code} was read from a file dated ${dayOf(fileDate)}.`;
    return regulations.length === 1
      ? `${file} At least 1 EU sanctions regulation was published after that, on ${latest}, so parties it adds, changes, or removes are not reflected here.`
      : `${file} At least ${regulations.length} EU sanctions regulations were published after that, the latest known one on ${latest}, so parties they add, change, or remove are not reflected here.`;
  });
}

/**
 * One sentence per list that kept entries its latest document no longer publishes,
 * so a match on one is not read as a current listing.
 */
export function withheldNotices(
  lists: readonly Pick<SourceHarvestState, 'code' | 'withheld'>[],
): string[] {
  return lists.flatMap(({ code, withheld }) =>
    withheld
      ? [
          `${code} still holds ${withheld.toLocaleString('en-US')} entries that its latest document leaves out, kept because they were more than half of the list, so a match on ${code} may be ${
            entryIdCanChange(code)
              ? 'an earlier copy under another ID or a party it no longer lists'
              : 'a party it no longer lists'
          }.`,
        ]
      : [],
  );
}

/**
 * One sentence per group of lists that are not current: behind, then unrecorded,
 * then not stored. Lists in one state with one date share a sentence. Empty when
 * every list is current.
 */
export function standingNotices(states: readonly SourceHarvestState[]): string[] {
  return (['behind', 'unrecorded', 'not_stored'] as const).flatMap((status) =>
    groupBySentence(
      states.filter(({ standing }) => standing.status === status),
      ({ standing }, plural) => standingPredicate(standing, plural),
    ),
  );
}

/** What a harvest notice says of the lists in `standing`; nothing of a current one. */
function standingPredicate(standing: HarvestStanding, plural: boolean): string | undefined {
  switch (standing.status) {
    case 'current':
      return;
    case 'behind':
      return `${plural ? 'were' : 'was'} last harvested ${dayOf(standing.harvestedAt)} and ${plural ? 'their' : 'its'} latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.`;
    case 'unrecorded': {
      const { lastCompleteAt, refreshFailed } = standing;
      const known = lastCompleteAt
        ? `; the last refresh in which every list succeeded finished ${dayOf(lastCompleteAt)}`
        : '';
      const failed = refreshFailed ? ', and the latest refresh did not complete' : '';
      return `${plural ? 'have' : 'has'} no recorded harvest of ${plural ? 'their' : 'its'} own${known}${failed}.`;
    }
    case 'not_stored':
      return `${plural ? 'have' : 'has'} no stored entries, so ${plural ? 'they were' : 'it was'} not searched.`;
    default: {
      const unreachable: never = standing;
      throw new Error(`Unknown harvest standing ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * One sentence per group of lists whose entries an earlier release harvested and
 * may lack what this one reads, naming it. For a result that shows whole
 * records pass `record`; for one that shows only identifiers, or only name types,
 * pass `identifiers` or `names`, which leaves out a list where those are
 * unaffected. Empty when nothing in scope is.
 */
export function earlierParserNotices(
  states: readonly SourceHarvestState[],
  shows: 'identifiers' | 'names' | 'record',
): string[] {
  return groupBySentence(states, ({ code, parserVersion }, plural) => {
    const additions = PARSER_ADDITIONS.slice(parserVersion).map((version) => version[code] ?? {});
    const added = (part: keyof ParserAddition) =>
      additions.flatMap((addition) => addition[part] ?? []);
    const fields = [...added('identifiers'), ...added('names'), ...added('record')];
    if ((shows === 'record' ? fields : added(shows)).length === 0) return;
    return `${plural ? 'were' : 'was'} last harvested by an earlier version of this server, so ${inWords.format(fields)} may be missing from ${plural ? 'their' : 'its'} entries until ${plural ? 'their' : 'its'} next successful refresh.`;
  });
}
