/**
 * @fileoverview The screening service — owns the two local mirrors (sanctions
 * `designation` + GLEIF `lei_entity`, both SQLite + FTS5 via the framework
 * MirrorService), the normalized-schema write path that keeps the per-alias
 * `name` index, the per-name `lei_name` index, and the `lei_relationship` table
 * in lockstep, and the matching
 * engine (exact → strict-token → scored Jaro-Winkler / phonetic fuzzy) and the
 * exact identifier lookup. All eight tools compose against this service; the
 * agent never sees the source boundary.
 *
 * The matching engine surfaces only real signal: exact/strong hits are
 * deterministic and unscored; approximate hits carry the raw Jaro-Winkler
 * similarity (0–1). There is no fabricated composite "confidence".
 * @module services/screening/screening-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type {
  Mirror,
  SqliteHandle,
  SqliteStatement,
  SyncMode,
  SyncPage,
  SyncResult,
  SyncState,
} from '@cyanheads/mcp-ts-core/mirror';
import { defineMirror, sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig, type ServerConfig } from '@/config/server-config.js';
import { poolCandidates } from '@/services/screening/candidate-pool.js';
import { CSL_SOURCE_CODES } from '@/services/screening/csl-ingest.js';
import {
  type IdentifierCategory,
  type IdentifierType,
  identifierCategory,
  identifierKey,
  identifierProbes,
} from '@/services/screening/identifier-matching.js';
import {
  createSanctionsSync,
  type DeferredColumns,
  type DeferredDesignationFields,
  type HarvestOutcome,
  type SanctionsIngester,
} from '@/services/screening/sanctions-ingest.js';
import {
  createLeiNameNormalizedIndex,
  DESIGNATION_RELATIONSHIP_TABLE,
  DESIGNATION_TABLE,
  designationStoreSpec,
  dropNameIndex,
  ensureDesignationAuxSchema,
  ensureLeiAuxSchema,
  hasLeiNameNormalizedIndex,
  IDENTIFIER_STAMP_TABLE,
  IDENTIFIER_TABLE,
  LEI_ENTITY_STATUS_STAMP_TABLE,
  LEI_ENTITY_TABLE,
  LEI_EXCEPTION_TABLE,
  LEI_NAME_FTS_TABLE,
  LEI_NAME_NORMALIZED_INDEX,
  LEI_NAME_STAMP_TABLE,
  LEI_NAME_TABLE,
  LEI_RELATIONSHIP_TABLE,
  LEI_SIGNATURE_FTS_TABLE,
  LEI_SIGNATURE_STAMP_TABLE,
  LEI_SIGNATURE_TABLE,
  leiStoreSpec,
  NAME_BLOCKING_FTS_TABLE,
  NAME_FTS_TABLE,
  NAME_INDEX_STAMP_TABLE,
  NAME_SUPPLEMENT_FTS_TABLE,
  NAME_TABLE,
  SOURCE_HARVEST_TABLE,
} from '@/services/screening/schema.js';
import {
  buildFtsMatch,
  buildLegalFormFtsMatch,
  comparisonForms,
  deletionSignatures,
  doubleMetaphone,
  fold,
  hasOtherScriptLetter,
  holdsEveryWord,
  jaroWinkler,
  legalFormReadings,
  lengthRatio,
  nativeWords,
  oneToOneCoverage,
  queryWords,
  scoreTokenPairs,
  scoringQuery,
  soundKeys,
  splitOnStoplist,
  tokenize,
} from '@/services/screening/text-matching.js';
import type {
  DesignationPayload,
  DesignationRelationship,
  EntityType,
  GleifCheckpoint,
  IdentifierRecord,
  LeiAlternateName,
  LeiEntityRecord,
  LeiMatch,
  LeiRelationshipChange,
  ListedDesignation,
  MatchMode,
  NameRecord,
  NormalizedDesignation,
  NormalizedDesignationRelationship,
  NormalizedLeiEntity,
  NormalizedLeiRelationship,
  NormalizedReportingException,
  QueryTokenCoverage,
  ReportingExceptionChange,
  ScreeningHit,
  SourceCode,
} from '@/services/screening/types.js';
import {
  isOfacSource,
  LEGAL_NAME_TYPE,
  SOURCE_CODES,
  UNKNOWN_NAME_TYPE,
} from '@/services/screening/types.js';

/** A loaded source's provenance + freshness, surfaced by `sanctions_list_sources`. */
export interface SourceStatus {
  /** Source code (`ofac_sdn`, `eu`, …). */
  code: SourceCode;
  /** Record count currently in the mirror for this source. */
  recordCount: number;
}

/** Mirror-level readiness + freshness for a dataset. */
export interface MirrorReadiness {
  completedAt?: string;
  error?: string;
  ready: boolean;
  status: string;
  total: number;
}

/** One sanctions list's recorded harvest, from {@link ScreeningService.sanctionsFreshness}. */
export interface SourceFreshness {
  code: SourceCode;
  /**
   * When the list's last successful harvest completed (UTC ISO 8601). Absent
   * until a run of this release harvests the list — a mirror an earlier release
   * wrote records none.
   */
  lastHarvestedAt?: string;
  /**
   * The publisher's date on the document that harvest read, ISO 8601 at the
   * precision and offset published (a date stays `YYYY-MM-DD`). Absent with
   * {@link lastHarvestedAt}, or when that document carried no date this server
   * reads.
   */
  publishedAt?: string;
}

/**
 * The last sanctions refresh, as the framework sync state records it: `pending`
 * (never run), `in_progress` (running, until its index rebuild commits, or
 * killed while running), `complete` (every list harvested), or `error`. `startedAt` is that run's start, present
 * on every state a run wrote. On `error`, `failedSources` names the lists whose
 * harvest failed in the run that started at `startedAt`, in registry order —
 * empty when the run ended for another reason (a caller abort or time bound),
 * and absent when no list's outcome was recorded for that run (its index rebuild
 * failed, or an earlier release made it).
 */
export type SanctionsLastRefresh =
  | { status: 'pending' }
  | { startedAt?: string; status: 'complete' | 'in_progress' }
  | { failedSources?: SourceCode[]; startedAt?: string; status: 'error' };

/** Per-list freshness and the last refresh, from {@link ScreeningService.sanctionsFreshness}. */
export interface SanctionsFreshness {
  lastRefresh: SanctionsLastRefresh;
  /** One row per {@link SOURCE_CODES} entry, in that order. */
  sources: SourceFreshness[];
}

/**
 * How to read a `totalAvailable`. `exact` is the complete matching set the query
 * can reach; `lower_bound` means a bounded read produced it — a fuzzy pass, whose
 * candidates come from blocking, or a strict resolution scan that hit its bound —
 * and more matches may exist beyond it. Never present a bound as a total. Either
 * way, every match the count includes is reachable by paging.
 */
export type CountBasis = 'exact' | 'lower_bound';

/**
 * The lists a strict hit does not settle for a query holding a letter outside
 * the Latin script: a strict screen completes them either way. Strict reads a
 * name in the script it is written in, and the UK and UN lists publish a
 * native-script name on only some records (the UK lists one person once per
 * regime). Before those names were indexed every such screen completed both
 * lists, so settling them would drop records it returned: the same person under
 * another regime, or the party itself where the strict hit is a namesake. The
 * other lists stay settled for the fuzzy pass, whose completion of them was
 * measured and added mostly unrelated names (see the Matching decision in
 * `docs/design.md`); a query with a romanization reads them instead for a whole
 * word of it per native word (see `ScreeningService.runRomanizedRead`).
 */
const NATIVE_NAME_COMPLETED: ReadonlySet<SourceCode> = new Set<SourceCode>(['uk', 'un']);

/** Options for {@link ScreeningService.screenName}. */
export interface ScreenNameOptions {
  /**
   * Whether strict mode runs a fuzzy pass over the selected lists it found
   * nothing on (and, for a query holding a letter outside the Latin script, the
   * UK and UN lists either way): a full pass when it found nothing anywhere, otherwise a
   * full-coverage completion of those lists — and, for a query with a romanization,
   * the romanized read of the other lists it found something on (see
   * {@link ScreenNameResult.fuzzySources}).
   * Defaults to `true` for the user-facing `sanctions_screen_name` tool (an empty
   * strict result there is unhelpful). The internal cross-reference screens in
   * `sanctions_get_entity` / `sanctions_trace_ownership` set this `false`: a
   * generic legal name ("… Trading Company LLC") that isn't on a list would
   * otherwise fuzzy-match dozens of unrelated designations on a single common
   * token ("company"), presenting a clean entity — or every ownership node — as
   * heavily flagged. There, no strict hit is the correct, honest answer.
   */
  autoFallback?: boolean;
  entityType: EntityType | 'any';
  /** Read corroborating designation details for the returned page. Defaults to false. */
  includeDetails?: boolean;
  limit: number;
  matchMode: MatchMode;
  /** Jaro-Winkler floor for fuzzy hits; defaults to config `fuzzyMinScore`. */
  minScore?: number;
  /** Zero-based index of the first hit to return; defaults to 0. */
  offset?: number;
  query: string;
  sources: SourceCode[];
}

/** Result of a screening pass — hits plus how matching ran. */
export interface ScreenNameResult {
  /** True when a strict pass returned nothing on every selected list and fuzzy was attempted. */
  fuzzyFallbackTriggered: boolean;
  /**
   * The selected lists the fuzzy pass or the romanized read searched, in
   * {@link SOURCE_CODES} order; absent when neither ran. Every selected list in
   * fuzzy mode or after a strict pass that found nothing; otherwise the lists
   * strict found nothing on, plus the UK and UN lists for a query holding a
   * letter outside the Latin script, whose candidates are kept only when they
   * give every distinctive query word a word of their own — and, for a query with a romanization,
   * every other list strict found something on, whose names are kept only when
   * one of their forms holds a whole romanized word for each native word.
   */
  fuzzySources?: SourceCode[];
  hits: ScreeningHit[];
  /**
   * `fuzzy` when a full fuzzy pass searched every selected list, else `strict`
   * (possibly completed).
   */
  modeUsed: MatchMode;
  /** Folded query the server matched on. */
  normalizedQuery: string;
  /**
   * True when a fuzzy pass ran and a list's candidate budget left a block out,
   * so names sharing only a common query word were not all scored.
   */
  poolBounded: boolean;
  /** Matching designations before `limit`/`offset` — read with `totalAvailableBasis`. */
  totalAvailable: number;
  /**
   * `exact` when no fuzzy pass ran (strict alone, or with the unbounded romanized
   * read), `lower_bound` whenever one did.
   */
  totalAvailableBasis: CountBasis;
}

/** Options for {@link ScreeningService.resolveEntity}. */
export interface ResolveEntityOptions {
  /**
   * Upper-case legal jurisdiction: a country (`US`), which also matches every
   * subdivision under it (`US-DE`, `US-CA`), or a subdivision, matched exactly.
   */
  jurisdiction?: string;
  limit: number;
  matchMode: MatchMode;
  minScore?: number;
  /** Zero-based index of the first candidate to return; defaults to 0. */
  offset?: number;
  query: string;
  /** `issued` matches ISSUED, `lapsed` exactly LAPSED; `any` applies no status predicate. */
  status: 'any' | 'issued' | 'lapsed';
}

/** Result of an LEI resolution pass. */
export interface ResolveEntityResult {
  /**
   * False on a mirror whose GLEIF name index was never built: only legal names
   * took part in retrieval, and a name published only as an other or
   * transliterated name could not be found.
   */
  alternateNamesIndexed: boolean;
  /** Strict candidates excluded by an active registration-status filter. */
  excludedStrict?: {
    count: number;
    countBasis: CountBasis;
    /** An entry without a status counts LEIs with no published registration status. */
    statuses: { status?: string; count: number }[];
  };
  fuzzyFallbackTriggered: boolean;
  matches: LeiMatch[];
  modeUsed: MatchMode;
  normalizedQuery: string;
  /**
   * True when a fuzzy pass ran and its candidate bound left names out — the
   * budget on the name index; on the legal-name path, the per-prefix row limit
   * or the scan cap that left a query word's prefix unsearched.
   */
  poolBounded: boolean;
  /**
   * True when the strict scan read as many name rows as its bound allows, so
   * strong matches past the bound were never read.
   */
  strictScanBounded: boolean;
  /** Matching LEIs before `limit`/`offset` — read with `totalAvailableBasis`. */
  totalAvailable: number;
  /** `lower_bound` when a fuzzy pass ran or the strict scan hit its bound, else `exact`. */
  totalAvailableBasis: CountBasis;
}

/**
 * Where an entry ID resolved: to one designation, to several (a reference number
 * or UN reference number more than one designation carries — `key` names which),
 * or to none.
 */
export type DesignationLookup =
  | { designation: NormalizedDesignation; kind: 'found' }
  | { key: 'referenceNumber' | 'unReferenceNumber'; kind: 'ambiguous'; sourceEntryIds: string[] }
  | { kind: 'not_found' };

/** Options for {@link ScreeningService.screenIdentifier}. */
export interface ScreenIdentifierOptions {
  sources: SourceCode[];
  /**
   * The category to probe, or `any`. `other` reaches the non-document labels
   * alone — the entity cross-reference's LEI and registration-number lookups.
   */
  type: IdentifierCategory | 'any';
  value: string;
}

/** One designation that publishes an identifier matching the lookup. */
export interface IdentifierHit {
  entityType: EntityType;
  /** Every stored identifier of this designation that matched, as published. */
  matchedIdentifiers: IdentifierRecord[];
  primaryName: string;
  program?: string;
  /** The list whose record every other field describes. */
  source: SourceCode;
  sourceEntryId: string;
  /** Every selected list the hit's party is on — see {@link ScreeningHit.sources}. */
  sources: SourceCode[];
}

/** Options for {@link ScreeningService.listDesignations}. */
export interface ListDesignationsOptions {
  /** Require at least one published identifier in this category. */
  identifierType?: IdentifierType;
  limit: number;
  /** Zero-based index of the first designation to return; defaults to 0. */
  offset?: number;
  /** Trimmed, case-insensitive exact match on one per-source program element. */
  program?: string;
  sources: SourceCode[];
}

/** Result of a paged designation listing. */
export interface ListDesignationsResult {
  designations: ListedDesignation[];
  /** Total matching designations across all pages (OFAC copies collapsed). */
  totalAvailable: number;
}

/** Internal row shape from the `name` join used during matching. */
interface NameJoinRow {
  designation_date: string | null;
  designation_id: string;
  entity_type: string;
  name: string;
  name_type: string;
  normalized: string;
  primary_name: string;
  program: string | null;
  reference_number: string | null;
  source: string;
  source_entry_id: string;
  un_reference_number: string | null;
}

/** The columns a {@link NameJoinRow} read selects, from the `n` (name) and `d` (designation) aliases. */
const NAME_JOIN_COLUMNS = `n.designation_id, n.name, n.normalized, n.name_type,
       d.source, d.source_entry_id, d.entity_type, d.primary_name,
       d.program, d.designation_date, d.reference_number, d.un_reference_number`;

/** Internal row shape from the `designation_identifier` join used by the identifier lookup. */
interface IdentifierJoinRow {
  country: string | null;
  designation_id: string;
  entity_type: string;
  primary_name: string;
  program: string | null;
  source: string;
  source_entry_id: string;
  type: string;
  value: string;
}

/** Raw row from the `lei_relationship` table. */
interface RelRow {
  child_lei: string;
  parent_lei: string;
  relationship_period: string | null;
  relationship_status: string | null;
  relationship_type: string;
}

/** An LEI candidate row read by the pre-index resolution path, straight off `lei_entity`. */
interface LeiCandidateRow {
  jurisdiction: string | null;
  legal_name: string;
  lei: string;
  normalized_name: string;
  other_names: string;
  status: string | null;
}

/** One `lei_name` row joined to its entity, as the indexed resolution path reads it. */
interface LeiNameRow {
  jurisdiction: string | null;
  legal_name: string;
  lei: string;
  name: string;
  name_type: string;
  normalized: string;
  rowid: number;
  status: string | null;
}

/**
 * Minimum folded-length ratio (shorter / longer) for a candidate to be admitted on
 * WHOLE-STRING Jaro-Winkler similarity alone — see {@link ScreeningService.admitFuzzy}.
 * Jaro-Winkler's shared-prefix boost inflates a short string that is a bare
 * (near-)prefix of a much longer one, so whole-string similarity is trustworthy on
 * its own only when the two strings are of comparable length. Grounded in the live
 * mirror: prefix-inflation false positives sit at ratio ≤ 0.375, genuine spacing/
 * concatenation variants (the recall the whole-string arm exists for) at ≥ 0.83 —
 * 0.5 sits in that gap with wide margin on both sides. A structural property of the
 * metric, not a per-deployment tuning surface, so it is a documented constant rather
 * than a config knob.
 */
const WHOLE_STRING_MIN_LENGTH_RATIO = 0.5;

/**
 * The most name rows the strict LEI scan reads, and the most the exact-name
 * lookup reads. One common word matches far more GLEIF names than a request can
 * read (`limited` alone is in 409,879 of 4.0M), so the scan stops here and its
 * count is a floor. On a mirror whose scripts built `lei_name_normalized_idx`,
 * exact names are read first, through that index (see
 * {@link ScreeningService.runLeiStrict}), so the bound drops no exact name; on
 * one without it, the bound can drop exact names as well as strong ones. The
 * strict designation scan has no bound: the most common sanctions token, `al`,
 * is in 6,940 of 102,467 alias rows.
 */
export const LEI_STRICT_SCAN_BOUND = 2000;

/**
 * Rows each `LIKE` lookup of the legal-name LEI fuzzy pass pools, in whatever
 * order the scan reads them — that pre-index path's bound. A lookup that reaches
 * it may have left names out.
 */
const LEGACY_LEI_FUZZY_ROWS_PER_PREFIX = 200;

/**
 * The most `LIKE` lookups one legal-name LEI fuzzy pass runs: the query's
 * distinct distinctive-word prefixes in the order their words appear, up to
 * this many. A prefix in fewer than {@link LEGACY_LEI_FUZZY_ROWS_PER_PREFIX}
 * names reads all ~3.4M rows of `lei_entity` before its limit can stop it —
 * 1.2–1.7 s each on the 2026-10-03 GLEIF mirror, on the request thread — so an
 * unbounded pass grew with the word count (64 unmatched words: 110 s). Three
 * keeps every query of up to three such prefixes, the shape of 73% of ISSUED
 * legal names, pooling as before. Query order rather than longest words first:
 * a legal name opens with the words that identify it, and a longer word's
 * prefix is no rarer — on 318 one-transposition typos of ISSUED legal names
 * past the cap, the first three prefixes pool the target for 80, the three of
 * the longest words for 50, and all of them for 95.
 */
export const LEGACY_LEI_FUZZY_PREFIX_SCANS = 3;

/**
 * Designation rows read per keyset slice by the index rebuilds
 * ({@link ScreeningService.rebuildSearchIndexes}, the identifier rebuild on open) and
 * {@link ScreeningService.staleDesignationIds}. Bounds the rows (and, for the
 * rebuilds, their JSON payloads) resident at once — the whole corpus was
 * previously materialized.
 */
const DESIGNATION_READ_SLICE = 2000;

/** A bounded strict LEI scan: its ordered results plus whether the bound bound. */
interface BoundedScan<T> {
  /** True when a read hit {@link LEI_STRICT_SCAN_BOUND}, making `results` an incomplete set. */
  capped: boolean;
  results: T[];
}

/** A fuzzy pass: its ranked hits plus whether the candidate bound cut its pool. */
interface FuzzyPass<T> {
  hits: T[];
  /**
   * True when the pool's bound left candidates out, so names blocking matched
   * were never scored (see `CandidatePool.bounded`).
   */
  poolBounded: boolean;
}

/**
 * The screening service. Holds both mirrors and the matching engine. Initialized
 * once in `setup()`; tools access it via {@link getScreeningService}.
 */
export class ScreeningService {
  private readonly designationMirror: Mirror;
  private readonly leiMirror: Mirror;
  private designationAuxReady = false;
  private leiAuxReady = false;
  /**
   * The reporting-exception row count, keyed by the GLEIF sync state it was taken
   * under. The table holds millions of rows and SQLite keeps no row count, so a
   * `COUNT(*)` scans all of it — seconds cold — and `sanctions_list_sources` would
   * pay that per call. The rows change only as a load or refresh applies, and each
   * of those commits a new `completedAt` and checkpoint, so the key moves with them.
   */
  private exceptionCountByState: { count: number; state: string } | undefined;

  constructor(private readonly config: ServerConfig) {
    // The two mirrors use SEPARATE database files. `mirror_sync_state` is a
    // single-row table per database, so sharing one file would make the
    // sanctions and GLEIF readiness/sync-state clobber each other — and their
    // lifecycles are independent (sanctions re-harvests in full; GLEIF inits +
    // applies deltas, and is far larger). The GLEIF file is a sibling of the
    // configured sanctions path.
    this.designationMirror = defineMirror({
      name: 'sanctions-designations',
      store: sqliteMirrorStore({ path: config.mirrorPath, ...designationStoreSpec }),
      // The harvest streams, so a source's trailing columns (OFAC publishes its
      // programme block after every party) arrive after those rows are written —
      // the sync patches them through the service rather than re-stating rows.
      sync: createSanctionsSync({
        applyDeferredFields: (source, fields, kept) =>
          this.applyDeferredFields(source, fields, kept),
        replaceRelationships: (source, relationships) =>
          this.replaceDesignationRelationships(source, relationships),
        storedDeferredFields: (ids) => this.storedDeferredFields(ids),
        staleDesignationIds: (source, kept) => this.staleDesignationIds(source, kept),
        // The run's last write before its final state: indexes and per-list outcomes, in one transaction.
        onHarvestEnd: (outcomes) => this.rebuildSearchIndexes(outcomes),
        onSourceFailed: (failure) => {
          logger.error(
            'Sanctions harvest — source failed; nothing was removed for it, and the run continues with the next source.',
            requestContextService.createRequestContext({
              operation: 'mirror.sync.source',
              additionalContext: { ...failure },
            }),
          );
        },
        onSourceReport: (report) => {
          const context = requestContextService.createRequestContext({
            operation: 'mirror.sync.source',
            additionalContext: {
              source: report.source,
              accepted: report.accepted,
              publishedAt: report.publishedAt,
              pruned: report.pruned,
              withheld: report.withheld,
              rejectedMissingIdentifier: report.rejected.missingIdentifier,
              rejectedUnusableName: report.rejected.unusableName,
            },
          });
          if (report.withheld > 0) {
            logger.warning(
              'Sanctions harvest — source complete; removal withheld: its document dropped more than half of the stored list. Check the source URL and the document, or rebuild the sanctions mirror if the delisting is real.',
              context,
            );
          } else {
            logger.info('Sanctions harvest — source complete', context);
          }
        },
      }),
    });

    this.leiMirror = defineMirror({
      name: 'gleif-entities',
      store: sqliteMirrorStore({ path: gleifPath(config.mirrorPath), ...leiStoreSpec }),
      // GLEIF ingest is driven directly through the ingest methods (golden-copy
      // load + checkpointed delta refresh, `gleif-sync.ts`), so the mirror's own
      // sync yields no pages.
      sync: emptySync,
    });
  }

  /**
   * Open the designation mirror's raw handle, ensuring the auxiliary `name` and
   * identifier indexes exist first. This service owns that DDL rather than the
   * store's `migrations` (see `schema.ts`), so it is applied here — idempotently —
   * on first use.
   *
   * The first open also rebuilds the identifier index from the stored payloads,
   * which hold every identifier, when the index was not built from the data now
   * stored: a release before the index existed (0.2.0) writes designations and
   * the name index but never touches the identifier index, so a mirror it wrote —
   * or synced after a rollback — would otherwise answer identifier lookups from
   * missing or stale rows, and for a screening aid an empty answer reads as a
   * clearance. The index carries its classification version and the run it was
   * built for ({@link syncStamp}). During a sync, an index on the current
   * classification version serves until the rebuild the run ends with, which
   * stamps both indexes before the run's final state commits: a first open after
   * a finished run finds them built for it, and one whose stamp names another run
   * follows a failed rebuild, a rollback, or an earlier release.
   *
   * The name index follows the same rule, under its own stamp, which only this
   * release and later ones write. An earlier release reads `name_fts` alone and
   * writes names without the suffix terms fuzzy blocking reads, so a mirror it
   * wrote, or wrote to after a rollback, carries no stamp or a stale one, and the
   * first open rebuilds the whole name index and its FTS indexes from the stored
   * designations, in one transaction with creating any part of it that is
   * missing, before any screen reads it.
   */
  private async designationHandle(): Promise<SqliteHandle> {
    const raw = await this.designationMirror.raw();
    if (!this.designationAuxReady) {
      const state = await this.designationMirror.store.readState();
      const stamp = syncStamp(state);
      const namesRebuilt = raw.transaction(() => {
        ensureDesignationAuxSchema(raw);
        const built = nameIndexStamp(raw);
        if (
          built?.startsWith(NAME_STAMP_VERSION) &&
          (builtFor(built, NAME_STAMP_VERSION, state) || state.status === 'in_progress')
        ) {
          return false;
        }
        rebuildNameIndex(raw, stamp);
        return true;
      });
      if (namesRebuilt) {
        logger.info(
          'Sanctions mirror — name index rebuilt from the stored designations',
          requestContextService.createRequestContext({ operation: 'mirror.nameIndexRebuild' }),
        );
      }
      const builtIdentifiers = identifierStamp(raw);
      const stale =
        !builtIdentifiers?.startsWith(IDENTIFIER_STAMP_VERSION) ||
        (state.status !== 'in_progress' &&
          !builtFor(builtIdentifiers, IDENTIFIER_STAMP_VERSION, state));
      if (stale || identifierIndexUnbuilt(raw)) {
        raw.transaction(() => rebuildIdentifierIndex(raw, stamp));
        logger.info(
          'Sanctions mirror — identifier index rebuilt from the stored designations',
          requestContextService.createRequestContext({ operation: 'mirror.identifierBackfill' }),
        );
      }
      this.designationAuxReady = true;
    }
    return raw;
  }

  /**
   * Open the GLEIF mirror's raw handle, ensuring the auxiliary tables exist first.
   *
   * A mirror that holds no entity yet has its name index complete by definition,
   * and every write from here on keeps it so, so the first open records that
   * build. A mirror an earlier release populated gains the tables empty and no
   * record: its index is built by the next golden-copy load (`mirror:init`).
   */
  private async leiHandle(): Promise<SqliteHandle> {
    const raw = await this.leiMirror.raw();
    if (!this.leiAuxReady) {
      ensureLeiAuxSchema(raw);
      const empty = !raw.prepare(`SELECT 1 FROM ${leiStoreSpec.table} LIMIT 1`).get();
      if (empty && leiNameStamp(raw) === undefined) {
        const stamp = leiStateStamp(await this.leiMirror.store.readState());
        writeLeiNameStamp(raw, stamp);
        writeLeiSignatureStamp(raw, stamp);
      }
      this.leiAuxReady = true;
    }
    return raw;
  }

  /** The sanctions designation mirror (for sync lifecycle scripts). */
  get designations(): Mirror {
    return this.designationMirror;
  }

  /** The GLEIF entity mirror (for sync lifecycle scripts). */
  get leiEntities(): Mirror {
    return this.leiMirror;
  }

  /**
   * Run the sanctions sync. The run ends by rebuilding the name and identifier
   * indexes from what it left in `designation` and recording how each list's
   * harvest ended ({@link rebuildSearchIndexes}), under its lease and before its
   * final state commits — whether every list harvested, some failed, or the
   * caller stopped it. A run that fails part way (a source that could not be
   * read, a caller abort) has still committed the pages before the failure and,
   * past a failed source, every source after it; the indexes must follow those
   * rows, not the ones they replaced. A list the run never finished — the one a
   * caller abort interrupted, and every one after it — keeps what it had. A run
   * whose lease was taken over records nothing. The one entry point for
   * `mirror:init`, `mirror:refresh`, and the HTTP refresh cron.
   *
   * @throws The sync's failure (one error naming every source that failed, or the
   *   caller's abort), or the rebuild's own failure, which replaces it.
   */
  syncSanctions(mode: SyncMode, signal: AbortSignal): Promise<SyncResult> {
    return this.designationMirror.runSync({ mode, signal });
  }

  /** True once the sanctions mirror has ever completed a full sync. */
  sanctionsReady(): Promise<boolean> {
    return this.designationMirror.ready();
  }

  /** True once the GLEIF mirror has ever completed a full sync. */
  leiReady(): Promise<boolean> {
    return this.leiMirror.ready();
  }

  // ─── Ingest write path ───────────────────────────────────────────────────

  /**
   * Apply a batch of normalized designations. Writes the primary `designation`
   * rows via the mirror store, then refreshes the per-alias `name` index and the
   * identifier index for exactly those designations — all in one transaction.
   * Idempotent per id.
   */
  async ingestDesignations(designations: NormalizedDesignation[]): Promise<void> {
    if (designations.length === 0) return;
    const handle = await this.designationHandle();

    handle.transaction(() => {
      const upsert = handle.prepare(
        `INSERT INTO designation
           (id, source, source_entry_id, entity_type, primary_name, normalized_name,
            program, legal_basis, designation_date, reference_number, un_reference_number,
            payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source=excluded.source, source_entry_id=excluded.source_entry_id,
           entity_type=excluded.entity_type, primary_name=excluded.primary_name,
           normalized_name=excluded.normalized_name, program=excluded.program,
           legal_basis=excluded.legal_basis, designation_date=excluded.designation_date,
           reference_number=excluded.reference_number,
           un_reference_number=excluded.un_reference_number, payload=excluded.payload`,
      );
      const deleteNames = handle.prepare(`DELETE FROM ${NAME_TABLE} WHERE designation_id = ?`);
      const insertName = prepareNameInsert(handle);
      const deleteIdentifiers = handle.prepare(
        `DELETE FROM ${IDENTIFIER_TABLE} WHERE designation_id = ?`,
      );
      const insertIdentifier = prepareIdentifierInsert(handle);

      for (const d of designations) {
        upsert.run(
          d.id,
          d.source,
          d.sourceEntryId,
          d.entityType,
          d.primaryName,
          fold(d.primaryName),
          d.program ?? null,
          d.legalBasis ?? null,
          d.designationDate ?? null,
          d.referenceNumber ?? null,
          d.unReferenceNumber ?? null,
          JSON.stringify(d.payload),
        );

        deleteNames.run(d.id);
        writeNames(insertName, d.id, d.primaryName, d.payload.aliases);
        deleteIdentifiers.run(d.id);
        writeIdentifiers(insertIdentifier, d.id, d.payload.identifiers);
      }
    });
  }

  /**
   * Apply the columns a source could only publish after the records they belong
   * to — the OFAC programme, designation date, and legal basis, which
   * `SDN_ADVANCED.XML` carries in a `<SanctionsEntries>` block after every
   * `<DistinctParty>`. The streaming harvest writes those parties first and hands
   * the fields here once the source drains, keyed by `source_entry_id`, with the
   * designation ids it kept (`{source}:{source_entry_id}`).
   *
   * Every kept party gets its programme entry, or none of the columns when the
   * document published none for it — its rows carried the previously stored
   * values while the harvest ran ({@link storedDeferredFields}). An UPDATE of kept
   * rows only: an entry with no kept party points at a party the document never
   * published, and inventing a row for it would put an entity with no identity
   * into the searchable corpus.
   */
  async applyDeferredFields(
    source: SourceCode,
    fields: DeferredDesignationFields,
    kept: ReadonlySet<string>,
  ): Promise<void> {
    const handle = await this.designationHandle();
    const prefix = `${source}:`;
    handle.transaction(() => {
      const update = handle.prepare(
        `UPDATE designation SET program = ?, legal_basis = ?, designation_date = ? WHERE id = ?`,
      );
      for (const id of kept) {
        const value = fields.get(id.slice(prefix.length));
        update.run(
          value?.program ?? null,
          value?.legalBasis ?? null,
          value?.designationDate ?? null,
          id,
        );
      }
    });
  }

  /**
   * The programme fields stored for the given designation ids, keyed by id — what
   * a page of a deferring source carries until its own programme block arrives,
   * so a harvest that fails first leaves them as they were. Bounded by the page.
   */
  async storedDeferredFields(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, DeferredColumns>> {
    const handle = await this.designationHandle();
    const rows = handle
      .prepare<{
        designation_date: string | null;
        id: string;
        legal_basis: string | null;
        program: string | null;
      }>(
        `SELECT id, program, legal_basis, designation_date FROM designation
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids));
    return new Map(
      rows.map((row) => [
        row.id,
        {
          ...(row.program ? { program: row.program } : {}),
          ...(row.legal_basis ? { legalBasis: row.legal_basis } : {}),
          ...(row.designation_date ? { designationDate: row.designation_date } : {}),
        },
      ]),
    );
  }

  /**
   * The ids of `source`'s stored designations absent from `kept` — the rows its
   * latest complete document no longer published, which the sanctions sync
   * removes. Walks the source's rows in keyset slices so only the stale ids are
   * retained; `kept` is the one full-size set, held by the caller.
   */
  async staleDesignationIds(source: SourceCode, kept: ReadonlySet<string>): Promise<string[]> {
    const handle = await this.designationHandle();
    const slice = handle.prepare<{ id: string }>(
      `SELECT id FROM designation WHERE source = ? AND id > ? ORDER BY id LIMIT ${DESIGNATION_READ_SLICE}`,
    );
    const stale: string[] = [];
    let cursor = '';
    for (;;) {
      const rows = slice.all(source, cursor);
      if (rows.length === 0) return stale;
      for (const { id } of rows) if (!kept.has(id)) stale.push(id);
      cursor = rows[rows.length - 1]?.id ?? cursor;
    }
  }

  /**
   * Rebuild the per-alias `name` index and the identifier index from the current
   * `designation` table. The MirrorService `sync` path only writes the primary
   * `designation` rows, so every sanctions run ends with this, at the tail of its
   * sync generator, to regenerate both — including the Double-Metaphone phonetic
   * keys and the per-category identifier keys that can't be computed in SQL.
   * Idempotent: clears and repopulates both tables, which is also what drops the
   * names and identifiers of a designation the sync removed.
   *
   * The designation table is walked in keyset slices ordered by `id` rather than
   * materialized: `SELECT … .all()` over the whole corpus, plus a `JSON.parse`
   * per row, is a second unbounded buffer in the same phase as the harvest, and
   * it scales with the corpus. The walk still runs inside ONE transaction — a
   * half-rebuilt index would silently narrow every screen — and nothing writes
   * `designation` during it, so the keyset cursor sees a stable table.
   *
   * `outcomes` — each list's result in the run ending — land in `source_harvest`
   * in the same transaction, under the run's `startedAt`: a crash before it
   * commits leaves no list marked harvested whose rows the index does not serve
   * yet. Within a run this commits while the run still reads `in_progress`, so
   * `sanctionsReady`, `sanctionsAsOf`, and the run's `complete` or `error` move
   * only once the indexes serve it.
   */
  async rebuildSearchIndexes(outcomes: readonly HarvestOutcome[] = []): Promise<void> {
    const handle = await this.designationHandle();
    const state = await this.designationMirror.store.readState();
    const stamp = syncStamp(state);
    handle.transaction(() => {
      /**
       * A full projection is cheaper as one FTS build than individual deletion
       * and insertion postings. Restore triggers before publishing the replacement;
       * concurrent readers keep the old index until this transaction commits.
       */
      handle.exec(
        `DROP TRIGGER ${NAME_TABLE}_supplement_ai; DROP TRIGGER ${NAME_TABLE}_supplement_ad;`,
      );
      handle.exec(`DELETE FROM ${NAME_TABLE}; DELETE FROM ${IDENTIFIER_TABLE};`);
      const insertName = prepareNameInsert(handle);
      const insertIdentifier = prepareIdentifierInsert(handle);
      walkDesignations(handle, (row, payload) => {
        writeNames(insertName, row.id, row.primary_name, payload.aliases);
        writeIdentifiers(insertIdentifier, row.id, payload.identifiers);
      });
      handle.exec(
        `INSERT INTO ${NAME_SUPPLEMENT_FTS_TABLE}(${NAME_SUPPLEMENT_FTS_TABLE}) VALUES ('rebuild');`,
      );
      ensureDesignationAuxSchema(handle);
      writeIdentifierStamp(handle, stamp);
      writeNameIndexStamp(handle, stamp);
      writeHarvestOutcomes(handle, outcomes, state.startedAt);
    });
  }

  /**
   * Apply a batch of GLEIF Level 1 entity records, upserting by LEI in batch
   * order and replacing each entity's `lei_name` rows in the same transaction, so
   * no reader sees an entity without its names or with another version's. Every
   * Level 1 write — golden copy, delta, or fixture — goes through here, so the
   * name index follows every one of them. Level 1 files publish no deletion
   * marker, so there is no removal path.
   */
  async ingestLeiEntities(entities: NormalizedLeiEntity[]): Promise<void> {
    if (entities.length === 0) return;
    const handle = await this.leiHandle();
    handle.transaction(() => {
      const upsert = handle.prepare(
        `INSERT INTO ${leiStoreSpec.table}
           (lei, legal_name, normalized_name, other_names, jurisdiction, status, legal_address,
            headquarters_address, registration_authority_id, registration_authority_entity_id,
            last_update, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(lei) DO UPDATE SET
           legal_name=excluded.legal_name, normalized_name=excluded.normalized_name,
           other_names=excluded.other_names, jurisdiction=excluded.jurisdiction,
           status=excluded.status, legal_address=excluded.legal_address,
           headquarters_address=excluded.headquarters_address,
           registration_authority_id=excluded.registration_authority_id,
           registration_authority_entity_id=excluded.registration_authority_entity_id,
           last_update=excluded.last_update, payload=excluded.payload`,
      );
      const deleteNames = handle.prepare(`DELETE FROM ${LEI_NAME_TABLE} WHERE lei = ?`);
      const insertName = handle.prepare(
        `INSERT INTO ${LEI_NAME_TABLE}
           (lei, name, normalized, name_type, suffix_terms, jurisdiction_terms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertSignature = handle.prepare(
        `INSERT INTO ${LEI_SIGNATURE_TABLE}(rowid, signatures, jurisdiction_terms) VALUES (?, ?, ?)`,
      );
      for (const e of entities) {
        upsert.run(
          e.lei,
          e.legalName,
          fold(e.legalName),
          JSON.stringify(e.otherNames),
          e.jurisdiction ?? null,
          e.status ?? null,
          e.legalAddress ?? null,
          e.headquartersAddress ?? null,
          e.registrationAuthorityId ?? null,
          e.registrationAuthorityEntityId ?? null,
          e.lastUpdate ?? null,
          JSON.stringify(e),
        );
        deleteNames.run(e.lei);
        writeLeiNames(insertName, e, insertSignature);
      }
    });
  }

  /**
   * Apply a batch of GLEIF Level 2 records in document order, each on its own
   * (child, parent, type) key: a record GLEIF marked deleted removes its row, any
   * other replaces it. A child's rows the batch does not name are left alone —
   * a delta publishes only what changed, and a golden copy streams one child's
   * relationships across batches. A key named twice ends in its last record's
   * state. Deleting a row that is not stored is a no-op, so a re-applied delta
   * converges.
   */
  async ingestLeiRelationships(relationships: readonly LeiRelationshipChange[]): Promise<void> {
    if (relationships.length === 0) return;
    const handle = await this.leiHandle();

    handle.transaction(() => {
      const remove = handle.prepare(
        `DELETE FROM ${LEI_RELATIONSHIP_TABLE}
         WHERE child_lei = ? AND parent_lei = ? AND relationship_type = ?`,
      );
      const upsert = handle.prepare(
        `INSERT OR REPLACE INTO ${LEI_RELATIONSHIP_TABLE}
           (child_lei, parent_lei, relationship_type, relationship_status, relationship_period)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const r of relationships) {
        if (r.deleted) {
          remove.run(r.childLei, r.parentLei, r.relationshipType);
          continue;
        }
        upsert.run(
          r.childLei,
          r.parentLei,
          r.relationshipType,
          r.relationshipStatus ?? null,
          r.relationshipPeriod ?? null,
        );
      }
    });
  }

  /** Wipe every GLEIF Level 2 relationship — the single clear before a golden-copy load. */
  async clearLeiRelationships(): Promise<void> {
    const handle = await this.leiHandle();
    handle.exec(`DELETE FROM ${LEI_RELATIONSHIP_TABLE}`);
  }

  /**
   * Apply a batch of reporting-exception records in document order, each on its
   * (LEI, category) key: a record GLEIF marked deleted removes its row, any other
   * replaces it — the same per-record rule as {@link ingestLeiRelationships}.
   */
  async ingestReportingExceptions(exceptions: readonly ReportingExceptionChange[]): Promise<void> {
    if (exceptions.length === 0) return;
    const handle = await this.leiHandle();
    handle.transaction(() => {
      const remove = handle.prepare(
        `DELETE FROM ${LEI_EXCEPTION_TABLE} WHERE lei = ? AND category = ?`,
      );
      const upsert = handle.prepare(
        `INSERT OR REPLACE INTO ${LEI_EXCEPTION_TABLE} (lei, category, reasons) VALUES (?, ?, ?)`,
      );
      for (const e of exceptions) {
        if (e.deleted) remove.run(e.lei, e.category);
        else upsert.run(e.lei, e.category, JSON.stringify(e.reasons));
      }
    });
  }

  /** Wipe every reporting exception — the single clear before a golden-copy load. */
  async clearReportingExceptions(): Promise<void> {
    const handle = await this.leiHandle();
    handle.exec(`DELETE FROM ${LEI_EXCEPTION_TABLE}`);
  }

  /**
   * The reporting exceptions stored for each of `leis`, category-ordered; an LEI
   * with none is absent from the map. One query per call. Whether the dataset is
   * loaded at all is {@link reportingExceptionsLoaded}'s question, not this one's.
   */
  async getReportingExceptions(
    leis: readonly string[],
  ): Promise<Map<string, Omit<NormalizedReportingException, 'lei'>[]>> {
    const byLei = new Map<string, Omit<NormalizedReportingException, 'lei'>[]>();
    if (leis.length === 0) return byLei;
    const handle = await this.leiHandle();
    const rows = handle
      .prepare<{ category: string; lei: string; reasons: string }>(
        `SELECT lei, category, reasons FROM ${LEI_EXCEPTION_TABLE}
         WHERE lei IN (SELECT value FROM json_each(?))
         ORDER BY lei, category`,
      )
      .all(JSON.stringify(leis));
    for (const row of rows) {
      const entry = { category: row.category, reasons: JSON.parse(row.reasons) as string[] };
      const list = byLei.get(row.lei);
      if (list) list.push(entry);
      else byLei.set(row.lei, [entry]);
    }
    return byLei;
  }

  /** The GLEIF mirror's per-dataset checkpoint; empty when none is recorded. */
  async gleifCheckpoint(): Promise<GleifCheckpoint> {
    return parseGleifCheckpoint((await this.leiMirror.store.readState()).checkpoint);
  }

  /**
   * True once a reporting-exceptions load is recorded in the checkpoint. Never
   * inferred from the table: a mirror written before the dataset existed gains the
   * table empty, and an empty table read as "no exceptions" would claim an entity
   * reports its parents when nothing was ever loaded.
   */
  async reportingExceptionsLoaded(): Promise<boolean> {
    return (await this.gleifCheckpoint()).repex !== undefined;
  }

  /**
   * Mark the sanctions mirror's sync state complete (sets `completedAt`/`total`),
   * so the read path's `ready()` gate opens. The MirrorService `runSync` path
   * sets this automatically; the fixture-seed and lifecycle-rebuild paths call it
   * explicitly after a direct ingest.
   */
  async markSanctionsReady(total: number): Promise<void> {
    await this.designationMirror.store.writeState({
      status: 'complete',
      completedAt: new Date().toISOString(),
      total,
    });
  }

  /**
   * Mark the GLEIF mirror's sync state complete as of now — see
   * {@link markSanctionsReady} — recording `checkpoint` as its per-dataset
   * checkpoint, or keeping the stored one when none is given. The store writes
   * every non-durable field it is handed and clears the rest, so the checkpoint is
   * always passed explicitly here: a write that omitted it would erase it.
   * `namesIndexed` and `entityStatusLoaded` record that the caller just rewrote
   * every entity; without them each stamp is carried only when it matched before.
   */
  async markLeiReady(
    total: number,
    checkpoint?: GleifCheckpoint,
    options: { entityStatusLoaded?: true; namesIndexed?: true } = {},
  ): Promise<void> {
    const kept = checkpoint ?? (await this.gleifCheckpoint());
    // The name index stays built across this commit when it was built before it —
    // every write since went through ingestLeiEntities — or when the caller just
    // rewrote every entity (a golden-copy load). The stamp follows the state write:
    // a crash between the two reads as unbuilt, the safe direction. Entity status
    // and successors follow the same rule: every write since a recorded load went
    // through parseOneLei, which stores both.
    const indexed = options.namesIndexed === true || (await this.leiNamesIndexed());
    const statusLoaded =
      options.entityStatusLoaded === true || (await this.leiEntityStatusLoaded());
    const signaturesIndexed = leiSignaturesIndexed(await this.leiHandle());
    const completedAt = new Date().toISOString();
    await this.leiMirror.store.writeState({
      status: 'complete',
      completedAt,
      total,
      ...(Object.keys(kept).length > 0 ? { checkpoint: JSON.stringify(kept) } : {}),
    });
    if (indexed) {
      writeLeiNameStamp(await this.leiHandle(), completedAt);
      if (signaturesIndexed) writeLeiSignatureStamp(await this.leiHandle(), completedAt);
    }
    if (statusLoaded) writeLeiEntityStatusStamp(await this.leiHandle(), completedAt);
  }

  /**
   * True when the GLEIF name index is known complete: its stamp is the sync
   * state's current `completedAt`. Never inferred from the table — a mirror an
   * earlier release wrote gains it empty. An earlier release's write after a
   * rollback moves `completedAt` without re-stamping, so its entities, whose
   * names the index never saw, read as unindexed too.
   */
  async leiNamesIndexed(): Promise<boolean> {
    const stamp = leiNameStamp(await this.leiHandle());
    return stamp !== undefined && stamp === leiStateStamp(await this.leiMirror.store.readState());
  }

  /**
   * True when a completed golden-copy load (or the fixture seed) wrote entity
   * status and successors for every entity in that copy: the stamp it writes is
   * the sync state's current `completedAt`. Unlike the name index, never recorded
   * on a mirror's first open; an earlier release's write after a rollback moves
   * `completedAt` and clears it.
   */
  async leiEntityStatusLoaded(): Promise<boolean> {
    const stamp = leiEntityStatusStamp(await this.leiHandle());
    return stamp !== undefined && stamp === leiStateStamp(await this.leiMirror.store.readState());
  }

  /**
   * Build the exact-name index strict resolution reads first, in one pass over
   * `lei_name`; a no-op once built. Run by the mirror scripts and the fixture
   * seed — never on open or by a request, since on full GLEIF it reads every name.
   */
  async indexLeiExactNames(): Promise<void> {
    createLeiNameNormalizedIndex(await this.leiHandle());
  }

  /** Build typed GLEIF deletion signatures in bounded slices, out of band; commit the stamp atomically. */
  async indexLeiFuzzyNames(): Promise<void> {
    const handle = await this.leiHandle();
    const stamp = leiNameStamp(handle);
    if (stamp === undefined || !(await this.leiNamesIndexed()) || leiSignaturesIndexed(handle))
      return;
    handle.transaction(() => {
      handle.exec(`DELETE FROM ${LEI_SIGNATURE_TABLE}; DELETE FROM ${LEI_SIGNATURE_STAMP_TABLE};`);
      const read = handle.prepare<{
        rowid: number;
        normalized: string;
        jurisdiction_terms: string;
      }>(
        `SELECT rowid, normalized, jurisdiction_terms FROM ${LEI_NAME_TABLE} WHERE rowid > ? ORDER BY rowid LIMIT ${DESIGNATION_READ_SLICE}`,
      );
      const insert = handle.prepare(
        `INSERT INTO ${LEI_SIGNATURE_TABLE}(rowid, signatures, jurisdiction_terms) VALUES (?, ?, ?)`,
      );
      let cursor = 0;
      for (;;) {
        const rows = read.all(cursor);
        if (rows.length === 0) break;
        for (const row of rows) {
          insert.run(
            row.rowid,
            deletionSignatures(tokenize(row.normalized)).join(' '),
            row.jurisdiction_terms,
          );
          cursor = row.rowid;
        }
      }
      writeLeiSignatureStamp(handle, stamp);
    });
  }

  /** True when the exact-name index {@link indexLeiExactNames} builds exists. */
  async leiExactNamesIndexed(): Promise<boolean> {
    return hasLeiNameNormalizedIndex(await this.leiHandle());
  }

  /**
   * Record that a GLEIF golden-copy load has started: the checkpoint is cleared, so
   * a load that never finishes leaves nothing for a refresh to apply deltas onto.
   * `completedAt` and `total` are durable in the store, so the mirror stays ready —
   * and queryable — on its last completed load while this one runs.
   */
  async beginLeiLoad(): Promise<void> {
    await this.leiMirror.store.writeState({
      status: 'in_progress',
      startedAt: new Date().toISOString(),
    });
  }

  /**
   * Load a synthetic fixture into both mirrors, build the exact-name index as the
   * mirror scripts do, and mark them ready, reporting exceptions and entity status
   * recorded as loaded. For tests and a quick local smoke run — NOT the real corpus, which
   * loads via `mirror:init`.
   */
  async seedFixtures(fixtures: {
    designations: NormalizedDesignation[];
    leiEntities: NormalizedLeiEntity[];
    leiRelationships: NormalizedLeiRelationship[];
    reportingExceptions: NormalizedReportingException[];
  }): Promise<void> {
    await this.ingestDesignations(fixtures.designations);
    await this.ingestLeiEntities(fixtures.leiEntities);
    await this.ingestLeiRelationships(fixtures.leiRelationships);
    await this.ingestReportingExceptions(fixtures.reportingExceptions);
    await this.indexLeiExactNames();
    await this.indexLeiFuzzyNames();
    await this.markSanctionsReady(fixtures.designations.length);
    await this.markLeiReady(
      fixtures.leiEntities.length,
      { repex: new Date().toISOString() },
      { entityStatusLoaded: true },
    );
  }

  // ─── Matching engine: screen a name against the sanctions lists ────────────

  /**
   * Screen a name against the loaded sanctions lists. Strict mode runs exact
   * then all-tokens-present (FTS5), a legal form counting in any spelling of
   * the same form (`LEGAL_FORM_SPELLINGS`). A fuzzy pass adds Jaro-Winkler + phonetic
   * scoring against the per-alias index: over every selected list in fuzzy mode,
   * or in strict mode when strict found nothing on any of them, and otherwise
   * over just the lists strict found nothing on — and the UK and UN lists either
   * way for a query holding a letter outside the Latin script — keeping only the candidates
   * that give every distinctive query word a word of their own, by spelling or by
   * sound (see {@link ScreenNameResult.fuzzySources}). Beside them, a strict screen of a
   * query with a romanization reads every other list strict found something on for
   * the names holding a whole romanized word for each native word ({@link runRomanizedRead}).
   */
  async screenName(opts: ScreenNameOptions, ctx: Context): Promise<ScreenNameResult> {
    const normalizedQuery = fold(opts.query);
    const queryTokens = tokenize(normalizedQuery);
    const handle = await this.designationHandle();
    const offset = opts.offset ?? 0;

    const selected = selectedSources(opts.sources);
    const sourceFilter = this.sourceFilterClause(selected);
    // entityType is enum-constrained at the tool boundary; escape at the SQL sink
    // anyway so the service stays injection-safe for any future caller that
    // reaches it without re-validating (matches the jurisdiction handling below).
    const typeFilter =
      opts.entityType === 'any'
        ? ''
        : ` AND d.entity_type IN ('${this.escapeLiteral(opts.entityType)}', 'unknown')`;

    // Step 1+2: exact-normalized, then strict all-tokens-present (FTS5 AND), a
    // legal form matching any spelling of the same form.
    const strictHits = this.runStrict(handle, { normalizedQuery, sourceFilter, typeFilter });

    // The lists step 3 searches. Explicit fuzzy searches every selected list, and
    // so does strict when it found nothing on any of them. Otherwise strict is
    // completed list by list: one fuzzy pass over the lists no strict hit settles.
    // The pass pools each list on its own (see runFuzzy), so a list's candidates
    // never depend on which other lists were selected. The internal
    // cross-reference screens (autoFallback false) search none.
    //
    // A strict hit settles its list, except the UK and UN lists for a query
    // holding a letter of another script (see NATIVE_NAME_COMPLETED). The folded
    // query is the one strict read.
    const otherScript = hasOtherScriptLetter(normalizedQuery);
    const settled = new Set(
      strictHits
        .map((hit) => hit.source)
        .filter((code) => !(otherScript && NATIVE_NAME_COMPLETED.has(code))),
    );
    const fuzzySources =
      queryTokens.length === 0
        ? []
        : opts.matchMode === 'fuzzy'
          ? selected
          : opts.autoFallback === false
            ? []
            : selected.filter((code) => !settled.has(code));
    // A completion beside strict hits keeps only the candidates that give every
    // distinctive query word a word of their own, by spelling or by sound — the
    // fuzzy analogue of strict's all-tokens rule: the same name, spelled
    // differently, on a list strict missed.
    const completion = opts.matchMode === 'strict' && strictHits.length > 0;

    // The lists a strict hit settled still hold the records published only in
    // transliteration, which strict, reading the name in its own script, never
    // reaches. For a query with a romanization (a Russian-alphabet name), each such
    // list is also read for the names holding a whole word of it for each native
    // word it spells (see runRomanizedRead). A query with none, or whose
    // romanization folds to nothing, reads nothing.
    const [, romanized] = comparisonForms(opts.query);
    const romanizedTokens = tokenize(romanized ?? '');
    const romanizedSources =
      completion && otherScript && opts.autoFallback !== false && romanizedTokens.length > 0
        ? selected.filter((code) => settled.has(code))
        : [];

    // Step 3/3b: fuzzy (Jaro-Winkler) + phonetic over the candidate pool.
    const minScore = opts.minScore ?? this.config.fuzzyMinScore;
    const fuzzy =
      fuzzySources.length > 0
        ? this.runFuzzy(handle, {
            rawQuery: opts.query,
            queryTokens,
            sources: fuzzySources,
            typeFilter,
            minScore,
            fullCoverage: completion,
          })
        : undefined;
    const romanizedHits =
      romanizedSources.length > 0
        ? this.runRomanizedRead(handle, {
            rawQuery: opts.query,
            queryTokens,
            romanizedTokens,
            sources: romanizedSources,
            typeFilter,
            minScore,
            strictIds: new Set(strictHits.map((hit) => hit.designationId)),
          })
        : undefined;
    // The two passes search disjoint lists; their approximate hits rank as one set.
    const approximate = [...(fuzzy?.hits ?? []), ...(romanizedHits ?? [])].sort(
      (a, b) => compareFuzzyRank(a, b) || compareDesignationIdentity(a, b),
    );
    const searched = selected.filter(
      (code) => fuzzySources.includes(code) || romanizedSources.includes(code),
    );

    // Strict hits (deterministic, unscored) ahead of approximate ones, one per
    // designation, and one per OFAC entry. This is the whole ordered match set: it is
    // counted and paged as one, so every hit it holds is reachable by offset. Counting
    // and paging never read `sources`, so only the returned page's are completed.
    const ranked = groupOfacCopies(this.mergeHits(strictHits, approximate));
    ctx.log.debug(fuzzy ? 'Fuzzy screening complete' : 'Strict screening complete', {
      normalizedQuery,
      strictCount: strictHits.length,
      ...(fuzzy
        ? { fuzzyCount: fuzzy.hits.length, fuzzySources, poolBounded: fuzzy.poolBounded, minScore }
        : {}),
      ...(romanizedHits ? { romanizedCount: romanizedHits.length, romanizedSources } : {}),
    });
    const page = completeOfacSources(handle, ranked.slice(offset, offset + opts.limit), selected);
    return {
      hits: opts.includeDetails ? withScreeningDetails(handle, page) : page,
      modeUsed: fuzzy && !completion ? 'fuzzy' : 'strict',
      normalizedQuery,
      fuzzyFallbackTriggered: fuzzy !== undefined && opts.matchMode === 'strict' && !completion,
      ...(searched.length > 0 ? { fuzzySources: searched } : {}),
      poolBounded: fuzzy?.poolBounded ?? false,
      totalAvailable: ranked.length,
      // A strict pass, like the romanized read, reads every name its words reach, so
      // its count is the whole set. A fuzzy pass scores only the candidates blocking
      // pooled, so no count it adds to can be a corpus-wide total.
      totalAvailableBasis: fuzzy ? 'lower_bound' : 'exact',
    };
  }

  /**
   * The SQL predicate restricting a read to `lists`, or none when `lists` is every
   * list. `lists` holds each list once ({@link selectedSources}): a repeated list
   * would otherwise count toward "every list".
   */
  private sourceFilterClause(lists: readonly SourceCode[]): string {
    if (lists.length === SOURCE_CODES.length) return '';
    // Source codes are enum-constrained upstream; escape at the sink regardless
    // so the IN-list stays injection-safe independent of the caller.
    const list = lists.map((s) => `'${this.escapeLiteral(s)}'`).join(', ');
    return ` AND d.source IN (${list})`;
  }

  /**
   * Strict pass: every name holding every query token, exact (normalized
   * equality) or strong, and every name one of whose legal-form readings
   * ({@link legalFormReadings}) holds every token of one of the query's, strong —
   * a legal form present in any spelling of the same form. Unbounded — the most
   * common token on the lists reaches 6,940 of 102,467 alias rows — so the set it
   * returns is the whole strict set.
   */
  private runStrict(
    handle: SqliteHandle,
    args: {
      normalizedQuery: string;
      sourceFilter: string;
      typeFilter: string;
    },
  ): ScreeningHit[] {
    // Every query token, against `name_fts`, which holds fold tokens alone: the
    // suffix and phonetic terms live in the blocking index and never widen a strict hit.
    const match = buildFtsMatch(args.normalizedQuery);
    if (!match) return [];

    // FTS over the name index; join back to name + designation.
    const namesMatching = handle.prepare<NameJoinRow>(
      `SELECT ${NAME_JOIN_COLUMNS}
       FROM ${NAME_FTS_TABLE} f
       JOIN ${NAME_TABLE} n ON n.rowid = f.rowid
       JOIN designation d ON d.id = n.designation_id
       WHERE ${NAME_FTS_TABLE} MATCH ?${args.sourceFilter}${args.typeFilter}`,
    );

    // Classify each name the query's own tokens reach as exact (normalized
    // equality) or strong (all tokens present).
    const byDesignation = new Map<string, ScreeningHit>();
    for (const row of namesMatching.all(match)) {
      const isExact = row.normalized === args.normalizedQuery;
      const hit = this.rowToHit(row, isExact ? 'exact' : 'strong');
      const existing = byDesignation.get(row.designation_id);
      // Prefer the higher-confidence match type per designation.
      if (!existing || (isExact && existing.matchType !== 'exact')) {
        byDesignation.set(row.designation_id, hit);
      }
    }

    // Then the names a legal-form spelling alone keeps out. The query and each
    // name are read the same way: a public-company spelling of PLC reads as
    // `plc` in one reading and word by word in the other. The widened
    // expression reaches every spelling of each form in either query reading, a
    // multi-word one only as adjacent words; a name it reaches is kept only when
    // one of its readings holds every token of one query reading, so a word
    // inside a longer form (`company` in `joint stock company`) never stands in
    // for the form, and no reading borrows a token from the other. So
    // `Public Company Limited` meets a `PLC` query and a `Ltd` one, never
    // `PLC Ltd`, and the query `X Public Company Limited` meets `X PLC` and
    // `X Public Co Ltd` alike.
    // Designations the query's own tokens already reached keep that hit as is.
    const queryReadings = legalFormReadings(args.normalizedQuery);
    const widened = queryReadings
      .flatMap((reading) => buildLegalFormFtsMatch(reading) ?? [])
      .map((expression) => `(${expression})`)
      .join(' OR ');
    if (widened) {
      for (const row of namesMatching.all(widened)) {
        if (byDesignation.has(row.designation_id)) continue;
        const holdsQueryForms = legalFormReadings(row.normalized).some((reading) => {
          const nameForms = new Set(reading);
          return queryReadings.some((query) => query.every((token) => nameForms.has(token)));
        });
        if (holdsQueryForms) byDesignation.set(row.designation_id, this.rowToHit(row, 'strong'));
      }
    }
    // Exact hits first, then strong; designation identity breaks same-band ties.
    // Identity is the total order pagination needs — without it, tied hits fall back
    // to incidental row-arrival/Map-insertion order and pages could overlap or drop rows.
    return [...byDesignation.values()].sort(
      (a, b) => matchRank(b.matchType) - matchRank(a.matchType) || compareDesignationIdentity(a, b),
    );
  }

  /**
   * Fuzzy pass over the name index. Every distinct query-token prefix and every
   * query word's phonetic key is a blocking key: a prefix reaches the names with
   * a token, or an unsegmented-script suffix, that opens with it — the
   * Jaro-Winkler-near variants (Volkov/Volkow) — and a phonetic key reaches the
   * names with a word of that key — the transliteration-class variants
   * (Mohammed/Muhammad share MHMT) whose Jaro-Winkler is low. Each list in
   * `sources` is pooled on its own: a key's block on a list is the names the key
   * matches there under the request's type filter, and {@link poolCandidates}
   * pools each list's blocks under a budget of its own. A list's pool depends
   * only on the query, that list, and the type filter — never on table order,
   * and never on which other lists were selected, whose blocks would otherwise
   * share the budget and push a block that fits on its own list out of the
   * pool. A stoplisted word (`FUZZY_STOPLIST`) keys no block of its own; its
   * prefix only pairs with a block that did not fit. With `fullCoverage`, a
   * candidate must also give every distinct distinctive query word a name word
   * of its own, by spelling or by sound ({@link oneToOneCoverage}), and every
   * word by spelling when all are stoplisted.
   */
  private runFuzzy(
    handle: SqliteHandle,
    args: {
      rawQuery: string;
      fullCoverage: boolean;
      minScore: number;
      queryTokens: string[];
      sources: SourceCode[];
      typeFilter: string;
    },
  ): FuzzyPass<ScreeningHit> {
    const { distinctive, stoplisted } = splitOnStoplist(args.queryTokens);
    const blockingKeys = [
      ...blockingPrefixes(distinctive).map(prefixKey),
      ...doubleMetaphone(distinctive.join(' '))
        .split(' ')
        .filter(Boolean)
        .map((key) => `phonetic : "${key}"`),
    ];
    const partners = blockingPrefixes(stoplisted).map(prefixKey);
    const queryForms = comparisonForms(args.rawQuery);
    const supplementaryTokens = queryForms.flatMap(
      (form) => splitOnStoplist(tokenize(form)).distinctive,
    );
    const supplementKeys = [
      ...blockingPrefixes(supplementaryTokens).map(
        (prefix) => `comparison_normalized : "${prefix}"*`,
      ),
      ...doubleMetaphone(supplementaryTokens.join(' '))
        .split(' ')
        .filter(Boolean)
        .map((key) => `comparison_phonetic : "${key}"`),
      ...deletionSignatures(supplementaryTokens).map(signatureKey),
    ];
    // One read per key, or pair of keys, serves every list: the names it matches
    // on the selected lists, each joined to its designation — in that order, so
    // the read's cost follows the names that match, never the table — split by
    // list. A list's block is its share of the read.
    const read = handle.prepare<{ rowid: number; source: SourceCode }>(
      `SELECT f.rowid AS rowid, d.source AS source
       FROM ${NAME_BLOCKING_FTS_TABLE} f
       CROSS JOIN ${NAME_TABLE} n ON n.rowid = f.rowid
       CROSS JOIN designation d ON d.id = n.designation_id
       WHERE ${NAME_BLOCKING_FTS_TABLE} MATCH ?${this.sourceFilterClause(args.sources)}${args.typeFilter}`,
    );
    const reads = new Map<string, Map<SourceCode, { rowid: number }[]>>();
    const supplementRead = handle.prepare<{ rowid: number; source: SourceCode }>(
      `SELECT f.rowid AS rowid, d.source AS source
       FROM ${NAME_SUPPLEMENT_FTS_TABLE} f
       CROSS JOIN ${NAME_TABLE} n ON n.rowid = f.rowid
       CROSS JOIN designation d ON d.id = n.designation_id
       WHERE ${NAME_SUPPLEMENT_FTS_TABLE} MATCH ?${this.sourceFilterClause(args.sources)}${args.typeFilter}`,
    );
    const supplementReads = new Map<string, Map<SourceCode, { rowid: number }[]>>();
    const pooled = new Set<number>();
    let poolBounded = false;
    for (const source of args.sources) {
      const pool = poolCandidates(
        blockingKeys,
        (keys, limit) => {
          const expression = keys.map((key) => `(${key})`).join(' AND ');
          let bySource = reads.get(expression);
          if (!bySource) {
            bySource = Map.groupBy(read.all(expression), (row) => row.source);
            reads.set(expression, bySource);
          }
          const block = bySource.get(source) ?? [];
          return block.length > limit ? undefined : block.map((row) => row.rowid);
        },
        partners,
      );
      const supplemented = poolCandidates(
        supplementKeys,
        (keys, limit) => {
          const expression = keys.map((key) => `(${key})`).join(' AND ');
          let bySource = supplementReads.get(expression);
          if (!bySource) {
            bySource = Map.groupBy(supplementRead.all(expression), (row) => row.source);
            supplementReads.set(expression, bySource);
          }
          const block = bySource.get(source) ?? [];
          return block.length > limit ? undefined : block.map((row) => row.rowid);
        },
        [],
        pool.ids,
      );
      for (const id of supplemented.ids) pooled.add(id);
      poolBounded ||= pool.bounded || supplemented.bounded;
    }
    if (pooled.size === 0) return { hits: [], poolBounded };
    // In rowid order, a designation's names come in the order they were written,
    // whatever order the lists were ingested in.
    const rows = handle
      .prepare<NameJoinRow & { rowid: number }>(
        `SELECT n.rowid AS rowid, ${NAME_JOIN_COLUMNS}
         FROM ${NAME_TABLE} n
         JOIN designation d ON d.id = n.designation_id
         WHERE n.rowid IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify([...pooled]))
      .sort((a, b) => a.rowid - b.rowid);

    // Pooling only seeds candidates; admission is decided here.
    //
    // The surfaced `score` stays a RAW Jaro-Winkler measurement — the max of the
    // whole-string similarity and the single best token-pair similarity — never a
    // blended/averaged composite. Admission is a SEPARATE gate (`admitFuzzy`): the
    // raw score must clear `minScore` AND the candidate must explain enough of the
    // query, so one strong token pair (e.g. `nonexistent` ~ a short `Noni` alias)
    // can't carry an otherwise-unrelated multi-token query. Transliteration
    // variants (their significant tokens each score high) and word-order swaps (all
    // tokens present) stay admitted; a high explicit `minScore` still suppresses
    // uniformly; single-token queries are unchanged (the floor alone governs).
    //
    // A word covered by sound alone (`soundKeys`: `gaddafi`/`qadhafi`, Jaro-Winkler
    // 0.8095) counts toward the surfaced coverage and the completion's every-word
    // rule, never toward admission, so it only completes a candidate the spelled
    // words admit. Keys are memoized for the pass: thousands of names share tokens.
    //
    // The completion's every-word rule is `oneToOneCoverage`: each distinct
    // distinctive word takes a name word of its own, a stoplisted name word only
    // when identical or for a one-letter word, and a sound match only at
    // SOUND_MIN_SIMILARITY or above. A romanized token's word is the native word
    // it romanizes (`nativeWords`), so `Мэр Мер`, romanized `mer mer`, needs two.
    // `scoreTokenPairs` applies the same one-to-one matching, stoplist rule
    // (without the one-letter carve-out), and sound floor to admission and the
    // surfaced coverage; `requiredCoverage` caps at distinct distinctive words so
    // repeated-word queries still admit records holding each word once.
    const soundKey = soundKeys();
    const distinctWords = new Set(distinctive).size;
    const queries = queryForms.map((normalized) => {
      const tokens = tokenize(normalized);
      const scoring = scoringQuery(tokens, nativeWords(args.queryTokens, tokens));
      // A comparison form needs as many words as the query: a romanization that
      // drops one (`ъ` alone) never completes on fewer.
      const completionWords = Math.max(queryWords(scoring).length, distinctWords);
      return {
        normalized,
        completionWords,
        required: requiredCoverage(args.queryTokens.length, completionWords),
        scoring,
      };
    });
    const scored: ScreeningHit[] = [];
    for (const row of rows) {
      let best: ScreeningHit | undefined;
      const names = comparisonForms(row.name).map((normalized) => ({
        normalized,
        tokens: tokenize(normalized),
      }));
      for (const query of queries) {
        for (const name of names) {
          if (
            args.fullCoverage &&
            oneToOneCoverage(query.scoring, name.tokens, args.minScore, soundKey) <
              query.completionWords
          ) {
            continue;
          }
          // Coverage of every query token is the surfaced ranking key; the token arm
          // counts the distinctive ones covered by spelling only, and they are every
          // token unless the query carries a stoplisted one.
          const {
            best: tokenScore,
            covered,
            distinctiveCovered,
            phonetic,
          } = scoreTokenPairs(query.scoring, name.tokens, args.minScore, soundKey);
          const wholeScore = jaroWinkler(query.normalized, name.normalized);

          if (
            this.admitFuzzy(
              query.normalized,
              name.normalized,
              query.required,
              distinctiveCovered,
              wholeScore,
              tokenScore,
              args.minScore,
            )
          ) {
            const hit = this.approximateHit(
              row,
              { tokenScore, wholeScore },
              { covered, phonetic, total: args.queryTokens.length },
            );
            if (!best || compareFuzzyRank(hit, best) < 0) best = hit;
          }
        }
      }
      if (best) scored.push(best);
    }

    // Best alias per designation, then rank — every admitted designation, since a
    // cut here would leave scored matches no offset could reach. Two aliases of one
    // designation can tie on score, so coverage picks the one that explains the
    // most of the query — the surfaced matchedName/score/coverage then describe one alias.
    const byDesignation = new Map<string, ScreeningHit>();
    for (const hit of scored) {
      const existing = byDesignation.get(hit.designationId);
      if (!existing || compareFuzzyRank(hit, existing) < 0) {
        byDesignation.set(hit.designationId, hit);
      }
    }
    return {
      hits: [...byDesignation.values()].sort(
        (a, b) => compareFuzzyRank(a, b) || compareDesignationIdentity(a, b),
      ),
      poolBounded,
    };
  }

  /**
   * The romanized read: on each list in `sources`, every name with a comparison
   * form (the fold, or a Russian-alphabet name's romanization) holding a whole
   * word for each word of `romanizedTokens` — the query's romanization — legal
   * forms and function words included. It is strict's all-tokens rule over
   * romanizations, by exact spelling ({@link holdsEveryWord}): no prefix term, no
   * similarity, no sound, so `integral` never reaches `international`, `ao` never
   * stands in for `joint stock company`, and the fuzzy pass's admission routes
   * never apply. Identical words count once, as strict reads them, and a romanized
   * word is the native word it spells (`nativeWords`), so `Мэр Мер`, romanized
   * `mer mer`, reads `Mer Mer`, never `Mer Trading`. One FTS `AND` of the distinct
   * romanized words over `comparison_normalized`, every form of a name joined,
   * finds the names; each form is then held to the words on its own.
   * Unbounded, like strict, so it never makes a count a lower bound.
   *
   * A name it returns is `approximate`, scored as the fuzzy pass scores a
   * candidate: the best of every query comparison form against every comparison
   * form of the name, by raw score, then coverage (see {@link compareFuzzyRank}),
   * the first-written name of a designation winning a tie. A designation in
   * `strictIds` keeps its strict hit, so its names are never scored.
   */
  private runRomanizedRead(
    handle: SqliteHandle,
    args: {
      rawQuery: string;
      minScore: number;
      queryTokens: string[];
      romanizedTokens: string[];
      sources: SourceCode[];
      strictIds: ReadonlySet<string>;
      typeFilter: string;
    },
  ): ScreeningHit[] {
    // Each word quoted as an FTS string, a `"` inside one doubled, so no word reads
    // as an operator; the parentheses hold every word to the one column.
    const terms = [...new Set(args.romanizedTokens)]
      .map((word) => `"${word.replaceAll('"', '""')}"`)
      .join(' AND ');
    const rows = handle
      .prepare<NameJoinRow & { rowid: number }>(
        `SELECT n.rowid AS rowid, ${NAME_JOIN_COLUMNS}
         FROM ${NAME_SUPPLEMENT_FTS_TABLE} f
         CROSS JOIN ${NAME_TABLE} n ON n.rowid = f.rowid
         CROSS JOIN designation d ON d.id = n.designation_id
         WHERE ${NAME_SUPPLEMENT_FTS_TABLE} MATCH ?${this.sourceFilterClause(args.sources)}${args.typeFilter}`,
      )
      .all(`comparison_normalized : (${terms})`)
      .sort((a, b) => a.rowid - b.rowid);

    const words = scoringQuery(
      args.romanizedTokens,
      nativeWords(args.queryTokens, args.romanizedTokens),
    );
    const soundKey = soundKeys();
    const queries = comparisonForms(args.rawQuery).map((normalized) => ({
      normalized,
      scoring: scoringQuery(tokenize(normalized)),
    }));
    const byDesignation = new Map<string, ScreeningHit>();
    for (const row of rows) {
      if (args.strictIds.has(row.designation_id)) continue;
      const names = comparisonForms(row.name).map((normalized) => ({
        normalized,
        tokens: tokenize(normalized),
      }));
      if (!names.some((name) => holdsEveryWord(words, name.tokens))) continue;
      for (const name of names) {
        for (const query of queries) {
          const { best, covered, phonetic } = scoreTokenPairs(
            query.scoring,
            name.tokens,
            args.minScore,
            soundKey,
          );
          const hit = this.approximateHit(
            row,
            { tokenScore: best, wholeScore: jaroWinkler(query.normalized, name.normalized) },
            { covered, phonetic, total: args.queryTokens.length },
          );
          const existing = byDesignation.get(hit.designationId);
          if (!existing || compareFuzzyRank(hit, existing) < 0) {
            byDesignation.set(hit.designationId, hit);
          }
        }
      }
    }
    return [...byDesignation.values()];
  }

  /**
   * Fuzzy admission gate, shared by {@link runFuzzy} and {@link rankFuzzy} so both
   * paths admit on one consistent rule. This is a SEPARATE predicate from the
   * surfaced score, which stays the raw Jaro-Winkler max of the whole-string and
   * best token-pair measurements (never a composite). A candidate is admitted when
   * it explains enough of the query, not merely one fragment of it — via either arm:
   *
   *  - WHOLE-STRING arm: the whole-string score clears `minScore` AND the two folded
   *    strings are of comparable length (ratio ≥ {@link WHOLE_STRING_MIN_LENGTH_RATIO}).
   *    This arm exists for matches token-pair scoring cannot see — spacing /
   *    concatenation variants ("van den berg" vs "vandenberg") and whole-name near-
   *    misses. The length guard is issue #8: Jaro-Winkler's shared-prefix boost
   *    inflates a short string that is a bare (near-)prefix of a much longer one
   *    (`jaroWinkler('nicolas maduroo moros', 'nicolas')` = 0.8667 ≥ the 0.85 floor
   *    at token coverage 1/3), so without the guard a short single-token alias clears
   *    admission against a long multi-token query on whole-string similarity alone.
   *    Real spacing/concatenation variants keep near-equal lengths (measured ratio ≥
   *    0.83 across the live mirror) — far above the prefix-inflation failures (≤ 0.375)
   *    — so the guard drops the false positive while preserving that recall. OR
   *
   *  - TOKEN-PAIR + coverage arm (issues #4, #55): the best token pair clears
   *    `minScore` AND the candidate covers `requiredTokens` of the query's
   *    distinctive tokens — those off `FUZZY_STOPLIST` — each individually clearing
   *    it (`distinctiveCovered`). The requirement is half the query's tokens,
   *    rounded up, or every distinctive token when fewer remain (see
   *    {@link requiredCoverage}), so one strong token pair can't carry an
   *    otherwise-unrelated multi-token query, a shared legal form or article
   *    carries nothing, and a query whose one distinctive word is wrapped in
   *    legal forms (`SOVCOMFLOT (UK) LTD`) still admits that word's matches.
   *
   * A candidate that fails the whole-string arm's length guard still admits through
   * the token arm when it genuinely covers the query. By construction the length
   * guard removes only whole-string-ONLY admissions where the two strings' lengths
   * diverge sharply. Without a stoplisted token, the coverage arm only tightens
   * queries of three or more tokens (a one- or two-token query with a passing token
   * score already has half-or-more coverage, so the `minScore` floor alone governs).
   *
   * Every measurement arrives precomputed — the callers need the all-token
   * coverage for ranking regardless (see {@link compareFuzzyRank}), and it is the
   * distinctive coverage whenever the query has no stoplisted token, so computing
   * both at the call site keeps this a pure predicate over the candidate's
   * measurements.
   */
  private admitFuzzy(
    normalizedQuery: string,
    candidateNormalized: string,
    requiredTokens: number,
    distinctiveCovered: number,
    wholeScore: number,
    tokenScore: number,
    minScore: number,
  ): boolean {
    if (
      wholeScore >= minScore &&
      lengthRatio(normalizedQuery, candidateNormalized) >= WHOLE_STRING_MIN_LENGTH_RATIO
    ) {
      return true;
    }
    if (tokenScore < minScore) return false;
    return distinctiveCovered >= requiredTokens;
  }

  private mergeHits(strict: ScreeningHit[], fuzzy: ScreeningHit[]): ScreeningHit[] {
    const seen = new Set(strict.map((h) => h.designationId));
    const out = [...strict];
    for (const hit of fuzzy) {
      if (!seen.has(hit.designationId)) {
        out.push(hit);
        seen.add(hit.designationId);
      }
    }
    return out;
  }

  private rowToHit(row: NameJoinRow, matchType: ScreeningHit['matchType']): ScreeningHit {
    return {
      designationId: row.designation_id,
      source: row.source as SourceCode,
      sourceEntryId: row.source_entry_id,
      entityType: row.entity_type as EntityType,
      primaryName: row.primary_name,
      matchedName: row.name,
      matchedNameType: row.name_type as NameRecord['nameType'],
      matchType,
      ...(row.program ? { program: row.program } : {}),
      ...(row.designation_date ? { designationDate: row.designation_date } : {}),
      ...(row.reference_number ? { referenceNumber: row.reference_number } : {}),
      ...(row.un_reference_number ? { unReferenceNumber: row.un_reference_number } : {}),
      sources: [row.source as SourceCode],
    };
  }

  /**
   * An `approximate` hit as the fuzzy pass and the romanized read surface it: the
   * raw score (the better of the token-pair and whole-string measurements) and the
   * query-token coverage beside it, `phonetic` only when a word matched by sound.
   */
  private approximateHit(
    row: NameJoinRow,
    measures: { tokenScore: number; wholeScore: number },
    coverage: { covered: number; phonetic: number; total: number },
  ): ScreeningHit {
    const hit = this.rowToHit(row, 'approximate');
    hit.score = Number(Math.max(measures.tokenScore, measures.wholeScore).toFixed(4));
    hit.queryTokenCoverage = {
      covered: coverage.covered,
      total: coverage.total,
      ...(coverage.phonetic > 0 ? { phonetic: coverage.phonetic } : {}),
    };
    return hit;
  }

  // ─── Designation detail ────────────────────────────────────────────────────

  /** Full normalized designation by source + exact entry id, or null if absent. */
  async getDesignation(source: SourceCode, entryId: string): Promise<NormalizedDesignation | null> {
    const rows = await this.designationMirror.getByIds([`${source}:${entryId}`]);
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      source: String(row.source) as SourceCode,
      sourceEntryId: String(row.source_entry_id),
      entityType: String(row.entity_type) as EntityType,
      primaryName: String(row.primary_name),
      ...(row.program ? { program: String(row.program) } : {}),
      ...(row.legal_basis ? { legalBasis: String(row.legal_basis) } : {}),
      ...(row.designation_date ? { designationDate: String(row.designation_date) } : {}),
      ...(row.reference_number ? { referenceNumber: String(row.reference_number) } : {}),
      ...(row.un_reference_number ? { unReferenceNumber: String(row.un_reference_number) } : {}),
      payload: JSON.parse(String(row.payload)) as DesignationPayload,
    };
  }

  /**
   * Resolve a caller's entry ID within one source: trimmed, and case-insensitive
   * on both sides, against `sourceEntryId`, then the published `referenceNumber`,
   * then the `unReferenceNumber` a UK or EU designation implements — each pass
   * only when every earlier one misses, so adding a pass never redirects a key an
   * earlier one resolves. Then, for a key shaped like a UN reference number, its
   * other zero paddings against the UN list's reference number and the
   * `unReferenceNumber` column (`LYi.028` finds the EU's `LYi.28`), stored
   * values untouched. A reference more than one designation carries (a UK
   * Group ID covering two regimes' designations of one person; a UN reference two
   * records publish) resolves to all of them, and the caller picks by entry ID.
   * Until a refresh stores `un_reference_number`, a UN reference misses as any
   * unknown key does.
   */
  async resolveDesignation(source: SourceCode, entryId: string): Promise<DesignationLookup> {
    const wanted = entryId.trim();
    if (!wanted) return { kind: 'not_found' };
    const handle = await this.designationHandle();
    const found = async (id: string): Promise<DesignationLookup> => {
      const designation = await this.getDesignation(source, id);
      return designation ? { kind: 'found', designation } : { kind: 'not_found' };
    };

    // An exact-case match wins over a case-folded one, so an ID that resolves
    // today resolves to the same record.
    const byEntryId = handle
      .prepare<{ source_entry_id: string }>(
        `SELECT source_entry_id FROM designation
         WHERE source = ? AND source_entry_id = ? COLLATE NOCASE
         ORDER BY source_entry_id = ? DESC LIMIT 1`,
      )
      .get(source, wanted, wanted);
    if (byEntryId) return found(byEntryId.source_entry_id);

    // Each pass reads its key's case-insensitive (source, key) index. Sorted here
    // rather than in SQL: an ORDER BY on the entry ID steers the planner off that
    // index onto a scan of the source, as a COLLATE after the IN list would.
    const match = (column: string, keys: readonly string[]) =>
      handle
        .prepare<{ source_entry_id: string }>(
          `SELECT source_entry_id FROM designation
           WHERE source = ? AND ${column} COLLATE NOCASE IN (${keys.map(() => '?').join(', ')})`,
        )
        .all(source, ...keys)
        .map((row) => row.source_entry_id)
        .sort();
    // `unReference` marks the columns that hold a UN reference number: the UN
    // list's own reference number, and the one a UK or EU designation implements.
    const passes = [
      { column: 'reference_number', key: 'referenceNumber', unReference: source === 'un' },
      { column: 'un_reference_number', key: 'unReferenceNumber', unReference: true },
    ] as const;
    // A UN reference's other zero paddings are tried only after every pass misses
    // the key as given, so an exact match always wins.
    const paddings = unReferencePaddings(wanted);
    const attempts = [
      ...passes.map((pass) => ({ ...pass, keys: [wanted] })),
      ...(paddings.length > 0
        ? passes.filter((pass) => pass.unReference).map((pass) => ({ ...pass, keys: paddings }))
        : []),
    ];
    for (const { column, key, keys } of attempts) {
      const matched = match(column, keys);
      const [only, ...others] = matched;
      if (!only) continue;
      return others.length > 0 ? { kind: 'ambiguous', key, sourceEntryIds: matched } : found(only);
    }
    return { kind: 'not_found' };
  }

  /**
   * Atomically replace all stored OFAC `<ProfileRelationship>` edges for one
   * source. Called on successful OFAC harvest; a failed harvest never invokes
   * this, preserving previously stored relationships for that source.
   */
  async replaceDesignationRelationships(
    source: SourceCode,
    relationships: readonly NormalizedDesignationRelationship[],
  ): Promise<void> {
    const handle = await this.designationHandle();
    handle.transaction(() => {
      handle.prepare(`DELETE FROM ${DESIGNATION_RELATIONSHIP_TABLE} WHERE source = ?`).run(source);
      if (relationships.length === 0) return;
      const insert = handle.prepare(
        `INSERT INTO ${DESIGNATION_RELATIONSHIP_TABLE}
           (source, relationship_id, from_entry_id, to_entry_id, relation_type, former)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(source, relationship_id) DO UPDATE SET
           from_entry_id = excluded.from_entry_id,
           to_entry_id = excluded.to_entry_id,
           relation_type = excluded.relation_type,
           former = excluded.former`,
      );
      for (const r of relationships) {
        insert.run(
          source,
          r.relationshipId,
          r.fromEntryId,
          r.toEntryId,
          r.relationType,
          r.former ? 1 : 0,
        );
      }
    });
  }

  /**
   * Bidirectional OFAC relationships for one designation, joined to
   * `designation` so `name` is the related designation's `primary_name` (edges
   * whose peer designation is absent are dropped by the inner join).
   *
   * Ordered deterministically by `direction` (`from` before `to`), `former`
   * (`false` before `true`), `relation_type` ascending, numeric-aware `entryId`,
   * and `relationship_id`. Omit `limit` to return the full list unpaged.
   */
  async getDesignationRelationships(
    source: SourceCode,
    entryId: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<{ relationships: DesignationRelationship[]; total: number }> {
    const handle = await this.designationHandle();
    const rows = handle
      .prepare<DesignationRelationshipJoinRow>(
        `SELECT
           'from' AS direction,
           r.relation_type AS type,
           r.to_entry_id AS entry_id,
           d.primary_name AS name,
           r.former AS former,
           r.relationship_id AS relationship_id
         FROM ${DESIGNATION_RELATIONSHIP_TABLE} r
         JOIN ${DESIGNATION_TABLE} d
           ON d.source = r.source AND d.source_entry_id = r.to_entry_id
         WHERE r.source = ? AND r.from_entry_id = ?
         UNION ALL
         SELECT
           'to' AS direction,
           r.relation_type AS type,
           r.from_entry_id AS entry_id,
           d.primary_name AS name,
           r.former AS former,
           r.relationship_id AS relationship_id
         FROM ${DESIGNATION_RELATIONSHIP_TABLE} r
         JOIN ${DESIGNATION_TABLE} d
           ON d.source = r.source AND d.source_entry_id = r.from_entry_id
         WHERE r.source = ? AND r.to_entry_id = ?`,
      )
      .all(source, entryId, source, entryId);
    rows.sort(compareDesignationRelationshipRows);
    const offset = opts?.offset ?? 0;
    const sliced =
      opts?.limit !== undefined ? rows.slice(offset, offset + opts.limit) : rows.slice(offset);
    return {
      total: rows.length,
      relationships: sliced.map((row) => ({
        direction: row.direction,
        type: row.type,
        entryId: row.entry_id,
        name: row.name,
        former: row.former !== 0,
      })),
    };
  }

  // ─── Identifier lookup ─────────────────────────────────────────────────────

  /**
   * The designations that publish an identifier equal to `value` after
   * normalization — per category, as {@link identifierProbes} keys it — one hit
   * per designation carrying every stored identifier that matched, ordered by
   * source then entry ID, with an OFAC entry's SDN and Consolidated records one
   * hit ({@link groupOfacCopies}) naming every selected list that publishes the
   * entry, whichever records matched ({@link completeOfacSources}). Joined to
   * `designation`, so a designation a sync removed never surfaces, even before
   * the rebuild its run ends with drops its identifier rows.
   */
  async screenIdentifier(opts: ScreenIdentifierOptions): Promise<IdentifierHit[]> {
    const probes = identifierProbes(opts.value, opts.type);
    if (probes.length === 0) return [];
    const handle = await this.designationHandle();
    const selected = selectedSources(opts.sources);
    const rows = handle
      .prepare<IdentifierJoinRow>(
        `SELECT i.designation_id, i.type, i.value, i.country,
                d.source, d.source_entry_id, d.entity_type, d.primary_name, d.program
         FROM ${IDENTIFIER_TABLE} i
         JOIN designation d ON d.id = i.designation_id
         WHERE (${probes.map(() => '(i.key = ? AND i.category = ?)').join(' OR ')})${this.sourceFilterClause(selected)}
         ORDER BY i.rowid`,
      )
      .all(...probes.flatMap((probe) => [probe.key, probe.category]));

    const byDesignation = new Map<string, IdentifierHit>();
    for (const row of rows) {
      const matched: IdentifierRecord = {
        type: row.type,
        value: row.value,
        ...(row.country ? { country: row.country } : {}),
      };
      const hit = byDesignation.get(row.designation_id);
      if (hit) {
        hit.matchedIdentifiers.push(matched);
        continue;
      }
      byDesignation.set(row.designation_id, {
        source: row.source as SourceCode,
        sourceEntryId: row.source_entry_id,
        entityType: row.entity_type as EntityType,
        primaryName: row.primary_name,
        ...(row.program ? { program: row.program } : {}),
        matchedIdentifiers: [matched],
        sources: [row.source as SourceCode],
      });
    }
    return completeOfacSources(
      handle,
      groupOfacCopies([...byDesignation.values()].sort(compareDesignationIdentity)),
      selected,
    );
  }

  // ─── Designation listing ───────────────────────────────────────────────────

  /**
   * List designations by optional `sources`, `program` (trimmed, case-insensitive
   * exact match on one per-source program element: `", "` on OFAC, `"; "` on CSL,
   * whole value on EU/UK/UN), and `identifierType` (requiring ≥1 published
   * identifier in that category). Uses a two-phase thin-row scan + page hydration
   * so full-corpus unfiltered listing stays fast, collapses shared OFAC SDN and
   * Consolidated copies via {@link groupOfacCopies} + {@link completeOfacSources},
   * and orders deterministically by {@link compareDesignationIdentity}.
   */
  async listDesignations(opts: ListDesignationsOptions): Promise<ListDesignationsResult> {
    const targetProgram = opts.program?.trim().toLowerCase();
    if (targetProgram === '') {
      return { designations: [], totalAvailable: 0 };
    }

    const handle = await this.designationHandle();
    const selected = selectedSources(opts.sources);
    const sourceFilter = this.sourceFilterClause(selected);

    interface ThinListedRow {
      matchingIdentifierCount?: number;
      source: SourceCode;
      sourceEntryId: string;
      sources: SourceCode[];
    }

    let rows: Array<{
      matching_count?: number;
      program?: string | null;
      source: string;
      source_entry_id: string;
    }>;
    if (opts.identifierType !== undefined) {
      rows = handle
        .prepare<{
          matching_count: number;
          program: string | null;
          source: string;
          source_entry_id: string;
        }>(
          `SELECT d.source, d.source_entry_id, d.program, COUNT(*) AS matching_count
           FROM ${IDENTIFIER_TABLE} i
           JOIN ${DESIGNATION_TABLE} d ON d.id = i.designation_id
           WHERE i.category = ?${sourceFilter}${targetProgram !== undefined ? ' AND d.program IS NOT NULL' : ''}
           GROUP BY i.designation_id`,
        )
        .all(opts.identifierType);
    } else if (targetProgram !== undefined) {
      rows = handle
        .prepare<{ program: string | null; source: string; source_entry_id: string }>(
          `SELECT d.source, d.source_entry_id, d.program
           FROM ${DESIGNATION_TABLE} d
           WHERE d.program IS NOT NULL${sourceFilter}`,
        )
        .all();
    } else {
      const whereClause = sourceFilter ? ` WHERE ${sourceFilter.slice(' AND '.length)}` : '';
      rows = handle
        .prepare<{ source: string; source_entry_id: string }>(
          `SELECT d.source, d.source_entry_id
           FROM ${DESIGNATION_TABLE} d${whereClause}`,
        )
        .all();
    }

    const candidates: ThinListedRow[] = [];
    for (const row of rows) {
      const source = row.source as SourceCode;
      if (
        targetProgram !== undefined &&
        !programMatches(source, row.program ?? null, targetProgram)
      ) {
        continue;
      }
      candidates.push({
        source,
        sourceEntryId: row.source_entry_id,
        sources: [source],
        ...(row.matching_count !== undefined
          ? { matchingIdentifierCount: row.matching_count }
          : {}),
      });
    }

    candidates.sort(compareDesignationIdentity);
    const grouped = groupOfacCopies(candidates);
    const totalAvailable = grouped.length;
    const offset = opts.offset ?? 0;
    const page = grouped.slice(offset, offset + opts.limit);
    if (page.length === 0) {
      return { designations: [], totalAvailable };
    }

    const completed = completeOfacSources(handle, page, selected);
    const hydrated = handle
      .prepare<{
        designation_date: string | null;
        entity_type: string;
        id: string;
        primary_name: string;
        program: string | null;
        reference_number: string | null;
        source: string;
        source_entry_id: string;
        un_reference_number: string | null;
      }>(
        `SELECT id, source, source_entry_id, entity_type, primary_name,
                reference_number, un_reference_number, program, designation_date
         FROM ${DESIGNATION_TABLE}
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(completed.map((entry) => `${entry.source}:${entry.sourceEntryId}`)));

    const byId = new Map(hydrated.map((row) => [row.id, row]));
    const designations: ListedDesignation[] = [];
    for (const entry of completed) {
      const row = byId.get(`${entry.source}:${entry.sourceEntryId}`);
      if (!row) continue;
      designations.push({
        source: row.source as SourceCode,
        sourceEntryId: row.source_entry_id,
        sources: entry.sources,
        entityType: row.entity_type as EntityType,
        primaryName: row.primary_name,
        ...(row.reference_number ? { referenceNumber: row.reference_number } : {}),
        ...(row.un_reference_number ? { unReferenceNumber: row.un_reference_number } : {}),
        ...(row.program ? { program: row.program } : {}),
        ...(row.designation_date ? { designationDate: row.designation_date } : {}),
        ...(entry.matchingIdentifierCount !== undefined
          ? { matchingIdentifierCount: entry.matchingIdentifierCount }
          : {}),
      });
    }
    return { designations, totalAvailable };
  }

  // ─── LEI resolution ──────────────────────────────────────────────────────

  /**
   * Resolve a company name to ranked GLEIF LEI candidates, one per LEI.
   *
   * On a mirror whose name index is built, every published name — legal, other,
   * and transliterated — takes part, and both passes are FTS lookups with the
   * jurisdiction resolved inside them. On a mirror an earlier release wrote, the
   * index does not exist yet: resolution runs over legal names as that release
   * did, under the same status and jurisdiction rules, and says so in
   * `alternateNamesIndexed`.
   *
   * The status predicate filters the joined entity row; it is never the access
   * path. ISSUED is 57% of the corpus, and a plan that walked a status index
   * instead of the name lookup or the jurisdiction index ran ~45× slower.
   * `lei_entity` has no such index — schema version 2 drops the one earlier
   * releases built and maintained on every upsert — and the predicate keeps its
   * non-sargable `UPPER()` form, so the index an earlier release rebuilds after a
   * rollback stays off the plan too. Strict, fuzzy, and the strict→fuzzy fallback
   * share it.
   */
  async resolveEntity(opts: ResolveEntityOptions, ctx: Context): Promise<ResolveEntityResult> {
    const normalizedQuery = fold(opts.query);
    const queryTokens = tokenize(normalizedQuery);
    const handle = await this.leiHandle();
    const offset = opts.offset ?? 0;
    const indexed = await this.leiNamesIndexed();

    const statusClause =
      opts.status === 'any'
        ? ''
        : ` AND UPPER(e.status) = '${opts.status === 'issued' ? 'ISSUED' : 'LAPSED'}'`;
    // The index path intersects the jurisdiction inside its FTS lookup, and its
    // exact-name lookup by the same term; the pre-index path filters the joined
    // row, as it always has.
    const term = opts.jurisdiction ? jurisdictionTerm(opts.jurisdiction) : '';
    const indexScope = { jurisdictionTerm: term, statusClause };
    const jurisdictionClause = opts.jurisdiction
      ? ` AND ${this.jurisdictionClause(opts.jurisdiction)}`
      : '';
    const legacyScope = { filterClause: jurisdictionClause + statusClause };

    const scanStrict = (statusFilter: string) =>
      indexed
        ? this.runLeiStrict(handle, {
            normalizedQuery,
            queryTokens,
            jurisdictionTerm: term,
            statusClause: statusFilter,
          })
        : this.runLegacyLeiStrict(handle, {
            normalizedQuery,
            filterClause: jurisdictionClause + statusFilter,
          });
    const strictScan = scanStrict(statusClause);
    const strict = strictScan.results;
    const excludedStrict =
      statusClause && strict.length === 0 && queryTokens.length > 0
        ? summarizeExcludedStrict(scanStrict(''))
        : undefined;
    const wantFuzzy = queryTokens.length > 0 && (opts.matchMode === 'fuzzy' || strict.length === 0);
    const scoring = {
      normalizedQuery,
      queryTokens,
      minScore: opts.minScore ?? this.config.fuzzyMinScore,
    };
    const fuzzy = !wantFuzzy
      ? undefined
      : indexed
        ? this.runLeiFuzzy(handle, { ...scoring, ...indexScope })
        : this.runLegacyLeiFuzzy(handle, { ...scoring, ...legacyScope });

    // Strict matches ahead of fuzzy, one per LEI. This is the whole ordered
    // candidate set: it is counted and paged as one, so every candidate it holds
    // is reachable by offset.
    const seen = new Set(strict.map((m) => m.lei));
    const ranked = fuzzy ? [...strict, ...fuzzy.hits.filter((m) => !seen.has(m.lei))] : strict;
    ctx.log.debug('LEI resolution complete', {
      normalizedQuery,
      alternateNamesIndexed: indexed,
      strictCount: strict.length,
      strictScanBounded: strictScan.capped,
      ...(fuzzy ? { fuzzyCount: fuzzy.hits.length, poolBounded: fuzzy.poolBounded } : {}),
    });
    return {
      alternateNamesIndexed: indexed,
      ...(excludedStrict ? { excludedStrict } : {}),
      matches: ranked.slice(offset, offset + opts.limit),
      modeUsed: fuzzy ? 'fuzzy' : 'strict',
      normalizedQuery,
      fuzzyFallbackTriggered: fuzzy !== undefined && opts.matchMode === 'strict',
      poolBounded: fuzzy?.poolBounded ?? false,
      strictScanBounded: strictScan.capped,
      totalAvailable: ranked.length,
      // A fuzzy pass scores only the candidates blocking pooled, and a strict scan
      // that hit its bound never read the names past it: either count is a floor.
      totalAvailableBasis: fuzzy || strictScan.capped ? 'lower_bound' : 'exact',
    };
  }

  /**
   * Strict pass over the name index: every query token present in one name, the
   * jurisdiction intersected inside the same FTS lookup. The scan reads at most
   * {@link LEI_STRICT_SCAN_BOUND} names, in the order the index holds them. When
   * it reaches the bound on a mirror with the exact-name index
   * (`lei_name_normalized_idx`, built by the mirror scripts), the names equal to
   * the query are read through that index too, under the same filters — so the
   * bound can drop a strong match, never an exact one, and exact matches rank
   * first as always. A mirror without it runs the scan alone; the equality is
   * never looked up without the index, which on full GLEIF would read 4M names.
   *
   * An LEI several of whose names match yields one candidate: its exact name if
   * any, else its legal name, else its first-written name — so matchedName and
   * matchType describe one name.
   */
  private runLeiStrict(
    handle: SqliteHandle,
    args: {
      jurisdictionTerm: string;
      normalizedQuery: string;
      queryTokens: string[];
      statusClause: string;
    },
  ): BoundedScan<LeiMatch> {
    if (args.queryTokens.length === 0) return { results: [], capped: false };
    const term = args.jurisdictionTerm;
    const match = [
      ...args.queryTokens.map((t) => `normalized : "${t}"`),
      term ? jurisdictionMatch(term) : '',
    ]
      .filter(Boolean)
      .join(' AND ');
    const rows = handle
      .prepare<LeiNameRow>(
        `${LEI_NAME_SELECT}
         FROM ${LEI_NAME_FTS_TABLE} f
         JOIN ${LEI_NAME_TABLE} n ON n.rowid = f.rowid
         JOIN ${leiStoreSpec.table} e ON e.lei = n.lei
         WHERE ${LEI_NAME_FTS_TABLE} MATCH ?${args.statusClause}
         LIMIT ${LEI_STRICT_SCAN_BOUND}`,
      )
      .all(match);
    // Under the bound the scan read every matching name, exact ones included.
    // `jurisdiction_terms` holds the space-separated terms its FTS column
    // tokenizes, so the padded test matches exactly the names that match does.
    const scanBound = rows.length >= LEI_STRICT_SCAN_BOUND;
    const withinTerm = term
      ? ` AND instr(' ' || n.jurisdiction_terms || ' ', ' ${term} ') > 0`
      : '';
    const exactRows =
      scanBound && hasLeiNameNormalizedIndex(handle)
        ? handle
            .prepare<LeiNameRow>(
              `${LEI_NAME_SELECT}
             FROM ${LEI_NAME_TABLE} n INDEXED BY ${LEI_NAME_NORMALIZED_INDEX}
             JOIN ${leiStoreSpec.table} e ON e.lei = n.lei
             WHERE n.normalized = ?${withinTerm}${args.statusClause}
             LIMIT ${LEI_STRICT_SCAN_BOUND}`,
            )
            .all(args.normalizedQuery)
        : [];

    const byLei = new Map<string, { exact: boolean; row: LeiNameRow }>();
    for (const row of [...exactRows, ...rows]) {
      const exact = row.normalized === args.normalizedQuery;
      const held = byLei.get(row.lei);
      if (
        !held ||
        (exact && !held.exact) ||
        (exact === held.exact && compareNameRows(row, held.row) < 0)
      ) {
        byLei.set(row.lei, { exact, row });
      }
    }
    return {
      // LEI breaks same-band ties — the total order offset pagination requires.
      results: [...byLei.values()]
        .map(({ exact, row }) => leiMatch(row, exact ? 'exact' : 'strong', row))
        .sort(
          (a, b) => matchRank(b.matchType) - matchRank(a.matchType) || a.lei.localeCompare(b.lei),
        ),
      capped: scanBound,
    };
  }

  /**
   * Fuzzy pass over the name index. Each distinct query-token prefix is one
   * blocking key, `{normalized suffix_terms} : "<prefix>"*`, reaching the names
   * with a token or an unsegmented-script suffix that opens with it, and
   * {@link poolCandidates} pools their blocks of LEIs under its budget, so the
   * pool never depends on the order names were written in. A lookup reads
   * `lei_name_fts` alone, the jurisdiction intersected inside the match, and
   * stops one name past the budget; only a block or pair that fits is joined to
   * its LEIs, under the status filter. A block is therefore measured in names,
   * which bound its LEIs from above: names past the budget leave it out even when
   * fewer LEIs hold them. A stoplisted word (`FUZZY_STOPLIST`) keys no block of
   * its own; its prefix only pairs with a block that did not fit, so `deu` ×
   * `akt` still narrows `Deutsche` to the names that carry `Aktiengesellschaft`.
   * The pooled LEIs' names are then read by LEI and scored.
   */
  private runLeiFuzzy(
    handle: SqliteHandle,
    args: LeiFuzzyArgs & { jurisdictionTerm: string; statusClause: string },
  ): FuzzyPass<LeiMatch> {
    const { distinctive, stoplisted } = splitOnStoplist(args.queryTokens);
    const within = args.jurisdictionTerm ? ` AND ${jurisdictionMatch(args.jurisdictionTerm)}` : '';
    const names = handle.prepare<{ rowid: number }>(
      `SELECT rowid FROM ${LEI_NAME_FTS_TABLE} WHERE ${LEI_NAME_FTS_TABLE} MATCH ? LIMIT ?`,
    );
    const leisOf = handle.prepare<{ lei: string }>(
      `SELECT DISTINCT n.lei
       FROM ${LEI_NAME_TABLE} n
       JOIN ${leiStoreSpec.table} e ON e.lei = n.lei
       WHERE n.rowid IN (SELECT value FROM json_each(?))${args.statusClause}`,
    );
    let pool = poolCandidates(
      blockingPrefixes(distinctive).map(prefixKey),
      (keys, limit) => {
        const rows = names.all(
          `${keys.map((key) => `(${key})`).join(' AND ')}${within}`,
          limit + 1,
        );
        if (rows.length > limit) return;
        return leisOf.all(JSON.stringify(rows.map((row) => row.rowid))).map((row) => row.lei);
      },
      blockingPrefixes(stoplisted).map(prefixKey),
    );
    if (leiSignaturesIndexed(handle)) {
      const signatures = handle.prepare<{ rowid: number }>(
        `SELECT rowid FROM ${LEI_SIGNATURE_FTS_TABLE} WHERE ${LEI_SIGNATURE_FTS_TABLE} MATCH ? LIMIT ?`,
      );
      const supplemented = poolCandidates(
        deletionSignatures(distinctive).map(signatureKey),
        (keys, limit) => {
          const rows = signatures.all(
            `${keys.map((key) => `(${key})`).join(' AND ')}${within}`,
            limit + 1,
          );
          if (rows.length > limit) return;
          return leisOf.all(JSON.stringify(rows.map((row) => row.rowid))).map((row) => row.lei);
        },
        [],
        pool.ids,
      );
      pool = { ids: supplemented.ids, bounded: pool.bounded || supplemented.bounded };
    }
    if (pool.ids.size === 0) return { hits: [], poolBounded: pool.bounded };

    const rows = handle
      .prepare<LeiNameRow>(
        `${LEI_NAME_SELECT}
         FROM ${LEI_NAME_TABLE} n
         JOIN ${leiStoreSpec.table} e ON e.lei = n.lei
         WHERE n.lei IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify([...pool.ids]));
    const byLei = new Map<string, LeiNameRow[]>();
    for (const row of rows) {
      const leiNames = byLei.get(row.lei);
      if (leiNames) leiNames.push(row);
      else byLei.set(row.lei, [row]);
    }
    return {
      hits: this.rankFuzzy(
        [...byLei.values()].map((leiNames) => leiNames.sort(compareNameRows)),
        args,
      ),
      poolBounded: pool.bounded,
    };
  }

  /**
   * `(e.jurisdiction = 'US' OR e.jurisdiction GLOB 'US-*')` for a country, plain
   * equality for a subdivision — the pre-index path's predicate. Both forms stay
   * on `lei_entity_jurisdiction_idx`: `LIKE` would not (case-insensitive over a
   * BINARY column).
   */
  private jurisdictionClause(code: string): string {
    return COUNTRY_CODE.test(code)
      ? `(e.jurisdiction = '${code}' OR e.jurisdiction GLOB '${code}-*')`
      : `e.jurisdiction = '${this.escapeLiteral(code)}'`;
  }

  /** Strict pass of a mirror whose name index is not built: legal names only, as 0.3.0 ran it. */
  private runLegacyLeiStrict(
    handle: SqliteHandle,
    args: { filterClause: string; normalizedQuery: string },
  ): BoundedScan<LeiMatch> {
    const match = buildFtsMatch(args.normalizedQuery);
    if (!match) return { results: [], capped: false };
    const rows = handle
      .prepare<LeiCandidateRow>(
        `SELECT e.lei, e.legal_name, e.normalized_name, e.other_names, e.jurisdiction, e.status
         FROM ${leiStoreSpec.table}_fts f
         JOIN ${leiStoreSpec.table} e ON e.rowid = f.rowid
         WHERE ${leiStoreSpec.table}_fts MATCH ?${args.filterClause}
         LIMIT ${LEI_STRICT_SCAN_BOUND}`,
      )
      .all(match);
    return {
      results: rows
        .map((row) =>
          leiMatch(row, row.normalized_name === args.normalizedQuery ? 'exact' : 'strong', {
            name: row.legal_name,
            name_type: LEGAL_NAME_TYPE,
          }),
        )
        .sort(
          (a, b) => matchRank(b.matchType) - matchRank(a.matchType) || a.lei.localeCompare(b.lei),
        ),
      capped: rows.length >= LEI_STRICT_SCAN_BOUND,
    };
  }

  /**
   * Fuzzy pass of a mirror whose name index is not built, as 0.3.0 ran it but
   * for a bound on its scans: a `LIKE '%prefix%'` scan of legal names per
   * distinct distinctive-word prefix (a stoplisted word scans nothing), the
   * first {@link LEGACY_LEI_FUZZY_PREFIX_SCANS} in query order, each stopping at
   * {@link LEGACY_LEI_FUZZY_ROWS_PER_PREFIX} rows. A prefix left unscanned, like
   * a scan that reaches its row limit, marks the pool bounded. Other names
   * stored with the record are scored for an entity the scan pools, but never
   * pool one.
   */
  private runLegacyLeiFuzzy(
    handle: SqliteHandle,
    args: LeiFuzzyArgs & { filterClause: string },
  ): FuzzyPass<LeiMatch> {
    const byLei = new Map<string, LeiCandidateRow>();
    const prefixes = blockingPrefixes(splitOnStoplist(args.queryTokens).distinctive);
    let bounded = prefixes.length > LEGACY_LEI_FUZZY_PREFIX_SCANS;
    for (const prefix of prefixes.slice(0, LEGACY_LEI_FUZZY_PREFIX_SCANS)) {
      const part = handle
        .prepare<LeiCandidateRow>(
          `SELECT e.lei, e.legal_name, e.normalized_name, e.other_names, e.jurisdiction, e.status
           FROM ${leiStoreSpec.table} e
           WHERE e.normalized_name LIKE ?${args.filterClause}
           LIMIT ?`,
        )
        .all(`%${prefix}%`, LEGACY_LEI_FUZZY_ROWS_PER_PREFIX);
      if (part.length >= LEGACY_LEI_FUZZY_ROWS_PER_PREFIX) bounded = true;
      for (const r of part) if (!byLei.has(r.lei)) byLei.set(r.lei, r);
    }
    return {
      hits: this.rankFuzzy(
        [...byLei.values()].map((row) => [
          { ...row, name: row.legal_name, name_type: LEGAL_NAME_TYPE },
          ...(JSON.parse(row.other_names || '[]') as string[]).map((name) => ({
            ...row,
            name,
            name_type: UNKNOWN_NAME_TYPE,
          })),
        ]),
        args,
      ),
      poolBounded: bounded,
    };
  }

  /**
   * Score each pooled LEI's names — legal name first — and keep its best
   * admitted name, then rank every admitted LEI. The admission gate is runFuzzy's, applied
   * per name: a name is eligible only when it explains enough of the query (the
   * whole string clears the floor, or it covers enough of the query's distinctive
   * tokens), so one strong token pair — or a shared legal form — can't carry an
   * unrelated multi-token query on a short name. The surfaced score is the raw
   * Jaro-Winkler max of that one name, and coverage is the same name's, over
   * every query token, so matchedName / matchedNameType / score / coverage
   * describe one name. Ties on score go to higher coverage, then to the earlier name.
   */
  private rankFuzzy(candidates: LeiCandidateName[][], args: LeiFuzzyArgs): LeiMatch[] {
    const { distinctive } = splitOnStoplist(args.queryTokens);
    const required = requiredCoverage(args.queryTokens.length, new Set(distinctive).size);
    const query = scoringQuery(args.queryTokens);
    const scored: LeiMatch[] = [];
    for (const names of candidates) {
      let best: { covered: number; name: (typeof names)[number]; score: number } | undefined;
      for (const name of names) {
        const folded = fold(name.name);
        const wholeScore = jaroWinkler(args.normalizedQuery, folded);
        const {
          best: tokenScore,
          covered,
          distinctiveCovered,
        } = scoreTokenPairs(query, tokenize(folded), args.minScore);
        const admitted = this.admitFuzzy(
          args.normalizedQuery,
          folded,
          required,
          distinctiveCovered,
          wholeScore,
          tokenScore,
          args.minScore,
        );
        if (!admitted) continue;
        const score = Math.max(wholeScore, tokenScore);
        if (!best || score > best.score || (score === best.score && covered > best.covered)) {
          best = { name, score, covered };
        }
      }
      if (best) {
        scored.push({
          ...leiMatch(best.name, 'approximate', best.name),
          score: Number(best.score.toFixed(4)),
          queryTokenCoverage: { covered: best.covered, total: args.queryTokens.length },
        });
      }
    }
    return scored.sort((a, b) => compareFuzzyRank(a, b) || a.lei.localeCompare(b.lei));
  }

  /** Full GLEIF Level 1 entity by LEI, or null — in one shape whichever release stored it. */
  async getLeiEntity(lei: string): Promise<LeiEntityRecord | null> {
    const rows = await this.leiMirror.getByIds([lei]);
    const row = rows[0];
    if (!row?.payload) return null;
    return readLeiPayload(String(row.payload));
  }

  /** Direct relationship edges for an LEI in the requested direction(s). */
  async getRelationships(
    lei: string,
    direction: 'parents' | 'children' | 'both',
  ): Promise<NormalizedLeiRelationship[]> {
    const handle = await this.leiHandle();
    const out: NormalizedLeiRelationship[] = [];
    const mapRel = (r: RelRow): NormalizedLeiRelationship => ({
      childLei: r.child_lei,
      parentLei: r.parent_lei,
      relationshipType: r.relationship_type,
      ...(r.relationship_status ? { relationshipStatus: r.relationship_status } : {}),
      ...(r.relationship_period ? { relationshipPeriod: r.relationship_period } : {}),
    });

    if (direction === 'parents' || direction === 'both') {
      out.push(
        ...handle
          .prepare<RelRow>(`SELECT * FROM ${LEI_RELATIONSHIP_TABLE} WHERE child_lei = ?`)
          .all(lei)
          .map(mapRel),
      );
    }
    if (direction === 'children' || direction === 'both') {
      out.push(
        ...handle
          .prepare<RelRow>(`SELECT * FROM ${LEI_RELATIONSHIP_TABLE} WHERE parent_lei = ?`)
          .all(lei)
          .map(mapRel),
      );
    }
    return out;
  }

  /** Hydrate multiple LEIs to name/jurisdiction/status, preserving order. */
  async getLeiEntitiesBatch(leis: string[]): Promise<LeiEntityRecord[]> {
    if (leis.length === 0) return [];
    const rows = await this.leiMirror.getByIds(leis);
    return rows.filter((r) => r.payload).map((r) => readLeiPayload(String(r.payload)));
  }

  /** Level 1 membership without reading entity payloads; batches stay below SQLite's bind limit. */
  async existingLeiEntities(leis: string[]): Promise<Set<string>> {
    const handle = await this.leiHandle();
    const found = new Set<string>();
    for (let offset = 0; offset < leis.length; offset += 500) {
      const batch = leis.slice(offset, offset + 500);
      const rows = handle
        .prepare<{ lei: string }>(
          `SELECT lei FROM ${LEI_ENTITY_TABLE} WHERE lei IN (${batch.map(() => '?').join(',')}) AND payload IS NOT NULL`,
        )
        .all(...batch);
      for (const row of rows) found.add(row.lei);
    }
    return found;
  }

  /** Whether either indexed end of a Level 2 relationship references this LEI. */
  async hasRelationshipReference(lei: string): Promise<boolean> {
    const handle = await this.leiHandle();
    return (
      handle
        .prepare(`SELECT 1 FROM ${LEI_RELATIONSHIP_TABLE} WHERE child_lei = ? LIMIT 1`)
        .get(lei) != null ||
      handle
        .prepare(`SELECT 1 FROM ${LEI_RELATIONSHIP_TABLE} WHERE parent_lei = ? LIMIT 1`)
        .get(lei) != null
    );
  }

  // ─── Sources / freshness ───────────────────────────────────────────────────

  /** Per-source record counts in the sanctions mirror. */
  async sourceCounts(): Promise<SourceStatus[]> {
    const handle = await this.designationHandle();
    const rows = handle
      .prepare<{ source: string; n: number }>(
        `SELECT source, COUNT(*) AS n FROM designation GROUP BY source`,
      )
      .all();
    const bySource = new Map(rows.map((r) => [r.source, r.n]));
    return SOURCE_CODES.map((code) => ({ code, recordCount: bySource.get(code) ?? 0 }));
  }

  /**
   * Sanctions mirror readiness and as-of, with each list's recorded harvest and
   * the last refresh ({@link sanctionsFreshness}), from one read of the sync
   * state: the as-of and the status describe the same moment as the rows.
   */
  async sanctionsReadiness(): Promise<MirrorReadiness & SanctionsFreshness> {
    const status = await this.designationMirror.status();
    return { ...this.toReadiness(status), ...(await this.freshnessAfter(status)) };
  }

  /**
   * Each sanctions list's last successful harvest and its document's date, and
   * the last refresh's status: what `sanctions_list_sources` reports beside
   * {@link sanctionsReadiness}. A list's values are those of the last run that
   * finished it, also while another run is in progress. Read on every call; the
   * rows change only as a run's index rebuild commits, and the run reads
   * `in_progress` until then (see {@link lastRefreshOf}).
   */
  async sanctionsFreshness(): Promise<SanctionsFreshness> {
    return this.freshnessAfter(await this.designationMirror.store.readState());
  }

  /**
   * {@link sanctionsFreshness} for `state`, which must have been read first: a
   * run commits its rows before its final state, so rows read after the state
   * that reports the run finished are that run's.
   */
  private async freshnessAfter(
    state: Pick<SyncState, 'startedAt' | 'status'>,
  ): Promise<SanctionsFreshness> {
    const handle = await this.designationHandle();
    const rows = handle
      .prepare<HarvestRow>(
        `SELECT source, harvested_at, published_at, attempt_started_at, attempt_status FROM ${SOURCE_HARVEST_TABLE}`,
      )
      .all();
    const bySource = new Map(rows.map((row) => [row.source, row]));
    return {
      lastRefresh: lastRefreshOf(state, bySource),
      sources: SOURCE_CODES.map((code) => {
        const row = bySource.get(code);
        if (!row?.harvested_at) return { code };
        return {
          code,
          lastHarvestedAt: row.harvested_at,
          ...(row.published_at ? { publishedAt: row.published_at } : {}),
        };
      }),
    };
  }

  /**
   * GLEIF mirror readiness + freshness, the Level 1 / Level 2 / reporting-exception
   * row counts, and whether the exceptions are loaded — a count of an unloaded
   * dataset is not a count of zero exceptions.
   */
  async leiReadiness(): Promise<
    MirrorReadiness & {
      entityCount: number;
      exceptionCount: number;
      exceptionsLoaded: boolean;
      relationshipCount: number;
    }
  > {
    const status = this.toReadiness(await this.leiMirror.status());
    const handle = await this.leiHandle();
    const count = (table: string) =>
      handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0;
    const state = await this.leiMirror.store.readState();
    const stateKey = `${state.completedAt ?? ''}|${state.checkpoint ?? ''}`;
    if (this.exceptionCountByState?.state !== stateKey) {
      this.exceptionCountByState = { state: stateKey, count: count(LEI_EXCEPTION_TABLE) };
    }
    return {
      ...status,
      entityCount: count(leiStoreSpec.table),
      relationshipCount: count(LEI_RELATIONSHIP_TABLE),
      exceptionCount: this.exceptionCountByState.count,
      exceptionsLoaded: parseGleifCheckpoint(state.checkpoint).repex !== undefined,
    };
  }

  private toReadiness(s: {
    ready: boolean;
    total?: number | undefined;
    completedAt?: string | undefined;
    status: string;
    error?: string | undefined;
  }): MirrorReadiness {
    return {
      ready: s.ready,
      total: s.total ?? 0,
      status: s.status,
      ...(s.completedAt ? { completedAt: s.completedAt } : {}),
      ...(s.error ? { error: s.error } : {}),
    };
  }

  private escapeLiteral(value: string): string {
    return value.replace(/'/g, "''");
  }

  /** Close both mirrors (lifecycle scripts / shutdown). */
  async close(): Promise<void> {
    await Promise.allSettled([this.designationMirror.close(), this.leiMirror.close()]);
  }
}

/**
 * The distinct leading-trigram blocking prefixes of a query's tokens, shared by
 * both fuzzy paths. Counted in code points, not UTF-16 code units: a code-unit
 * slice cuts a supplementary-plane letter (CJK Extension B, e.g. `𠀀`) in half,
 * and the lone surrogate reaches SQLite as U+FFFD, a `LIKE` pattern or FTS prefix
 * term that matches nothing. A token shorter than two code points blocks nothing. For BMP tokens
 * code points and code units coincide, so their prefixes are unchanged.
 */
function blockingPrefixes(tokens: readonly string[]): string[] {
  const prefixes = tokens
    .map((token) => [...token].slice(0, 3))
    .filter((codePoints) => codePoints.length >= 2)
    .map((codePoints) => codePoints.join(''));
  return [...new Set(prefixes)];
}

/** The FTS5 lookup of a blocking prefix in both name indexes: fold tokens and unsegmented-script suffixes. */
function prefixKey(prefix: string): string {
  return `{normalized suffix_terms} : "${prefix}"*`;
}

/** A deletion signature is an exact term, never an FTS prefix. */
function signatureKey(signature: string): string {
  return `signatures : "${signature}"`;
}

/**
 * How many distinctive tokens (off `FUZZY_STOPLIST`) a candidate must cover to
 * pass the token arm of the fuzzy gate: half the query's tokens, rounded up — so
 * a stoplisted token never lowers the bar — capped at distinct distinctive words
 * so repeated-word queries still admit records holding each word once. A query
 * with no stoplisted or repeated distinctive token keeps the plain half-coverage gate.
 */
function requiredCoverage(queryTokenCount: number, distinctDistinctiveCount: number): number {
  return Math.min(Math.ceil(queryTokenCount / 2), distinctDistinctiveCount);
}

/**
 * A token in a script written without word separators: its fold is one token
 * however many words it holds, so it is also indexed by its suffixes.
 */
const UNSEGMENTED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * Every proper suffix of two or more code points of each unsegmented-script
 * token in a folded name, space-separated — so a prefix lookup for `國際證`
 * reaches `交銀國際證券有限公司`. Empty for a name with no such token. Both name
 * indexes carry these terms, so both fuzzy paths block such names mid-token.
 */
function suffixTerms(normalized: string): string {
  const terms: string[] = [];
  for (const token of tokenize(normalized)) {
    if (!UNSEGMENTED_SCRIPT.test(token)) continue;
    const codePoints = [...token];
    for (let i = 1; i <= codePoints.length - 2; i++) terms.push(codePoints.slice(i).join(''));
  }
  return terms.join(' ');
}

// ─── GLEIF name index ────────────────────────────────────────────────────────

/** The inputs of a fuzzy LEI pass that scoring needs. */
interface LeiFuzzyArgs {
  minScore: number;
  normalizedQuery: string;
  queryTokens: string[];
}

/** One candidate name with the entity fields a match reports. */
interface LeiCandidateName {
  jurisdiction: string | null;
  legal_name: string;
  lei: string;
  name: string;
  name_type: string;
  status: string | null;
}

/** The columns every indexed resolution query reads: a name row and its entity. */
const LEI_NAME_SELECT = `SELECT n.rowid AS rowid, n.lei, n.name, n.normalized, n.name_type,
                e.legal_name, e.jurisdiction, e.status`;

/** A two-letter country code, as opposed to an ISO 3166-2 subdivision code. */
const COUNTRY_CODE = /^[A-Z]{2}$/;

/** Build a {@link LeiMatch} from an entity row and the one name it matched on. */
function leiMatch(
  entity: { jurisdiction: string | null; legal_name: string; lei: string; status: string | null },
  matchType: LeiMatch['matchType'],
  matched: { name: string; name_type: string },
): LeiMatch {
  return {
    lei: entity.lei,
    legalName: entity.legal_name,
    matchedName: matched.name,
    matchedNameType: matched.name_type,
    matchType,
    ...(entity.jurisdiction ? { jurisdiction: entity.jurisdiction } : {}),
    ...(entity.status ? { status: entity.status } : {}),
  };
}

/** Summarize a strict scan whose results already contain one match per LEI. */
function summarizeExcludedStrict(
  scan: BoundedScan<LeiMatch>,
): ResolveEntityResult['excludedStrict'] {
  if (scan.results.length === 0) return;
  const counts = new Map<string, number>();
  let missing = 0;
  for (const { status } of scan.results) {
    if (status === undefined) missing++;
    else counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return {
    count: scan.results.length,
    countBasis: scan.capped ? 'lower_bound' : 'exact',
    statuses: [
      ...[...counts]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([status, count]) => ({ status, count })),
      ...(missing ? [{ count: missing }] : []),
    ],
  };
}

/** Order an entity's name rows: the legal name first, then the order they were written. */
function compareNameRows(a: LeiNameRow, b: LeiNameRow): number {
  return (
    Number(a.name_type !== LEGAL_NAME_TYPE) - Number(b.name_type !== LEGAL_NAME_TYPE) ||
    a.rowid - b.rowid
  );
}

/**
 * The `jurisdiction_terms` term a jurisdiction filter matches (see
 * {@link jurisdictionTerms}): a country its `jc` term, which every subdivision
 * under it carries too; a subdivision its own `jx` term. Letters and digits only.
 */
function jurisdictionTerm(code: string): string {
  const term = code.toLowerCase().replace(/[^a-z0-9]/g, '');
  return `${COUNTRY_CODE.test(code) ? 'jc' : 'jx'}${term}`;
}

/** The FTS clause matching a {@link jurisdictionTerm} against `jurisdiction_terms`. */
function jurisdictionMatch(term: string): string {
  return `jurisdiction_terms : "${term}"`;
}

/**
 * The index terms of a legal jurisdiction: `jc<country>` and `jx<code>`, each one
 * whole unicode61 token. `US-CA` → `jcus jxusca`; `US` → `jcus jxus`. A country
 * code is two letters and a subdivision code longer, so no two codes share a `jx`
 * term, and `CA` never reaches `US-CA`.
 */
function jurisdictionTerms(code: string | undefined): string {
  if (!code) return '';
  const upper = code.toUpperCase();
  const country = upper.split('-')[0] ?? '';
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  return `jc${clean(country)} jx${clean(upper)}`;
}

/**
 * An entity's alternate names with their types. A record stored before names
 * were typed carries bare `otherNames` only; each reads as type unknown.
 */
function alternateNamesOf(entity: NormalizedLeiEntity): LeiAlternateName[] {
  return (
    entity.alternateNames ?? entity.otherNames.map((name) => ({ name, type: UNKNOWN_NAME_TYPE }))
  );
}

/**
 * Index an entity's legal name, then each alternate name, one row per distinct
 * fold — a name that folds to the legal name's (or an earlier one's) adds
 * nothing to retrieval, and the earlier row reports it. A name that folds to
 * nothing is skipped.
 */
function writeLeiNames(
  insert: SqliteStatement,
  entity: NormalizedLeiEntity,
  signatures: SqliteStatement,
): void {
  const jurisdiction = jurisdictionTerms(entity.jurisdiction);
  const seen = new Set<string>();
  for (const { name, type } of [
    { name: entity.legalName, type: LEGAL_NAME_TYPE },
    ...alternateNamesOf(entity),
  ]) {
    const normalized = fold(name);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    const { lastInsertRowid } = insert.run(
      entity.lei,
      name,
      normalized,
      type,
      suffixTerms(normalized),
      jurisdiction,
    );
    signatures.run(
      Number(lastInsertRowid),
      deletionSignatures(tokenize(normalized)).join(' '),
      jurisdiction,
    );
  }
}

/**
 * A stored entity payload in the current shape, whichever release wrote it.
 * GLEIF publishes `EntityStatus` on every record, so a payload without it was
 * stored before it and `successors` were read.
 */
function readLeiPayload(payload: string): LeiEntityRecord {
  const entity = JSON.parse(payload) as NormalizedLeiEntity;
  return {
    ...entity,
    alternateNames: alternateNamesOf(entity),
    entityStatusLoaded: entity.entityStatus !== undefined,
  };
}

/** What the name-index stamp is compared against: the GLEIF sync state's `completedAt`. */
function leiStateStamp(state: SyncState): string {
  return state.completedAt ?? '';
}

/** The state the name index was last recorded complete under, or undefined when it never was. */
function leiNameStamp(handle: SqliteHandle): string | undefined {
  return handle
    .prepare<{ stamp: string }>(`SELECT stamp FROM ${LEI_NAME_STAMP_TABLE} WHERE id = 1`)
    .get()?.stamp;
}

function writeLeiNameStamp(handle: SqliteHandle, stamp: string): void {
  handle
    .prepare(`INSERT OR REPLACE INTO ${LEI_NAME_STAMP_TABLE} (id, stamp) VALUES (1, ?)`)
    .run(stamp);
}

/** The state entity status and successors were last recorded loaded under, or undefined when never. */
function leiEntityStatusStamp(handle: SqliteHandle): string | undefined {
  return handle
    .prepare<{ stamp: string }>(`SELECT stamp FROM ${LEI_ENTITY_STATUS_STAMP_TABLE} WHERE id = 1`)
    .get()?.stamp;
}

function writeLeiEntityStatusStamp(handle: SqliteHandle, stamp: string): void {
  handle
    .prepare(`INSERT OR REPLACE INTO ${LEI_ENTITY_STATUS_STAMP_TABLE} (id, stamp) VALUES (1, ?)`)
    .run(stamp);
}

/** Derived GLEIF data serves requests only after a complete build for the typed-name stamp. */
function leiSignaturesIndexed(handle: SqliteHandle): boolean {
  const stamp = handle
    .prepare<{ stamp: string }>(`SELECT stamp FROM ${LEI_SIGNATURE_STAMP_TABLE} WHERE id = 1`)
    .get()?.stamp;
  const names = leiNameStamp(handle);
  return names !== undefined && stamp === `v1:${names}`;
}

function writeLeiSignatureStamp(handle: SqliteHandle, stamp: string): void {
  handle
    .prepare(`INSERT OR REPLACE INTO ${LEI_SIGNATURE_STAMP_TABLE}(id, stamp) VALUES (1, ?)`)
    .run(`v1:${stamp}`);
}

/**
 * A UN reference number as the UN list and the lists implementing it publish
 * one: a two-letter regime code, `e` (entity) or `i` (individual), a dot, and
 * the listing's number, which the UN pads to three digits and some EU records
 * do not (`LYi.028`, `LYi.28`). Keys longer than
 * {@link UN_REFERENCE_MAX_LENGTH} are never tested, so the pattern only reads a
 * key of a reference's size.
 */
const UN_REFERENCE = /^([a-z]{2}[ei]\.)([0-9]{1,8})$/i;
const UN_REFERENCE_MAX_LENGTH = 12;

/**
 * The key's other zero paddings when it is shaped like a UN reference number,
 * up to the UN's three digits (`LYi.0028` → `LYi.28`, `LYi.028`); none for any
 * other key, so an OFAC, EU, or UK reference number is never reinterpreted.
 */
function unReferencePaddings(key: string): string[] {
  const parts = key.length <= UN_REFERENCE_MAX_LENGTH ? UN_REFERENCE.exec(key) : null;
  if (!parts) return [];
  const [, prefix = '', digits = ''] = parts;
  const number = String(Number(digits));
  const forms = [number];
  for (let width = number.length + 1; width <= 3; width++) forms.push(number.padStart(width, '0'));
  return forms.filter((form) => form !== digits).map((form) => `${prefix}${form}`);
}

/** A designation row as the index rebuilds read it. */
interface DesignationPayloadRow {
  id: string;
  payload: string;
  primary_name: string;
}

/** Read corroborating details from the retained source record of each paged hit. */
function withScreeningDetails(handle: SqliteHandle, hits: ScreeningHit[]): ScreeningHit[] {
  if (hits.length === 0) return hits;
  const rows = handle
    .prepare<Pick<DesignationPayloadRow, 'id' | 'payload'>>(
      `SELECT id, payload FROM designation WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(hits.map((hit) => hit.designationId)));
  const payloads = new Map(
    rows.map((row) => [row.id, JSON.parse(row.payload) as DesignationPayload]),
  );
  return hits.map((hit) => {
    const payload = payloads.get(hit.designationId);
    if (!payload) return hit;
    const birthDates = payload.datesOfBirth.flatMap(({ date, circa }) =>
      date ? [{ date, ...(circa ? { circa } : {}) }] : [],
    );
    const addressCountries = new Set(
      payload.addresses.flatMap(({ country }) => (country ? [country] : [])),
    );
    return {
      ...hit,
      ...(birthDates.length ? { birthDates } : {}),
      ...(payload.nationalities.length ? { nationalities: payload.nationalities } : {}),
      ...(addressCountries.size ? { addressCountries: [...addressCountries] } : {}),
    };
  });
}

/**
 * Visit every stored designation with its parsed payload, in keyset slices of
 * {@link DESIGNATION_READ_SLICE} ordered by id, so only one slice of payloads is
 * resident at a time. Synchronous; the caller owns the transaction.
 */
function walkDesignations(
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

function prepareNameInsert(handle: SqliteHandle): SqliteStatement {
  return handle.prepare(
    `INSERT INTO ${NAME_TABLE} (designation_id, name, normalized, phonetic, name_type, suffix_terms, comparison_normalized, comparison_phonetic, signatures)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
}

function prepareIdentifierInsert(handle: SqliteHandle): SqliteStatement {
  return handle.prepare(
    `INSERT INTO ${IDENTIFIER_TABLE} (designation_id, category, key, type, value, country)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
}

/** Index a designation's primary name and aliases, primary first; a name that folds to nothing is skipped. */
function writeNames(
  insert: SqliteStatement,
  designationId: string,
  primaryName: string,
  aliases: readonly NameRecord[],
): void {
  for (const rec of [{ name: primaryName, nameType: 'primary' as const }, ...aliases]) {
    const normalized = fold(rec.name);
    if (!normalized) continue;
    const forms = comparisonForms(rec.name);
    const derived = forms.join(' ');
    insert.run(
      designationId,
      rec.name,
      normalized,
      doubleMetaphone(normalized),
      rec.nameType,
      suffixTerms(normalized),
      derived,
      doubleMetaphone(derived),
      deletionSignatures(forms.flatMap(tokenize)).join(' '),
    );
  }
}

/**
 * Rebuild the name index from scratch — dropped and recreated in the current
 * shape, so whatever shape or rows it held before — from every stored
 * designation, and record `stamp` as the run it was built after. The caller owns
 * the transaction.
 */
function rebuildNameIndex(handle: SqliteHandle, stamp: string): void {
  dropNameIndex(handle);
  ensureDesignationAuxSchema(handle);
  const insert = prepareNameInsert(handle);
  walkDesignations(handle, (row, payload) =>
    writeNames(insert, row.id, row.primary_name, payload.aliases),
  );
  writeNameIndexStamp(handle, stamp);
}

/** Stamp prefix for the current name-index build rules. */
const NAME_STAMP_VERSION = 'v2:';

/** The stamp the name index was last built under by this release or a later one, or undefined. */
function nameIndexStamp(handle: SqliteHandle): string | undefined {
  return handle
    .prepare<{ stamp: string }>(`SELECT stamp FROM ${NAME_INDEX_STAMP_TABLE} WHERE id = 1`)
    .get()?.stamp;
}

function writeNameIndexStamp(handle: SqliteHandle, stamp: string): void {
  handle
    .prepare(`INSERT OR REPLACE INTO ${NAME_INDEX_STAMP_TABLE} (id, stamp) VALUES (1, ?)`)
    .run(`${NAME_STAMP_VERSION}${stamp}`);
}

/** Index a designation's identifiers under their categories' keys; one that normalizes to nothing is skipped. */
function writeIdentifiers(
  insert: SqliteStatement,
  designationId: string,
  identifiers: readonly IdentifierRecord[],
): void {
  for (const identifier of identifiers) {
    const category = identifierCategory(identifier.type, identifier.value);
    const key = identifierKey(category, identifier.value);
    if (!key) continue;
    insert.run(
      designationId,
      category,
      key,
      identifier.type,
      identifier.value,
      identifier.country ?? null,
    );
  }
}

/**
 * The run a mirror's designation data came from, as the index stamps name it:
 * its `startedAt`, which every run records fresh and keeps through its final
 * state, so the rebuild a run ends with — taken while the run still reads
 * `in_progress` — names the run its final state describes. A state no run wrote
 * (a seeded mirror, {@link ScreeningService.markSanctionsReady}) is named by its
 * `completedAt`.
 */
function syncStamp(state: SyncState): string {
  return state.startedAt ?? `|${state.completedAt ?? ''}`;
}

/**
 * Whether `built`, an index stamp under the `version` build rules, records a
 * build for the run `state` describes. 0.7.0 stamped a run's indexes after its
 * final state as `startedAt|completedAt`, so a mirror it wrote names the same run
 * that way.
 */
function builtFor(built: string, version: string, state: SyncState): boolean {
  return (
    built === `${version}${syncStamp(state)}` ||
    built === `${version}${state.startedAt ?? ''}|${state.completedAt ?? ''}`
  );
}

/** Stamp prefix for the current identifier classification rules. */
const IDENTIFIER_STAMP_VERSION = 'v1:';

/** The stamp the identifier index was last built under, or undefined when it never was. */
function identifierStamp(handle: SqliteHandle): string | undefined {
  return handle
    .prepare<{ stamp: string }>(`SELECT stamp FROM ${IDENTIFIER_STAMP_TABLE} WHERE id = 1`)
    .get()?.stamp;
}

function writeIdentifierStamp(handle: SqliteHandle, stamp: string): void {
  handle
    .prepare(`INSERT OR REPLACE INTO ${IDENTIFIER_STAMP_TABLE} (id, stamp) VALUES (1, ?)`)
    .run(`${IDENTIFIER_STAMP_VERSION}${stamp}`);
}

/**
 * Record each list's result in a run under that run's `startedAt`. A harvested
 * list replaces its harvest time and publisher date; a failed one records only
 * the attempt, so both keep what its last success wrote. The caller owns the
 * transaction.
 */
function writeHarvestOutcomes(
  handle: SqliteHandle,
  outcomes: readonly HarvestOutcome[],
  startedAt: string | undefined,
): void {
  if (outcomes.length === 0) return;
  const harvested = handle.prepare(
    `INSERT INTO ${SOURCE_HARVEST_TABLE} (source, harvested_at, published_at, attempt_started_at, attempt_status) VALUES (?, ?, ?, ?, 'harvested') ON CONFLICT(source) DO UPDATE SET harvested_at = excluded.harvested_at, published_at = excluded.published_at, attempt_started_at = excluded.attempt_started_at, attempt_status = excluded.attempt_status`,
  );
  const failed = handle.prepare(
    `INSERT INTO ${SOURCE_HARVEST_TABLE} (source, attempt_started_at, attempt_status) VALUES (?, ?, 'failed') ON CONFLICT(source) DO UPDATE SET attempt_started_at = excluded.attempt_started_at, attempt_status = excluded.attempt_status`,
  );
  for (const outcome of outcomes) {
    if (outcome.status === 'harvested') {
      harvested.run(
        outcome.source,
        outcome.harvestedAt,
        outcome.publishedAt ?? null,
        startedAt ?? null,
      );
    } else {
      failed.run(outcome.source, startedAt ?? null);
    }
  }
}

/** A `source_harvest` row as stored. */
interface HarvestRow {
  attempt_started_at: string | null;
  attempt_status: 'failed' | 'harvested';
  harvested_at: string | null;
  published_at: string | null;
  source: string;
}

/**
 * The last refresh from the sync state, with the lists that failed in it when
 * any list's outcome was recorded under its `startedAt`.
 *
 * A run's index rebuild records its outcomes before the run writes `complete`
 * or `error` (see {@link ScreeningService.syncSanctions}), so the state reads as
 * recorded: `in_progress` until the rebuild has committed, and a final state
 * only beside that run's rows. An `error` with no row of the run is one whose
 * rebuild failed, or one an earlier release made, and names no list.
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
        return startedAt !== undefined && row?.attempt_started_at === startedAt ? row : undefined;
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

/** Rebuild the identifier index alone from the stored payloads. The caller owns the transaction. */
function rebuildIdentifierIndex(handle: SqliteHandle, stamp: string): void {
  handle.exec(`DELETE FROM ${IDENTIFIER_TABLE}`);
  const insert = prepareIdentifierInsert(handle);
  walkDesignations(handle, (row, payload) => writeIdentifiers(insert, row.id, payload.identifiers));
  writeIdentifierStamp(handle, stamp);
}

/**
 * True when the identifier index holds nothing although a stored designation
 * publishes an identifier — a mirror written before the index existed, or one
 * whose index was never built.
 */
function identifierIndexUnbuilt(handle: SqliteHandle): boolean {
  if (handle.prepare(`SELECT 1 FROM ${IDENTIFIER_TABLE} LIMIT 1`).get()) return false;
  return (
    handle
      .prepare(
        `SELECT 1 FROM designation WHERE json_array_length(payload, '$.identifiers') > 0 LIMIT 1`,
      )
      .get() !== undefined
  );
}

/** Rank for sorting match types (exact > strong > approximate). */
function matchRank(type: ScreeningHit['matchType']): number {
  return type === 'exact' ? 3 : type === 'strong' ? 2 : 1;
}

/**
 * Rank two admitted fuzzy candidates: raw score descending, then query-token
 * coverage descending, then fewer words covered by sound alone — of two equal
 * counts, spelling outranks sound. Shared by {@link ScreeningService.runFuzzy}
 * and {@link ScreeningService.rankFuzzy} so both surfaces order by the same
 * rule; only sanctions hits carry a sound count, so LEI matches order by score
 * and coverage alone.
 *
 * The score stays the primary key AND keeps its raw Jaro-Winkler value — coverage
 * is a separate real measurement that orders candidates, never a term blended into
 * the score. It earns the second key because `score` is a max over a whole-string
 * and a single best token-pair comparison, so every candidate sharing one exact
 * query token reports 1.0 regardless of how much of the rest of the query it
 * explains; without a second key those ties fall through to an identity key that
 * carries no quality signal at all.
 *
 * Callers append that identity key ({@link compareDesignationIdentity} / LEI) as
 * the terminal tie-break, which is what makes the order total — the precondition
 * offset pagination depends on.
 */
function compareFuzzyRank(
  a: { queryTokenCoverage?: QueryTokenCoverage; score?: number },
  b: { queryTokenCoverage?: QueryTokenCoverage; score?: number },
): number {
  return (
    (b.score ?? 0) - (a.score ?? 0) ||
    (b.queryTokenCoverage?.covered ?? 0) - (a.queryTokenCoverage?.covered ?? 0) ||
    // `phonetic` is absent when zero.
    (a.queryTokenCoverage?.phonetic ?? 0) - (b.queryTokenCoverage?.phonetic ?? 0)
  );
}

/** Compares digit runs by value, so `2677` sorts before `26079`. */
const ENTRY_ID_COLLATOR = new Intl.Collator('en', { numeric: true });

/** Numeric-aware ID order with a code-unit tie-break so zero-padded variants (`RUS0251`, `RUS251`) stay totally ordered. */
function compareNumericId(a: string, b: string): number {
  return ENTRY_ID_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

interface DesignationRelationshipJoinRow {
  direction: 'from' | 'to';
  entry_id: string;
  former: number;
  name: string;
  relationship_id: string;
  type: string;
}

/**
 * Deterministic order for bidirectional designation relationships:
 * `direction` (`from` before `to`), `former` (`false` before `true`),
 * `relation_type` ascending, numeric-aware `entryId`, and `relationship_id`.
 */
function compareDesignationRelationshipRows(
  a: DesignationRelationshipJoinRow,
  b: DesignationRelationshipJoinRow,
): number {
  return (
    (a.direction === b.direction ? 0 : a.direction === 'from' ? -1 : 1) ||
    a.former - b.former ||
    (a.type < b.type ? -1 : a.type > b.type ? 1 : 0) ||
    compareNumericId(a.entry_id, b.entry_id) ||
    compareNumericId(a.relationship_id, b.relationship_id)
  );
}

/**
 * The identity order every designation sort ends on: source in
 * {@link SOURCE_CODES} order, then entry ID by numeric collation, then entry ID
 * by code units. Numeric collation equates zero-padded variants (`RUS0251`,
 * `RUS251`); the last key separates them, keeping the order total for offset
 * pagination. It carries no match signal — it only fixes where tied candidates fall.
 */
export function compareDesignationIdentity(
  a: Pick<ScreeningHit, 'source' | 'sourceEntryId'>,
  b: Pick<ScreeningHit, 'source' | 'sourceEntryId'>,
): number {
  return (
    SOURCE_CODES.indexOf(a.source) - SOURCE_CODES.indexOf(b.source) ||
    compareNumericId(a.sourceEntryId, b.sourceEntryId)
  );
}

/** The six BIS/State CSL lists, whose multi-program strings join on `"; "`. */
const CSL_SOURCE_SET: ReadonlySet<SourceCode> = new Set(CSL_SOURCE_CODES);

/**
 * Exact case-insensitive match of one program element split per source's join
 * delimiter (`", "` on OFAC, `"; "` on CSL, whole trimmed value on EU/UK/UN).
 * Never matches prefixes or substrings.
 */
function programMatches(
  source: SourceCode,
  rawProgram: string | null,
  normalizedTarget: string,
): boolean {
  if (!rawProgram) return false;
  if (isOfacSource(source)) {
    return rawProgram.split(', ').some((part) => part.trim().toLowerCase() === normalizedTarget);
  }
  if (CSL_SOURCE_SET.has(source)) {
    return rawProgram.split('; ').some((part) => part.trim().toLowerCase() === normalizedTarget);
  }
  return rawProgram.trim().toLowerCase() === normalizedTarget;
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
export function groupOfacCopies<
  T extends Pick<ScreeningHit, 'source' | 'sourceEntryId' | 'sources'>,
>(ranked: readonly T[], absorb: (kept: T, other: T) => T = (kept) => kept): T[] {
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
 * different names or identifiers for the party. One query covers every hit;
 * `source` and every other field stay the reached record's.
 */
function completeOfacSources<T extends Pick<ScreeningHit, 'source' | 'sourceEntryId' | 'sources'>>(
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
        `SELECT id FROM designation WHERE id IN (SELECT value FROM json_each(?))`,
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

/** The selected lists in {@link SOURCE_CODES} order, each once; every list when none is named. */
function selectedSources(sources: readonly SourceCode[]): SourceCode[] {
  return sources.length > 0
    ? SOURCE_CODES.filter((code) => sources.includes(code))
    : [...SOURCE_CODES];
}

/**
 * Derive the GLEIF mirror's database path from the configured sanctions path by
 * inserting `.gleif` before the extension (`./data/sanctions.db` →
 * `./data/sanctions.gleif.db`). Keeps the two mirrors' sync-state independent.
 */
function gleifPath(sanctionsPath: string): string {
  const dot = sanctionsPath.lastIndexOf('.');
  const slash = Math.max(sanctionsPath.lastIndexOf('/'), sanctionsPath.lastIndexOf('\\'));
  return dot > slash
    ? `${sanctionsPath.slice(0, dot)}.gleif${sanctionsPath.slice(dot)}`
    : `${sanctionsPath}.gleif`;
}

/**
 * Read the GLEIF checkpoint the sync state stores as JSON (see {@link GleifCheckpoint}).
 * A mirror written before the checkpoint existed stores none, which reads as no
 * recorded load for any dataset — never as a guessed date.
 */
function parseGleifCheckpoint(stored: string | undefined): GleifCheckpoint {
  if (!stored) return {};
  const parsed = JSON.parse(stored) as Record<string, unknown>;
  const checkpoint: GleifCheckpoint = {};
  for (const dataset of ['lei2', 'rr', 'repex'] as const) {
    const value = parsed[dataset];
    if (typeof value === 'string') checkpoint[dataset] = value;
  }
  return checkpoint;
}

/**
 * A {@link SyncGenerator} that yields no pages — the GLEIF mirror's sync. GLEIF
 * data is ingested through the service's ingest methods, driven by the load and
 * refresh lifecycles in `gleif-sync.ts`, not through `runSync`.
 */
async function* emptySync(): AsyncGenerator<SyncPage> {
  yield* [];
}

// ─── Init / accessor ─────────────────────────────────────────────────────────

let _service: ScreeningService | undefined;

/** Initialize the screening service. Call from `createApp()` `setup()`. */
export function initScreeningService(_config?: AppConfig, _storage?: StorageService): void {
  _service = new ScreeningService(getServerConfig());
}

/** Access the screening service; throws if not initialized. */
export function getScreeningService(): ScreeningService {
  if (!_service) {
    throw new Error('ScreeningService not initialized — call initScreeningService() in setup()');
  }
  return _service;
}

/** Build a standalone instance (lifecycle scripts run outside createApp). */
export function buildScreeningService(): ScreeningService {
  return new ScreeningService(getServerConfig());
}

/** Reset — test isolation only. */
export function resetScreeningService(): void {
  _service = undefined;
}

/** Re-export ingester type for the sync wiring. */
export type { SanctionsIngester };

/** The framework logger, re-exported for lifecycle scripts. */
export { logger };
