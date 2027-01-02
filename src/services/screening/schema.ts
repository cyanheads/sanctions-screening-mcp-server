/**
 * @fileoverview SQLite schema specs and auxiliary-table DDL for the two mirrors
 * this server owns: the sanctions `designation` mirror (with a per-alias `name`
 * matching index + its own FTS) and the GLEIF `lei_entity` mirror (with a
 * per-name `lei_name` matching index + its own FTS, a `lei_relationship` aux table
 * for ownership traversal, and a `lei_reporting_exception` aux table for the
 * parents entities decline to report). The MirrorService owns
 * the primary tables + their FTS + sync state via `sqliteMirrorStore`; the
 * auxiliary tables below are created idempotently on the raw handle.
 *
 * Why not the store's `migrations` for the aux tables: they are standing
 * schema, not a one-time transformation of older data, and the `mirror`
 * commands reach the raw handle on paths the store's sync never runs. Owning the
 * DDL here gives both paths one definition — every statement is `CREATE … IF NOT
 * EXISTS`, so `ensureDesignationAuxSchema` and `ensureLeiAuxSchema` are safe to
 * run on every open. A new column on a
 * primary table is different: the store's generic upsert writes every declared
 * column, so a mirror written before the column existed must gain it before its
 * first write — that is what the designation spec's migrations do. So is an
 * index a spec stops declaring: the declarative DDL only creates, so a mirror
 * that has the index keeps it until a migration drops it — the GLEIF spec's.
 * @module services/screening/schema
 */

import type { SqliteHandle, SqliteMirrorStoreSpec } from '@cyanheads/mcp-ts-core/mirror';

/** Primary table name for the sanctions designation mirror. */
export const DESIGNATION_TABLE = 'designation';
/** Case-insensitive `(source, reference_number)` lookup index, created by the designation spec's v2 migration. */
export const REFERENCE_NUMBER_INDEX = 'designation_source_reference_number_idx';
/** Case-insensitive `(source, un_reference_number)` lookup index, created by the designation spec's v3 migration. */
export const UN_REFERENCE_NUMBER_INDEX = 'designation_source_un_reference_number_idx';
/** Per-name/alias matching index, projected from `designation.payload`. */
export const NAME_TABLE = 'name';
/** Expression index over `REPLACE(name.normalized, ' ', '')` for space-collapsed strict matches. */
export const NAME_COMPACT_INDEX = 'idx_name_compact';
/** FTS5 external-content index over `name.normalized` — the shape every release's strict match reads. */
export const NAME_FTS_TABLE = 'name_fts';
/** FTS5 external-content index over `name`'s fold tokens, suffix terms, and phonetic keys, for fuzzy blocking. */
export const NAME_BLOCKING_FTS_TABLE = 'name_blocking_fts';
/** Fuzzy-only romanized comparison forms and typo signatures; strict FTS never reads it. */
export const NAME_SUPPLEMENT_FTS_TABLE = 'name_supplement_fts';
/** One row: the sync-state stamp of the designation data the name index was last built from. */
export const NAME_INDEX_STAMP_TABLE = 'name_index_stamp';
/** Distinct designation counts for standalone alphabetic address segments, rebuilt with the name index. */
export const ADDRESS_PLACE_TABLE = 'address_place';
/** Per-identifier exact-lookup index, projected from `designation.payload.identifiers`. */
export const IDENTIFIER_TABLE = 'designation_identifier';
/** One row: the sync-state stamp of the designation data the identifier index was built from. */
export const IDENTIFIER_STAMP_TABLE = 'designation_identifier_stamp';
/** Per-address search index, projected from `designation.payload.addresses`. */
export const ADDRESS_TABLE = 'designation_address';
/** FTS5 external-content index over `designation_address.normalized` (folded + 7 street-word equivalences). */
export const ADDRESS_FTS_TABLE = 'designation_address_fts';
/** One row: the sync-state stamp of the designation data the address index was built from. */
export const ADDRESS_STAMP_TABLE = 'designation_address_stamp';
/** One row per sanctions list: its last successful harvest, that document's date, and its last attempt. */
export const SOURCE_HARVEST_TABLE = 'source_harvest';
/** OFAC `<ProfileRelationship>` edges, keyed by `(source, relationship_id)` and indexed both ways. */
export const DESIGNATION_RELATIONSHIP_TABLE = 'designation_relationship';
/** Entries OFAC has removed from its lists, one row per entry and OFAC feed, keyed as `designation` keys it. */
export const OFAC_REMOVAL_TABLE = 'ofac_removal';
/** Per-name index of the removed entries, projected from `ofac_removal.payload`. */
export const OFAC_REMOVAL_NAME_TABLE = 'ofac_removal_name';
/** Expression index over `REPLACE(ofac_removal_name.normalized, ' ', '')` for space-collapsed strict matches. */
export const OFAC_REMOVAL_NAME_COMPACT_INDEX = 'idx_ofac_removal_name_compact';
/** FTS5 external-content index over `ofac_removal_name.normalized`, in the shape of `name_fts`. */
export const OFAC_REMOVAL_NAME_FTS_TABLE = 'ofac_removal_name_fts';
/** Per-identifier index of the removed entries, projected from `ofac_removal.payload`. */
export const OFAC_REMOVAL_IDENTIFIER_TABLE = 'ofac_removal_identifier';
/** One row per change file OFAC's archive lists, and whether it has been read. */
export const OFAC_CHANGE_FILE_TABLE = 'ofac_change_file';
/** One row: when the archive's history was last read in full. */
export const OFAC_CHANGE_CHECK_TABLE = 'ofac_change_check';
/** Primary table name for the GLEIF Level 1 mirror. */
export const LEI_ENTITY_TABLE = 'lei_entity';
/** The `lei_entity.status` index releases through 0.4.0 declared; the GLEIF spec's v2 migration drops it. */
export const LEI_STATUS_INDEX = 'lei_entity_status_idx';
/** GLEIF Level 2 ownership relationships. */
export const LEI_RELATIONSHIP_TABLE = 'lei_relationship';
/** GLEIF reporting exceptions, one row per (LEI, category). */
export const LEI_EXCEPTION_TABLE = 'lei_reporting_exception';
/** Per-name GLEIF matching index: the legal name and every other and transliterated name. */
export const LEI_NAME_TABLE = 'lei_name';
/** FTS5 external-content index over `lei_name`, with a prefix index for fuzzy blocking. */
export const LEI_NAME_FTS_TABLE = 'lei_name_fts';
/** One row: the GLEIF sync-state `completedAt` the name index was last known complete under. */
export const LEI_NAME_STAMP_TABLE = 'lei_name_stamp';
/** One row: the GLEIF sync-state `completedAt` of the golden-copy load that wrote entity status and successors for every entity in that copy. */
export const LEI_ENTITY_STATUS_STAMP_TABLE = 'lei_entity_status_stamp';
/** B-tree on `lei_name(normalized)` that strict resolution reads exact names through; built by `mirror init` and `mirror refresh`. */
export const LEI_NAME_NORMALIZED_INDEX = 'lei_name_normalized_idx';
/** Out-of-band-built GLEIF deletion-signature projection and its completion stamp. */
export const LEI_SIGNATURE_TABLE = 'lei_name_signature';
export const LEI_SIGNATURE_FTS_TABLE = 'lei_name_signature_fts';
export const LEI_SIGNATURE_STAMP_TABLE = 'lei_name_signature_stamp';
/** Out-of-band-built GLEIF address-place counts and their completion stamp. */
export const LEI_ADDRESS_PLACE_TABLE = 'lei_address_place';
export const LEI_ADDRESS_PLACE_STAMP_TABLE = 'lei_address_place_stamp';

/**
 * `sqliteMirrorStore` spec for the sanctions designation mirror. Columns mirror
 * the normalized designation row; `normalized_name` is FTS-indexed so the
 * primary-name path is searchable. The per-alias `name` index is created by
 * {@link ensureDesignationAuxSchema}.
 */
export const designationStoreSpec: Omit<SqliteMirrorStoreSpec, 'path'> = {
  table: DESIGNATION_TABLE,
  primaryKey: 'id',
  columns: {
    id: 'TEXT',
    source: 'TEXT',
    source_entry_id: 'TEXT',
    entity_type: 'TEXT',
    primary_name: 'TEXT',
    normalized_name: 'TEXT',
    program: 'TEXT',
    legal_basis: 'TEXT',
    designation_date: 'TEXT',
    reference_number: 'TEXT',
    un_reference_number: 'TEXT',
    payload: 'TEXT',
  },
  fts: ['normalized_name'],
  // `reference_number` and `un_reference_number` are indexed by their migrations,
  // never here: the store runs this list before its migrations, and a mirror
  // written before a column existed would fail to open on an index over a column
  // it does not have yet.
  indexes: [{ columns: ['source'] }, { columns: ['source', 'source_entry_id'] }],
  version: 3,
  migrations: [
    {
      // v2 adds `reference_number`. A mirror created at v2 already has it from the
      // declarative DDL, and the store runs pending migrations on a fresh database
      // too, so the column is added only where it is missing. Existing rows stay
      // NULL until the next sanctions sync rewrites them.
      version: 2,
      up(handle) {
        const hasColumn = handle
          .prepare<{ n: number }>(
            `SELECT COUNT(*) AS n FROM pragma_table_info('${DESIGNATION_TABLE}') WHERE name = 'reference_number'`,
          )
          .get()?.n;
        if (!hasColumn) {
          handle.exec(`ALTER TABLE ${DESIGNATION_TABLE} ADD COLUMN reference_number TEXT`);
        }
        handle.exec(
          `CREATE INDEX IF NOT EXISTS ${REFERENCE_NUMBER_INDEX}
             ON ${DESIGNATION_TABLE}(source, reference_number COLLATE NOCASE)`,
        );
      },
    },
    {
      /**
       * v3 adds `un_reference_number`, the UN reference a UK or EU designation
       * implements, the same way: only where the declarative DDL has not, then its
       * case-insensitive index. Existing rows stay NULL until their list's next
       * successful harvest rewrites them. A release at v2 still opens the file: the
       * store skips migrations at or below a stored version, and that release's
       * upserts leave the column as they found it.
       */
      version: 3,
      up(handle) {
        const hasColumn = handle
          .prepare<{ n: number }>(
            `SELECT COUNT(*) AS n FROM pragma_table_info('${DESIGNATION_TABLE}') WHERE name = 'un_reference_number'`,
          )
          .get()?.n;
        if (!hasColumn) {
          handle.exec(`ALTER TABLE ${DESIGNATION_TABLE} ADD COLUMN un_reference_number TEXT`);
        }
        handle.exec(
          `CREATE INDEX IF NOT EXISTS ${UN_REFERENCE_NUMBER_INDEX}
             ON ${DESIGNATION_TABLE}(source, un_reference_number COLLATE NOCASE)`,
        );
      },
    },
  ],
};

/**
 * `sqliteMirrorStore` spec for the GLEIF Level 1 entity mirror. The legal-name
 * FTS on `normalized_name` serves resolution until a mirror's `lei_name` index is
 * built (see {@link ensureLeiAuxSchema}), and keeps an earlier release working
 * after a rollback; so does the `jurisdiction` index, which that path's fuzzy
 * pass reads. The auxiliary tables are created by {@link ensureLeiAuxSchema}.
 *
 * `status` has no index. Releases through 0.4.0 declared one that no resolution
 * query reads — the status predicate filters the joined entity row — while every
 * entity upsert maintained it; v2 drops it.
 */
export const leiStoreSpec: Omit<SqliteMirrorStoreSpec, 'path'> = {
  table: LEI_ENTITY_TABLE,
  primaryKey: 'lei',
  columns: {
    lei: 'TEXT',
    legal_name: 'TEXT',
    normalized_name: 'TEXT',
    other_names: 'TEXT',
    jurisdiction: 'TEXT',
    status: 'TEXT',
    legal_address: 'TEXT',
    headquarters_address: 'TEXT',
    registration_authority_id: 'TEXT',
    registration_authority_entity_id: 'TEXT',
    last_update: 'TEXT',
    payload: 'TEXT',
  },
  fts: ['normalized_name'],
  indexes: [{ columns: ['jurisdiction'] }],
  version: 2,
  migrations: [
    {
      // Dropping the index from `indexes` leaves it on every mirror that has it,
      // since the declarative DDL only creates. The store runs pending migrations
      // on a fresh database too, where the index never existed.
      version: 2,
      up(handle) {
        handle.exec(`DROP INDEX IF EXISTS ${LEI_STATUS_INDEX}`);
      },
    },
  ],
};

/**
 * Create the designation mirror's auxiliary objects: the per-alias `name` index
 * (one row per published name/alias) with three FTS indexes over it, kept in
 * lockstep by triggers, and the one-row stamp of the sync run it was built
 * from; and the per-identifier `designation_identifier` index (one row per
 * published identifier, keyed by its category's normalized form, with the label,
 * value, country, validity, and note as published) with its own stamp; and
 * `source_harvest`, one row per sanctions list, written by the rebuild a
 * sanctions run ends with, before its final state: when its last successful
 * harvest completed (`harvested_at`, UTC) and the publisher's date on that
 * document (`published_at`), plus how its last attempt ended (`attempt_status`,
 * `harvested` or `failed`) and the sync-state `startedAt` of the run that made it
 * (`attempt_started_at`), and the parser version that read the harvest, tied to
 * the row it was written with (`parser_stamp`, see `source-harvest`; null when a
 * release through 0.8.0 wrote the row), and, tied the same way, how many entries
 * that harvest kept although its document dropped them (`withheld_stamp`; null for
 * none, and when a release through 0.8.2 wrote the row), and the fingerprint of a
 * local `file:` copy (`local_copy_stamp`; null for HTTP harvests and when a
 * release through 0.9.2 wrote the row), and, on `eu` alone, the EU sanctions
 * regulations published after its file (`regulations_stamp`, see `eu-regulations`;
 * null until a look-up finishes, and when a release through 0.9.5 wrote the row). A
 * failed attempt leaves the two harvest columns as the last success wrote them.
 * Idempotent.
 *
 * `name_fts` indexes `normalized` (the name's fold tokens) alone, in the shape
 * and under the trigger names every earlier release created: an earlier
 * release's strict query matches every column of `name_fts`, so after a
 * rollback it must find there exactly what it wrote itself.
 * `name_blocking_fts` serves fuzzy blocking: `normalized`, `suffix_terms`
 * (every proper suffix of a token in a script written without word separators,
 * so a prefix lookup reaches such a name mid-token), and `phonetic` (the
 * Double-Metaphone key of each all-Latin word, so a lookup by one word's key
 * reaches every name with a word of that key). Its triggers stay in the file, so
 * an earlier release's writes reach it too; `suffix_terms` defaults to empty, so
 * that release, which writes names without it, still can.
 *
 * `designation_identifier.number_key` holds the key of the number alone where a
 * list prints a label inside the value (`INN: 7831000122`). It, `validity`,
 * `note`, and the five document-date columns (`issue_date`, `issue_date_circa`,
 * `valid_from`, `expiration_date`, `expiration_date_circa`) are nullable, so an
 * earlier release, which writes none of them, can still insert.
 *
 * The `ofac_removal` tables hold the entries OFAC has removed, apart from
 * `designation` and `name` because every release reads those as current listings.
 * Their name and identifier indexes keep the column names of the ones above, so one
 * query text serves both. `ofac_change_file` is the load's own checkpoint: a null
 * `read_at` is a file still to be read, and `failed_at` puts one that could not be
 * read behind those not yet tried.
 */
export function ensureDesignationAuxSchema(handle: SqliteHandle): void {
  handle.exec(`
    CREATE TABLE IF NOT EXISTS ${NAME_TABLE} (
      designation_id TEXT NOT NULL,
      name           TEXT NOT NULL,
      normalized     TEXT NOT NULL,
      phonetic       TEXT NOT NULL,
      name_type      TEXT NOT NULL,
      suffix_terms   TEXT NOT NULL DEFAULT '',
      comparison_normalized TEXT NOT NULL DEFAULT '',
      comparison_phonetic TEXT NOT NULL DEFAULT '',
      signatures TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_name_designation ON ${NAME_TABLE}(designation_id);
    CREATE INDEX IF NOT EXISTS idx_name_normalized ON ${NAME_TABLE}(normalized);
    CREATE INDEX IF NOT EXISTS ${NAME_COMPACT_INDEX}
      ON ${NAME_TABLE}(REPLACE(normalized, ' ', ''));

    CREATE VIRTUAL TABLE IF NOT EXISTS ${NAME_FTS_TABLE}
      USING fts5(normalized, content='${NAME_TABLE}', content_rowid='rowid',
                 tokenize = 'unicode61 remove_diacritics 2');

    CREATE TRIGGER IF NOT EXISTS ${NAME_TABLE}_ai AFTER INSERT ON ${NAME_TABLE} BEGIN
      INSERT INTO ${NAME_FTS_TABLE}(rowid, normalized) VALUES (new.rowid, new.normalized);
    END;
    CREATE TRIGGER IF NOT EXISTS ${NAME_TABLE}_ad AFTER DELETE ON ${NAME_TABLE} BEGIN
      INSERT INTO ${NAME_FTS_TABLE}(${NAME_FTS_TABLE}, rowid, normalized) VALUES ('delete', old.rowid, old.normalized);
    END;

    CREATE VIRTUAL TABLE IF NOT EXISTS ${NAME_BLOCKING_FTS_TABLE}
      USING fts5(normalized, suffix_terms, phonetic,
                 content='${NAME_TABLE}', content_rowid='rowid',
                 tokenize = 'unicode61 remove_diacritics 2');

    CREATE TRIGGER IF NOT EXISTS ${NAME_TABLE}_blocking_ai AFTER INSERT ON ${NAME_TABLE} BEGIN
      INSERT INTO ${NAME_BLOCKING_FTS_TABLE}(rowid, normalized, suffix_terms, phonetic)
        VALUES (new.rowid, new.normalized, new.suffix_terms, new.phonetic);
    END;
    CREATE TRIGGER IF NOT EXISTS ${NAME_TABLE}_blocking_ad AFTER DELETE ON ${NAME_TABLE} BEGIN
      INSERT INTO ${NAME_BLOCKING_FTS_TABLE}(${NAME_BLOCKING_FTS_TABLE}, rowid, normalized, suffix_terms, phonetic)
        VALUES ('delete', old.rowid, old.normalized, old.suffix_terms, old.phonetic);
    END;

    CREATE TABLE IF NOT EXISTS ${NAME_INDEX_STAMP_TABLE} (
      id    INTEGER PRIMARY KEY CHECK (id = 1),
      stamp TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ${ADDRESS_PLACE_TABLE} (
      place TEXT PRIMARY KEY NOT NULL,
      count INTEGER NOT NULL
    ) WITHOUT ROWID;

    CREATE VIRTUAL TABLE IF NOT EXISTS ${NAME_SUPPLEMENT_FTS_TABLE}
      USING fts5(comparison_normalized, comparison_phonetic, signatures,
                 content='${NAME_TABLE}', content_rowid='rowid',
                 tokenize = 'unicode61 remove_diacritics 2');
    CREATE TRIGGER IF NOT EXISTS ${NAME_TABLE}_supplement_ai AFTER INSERT ON ${NAME_TABLE} BEGIN
      INSERT INTO ${NAME_SUPPLEMENT_FTS_TABLE}(rowid, comparison_normalized, comparison_phonetic, signatures)
        VALUES (new.rowid, new.comparison_normalized, new.comparison_phonetic, new.signatures);
    END;
    CREATE TRIGGER IF NOT EXISTS ${NAME_TABLE}_supplement_ad AFTER DELETE ON ${NAME_TABLE} BEGIN
      INSERT INTO ${NAME_SUPPLEMENT_FTS_TABLE}(${NAME_SUPPLEMENT_FTS_TABLE}, rowid, comparison_normalized, comparison_phonetic, signatures)
        VALUES ('delete', old.rowid, old.comparison_normalized, old.comparison_phonetic, old.signatures);
    END;

    CREATE TABLE IF NOT EXISTS ${IDENTIFIER_TABLE} (
      designation_id        TEXT NOT NULL,
      category              TEXT NOT NULL,
      key                   TEXT NOT NULL,
      type                  TEXT NOT NULL,
      value                 TEXT NOT NULL,
      country               TEXT,
      number_key            TEXT,
      validity              TEXT,
      note                  TEXT,
      issue_date            TEXT,
      issue_date_circa      INTEGER,
      valid_from            TEXT,
      expiration_date       TEXT,
      expiration_date_circa INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_identifier_key ON ${IDENTIFIER_TABLE}(key, category);
    CREATE INDEX IF NOT EXISTS idx_identifier_number_key
      ON ${IDENTIFIER_TABLE}(number_key, category) WHERE number_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_identifier_designation ON ${IDENTIFIER_TABLE}(designation_id);
    CREATE INDEX IF NOT EXISTS idx_identifier_category ON ${IDENTIFIER_TABLE}(category, designation_id);

    CREATE TABLE IF NOT EXISTS ${IDENTIFIER_STAMP_TABLE} (
      id    INTEGER PRIMARY KEY CHECK (id = 1),
      stamp TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ${ADDRESS_TABLE} (
      designation_id TEXT NOT NULL,
      source         TEXT NOT NULL,
      normalized     TEXT NOT NULL,
      full           TEXT NOT NULL,
      country        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_address_designation ON ${ADDRESS_TABLE}(designation_id);
    CREATE INDEX IF NOT EXISTS idx_address_source ON ${ADDRESS_TABLE}(source, designation_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS ${ADDRESS_FTS_TABLE}
      USING fts5(normalized, content='${ADDRESS_TABLE}', content_rowid='rowid',
                 tokenize = 'unicode61 remove_diacritics 2');

    CREATE TRIGGER IF NOT EXISTS ${ADDRESS_TABLE}_ai AFTER INSERT ON ${ADDRESS_TABLE} BEGIN
      INSERT INTO ${ADDRESS_FTS_TABLE}(rowid, normalized) VALUES (new.rowid, new.normalized);
    END;
    CREATE TRIGGER IF NOT EXISTS ${ADDRESS_TABLE}_ad AFTER DELETE ON ${ADDRESS_TABLE} BEGIN
      INSERT INTO ${ADDRESS_FTS_TABLE}(${ADDRESS_FTS_TABLE}, rowid, normalized)
        VALUES ('delete', old.rowid, old.normalized);
    END;

    CREATE TABLE IF NOT EXISTS ${ADDRESS_STAMP_TABLE} (
      id    INTEGER PRIMARY KEY CHECK (id = 1),
      stamp TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ${SOURCE_HARVEST_TABLE} (
      source             TEXT PRIMARY KEY,
      harvested_at       TEXT,
      published_at       TEXT,
      attempt_started_at TEXT,
      attempt_status     TEXT NOT NULL CHECK (attempt_status IN ('harvested', 'failed')),
      parser_stamp       TEXT,
      withheld_stamp     TEXT,
      local_copy_stamp   TEXT,
      regulations_stamp  TEXT
    );

    CREATE TABLE IF NOT EXISTS ${DESIGNATION_RELATIONSHIP_TABLE} (
      source          TEXT NOT NULL,
      relationship_id TEXT NOT NULL,
      from_entry_id   TEXT NOT NULL,
      to_entry_id     TEXT NOT NULL,
      relation_type   TEXT NOT NULL,
      former          INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (source, relationship_id)
    );
    CREATE INDEX IF NOT EXISTS idx_designation_relationship_from
      ON ${DESIGNATION_RELATIONSHIP_TABLE}(source, from_entry_id);
    CREATE INDEX IF NOT EXISTS idx_designation_relationship_to
      ON ${DESIGNATION_RELATIONSHIP_TABLE}(source, to_entry_id);

    CREATE TABLE IF NOT EXISTS ${OFAC_REMOVAL_TABLE} (
      id               TEXT PRIMARY KEY NOT NULL,
      source           TEXT NOT NULL,
      source_entry_id  TEXT NOT NULL,
      entity_type      TEXT NOT NULL,
      primary_name     TEXT NOT NULL,
      program          TEXT,
      designation_date TEXT,
      removal_date     TEXT NOT NULL,
      publication_id   INTEGER NOT NULL,
      payload          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ofac_removal_entry ON ${OFAC_REMOVAL_TABLE}(source_entry_id);

    CREATE TABLE IF NOT EXISTS ${OFAC_REMOVAL_NAME_TABLE} (
      designation_id TEXT NOT NULL,
      name           TEXT NOT NULL,
      normalized     TEXT NOT NULL,
      name_type      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ofac_removal_name_designation
      ON ${OFAC_REMOVAL_NAME_TABLE}(designation_id);
    CREATE INDEX IF NOT EXISTS ${OFAC_REMOVAL_NAME_COMPACT_INDEX}
      ON ${OFAC_REMOVAL_NAME_TABLE}(REPLACE(normalized, ' ', ''));
    CREATE VIRTUAL TABLE IF NOT EXISTS ${OFAC_REMOVAL_NAME_FTS_TABLE}
      USING fts5(normalized, content='${OFAC_REMOVAL_NAME_TABLE}', content_rowid='rowid',
                 tokenize = 'unicode61 remove_diacritics 2');
    CREATE TRIGGER IF NOT EXISTS ${OFAC_REMOVAL_NAME_TABLE}_ai
      AFTER INSERT ON ${OFAC_REMOVAL_NAME_TABLE} BEGIN
      INSERT INTO ${OFAC_REMOVAL_NAME_FTS_TABLE}(rowid, normalized) VALUES (new.rowid, new.normalized);
    END;
    CREATE TRIGGER IF NOT EXISTS ${OFAC_REMOVAL_NAME_TABLE}_ad
      AFTER DELETE ON ${OFAC_REMOVAL_NAME_TABLE} BEGIN
      INSERT INTO ${OFAC_REMOVAL_NAME_FTS_TABLE}(${OFAC_REMOVAL_NAME_FTS_TABLE}, rowid, normalized)
        VALUES ('delete', old.rowid, old.normalized);
    END;

    CREATE TABLE IF NOT EXISTS ${OFAC_REMOVAL_IDENTIFIER_TABLE} (
      designation_id        TEXT NOT NULL,
      category              TEXT NOT NULL,
      key                   TEXT NOT NULL,
      number_key            TEXT,
      type                  TEXT NOT NULL,
      value                 TEXT NOT NULL,
      country               TEXT,
      validity              TEXT,
      note                  TEXT,
      issue_date            TEXT,
      issue_date_circa      INTEGER,
      valid_from            TEXT,
      expiration_date       TEXT,
      expiration_date_circa INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_ofac_removal_identifier_key
      ON ${OFAC_REMOVAL_IDENTIFIER_TABLE}(key, category);
    CREATE INDEX IF NOT EXISTS idx_ofac_removal_identifier_number_key
      ON ${OFAC_REMOVAL_IDENTIFIER_TABLE}(number_key, category) WHERE number_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_ofac_removal_identifier_designation
      ON ${OFAC_REMOVAL_IDENTIFIER_TABLE}(designation_id);

    CREATE TABLE IF NOT EXISTS ${OFAC_CHANGE_FILE_TABLE} (
      publication_id INTEGER PRIMARY KEY,
      uploaded_at    TEXT NOT NULL,
      published_date TEXT,
      read_at        TEXT,
      failed_at      TEXT
    );
    CREATE TABLE IF NOT EXISTS ${OFAC_CHANGE_CHECK_TABLE} (
      id        INTEGER PRIMARY KEY CHECK (id = 1),
      listed_at TEXT NOT NULL
    );
  `);
  // Added in place, not by a rebuild: the harvest dates in this table are recorded nowhere else.
  for (const column of missingHarvestColumns(handle)) {
    handle.exec(`ALTER TABLE ${SOURCE_HARVEST_TABLE} ADD COLUMN ${column} TEXT`);
  }
}

/** The columns releases after 0.8.0 added to `source_harvest` that this file's table lacks: all of them when it has no such table. */
function missingHarvestColumns(handle: SqliteHandle): string[] {
  const columns = new Set(
    handle
      .prepare<{ name: string }>(`SELECT name FROM pragma_table_info('${SOURCE_HARVEST_TABLE}')`)
      .all()
      .map((column) => column.name),
  );
  return ['parser_stamp', 'withheld_stamp', 'local_copy_stamp', 'regulations_stamp'].filter(
    (column) => !columns.has(column),
  );
}

/**
 * Whether {@link ensureDesignationAuxSchema} has something to write on a mirror
 * whose name and identifier indexes are current, as on the first open after an
 * upgrade. Two processes that open one file then both write, so the caller has to
 * hold the write lock before it reads.
 */
export function designationAuxSchemaIncomplete(handle: SqliteHandle): boolean {
  const table = handle.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  const index = handle.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?");
  const missingTable = [
    ADDRESS_PLACE_TABLE,
    ADDRESS_TABLE,
    DESIGNATION_RELATIONSHIP_TABLE,
    OFAC_REMOVAL_TABLE,
  ].some((name) => !table.get(name));
  const missingIndex = [NAME_COMPACT_INDEX, OFAC_REMOVAL_NAME_COMPACT_INDEX].some(
    (name) => !index.get(name),
  );
  return missingTable || missingIndex || missingHarvestColumns(handle).length > 0;
}

/**
 * Drop the name index, its FTS indexes, their triggers, and the address-place
 * index for {@link ensureDesignationAuxSchema} to recreate. `CREATE … IF NOT
 * EXISTS` never alters an existing table, so a name index in another shape — one
 * an earlier release wrote, without `suffix_terms` — is rebuilt from scratch.
 */
export function dropNameIndex(handle: SqliteHandle): void {
  handle.exec(
    `DROP TABLE IF EXISTS ${NAME_SUPPLEMENT_FTS_TABLE}; DROP TABLE IF EXISTS ${NAME_BLOCKING_FTS_TABLE}; DROP TABLE IF EXISTS ${NAME_FTS_TABLE}; DROP TABLE IF EXISTS ${NAME_TABLE}; DROP TABLE IF EXISTS ${ADDRESS_PLACE_TABLE};`,
  );
}

/**
 * Drop the identifier index and that of OFAC's removed entries, for
 * {@link ensureDesignationAuxSchema} to recreate. Like the name index, a table in
 * the shape an earlier release wrote is rebuilt from scratch — and must be, before
 * that DDL runs: it indexes `number_key`, which releases through 0.8.0 did not
 * create, and one insert and one lookup serve both tables, so neither can keep an
 * earlier release's columns. Both are projections of a stored `payload`.
 */
export function dropIdentifierIndexes(handle: SqliteHandle): void {
  handle.exec(
    `DROP TABLE IF EXISTS ${IDENTIFIER_TABLE}; DROP TABLE IF EXISTS ${OFAC_REMOVAL_IDENTIFIER_TABLE};`,
  );
}

/**
 * Drop the address index and its FTS virtual table, for
 * {@link ensureDesignationAuxSchema} to recreate on an address-index rebuild.
 */
export function dropAddressIndex(handle: SqliteHandle): void {
  handle.exec(`DROP TABLE IF EXISTS ${ADDRESS_FTS_TABLE}; DROP TABLE IF EXISTS ${ADDRESS_TABLE};`);
}

/**
 * Create the GLEIF mirror's auxiliary tables. Idempotent.
 *
 * - `lei_relationship`, indexed on both `child_lei` and `parent_lei` for
 *   bidirectional ownership traversal.
 * - `lei_reporting_exception`, one row per (LEI, category) with the reasons as a
 *   JSON array. Whether its data is loaded is read from the sync-state
 *   checkpoint, never from the table.
 * - `lei_name`, one row per distinct folded name of an entity — the legal name
 *   and every other and transliterated name, with its type — and `lei_name_fts`
 *   over it, kept in lockstep by triggers. The FTS indexes three columns:
 *   `normalized` (the name's fold tokens), `suffix_terms` (every proper suffix of
 *   a token in a script written without word separators, so a prefix lookup
 *   reaches it mid-name), and `jurisdiction_terms` (`jc<country>` and
 *   `jx<code>`, so a country and a subdivision each match one whole token —
 *   unicode61 would split `US-CA` into `us` and `ca`). `prefix='2 3'` makes the
 *   fuzzy pass's two- and three-code-point blocking prefixes index lookups.
 * - `lei_name_stamp`, the record of a completed build. A mirror written before
 *   the index existed gains these tables empty on open, and an empty index read
 *   as "no alternate names" would hide the legal names too — so whether the
 *   index serves resolution is read from the stamp, never from the table.
 * - `lei_entity_status_stamp`, the record of a completed golden-copy load that
 *   stored the status and successors of every entity in that copy. Never
 *   written on first open: an empty mirror's first load writes it, and a mirror
 *   an earlier release wrote stays unstamped until `mirror init`.
 */
export function ensureLeiAuxSchema(handle: SqliteHandle): void {
  handle.exec(`
    CREATE TABLE IF NOT EXISTS ${LEI_RELATIONSHIP_TABLE} (
      child_lei           TEXT NOT NULL,
      parent_lei          TEXT NOT NULL,
      relationship_type   TEXT NOT NULL,
      relationship_status TEXT,
      relationship_period TEXT,
      PRIMARY KEY (child_lei, parent_lei, relationship_type)
    );
    CREATE INDEX IF NOT EXISTS idx_rel_child ON ${LEI_RELATIONSHIP_TABLE}(child_lei);
    CREATE INDEX IF NOT EXISTS idx_rel_parent ON ${LEI_RELATIONSHIP_TABLE}(parent_lei);

    CREATE TABLE IF NOT EXISTS ${LEI_EXCEPTION_TABLE} (
      lei      TEXT NOT NULL,
      category TEXT NOT NULL,
      reasons  TEXT NOT NULL,
      PRIMARY KEY (lei, category)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS ${LEI_NAME_TABLE} (
      lei                TEXT NOT NULL,
      name               TEXT NOT NULL,
      normalized         TEXT NOT NULL,
      name_type          TEXT NOT NULL,
      suffix_terms       TEXT NOT NULL,
      jurisdiction_terms TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lei_name_lei ON ${LEI_NAME_TABLE}(lei);

    CREATE VIRTUAL TABLE IF NOT EXISTS ${LEI_NAME_FTS_TABLE}
      USING fts5(normalized, suffix_terms, jurisdiction_terms,
                 content='${LEI_NAME_TABLE}', content_rowid='rowid',
                 tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');

    CREATE TRIGGER IF NOT EXISTS ${LEI_NAME_TABLE}_ai AFTER INSERT ON ${LEI_NAME_TABLE} BEGIN
      INSERT INTO ${LEI_NAME_FTS_TABLE}(rowid, normalized, suffix_terms, jurisdiction_terms)
        VALUES (new.rowid, new.normalized, new.suffix_terms, new.jurisdiction_terms);
    END;
    CREATE TRIGGER IF NOT EXISTS ${LEI_NAME_TABLE}_ad AFTER DELETE ON ${LEI_NAME_TABLE} BEGIN
      INSERT INTO ${LEI_NAME_FTS_TABLE}(${LEI_NAME_FTS_TABLE}, rowid, normalized, suffix_terms, jurisdiction_terms)
        VALUES ('delete', old.rowid, old.normalized, old.suffix_terms, old.jurisdiction_terms);
    END;

    CREATE TABLE IF NOT EXISTS ${LEI_NAME_STAMP_TABLE} (
      id    INTEGER PRIMARY KEY CHECK (id = 1),
      stamp TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ${LEI_ENTITY_STATUS_STAMP_TABLE} (
      id    INTEGER PRIMARY KEY CHECK (id = 1),
      stamp TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ${LEI_SIGNATURE_TABLE} (
      rowid INTEGER PRIMARY KEY,
      signatures TEXT NOT NULL,
      jurisdiction_terms TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS ${LEI_SIGNATURE_FTS_TABLE}
      USING fts5(signatures, jurisdiction_terms, content='${LEI_SIGNATURE_TABLE}', content_rowid='rowid',
                 tokenize = 'unicode61 remove_diacritics 2');
    CREATE TRIGGER IF NOT EXISTS ${LEI_SIGNATURE_TABLE}_ai AFTER INSERT ON ${LEI_SIGNATURE_TABLE} BEGIN
      INSERT INTO ${LEI_SIGNATURE_FTS_TABLE}(rowid, signatures, jurisdiction_terms)
        VALUES (new.rowid, new.signatures, new.jurisdiction_terms);
    END;
    CREATE TRIGGER IF NOT EXISTS ${LEI_SIGNATURE_TABLE}_ad AFTER DELETE ON ${LEI_SIGNATURE_TABLE} BEGIN
      INSERT INTO ${LEI_SIGNATURE_FTS_TABLE}(${LEI_SIGNATURE_FTS_TABLE}, rowid, signatures, jurisdiction_terms)
        VALUES ('delete', old.rowid, old.signatures, old.jurisdiction_terms);
    END;
    CREATE TRIGGER IF NOT EXISTS ${LEI_NAME_TABLE}_remove_signature AFTER DELETE ON ${LEI_NAME_TABLE} BEGIN
      DELETE FROM ${LEI_SIGNATURE_TABLE} WHERE rowid = old.rowid;
    END;
    CREATE TABLE IF NOT EXISTS ${LEI_SIGNATURE_STAMP_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1), stamp TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ${LEI_ADDRESS_PLACE_TABLE} (
      place TEXT PRIMARY KEY NOT NULL,
      count INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${LEI_ADDRESS_PLACE_STAMP_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      stamp TEXT NOT NULL
    );
  `);
}

/**
 * Build the B-tree strict resolution reads exact names through, in one pass over
 * `lei_name`. Idempotent. Never part of {@link ensureLeiAuxSchema}: that runs on
 * the first open, which can be a request, and on full GLEIF this is a
 * 4,000,000-row build. The `mirror` commands run it; once built, SQLite keeps it
 * current on every write, whichever release makes the write.
 */
export function createLeiNameNormalizedIndex(handle: SqliteHandle): void {
  handle.exec(
    `CREATE INDEX IF NOT EXISTS ${LEI_NAME_NORMALIZED_INDEX} ON ${LEI_NAME_TABLE}(normalized)`,
  );
}

/** True when {@link LEI_NAME_NORMALIZED_INDEX} exists. */
export function hasLeiNameNormalizedIndex(handle: SqliteHandle): boolean {
  return (
    handle
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`)
      .get(LEI_NAME_NORMALIZED_INDEX) !== undefined
  );
}
