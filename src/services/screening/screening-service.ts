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

import { setImmediate as nextTurn } from 'node:timers/promises';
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
import {
  addressIndexStale,
  prepareAddressInsert,
  rebuildAddressIndex,
  writeAddresses,
  writeAddressStamp,
} from '@/services/screening/address-index.js';
import { poolCandidates } from '@/services/screening/candidate-pool.js';
import { isListedIn } from '@/services/screening/country-codes.js';
import {
  type ListDesignationsOptions,
  type ListDesignationsResult,
  listDesignations,
} from '@/services/screening/designation-listing.js';
import {
  compareDesignationIdentity,
  compareNumericId,
  completeOfacSources,
  groupOfacCopies,
  selectedSources,
} from '@/services/screening/designation-parties.js';
import {
  type IdentifierTable,
  type IndexedIdentifierRow,
  identifierIndexStale,
  indexedIdentifier,
  matchingRows,
  prepareIdentifierInsert,
  rebuildIdentifierIndex,
  writeIdentifierStamp,
  writeIdentifiers,
} from '@/services/screening/identifier-index.js';
import {
  type IdentifierCategory,
  identifierProbes,
  mergeIdentifiers,
} from '@/services/screening/identifier-matching.js';
import {
  builtFor,
  DESIGNATION_READ_SLICE,
  type DesignationPayloadRow,
  indexStamp,
  syncStamp,
  walkDesignations,
} from '@/services/screening/index-build.js';
import {
  buildPartsFtsMatch,
  hasSeparateInitials,
  holdsEveryPart,
  letterPhrases,
  type NameOwner,
  type NamePart,
  type NameReading,
  partTexts,
  readName,
  romanizedFtsMatch,
  spellingsWithoutLegalForm,
} from '@/services/screening/name-reading.js';
import {
  compareCompletedName,
  compareNameMatch,
  matchName,
  type NameMatch,
  type PreparedName,
  prepareName,
  type SoundKey,
  soundKeys,
} from '@/services/screening/name-scoring.js';
import {
  compareRemovals,
  countRemovals,
  markUnreadable,
  NOT_LISTED_NOW,
  newestUpload,
  readRemovalCoverage,
  readRemovals,
  rebuildRemovalNames,
  recordPublications,
  removalsOfEntry,
  sameNameEntries,
  storeChangeFile,
  toRemovedEntry,
  unreadPublications,
} from '@/services/screening/ofac-removal-store.js';
import {
  createSanctionsSync,
  type DeferredColumns,
  type DeferredDesignationFields,
  type HarvestOutcome,
  type PreviousHarvest,
} from '@/services/screening/sanctions-ingest.js';
import {
  ADDRESS_FTS_TABLE,
  ADDRESS_PLACE_TABLE,
  ADDRESS_TABLE,
  createLeiNameNormalizedIndex,
  DESIGNATION_RELATIONSHIP_TABLE,
  DESIGNATION_TABLE,
  designationAuxSchemaIncomplete,
  designationStoreSpec,
  dropNameIndex,
  ensureDesignationAuxSchema,
  ensureLeiAuxSchema,
  hasLeiNameNormalizedIndex,
  IDENTIFIER_TABLE,
  LEI_ADDRESS_PLACE_STAMP_TABLE,
  LEI_ADDRESS_PLACE_TABLE,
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
  OFAC_REMOVAL_IDENTIFIER_TABLE,
  OFAC_REMOVAL_NAME_FTS_TABLE,
  OFAC_REMOVAL_NAME_TABLE,
  OFAC_REMOVAL_TABLE,
} from '@/services/screening/schema.js';
import {
  readHarvestStates,
  readLocalCopyStamp,
  readSanctionsFreshness,
  type SanctionsFreshness,
  type SourceHarvestState,
  writeHarvestOutcomes,
} from '@/services/screening/source-harvest.js';
import {
  buildFtsMatch,
  comparisonForms,
  deletionSignatures,
  doubleMetaphone,
  fold,
  hasOtherScriptLetter,
  tokenize,
} from '@/services/screening/text-matching.js';
import type {
  AddressRecord,
  DesignationPayload,
  DesignationRelationship,
  EntityType,
  GleifCheckpoint,
  IdentifierRecord,
  LeiAlternateName,
  LeiEntityRecord,
  LeiMatch,
  LeiRelationshipChange,
  MatchMode,
  NameRecord,
  NormalizedDesignation,
  NormalizedDesignationRelationship,
  NormalizedLeiEntity,
  NormalizedLeiRelationship,
  NormalizedReportingException,
  OfacChangeFile,
  OfacPublication,
  RemovalCoverage,
  RemovedEntry,
  RemovedIdentifierMatch,
  RemovedNameMatch,
  ReportingExceptionChange,
  ScreeningHit,
  SourceCode,
} from '@/services/screening/types.js';
import {
  isOfacSource,
  LEGAL_NAME_TYPE,
  neededToScreen,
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
  /** True when a strict pass settled no selected list and a full fuzzy pass ran. */
  fuzzyFallbackTriggered: boolean;
  /**
   * The selected lists the fuzzy pass or the romanized read searched, in
   * {@link SOURCE_CODES} order; absent when neither ran. Every selected list in
   * fuzzy mode or after a strict pass that settled none; otherwise the lists
   * strict found nothing on or reached only by reading letters as a legal form
   * (`S.A.` as `SA`), plus the UK and UN lists for a query holding a letter
   * outside the Latin script, whose candidates are kept only when they give every
   * own word of the query a word of its own, or, beside a strict hit that may be a
   * company, when a company's whole name is inside the query, except on a list a
   * screen needs when no such list settled — and, for a query with a
   * romanization, every other list strict found something on, whose names are
   * kept only when one of their forms holds a whole romanized word for each
   * native word.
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
  /**
   * The strict candidates an active registration-status filter hides, when it leaves
   * no strict candidate, or leaves none of that exact name and hides one.
   */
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
  /** Ends a lookup of several values between two of them. */
  signal?: AbortSignal;
  sources: SourceCode[];
  /**
   * The category to probe, or `any`. `other` reaches the non-document labels
   * alone — the entity cross-reference's LEI and registration-number lookups.
   */
  type: IdentifierCategory | 'any';
  /** One identifier, or a list looked up together, whose matches then say which of it they answer. */
  value: string | readonly string[];
}

/** One designation that publishes an identifier matching the lookup. */
export interface IdentifierHit {
  entityType: EntityType;
  /** Every stored identifier of this designation that matched, as published. */
  matchedIdentifiers: IdentifierRecord[];
  /** The values of a list this designation matched, as given. Absent when one identifier was looked up. */
  matchedValues?: string[];
  primaryName: string;
  program?: string;
  /** The list whose record every other field describes. */
  source: SourceCode;
  sourceEntryId: string;
  /** Every selected list the hit's party is on — see {@link ScreeningHit.sources}. */
  sources: SourceCode[];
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

/** The tables one exact search reads: the listed designations, or the entries OFAC has removed. */
interface Corpus {
  entries: string;
  identifiers: IdentifierTable;
  /** {@link NAME_JOIN_COLUMNS}, or what stands in for them. */
  nameColumns: string;
  nameFts: string;
  names: string;
}

const LISTED: Corpus = {
  entries: DESIGNATION_TABLE,
  identifiers: IDENTIFIER_TABLE,
  nameColumns: NAME_JOIN_COLUMNS,
  nameFts: NAME_FTS_TABLE,
  names: NAME_TABLE,
};

const REMOVED: Corpus = {
  entries: OFAC_REMOVAL_TABLE,
  identifiers: OFAC_REMOVAL_IDENTIFIER_TABLE,
  nameColumns: `n.designation_id, n.name, n.normalized, n.name_type,
       d.source, d.source_entry_id, d.entity_type, d.primary_name,
       d.program, d.designation_date, NULL AS reference_number, NULL AS un_reference_number`,
  nameFts: OFAC_REMOVAL_NAME_FTS_TABLE,
  names: OFAC_REMOVAL_NAME_TABLE,
};

/** Internal row shape from the `designation_identifier` join used by the identifier lookup. */
interface IdentifierJoinRow extends IndexedIdentifierRow {
  designation_id: string;
  entity_type: string;
  primary_name: string;
  program: string | null;
  source: string;
  source_entry_id: string;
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
 * Floor on distinct designations a word must appear in to count as common: beside
 * another word it says little of which party is meant. Proportional above 50,000
 * designations via {@link COMMON_DESIGNATION_SHARE} (200 on 11 lists, 206 on 17),
 * keeping alias-inflated brands (`gazprom`, `vtb`) rare while keeping `oil`,
 * `energy`, `group`, and `construction` common.
 */
const COMMON_WORD_NAMES = 200;

/** Distinct-designation share above which a sanctions word is common (206 on 51,359 designations). */
const COMMON_DESIGNATION_SHARE = 1 / 250;

/**
 * Floor on distinct designations a word must appear in to count as broad: more
 * common than a distinctive brand (`gazprom`, `vtb`), less common than a generic
 * commercial word (`oil`, `group`). Proportional above 40,000 designations via
 * {@link BROAD_DESIGNATION_SHARE} (105 on 11 core lists, 129 on 17), so words
 * like `security`, `logistics`, and `gas` do not block an exact company beside
 * them while `huawei` and `aircraft` stay above places and common words.
 */
const BROAD_WORD_NAMES = 100;

/** Distinct-designation share above which a sanctions word is broad (129 on 51,359 designations). */
const BROAD_DESIGNATION_SHARE = 1 / 400;

/** Fewest distinct records carrying a standalone address segment before it counts as a place. */
const MIN_ADDRESS_PLACE_COUNT = 5;

/** An alphabetic-only folded address token (no digits, so street numbers and postal codes drop). */
const ADDRESS_ALPHA_TOKEN = /^\p{L}+$/u;

/**
 * Street, building, unit, district, and commercial terms excluded from address-derived
 * place extraction so `Ground Floor`, `Haidian District`, and `Ajeltake Road` never
 * register as cities or countries.
 */
const ADDRESS_NON_PLACE_WORDS: ReadonlySet<string> = new Set([
  'airport',
  'apartment',
  'apt',
  'av',
  'ave',
  'avenida',
  'avenue',
  'bank',
  'barrio',
  'basement',
  'bldg',
  'blk',
  'block',
  'blvd',
  'boulevard',
  'box',
  'building',
  'bulvar',
  'business',
  'calle',
  'center',
  'centre',
  'colonia',
  'commercial',
  'complex',
  'corp',
  'court',
  'dist',
  'district',
  'dr',
  'drive',
  'edificio',
  'estate',
  'fifth',
  'financial',
  'first',
  'fl',
  'flat',
  'floor',
  'fourth',
  'fracc',
  'free',
  'garden',
  'gardens',
  'ground',
  'highway',
  'house',
  'hwy',
  'inc',
  'industrial',
  'lane',
  'llc',
  'ln',
  'lobby',
  'ltd',
  'mansion',
  'market',
  'mezzanine',
  'naberezhnaya',
  'office',
  'park',
  'per',
  'pereulok',
  'piso',
  'plaza',
  'ploshchad',
  'premises',
  'prospekt',
  'rd',
  'rm',
  'road',
  'room',
  'rue',
  'second',
  'section',
  'shosse',
  'sq',
  'square',
  'ste',
  'str',
  'strasse',
  'street',
  'suite',
  'terrace',
  'third',
  'tower',
  'towers',
  'trade',
  'trading',
  'ul',
  'ulitsa',
  'unit',
  'via',
  'way',
  'workshop',
  'workshops',
  'zone',
]);

/**
 * Directional and demonym qualifiers that appear as standalone comma segments in
 * inverted-comma country formatting (`Korea, North`, `Virgin Islands, British`,
 * `Korea, South`). Excluded only from 1-word segments so genuine 2-word places
 * (`North Korea`, `South Africa`, `South Sudan`, `North Kivu`, `British Columbia`)
 * stay intact.
 */
const ADDRESS_STANDALONE_QUALIFIERS: ReadonlySet<string> = new Set([
  'american',
  'british',
  'dutch',
  'east',
  'french',
  'north',
  'palestinian',
  'south',
  'west',
]);

/**
 * How many differently named companies, vessels, and aircraft have to hold a word before
 * two letters beside it read as an acronym. Entries would count one ship once per list:
 * KELLY GRACE, on three, made the initials of an `E.P. Kelly` the `EP-` of 148 aircraft.
 * With three names, 13 of 200 common English surnames read as a company's, against 26 when
 * one company is enough and 6 when ten entries are asked for. Of 595 queries that write a
 * listed two-letter word as separate letters beside another word (`S.K. Singapore`), 412
 * find it, as many as with no minimum, against 319 with ten entries.
 */
const COMPANY_WORD_NAMES = 3;

/** The same share of the GLEIF names, counted from its entities, on a mirror large enough. */
const COMMON_LEI_WORD_SHARE = 1 / 500;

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
 * distinct own-word prefixes in the order their words appear, up to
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

/** A bounded strict LEI scan: its ordered results plus whether the bound bound. */
interface BoundedScan<T> {
  /** True when a read hit {@link LEI_STRICT_SCAN_BOUND}, making `results` an incomplete set. */
  capped: boolean;
  results: T[];
}

/** An approximate match beside the count that ranks it, which is dropped before a result is returned. */
interface Ranked<T> {
  readonly match: T;
  /** How the name it matched on measures. */
  readonly name: NameMatch;
}

/** A fuzzy pass: its hits plus whether the candidate bound cut its pool. */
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
  /**
   * SQLite's `data_version` when the designation indexes were last checked
   * ({@link designationHandle}); null before the first check.
   */
  private designationIndexesCheckedAt: number | null = null;
  private leiAuxReady = false;
  /** True during a full GLEIF golden-copy load so incremental place updates defer to the bulk rebuild. */
  private leiBulkLoading = false;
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
        previousHarvest: (source) => this.previousHarvest(source),
        replaceRelationships: (source, relationships) =>
          this.replaceDesignationRelationships(source, relationships),
        storedDeferredFields: (ids) => this.storedDeferredFields(ids),
        storedDesignationCount: (source) => this.storedDesignationCount(source),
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
   * store's `migrations` (see `schema.ts`), so it is applied here, idempotently,
   * by a check that runs on first use and again whenever another process has
   * committed to the file since the last one.
   *
   * SQLite's `data_version` tells: it moves when another connection commits and
   * never for this connection's own writes. A check that ran only once would miss
   * an earlier release opening the file beside this process: it rebuilds the
   * identifier index in its own shape, and lookups would silently return fewer
   * matches. The value is read before the check and recorded after it, so a
   * commit that lands in between is seen by the next call.
   *
   * The check rebuilds the identifier index from the stored payloads,
   * which hold every identifier, when the index was not built from the data now
   * stored or under the current rules ({@link identifierIndexStale}): a release
   * before the index existed (0.2.0) writes designations and the name index but
   * never touches the identifier index, so a mirror it wrote — or synced after a
   * rollback — would otherwise answer identifier lookups from missing or stale
   * rows, and for a screening aid an empty answer reads as a clearance. The
   * index carries its rules' version and the run it was built for
   * ({@link syncStamp}), read before any DDL runs, since an earlier release's
   * table lacks columns that DDL indexes. During a sync, an index on the current
   * version serves until the rebuild the run ends with, which stamps both
   * indexes before the run's final state commits: a check after a finished run
   * finds them built for it, and a stamp naming another run follows a failed
   * rebuild, a rollback, or an earlier release.
   *
   * The name index follows the same rule, under its own stamp, which only this
   * release and later ones write. An earlier release reads `name_fts` alone and
   * writes names without the suffix terms fuzzy blocking reads, so a mirror it
   * wrote, or wrote to after a rollback, carries no stamp or a stale one, and the
   * check rebuilds the whole name index and its FTS indexes from the stored
   * designations. Both rebuilds share one transaction with creating any part of
   * either index that is missing, before any screen reads it.
   */
  private async designationHandle(): Promise<SqliteHandle> {
    const raw = await this.designationMirror.raw();
    const dataVersion = raw
      .prepare<{ data_version: number }>('PRAGMA data_version')
      .get()?.data_version;
    if (dataVersion !== this.designationIndexesCheckedAt) {
      const state = await this.designationMirror.store.readState();
      const stale = () => ({
        addresses: addressIndexStale(raw, state),
        identifiers: identifierIndexStale(raw, state),
        names: nameIndexStale(raw, state),
      });
      const due = stale();
      /**
       * A check that has to write takes the write lock before it reads. Two
       * processes checking one file then queue, and the second finds the first's
       * stamp or column; a transaction that read first would fail on that commit
       * the moment it wrote. A check with nothing to write takes no lock.
       */
      const mode =
        due.addresses || due.identifiers || due.names || designationAuxSchemaIncomplete(raw)
          ? 'immediate'
          : 'deferred';
      const {
        addresses: addressesRebuilt,
        identifiers: identifiersRebuilt,
        names: namesRebuilt,
      } = raw.transaction(() => {
        const now = stale();
        if (now.identifiers) rebuildIdentifierIndex(raw, state);
        if (now.addresses) rebuildAddressIndex(raw, state);
        if (!now.identifiers && !now.addresses) ensureDesignationAuxSchema(raw);
        if (now.names) rebuildNameIndex(raw, syncStamp(state));
        return now;
      }, mode);
      if (namesRebuilt) {
        logger.info(
          'Sanctions mirror — name index rebuilt from the stored designations',
          requestContextService.createRequestContext({ operation: 'mirror.nameIndexRebuild' }),
        );
      }
      if (identifiersRebuilt) {
        logger.info(
          'Sanctions mirror — identifier index rebuilt from the stored designations',
          requestContextService.createRequestContext({ operation: 'mirror.identifierBackfill' }),
        );
      }
      if (addressesRebuilt) {
        logger.info(
          'Sanctions mirror — address index rebuilt from the stored designations',
          requestContextService.createRequestContext({ operation: 'mirror.addressBackfill' }),
        );
      }
      this.designationIndexesCheckedAt = dataVersion ?? null;
    }
    return raw;
  }

  /**
   * Open the GLEIF mirror's raw handle, ensuring the auxiliary tables exist first.
   *
   * A mirror that holds no entity yet has its name index complete by definition,
   * and every write from here on keeps it so, so the first open records that
   * build. A mirror an earlier release populated gains the tables empty and no
   * record: its index is built by the next golden-copy load (`mirror init`).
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
        writeLeiAddressPlaceStamp(raw, stamp);
      }
      this.leiAuxReady = true;
    }
    return raw;
  }

  /** The sanctions designation mirror (for the mirror commands). */
  get designations(): Mirror {
    return this.designationMirror;
  }

  /** The GLEIF entity mirror (for the mirror commands). */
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
   * `mirror init`, `mirror refresh`, and the HTTP refresh cron.
   *
   * @throws The sync's failure (one error naming every source that failed, or the
   *   caller's abort), or the rebuild's own failure, which replaces it.
   */
  syncSanctions(mode: SyncMode, signal: AbortSignal): Promise<SyncResult> {
    return this.designationMirror.runSync({ mode, signal });
  }

  /**
   * True once a refresh has harvested every list, or each one that is
   * {@link neededToScreen} has a harvest on record. A run records its harvests with
   * its index rebuild, so a first load that is still running is not ready.
   */
  async sanctionsReady(): Promise<boolean> {
    if (await this.designationMirror.ready()) return true;
    const { sources } = await this.sanctionsFreshness();
    return sources.every(({ code, lastHarvestedAt }) => lastHarvestedAt || !neededToScreen(code));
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
      const readExisting = handle.prepare<{ payload: string }>(
        `SELECT payload FROM designation WHERE id = ?`,
      );
      const deleteNames = handle.prepare(`DELETE FROM ${NAME_TABLE} WHERE designation_id = ?`);
      const insertName = prepareNameInsert(handle);
      const deleteIdentifiers = handle.prepare(
        `DELETE FROM ${IDENTIFIER_TABLE} WHERE designation_id = ?`,
      );
      const insertIdentifier = prepareIdentifierInsert(handle);
      const deleteAddresses = handle.prepare(
        `DELETE FROM ${ADDRESS_TABLE} WHERE designation_id = ?`,
      );
      const insertAddress = prepareAddressInsert(handle);
      const placeDelta = prepareAddressPlaceDelta(handle, ADDRESS_PLACE_TABLE);

      for (const d of designations) {
        const existing = readExisting.get(d.id);
        const oldPlaces =
          existing != null
            ? designationAddressPlaces(
                (JSON.parse(existing.payload) as DesignationPayload).addresses,
              )
            : undefined;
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
        deleteAddresses.run(d.id);
        writeAddresses(insertAddress, d.id, d.payload.addresses);
        applyAddressPlaceDelta(
          placeDelta,
          oldPlaces,
          designationAddressPlaces(d.payload.addresses),
        );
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

  /** How many designations `source` currently stores. */
  async storedDesignationCount(source: SourceCode): Promise<number> {
    const handle = await this.designationHandle();
    return (
      handle
        .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM designation WHERE source = ?')
        .get(source)?.n ?? 0
    );
  }

  /** What `source`'s last successful harvest recorded that its next one compares with. */
  async previousHarvest(source: SourceCode): Promise<PreviousHarvest> {
    const { sources } = await this.sanctionsFreshness();
    const { publishedAt, regulationCheck } = sources.find(({ code }) => code === source) ?? {};
    const localCopy = readLocalCopyStamp(await this.designationHandle(), source);
    return {
      ...(publishedAt ? { publishedAt } : {}),
      ...(localCopy ? { localCopy } : {}),
      ...(regulationCheck ? { regulationCheck } : {}),
    };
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
        `DROP TRIGGER ${NAME_TABLE}_supplement_ai; DROP TRIGGER ${NAME_TABLE}_supplement_ad; DROP TRIGGER ${ADDRESS_TABLE}_ai; DROP TRIGGER ${ADDRESS_TABLE}_ad;`,
      );
      handle.exec(
        `DELETE FROM ${NAME_TABLE}; DELETE FROM ${IDENTIFIER_TABLE}; DELETE FROM ${ADDRESS_TABLE}; DELETE FROM ${ADDRESS_PLACE_TABLE};`,
      );
      const insertName = prepareNameInsert(handle);
      const insertIdentifier = prepareIdentifierInsert(handle);
      const insertAddress = prepareAddressInsert(handle);
      const placeCounts = new Map<string, number>();
      walkDesignations(handle, (row, payload) => {
        writeNames(insertName, row.id, row.primary_name, payload.aliases);
        writeIdentifiers(insertIdentifier, row.id, payload.identifiers);
        writeAddresses(insertAddress, row.id, payload.addresses);
        addAddressPlaceCounts(placeCounts, designationAddressPlaces(payload.addresses));
      });
      writeAddressPlaces(handle, ADDRESS_PLACE_TABLE, placeCounts);
      handle.exec(
        `INSERT INTO ${NAME_SUPPLEMENT_FTS_TABLE}(${NAME_SUPPLEMENT_FTS_TABLE}) VALUES ('rebuild'); INSERT INTO ${ADDRESS_FTS_TABLE}(${ADDRESS_FTS_TABLE}) VALUES ('rebuild');`,
      );
      ensureDesignationAuxSchema(handle);
      writeIdentifierStamp(handle, stamp);
      writeAddressStamp(handle, stamp);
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
      const trackPlaces = !this.leiBulkLoading && leiAddressPlacesIndexed(handle);
      const readOldAddresses = trackPlaces
        ? handle.prepare<{ legal_address: string | null; headquarters_address: string | null }>(
            `SELECT legal_address, headquarters_address FROM ${leiStoreSpec.table} WHERE lei = ?`,
          )
        : undefined;
      const placeDelta = trackPlaces
        ? prepareAddressPlaceDelta(handle, LEI_ADDRESS_PLACE_TABLE)
        : undefined;
      for (const e of entities) {
        const oldRow = readOldAddresses?.get(e.lei);
        const oldPlaces =
          oldRow != null
            ? extractAddressPlaces([
                oldRow.legal_address ?? undefined,
                oldRow.headquarters_address ?? undefined,
              ])
            : undefined;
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
        if (placeDelta) {
          applyAddressPlaceDelta(
            placeDelta,
            oldPlaces,
            extractAddressPlaces([e.legalAddress, e.headquartersAddress]),
          );
        }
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
   * sets this automatically; the fixture-seed and rebuild paths call it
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
    const handle = await this.leiHandle();
    const signaturesIndexed = leiSignaturesIndexed(handle);
    const placesIndexed = options.namesIndexed !== true && leiAddressPlacesIndexed(handle);
    this.leiBulkLoading = false;
    const completedAt = new Date().toISOString();
    await this.leiMirror.store.writeState({
      status: 'complete',
      completedAt,
      total,
      ...(Object.keys(kept).length > 0 ? { checkpoint: JSON.stringify(kept) } : {}),
    });
    if (indexed) {
      writeLeiNameStamp(handle, completedAt);
      if (signaturesIndexed) writeLeiSignatureStamp(handle, completedAt);
      if (placesIndexed) writeLeiAddressPlaceStamp(handle, completedAt);
    }
    if (statusLoaded) writeLeiEntityStatusStamp(handle, completedAt);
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
   * `lei_name`; a no-op once built. Run by the mirror commands and the fixture
   * seed — never on open or by a request, since on full GLEIF it reads every name.
   */
  async indexLeiExactNames(): Promise<void> {
    createLeiNameNormalizedIndex(await this.leiHandle());
  }

  /** Build typed GLEIF deletion signatures and address places in bounded slices, out of band. */
  async indexLeiFuzzyNames(): Promise<void> {
    const handle = await this.leiHandle();
    const stamp = leiNameStamp(handle);
    if (stamp === undefined || !(await this.leiNamesIndexed())) return;
    if (!leiSignaturesIndexed(handle)) {
      handle.transaction(() => {
        handle.exec(
          `DELETE FROM ${LEI_SIGNATURE_TABLE}; DELETE FROM ${LEI_SIGNATURE_STAMP_TABLE};`,
        );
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
    await this.indexLeiAddressPlaces();
  }

  /** Build GLEIF address-place counts in bounded slices, out of band; commit the stamp atomically. */
  async indexLeiAddressPlaces(): Promise<void> {
    const handle = await this.leiHandle();
    const stamp = leiNameStamp(handle);
    if (stamp === undefined || !(await this.leiNamesIndexed()) || leiAddressPlacesIndexed(handle)) {
      return;
    }
    const read = handle.prepare<{
      lei: string;
      legal_address: string | null;
      headquarters_address: string | null;
    }>(
      `SELECT lei, legal_address, headquarters_address FROM ${leiStoreSpec.table} WHERE lei > ? ORDER BY lei LIMIT ${DESIGNATION_READ_SLICE}`,
    );
    const placeCounts = new Map<string, number>();
    let cursor = '';
    for (;;) {
      const rows = read.all(cursor);
      if (rows.length === 0) break;
      for (const row of rows) {
        addAddressPlaceCounts(
          placeCounts,
          extractAddressPlaces([
            row.legal_address ?? undefined,
            row.headquarters_address ?? undefined,
          ]),
        );
        cursor = row.lei;
      }
    }
    handle.transaction(() => {
      handle.exec(
        `DELETE FROM ${LEI_ADDRESS_PLACE_TABLE}; DELETE FROM ${LEI_ADDRESS_PLACE_STAMP_TABLE};`,
      );
      writeAddressPlaces(handle, LEI_ADDRESS_PLACE_TABLE, placeCounts, MIN_ADDRESS_PLACE_COUNT);
      writeLeiAddressPlaceStamp(handle, stamp);
    });
  }

  /** True when the exact-name index {@link indexLeiExactNames} builds exists. */
  async leiExactNamesIndexed(): Promise<boolean> {
    return hasLeiNameNormalizedIndex(await this.leiHandle());
  }

  /**
   * True when the typo index {@link indexLeiFuzzyNames} builds covers the names
   * stored now. Without it a company search still runs, but misses a name whose
   * first three letters are misspelled.
   */
  async leiFuzzyNamesIndexed(): Promise<boolean> {
    return leiSignaturesIndexed(await this.leiHandle());
  }

  /** True when the GLEIF address-place index covers the entities stored now. */
  async leiAddressPlacesIndexed(): Promise<boolean> {
    return leiAddressPlacesIndexed(await this.leiHandle());
  }

  /**
   * Record that a GLEIF golden-copy load has started: the checkpoint is cleared, so
   * a load that never finishes leaves nothing for a refresh to apply deltas onto.
   * `completedAt` and `total` are durable in the store, so the mirror stays ready —
   * and queryable — on its last completed load while this one runs.
   */
  async beginLeiLoad(): Promise<void> {
    this.leiBulkLoading = true;
    await this.leiMirror.store.writeState({
      status: 'in_progress',
      startedAt: new Date().toISOString(),
    });
  }

  /** Clear the bulk-load flag after a golden-copy load ends or aborts. */
  endLeiLoad(): void {
    this.leiBulkLoading = false;
  }

  /**
   * Load a synthetic fixture into both mirrors, build the exact-name index as the
   * mirror commands do, and mark them ready, reporting exceptions and entity status
   * recorded as loaded. For tests and a quick local smoke run — NOT the real corpus, which
   * loads via `mirror init`. Without `changeFiles` the mirror reads as one that has loaded
   * no OFAC removals.
   */
  async seedFixtures(fixtures: {
    changeFiles?: readonly OfacChangeFile[];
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
    if (fixtures.changeFiles) {
      await this.recordChangePublications(
        fixtures.changeFiles.map(({ publicationId, publishedDate }) => ({
          publicationId,
          uploadedAt: `${publishedDate}T00:00:00`,
        })),
        new Date().toISOString(),
      );
      for (const file of fixtures.changeFiles) await this.ingestChangeFile(file);
    }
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
   * the same form (`legal-forms`). A fuzzy pass adds Jaro-Winkler + phonetic
   * scoring against the per-alias index: over every selected list in fuzzy mode,
   * or in strict mode when no strict hit settles one ({@link runStrict}), and otherwise
   * over just the lists strict found nothing on or reached only by reading letters
   * as a legal form — and the UK and UN lists either way for a query holding a
   * letter outside the Latin script — keeping the candidates that give every own
   * word of the query a word of its own, by spelling or by sound, and, beside a
   * strict hit that reads as a company, those that are a company's whole name inside
   * the query (see {@link ScreenNameResult.fuzzySources}). Beside them, a strict screen of a
   * query with a romanization reads every other list strict found something on
   * for the names holding a whole romanized word for each native word
   * ({@link runRomanizedRead}).
   */
  async screenName(opts: ScreenNameOptions, ctx: Context): Promise<ScreenNameResult> {
    const normalizedQuery = fold(opts.query);
    const queryTokens = tokenize(normalizedQuery);
    const handle = await this.designationHandle();
    const offset = opts.offset ?? 0;

    const selected = selectedSources(opts.sources);
    const sourceFilter = this.sourceFilterClause(selected);
    const typeFilter = this.typeFilterClause(opts.entityType);

    // Step 1+2: exact-normalized, then strict all-tokens-present (FTS5 AND), a
    // legal form matching any spelling of the same form.
    const { hits: strictHits, settledSources } = this.runStrict(handle, LISTED, {
      normalizedQuery,
      query: opts.query,
      sourceFilter,
      typeFilter,
    });

    // The lists step 3 searches. Explicit fuzzy searches every selected list, and
    // so does strict when no strict hit settles any of them. Otherwise strict is
    // completed list by list: one fuzzy pass over the lists no strict hit settles.
    // The pass pools each list on its own (see runFuzzy), so a list's candidates
    // never depend on which other lists were selected. The internal
    // cross-reference screens (autoFallback false) search none.
    //
    // A strict hit settles its list, unless it was reached only by reading letters
    // as a legal form (see runStrict), and except the UK and UN lists for a query
    // holding a letter of another script (see NATIVE_NAME_COMPLETED). The folded
    // query is the one strict read.
    const otherScript = hasOtherScriptLetter(normalizedQuery);
    const settled = new Set(
      [...settledSources].filter((code) => !(otherScript && NATIVE_NAME_COMPLETED.has(code))),
    );
    const fuzzySources =
      queryTokens.length === 0
        ? []
        : opts.matchMode === 'fuzzy'
          ? selected
          : opts.autoFallback === false
            ? []
            : selected.filter((code) => !settled.has(code));
    // A completion beside a settled list keeps the candidates that give every
    // own word of the query a word of its own, by spelling or by sound — the
    // fuzzy analogue of strict's all-tokens rule: the same name, spelled
    // differently, on a list strict missed. Beside a company it also keeps one listed
    // by a shorter name (see companySources). Hits that only read letters as a legal
    // form leave the pass whole: `Tupolev AS` meets `Tupolev, a. s.`, and the Tupolev
    // listed as a public joint stock company holds no word for `as`.
    const completion = opts.matchMode === 'strict' && settledSources.size > 0;
    // A settled list completes a list that a screen needs (see neededToScreen) only when
    // it is one of them. `Myanma Gems Enterprise (MGE)`, which Canada prints, must not hide
    // the `Myanma Gems Enterprise` of OFAC and the EU: a strict hit on another list never
    // narrows the search of the needed ones. Loading that list can still move what they
    // answer, since how common a word is, and whether it is a company's, is counted over
    // every loaded list.
    const neededSettled = [...settledSources].some(neededToScreen);
    const completed = new Set(
      completion ? fuzzySources.filter((code) => neededSettled || !neededToScreen(code)) : [],
    );
    // Where a company is also found by its whole name inside the query: on a list searched
    // in full, and on a completed one beside a strict hit that reads as a company. Without
    // it `Sberbank of Russia`, which OFAC lists, reads as if the EU listed no `Sberbank`.
    // Beside a person, a vessel, or an aircraft it would add companies that share a word
    // (`YAFI JSC` for `David Yafi`), and a list with a strict hit needs no shorter name.
    const strictSources = new Set(strictHits.map(({ source }) => source));
    const strictCompany = completed.size > 0 && this.reachesCompany(handle, opts.query, strictHits);
    const companySources = new Set(
      opts.entityType === 'any' || mayBeCompany(opts.entityType)
        ? fuzzySources.filter(
            (code) => !completed.has(code) || (strictCompany && !strictSources.has(code)),
          )
        : [],
    );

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
    // Prepared once, and only for a pass that runs: it reads the name index.
    let screened: Record<NameOwner, PreparedName> | undefined;
    const queries = () => (screened ??= this.readScreened(handle, opts));
    const fuzzy =
      fuzzySources.length > 0
        ? this.runFuzzy(handle, {
            queries: queries(),
            queryTokens,
            sources: fuzzySources,
            typeFilter,
            minScore,
            completed,
            companySources,
            includeJoined: opts.entityType !== 'person',
          })
        : undefined;
    const romanizedHits =
      romanizedSources.length > 0
        ? this.runRomanizedRead(handle, {
            queries: queries(),
            queryTokens,
            sources: romanizedSources,
            typeFilter,
            minScore,
            strictIds: new Set(strictHits.map((hit) => hit.designationId)),
          })
        : undefined;
    // The two passes search disjoint lists; their approximate hits rank as one set. When
    // every one of those lists was completed, the names that account for the whole query
    // go first. Beside a list searched in full, the order is the full search's.
    const order = completion && neededSettled ? compareCompletedName : compareNameMatch;
    const approximate = [...(fuzzy?.hits ?? []), ...(romanizedHits ?? [])]
      .sort((a, b) => order(a.name, b.name) || compareDesignationIdentity(a.match, b.match))
      .map(({ match }) => match);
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
   * The listings of a company whose list prints its name without the legal form: `name`
   * equals one of their names but for a form that `name` has and theirs lacks, and they
   * are of `country`, an ISO code ({@link isListedIn}). Each is a strong hit. The country
   * is what makes the name enough: of the pairs in GLEIF alike in this way, about 97 in
   * 100 are two companies (a Dutch `Albatross B.V.` and Russia's `Albatross`). It is not
   * enough for an alias that is a {@link SHORT_ACRONYM}.
   *
   * For the entity cross-reference, whose names nearly always carry a form. The strict
   * pass does not make these matches, and `sanctions_screen_name`, which has no country
   * to go by, returns the same listings as approximate.
   */
  async screenNameWithoutLegalForm(name: string, country: string): Promise<ScreeningHit[]> {
    const spellings = spellingsWithoutLegalForm(readName(name, 'entity'));
    if (spellings.length === 0) return [];
    const handle = await this.designationHandle();
    const rows = handle
      .prepare<NameJoinRow & { payload: string }>(
        `SELECT ${NAME_JOIN_COLUMNS}, d.payload
         FROM ${NAME_TABLE} n
         JOIN ${DESIGNATION_TABLE} d ON d.id = n.designation_id
         WHERE n.normalized IN (SELECT value FROM json_each(?))
           AND d.entity_type IN ('organization', 'unknown')
         ORDER BY n.rowid`,
      )
      .all(JSON.stringify(spellings));
    const byDesignation = new Map<string, ScreeningHit>();
    for (const row of rows) {
      if (byDesignation.has(row.designation_id)) continue;
      if (row.name !== row.primary_name && SHORT_ACRONYM.test(row.normalized)) continue;
      const listing = {
        payload: JSON.parse(row.payload) as DesignationPayload,
        program: row.program,
        source: row.source as SourceCode,
      };
      if (isListedIn(country, listing)) {
        byDesignation.set(row.designation_id, this.rowToHit(row, 'strong'));
      }
    }
    const parties = groupOfacCopies([...byDesignation.values()].sort(compareDesignationIdentity));
    return completeOfacSources(handle, parties, SOURCE_CODES);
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

  /** The SQL predicate restricting a read to one entity type, records that publish none included. */
  private typeFilterClause(entityType: EntityType | 'any'): string {
    // entityType is enum-constrained at the tool boundary; escape at the SQL sink
    // anyway so the service stays injection-safe for any future caller that
    // reaches it without re-validating (matches the jurisdiction handling below).
    return entityType === 'any'
      ? ''
      : ` AND d.entity_type IN ('${this.escapeLiteral(entityType)}', 'unknown')`;
  }

  /**
   * Strict pass over `corpus`: every name holding every query token, exact (normalized
   * equality) or strong; every name one of whose legal-form readings ({@link readName})
   * holds every token of one of the query's, strong — a legal form present in any
   * spelling of the same form; and every name matching the space-collapsed folded query
   * (`REPLACE(normalized, ' ', '')`), strong, so a spacing-only variant (`Ansar Allah`
   * ↔ `Ansarallah`, `Gazpromneft` ↔ `GAZPROM NEFT`, `陈 志` ↔ `陈志`) is never hidden
   * when another hit settles the list. Unbounded — the most common token on the lists
   * reaches 6,940 of 102,467 alias rows — so the set it returns is the whole strict set.
   *
   * `settledSources` are the lists whose strict hits need no completion: those with
   * a hit that holds without reading letters as a form. `SA` meets `S.A.` as the
   * company form, but may be a person's initials: `SA Lebedev` reaches an institute
   * named after S.A. Lebedev, which must not hide the Sergei Anatolyevich Lebedev on
   * the same list.
   */
  private runStrict(
    handle: SqliteHandle,
    corpus: Corpus,
    args: {
      normalizedQuery: string;
      query: string;
      sourceFilter: string;
      typeFilter: string;
    },
  ): { hits: ScreeningHit[]; settledSources: Set<SourceCode> } {
    const settledSources = new Set<SourceCode>();
    // Every query token, against `name_fts`, which holds fold tokens alone: the
    // suffix and phonetic terms live in the blocking index and never widen a strict hit.
    const match = buildFtsMatch(args.normalizedQuery);
    if (!match) return { hits: [], settledSources };

    // FTS over the name index; join back to name + designation.
    const namesMatching = handle.prepare<NameJoinRow>(
      `SELECT ${corpus.nameColumns}
       FROM ${corpus.nameFts} f
       JOIN ${corpus.names} n ON n.rowid = f.rowid
       JOIN ${corpus.entries} d ON d.id = n.designation_id
       WHERE ${corpus.nameFts} MATCH ?${args.sourceFilter}${args.typeFilter}`,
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
      settledSources.add(hit.source);
    }

    // Then the names that hold every part of the query but spell one otherwise: a
    // legal form in another spelling, or separate letters joined (see `name-reading`).
    // Whether letters are initials turns on whose name it is, so the query and the
    // name are read alike, both as a person's or both as anything else's.
    // Designations the query's own tokens already reached keep that hit as is.
    const queries = {
      person: readName(args.query, 'person'),
      entity: readName(args.query, 'entity'),
    };
    const meets = (name: NameReading, owner: NameOwner) => {
      const held = partTexts(name);
      return queries[owner].parts.every(({ text }) => held.has(text));
    };
    /**
     * Whether they meet without reading separate letters as a form or as 2-letter
     * initials, on either side. Checked both under `'person'` (so an organization
     * named after initials, `A.S. Yakovlev Works`, still meets `S. Yakovlev Works`)
     * and under `ownersOf(row.entity_type)` (so a non-form 3+ letter dotted acronym,
     * `S.M.G.`, settles its list while `S.A.` / `a. s.` / `V.V.` stay unsettled).
     */
    const inWords = ({ parts }: NameReading) =>
      parts.every(
        (part) => !part.spelledInLetters && !(part.kind === 'letter' && part.tokenCount > 1),
      );
    const queryInWords = {
      person: inWords(queries.person),
      entity: inWords(queries.entity),
    };
    const widened = buildPartsFtsMatch(queries.entity);
    for (const row of widened ? namesMatching.all(widened) : []) {
      const held = byDesignation.has(row.designation_id);
      const source = row.source as SourceCode;
      if (held && settledSources.has(source)) continue;
      const owners = ownersOf(row.entity_type);
      const readings: Partial<Record<NameOwner, NameReading>> = {};
      const readingOf = (owner: NameOwner) => {
        readings[owner] ??= readName(row.name, owner, row.normalized);
        return readings[owner];
      };
      const matchesInWords = (owner: NameOwner) => {
        if (!queryInWords[owner]) return false;
        const name = readingOf(owner);
        return inWords(name) && meets(name, owner);
      };
      const withoutLetters =
        matchesInWords('person') ||
        owners.some((owner) => owner !== 'person' && matchesInWords(owner));
      if (withoutLetters) settledSources.add(source);
      if (held) continue;
      if (withoutLetters || owners.some((owner) => meets(readingOf(owner), owner))) {
        byDesignation.set(row.designation_id, this.rowToHit(row, 'strong'));
      }
    }

    // Finally, names whose folded letters match the query once spaces are removed
    // (`Ansar Allah` ↔ `Ansarallah`, `Sber Bank` ↔ `SBERBANK`, `陈 志` ↔ `陈志`).
    // Runs after literal FTS and legal-form widening so an earlier `exact` or
    // `strong` hit stays intact, never collapses separate single-letter initials on
    // a `person` record (`V. V. Kozlov` vs `VV Kozlov`, `A.S. Rustom`), and settles
    // a list only when both sides satisfy `inWords` under the entity reading so
    // dotted forms (`Tupolev, a. s.`, `VOICE OF EUROPE S.R.O.`) stay unsettled.
    const compact = args.normalizedQuery.replaceAll(' ', '');
    const compactMatching = handle.prepare<NameJoinRow>(
      `SELECT ${corpus.nameColumns}
       FROM ${corpus.names} n
       JOIN ${corpus.entries} d ON d.id = n.designation_id
       WHERE REPLACE(n.normalized, ' ', '') = ?${args.sourceFilter}${args.typeFilter}
       ORDER BY n.rowid`,
    );
    let queryHasInitials: boolean | undefined;
    for (const row of compactMatching.all(compact)) {
      const held = byDesignation.has(row.designation_id);
      const source = row.source as SourceCode;
      if (held && settledSources.has(source)) continue;
      if (row.entity_type === 'person') {
        queryHasInitials ??= hasSeparateInitials(args.query, args.normalizedQuery);
        if (queryHasInitials || hasSeparateInitials(row.name, row.normalized)) continue;
      }
      const withoutLetters =
        queryInWords.entity && inWords(readName(row.name, 'entity', row.normalized));
      if (withoutLetters) settledSources.add(source);
      if (held) continue;
      byDesignation.set(row.designation_id, this.rowToHit(row, 'strong'));
    }

    // Exact hits first, then strong; designation identity breaks same-band ties.
    // Identity is the total order pagination needs — without it, tied hits fall back
    // to incidental row-arrival/Map-insertion order and pages could overlap or drop rows.
    const hits = [...byDesignation.values()].sort(
      (a, b) => matchRank(b.matchType) - matchRank(a.matchType) || compareDesignationIdentity(a, b),
    );
    return { hits, settledSources };
  }

  /**
   * Fuzzy pass over the name index. The query's own words block its candidates
   * ({@link blockingWords}): a word's prefix reaches the names with a word, or an
   * unsegmented-script suffix, that opens with it (Volkov/Volkow), and its phonetic
   * key the names with a word of that key (Mohammed/Muhammad), whose Jaro-Winkler
   * is low. Forms and articles key no block; their prefixes only narrow one that
   * did not fit. Each list in `sources` is pooled on its own, so its pool depends
   * on the query, the list, and the type filter alone, never on table order or on
   * which other lists were selected.
   *
   * {@link matchName} admits and measures each candidate. One from a list in
   * `completed` is kept only when every own word of the query has a word of its own
   * in the name (`NameMatch.complete`): the same name, spelled otherwise. On a list in
   * `companySources`, completed or not, so is a company's whole name inside the query
   * (`NameMatch.wholeCompanyName`).
   */
  private runFuzzy(
    handle: SqliteHandle,
    args: {
      companySources: ReadonlySet<SourceCode>;
      completed: ReadonlySet<SourceCode>;
      includeJoined: boolean;
      queries: Record<NameOwner, PreparedName>;
      minScore: number;
      queryTokens: string[];
      sources: SourceCode[];
      typeFilter: string;
    },
  ): FuzzyPass<Ranked<ScreeningHit>> {
    const { queries } = args;
    const { published, romanized, beside, joined } = blockingWords(
      queries,
      args.queryTokens,
      args.includeJoined,
    );
    const blockingKeys = [
      ...nameBlocks(published, joined),
      ...phoneticKeys(published).map((key) => `phonetic : "${key}"`),
    ];
    const partners = blockingPrefixes(beside).map(prefixKey);
    const supplementary = [...published, ...romanized];
    const supplementKeys = [
      ...blockingPrefixes(supplementary).map((prefix) => `comparison_normalized : "${prefix}"*`),
      ...phoneticKeys(supplementary).map((key) => `comparison_phonetic : "${key}"`),
      ...deletionSignatures(supplementary).map(signatureKey),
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

    // Pooling only seeds candidates; `matchName` decides admission. Every admitted
    // name counts, since a cut here would leave scored matches no offset could
    // reach, and the best-ranked name of a designation stands for it.
    const soundKey = soundKeys();
    const byDesignation = new Map<string, Ranked<ScreeningHit>>();
    for (const row of rows) {
      const completion = args.completed.has(row.source as SourceCode);
      const match = this.matchRow(queries, row, args.minScore, soundKey, {
        allowCompany: args.companySources.has(row.source as SourceCode),
        completion,
      });
      if (!match) continue;
      keepBest(
        byDesignation,
        row.designation_id,
        { match: this.approximateHit(row, match, args.queryTokens.length), name: match },
        completion ? compareCompletedName : compareNameMatch,
      );
    }
    return { hits: [...byDesignation.values()], poolBounded };
  }

  /**
   * The romanized read: on each list in `sources`, every name holding every part of
   * the query's romanization, by exact spelling ({@link holdsEveryPart}). It is
   * strict's rule over romanizations: no prefix, no similarity, no sound, so
   * `integral` never reaches `international`. Unbounded, like strict, so it never
   * makes a count a lower bound. `Мэр Мер`, romanized `mer mer`, is two words and
   * asks for two.
   *
   * A name it returns is `approximate`, scored as the fuzzy pass scores one. A
   * designation in `strictIds` keeps its strict hit.
   */
  private runRomanizedRead(
    handle: SqliteHandle,
    args: {
      queries: Record<NameOwner, PreparedName>;
      minScore: number;
      queryTokens: string[];
      sources: SourceCode[];
      strictIds: ReadonlySet<string>;
      typeFilter: string;
    },
  ): Ranked<ScreeningHit>[] {
    const { queries } = args;
    // The parentheses hold every word to the one column, each form of a name joined.
    const rows = handle
      .prepare<NameJoinRow & { rowid: number }>(
        `SELECT n.rowid AS rowid, ${NAME_JOIN_COLUMNS}
         FROM ${NAME_SUPPLEMENT_FTS_TABLE} f
         CROSS JOIN ${NAME_TABLE} n ON n.rowid = f.rowid
         CROSS JOIN designation d ON d.id = n.designation_id
         WHERE ${NAME_SUPPLEMENT_FTS_TABLE} MATCH ?${this.sourceFilterClause(args.sources)}${args.typeFilter}`,
      )
      .all(`comparison_normalized : (${romanizedFtsMatch(queries.person.reading)})`)
      .sort((a, b) => a.rowid - b.rowid);

    const soundKey = soundKeys();
    const byDesignation = new Map<string, Ranked<ScreeningHit>>();
    for (const row of rows) {
      if (args.strictIds.has(row.designation_id)) continue;
      // Read as a person's on both sides, so that each letter is a word to hold.
      const name = readName(row.name, 'person', row.normalized);
      const holds = holdsEveryPart(queries.person.reading, name);
      const match = holds && this.matchRow(queries, row, args.minScore, soundKey);
      if (!match) continue;
      keepBest(byDesignation, row.designation_id, {
        match: this.approximateHit(row, match, args.queryTokens.length),
        // It holds every part, whichever of its readings measures it.
        name: { ...match, complete: true },
      });
    }
    return [...byDesignation.values()];
  }

  /**
   * The screened name, prepared for the approximate passes. A type filter says how it
   * reads two letters written apart: a person's initials, or the acronym of anything
   * else. Without one, the rest of the name does ({@link writesInitials}).
   */
  private readScreened(
    handle: SqliteHandle,
    { entityType, query }: ScreenNameOptions,
  ): Record<NameOwner, PreparedName> {
    const totalDesignations =
      handle.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM designation').get()?.n ?? 0;
    const broadLimit = Math.max(
      BROAD_WORD_NAMES,
      Math.ceil(totalDesignations * BROAD_DESIGNATION_SHARE),
    );
    const commonLimit = Math.max(
      COMMON_WORD_NAMES,
      Math.ceil(totalDesignations * COMMON_DESIGNATION_SHARE),
    );
    return readQuery(
      query,
      (word) => this.wordFrequency(handle, word, broadLimit, commonLimit),
      (readings) =>
        entityType === 'any' || entityType === 'unknown'
          ? writesInitials(readings, (word) => this.isCompanyWord(handle, word))
          : entityType === 'person',
      (word) => isAddressPlace(handle, word),
      (first, second) => isAddressPlacePair(handle, first, second),
    );
  }

  /**
   * Frequency tier of `word` by distinct designations, as published or romanized.
   * Checks `broadLimit` first so distinctive words (the common case) stop after one lookup.
   */
  private wordFrequency(
    handle: SqliteHandle,
    word: NamePart,
    broadLimit: number,
    commonLimit: number,
  ): WordFrequency {
    const expr = heldAs(word);
    if (!holdManyDesignations(handle, expr, broadLimit)) return 'distinctive';
    return holdManyDesignations(handle, expr, commonLimit) ? 'common' : 'broad';
  }

  /**
   * Whether the strict hits show `query` to be a company's name: one is an organization,
   * or one is untyped and its name has a legal form or the query a word that companies
   * hold ({@link isCompanyWord}). The lists that type no party print people too, and a
   * surname is often a company's whole name (`LLC SMITH` for `Wayne P. Smith`).
   */
  private reachesCompany(
    handle: SqliteHandle,
    query: string,
    strictHits: readonly ScreeningHit[],
  ): boolean {
    if (strictHits.some(({ entityType }) => entityType === 'organization')) return true;
    const untyped = strictHits.filter(({ entityType }) => entityType === 'unknown');
    return (
      untyped.some(({ entityType, matchedName }) =>
        ownersOf(entityType).some((owner) => namesCompany(readName(matchedName, owner))),
      ) ||
      (untyped.length > 0 &&
        holdsWord(readName(query, 'entity'), (word) => this.isCompanyWord(handle, word)))
    );
  }

  /**
   * Whether {@link COMPANY_WORD_NAMES} or more differently named companies, vessels, and
   * aircraft hold `word`, and more such entries than people's do, as published or
   * romanized. An entry counts once, under its primary name, however many of its names
   * hold the word, since the EU publishes one company's name in many languages. An entry
   * without a type counts for neither.
   */
  private isCompanyWord(handle: SqliteHandle, word: NamePart): boolean {
    const held = handle
      .prepare<{ companies: number | null; names: number; people: number | null }>(
        `SELECT COUNT(DISTINCT CASE WHEN entity_type NOT IN ('person', 'unknown')
                                    THEN normalized_name END) AS names,
                SUM(entity_type NOT IN ('person', 'unknown')) AS companies,
                SUM(entity_type = 'person') AS people
         FROM designation
         WHERE id IN (
           SELECT n.designation_id
           FROM ${NAME_SUPPLEMENT_FTS_TABLE} f
           CROSS JOIN ${NAME_TABLE} n ON n.rowid = f.rowid
           WHERE ${NAME_SUPPLEMENT_FTS_TABLE} MATCH ?
         )`,
      )
      .get(heldAs(word));
    return (held?.names ?? 0) >= COMPANY_WORD_NAMES && (held?.companies ?? 0) > (held?.people ?? 0);
  }

  /**
   * The best match of a listed name, read as each kind of name it may be. A `completion`
   * keeps it only when it accounts for the whole query, or else, where `allowCompany`
   * lets it, the reading as a company whose whole name is in the query.
   */
  private matchRow(
    queries: Record<NameOwner, PreparedName>,
    row: NameJoinRow,
    minScore: number,
    soundKey: SoundKey,
    { allowCompany = false, completion = false } = {},
  ): NameMatch | undefined {
    const readings = ownersOf(row.entity_type).map((owner) =>
      readName(row.name, owner, row.normalized),
    );
    const matches: NameMatch[] = [];
    for (const reading of readings.some(namesCompany) ? readings.slice(0, 1) : readings) {
      // An untyped listing may be a company. Only its entity reading qualifies.
      const company =
        allowCompany &&
        (row.entity_type === 'organization' ||
          (row.entity_type === 'unknown' && reading.owner === 'entity'));
      const match = matchName(
        queries[reading.owner],
        prepareName(reading),
        minScore,
        soundKey,
        company ? 'company' : 'other',
      );
      if (match) matches.push(match);
    }
    if (!completion) return bestMatch(matches);
    const best = bestMatch(matches.filter((match) => !match.wholeCompanyNameAlone));
    return best?.complete ? best : bestMatch(matches.filter((match) => match.wholeCompanyName));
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
  private approximateHit(row: NameJoinRow, match: NameMatch, queryWords: number): ScreeningHit {
    const hit = this.rowToHit(row, 'approximate');
    hit.score = Number(match.score.toFixed(4));
    hit.queryTokenCoverage = {
      covered: match.covered,
      total: queryWords,
      ...(match.phonetic > 0 ? { phonetic: match.phonetic } : {}),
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
   * the rebuild its run ends with drops its identifier rows. A list of values makes
   * one such answer, a hit naming in `matchedValues` those that reached it.
   */
  async screenIdentifier(opts: ScreenIdentifierOptions): Promise<IdentifierHit[]> {
    const handle = await this.designationHandle();
    const selected = selectedSources(opts.sources);
    const byDesignation = await this.matchIdentifiers(
      handle,
      LISTED,
      opts,
      this.sourceFilterClause(selected),
    );
    // Each OFAC file is refreshed on its own, so one record can publish an
    // identifier, or a mark on one, that the other does not hold yet.
    const parties = groupOfacCopies(
      [...byDesignation.values()].sort(compareDesignationIdentity),
      absorbMatch,
    );
    return completeOfacSources(handle, parties, selected);
  }

  /**
   * {@link matchIdentifier} for one value, or for each of a list with the matches
   * joined by record, so that a party's two OFAC records still fold into one hit when
   * different values reached them. Each value of a list is read on its own: one
   * statement for them all passes SQLite's limit on expression depth. The reads are
   * synchronous, so between two of them the event loop turns, which lets other
   * requests run and `signal` arrive.
   */
  private async matchIdentifiers(
    handle: SqliteHandle,
    corpus: Corpus,
    { signal, type, value }: ScreenIdentifierOptions,
    filter: string,
  ): Promise<Map<string, IdentifierHit>> {
    if (typeof value === 'string') return this.matchIdentifier(handle, corpus, type, value, filter);
    const byDesignation = new Map<string, IdentifierHit>();
    for (const one of value) {
      await nextTurn();
      signal?.throwIfAborted();
      for (const [id, match] of this.matchIdentifier(handle, corpus, type, one, filter)) {
        const hit = { ...match, matchedValues: [one] };
        const held = byDesignation.get(id);
        byDesignation.set(id, held ? absorbMatch(held, hit) : hit);
      }
    }
    return byDesignation;
  }

  /**
   * The entries of `corpus` that publish an identifier equal to the value, by their
   * record ID, each with every identifier of its own that matched.
   */
  private matchIdentifier(
    handle: SqliteHandle,
    corpus: Corpus,
    type: ScreenIdentifierOptions['type'],
    value: string,
    filter: string,
  ): Map<string, IdentifierHit> {
    const byDesignation = new Map<string, IdentifierHit>();
    const probes = identifierProbes(value, type);
    if (probes.length === 0) return byDesignation;
    const matching = matchingRows(probes, corpus.identifiers);
    const rows = handle
      .prepare<IdentifierJoinRow>(
        `SELECT i.designation_id, i.type, i.value, i.country, i.validity, i.note,
                i.issue_date, i.issue_date_circa, i.valid_from, i.expiration_date, i.expiration_date_circa,
                d.source, d.source_entry_id, d.entity_type, d.primary_name, d.program
         FROM ${corpus.identifiers} i
         JOIN ${corpus.entries} d ON d.id = i.designation_id
         WHERE i.rowid IN (${matching.sql})${filter}
         ORDER BY i.rowid`,
      )
      .all(...matching.params);

    for (const row of rows) {
      const matched = indexedIdentifier(row);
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
    return byDesignation;
  }

  // ─── Entries OFAC has removed ──────────────────────────────────────────────

  /** The latest upload time of any change file known here; undefined when none is known. */
  async newestChangeUpload(): Promise<string | undefined> {
    return newestUpload(await this.designationHandle());
  }

  /** Add the change files OFAC's archive lists, those not yet known as unread — see {@link recordPublications}. */
  async recordChangePublications(
    publications: readonly OfacPublication[],
    listedAt: string,
  ): Promise<void> {
    recordPublications(await this.designationHandle(), publications, listedAt);
  }

  /** The change files still to be read, in the order to read them — see {@link unreadPublications}. */
  async unreadChangeFiles(): Promise<number[]> {
    return unreadPublications(await this.designationHandle());
  }

  /** Record that a change file could not be read. It stays unread, and is tried again last. */
  async markChangeFileUnreadable(publicationId: number): Promise<void> {
    markUnreadable(await this.designationHandle(), publicationId, new Date().toISOString());
  }

  /** Store a change file's removals and mark the file read, all or nothing — see {@link storeChangeFile}. */
  async ingestChangeFile(file: OfacChangeFile): Promise<void> {
    storeChangeFile(await this.designationHandle(), file, new Date().toISOString());
  }

  /** How much of OFAC's change archive has been read, for what a result says of its removals. */
  async removalCoverage(): Promise<RemovalCoverage> {
    return readRemovalCoverage(await this.designationHandle());
  }

  /** How many entry IDs OFAC has removed and does not list now. */
  async removalCount(): Promise<number> {
    return countRemovals(await this.designationHandle());
  }

  /**
   * The entries removed from the selected OFAC lists whose name the strict pass
   * matches ({@link runStrict}): `exact` or `strong`, never by similarity. Exact
   * first, then the latest removal, then entry ID; `total` counts them before
   * `limit`. Empty when no OFAC list is selected. An empty result says nothing until
   * {@link removalCoverage} is read beside it.
   */
  async screenRemovedName(opts: {
    entityType: EntityType | 'any';
    limit: number;
    query: string;
    sources: SourceCode[];
  }): Promise<{ matches: RemovedNameMatch[]; total: number }> {
    const lists = selectedSources(opts.sources).filter(isOfacSource);
    if (lists.length === 0) return { matches: [], total: 0 };
    const handle = await this.designationHandle();
    const { hits } = this.runStrict(handle, REMOVED, {
      normalizedQuery: fold(opts.query),
      query: opts.query,
      sourceFilter: this.removalFilterClause(lists),
      typeFilter: this.typeFilterClause(opts.entityType),
    });
    const removals = readRemovals(
      handle,
      hits.map((hit) => hit.designationId),
    );
    const matched = hits.flatMap(({ designationId, matchedName, matchedNameType, matchType }) => {
      const removal = removals.get(designationId);
      return removal ? [{ ...removal, matchedName, matchedNameType, matchType }] : [];
    });
    const ranked = groupOfacCopies(
      matched.sort(
        (a, b) => matchRank(b.matchType) - matchRank(a.matchType) || compareRemovals(a, b),
      ),
    );
    return {
      matches: ranked.slice(0, opts.limit).map((match) => ({
        ...toRemovedEntry(match, this.config.ofacChangesUrl),
        matchedName: match.matchedName,
        matchedNameType: match.matchedNameType,
        matchType: match.matchType === 'exact' ? 'exact' : 'strong',
      })),
      total: ranked.length,
    };
  }

  /**
   * The entries removed from the selected OFAC lists that published an identifier
   * equal to `value`, or to one of its list, as {@link screenIdentifier} compares them.
   * Latest removal first, then entry ID. Empty when no OFAC list is selected; read
   * {@link removalCoverage} beside it, as for {@link screenRemovedName}.
   */
  async screenRemovedIdentifier(opts: ScreenIdentifierOptions): Promise<RemovedIdentifierMatch[]> {
    const lists = selectedSources(opts.sources).filter(isOfacSource);
    if (lists.length === 0) return [];
    const handle = await this.designationHandle();
    const filter = this.removalFilterClause(lists);
    const hits = await this.matchIdentifiers(handle, REMOVED, opts, filter);
    const removals = readRemovals(handle, [...hits.keys()]);
    const matched = [...hits].flatMap(([id, { matchedIdentifiers, matchedValues }]) => {
      const removal = removals.get(id);
      if (!removal) return [];
      return { ...removal, matchedIdentifiers, ...(matchedValues ? { matchedValues } : {}) };
    });
    return groupOfacCopies(matched.sort(compareRemovals), absorbMatch).map((match) => ({
      ...toRemovedEntry(match, this.config.ofacChangesUrl),
      matchedIdentifiers: match.matchedIdentifiers,
      ...(match.matchedValues ? { matchedValues: match.matchedValues } : {}),
    }));
  }

  /**
   * The removal of one OFAC entry ID, whichever OFAC list it was on, and the listed
   * OFAC entries that now have the same primary name and type ({@link sameNameEntries}).
   * Null when no removal of it is stored, or when an OFAC list holds the ID now.
   */
  async getRemoval(entryId: string): Promise<{
    removal: RemovedEntry;
    sameName: { source: SourceCode; sourceEntryId: string }[];
  } | null> {
    const handle = await this.designationHandle();
    const [removal] = groupOfacCopies(removalsOfEntry(handle, entryId.trim()));
    if (!removal) return null;
    return {
      removal: toRemovedEntry(removal, this.config.ofacChangesUrl),
      sameName: sameNameEntries(handle, removal),
    };
  }

  /** The predicate for a read of removals from `lists`: no entry ID an OFAC list holds now. */
  private removalFilterClause(lists: readonly SourceCode[]): string {
    return `${this.sourceFilterClause(lists)} AND ${NOT_LISTED_NOW}`;
  }

  // ─── Designation listing ───────────────────────────────────────────────────

  /** List stored designations by the filters in `opts` — see {@link listDesignations}. */
  async listDesignations(opts: ListDesignationsOptions): Promise<ListDesignationsResult> {
    const sources = selectedSources(opts.sources);
    const sourceFilter = this.sourceFilterClause(sources);
    const handle = await this.designationHandle();
    // One snapshot, so a refresh finishing between two of its reads can't make the
    // rows, their total, and what is said of the program describe different data.
    return handle.transaction(() => listDesignations(handle, { ...opts, sources }, sourceFilter));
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
    const isExact = (match: LeiMatch) => match.matchType === 'exact';
    let excludedStrict: ResolveEntityResult['excludedStrict'];
    if (statusClause && queryTokens.length > 0 && !strict.some(isExact)) {
      const excluded = scanStrict('');
      const kept = new Set(strict.map(({ lei }) => lei));
      const hidden = excluded.results.filter(({ lei }) => !kept.has(lei));
      // Beside other strict matches, only a hidden exact name is worth saying.
      if (strict.length === 0 || hidden.some(isExact)) {
        excludedStrict = summarizeExcludedStrict({ results: hidden, capped: excluded.capped });
      }
    }
    const wantFuzzy = queryTokens.length > 0 && (opts.matchMode === 'fuzzy' || strict.length === 0);
    let fuzzy: FuzzyPass<LeiMatch> | undefined;
    if (wantFuzzy) {
      // Only the name index can tell how many names hold a word. Without it none is known to
      // be rare, so none outweighs another or an acronym beside it.
      const entities = indexed ? ((await this.leiMirror.store.readState()).total ?? 0) : 0;
      const placesIndexed = indexed && leiAddressPlacesIndexed(handle);
      const scoring = {
        queryTokens,
        minScore: opts.minScore ?? this.config.fuzzyMinScore,
        queries: readQuery(
          opts.query,
          (word) =>
            !indexed || isCommonLeiWord(handle, word, entities) ? 'common' : 'distinctive',
          () => false,
          placesIndexed ? (word) => isLeiAddressPlace(handle, word) : () => false,
          placesIndexed
            ? (first, second) => isLeiAddressPlacePair(handle, first, second)
            : () => false,
        ),
      };
      fuzzy = indexed
        ? this.runLeiFuzzy(handle, { ...scoring, ...indexScope })
        : this.runLegacyLeiFuzzy(handle, { ...scoring, ...legacyScope });
    }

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
   * (`lei_name_normalized_idx`, built by the mirror commands), the names equal to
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
   * fewer LEIs hold them. A form or an article keys no block of
   * its own; its prefix only pairs with a block that did not fit, so `deu` ×
   * `akt` still narrows `Deutsche` to the names that carry `Aktiengesellschaft`.
   * The pooled LEIs' names are then read by LEI and scored.
   */
  private runLeiFuzzy(
    handle: SqliteHandle,
    args: LeiFuzzyArgs & { jurisdictionTerm: string; statusClause: string },
  ): FuzzyPass<LeiMatch> {
    const { published, beside, joined } = blockingWords(args.queries, args.queryTokens);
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
      nameBlocks(published, joined),
      (keys, limit) => {
        const rows = names.all(
          `${keys.map((key) => `(${key})`).join(' AND ')}${within}`,
          limit + 1,
        );
        if (rows.length > limit) return;
        return leisOf.all(JSON.stringify(rows.map((row) => row.rowid))).map((row) => row.lei);
      },
      blockingPrefixes(beside).map(prefixKey),
    );
    if (leiSignaturesIndexed(handle)) {
      const signatures = handle.prepare<{ rowid: number }>(
        `SELECT rowid FROM ${LEI_SIGNATURE_FTS_TABLE} WHERE ${LEI_SIGNATURE_FTS_TABLE} MATCH ? LIMIT ?`,
      );
      const supplemented = poolCandidates(
        deletionSignatures(published).map(signatureKey),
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
   * distinct own-word prefix (a form or an article scans nothing), the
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
    const { published, joined } = blockingWords(args.queries, args.queryTokens);
    const prefixes = blockingPrefixes([...published, ...joined]);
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
   * Match each pooled LEI's names, legal name first, and keep the best of each, so
   * matchedName, matchedNameType, score, and coverage describe one name; a tie goes
   * to the earlier. Admission and rank are {@link runFuzzy}'s ({@link matchName}).
   */
  private rankFuzzy(candidates: LeiCandidateName[][], args: LeiFuzzyArgs): LeiMatch[] {
    const scored: Ranked<LeiMatch>[] = [];
    for (const names of candidates) {
      let best: { match: NameMatch; name: LeiCandidateName } | undefined;
      for (const name of names) {
        const listed = prepareName(readName(name.name, 'entity'));
        const match = matchName(args.queries.entity, listed, args.minScore);
        if (match && (!best || compareNameMatch(match, best.match) < 0)) best = { match, name };
      }
      if (!best) continue;
      const { match, name } = best;
      scored.push({
        match: {
          ...leiMatch(name, 'approximate', name),
          score: Number(match.score.toFixed(4)),
          queryTokenCoverage: { covered: match.covered, total: args.queryTokens.length },
        },
        name: match,
      });
    }
    return scored
      .sort((a, b) => compareNameMatch(a.name, b.name) || a.match.lei.localeCompare(b.match.lei))
      .map(({ match }) => match);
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
    return {
      ...this.toReadiness(status),
      ready: await this.sanctionsReady(),
      ...readSanctionsFreshness(await this.designationHandle(), status),
    };
  }

  /**
   * Each sanctions list's last successful harvest and its document's date, and
   * the last refresh's status: what `sanctions_list_sources` reports beside
   * {@link sanctionsReadiness}. A list's values are those of the last run that
   * finished it, also while another run is in progress. Read on every call; the
   * rows change only as a run's index rebuild commits, and the run reads
   * `in_progress` until then.
   */
  async sanctionsFreshness(): Promise<SanctionsFreshness> {
    const state = await this.designationMirror.store.readState();
    return readSanctionsFreshness(await this.designationHandle(), state);
  }

  /**
   * What is known of each selected list's stored entries, for the notices a
   * result over them carries (`harvestNotices`, `earlierParserNotices`). Call it
   * before the screen it qualifies: a refresh that finishes in between then
   * leaves a notice the screen no longer needed, never hides one it did.
   */
  async harvestStates(sources: readonly SourceCode[]): Promise<SourceHarvestState[]> {
    const state = await this.designationMirror.store.readState();
    return readHarvestStates(await this.designationHandle(), state, sources);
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

  /** Close both mirrors (mirror commands / shutdown). */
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
 * A folded name of up to three letters or digits, together or apart. As a listing's alias
 * it is an acronym that other companies of its country share: `TRO`, for the Tamils
 * Rehabilitation Organisation, is also `tro gmbh` in Germany and `TRO Aktiebolag` in Sweden.
 */
const SHORT_ACRONYM =
  /^[\p{Script=Latin}\p{Script=Cyrillic}\d](?: ?[\p{Script=Latin}\p{Script=Cyrillic}\d]){0,2}$/u;

/** Whether a record of this type can be a company's: some lists type no party. */
const mayBeCompany = (entityType: EntityType): boolean =>
  entityType === 'organization' || entityType === 'unknown';

/** How a record's names are read. Some lists type no party, so an `unknown` name is read both ways, as a company's first. */
const ownersOf = (entityType: string): readonly NameOwner[] =>
  entityType === 'person'
    ? ['person']
    : entityType === 'unknown'
      ? ['entity', 'person']
      : ['entity'];

/**
 * Whether a reading of a name shows it to be a company's: read as a person's it still
 * has a form, which could not be initials (`Ltd`), or read as a company's it ends in one.
 * Initials stand before a surname (`A.S. Yakovlev`), a form after a name (`Novax S.A.`).
 */
const namesCompany = ({ forms, owner, parts }: NameReading): boolean =>
  owner === 'person' ? forms.size > 0 : parts.at(-1)?.kind === 'form';

/** Whether more than `limit` rows of an FTS table match `expression`; reads no further than one more. */
const holdMany = (handle: SqliteHandle, table: string, expression: string, limit: number) =>
  handle
    .prepare(`SELECT 1 FROM ${table} WHERE ${table} MATCH ? LIMIT 1 OFFSET ?`)
    .get(expression, limit) != null;

/** Whether more than `limit` distinct designations hold the names matching `expression`. */
function holdManyDesignations(handle: SqliteHandle, expression: string, limit: number): boolean {
  if (!holdMany(handle, NAME_SUPPLEMENT_FTS_TABLE, expression, limit)) return false;
  return (
    handle
      .prepare(
        `SELECT 1 FROM (
           SELECT DISTINCT n.designation_id
           FROM ${NAME_SUPPLEMENT_FTS_TABLE} f
           CROSS JOIN ${NAME_TABLE} n ON n.rowid = f.rowid
           WHERE ${NAME_SUPPLEMENT_FTS_TABLE} MATCH ?
           LIMIT 1 OFFSET ?
         )`,
      )
      .get(expression, limit) != null
  );
}

/** The `MATCH` expression for the lists' names that hold `word`, as published or romanized. */
const heldAs = ({ latin, text }: NamePart): string =>
  `comparison_normalized : (${[...new Set([text, latin])]
    .filter(Boolean)
    .map((word) => `"${word}"`)
    .join(' OR ')})`;

/**
 * Extract standalone alphabetic one-word address segments and trailing alphabetic
 * two-word city/country segments (`Hong Kong`, `Abu Dhabi`, `New York`, `St Petersburg`),
 * excluding digits and street/floor/district terms. Linear in input length.
 */
export function extractAddressPlaces(addresses: readonly (string | undefined)[]): Set<string> {
  const places = new Set<string>();
  for (const address of addresses) {
    if (!address) continue;
    const alphaSegments: string[][] = [];
    for (const raw of address.split(',')) {
      const tokens = tokenize(fold(raw));
      if (tokens.length === 0 || !tokens.every((token) => ADDRESS_ALPHA_TOKEN.test(token))) {
        continue;
      }
      alphaSegments.push(tokens);
      if (tokens.length === 1) {
        const word = tokens[0] as string;
        if (
          word.length >= 3 &&
          !ADDRESS_NON_PLACE_WORDS.has(word) &&
          !ADDRESS_STANDALONE_QUALIFIERS.has(word)
        ) {
          places.add(word);
        }
      }
    }
    for (const tokens of alphaSegments.slice(-3)) {
      if (tokens.length !== 2) continue;
      const [first, second] = tokens as [string, string];
      if (
        first.length >= 2 &&
        second.length >= 2 &&
        !ADDRESS_NON_PLACE_WORDS.has(first) &&
        !ADDRESS_NON_PLACE_WORDS.has(second) &&
        second !== 'st'
      ) {
        places.add(`${first} ${second}`);
      }
    }
  }
  return places;
}

/** Distinct address-derived place keys from one designation's published addresses. */
function designationAddressPlaces(addresses: readonly AddressRecord[]): Set<string> {
  return extractAddressPlaces(addresses.flatMap(({ country, full }) => [full, country]));
}

/** Accumulate one record's distinct place keys into corpus counts. */
function addAddressPlaceCounts(counts: Map<string, number>, places: ReadonlySet<string>): void {
  for (const place of places) counts.set(place, (counts.get(place) ?? 0) + 1);
}

/** Bulk-insert accumulated place counts (`>= minCount`) into `table`. */
function writeAddressPlaces(
  handle: SqliteHandle,
  table: string,
  counts: ReadonlyMap<string, number>,
  minCount = 1,
): void {
  const insert = handle.prepare(`INSERT INTO ${table} (place, count) VALUES (?, ?)`);
  for (const [place, count] of counts) {
    if (count >= minCount) insert.run(place, count);
  }
}

interface AddressPlaceDeltaStatements {
  decrement: SqliteStatement;
  increment: SqliteStatement;
  prune: SqliteStatement;
}

function prepareAddressPlaceDelta(
  handle: SqliteHandle,
  table: string,
): AddressPlaceDeltaStatements {
  return {
    increment: handle.prepare(
      `INSERT INTO ${table} (place, count) VALUES (?, 1) ON CONFLICT(place) DO UPDATE SET count = count + 1`,
    ),
    decrement: handle.prepare(`UPDATE ${table} SET count = count - 1 WHERE place = ?`),
    prune: handle.prepare(`DELETE FROM ${table} WHERE place = ? AND count <= 0`),
  };
}

function applyAddressPlaceDelta(
  stmts: AddressPlaceDeltaStatements,
  oldPlaces: ReadonlySet<string> | undefined,
  newPlaces: ReadonlySet<string>,
): void {
  if (oldPlaces) {
    for (const place of oldPlaces) {
      if (!newPlaces.has(place)) {
        stmts.decrement.run(place);
        stmts.prune.run(place);
      }
    }
  }
  for (const place of newPlaces) {
    if (!oldPlaces?.has(place)) stmts.increment.run(place);
  }
}

function addressPlaceCount(handle: SqliteHandle, table: string, place: string): number {
  return (
    handle.prepare<{ count: number }>(`SELECT count FROM ${table} WHERE place = ?`).get(place)
      ?.count ?? 0
  );
}

/** Whether `word` is a mirror-derived place on sanctions (`addrSeg >= 5 && addrSeg >= distinctDesignations`). */
function isAddressPlace(handle: SqliteHandle, word: NamePart): boolean {
  const count =
    word.latin && word.latin !== word.text
      ? Math.max(
          addressPlaceCount(handle, ADDRESS_PLACE_TABLE, word.text),
          addressPlaceCount(handle, ADDRESS_PLACE_TABLE, word.latin),
        )
      : addressPlaceCount(handle, ADDRESS_PLACE_TABLE, word.text);
  if (count < MIN_ADDRESS_PLACE_COUNT) return false;
  return !holdManyDesignations(handle, heldAs(word), count);
}

/** Whether `first second` is a mirror-derived two-word place on sanctions (`addrSeg2 >= 5 && addrSeg2 >= min(des(a), des(b))`). */
function isAddressPlacePair(handle: SqliteHandle, first: NamePart, second: NamePart): boolean {
  const published = `${first.text} ${second.text}`;
  const romanized = `${first.latin} ${second.latin}`;
  const count =
    first.latin && second.latin && romanized !== published
      ? Math.max(
          addressPlaceCount(handle, ADDRESS_PLACE_TABLE, published),
          addressPlaceCount(handle, ADDRESS_PLACE_TABLE, romanized),
        )
      : addressPlaceCount(handle, ADDRESS_PLACE_TABLE, published);
  if (count < MIN_ADDRESS_PLACE_COUNT) return false;
  return (
    !holdManyDesignations(handle, heldAs(first), count) ||
    !holdManyDesignations(handle, heldAs(second), count)
  );
}

/** Whether `word` is a mirror-derived place on GLEIF (`addrSeg >= 5 && addrSeg >= matchingNames`). */
function isLeiAddressPlace(handle: SqliteHandle, { text }: NamePart): boolean {
  const count = addressPlaceCount(handle, LEI_ADDRESS_PLACE_TABLE, text);
  if (count < MIN_ADDRESS_PLACE_COUNT) return false;
  return !holdMany(handle, LEI_NAME_FTS_TABLE, `normalized : "${text}"`, count);
}

/** Whether `first second` is a mirror-derived two-word place on GLEIF. */
function isLeiAddressPlacePair(handle: SqliteHandle, first: NamePart, second: NamePart): boolean {
  const count = addressPlaceCount(handle, LEI_ADDRESS_PLACE_TABLE, `${first.text} ${second.text}`);
  if (count < MIN_ADDRESS_PLACE_COUNT) return false;
  return (
    !holdMany(handle, LEI_NAME_FTS_TABLE, `normalized : "${first.text}"`, count) ||
    !holdMany(handle, LEI_NAME_FTS_TABLE, `normalized : "${second.text}"`, count)
  );
}

/** Frequency tier of a query word before address-place classification. */
type WordFrequency = 'broad' | 'common' | 'distinctive';

/**
 * A query prepared to be held to each kind of name, `wordFrequency` telling whether
 * a word is common, broad, or distinctive, `areInitials` whether two letters it
 * writes apart are a person's rather than an acronym, and `isPlace`/`isPlacePair`
 * telling mirror-derived places.
 */
function readQuery(
  query: string,
  wordFrequency: (word: NamePart) => WordFrequency,
  areInitials: (readings: Record<NameOwner, NameReading>) => boolean = () => false,
  isPlace: (word: NamePart) => boolean = () => false,
  isPlacePair: (first: NamePart, second: NamePart) => boolean = () => false,
): Record<NameOwner, PreparedName> {
  const freqMemo = new Map<string, WordFrequency>();
  const placeMemo = new Map<string, boolean>();
  const pairPlaceMemo = new Map<string, boolean>();
  const readings = { person: readName(query, 'person'), entity: readName(query, 'entity') };
  const initials = areInitials(readings);
  const prepare = (reading: NameReading) => {
    const words = reading.own.filter(({ kind }) => kind === 'word');
    // One word has nothing to weigh less than, unless an acronym stands beside it.
    if (words.length < 2 && !reading.own.some(isPair)) {
      return prepareName(reading, undefined, initials);
    }
    const common = new Set<string>();
    const broad = new Set<string>();
    const places = new Set<string>();
    for (const word of words) {
      let freq = freqMemo.get(word.text);
      if (freq === undefined) {
        freq = wordFrequency(word);
        freqMemo.set(word.text, freq);
      }
      if (freq === 'common') common.add(word.text);
      else if (freq === 'broad') broad.add(word.text);
      if (!placeMemo.has(word.text)) placeMemo.set(word.text, isPlace(word));
      if (placeMemo.get(word.text)) places.add(word.text);
    }
    for (let i = 0; i + 1 < reading.parts.length; i++) {
      const first = reading.parts[i] as NamePart;
      const second = reading.parts[i + 1] as NamePart;
      if (
        (first.kind !== 'word' && first.kind !== 'particle') ||
        (second.kind !== 'word' && second.kind !== 'particle')
      ) {
        continue;
      }
      const key = `${first.text} ${second.text}`;
      if (!pairPlaceMemo.has(key)) pairPlaceMemo.set(key, isPlacePair(first, second));
      if (pairPlaceMemo.get(key)) {
        if (first.kind === 'word') places.add(first.text);
        if (second.kind === 'word') places.add(second.text);
      }
    }
    return prepareName(reading, common, initials, places, broad);
  };
  return { person: prepare(readings.person), entity: prepare(readings.entity) };
}

/** Whether `test` passes for an own word of a name, each word tested once. */
const holdsWord = ({ own }: NameReading, test: (word: NamePart) => boolean): boolean =>
  new Map(own.filter(({ kind }) => kind === 'word').map((word) => [word.text, word]))
    .values()
    .some(test);

/** Whether a part is two letters written apart that spell no form: `B.P.`. In a person's name each is a part of its own. */
const isPair = ({ kind, tokenCount }: NamePart): boolean => kind === 'letter' && tokenCount === 2;

/**
 * Whether two letters a query writes apart are a person's initials. They are, unless the
 * rest of it is a company's name: it has a form that could not itself be initials, or a
 * word that several companies hold and fewer people. With no other word, they are an acronym.
 */
function writesInitials(
  { entity, person }: Record<NameOwner, NameReading>,
  isCompanyWord: (word: NamePart) => boolean,
): boolean {
  // Read as a person's, `S.A.` and `AS` are letters, so a form it still has is a company's.
  if (!entity.own.some(isPair) || person.forms.size > 0) return false;
  return !holdsWord(entity, isCompanyWord);
}

/**
 * The words that block a query's candidates: its own, as published and as
 * romanized, however its letters are read, and the rest, `beside` them, which
 * only narrow a block that did not fit. Joined two-letter lookups (`MZ`, `BG`)
 * stay enabled whenever `includeJoined` is true (`entityType !== 'person'`).
 */
function blockingWords(
  queries: Record<NameOwner, PreparedName>,
  queryTokens: readonly string[],
  includeJoined = true,
): { beside: string[]; joined: string[]; published: string[]; romanized: string[] } {
  const own = [queries.person.reading, queries.entity.reading]
    .filter(({ hasWord }) => hasWord)
    .flatMap((reading) => reading.own.filter(({ kind }) => kind === 'word'));
  // A query of forms and articles alone has nothing else to block on.
  const published = own.length > 0 ? [...new Set(own.map(({ text }) => text))] : [...queryTokens];
  return {
    published,
    joined: includeJoined
      ? queries.entity.reading.parts.filter(isPair).map((part) => part.text)
      : [],
    romanized: [...new Set(own.map(({ latin }) => latin))].filter((text) => text !== ''),
    beside: queryTokens.filter((token) => !published.includes(token)),
  };
}

/**
 * Search both spellings of an acronym. A two-letter unit like B.P. can spell
 * the joined word BP on an entity, but cannot pair by prefix or sound.
 */
function nameBlocks(published: readonly string[], joined: readonly string[]): string[] {
  const phrases = [...letterPhrases(published), ...joined];
  return [
    ...blockingPrefixes(published).map(prefixKey),
    ...phrases.map((phrase) => `normalized : "${phrase}"`),
  ];
}

/** The Double-Metaphone keys of `words`, those without one left out. */
const phoneticKeys = (words: readonly string[]): string[] =>
  doubleMetaphone(words.join(' ')).split(' ').filter(Boolean);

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
  queries: Record<NameOwner, PreparedName>;
  queryTokens: string[];
}

/** Whether many GLEIF names hold `word`, of the `entities` stored ({@link COMMON_LEI_WORD_SHARE}). */
function isCommonLeiWord(handle: SqliteHandle, { text }: NamePart, entities: number): boolean {
  const limit = Math.max(COMMON_WORD_NAMES, Math.ceil(entities * COMMON_LEI_WORD_SHARE));
  return holdMany(handle, LEI_NAME_FTS_TABLE, `normalized : "${text}"`, limit);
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

/** Count the matches a status filter hides by status, one match per LEI. */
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

/** True when GLEIF address places have been built for the current typed-name stamp. */
function leiAddressPlacesIndexed(handle: SqliteHandle): boolean {
  const stamp = handle
    .prepare<{ stamp: string }>(`SELECT stamp FROM ${LEI_ADDRESS_PLACE_STAMP_TABLE} WHERE id = 1`)
    .get()?.stamp;
  const names = leiNameStamp(handle);
  return names !== undefined && stamp === `v1:${names}`;
}

function writeLeiAddressPlaceStamp(handle: SqliteHandle, stamp: string): void {
  handle
    .prepare(`INSERT OR REPLACE INTO ${LEI_ADDRESS_PLACE_STAMP_TABLE}(id, stamp) VALUES (1, ?)`)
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

/**
 * Fold what another value matched on a record, or what matched on an OFAC entry's
 * other record, into the kept match: its identifiers, and the values of a list.
 */
function absorbMatch<T extends Pick<IdentifierHit, 'matchedIdentifiers' | 'matchedValues'>>(
  kept: T,
  other: T,
): T {
  return {
    ...kept,
    matchedIdentifiers: mergeIdentifiers(kept.matchedIdentifiers, other.matchedIdentifiers),
    ...(kept.matchedValues && other.matchedValues
      ? { matchedValues: [...new Set([...kept.matchedValues, ...other.matchedValues])] }
      : {}),
  };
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

function prepareNameInsert(handle: SqliteHandle): SqliteStatement {
  return handle.prepare(
    `INSERT INTO ${NAME_TABLE} (designation_id, name, normalized, phonetic, name_type, suffix_terms, comparison_normalized, comparison_phonetic, signatures)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
 * designation, and record `stamp` as the run it was built after. The names of
 * OFAC's removed entries are indexed again with it, so one stamp speaks for the
 * folding of both. The caller owns the transaction.
 */
function rebuildNameIndex(handle: SqliteHandle, stamp: string): void {
  dropNameIndex(handle);
  ensureDesignationAuxSchema(handle);
  const insert = prepareNameInsert(handle);
  const placeCounts = new Map<string, number>();
  walkDesignations(handle, (row, payload) => {
    writeNames(insert, row.id, row.primary_name, payload.aliases);
    addAddressPlaceCounts(placeCounts, designationAddressPlaces(payload.addresses));
  });
  writeAddressPlaces(handle, ADDRESS_PLACE_TABLE, placeCounts);
  rebuildRemovalNames(handle);
  writeNameIndexStamp(handle, stamp);
}

/** Stamp prefix for the current name-index build rules. */
const NAME_STAMP_VERSION = 'v3:';

/**
 * True when the name index has to be rebuilt before it can be read: it carries
 * no stamp or another version's, or names another run than the one `state`
 * describes. While a run is in progress an index under the current rules serves
 * until the rebuild that run ends with.
 */
function nameIndexStale(handle: SqliteHandle, state: SyncState): boolean {
  const built = indexStamp(handle, NAME_INDEX_STAMP_TABLE);
  if (!built?.startsWith(NAME_STAMP_VERSION)) return true;
  return state.status !== 'in_progress' && !builtFor(built, NAME_STAMP_VERSION, state);
}

function writeNameIndexStamp(handle: SqliteHandle, stamp: string): void {
  handle
    .prepare(`INSERT OR REPLACE INTO ${NAME_INDEX_STAMP_TABLE} (id, stamp) VALUES (1, ?)`)
    .run(`${NAME_STAMP_VERSION}${stamp}`);
}

/** Rank for sorting match types (exact > strong > approximate). */
function matchRank(type: ScreeningHit['matchType']): number {
  return type === 'exact' ? 3 : type === 'strong' ? 2 : 1;
}

/** The match {@link compareNameMatch} ranks first; the first wins a tie. */
const bestMatch = (matches: readonly NameMatch[]): NameMatch | undefined =>
  matches.toSorted(compareNameMatch)[0];

/** Keeps `hit` under `id` when `order` puts it ahead of the one kept there; the first wins a tie. */
function keepBest(
  best: Map<string, Ranked<ScreeningHit>>,
  id: string,
  hit: Ranked<ScreeningHit>,
  order = compareNameMatch,
): void {
  const existing = best.get(id);
  if (!existing || order(hit.name, existing.name) < 0) best.set(id, hit);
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

/** Build a standalone instance (the mirror commands run outside createApp). */
export function buildScreeningService(): ScreeningService {
  return new ScreeningService(getServerConfig());
}

/** Reset — test isolation only. */
export function resetScreeningService(): void {
  _service = undefined;
}
