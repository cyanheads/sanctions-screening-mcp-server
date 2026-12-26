# sanctions-screening-mcp-server design

This server screens names and identifiers against eleven sanctions and export-control lists, and resolves companies through the GLEIF legal-entity registry. It answers every request from a local SQLite mirror.

This document records what was decided and why, for someone about to change it. [mirror.md](mirror.md) covers loading, refreshing, and upgrading the data. The [README](../README.md) describes the tools. Measurements name the lists they were taken on; the 2026-10-03 lists held 102,467 names.

- [What the server is](#what-the-server-is)
- [Sources](#sources)
- [Stored data](#stored-data)
- [Loading and refreshing](#loading-and-refreshing)
- [Lookups and results](#lookups-and-results)
- [Matching](#matching)
- [GLEIF entities and ownership](#gleif-entities-and-ownership)
- [Known gaps](#known-gaps)

## What the server is

### A screening aid

A hit is a candidate to check against the official source, and an empty result is not a clearance. Every screening tool says so in its description and in its output. A model that reads only a tool result would otherwise pass a fuzzy hit on as a verdict.

### Every read comes from the local mirror

All sources are free bulk downloads that need no key. One local index makes it possible to screen every list in one call, and no request waits on an upstream or its rate limit. GLEIF is mirrored too, instead of read from its live API: about 3.5 million entities fit SQLite, and screening an ownership chain needs entities and lists side by side. A tool whose mirror was never loaded fails as `mirror_not_ready`; only `sanctions_list_sources` answers without one.

The two mirrors are separate files, `sanctions.db` and `sanctions.gleif.db`. The framework keeps one sync state per database, and the two have different lifecycles.

### Sanctions lists and GLEIF share one server

An LEI tells two companies of the same name apart and leads to their parents and subsidiaries, which can then be screened. `sanctions_trace_ownership` with `screenNodes: true` does both in one call. A GLEIF parent is a company that consolidates the entity in its accounts. GLEIF never names the people who own it.

### Read-only tools, no DataCanvas

The data belongs to its publishers, so no tool writes. Results are records to read and follow up, not rows to compute over, so nothing is staged for SQL. The resources repeat data the tools return, for clients that load context by URI, and the prompt sequences existing tools.

## Sources

| Codes | List | Default file | License |
|:--|:--|:--|:--|
| `ofac_sdn`, `ofac_consolidated` | OFAC SDN and Consolidated lists | [`SDN_ADVANCED.XML`](https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN_ADVANCED.XML), [`CONS_ADVANCED.XML`](https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_ADVANCED.XML) | US government public domain |
| `eu` | EU Consolidated Financial Sanctions List | [`xmlFullSanctionsList_1_1`](https://webgate.ec.europa.eu/fsd/fsf/public/files/xmlFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw) | Freely redistributable |
| `uk` | UK Sanctions List (FCDO) | [`UK-Sanctions-List.xml`](https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.xml) | Open Government Licence v3.0, attribution required |
| `un` | UN Security Council Consolidated List | [`consolidated.xml`](https://scsanctions.un.org/resources/xml/en/consolidated.xml) | Freely redistributable |
| `bis_el`, `bis_dpl`, `bis_uvl`, `bis_meu`, `state_dtc`, `state_acn` | BIS Entity, Denied Persons, Unverified, and Military End User lists; State ITAR Debarred and Nonproliferation Sanctions | trade.gov [Consolidated Screening List](https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.json) (CSL), one JSON file | US government public domain, under the [ITA terms](https://developer.trade.gov/terms-of-service) |
| GLEIF | Level 1 entities (`lei2`), Level 2 relationships (`rr`), reporting exceptions (`repex`) | [Golden Copy API](https://goldencopy.gleif.org), zipped XML, published three times a day | CC0 1.0 |

The EU token is a fixed part of a public path, not a credential. Every URL can be overridden, for tests and for restricted networks.

This product uses the International Trade Administration’s Data API but is not endorsed or certified by the International Trade Administration. The ITA asks users to verify CSL candidates against the agency lists and the Federal Register.

### The UK source is the UK Sanctions List

The OFSI Consolidated List closed on 28 January 2026. The FCDO's UK Sanctions List is now the only official UK list.

### OFAC is read from the advanced files

They link documents, addresses, relationships, and designation events to a party, and carry the reference tables that name each type. The standard files (`SDN.XML`, `CONSOLIDATED.XML`) still parse when a URL override points at them, with less in them: no designation date, legal basis, relationships, or features. They have no reference tables either, so their documents are checked against a fixed list of the types OFAC published on 2026-09-23. A type added since is dropped on that path, since the other choice is to store a descriptive note as an identifier.

### The six BIS and State lists come from one download

A run downloads the CSL file once, checks the whole envelope, and writes each list to a temporary file that the normal per-list harvest then reads. A failed download or an invalid file therefore fails all six lists, and nothing is removed from any of them. A list that is missing from the file's metadata, or yields no usable record, fails alone. The file also repeats Treasury's lists; those are skipped, because OFAC's own files are already mirrored.

### CSL records keep their published ID and wording

`sourceEntryId` is the CSL `id` as published. It can change when the publisher edits a record, so every surface that takes or returns one says so, and a miss advises screening the name again instead of suggesting a delisting. A record without a type stays `unknown`, and name screens restricted to a type still return it. License requirements, Federal Register notices, and end dates are stored as labelled features, never as a legal status.

## Stored data

Every list is reduced to one `designation` row per entry, with the full record as JSON in `payload`. Names, identifiers, and OFAC relationships also get tables of their own.

### `designation`

The primary key `id` is `{source}:{source_entry_id}`.

| Column | Contents |
|:--|:--|
| `source` | One of the eleven codes above |
| `source_entry_id` | The list's own entry ID |
| `entity_type` | `person`, `organization`, `vessel`, `aircraft`, or `unknown` |
| `primary_name` | As published. For the EU, see [below](#the-eu-primary-name-is-chosen-by-script) |
| `normalized_name` | The folded primary name, indexed for full-text search |
| `program` | The sanctions program or regime. Several are joined with `, ` on OFAC and `; ` on CSL |
| `legal_basis` | The instrument, as published, several joined with `; `. Null for UN and CSL |
| `designation_date` | The date the source gives the designation, never an update or regulation date. Null when unpublished |
| `reference_number` | The list's published reference number: UN `REFERENCE_NUMBER`, EU `euReferenceNumber`, UK `OFSIGroupID`. Null elsewhere |
| `un_reference_number` | The UN reference a UK or EU entry implements, as published. Null elsewhere |
| `payload` | Aliases, identifiers, addresses, dates of birth, nationalities, features, remarks, `lastUpdated` (UK, UN), and the UK's `statementOfReasons`, `parentCompanies`, and `subsidiaries` |

Folding decomposes a name (NFKD), drops accents and other combining marks, lowercases it, turns `ς` into `σ`, drops the Arabic tatweel, and replaces every run of characters that are not letters or digits with one space. Letters of every script survive. The Spacing Modifier Letters block counts as punctuation, because its characters stand in for apostrophes.

### What each list supplies

**OFAC advanced**

| Stored | From |
|:--|:--|
| Entry ID, primary name | `DistinctParty/@FixedRef`; the alias marked `Primary` |
| Program, legal basis, designation date | `SanctionsEntry`: the measures' comments; the `LegalBasisShortRef` of each event; the earliest event date. Date and basis come only from entries on the source's own lists: the SDN List for `ofac_sdn`, every other list for `ofac_consolidated` |
| Identifiers | `IDRegDocument` with its issuing country and `ValidityID`, then text features that identify a party: SWIFT/BIC, contact details, call signs, tail and serial numbers, D-U-N-S, ISIN, and every `Digital Currency Address - <code>` |
| Addresses, nationalities | `Location` features; `Nationality Country` and `Citizenship Country` features |
| Births | `Birthdate` and `Place of Birth` features |
| Features | Every other feature, typed by its label: vessel flag and tonnage, aircraft model, title, gender, sanctions notes |

**OFAC standard** (only through a URL override): `idList` and `vesselInfo/callSign` for identifiers, `addressList`, `dateOfBirthList` and `placeOfBirthList`, `nationalityList` and `citizenshipList`, and `remarks`.

**EU**

| Stored | From |
|:--|:--|
| Entry ID | `sanctionEntity/@logicalId` |
| Program, legal basis, designation date | The entity's own `regulation` (`programme`, `numberTitle`) and `@designationDate` |
| Identifiers | `identification`, its true flags among `knownExpired`, `knownFalse`, `reportedLost`, and `revokedByIssuer` as `validity`; then `contactInfo`, relabelled `Website`, `Phone Number`, `Email Address`, or `Fax Number` |
| Addresses, nationalities, births | `address`; `citizenship`; `birthdate`, which holds date and place together |
| Features, remarks | Each distinct `nameAlias/@function`; the entity's `remark`, then each distinct remark on its names |

**UK**

| Stored | From |
|:--|:--|
| Entry ID, primary name | `UniqueID`; the first published name |
| Program and legal basis | `RegimeName` for both, since the UK names a regime by its regulations |
| Designation date, last update | `DateDesignated`, `LastUpdated` |
| Aliases | The other names, then `NameNonLatinScript` as `aka` |
| Identifiers | Passport, national identifier, business registration, and IMO numbers, then phones, emails, and websites. No issuing country |
| Addresses, nationalities, births | `Addresses/Address`; under `IndividualDetails`, `Nationality`, `DOB`, and `BirthDetails/Location` |
| Features | `DesignationSource` and `SanctionsImposed`, then the ship details other than the IMO number, each typed by its element name |
| Other text | `UKStatementofReasons`, `ParentCompanies`, `Subsidiaries`; `OtherInformation` as remarks |

**UN**

| Stored | From |
|:--|:--|
| Entry ID | `DATAID` |
| Program, designation date | `UN_LIST_TYPE`; `LISTED_ON` without its UTC offset |
| Aliases | `INDIVIDUAL_ALIAS` or `ENTITY_ALIAS`, then `NAME_ORIGINAL_SCRIPT` typed `primary` |
| Identifiers | `INDIVIDUAL_DOCUMENT` with `ISSUING_COUNTRY`, else `COUNTRY_OF_ISSUE` |
| Addresses, nationalities, births | The address, `NATIONALITY`, date-of-birth, and place-of-birth elements |
| Features, last update, remarks | `DESIGNATION` (a role or office); the latest `LAST_DAY_UPDATED`; `COMMENTS1` |

**CSL**

| Stored | From |
|:--|:--|
| Entry ID, program, designation date | `id`; `programs`; `start_date`, rewritten from US form to ISO when it is a calendar date |
| Identifiers | `ids`, then `call_sign`, `vessel_registration`, `vessel_imo`, and `aircraft_tail_number` |
| Addresses, nationalities, births | `addresses`; `nationalities` and `citizenships`; `dates_of_birth` and `places_of_birth` as published |
| Features | License requirement and policy, Federal Register notice, standard order, end date, country, source URLs, title, and vessel type, flag, owner, and tonnage |

### Rules every normalizer follows

- **An entry needs an ID and a name.** One without either is dropped and counted in the log. An invented ID would change on every refresh. A name containing U+FFFD was damaged in decoding and is not used.
- **Absent stays absent.** A value with no letter or digit, or one that is only `N/A`, `na`, or `unknown`, is not stored. Names and country codes are exempt, because `Na` is a surname and `NA` is Namibia. An address country is never read as a nationality.
- **Addresses** run from the most specific part to the country, joined with `, `.
- **Dates of birth keep their published precision**, in ISO 8601: `1960-05-02`, `1960-05`, `1960`, or an interval such as `1955/1957` or `../1980`. `circa: true` marks a date the source calls approximate. Text with no ISO form, such as the UK's `15/08/19yy`, stays as published. CSL dates are not rewritten.
- **A date and a place of birth are paired only when the source pairs them.** The EU publishes both in one element. On OFAC, UK, and UN records they are paired when there is exactly one of each. CSL dates and places are never paired.
- **OFAC references resolve through the file's own tables.** A reference to an ID the file does not define drops that one value, and the party is still stored. An undefined validity ID is the exception and reads `unknown (ValidityID N)`, since dropping it would pass the document off as valid.
- **Alias types come from the list's label.** `f.k.a.` is `fka`. A label that starts with "low", an OFAC low-quality mark, or an EU alias not marked strong is `low-quality-aka`. The EU mentions former names only in remarks, which are kept as remarks and never read into a type.
- **Entity references are decoded once, while parsing.** Stored text is never decoded again. A document's own DOCTYPE entities are never expanded.

### Identifier marks are reported, never acted on

`validity` holds the list's own words for a document it knows to be bad, such as `Fraudulent`. A lookup still matches a marked number, because the listed party may present it. No mark never means valid. An EU `validTo` date in the past is not a mark, since the EU sets `knownExpired` itself.

### Descriptive values are one group, typed by the list's label

OFAC alone publishes dozens of feature labels and adds more. An allow-list would need a code change for each, so everything that does not identify a party goes into `features` under its published label. No index reads that group, so a screen never matches a vessel's flag. The UK measures come from the published text and not from its indicator flags, which are all false on shipping and trade sanctions.

### The EU primary name is chosen by script

The EU publishes aliases in several languages and marks none as primary. The first is often Greek, Cyrillic, or a Swedish spelling: the rule below picks another for 3,402 of 6,269 entities.

1. The first Latin-script alias that carries a `function`.
2. If there is none and the first alias is in another script, the first Latin-script alias tagged `EN`. Without one, the first that has no language tag, then the first in any language.
3. Otherwise the first alias.

### `name` and its indexes

One row per name and alias.

| Column | Contents |
|:--|:--|
| `designation_id`, `name`, `name_type` | The entry, the name as published, and `primary`, `aka`, `fka`, or `low-quality-aka` |
| `normalized` | The folded name |
| `phonetic` | The Double-Metaphone key of each Latin word |
| `suffix_terms` | Every ending (two characters or more) of a word in a script written without spaces |
| `comparison_normalized`, `comparison_phonetic` | The folded name, followed by its romanized form when it is in the Russian alphabet, and the phonetic keys of both |
| `signatures` | The first four characters of each of those words, and those four with one left out |

| Full-text index | Columns | Read by |
|:--|:--|:--|
| `name_fts` | `normalized` | Strict matching |
| `name_blocking_fts` | `normalized`, `suffix_terms`, `phonetic` | Fuzzy candidate lookup |
| `name_supplement_fts` | `comparison_normalized`, `comparison_phonetic`, `signatures` | The second fuzzy lookup, and the romanized read |

`name_fts` stays on one column because an earlier release searches all of its columns. With phonetic keys in it, a rolled-back release returns strong hits it should not: `al` reached 3,790 designations instead of 2,345.

### `designation_identifier`

One row per published identifier: `designation_id`, `category`, `key`, `number_key`, and the published `type`, `value`, `country`, and `validity`.

| Category | Labels |
|:--|:--|
| `imo` | `Vessel Registration Identification`, `IMO Number`, `IMO (vessel identification)`; or any unclassified label whose value is `IMO` and seven digits |
| `swift_bic` | `SWIFT/BIC`, `SWIFT BIC`; or an unclassified label whose value is a labelled BIC |
| `digital_currency_address` | `Digital Currency Address - <code>` |
| `passport` | The passport labels of each list, Spanish and French included |
| `national_id` | Labels for a personal identity number, under each country's own name for it (`C.U.R.P.`, `D.N.I.`, `SSN`) |
| `other` | Everything else, including tax, registration, and contact values |

The full label table is in `identifier-matching.ts`. A label that lists also use for companies, such as `Identification Number`, stays in `other`: as a `national_id`, a company number would be lost to the registration-number cross-reference.

Two values match when their keys are equal. Every key is in NFKC form with spaces, dashes, invisible characters, and `. / , : # ( ) +` removed, and all but wallet addresses are uppercased.

- An `imo` key also drops a leading `IMO`, with or without a word for "number".
- A `swift_bic` key is the first eight characters, so a branch code finds its bank.
- A wallet address keeps its case unless its shape is case-insensitive: hex, single-case bech32, or cashaddr. The shape decides and not the currency, because USDT and USDC exist both as base58 and as hex.

### A label inside a number never decides a match

Lists print `INN: 7831000122` where a caller types `7831000122`, and the reverse. A value holding one label and one number is therefore indexed whole in `key` and as the bare number in `number_key`, and a caller's value is split the same way. When a caller's label names IMO or SWIFT/BIC, the bare number is looked up in that category alone. Contact values are never split, since a phone field can hold several numbers, and a wallet address gets no second key. Replaying 39,710 published values lost no hit, gained 954, and gave a result to 376 values that had none.

### `designation_relationship`

OFAC's links between profiles: `source`, `relationship_id`, `from_entry_id`, `to_entry_id`, `relation_type`, and `former`. OFAC's relationship IDs are unique within one file only, so the key includes the source. In a result, `from` means the entry is the subject of the relation and `to` means the linked entry is. A link whose other end is not stored is left out.

### GLEIF tables

| Table | Contents |
|:--|:--|
| `lei_entity` | `lei`, `legal_name`, `normalized_name`, `other_names`, `jurisdiction`, `status` (GLEIF's `RegistrationStatus`), `legal_address`, `headquarters_address`, `registration_authority_id`, `registration_authority_entity_id`, `last_update`, and `payload`, which adds typed alternate names, `entityStatus`, and `successors` |
| `lei_name` | One row per distinct folded name of an entity, legal and alternate, with its GLEIF type. Its index `lei_name_fts` covers `normalized`, `suffix_terms`, and `jurisdiction_terms` |
| `lei_name_signature` | The typo signatures of each name, with an index of their own |
| `lei_relationship` | `child_lei`, `parent_lei`, `relationship_type`, `relationship_status`, `relationship_period`, indexed from both ends |
| `lei_reporting_exception` | The reasons an entity gives for naming no parent, per LEI and parent level |

### Indexes record which run and rules built them

The name and identifier indexes are copies of what `payload` holds, so they are rebuilt and never altered in place. Each carries a stamp with its rules version and the sync run it was built for. A stamp that does not match the stored data triggers a rebuild before the next read, which needs no download. An index from before a rollback would otherwise answer from missing rows, and a missing hit reads as a clearance.

The check runs again whenever another process has written to the file, which SQLite's `PRAGMA data_version` reports in about 3 µs. A check at startup alone misses an older release that opens the same file and rebuilds the index in its own shape. In that case `7831000122` fell from three matches to two with no error.

The GLEIF indexes cover about four million names. The `mirror` commands build them, never a request or the schedule, and later writes keep them current. Until one is built, resolution works without it.

### A new `designation` column needs a migration

The store creates tables and the indexes listed in its spec before it runs migrations. An index on a new column would fail to open a mirror an earlier release wrote. The migration adds the column where it is missing and then creates its index. Existing rows get values at the next refresh.

A `payload` field needs no migration. A new field read from a list does need an entry in `PARSER_ADDITIONS`; see [results name lists that are not current](#results-name-lists-that-are-not-current).

## Loading and refreshing

### Lists are harvested in full

Together they hold tens of thousands of entries, few enough to read again each time. A refresh stores every record anew, so a parser fix reaches a whole list at once.

### Every source is streamed

A parser that needs the whole document peaked at 12 to 16 times its size, about 15 GiB for a one-month GLEIF delta. The streaming path read the same file in about 150 MiB. It cuts complete records out of the text and hands each to the XML parser, which works because no record nests inside another of its name. OFAC publishes addresses and documents before the parties that refer to them, so those are kept as short strings while the parties are read, about 9.5 MiB for the SDN file of 2026-09-23. Programs, dates, and legal bases come after the parties. Until they are applied, a party keeps the values it had, so a harvest cut short does not blank them.

### A list only shrinks after a complete document

When a harvest finishes, entries the document no longer holds are deleted. Wrongly emptying a list is the worst failure for a screening tool, so three conditions apply:

- The harvest succeeded.
- The document's root element closed, with nothing but whitespace, comments, or processing instructions after it. A cut transfer can end without an error, and half of a UN file reads as a complete, shorter list (479 of 1,011 records).
- The deletion removes at most half of the stored list (`MAX_PRUNE_SHARE`). A complete file can still be a test file, a delta, or a new schema whose records are rejected. Over the limit, nothing is deleted and the list still counts as harvested. The log and every result over the list give the count, because a match there may be a party the list has dropped. A real mass delisting is applied by loading a new, empty mirror.

An entry that is still published but can no longer be read is deleted like a delisted one. The mirror holds what the latest document supports. OFAC's links between profiles are replaced under the same conditions.

### One failed list does not stop the others

A list that fails keeps its entries and deletes nothing. The remaining lists are still harvested, GLEIF is still refreshed, and the run then fails with every failed list named. GLEIF continues because a list that stays down for a month would otherwise push GLEIF past its longest delta. `sanctionsAsOf` moves only on a run in which every list succeeded.

### A run finishes together with its indexes

The index rebuild and each list's outcome are written in one transaction, before the run is recorded as `complete` or `error`. Until then, every process sees `in_progress`. If the state were written first, a process opening the mirror in between would see a finished run beside the old index. A run that was killed also reads `in_progress` until the next one, because a time limit for calling it dead would be a guess. A run that lost its lease to another process writes nothing.

### Every run has a time limit

`init` stops after 8 hours and a refresh after 4. A stalled run would otherwise block every later scheduled one. A download must send its headers within 120 seconds; after that only the run's limit applies, because a healthy transfer can outlast any fixed limit.

### Scheduled refreshes run in a child process

SQLite writes are synchronous and would block the server's event loop. WAL mode lets the server keep reading while the child writes. On timeout or shutdown the child gets five seconds to finish, and is then killed. The server waits for it to exit before closing its own files. The schedule applies GLEIF deltas only and never starts a full load.

### GLEIF is refreshed from a checkpoint

The mirror records, for each dataset, the `ContentDate` of the last file applied. A refresh uses the smallest delta window (`IntraDay`, `LastDay`, `LastWeek`, `LastMonth`) that starts at or before that date. A choice based on the clock would skip any gap longer than its window and still report current data.

- Records are applied in document order, each on its own key, as an update or a deletion. A delta holds only what changed, so an entity's other relationships are left alone.
- `leiAsOf` and the checkpoint move together, after all datasets are applied. An interrupted refresh is repeated from the same point with the same result.
- With no checkpoint, or one older than a month, nothing is applied and the run asks for `mirror init`. A date guessed from `leiAsOf` would be later than the data and pick too short a window.
- `init` clears the checkpoint first, so a load that dies half way leaves nothing to apply deltas to.

### Results name lists that are not current

A caller reads a miss as good news unless the answer says otherwise. The results of the screening, listing, and lookup tools therefore carry a `notice` that names each list they cover that is behind, has no recorded harvest, or has no entries. A `designation_not_found` says the miss does not show a delisting.

A list harvested by an earlier release may lack fields this one reads. `source_harvest` records the parser version of each harvest, and `PARSER_ADDITIONS` in `source-harvest.ts` lists what each version added. Results that show such a field name the lists that may lack it, until each is harvested again.

### Dates mean what their field says

`lastHarvestedAt` is this server's own harvest of one list. `publishedAt` is the date the publisher put on that document, as published. It does not say when the list last changed: the UN's date moves every day.

## Lookups and results

### Identifier lookup is a tool of its own

Vessel, payment, and wallet screening starts from a number. Passed to a name tool, a number matches nothing or unrelated names. `sanctions_screen_identifier` compares keys, so it has no score. It returns one hit per party and does not page: the most widely shared values on the 2026-09-25 lists, a phone number and a website, each appear on 12 designations.

### An OFAC party on both files is one hit

OFAC publishes some parties in both files under one entry ID, 93 of them on the 2026-10-03 lists. As two hits they fill pages with copies: 10 pairs on the first page for `Sberbank`. The hit shows one record's fields, the SDN record on a tie, so every field belongs to its `source`, and `sources` names both lists. The records are not merged, because 77 of the 93 carry a different date in each file. The exceptions are fields that say what matched, which cover both records. Grouping happens when results are read, so each record can still be opened under its own list. Entries of different regimes are never grouped, since each is a separate designation.

### Tied results are in list and ID order

Ties are ordered by list, then entry ID with numbers compared as numbers, then by character, since UK IDs such as `RUS0251` and `RUS251` compare equal as numbers. Paging needs a fixed order. Neither the list nor the designation date says anything about match quality, so neither is used as if it did.

### A designation can be looked up by its reference number

Notices cite UN and EU entries by reference number (`QDe.004`, `EU.27.28`), not by entry ID. `entryId` is tried as the entry ID, then as the list's own reference number, then as the UN reference a UK or EU entry implements. The lists pad UN references differently (`LYi.28`, `LYi.028`), so other paddings are tried last. When two entries share a reference, as eleven UK Group IDs did, the lookup fails as `reference_ambiguous` and names them.

### A program filter matches whole programs

Program names are long published strings, and `Russia` is part of several. Case, accents, and punctuation are ignored, but part of a name never matches. When nothing matches, the notice lists the published programs that contain the text, or every program if none does, because the next call needs the exact name.

### A date window counts what it cannot place

`designatedFrom` and `designatedTo` filter on the designation date, which can be earlier than the day a list published the entry. The tool never calls the results new. Entries with no date, or with text that is not a date, are left out and counted per list.

### Input aliases must have one meaning

Callers send `query` for a name and `sourceEntryId` for `entryId`. These are declared as `inputAliases`, which leaves the advertised schema unchanged. A name with a second reading is rejected: `country` on `sanctions_resolve_entity` could mean the country of the headquarters, while the filter reads the legal jurisdiction.

### Published text is escaped only in `content[]`

`structuredContent` carries every string as published. In `content[]` it is escaped so that Markdown reads back the same text: an alias that starts with `7. ` would otherwise become a list item. The escape belongs in `format()`. A joined list is escaped as one string, because a name ending in `&amp` followed by `; ` would form an entity.

### The designation resource decodes its ID

The framework passes a URI variable on as it appears in the URI, so a percent-encoded ID would miss. The handler decodes it once. A malformed escape is `designation_not_found`.

## Matching

### Only measured signal is returned

A hit carries its match type, the name that matched, and, when approximate, two measurements. `score` is the raw Jaro-Winkler similarity of the closest pair of words, or of the two whole names where that is higher. `queryTokenCoverage` counts the query's words the name accounts for. They are never combined: a confidence percentage built from chosen weights would look like evidence. Both are needed, because every name that shares one word with the query scores 1.

### Strict by default

`exact` is an equal folded name. `strong` is a name that holds every word of the query, in any order. A fuzzy pass runs when the caller asks for one, or to complete a strict screen as described below, and its hits are `approximate`.

### A name is read into parts, the query and the listed name alike

`name-reading.ts` does this once per name, and every pass that compares spellings uses the result.

| Part | Examples | What it does |
|:--|:--|:--|
| Own word | `Rosneft`, `Oil` | Decides whether a name is returned, its score, and its place |
| Initial | the `V.` of `V. Putin` | Stands for a word it starts |
| Legal form, ship's prefix, country code | `PJSC`, `M/V`, `UK` | One part, however many words it is written with. A shared form adds coverage and can lift a complete one-word name in a query mixing common and rare words |
| Article or preposition | `al`, `of` | Counts toward coverage only |

A name that holds nothing but forms, letters, and articles is compared by those.

Forms are set apart because they are the most common words on the lists and say nothing about which company is meant. Compared like other words, they made `Sovcomflot Ltd` match fifty unrelated `Ltd` companies, and a form written in full outweighed the name beside it: with `Открытое акционерное общество` in front, 25 of 80 listed companies came first. Read as one part, 71 do.

### A legal form matches in any spelling

`FORM_SPELLINGS` in `legal-forms.ts` gives each form its other spellings: `Ltd` and `Limited`, `LLC` and `OOO`, in transliteration, in Cyrillic, and in full. Such a match is `strong`. Forms the lists pair only as a translation or after a re-registration stay different: `LLC` is not `Ltd`, and `JSC`, `PJSC`, `OJSC`, and `CJSC` are four forms. Strict GLEIF resolution compares words as typed and does not use the table.

### `Public Company Limited` holds three forms

The lists publish it beside a `Limited` alias of the same company, never beside `PLC`. A query written this way asks for a `PLC`, while a listed name written this way is found by `PLC`, `Company`, or `Limited`. Read only as `PLC`, such names were lost to queries ending in `Ltd` (12 hits over 325 queries). `COMPOUND_FORMS` has the few spellings of this kind.

### Separate letters are read by whose name it is

`S.A.` is a company form and also two initials. In a person's name the letters are initials, so `S.A. Hassan` does not meet `Sa'id Hassan`. In any other name they are one word, which may be a form: `S.A.` is `sa`, and `M.S.D.` is the same word as `MSD`. A record with no entity type is read both ways.

A form this short can also be the first word of a name, as in `SC Johnson`. A query that opens with one asks for it, unless the listed name has no other word than the ones that match.

### A strict hit settles its list, and the others are completed

Lists with no strict hit get a fuzzy pass that keeps only names accounting for every word of the query except legal forms and articles, by spelling, initial, or sound. If no list has a strict hit, the full fuzzy pass runs on all of them. Two alternatives were rejected:

- Letting any strict hit stop the fuzzy pass everywhere. A hit on one list then hides spelling variants on the others: `Vladimir Poutine` matched the EU and hid the OFAC and UK records.
- Completing with every fuzzy candidate. Over 200 listed names that added 3,602 hits, mostly noise, against 64 for full coverage.

### A hit through letters alone settles nothing

When separate letters are read as a legal form (`S.A.`, `a. s.`) or as two-letter initials (`V.V.`), they may be a person's initials. `SA Lebedev` meets an institute named after S.A. Lebedev, which must not hide the Lebedev on the same list. If every strict hit is of this kind, the full fuzzy pass runs: over 311 company queries it returned 590 of 635 records of the same company, against 527 for the completion. By contrast, a non-form dotted acronym of three or more letters (`S.M.G.`, `M.S.D.`) reads as a word of an organization's name and settles its list.

### The UK and UN lists are always completed for non-Latin names

Both publish a native-script name on only some records, so a strict hit on one record can hide another of the same party. `Альфа-Банк` matched a Belarusian bank and hid the Russian one. Completing every list this way was rejected: over 785 such names it added 4,091 hits, 3,754 of them on other lists, and 39 of 40 drawn at random were unrelated.

### Settled lists are also read in romanized form

A list may hold a party only in transliteration. For a query in the Russian alphabet, the lists a strict hit settled are searched for names that hold every romanized word exactly, with one name word for each native word. `Мэр Мер` finds `Mer Mer`, not `Mer Trading`. Over 14,417 native-script names this adds 133 hits on 44 names and changes no other.

### Romanization is for comparison only

Russian letters are mapped by the fixed table `RUSSIAN_LATIN` in `text-matching.ts`, for queries and published names alike. The result is never shown as a published name, and a match through it is `approximate`. No other script is romanized, and GLEIF names are not, because GLEIF publishes its own transliterations.

### What admits a name to a fuzzy result

A name is admitted in one of two ways:

- **The whole names are alike.** Without their legal forms they score at least `minScore`, and the shorter is at least half as long as the longer. This catches spacing, such as `Van den Berg` and `Vandenberg`. Without the length rule, Jaro-Winkler's bonus for a shared start gives `nicolas` and `nicolas maduroo moros` 0.87, above the default floor of 0.85. False matches measured a length ratio of 0.375 or less, real spacing variants 0.83 or more.
- **A word matches, and enough of the query is accounted for.** One of the query's own words matches at `minScore` or more, and one of these holds:
  - The name accounts for half of the query's parts, or for all of its own words when those are fewer. A legal form counts as a part here, so `Rosneft Oil Company` has three, and a name that shares only `Oil` is left out.
  - Every own word of the listed name pairs by spelling, and there are at least half as many pairs as distinct words in the query, excluding initials, articles and forms. In `TRINITI JSC Singapore`, the two words are `TRINITI` and `Singapore`. A listing for `TRINITI` qualifies. A listing for `TRINITI Industries` still has to meet another rule.
  - The name holds every rarer word of a query that mixes them with common ones.

### Common words do not outweigh the name

A word held by more than 200 listed names is common. That is 126 words on lists with 100,534 names, from `abu` and `group` down to `oil`. The count is read from the index for each query, so there is no list of such words to maintain. For GLEIF the limit is one entity in 500, and at least 200. A query's only word is never common.

`Surgutnfetegas Group` ranked the listed company about 622nd of 727, below every name that holds `Group`, and `Fidesys Oil Group` did not find Fidesys. With 25 misspelled names followed by `Group`, the right company is now in the first ten 24 times instead of 3. At a limit of 400, `oil` is no longer common and Fidesys is missed again. At 100, names on no list return a fifth more hits and nothing more is found.

### Each word is used once

The query's own words and the name's are paired one to one, so `yong` cannot stand for both `young` and `yong`. Pairs by spelling are made first, as many as fit, then initials, then sound. A later pair can move an earlier one to another word it matches in the same way, but never undo it, so weak evidence does not displace strong.

### Initials stand for a person's names, on either side

`V. Putin` must reach `Vladimir Putin`, and `Vladimir Putin` a record that reads `Putin V.` In a person's name, or a record with no entity type, an initial takes a word it starts. It admits no name by itself. In a company's name a letter meets only the same letter: read as initials, the `S.A.` of `Kazan Helicopter Plant S.A.` put the listed plant 62nd of 94. In a test of 4,599 queries, reading initials this way put the right record in the first ten results for 446 of those shaped like `V. Putin`, instead of 88.

### Sound supports a match and never makes one

Two words with the same Double-Metaphone key, of three characters or more, pair if they also score at least 0.65. This lets a completion reach the same person under another transliteration. Sound never raises the score, and `queryTokenCoverage.phonetic` reports it. It admits a name only beside a word matched by spelling, or beside the same initial on both sides: `M. Kaddafi` finds `Sayed M. Gaddef Eddam`, and the shared `M.` is the pair that scores 1. The limit keeps `qasim` and `kassem` (0.70) and drops `ping` and `bank` (0.5). It also drops `oleksiy` and `alexei` (0.64). GLEIF resolution does not use sound.

### The order of approximate hits

Exact and strong hits come first. When the query mixes common and rare words, compare approximate hits on three things before the score.

1. Count spelling pairs at the score floor when there are at least two and one is exact. More pairs rank first. This keeps two loose spellings or an extra sound match from displacing an exact rare word.
2. Prefer a listed name the query spells in full, in order, after setting aside forms. This takes at least two paired words or one paired word and a shared form. In `Gazprom PAO Singapore`, this favors `PJSC Gazprom` over a company sharing only the place. A listing for `Général` gets no such preference in `General Shoigu`.
3. Prefer more rare words matched. This keeps a distinctive misspelling ahead of a match on `Group` alone.

For all queries, the remaining order is higher score, more own words matched by spelling or sound, more query tokens covered (including forms, initials and articles), then fewer tokens matched by sound alone. List and entry ID, or LEI, break ties.

Own words come before coverage because a shared form or letter says little. Ordered by coverage alone, `M/V Vladimir Tikhonov` ranked the vessel of that name 137th, behind names such as `Mazur Vladimir Vladimirovich`, which matched one word and both letters. The vessel now ranks first.

The 0.9.0 matching rules were compared with those of 0.8.2 on the OFAC, EU, UK, and UN lists. Of 3,555 queries made from listed names, with legal forms in many spellings, typos, initials, and Cyrillic, none lost its party and 165 found one that 0.8.2 missed. The right party came first for 2,927 of them instead of 2,576. Another 1,010 queries, for names on no list, returned 16,655 hits instead of 35,640.

### Fuzzy candidates are pooled in whole blocks, per list

For a two-letter entity acronym written apart, the index also looks for the joined word. `B.P. Trading` can therefore reach `BP Holdings` without a shared `Trading` block. That lookup requires the whole word `BP`. It does not join a person's initials for scoring or turn a legal form into a name word.

Each own word's prefix and phonetic key is one index lookup, and the names it finds are a block. Blocks are added whole, smallest first, up to 2,000 names per list. The names two left-out blocks share are then added the same way, through at most 28 more lookups. A legal form or an article gets no block of its own and only narrows one that did not fit. A fixed number of rows per lookup keeps whichever rows come first, so a match on a later list is never scored. One limit for all lists lets one list crowd out another. Over 600 misspelled names, the pool held the right one 597 times, against 410 with a row limit. The cost is scoring: a query of 64 common words takes two to three seconds on a busy machine. Ranking matches with bm25 found about as many but cannot be bounded on GLEIF, where 64 common prefixes match 2.5 million names.

Prefix lookups miss a query word that is the end of a longer word (`hassan` in `ELHASSAN`). Finding those needs a scan of the whole table for each word.

### A second round catches early typos and other alphabets

When a list's pool has room left, romanized prefixes, their phonetic keys, and the `signatures` are looked up too. A signature is a word's first four letters with one left out, so `Rpsneft` reaches `Rosneft`. The first round's candidates keep their places.

### GLEIF resolution uses the same pooling and rules

It has one pool of 2,000 LEIs, and the same admission and order apart from sound. On 80 misspelled legal names the pool held the right entity 77 times, against 21 with a row limit. Every name GLEIF publishes is searched, because in a one-week delta 5,359 of 18,314 alternate names shared nothing with their legal name. The jurisdiction is part of the index lookup: filtering afterwards took 12 to 15 seconds for a small one.

### A count is a minimum when a search was bounded

`totalAvailableBasis` is `lower_bound` after a fuzzy pass, which scores only the pool, and after a GLEIF scan that reached 2,000 names. A notice then asks for a more distinctive word. Every match a pass did compute can be paged to. A strict screen of the lists has no bound, since the most common word is in 6,940 of 102,467 names. The romanized read has none either.

### Names have a size limit

A name of more than 64 words or 1,024 characters fails as `name_too_long`, because the work grows with each word. The handler checks this, so the advertised schema does not change. A name with no letter or digit fails as `name_not_searchable`, since an empty result would read as a clearance.

## GLEIF entities and ownership

### The status filter explains what it leaves out

Resolution returns `ISSUED` registrations by default. When none of them has exactly the name asked for, a second scan runs without the filter. If it finds a hidden record with exactly that name, or the filter left no strict match at all, a notice counts what was hidden, by status. Counting only in the second case hid the retired record of `Credit Suisse AG` behind four affiliates. The hidden records are not mixed into the result. `lapsed` means exactly `LAPSED`; other states need `any`.

### `status` has no index

The filter is applied after the name lookup. More than half of the entities are `ISSUED`, and with an index on `status` SQLite preferred it to the jurisdiction index and ran about 45 times slower. The query keeps `UPPER(status)`, so that an index an earlier release rebuilds after a rollback is not used either.

### Exact names are found past the scan limit

A strict scan reads at most 2,000 names in index order, and `limited` is in 409,879. The scan missed all 14 entities named exactly `GLOBAL`. When it reaches the limit, exact names are read through a separate index, `lei_name_normalized_idx`; the full-text index took 10.9 seconds for `limited`. Without the separate index the query is skipped, because it would read four million rows.

### A mirror without the name index still answers

Mirrors written by 0.3.0 or earlier have no types or transliterations, so their name index cannot be built from stored rows. Until `mirror init`, resolution searches legal names and says so. Each word is then a scan of the whole table, so the fuzzy pass stops after three words. Those take about 3.4 seconds; 64 words took 110.

### Check digits explain a miss

An LEI that is not found is checked against ISO 17442, and a mistyped one fails as `invalid_lei_checksum`. Input is not rejected on its check digits, because GLEIF publishes records that fail the check: 256 of 3,451,451 on 2026-10-03, all annulled or duplicate.

### Entity status is loaded only by a full load

A delta fills `entityStatus` and `successors` only on the records it carries. A record stored without them reads `entityStatusLoaded: false`, so a missing successor is not read as none. Successors are listed and never followed, because each is another legal entity.

### The cross-reference is strict and names what matched

`sanctions_get_entity`, and each screened node of a trace, looks up every published name, the LEI, and the registration number. Of 198 designations that publish an entity's LEI, the legal name found 87, the other names 94 more, and only the LEI found 17. Fuzzy matching is not used, because names like `Oil Company` fill the result with unrelated parties.

- **Hits are merged per designation**, with every input that found it in `matchedOn`. An identifier match ranks with an exact name.
- **A registration number must match the country** of the entity's legal jurisdiction, since a number is unique only within its registry. Without that rule, 3,569 entities matched 1,232 designations, mostly wrongly. With it, 465 pairs remained, about 18 of them unrelated.
- **Neither number is compared with passports, national IDs, IMO numbers, bank codes, or wallets.**
- **The list is capped after the merge**, at 25 for an entity and 10 per node, with the full count beside it.
- **`screeningStatus` says when screening could not run.** The two mirrors load separately, and an empty list would look clean.

### A trace goes up and down, never sideways

`both` walks from the root to its parents and from the root to its children. It never reaches siblings or a child's other parents. An ultimate-parent link is shown but does not count as a step, since following it would put every group member one level below the top.

### Each node says what GLEIF publishes about its parents

Most entities name no parent and file a reason: 3,192,697 of 3,442,078 for the direct parent on 2026-09-25. A walked node therefore reads `relationship`, `exception` with its reasons, `none`, or `unknown` when exceptions are not loaded. This does not affect `complete`. If a missing parent made a trace incomplete, about 96% would be, and the flag would say nothing. The filer's free text is not stored.

### Trace pages hold a fixed number of records

Nodes come first, then links, then boundaries. Every page but the last holds exactly `limit` records, so the caller controls the size. A page of 100 fully screened nodes is about 986 KB.

A boundary names a branch the walk did not follow, and the direction to continue in. `complete` needs every page read, no boundary, and no entity missing anywhere in the graph. A cursor is tied to its query and to the stored graph, and one that no longer fits, or carries a key the server did not write, fails as `invalid_cursor`. Names, statuses, and screening results are read fresh on each page.

## Known gaps

- **Text fields are not searched for facts.** Dates and document numbers that appear only in remarks or notes are not extracted. UK identifiers have no issuing country for this reason.
- **Some published fields are not read**: document issue and expiry dates; EU remarks on documents, addresses, births, and citizenships, and an alias's gender and title; UN `TITLE`, `GENDER`, and `LAST_REVIEWED_ON`; UK `Genders`, `Positions`, `Titles`, and `TypeOfEntities`; and the descriptive `idList` and `vesselInfo` fields of the OFAC standard files. A document without a mark can still have expired.
- **Labels are not mapped between lists**, contact details excepted. OFAC writes `SWIFT/BIC` and the EU `SWIFT BIC`, and a UK tonnage carries no unit.
- **Only the Russian alphabet is romanized.** Arabic, Chinese, and other scripts match through the transliterations the lists publish. Letters such as `ł`, `ø`, and `ß` do not fold to a plain letter.
- **A name published in two scripts at once is indexed whole**, so its Latin part alone is `strong` and not `exact`.
- **A mirror is as current as its last refresh.** Lists often change on the day of a designation.
