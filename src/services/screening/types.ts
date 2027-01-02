/**
 * @fileoverview Common normalized schema for sanctions designations and GLEIF
 * legal-entity records, plus the matching-engine vocabulary. Every upstream
 * source (sanctions, export-control, and other restricted-party lists, and GLEIF) collapses onto these shapes so the matching
 * engine and tools never see a source-specific structure.
 * @module services/screening/types
 */

/** Source list codes — the value stored in `designation.source`. */
export type SourceCode = (typeof SOURCE_CODES)[number];

/** All sanctions source codes, in display order. */
export const SOURCE_CODES = [
  'ofac_sdn',
  'ofac_consolidated',
  'eu',
  'uk',
  'un',
  'bis_el',
  'bis_dpl',
  'bis_uvl',
  'bis_meu',
  'state_dtc',
  'state_acn',
  'eu_833',
  'ca',
  'ca_terror',
  'dhs_uflpa',
  'dod_1260h',
  'fincen_sm',
  'mdb_debarred',
] as const;

/** Human-facing label per source, used in provenance and `sanctions_list_sources`. */
export const SOURCE_LABELS: Record<SourceCode, string> = {
  ofac_sdn: 'OFAC Specially Designated Nationals (SDN) List',
  ofac_consolidated: 'OFAC Consolidated Sanctions List',
  eu: 'EU Consolidated Financial Sanctions List',
  uk: 'UK Sanctions List (FCDO)',
  un: 'UN Security Council Consolidated List',
  bis_el: 'Entity List (EL) - Bureau of Industry and Security',
  bis_dpl: 'Denied Persons List (DPL) - Bureau of Industry and Security',
  bis_uvl: 'Unverified List (UVL) - Bureau of Industry and Security',
  bis_meu: 'Military End User (MEU) List - Bureau of Industry and Security',
  state_dtc: 'ITAR Debarred (DTC) - State Department',
  state_acn: 'Nonproliferation Sanctions (ACN) - State Department',
  eu_833:
    'EU Regulation 833/2014: export, port, transaction, capital-market, and broadcasting restrictions, not asset freezes',
  ca: 'Consolidated Canadian Autonomous Sanctions List',
  ca_terror: 'Listed Terrorist Entities (Criminal Code) - Canada',
  dhs_uflpa:
    'UFLPA Entity List - Department of Homeland Security (import restriction, not an asset freeze)',
  dod_1260h:
    'Section 1260H Chinese Military Companies - Department of Defense (procurement restriction, not an asset freeze)',
  fincen_sm:
    'Special Measures, Final and Proposed - FinCEN (limits on US financial institutions, not an asset freeze)',
  mdb_debarred:
    'Development bank debarments (IDB, World Bank, ADB, EBRD, AfDB): barred from bank-financed contracts, not sanctions',
};

/** The two direct OFAC feeds: the SDN List, and every other OFAC list. */
export type OfacSource = Extract<SourceCode, 'ofac_sdn' | 'ofac_consolidated'>;

/** True for the two direct OFAC feeds (`ofac_sdn` and `ofac_consolidated`). */
export function isOfacSource(source: SourceCode): source is OfacSource {
  return source === 'ofac_sdn' || source === 'ofac_consolidated';
}

/**
 * The lists a first load can do without: once every other list is stored the
 * server answers, and each result over one of these with no entry says that it was
 * not searched. Their publishers keep them as pages, notices, and files whose
 * layout has changed before, which only a new release of this server can follow, so
 * one of them must not keep a new installation from screening the rest.
 */
const NOT_NEEDED_TO_SCREEN: ReadonlySet<SourceCode> = new Set([
  'eu_833',
  'ca',
  'ca_terror',
  'dhs_uflpa',
  'dod_1260h',
  'fincen_sm',
  'mdb_debarred',
]);

/** True for a list that has to be stored once before anything is screened. */
export function neededToScreen(source: SourceCode): boolean {
  return !NOT_NEEDED_TO_SCREEN.has(source);
}

/** The lists that publish an entry ID of their own and keep it when they edit the entry. */
const LASTING_ID_SOURCES: ReadonlySet<SourceCode> = new Set([
  'ofac_sdn',
  'ofac_consolidated',
  'eu',
  'uk',
  'un',
  'ca_terror',
]);

/**
 * True for a list whose entry can get a new ID when its publisher edits it: the
 * Consolidated Screening List derives its IDs from the record, and the lists that
 * publish none are keyed by what an entry publishes (see `document-ingest`).
 */
export function entryIdCanChange(source: SourceCode): boolean {
  return !LASTING_ID_SOURCES.has(source);
}

/** Coarse entity classification shared across all sources. */
export type EntityType = 'person' | 'organization' | 'vessel' | 'aircraft' | 'unknown';

/** Name-record provenance within a designation. */
export type NameType = 'primary' | 'aka' | 'fka' | 'low-quality-aka';

/** One name or alias attached to a designation. */
export interface NameRecord {
  /** The name as published. */
  name: string;
  /** Provenance of this name. */
  nameType: NameType;
}

/**
 * A structured identifier: an identity document (passport, national ID, tax ID,
 * registration number, …), or a value a source publishes alongside them (SWIFT/BIC,
 * digital-currency address, vessel call sign, aircraft tail number, phone or fax
 * number, email address, website).
 */
export interface IdentifierRecord {
  /** Issuing country/authority, when published. */
  country?: string;
  /**
   * Document expiration date in ISO 8601 at the precision the source published
   * (`YYYY-MM-DD`, `YYYY-MM`, `YYYY`, or an interval such as
   * `2023-08-15/2024-08-15`); a value with no ISO form stays as published.
   * Absent when unpublished.
   */
  expirationDate?: string;
  /** Set when the source flags {@link IdentifierRecord.expirationDate} approximate; never without it. */
  expirationDateCirca?: true;
  /**
   * Document issue date in ISO 8601 at the precision the source published
   * (`YYYY-MM-DD`, `YYYY-MM`, `YYYY`, or an interval); a value with no ISO form
   * stays as published. Absent when unpublished.
   */
  issueDate?: string;
  /** Set when the source flags {@link IdentifierRecord.issueDate} approximate; never without it. */
  issueDateCirca?: true;
  /**
   * The list's own note on this identifier, as published (e.g. "Expired 25 June
   * 2014."): free text, never read for a date, a country, or another number.
   */
  note?: string;
  /** Identifier category as the source labels it (e.g. "Passport", "SWIFT/BIC", "Website"). */
  type: string;
  /** Date from which the document is valid (EU `validFrom`, distinct from `issueDate`), when published. */
  validFrom?: string;
  /** The list's own mark on this identifier (e.g. "Fraudulent"), absent when it publishes none. */
  validity?: string;
  /** The identifier value, verbatim. */
  value: string;
}

/** A published address (free-form components — sources vary widely). */
export interface AddressRecord {
  /** ISO country or country name, when published. */
  country?: string;
  /** Single-line rendering of the address, joined from whatever components were published. */
  full: string;
}

/** Date + place of birth (persons only). */
export interface DobRecord {
  /** Set when the source flags the date approximate; never without {@link DobRecord.date}. */
  circa?: true;
  /**
   * ISO 8601 at the precision the source published — `YYYY-MM-DD`, `YYYY-MM`, or
   * `YYYY`, or an interval whose ends keep their own precision (`1955/1957`,
   * `../1980` when one end is open). A value with no ISO form stays as published.
   */
  date?: string;
  /** Place of birth, when published. */
  place?: string;
}

/**
 * A value a source publishes to describe a party rather than identify it — a
 * vessel's flag, type, tonnage, or build year, an aircraft's model or operator, a
 * title, a role, a gender, a sanctions note. Never read by matching.
 */
export interface FeatureRecord {
  /** Set when the source flags a date value approximate; never on another value. */
  circa?: true;
  /** The source's own label, verbatim: OFAC's feature type, the UK or UN element name, the EU attribute name. */
  type: string;
  /** The value as published; a date is ISO 8601 at the precision the source published. */
  value: string;
}

/**
 * The full normalized record for one designation, stored as JSON in
 * `designation.payload` and surfaced by `sanctions_get_designation`.
 */
export interface DesignationPayload {
  addresses: AddressRecord[];
  aliases: NameRecord[];
  datesOfBirth: DobRecord[];
  /**
   * Descriptive values, in document order, duplicates collapsed — `[]` from a
   * source that publishes none. Absent only on a payload stored before the group
   * existed, which the read path returns as `[]`.
   */
  features?: FeatureRecord[];
  identifiers: IdentifierRecord[];
  /** Per-record last-updated date (`YYYY-MM-DD`; UKSL `<LastUpdated>`, the latest UN `<LAST_DAY_UPDATED>`), when published. */
  lastUpdated?: string;
  nationalities: string[];
  /** Published parent companies (UKSL `<ParentCompany>`, the parent a 1260H notice names), when non-empty. */
  parentCompanies?: string[];
  /**
   * Free-form remarks published by the source, when present. On the OFAC lists, the
   * comment on the party. On the EU list, the entity's remark and the notes on its
   * names, each distinct text once, joined with a newline.
   */
  remarks?: string;
  /** Official statement of reasons (UKSL `<UKStatementofReasons>`), when published. */
  statementOfReasons?: string;
  /** Published subsidiaries (UKSL `<Subsidiary>`, those a 1260H notice names), when non-empty. */
  subsidiaries?: string[];
}

/**
 * One normalized OFAC `<ProfileRelationship>` edge stored in
 * `designation_relationship`, keyed by `(source, relationshipId)`.
 */
export interface NormalizedDesignationRelationship {
  /** True when OFAC flags `Former="true"`. */
  former: boolean;
  /** `From-ProfileID` (matches `designation.source_entry_id`). */
  fromEntryId: string;
  /** OFAC `ProfileRelationship/@ID` (unique within a source file, not across SDN and Consolidated). */
  relationshipId: string;
  /** Resolved `RelationType` label verbatim from `<ReferenceValueSets><RelationTypeValues>`. */
  relationType: string;
  source: SourceCode;
  /** `To-ProfileID` (matches `designation.source_entry_id`). */
  toEntryId: string;
}

/**
 * One bidirectional relationship attached to an OFAC designation on read, with
 * the peer designation's primary name resolved by inner join to `designation`.
 */
export interface DesignationRelationship {
  /** `'from'` when this designation is `From-ProfileID`; `'to'` when it is `To-ProfileID`. */
  direction: 'from' | 'to';
  /** Related designation's `sourceEntryId`. */
  entryId: string;
  /** True when OFAC flags the relationship as former (`Former="true"`). */
  former: boolean;
  /** Related designation's `primaryName`. */
  name: string;
  /** `RelationType` label verbatim. */
  type: string;
}

/**
 * One normalized designation — the unit an ingester yields and the row stored
 * in the primary `designation` table (with `payload` JSON-stringified).
 */
export interface NormalizedDesignation {
  /** The source's own designation date, `YYYY-MM-DD`, when published. */
  designationDate?: string;
  entityType: EntityType;
  /** `{source}:{sourceEntryId}` composite primary key. */
  id: string;
  /** Statutory / regulatory basis, when published. */
  legalBasis?: string;
  /** Full normalized detail. */
  payload: DesignationPayload;
  /** Primary name as published. */
  primaryName: string;
  /** Sanctioning program / regime, when published. */
  program?: string;
  /**
   * The list's published reference number, when it publishes one distinct from
   * {@link NormalizedDesignation.sourceEntryId}: UN `REFERENCE_NUMBER`, EU
   * `euReferenceNumber`, UK OFSI Group ID. Trimmed. Not unique within a source —
   * a UK Group ID can cover two designations.
   */
  referenceNumber?: string;
  source: SourceCode;
  /** The list's own entry ID (for `get_designation`). */
  sourceEntryId: string;
  /**
   * The UN reference a UK or EU designation implements, as the list publishes it:
   * UK `UNReferenceNumber`, EU `unitedNationId`. Trimmed; a placeholder (UK `N/A`)
   * is absent. Never corrected — a published value can differ from the UN's own
   * in case (`QDE.145`), be unpadded (`LYi.28`), name no current UN listing, or
   * be carried by two designations.
   */
  unReferenceNumber?: string;
}

/**
 * One entry OFAC removed from its lists, as the change file that removed it
 * published it. It keeps what a search reads and what a result shows: never an
 * address, a birth date, or a nationality. OFAC marks a deleted duplicate exactly
 * as it marks a delisting, so this says that an entry is gone, not that its party
 * was cleared.
 */
export interface OfacRemoval {
  aliases: NameRecord[];
  /** When OFAC first put the entry on one of `source`'s lists, `YYYY-MM-DD`. */
  designationDate?: string;
  entityType: EntityType;
  /** `{source}:{sourceEntryId}`, the key the entry had in `designation`. */
  id: string;
  identifiers: IdentifierRecord[];
  primaryName: string;
  program?: string;
  /** OFAC's date on the change file, `YYYY-MM-DD`. */
  removalDate: string;
  source: OfacSource;
  sourceEntryId: string;
}

/** One OFAC change file, read to its end. */
export interface OfacChangeFile {
  publicationId: number;
  /** The date the file carries, `YYYY-MM-DD`: every removal in it has this date. */
  publishedDate: string;
  /** Removed entries dropped for want of an ID, a usable name, or a list. */
  rejected: number;
  /** One record per entry and list group, so an entry on both of OFAC's feeds has two. */
  removals: OfacRemoval[];
  /** Entries taken off one OFAC list that OFAC still lists: counted, never stored. */
  removedFromOneList: number;
}

/** One change file as the archive's history lists it. */
export interface OfacPublication {
  publicationId: number;
  /** When OFAC uploaded the file, as published. It can be a year after the date in the file. */
  uploadedAt: string;
}

/** A removed entry as a lookup returns it, its records on the two OFAC feeds made one. */
export interface RemovedEntry {
  /** The change file that removed it, in OFAC's archive. */
  changeFileUrl: string;
  designationDate?: string;
  entityType: EntityType;
  primaryName: string;
  program?: string;
  removalDate: string;
  sourceEntryId: string;
  /** Of the lists searched, those it was removed from. */
  sources: OfacSource[];
}

/** A removed entry reached by name. */
export interface RemovedNameMatch extends RemovedEntry {
  matchedName: string;
  matchedNameType: NameType;
  matchType: Exclude<MatchType, 'approximate'>;
}

/** A removed entry reached by an identifier it published. */
export interface RemovedIdentifierMatch extends RemovedEntry {
  matchedIdentifiers: IdentifierRecord[];
  /** The values of a list it matched, as given. Absent when one identifier was looked up. */
  matchedValues?: string[];
}

/**
 * How much of OFAC's change-file archive the mirror has read. `not_loaded` means
 * that no file has been read, so a removed entry looks the same as one OFAC never
 * listed.
 */
export type RemovalCoverage =
  | { status: 'not_loaded' }
  | {
      /** An OFAC list was harvested after the archive was last checked, so a newer removal can be missing. */
      behind: boolean;
      /** The earliest and latest dates of the files read, `YYYY-MM-DD`. */
      coversFrom: string;
      coversThrough: string;
      filesListed: number;
      filesUnread: number;
      /** When the archive's history was last read (UTC ISO 8601). */
      lastCheckedAt: string;
      status: 'loaded';
    };

/** The type the name index gives an entity's legal name. */
export const LEGAL_NAME_TYPE = 'LEGAL_NAME';

/**
 * The type of a name stored without one — a mirror written before names were
 * typed kept other names as bare strings. Never read as a trading name.
 */
export const UNKNOWN_NAME_TYPE = 'UNKNOWN';

/**
 * A name a GLEIF record publishes beside its legal name, with the `type` GLEIF
 * gives it: `PREVIOUS_LEGAL_NAME`, `TRADING_OR_OPERATING_NAME`, or
 * `ALTERNATIVE_LANGUAGE_LEGAL_NAME` for an `OtherEntityName`;
 * `PREFERRED_ASCII_TRANSLITERATED_LEGAL_NAME` or
 * `AUTO_ASCII_TRANSLITERATED_LEGAL_NAME` for a `TransliteratedOtherEntityName`;
 * {@link UNKNOWN_NAME_TYPE} when none was stored. Kept open: GLEIF adds codes.
 */
export interface LeiAlternateName {
  name: string;
  type: string;
}

/**
 * One `SuccessorEntity` a GLEIF record publishes: the entity that took this one
 * over, by `SuccessorLEI`, by `SuccessorEntityName` (for a successor without an
 * LEI), or both. Never one with neither.
 */
export interface LeiSuccessor {
  lei?: string;
  name?: string;
}

/** A GLEIF Level 1 entity record (who-is-who). */
export interface NormalizedLeiEntity {
  /**
   * Every other and transliterated name with its type, in document order — other
   * names first. Absent on a record with none, and on a record stored before
   * names were typed; the read path then derives it from {@link otherNames}.
   */
  alternateNames?: LeiAlternateName[];
  /**
   * `EntityStatus` as published (`ACTIVE`, `INACTIVE`, `NULL`): the legal entity's
   * own state, a different vocabulary from {@link status}. GLEIF publishes it on
   * every record, so a stored record without it was written before this field
   * was read.
   */
  entityStatus?: string;
  /** Single-line headquarters address. */
  headquartersAddress?: string;
  /**
   * Legal jurisdiction as published: an ISO 3166-1 alpha-2 country (`US`) or an
   * ISO 3166-2 subdivision (`US-DE`).
   */
  jurisdiction?: string;
  /** ISO 8601 last-update timestamp from the LEI record. */
  lastUpdate?: string;
  /** Single-line legal address. */
  legalAddress?: string;
  legalName: string;
  lei: string;
  /** The `OtherEntityName` values (trading, previous, alternative-language legal names). */
  otherNames: string[];
  /** The entity's ID at its registration authority. */
  registrationAuthorityEntityId?: string;
  /** Registration authority identifier (RA code). */
  registrationAuthorityId?: string;
  /** `RegistrationStatus` (ISSUED, LAPSED, RETIRED, …); absent when the record states none. */
  status?: string;
  /** Every published `SuccessorEntity`, in document order; absent when none is published. */
  successors?: LeiSuccessor[];
}

/**
 * A stored entity as the read path returns it, in one shape whichever release
 * stored it: `alternateNames` always present, derived from bare `otherNames` as
 * {@link UNKNOWN_NAME_TYPE} for a record stored before names were typed; and
 * `entityStatusLoaded`, false for a record stored before `entityStatus` and
 * `successors` were read, whose absent successors then say nothing.
 */
export type LeiEntityRecord = NormalizedLeiEntity & {
  alternateNames: LeiAlternateName[];
  entityStatusLoaded: boolean;
};

/** A GLEIF Level 2 relationship record (who-owns-whom). */
export interface NormalizedLeiRelationship {
  childLei: string;
  parentLei: string;
  /** Relationship period summary, when published. */
  relationshipPeriod?: string;
  /** Accounting/relationship status (e.g. ACTIVE, INACTIVE). */
  relationshipStatus?: string;
  /** e.g. IS_DIRECTLY_CONSOLIDATED_BY, IS_ULTIMATELY_CONSOLIDATED_BY. */
  relationshipType: string;
}

/**
 * One GLEIF Level 2 record as a file publishes it: the relationship's current
 * state, or — `deleted` — its removal. A delta carries only changed relationships,
 * so each record is applied on its own (child, parent, type) key.
 */
export interface LeiRelationshipChange extends NormalizedLeiRelationship {
  /** The record carried `<Extension><gleif:Deletion>`: GLEIF removed it. */
  deleted?: true;
}

/**
 * A GLEIF reporting exception: the entity's own statement of why it reports no
 * parent at one level — `DIRECT_ACCOUNTING_CONSOLIDATION_PARENT` or
 * `ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT` — with every reason it gave
 * (`NATURAL_PERSONS`, `NON_CONSOLIDATING`, `NO_KNOWN_PERSON`, …). An exception
 * explains an unreported parent; it never names one.
 */
export interface NormalizedReportingException {
  category: string;
  lei: string;
  /** The published reasons, in document order. Kept open: GLEIF adds codes. */
  reasons: string[];
}

/** One reporting-exception record as a file publishes it, or — `deleted` — its removal. */
export interface ReportingExceptionChange extends NormalizedReportingException {
  /** The record carried `<Extension><gleif:Deletion>`: GLEIF removed it. */
  deleted?: true;
}

/** The three GLEIF datasets the mirror holds, by their Golden Copy API names. */
export type GleifDataset = 'lei2' | 'rr' | 'repex';

/**
 * The GLEIF mirror's durable checkpoint: per dataset, the header `ContentDate` of
 * the last file applied to it (golden copy or delta). A dataset absent here has no
 * recorded load — for Level 1 and Level 2 that means `mirror init`; for the
 * reporting exceptions, that its data is not loaded.
 */
export type GleifCheckpoint = Partial<Record<GleifDataset, string>>;

/** Match classification, in descending confidence. */
export type MatchType = 'exact' | 'strong' | 'approximate';

/**
 * How much of a query a candidate explains, in words of the query as typed. Its
 * own words pair one to one with the candidate's: by spelling at the applied
 * score floor, by an initial, or, in sanctions screening, by sound (see
 * `name-scoring`). A legal form or an article both names hold counts every word
 * it was typed with.
 *
 * This is a second real measurement, never a blend — `score` stays the raw
 * Jaro-Winkler value. It exists because `score` is the best single pair of words
 * or the two whole names compared, so any two candidates sharing one word of the
 * query both report 1.0 no matter how much of the rest they explain.
 */
export interface QueryTokenCoverage {
  /** Words of the query the candidate accounts for. */
  covered: number;
  /**
   * Of `covered`, the words matched by sound alone: a shared primary
   * Double-Metaphone key at Jaro-Winkler 0.65 or more. Absent when zero, and
   * always on LEI matches, which never match by sound.
   */
  phonetic?: number;
  /** Words in the folded query. */
  total: number;
}

/** The two screening match modes. */
export type MatchMode = 'strict' | 'fuzzy';

/** A scored screening hit returned by the matching engine. */
export interface ScreeningHit {
  /** Distinct published countries from the matched designation’s addresses. */
  addressCountries?: string[];
  /** Published dates of birth at their stored precision. */
  birthDates?: { date: string; circa?: true }[];
  /** The source's own designation date, `YYYY-MM-DD`, when published. */
  designationDate?: string;
  /** `{source}:{sourceEntryId}` of the matched designation. */
  designationId: string;
  entityType: EntityType;
  /** The specific name/alias string that matched the query. */
  matchedName: string;
  /** Provenance of the matched name (primary / aka / fka / low-quality-aka). */
  matchedNameType: NameType;
  matchType: MatchType;
  /** Nationalities published by the matched designation. */
  nationalities?: string[];
  /** Primary published name of the matched designation. */
  primaryName: string;
  program?: string;
  /**
   * Query-token coverage for `approximate` hits. Omitted for exact/strong hits,
   * which are ranked by match type.
   */
  queryTokenCoverage?: QueryTokenCoverage;
  /** The list's published reference number, when it publishes one. */
  referenceNumber?: string;
  /**
   * Raw Jaro-Winkler similarity (0–1) for `approximate` hits — a real
   * measurement, never a fabricated composite. Omitted for exact/strong hits,
   * which are deterministic and not scored.
   */
  score?: number;
  /** The list whose record every other field describes — see {@link ScreeningHit.sources}. */
  source: SourceCode;
  sourceEntryId: string;
  /**
   * Every selected list the hit's party is on, in {@link SOURCE_CODES} order:
   * `[source]`, or `ofac_sdn` and `ofac_consolidated` for an OFAC entry both
   * OFAC lists store, whether the screen reached one of its records or both.
   */
  sources: SourceCode[];
  /** The UN reference the matched designation implements — {@link NormalizedDesignation.unReferenceNumber}. */
  unReferenceNumber?: string;
}

/** One designation summary returned by `sanctions_list_designations`. */
export interface ListedDesignation {
  /** The source's own designation date, `YYYY-MM-DD`, when published. */
  designationDate?: string;
  entityType: EntityType;
  /**
   * Published addresses of the entry (across every list in `sources`, `ofac_sdn`
   * first, deduplicated) that matched the `address` filter. Present only when
   * `address` was supplied.
   */
  matchingAddresses?: AddressRecord[];
  /**
   * How many identifiers the lists in `sources` publish for the entry in the
   * requested `identifierType` category, each once. Present only when
   * `identifierType` was supplied.
   */
  matchingIdentifierCount?: number;
  /** Those identifiers, as published. Present only when `includeIdentifiers` was set. */
  matchingIdentifiers?: IdentifierRecord[];
  /** Primary published name of the designated entity. */
  primaryName: string;
  /** Sanctioning program / regime, when published. */
  program?: string;
  /** The list's published reference number, when it publishes one. */
  referenceNumber?: string;
  /** The list whose record every other field describes — see {@link ListedDesignation.sources}. */
  source: SourceCode;
  sourceEntryId: string;
  /**
   * Every selected list this party is on, in {@link SOURCE_CODES} order:
   * `[source]`, or `ofac_sdn` and `ofac_consolidated` for an OFAC entry both
   * OFAC lists store.
   */
  sources: SourceCode[];
  /** The UN reference this UK or EU designation implements — {@link NormalizedDesignation.unReferenceNumber}. */
  unReferenceNumber?: string;
}

/** A scored LEI resolution candidate. */
export interface LeiMatch {
  jurisdiction?: string;
  legalName: string;
  lei: string;
  /** The name (legal, other, or transliterated) that matched the query. */
  matchedName: string;
  /** {@link LEGAL_NAME_TYPE}, a {@link LeiAlternateName} type, or {@link UNKNOWN_NAME_TYPE}. */
  matchedNameType: string;
  matchType: MatchType;
  /**
   * Query-token coverage of {@link LeiMatch.matchedName} for `approximate`
   * matches — the ranking key applied after {@link LeiMatch.score}.
   */
  queryTokenCoverage?: QueryTokenCoverage;
  /** Raw Jaro-Winkler similarity for `approximate` hits only. */
  score?: number;
  status?: string;
}
