# sanctions-screening-mcp-server design

This server screens names and identifiers against eighteen lists (sanctions, export controls, and other restricted-party lists), and resolves companies through the GLEIF legal-entity registry. It answers every request from a local SQLite mirror.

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

`sanctionsReady` is true once a refresh has loaded every list, or once these eleven each have a harvest on record: the two OFAC lists, EU, UK, UN, and the six BIS and State lists. The other seven can fail without holding it back, since they are kept as pages, notices, and files whose layout can change in a way only a new release can follow, so one of them must not keep a new installation from screening the rest. A result over a list with no entries says it was not searched.

### Sanctions lists and GLEIF share one server

An LEI tells two companies of the same name apart and leads to their parents and subsidiaries, which can then be screened. `sanctions_trace_ownership` with `screenNodes: true` does both in one call. A GLEIF parent is a company that consolidates the entity in its accounts, a fund's manager, umbrella fund, or master fund, or a branch's head office, as the link's `relationshipType` says. GLEIF never names the people who own it.

### Read-only tools, no DataCanvas

The data belongs to its publishers, so no tool writes. Results are records to read and follow up, not rows to compute over, so nothing is staged for SQL. The resources repeat data the tools return, for clients that load context by URI, and the prompt sequences existing tools.

## Sources

| Codes | List | Default file | License |
|:--|:--|:--|:--|
| `ofac_sdn`, `ofac_consolidated` | OFAC SDN and Consolidated lists | [`SDN_ADVANCED.XML`](https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN_ADVANCED.XML), [`CONS_ADVANCED.XML`](https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_ADVANCED.XML) | US government public domain |
| `eu` | EU Consolidated Financial Sanctions List | [`xmlFullSanctionsList_1_1`](https://webgate.ec.europa.eu/fsd/fsf/public/files/xmlFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw) | Reuse permitted with acknowledgement of the source: © European Union |
| `uk` | UK Sanctions List (FCDO) | [`UK-Sanctions-List.xml`](https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.xml) | Open Government Licence v3.0, attribution required |
| `un` | UN Security Council Consolidated List | [`consolidated.xml`](https://scsanctions.un.org/resources/xml/en/consolidated.xml) | Freely redistributable |
| `bis_el`, `bis_dpl`, `bis_uvl`, `bis_meu`, `state_dtc`, `state_acn` | BIS Entity, Denied Persons, Unverified, and Military End User lists; State ITAR Debarred and Nonproliferation Sanctions | trade.gov [Consolidated Screening List](https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.json) (CSL), one JSON file | US government public domain, under the [ITA terms](https://developer.trade.gov/terms-of-service) |
| `eu_833` | Parties named in the annexes of [Regulation (EU) No 833/2014](https://eur-lex.europa.eu/eli/reg/2014/833/oj): export, port, transaction, capital-market, and broadcasting restrictions, not asset freezes | The newest consolidated text, XHTML from the [Publications Office](https://publications.europa.eu) | [CC BY 4.0](https://eur-lex.europa.eu/content/legal-notice/legal-notice.html): © European Union, https://eur-lex.europa.eu. The server divides the annexes into entries. Only the Official Journal is authentic |
| `ca` | Consolidated Canadian Autonomous Sanctions List | [`sema-lmes.xml`](https://www.international.gc.ca/world-monde/assets/office_docs/international_relations-relations_internationales/sanctions/sema-lmes.xml) | [Open Government Licence – Canada](https://open.canada.ca/en/open-government-licence-canada): Contains information licensed under the Open Government Licence – Canada. |
| `ca_terror` | Listed terrorist entities under Canada's Criminal Code: the Regulations Establishing a List of Entities (SOR/2002-284) | [`SOR-2002-284.xml`](https://raw.githubusercontent.com/justicecanada/laws-lois-xml/main/eng/regulations/SOR-2002-284.xml), from the Department of Justice's own repository. Its website answers scripts with 403, and Public Safety Canada's feed, which also has listing dates, bars commercial reproduction | [Open Government Licence – Canada](https://open.canada.ca/en/open-government-licence-canada): Contains information licensed under the Open Government Licence – Canada. |
| `dhs_uflpa` | UFLPA Entity List (Homeland Security): an import restriction | The [web page](https://www.dhs.gov/uflpa-entity-list) | US government public domain |
| `dod_1260h` | Section 1260H Chinese military companies (Defense): a procurement restriction | Notices found through the [Federal Register API](https://www.federalregister.gov/developers/documentation/api/v1) | US government public domain |
| `fincen_sm` | FinCEN special measures, final and proposed: limits on US financial institutions | The [special measures page](https://www.fincen.gov/resources/statutes-and-regulations/special-measures/) | US government public domain |
| `mdb_debarred` | Development bank debarments (IDB, World Bank, ADB, EBRD, AfDB): barred from bank-financed contracts, not sanctions | The IDB's [open dataset](https://data.iadb.org/dataset/dataset-of-sanctioned-firms-and-individuals), as JSON | CC BY 4.0: Inter-American Development Bank, et al. (2026). Dataset of Sanctioned firms and individuals. IDB Open Data. https://doi.org/10.60966/7pfpgt0f. The server divides some titles into names and numbers |
| OFAC removals | Entries OFAC has removed since 26 September 2022 | OFAC's [change files](https://sanctionslist.ofac.treas.gov/Home/DeltaFileArchive) | US government public domain |
| GLEIF | Level 1 entities (`lei2`), Level 2 relationships (`rr`), reporting exceptions (`repex`) | [Golden Copy API](https://goldencopy.gleif.org), zipped XML, published three times a day | CC0 1.0 |

The EU token is a fixed part of a public path, not a credential. Every URL can be overridden, for tests and for restricted networks.

This product uses the International Trade Administration’s Data API but is not endorsed or certified by the International Trade Administration. The ITA asks users to verify CSL candidates against the agency lists and the Federal Register.

### The lists restrict different things

`eu_833`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, and `mdb_debarred` are not asset freezes: they restrict trade, imports, procurement, transactions, or bank-financed contracts. Their labels say so, and every hit names its list, so that no entry on them is passed on as a sanctioned party.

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
| `source` | One of the eighteen list codes above |
| `source_entry_id` | The list's own entry ID, or for a list that publishes none, a key made from what the entry publishes |
| `entity_type` | `person`, `organization`, `vessel`, `aircraft`, or `unknown` |
| `primary_name` | As published. For the EU, see [below](#the-eu-primary-name-is-chosen-by-script) |
| `normalized_name` | The folded primary name, indexed for full-text search |
| `program` | What the list published the entry under: a sanctions program or regime (OFAC, EU, UK, UN, CSL), the annex and its measure (`eu_833`), the country or regulation (`ca`), `Criminal Code` (`ca_terror`), the sections (`dhs_uflpa`), `Section 1260H`, the stage of the rulemaking (`fincen_sm`), or the bank's `Source` value (`mdb_debarred`). Several are joined with `, ` on OFAC and `; ` on CSL and `dhs_uflpa` |
| `legal_basis` | The instrument, as published, several joined with `; `. On `eu_833`, the regulation and the article the annex cites; on `ca_terror`, `SOR/2002-284`. Null for UN, CSL, `ca`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, and `mdb_debarred` |
| `designation_date` | The date the source gives the designation, never an update or regulation date. Null when unpublished |
| `reference_number` | The list's published reference number: UN `REFERENCE_NUMBER`, EU `euReferenceNumber`, UK `OFSIGroupID`. Null elsewhere |
| `un_reference_number` | The UN reference a UK or EU entry implements, as published. Null elsewhere |
| `payload` | Aliases, identifiers, addresses, dates of birth, nationalities, features, remarks, `lastUpdated` (UK, UN), the UK's `statementOfReasons`, and `parentCompanies` and `subsidiaries` (UK, `dod_1260h`) |

Folding decomposes a name (NFKD), drops accents and other combining marks, lowercases it, turns `ς` into `σ`, drops the Arabic tatweel, and replaces every run of characters that are not letters or digits with one space. Letters of every script survive. The Spacing Modifier Letters block counts as punctuation, because its characters stand in for apostrophes.

### What each list supplies

**OFAC advanced**

| Stored | From |
|:--|:--|
| Entry ID, primary name | `DistinctParty/@FixedRef`; the alias marked `Primary` |
| Program, legal basis, designation date | `SanctionsEntry`: the measures' comments; the `LegalBasisShortRef` of each event; the earliest event date. Date and basis come only from entries on the source's own lists: the SDN List for `ofac_sdn`, every other list for `ofac_consolidated` |
| Identifiers | `IDRegDocument` with its issuing country, `DocumentDate` periods typed through `IDRegDocDateTypeValues` (`Issue Date` → `issueDate`/`issueDateCirca`, `Expiration Date` → `expirationDate`/`expirationDateCirca`, via `ofacPeriodDate`; unknown date-type IDs are ignored), and `ValidityID`, then text features that identify a party: SWIFT/BIC, contact details, call signs, tail and serial numbers, D-U-N-S, ISIN, and every `Digital Currency Address - <code>`. The `Comment` on a document, or on such a feature's version, is the identifier's `note`. OFAC marks a passport of `ofac_sdn` 11355 `Valid` and comments `Expired`: it has the note and no `validity` |
| Remarks | `DistinctParty/Comment`, the comment on the party |
| Addresses, nationalities | `Location` features; `Nationality Country` and `Citizenship Country` features |
| Births | `Birthdate` and `Place of Birth` features |
| Features | Every other feature, typed by its label: vessel flag and tonnage, aircraft model, title, gender, sanctions notes |

**OFAC standard** (only through a URL override): `idList` (including `<issueDate>` and `<expirationDate>` via `ofacDisplayDate`, with `*Circa` on `circa`-prefixed values) and `vesselInfo/callSign` for identifiers, `addressList`, `dateOfBirthList` and `placeOfBirthList`, `nationalityList` and `citizenshipList`, and `remarks`.

**EU**

| Stored | From |
|:--|:--|
| Entry ID | `sanctionEntity/@logicalId` |
| Program, legal basis, designation date | The entity's own `regulation` (`programme`, `numberTitle`) and `@designationDate` |
| Identifiers | `identification`, its `issueDate`, `validFrom`, and `validTo` (stored as `expirationDate`), and its true flags among `knownExpired`, `knownFalse`, `reportedLost`, and `revokedByIssuer` as `validity`; then `contactInfo`, relabelled `Website`, `Phone Number`, `Email Address`, or `Fax Number` |
| Addresses, nationalities, births | `address`; `citizenship`; `birthdate`, which holds date and place together |
| Features, remarks | Each distinct `nameAlias/@function`; the entity's `remark`, then each distinct remark on its names |

**UK**

| Stored | From |
|:--|:--|
| Entry ID, primary name | `UniqueID`; the first published name |
| Program and legal basis | `RegimeName` for both, since the UK names a regime by its regulations |
| Designation date, last update | `DateDesignated`, `LastUpdated` |
| Aliases | The other names, then `NameNonLatinScript` as `aka` |
| Identifiers | Passport, national identifier, business registration, and IMO numbers, then phones, emails, and websites. No issuing country. `PassportAdditionalInformation` and `NationalIdentifierAdditionalInformation` are the `note` of the number in the same element |
| Addresses, nationalities, births | `Addresses/Address`; under `IndividualDetails`, `Nationality`, `DOB`, and `BirthDetails/Location` |
| Features | In document order: `Title`, `DesignationSource`, `SanctionsImposed`, notes on documents without a number (under `Passport` or `National Identifier`), `Position`, `TypeOfEntity`, and the ship details other than the IMO number. A position is never split at a vertical bar, which some hold as text |
| Other text | `UKStatementofReasons`, `ParentCompanies`, `Subsidiaries`; `OtherInformation` as remarks |

**UN**

| Stored | From |
|:--|:--|
| Entry ID | `DATAID` |
| Program, designation date | `UN_LIST_TYPE`; `LISTED_ON` without its UTC offset |
| Aliases | `INDIVIDUAL_ALIAS` or `ENTITY_ALIAS`, then `NAME_ORIGINAL_SCRIPT` typed `primary` |
| Identifiers | `INDIVIDUAL_DOCUMENT` with `ISSUING_COUNTRY`, else `COUNTRY_OF_ISSUE`, `DATE_OF_ISSUE` (`issueDate`), and `DATE_OF_EXPIRY` (`expirationDate`, stripping UTC offsets from calendar dates); its `NOTE` is the identifier's `note` |
| Addresses, nationalities, births | The address, `NATIONALITY`, date-of-birth, and place-of-birth elements |
| Features, last update, remarks | `TITLE`, then `DESIGNATION` (a role or office), then notes on documents without a number, under the document type; the latest `LAST_DAY_UPDATED`; `COMMENTS1` |

**CSL**

| Stored | From |
|:--|:--|
| Entry ID, program, designation date | `id`; `programs`; `start_date`, rewritten from US form to ISO when it is a calendar date |
| Identifiers | `ids`, then `call_sign`, `vessel_registration`, `vessel_imo`, and `aircraft_tail_number` |
| Addresses, nationalities, births | `addresses`; `nationalities` and `citizenships`; `dates_of_birth` and `places_of_birth` as published |
| Features | License requirement and policy, Federal Register notice, standard order, end date, country, source URLs, title, and vessel type, flag, owner, and tonnage |

**EU Regulation 833/2014 (`eu_833`)**

An annex is read when the first line under its title says it lists legal persons, vessels, or ports, so one that an amendment adds or fills needs no release.

| Stored | From |
|:--|:--|
| Entry ID | Annex, part, and item number (`annex-xlii-7`), or the name where the annex numbers nothing (`annex-xiv-bank-otkritie`) |
| Primary name, aliases | The name cell up to its first label; labelled lines such as `Local name` and `A.k.a`, divided at `;`; `(formerly …)` or `(ex …)` as `fka` |
| Type | `vessel` for a list of vessels; `organization` where the heading names legal persons only; `unknown` where it also covers natural persons or lists ports |
| Program, legal basis | The annex with its measure (`Annex XLII: port access and services ban`), or its number alone where the measure is unknown; the regulation and the article the heading cites |
| Designation date | `Date of listing`, which only Annex IV has |
| Identifiers, addresses | The `IMO number` column; phone numbers, websites, email addresses, registration numbers (a label such as `Registration No. (INN)` is kept), and addresses from `Identifying information` |
| Features | The part of the annex, every other column under its title, and every other labelled detail. `Date of application` and `Entry into force` stay features: a ban can start months after the listing |
| `publishedAt` | The date of the consolidated text |

Measures by annex: III, V, VI, XII, and XIII restrict capital-market access and lending; IV bans exports of dual-use and Annex VII goods and technology; XV is a broadcasting ban; XLII a port access and services ban; XLVI a landing and overflight ban; XIV, XIX, XLIII to XLV, XLVII, XLIX, L, and LIV to LVI are transaction bans.

The list fails when the text is cut or is another act or language, when a known party annex has no blocks or heading, when Annex IV, XIV, XLII, XLIV, or XLV has no table or lacks a column the reader needs, when a tabular annex has a line beside its table that is neither a `Part`, a heading, nor `[…]`, when a row does not fit its columns, or when over 1% of vessels have no seven-digit IMO number. It also fails with `layout_changed` (before yielding any entry) when any own-regulation annex referenced in the enacting articles before the first `ANNEX <N>` title — singular `Annex <N>` or plural `Annexes …` lists, excluding citations to other legal acts (such as `to Regulation (EU) 2021/821` or `to Decision 2014/512/CFSP`), footnotes, amendment marks, and annex bodies — lacks an `ANNEX <N>` title line, since a dropped title would merge that annex into the one before it.

A text can print a table in the annex before its own. In an annex of parties, a table with no name column is left out when one of its titles is, word for word, the heading of an annex that lists no party (white space folded, letter case ignored); any other table without a name column fails the list. An annex that does not say it lists parties fails the list when it has a table with a name column for legal persons or vessels. Footnotes are never entries: they all stand after the last annex.

The list also fails, and keeps its entries and date, when the newest text the version lookup names is older than the stored `publishedAt`; the same date is read again. The Publications Office can leave records out of an answer and still send status 200, so the newest version it names can be older than the stored one, and reading it would bring back parties the last amendment removed and drop those it added.

**Canada (`ca`)**

| Stored | From |
|:--|:--|
| Entry ID | The English country or regulation, schedule, and item (`russia-1-part-2-904`) |
| Primary name, type | `GivenName` and `LastName`: `person`. `EntityOrShip`: `vessel` when a ship column is filled, else `organization` |
| Program, designation date | The English half of `Country`, which is never read as a nationality; `DateOfListing` |
| Identifiers | `ShipIMONumber` as `IMO Number` when it is seven digits |
| Births | A person's `DateOfBirthOrShipBuildDate`: `A or B` is two dates, a range an interval, other text stays |
| Aliases | `Aliases`, divided as below, and `(also known as …)` or `(or …)` inside an entity's name |
| Features | `Schedule`, `Item`, `TitleOrShipType`, a ship's `ShipBuildDate`, another value of `ShipIMONumber`, and `Aliases` or `EntityOrShip` as published where it was divided |

Columns are known by the English half of their names, before the hyphen (`Country-Pays`). The file carries no date, so `publishedAt` stays absent. `Aliases` has no one way of dividing names. `;` and a language label (`Russian:`) always divide. `,` divides unless a lower-case word or a legal form follows, it stands inside brackets or quotes, or it inverts or respells a person's name. `and`, `or`, and `/` divide only between names in a non-Latin script, and `or` never in a person's. What is not divided is stored whole, where a strict screen still finds each name.

**Canada's listed terrorist entities (`ca_terror`)**

| Stored | From |
|:--|:--|
| Entry ID | The item's `lims:fid`, which lasts when the entry is edited |
| Primary name, aliases | The text before the first bracket; each bracketed name, without quotes around it, and each name in an `(also known as …)` or `(also known among other names as …)` bracket. A repeat, and the entity's own name, are left out |
| Type | `unknown` |
| Program, legal basis | `Criminal Code`; `SOR/2002-284` |
| Features, remarks | `inforce-start-date`; the whole item as published |
| `publishedAt` | The root's `lims:current-date`, the day the regulation is consolidated to. The file changes only when the regulation does |

An "also known" bracket divides at commas outside inner brackets. A last part that opens with `and` or `et` is one name; any other last part divides at its last `and`, or at its last `et` where it has no `and`. The two commas of `Marxism, Leninism, Maoism` never divide, since one published name holds them.

Every entry is `unknown` because the text marks no one as a person, and typing by hand would need a list of people in the code and would mistype a person added later. `designationDate` is absent because the file gives no date of listing: the date on an item is the day its present wording took effect, and an amendment moves it.

The list fails when the root is not `Regulation`, the instrument number is not `SOR/2002-284`, there is no item, two items share an ID, over 1% of items lack an ID or a usable name, an item holds anything but one text or its text an element other than `Language`, a bracket has no partner, text follows a bracket, or other names are introduced in another form (`formerly known as`, `also called`, a last `or`).

**UFLPA Entity List (`dhs_uflpa`)**

| Stored | From |
|:--|:--|
| Entry ID, primary name | The name, hyphenated (`cofco-sugar-holdings-co-ltd`); the name cell without its parentheses of other names |
| Type | `organization` |
| Program, designation date | The sections that list the company (`Section 2(d)(2)(B)(ii)`), joined with `; `; the earliest effective date |
| Aliases | The parentheses that end the name cell |
| Features | Each section's description, and its own effective date |
| Remarks | The whole name cell, where the row names subsidiaries or included parties, covers unnamed subsidiaries or affiliates, holds non-name bracket text, or states a number of aliases that was not met |
| `publishedAt` | The page's `Last Updated` date |

A company in several tables is one entry. Subsidiaries and `includes` clauses that a row names — whether via `and its subsidiaries:` (comma- or colon-separated) or in closing parentheses (including comma-separated lists and aliases inside `includes`) — become entries of their own. Closing-parenthesis clauses with non-name labels never become aliases and keep the published cell in `remarks`.

**Section 1260H (`dod_1260h`)**

| Stored | From |
|:--|:--|
| Entry ID, primary name | The name, hyphenated; the company's paragraph in the notice |
| Type, program | `organization`; `Section 1260H` |
| Designation date | The publication date of the notice that lists the company now. The list is reissued yearly, so this is not when it was first listed |
| Features | The stated grounds, and the notice's link |
| `parentCompanies`, `subsidiaries` | What the notice names. Each subsidiary is an entry of its own, and the grounds stay on the parent, since the notice states them only for it |
| `publishedAt` | The date of the newest notice applied |

**FinCEN special measures (`fincen_sm`)**

| Stored | From |
|:--|:--|
| Entry ID, primary name | The name, hyphenated; the name cell |
| Type | `unknown`: the table does not say what a row is |
| Program, designation date | The latest stage with a date (`Finding`, `Notice of Proposed Rulemaking`, or `Final Rule`), and the first date in that column. The stage does not say whether the measure is in effect |
| Features | Every date and link under its column name, with its note, and the row's footnote |
| Remarks | The name cell, where it was corrected, names more than one party, holds non-name bracket text, or states a number of aliases that was not met |

Rescinded rows are left out, and so are countries and classes of transactions, which are not parties to screen. Bracketed subsidiaries and `includes` clauses (including comma-separated lists and aliases) emit entries of their own, while non-name bracket labels never become aliases and keep the published cell in `remarks`. Identical same-content entries collapse to one entry, and distinct multi-row parties that share a name key are disambiguated with a content-hash suffix. The page carries no date, so `publishedAt` stays absent.

**Development bank debarments (`mdb_debarred`)**

| Stored | From |
|:--|:--|
| Entry ID | Bank, start date, and title, with a hash of the row's content when two rows share them. `_id` is assigned again with each upload |
| Primary name, aliases, identifiers | `Title`, with only what it labels taken out: other and former names, tax and registration numbers, and the name in its own script |
| Type | `Firm`: `organization`. `Individual`: `person`. Else `unknown` |
| Program, designation date, nationality | `Source`; `From`; `Nationality` |
| Features | `To`, `Tipo de sancion del BID`, `Prohibited Practice`, `Country`, `IDB Sanction Source`, `Other Name` (the deciding body, stored under `IDB Sanction Source`), and `Title` as published where it was divided |

Rows equal in every column but `_id` are one entry. An entry whose end date has passed stays, so an entry is a published measure and not a statement that one is in force. The answer carries no date, so `publishedAt` stays absent.

### Rules every normalizer follows

- **An entry needs an ID and a name.** One without either is dropped and counted in the log. An invented ID would change on every refresh. A name containing U+FFFD was damaged in decoding and is not used.
- **A list that publishes no entry ID is keyed by what it publishes**: the name, or for `ca`, `eu_833`, and `mdb_debarred` the fields above. Case, accents, and punctuation do not change the key, except a period between digits. A rewritten name gets a new ID and the old one is removed, so every surface says the ID can change and that a miss shows no delisting.
- **Absent stays absent.** A value with no letter or digit, or one that is only `N/A`, `na`, or `unknown`, is not stored. Names and country codes are exempt, because `Na` is a surname and `NA` is Namibia. An address country is never read as a nationality.
- **Addresses** run from the most specific part to the country, joined with `, `.
- **Dates of birth keep their published precision**, in ISO 8601: `1960-05-02`, `1960-05`, `1960`, or an interval such as `1955/1957` or `../1980`. `circa: true` marks a date the source calls approximate. Text with no ISO form, such as the UK's `15/08/19yy`, stays as published. CSL dates are not rewritten.
- **A date and a place of birth are paired only when the source pairs them.** The EU publishes both in one element. On OFAC, UK, and UN records they are paired when there is exactly one of each. CSL dates and places are never paired.
- **OFAC references resolve through the file's own tables.** A reference to an ID the file does not define drops that one value, and the party is still stored. An undefined validity ID is the exception and reads `unknown (ValidityID N)`, since dropping it would pass the document off as valid.
- **Alias types come from the list's label.** `f.k.a.` is `fka`. A label that starts with "low", an OFAC low-quality mark, or an EU alias not marked strong is `low-quality-aka`. The EU mentions former names only in remarks, which are kept as remarks and never read into a type.
- **Entity references are decoded once, while parsing.** Stored text is never decoded again. A document's own DOCTYPE entities are never expanded.

### Identifier marks are reported, never acted on

`validity` holds the list's own words for a document it knows to be bad, such as `Fraudulent`. Published document dates are stored separately as five optional flat fields on `IdentifierRecord`: `issueDate`, `issueDateCirca`, `validFrom` (EU only, distinct from `issueDate`), `expirationDate`, and `expirationDateCirca`, in ISO 8601 at published precision (or as published when non-ISO). A lookup still matches a marked or expired number, because the listed party may present it. No mark or date never means valid, and `validity` is never inferred from a past `expirationDate` (on the EU list, `validTo` is stored independently of `knownExpired`). `note` is separate: the list's free text about an identifier, never read for anything — UK document dates stay in `note` only, a UK or UN document that is cancelled has only a note, and dates printed only in `note` are never moved into the date fields. `sameIdentifier` treats one number printed with two notes or different dates as two identifiers.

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

Two expression indexes — `idx_name_compact` on `name(REPLACE(normalized, ' ', ''))` and `idx_ofac_removal_name_compact` on `ofac_removal_name(REPLACE(normalized, ' ', ''))` — back space-collapsed strict matches. Both are added in place on open via `designationAuxSchemaIncomplete` without bumping `NAME_STAMP_VERSION` (`v3:`) or changing single-column `name_fts`, and SQLite maintains them automatically across rollbacks.

A companion `address_place` table counts distinct designations per standalone or trailing alphabetic address segment and is rebuilt with the name index (`NAME_STAMP_VERSION` `v3:`).

### `designation_identifier`

One row per published identifier: `designation_id`, `category`, `key`, `number_key`, the published `type`, `value`, `country`, `validity`, and `note`, and the five nullable document-date columns (`issue_date`, `issue_date_circa`, `valid_from`, `expiration_date`, `expiration_date_circa`). `ofac_removal_identifier` carries the same columns, one stamp (`v4:`) covers both, and a rebuild drops and recreates both.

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

### `designation_address`

One row per distinct `{ full, country }` address a designation publishes, in document order: `designation_id`, `source`, `normalized`, `full`, and `country`, indexed by `idx_address_designation` on `(designation_id)` and `idx_address_source` on `(source, designation_id)`, with external-content FTS5 table `designation_address_fts` over `normalized` (`unicode61 remove_diacritics 2`) and stamp table `designation_address_stamp` (`ADDRESS_STAMP_VERSION` `v1:`). `normalized` holds the folded, canonicalized words of `full` followed by any canonicalized words of `country` not already in `full`.

Seven street-word equivalences are folded onto one canonical token each: `Road`/`Rd`, `Street`/`St`, `Avenue`/`Ave`, `Building`/`Bldg`, `Room`/`Rm`, `Centre`/`Center`/`Ctr`, and `Boulevard`/`Blvd`. Broader abbreviations (`fl`, `dr`, `ste`, `str`, `pl`, `ct`, `no`) are excluded because they collide with non-street corpus terms (Florida, Doctor, Sainte, Russian *stroenie*, Poland/Ploshchad, Catalonia, Norway). Folding `St` onto `street` also overlaps with `St.` in place names such as `St. Petersburg`, and words written split or joined differently (`Wan Chai`/`Wanchai`, `Fa Yuen`/`Fayuen`) stay distinct.

Queries fold and canonicalize the caller's text, deduplicate tokens, pass up to 32 double-quoted literal tokens joined with `AND` into `designation_address_fts` (preventing FTS5 operator injection and expression-tree limits), and verify the full canonical token set in JavaScript. Like the identifier index, `designation_address` is projected from `designation.payload` and rebuilt in place on open when missing or stale, with no download; earlier releases ignore it on rollback.

### `designation_relationship`

OFAC's links between profiles: `source`, `relationship_id`, `from_entry_id`, `to_entry_id`, `relation_type`, and `former`. OFAC's relationship IDs are unique within one file only, so the key includes the source. In a result, `from` means the entry is the subject of the relation and `to` means the linked entry is. A link whose other end is not stored is left out.

### GLEIF tables

| Table | Contents |
|:--|:--|
| `lei_entity` | `lei`, `legal_name`, `normalized_name`, `other_names`, `jurisdiction`, `status` (GLEIF's `RegistrationStatus`), `legal_address`, `headquarters_address`, `registration_authority_id`, `registration_authority_entity_id`, `last_update`, and `payload`, which adds typed alternate names, `entityStatus`, and `successors` |
| `lei_name` | One row per distinct folded name of an entity, legal and alternate, with its GLEIF type. Its index `lei_name_fts` covers `normalized`, `suffix_terms`, and `jurisdiction_terms` |
| `lei_name_signature` | The typo signatures of each name, with an index of their own |
| `lei_address_place` | Distinct entity counts (at least 5) for standalone and trailing alphabetic address segments, with its completion stamp `lei_address_place_stamp` |
| `lei_relationship` | `child_lei`, `parent_lei`, `relationship_type`, `relationship_status`, `relationship_period`, indexed from both ends |
| `lei_reporting_exception` | The reasons an entity gives for naming no parent, per LEI and parent level |

### Indexes record which run and rules built them

The name, address-place, address, and identifier indexes are copies of what `payload` holds, so they are rebuilt and never altered in place. Each carries a stamp with its rules version and the sync run it was built for (`NAME_STAMP_VERSION` `v3:` for `name` and `address_place`, `IDENTIFIER_STAMP_VERSION` `v4:` for `designation_identifier` and `ofac_removal_identifier`, and `ADDRESS_STAMP_VERSION` `v1:` for `designation_address`). A stamp that does not match the stored data triggers a rebuild before the next read, which needs no download. An index from before a rollback would otherwise answer from missing rows, and a missing hit reads as a clearance.

The check runs again whenever another process has written to the file, which SQLite's `PRAGMA data_version` reports in about 3 µs. A check at startup alone misses an older release that opens the same file and rebuilds the index in its own shape. In that case `7831000122` fell from three matches to two with no error.

The GLEIF indexes (`lei_name_normalized_idx`, `lei_name_signature`, and `lei_address_place`) cover about four million names and their addresses. The `mirror` commands (`mirror init`, `mirror refresh`, and `mirror seed`) build them out of band, never a request or the schedule, and later delta writes keep them current incrementally. Until one is built, resolution degrades cleanly without it, and an earlier release ignores the added tables on rollback.

### A new `designation` column needs a migration

The store creates tables and the indexes listed in its spec before it runs migrations. An index on a new column would fail to open a mirror an earlier release wrote. The migration adds the column where it is missing and then creates its index. Existing rows get values at the next refresh.

A `payload` field needs no migration. A new field read from a list does need an entry in `PARSER_ADDITIONS`; see [results name lists that are not current](#results-name-lists-that-are-not-current).

## Loading and refreshing

### Lists are harvested in full

Together they hold tens of thousands of entries, few enough to read again each time. A refresh stores every record anew, so a parser fix reaches a whole list at once.

### The seven small documents are read whole

`eu_833`, `ca`, `ca_terror`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, and `mdb_debarred` are each read and checked to the end before the first entry is stored. A harvest commits pages as they arrive, so a layout change found halfway through would leave part of a list behind; here it fails the list with nothing stored and nothing removed. A list also fails when it holds no entry, when two entries share an ID, or when over 1% of its records lack a key or a usable name.

### The 1260H list is rebuilt from its notices

The Defense Department publishes no data file. The list is the newest annual notice with every later notice about it applied in order, same-day notices in document order. A notice about the list, a paragraph, or a footnote that the reader does not know fails the list, because any of them could change who is listed. The stray-paragraph check runs both before the introduction and after the closing paragraph, failing on any element outside headings and prose (plus signatures after), any bulleted `<P>` line, or any extra list or removal introduction; non-name bracket labels and `includes` clauses inside company paragraphs fail the same way.

A removal can name a company in a heading, as in [Federal Register notice 2026-26493](https://www.federalregister.gov/d/2026-26493). The next bullet must say that the company or one of its aliases should be removed. This distinguishes a company heading from a section heading. The same determination can follow a plain paragraph. The reader still checks the named company against the list before removing it. If the name and alias point to different listings, or a second removal decision follows without a company of its own, the reader rejects the notice before returning any entries.

One printed name is corrected before it is stored, and only where the text is exactly this (`RUN_TOGETHER` in `dod-1260h-ingest.ts`): `COMAC America Corporation Shanghai Aircraft Design and Research Institute` is two subsidiaries with no comma between them, and each becomes an entry. No rule could divide such names, because `China South Industries Group Corporation No. 59 Research Institute Co., Ltd.` is one company.

### An unknown FinCEN row is loaded

The table does not mark which rows are countries or classes of transactions, so the known ones are named in `fincen-ingest.ts`. Any other row loads with type `unknown`: an extra entry does less harm than a missed bank.

One published name is corrected before it is stored, and only where the cell is exactly this text (`CORRECTED_NAMES` in `fincen-ingest.ts`): `Institución de Banca Multiple (Intercam)` leaves out the bank's own name. It is stored as `Intercam Banco S.A., Institución de Banca Multiple`, the name in the order its row links to (Federal Register 2025-11990), with `Intercam` as another name and the published cell in the remarks.

### The EU text is asked for at its own address

The regulation's public address redirects to `http://`. A run asks SPARQL for the consolidated versions, takes the newest not dated in the future, requests that text's own path over the configured base URL, and fails on a redirect.

### A refresh asks for EU regulations newer than the `eu` file

The `eu` file trails the Official Journal. After each `eu` harvest, one POST to `/webapi/rdf/sparql` under `EU_PUBLICATIONS_BASE_URL` asks for the acts published on each day after the day the file prints, through today (UTC), naming at most the latest 98 days: the endpoint answered 98 days in 2.9 s and refused 822 with status 403. An act counts when it is a regulation by its CELEX number and its English title says "restrictive measures" or "restrictions on economic and financial relations". Corrigenda, decisions, and regulations whose title names 833/2014 and no other regulation are left out. No request is made for a file dated today or one that prints no day.

The look-up has 30 seconds, one retry included, and never fails the harvest: a failed one keeps the regulations found before and the time of the last finished one. An answer that names no act of any kind for more than seven days counts as failed, since the Official Journal is never silent that long. A regulation found once stays while it is later than the stored file, because the endpoint sometimes leaves acts out with status 200. The result is kept in `source_harvest.regulations_stamp`, tied to its row, so a harvest by 0.9.5 or earlier makes it stop counting.

A regulation published after the file's day is not in the file, and results over `eu` claim no more: not that it adds anyone, not how many there are in all, and nothing about the file's own day or the days before it.

### The large sources are streamed

A parser that needs the whole document peaked at 12 to 16 times its size, about 15 GiB for a one-month GLEIF delta. The streaming path read the same file in about 150 MiB. It cuts complete records out of the text and hands each to the XML parser, which works because no record nests inside another of its name. OFAC publishes addresses and documents before the parties that refer to them, so those are kept as short strings while the parties are read, about 9.5 MiB for the SDN file of 2026-09-23. Programs, dates, and legal bases come after the parties. Until they are applied, a party keeps the values it had, so a harvest cut short does not blank them.

### A list only shrinks after a complete document

When a harvest finishes, entries the document no longer holds are deleted. Wrongly emptying a list is the worst failure for a screening tool, so three conditions apply:

- The harvest succeeded.
- The document's root element closed, with nothing but whitespace, comments, or processing instructions after it. A cut transfer can end without an error, and half of a UN file reads as a complete, shorter list (479 of 1,011 records).
- The deletion stays within the 50% guard (`MAX_PRUNE_SHARE`). For the seven whole-document lists (`eu_833`, `ca`, `ca_terror`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, `mdb_debarred`), whose entry IDs, except those of `ca_terror`, derive from published text and can all change at once on a schedule or column relabel, the guard bounds net shrinkage against the pre-upsert stored count (`before - kept <= 0.5 * before`, with at least one entry kept) so a relabel replaces old rows in one refresh while a drop of more than half still withholds removals. For the other eleven lists (`ofac_*`, `eu`, `uk`, `un`, and the six CSL lists), the guard bounds the stale-ID share (`stale <= 0.5 * (kept + stale)`). A complete file can still be a test file, a delta, or a new schema whose records are rejected. Over the limit, nothing is deleted and the list still counts as harvested. The log and every result over the list give the count, warning that a match may be a party the list has dropped — or, on a list whose entry IDs can change, an earlier copy under another ID. A real mass delisting is applied by loading a new, empty mirror.

An entry that is still published but can no longer be read is deleted like a delisted one. The mirror holds what the latest document supports. OFAC's links between profiles are replaced under the same conditions.

### One failed list does not stop the others

A list that fails keeps its entries and deletes nothing. The remaining lists are still harvested, GLEIF is still refreshed, and the run then fails with every failed list named. GLEIF continues because a list that stays down for a month would otherwise push GLEIF past its longest delta. `sanctionsAsOf` moves only on a run in which every list succeeded, so one failed list holds it for all of them, while each list's `lastHarvestedAt` still moves.

### A run finishes together with its indexes

The index rebuild and each list's outcome are written in one transaction, before the run is recorded as `complete` or `error`. Until then, every process sees `in_progress`. If the state were written first, a process opening the mirror in between would see a finished run beside the old index. A run that was killed also reads `in_progress` until the next one, because a time limit for calling it dead would be a guess. A run that lost its lease to another process writes nothing.

### Every run has a time limit

`init` stops after 8 hours and a refresh after 4. A stalled run would otherwise block every later scheduled one. A download must send its headers within 120 seconds; after that only the run's limit applies, because a healthy transfer can outlast any fixed limit. Under Bun, `fetch` advertises TLS ALPN `http/1.1`, which origins such as Canada's `www.international.gc.ca` reset with `ECONNRESET`; on `https:` URLs under Bun, a network-layer `ECONNRESET` falls back to `node:https` within the same attempt (`node:https` omits ALPN and preserves timeouts, aborts, redirects, and decompression, though it does not read `HTTPS_PROXY`).

### Scheduled refreshes run in a child process

SQLite writes are synchronous and would block the server's event loop. WAL mode lets the server keep reading while the child writes. On timeout or shutdown the child gets five seconds to finish, and is then killed. The server waits for it to exit before closing its own files. The schedule applies GLEIF deltas only and never starts a full load.

### OFAC removals are read from the change files

The lists say nothing of an entry once it is gone. OFAC's change files do: `action="remove"` on an `<entity>` means the entry left every OFAC list, and the element holds its record. The same attribute on one of its lists, names, or other values is a change to a listed entry and not a removal. A removal is dated by the file's publication date, not by the archive's upload time.

`mirror init`, `mirror refresh`, and the scheduled refresh read the archive after the lists. Each file is read once, newest first, and marked read in the transaction that stores its removals, so an interrupted load goes on where it stopped and a cut file stores nothing. A file that fails is marked `failed_at` and tried again by a later run, after those not yet tried; three such failures in a row stop the run. Explicit `HTTP 429` responses carrying a `Retry-After` header (delta-seconds or HTTP-date) are logged and waited out automatically within the 30-minute run limit (`runLimitMs`) without setting `failed_at`, stopping early only if a pause would reach or pass that limit or after three consecutive rate-limit waits without progress (`MAX_RATE_LIMIT_WAITS_IN_A_ROW`), so the next refresh resumes from the unread files in order. An archive that cannot be read fails nothing: the lists are current without it, the run logs and reports it, and screens and failed lookups over an OFAC list say that removals are missing or behind. The archive's first publication is a copy of the lists, not a change, and is skipped. A change to how the files are read must set every `read_at` in `ofac_change_file` to NULL, so that the next refresh reads them all again.

### Removed entries have their own tables

Every release reads a row in `designation` or `name` as a current listing, including one the mirror is rolled back to. Removals are therefore stored in `ofac_removal`, `ofac_removal_name` (with its full-text and compact-name indexes), and `ofac_removal_identifier`, with `ofac_change_file` and `ofac_change_check` as the load's ledger. No address, birth date, or nationality of a removed party is stored; the change file has them. An entry ID that is on an OFAC list is left out of every read, so the order of the two loads does not matter.

### GLEIF is refreshed from a checkpoint

The mirror records, for each dataset, the `ContentDate` of the last file applied. A refresh uses the smallest delta window (`IntraDay`, `LastDay`, `LastWeek`, `LastMonth`) that starts at or before that date. A choice based on the clock would skip any gap longer than its window and still report current data.

- Records are applied in document order, each on its own key, as an update or a deletion. A delta holds only what changed, so an entity's other relationships are left alone.
- `leiAsOf` and the checkpoint move together, after all datasets are applied. An interrupted refresh is repeated from the same point with the same result.
- With no checkpoint, or one older than a month, nothing is applied and the run asks for `mirror init`. A date guessed from `leiAsOf` would be later than the data and pick too short a window.
- `init` clears the checkpoint first, so a load that dies half way leaves nothing to apply deltas to.

### Results name lists that are not current

A caller reads a miss as good news unless the answer says otherwise. The results of the screening, listing, and lookup tools therefore carry a `notice` that names each list they cover that is behind, has no recorded harvest, or has no entries. A `designation_not_found` says the miss does not show a delisting.

A result over `eu` also gives, on its first page, the day of the file and how many EU sanctions regulations are known to be published later. It says nothing when none is known, whether a look-up found none or none has finished; `sanctions_list_sources` tells the two apart.

A list harvested by an earlier release may lack fields this one reads. `source_harvest` records the parser version of each harvest, and `PARSER_ADDITIONS` in `source-harvest.ts` lists what each version added. Results that show such a field name the lists that may lack it, until each is harvested again; a listing page that shows identifiers is one.

### Dates mean what their field says

`lastHarvestedAt` is this server's own harvest of one list. `publishedAt` is the date the publisher put on that document, as published. It does not say when the list last changed: the UN's date moves every day.

For the five lists that accept a `file:` address (`ca`, `ca_terror`, `dhs_uflpa`, `fincen_sm`, `mdb_debarred`), the file's modification time and bytes are read through one open handle so `mtime` and SHA-256 come from the same inode. `lastHarvestedAt` is that modification time clamped at read time, never the refresh clock; `source_harvest` ties the `(mtimeMs, sha256)` fingerprint to the harvest row (`local_copy_stamp`, cleared on an HTTP harvest), `sanctions_list_sources` sets `fromLocalCopy: true` (`(from a local copy)`) while keeping the publisher's default URL, and `mirror verify` prints `(local copy)`. Refreshing over an unchanged copy (same `mtime` and SHA-256) fails that list before upserting or pruning, leaves stored entries untouched, holds `sanctionsAsOf`, and emits the `behind` notice on screens and lookups until the file is replaced or switched back to HTTP. No local file path is ever exposed.

## Lookups and results

### Identifier lookup is a tool of its own

Vessel, payment, and wallet screening starts from a number. Passed to a name tool, a number matches nothing or unrelated names. `sanctions_screen_identifier` compares keys, so it has no score. It returns one hit per party and does not page: the most widely shared values on the 2026-09-25 lists, a phone number and a website, each appear on 12 designations.

It also takes a list, in `values`, and answers once per designation, not once per value, because a party's numbers are often held together.

- A call takes at most 500, and a longer list fails at the schema: looking up only the first 500 would leave the rest unscreened in a result that reads as finished.
- Each value is its own read, since one SQL statement for all of them passes SQLite's expression depth of 1,000 at 84 labelled values. The reads are synchronous, so the event loop turns between two of them.
- A value's matches are joined per stored record before the two OFAC records fold, or a party becomes two hits when one value matches only its Consolidated record.
- A separate batch tool, and several names in one `sanctions_screen_name` call, were rejected: the first repeats this tool's inputs, and each name has its own pages, match mode, and approximate hits to review.

### A removed entry is shown beside the hits

Both screens return entries OFAC has removed since 26 September 2022 in `ofacRemovals`, never counted in `hits`. They qualify by an `exact` or `strong` name, or an exact identifier, and never by an approximate match. The name screen shows the group on its first page only, at most `limit` entries with the total in `ofacRemovalsTotal`. `sanctions_get_designation` on a removed ID stays `designation_not_found`, with the removal in `data.removal`, because a success would read as a current listing. Every text says that OFAC removed an entry, never that a party was cleared: OFAC also deletes duplicates of entries it keeps.

### An OFAC party on both files is one hit

OFAC publishes some parties in both files under one entry ID, 93 of them on the 2026-10-03 lists. As two hits they fill pages with copies: 10 pairs on the first page for `Sberbank`. The hit shows one record's fields, the SDN record on a tie, so every field belongs to its `source`, and `sources` names both lists. The records are not merged, because 77 of the 93 carry a different date in each file. The exceptions are fields that say what matched, which cover both records, as `matchingIdentifierCount`, `matchingIdentifiers`, and `matchingAddresses` (`ofac_sdn` first, deduplicated by `{ full, country }`) on `sanctions_list_designations` do. Grouping happens when results are read, so each record can still be opened under its own list. Entries of different regimes are never grouped, since each is a separate designation.

### Tied results are in list and ID order

Ties are ordered by list, then entry ID with numbers compared as numbers, then by character, since UK IDs such as `RUS0251` and `RUS251` compare equal as numbers. Paging needs a fixed order. Neither the list nor the designation date says anything about match quality, so neither is used as if it did.

### A designation can be looked up by its reference number

Notices cite UN and EU entries by reference number (`QDe.004`, `EU.27.28`), not by entry ID. `entryId` is tried as the entry ID, then as the list's own reference number, then as the UN reference a UK or EU entry implements. The lists pad UN references differently (`LYi.28`, `LYi.028`), so other paddings are tried last. When two entries share a reference, as eleven UK Group IDs did, the lookup fails as `reference_ambiguous` and names them.

### A program filter matches whole programs

Program names are long published strings, and `Russia` is part of several. After per-list delimiter splitting (`, ` on OFAC, `; ` on CSL and `dhs_uflpa`), whole programs compare with spaces removed (`compactProgram`), so case, accents, spacing, and punctuation are ignored (`South Sudan`, `South-Sudan`, and `SouthSudan` match across lists, and `DPRK-3` matches `DPRK3`), while part of a name never matches. When nothing matches, the notice lists the published programs that contain the text (by folded substring or contiguous whole-word compact span), or every program if none does, because the next call needs the exact name. When the text is one list's whole program and a contiguous whole-word compact span of others', `longerPrograms` lists the longer ones: `Russia` is Canada's program and names `RUSSIA-EO14024`, and `SouthSudan` surfaces the UK's South Sudan title under any source subset while preserving word boundaries so short codes never cross adjacent words (`GB` never matches `broadcasting ban`, and `SSD` never matches `cross debarment`).

### An address filter searches published addresses and counts what has none

`address` on `sanctions_list_designations` matches entries with at least one published address (including country) holding every canonical query word in any order, returning the matched addresses on each row in `matchingAddresses`. OFAC records are filtered before `groupOfacCopies` collapses SDN and Consolidated copies, and `matchingAddresses` then merges matching addresses across every list in `entry.sources` (`ofac_sdn` first, deduplicated by `{ full, country }`).

Lists with entries that pass every other filter (`sources`, `program`, `identifierType`, and `designated`) yet publish no address are counted per list in `withoutAddress` and reported on every page in `notice` (`state_dtc`, `state_acn`, `ca`, `ca_terror`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, and `mdb_debarred` publish none). When both `address` and a date window are set, entries passing `sources`, `program`, and `identifierType` are partitioned into three disjoint left-out buckets with zero double-counting: `withoutAddress` (dated inside the window, no published address), `unplaced` (matched `address`, no calendar designation date), and `withoutAddressAndDate` (neither a published address nor a calendar designation date, reported as `Neither a published address nor a calendar designation date, so left out: …`). Entries whose designation date is a valid calendar date outside the window belong in none of the three buckets.

An empty string omits `address`, whitespace alone fails as `address_not_searchable`, and punctuation-only input (no letter or digit after folding) returns no matches with a notice explaining why plus the non-clearance caveat, skipping the no-address count queries since no addresses were searched. Callers are advised to pass a building name or street number and name rather than a full address, since word-split differences (`Wan Chai`/`Wanchai`, `Fa Yuen`/`Fayuen`) still miss. An address match never establishes identity, and an empty result never clears an address.

### A date window counts what it cannot place

`designatedFrom` and `designatedTo` filter on the designation date, which can be earlier than the day a list published the entry. The tool never calls the results new. Entries with no date, or with text that is not a date, are left out and counted per list.

### A browse returns identifiers only on request

`includeIdentifiers` adds each row's identifiers in the `identifierType` category. Returned always, they would make every page larger. They need `identifierType`, because every category at once would mix in phone numbers and websites. None is ever cut, because a blocklist with some left out is worse than none.

### Input aliases must have one meaning

Callers send `query` for a name and `sourceEntryId` for `entryId`. These are declared as `inputAliases`, which leaves the advertised schema unchanged. A name with a second reading is rejected: `country` on `sanctions_resolve_entity` could mean the country of the headquarters, while the filter reads the legal jurisdiction.

### An empty string leaves an optional input out

Form-based clients send `""` for every field left empty, so every optional input reads it as omitted: the default applies, or the filter is off. The framework does this wherever a field's own schema refuses `""`, because every tool here is read-only. `program`, `address`, `designatedFrom`, `designatedTo`, `jurisdiction`, and `cursor` accept `""`, and their handlers read it the same way. Whitespace alone is still an error, except as a `cursor`, since a filter of spaces is more likely a mistake than an empty field. An empty string inside `values` is a value with nothing to compare, not one left out. None of this depends on `SANCTIONS_NORMALIZE_INPUTS`, which covers LEI case and page limits.

### Published text is escaped only in `content[]`

`structuredContent` carries every string as published. In `content[]` it is escaped so that Markdown reads back the same text: an alias that starts with `7. ` would otherwise become a list item. The escape belongs in `format()`. A joined list is escaped as one string, because a name ending in `&amp` followed by `; ` would form an entity.

### The designation resource decodes its ID

The framework passes a URI variable on as it appears in the URI, so a percent-encoded ID would miss. The handler decodes it once. A malformed escape is `designation_not_found`.

## Matching

### Only measured signal is returned

A hit carries its match type, the name that matched, and, when approximate, two measurements. `score` is the raw Jaro-Winkler similarity of the closest pair of words, or of the two whole names where that is higher. `queryTokenCoverage` counts the query's words the name accounts for. They are never combined: a confidence percentage built from chosen weights would look like evidence. Both are needed, because every name that shares one word with the query scores 1.

### Strict by default

`exact` is an equal folded name. `strong` is a name that holds every word of the query, in any order (with spellings of one legal form equal), or matches the same letters once spaces are removed (`REPLACE(normalized, ' ', '')`), in either direction or with shifted spacing (`Ansar Allah` and `Ansarallah`, `Gazpromneft` and `Gazprom Neft`, `Sber Bank` and `SBERBANK`, `陈 志` and `陈志`). Space-collapsed matching runs after literal FTS and legal-form widening so an earlier `exact` or `strong` hit stays intact, has no minimum character floor (preserving 2–3 character Han names), and is inherited by `ofacRemovals` and `crossReferenceEntity`. On `person` rows it is skipped whenever either side carries standalone runs of two or more single-letter Latin, Cyrillic, or Greek initials (`hasSeparateInitials`), leaving `V. V. Kozlov` and `A.S. Rustom` uncollapsed while preserving apostrophe-split Korean syllables (`Kim Mun-ch'o'l`, `RI U'n-so'ng`). A space-collapsed hit settles its list only when both sides satisfy `inWords` under the `'entity'` reading, so dotted forms and separate initials (`Tupolev, a. s.`, `VOICE OF EUROPE S.R.O.`, `SA Lebedev`, `VV Tikhomirova`) stay unsettled. GLEIF `sanctions_resolve_entity` is unchanged. A fuzzy pass runs when the caller asks for one, or to complete a strict screen as described below, and its hits are `approximate`.

### A name is read into parts, the query and the listed name alike

`name-reading.ts` does this once per name, and every pass that compares spellings uses the result.

| Part | Examples | What it does |
|:--|:--|:--|
| Own word | `Rosneft`, `Oil` | Decides whether a name is returned, its score, and its place |
| Initial | the `V.` of `V. Putin` | Stands for a word it starts |
| Legal form, ship's prefix, country code | `PJSC`, `M/V`, `UK` | One part, however many words it is written with. A shared form adds coverage, and in a query of place and common words without a rare word, it lets a listed name of one common word count as a name in full |
| Article or preposition | `al`, `of` | Counts toward coverage only |

A name that holds nothing but forms, letters, and articles is compared by those.

Forms are set apart because they are the most common words on the lists and say nothing about which company is meant. Compared like other words, they made `Sovcomflot Ltd` match fifty unrelated `Ltd` companies, and a form written in full outweighed the name beside it: with `Открытое акционерное общество` in front, 25 of 80 listed companies came first. Read as one part, 71 do.

Short forms (`SHORT_FORMS`) joined without whitespace by a hyphen/dash, period, or apostrophe (`FoldedToken.joinedBefore`) stay part of the name rather than being stripped as legal forms or ship prefixes. Leading joins apply to both single-token and dotted units (`RT-GUARD`, `MT-SYSTEM`, `BI.ZONE`, `MS-13`, and `M.V.Frunze`, where clearing the ship prefix lets `isLetters` keep `M.V.` as a `letter` rather than stripping it); trailing joins apply only to single-token units (`Ostek-EK`, `Radiant-EK`, `Agidel-As LLP`, `EP-LDA`, `P.AD Ltd.`, `SHA'BI`, `WA'AD`) so dotted trailing forms (`SAN.TİC.A.Ş.`) remain forms. Non-short joined forms (`Joint-Stock`, `LLC-FZ`, `Co.,Ltd.`) and space-separated forms (`RT-Techpriemka Rt.`, `NOVE-AD-HOLDING AD`, `M/V Acme`, `M.V. Acme`, `SC Johnson Company`) remain forms.

### A legal form matches in any spelling

`FORM_SPELLINGS` in `legal-forms.ts` gives each form its other spellings: `Ltd` and `Limited`, `LLC` and `OOO`, in transliteration, in Cyrillic, and in full. Such a match is `strong`. Forms the lists pair only as a translation or after a re-registration stay different: `LLC` is not `Ltd`, and `JSC`, `PJSC`, `OJSC`, and `CJSC` are four forms. Strict GLEIF resolution compares words as typed and does not use the table.

### `Public Company Limited` holds three forms

The lists publish it beside a `Limited` alias of the same company, never beside `PLC`. A query written this way asks for a `PLC`, while a listed name written this way is found by `PLC`, `Company`, or `Limited`. Read only as `PLC`, such names were lost to queries ending in `Ltd` (12 hits over 325 queries). `COMPOUND_FORMS` has the few spellings of this kind.

### Separate letters are read by whose name it is

`S.A.` is a company form and also two initials. In a person's name the letters are initials, so `S.A. Hassan` does not meet `Sa'id Hassan`. In any other name they are one word, which may be a form: `S.A.` is `sa`, and `M.S.D.` is the same word as `MSD`.

A record with no entity type is read both ways, unless its name shows that it is a company's: it has a form that could not be initials (`Pamchel Trading Beijing CO. Ltd.`), or it ends in one that could (`Novax Group S.A.`). Of the 11,715 names on the BIS and State Department lists of 2026-12-28, all 97 of the second kind are companies', while initials stand before a surname (`A.S. Yakovlev`). Read as a person's, Pamchel held both letters of `B.P. Trading` and ranked above the companies listed as `BP`.

A form this short can also be the first word of a name, as in `SC Johnson`. A query that opens with one asks for it, unless the listed name has no other word than the ones that match.

A screened name does not say whose it is, and two letters that spell no form can be either: `B.P. Trading` is a company, `E.P. Ruohimbere` a person. They are read as an acronym, which finds the companies listed as `BP`, when any of these holds:

- The caller's `entityType` is `organization`, `vessel`, or `aircraft`.
- Nothing else is in the name, or it has a legal form that could not itself be initials: `Ltd`, but not `S.A.`.
- Another of its words is held by at least three differently named companies, vessels, and aircraft, and by more such entries than people's. `trading` is in 801 entries for companies and none for a person, `hassan` in 6 and 275. The three are counted by primary name, because one company or ship is an entry on several lists. The comparison with people counts entries, because the EU publishes a company's name in many languages: counted by every name, foundations called after Akhmat Kadyrov, one of them listed in ten translations, outnumber the people called Kadyrov.

Otherwise, and always with `entityType: person`, they are initials. Read as an acronym in every query, the letters matched every aircraft registered `EP-…` ahead of Eric Ruohimbere, and gave a person on no list a mean of 11.7 hits instead of 1.7. When two separate letters read as initials (`query.initials`) and no word pairs by spelling against an entity name (`spelled === 0`), `matchName()` also strips those two-letter `isPair` parts (and any matching joined word on the candidate) before testing whole-name similarity, so `E.P. Montague` does not leak `EP-MNT` or `EP-MNG` through whole-name scoring.

A word held by fewer companies, or by no list, counts as a person's, since most people screened are on no list. The cost is a company typed as `B.P. Kwinana`, which is found only with `entityType: organization` or as `BP Kwinana`. One company or ship is not enough to make a word a company's, because a ship named in three lists turned the letters of an unlisted `E.P. Kelly` into the `EP-` of 148 aircraft. Asking for three names halves the surnames read as a company's and loses no query that one company finds:

| A word is a company's when | Of 200 common English surnames, read as a company's | Of 595 queries that write a listed two-letter word as separate letters beside another word, found |
|:--|--:|--:|
| One company holds it | 26 | 412 |
| Three differently named companies hold it | 13 | 412 |
| Ten entries for companies hold it | 6 | 319 |

All 93 that ten entries lose have the letters beside `Singapore`, which six entries for companies hold: `S.K. Singapore` would miss the companies listed as `SK`. A further 256 listed names, typed as listed but with their two letters apart, are all found under any of the three. `sanctions_resolve_entity` holds companies alone and always reads an acronym.

### A strict hit settles its list, and the others are completed

Lists with no strict hit get a fuzzy pass that keeps only names accounting for every word of the query except legal forms and articles, by spelling, initial, or sound, and, as below, a company's shorter name. If no list has a strict hit, the full fuzzy pass runs on all of them. Two alternatives were rejected:

- Letting any strict hit stop the fuzzy pass everywhere. A hit on one list then hides spelling variants on the others: `Vladimir Poutine` matched the EU and hid the OFAC and UK records.
- Completing with every fuzzy candidate. Over 200 listed names that added 3,602 hits, mostly noise, against 64 for full coverage.

A completed list also keeps an organization or an untyped listing when one of its names is a company's whole name inside the query: every own word of that name matches a query word exactly, and at least one is distinctive. A full search has the same rule. In a completion it applies only when a strict hit reads as a company, never under `entityType` `person`, `vessel`, or `aircraft`, and never on a list with a strict hit of its own. A hit reads as one when it is typed as an organization, or when it has no type and its name has a legal form or the query a word that three or more listed companies and fewer people have. Without the rule, `Sberbank of Russia`, an exact OFAC hit, reads as if the EU did not list `Sberbank`. When an OFAC, EU, UK, UN, BIS, or State list settled, these names come after every name that accounts for the whole query, and a listing with both kinds shows the one that does. When only other lists settled, the order is that of a full search.

Over 600 published company names the rule adds 224 hits on 99 queries, all within the first 25 and none on a list with a strict hit: 64 are the same party, 48 its parent, branch, or group, and 112 another company that shares the word. It adds none for 200 people's names, and 2 for 60 vessel and aircraft names. The BIS Denied Persons List and the State Department's debarred parties print people without a type: of 500 names from them, 12 gain a hit, three of those companies. Over 220 company names in Cyrillic it adds 102 hits on 47 queries, and none for 80 people's names. Three alternatives were rejected:

- Asking for every distinctive word of the query. It would drop the 112, and also the EU's `PKK` for `Partiya Karkeren Kurdistane (PKK)`.
- Starting the rule on any strict hit. A person's name would gain companies that share a surname (`YAFI JSC` for `DAVID Yafi`).
- Starting it on any untyped hit. Of the same 500 names, 26 gain a hit, most of them a company that shares a surname (`LLC SMITH` for `Wayne P. Smith`).

A strict hit on `eu_833`, `ca`, `ca_terror`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, or `mdb_debarred` completes only the others of these seven. The OFAC, EU, UK, UN, BIS, and State lists then get the full fuzzy pass, unless one of them has a strict hit too: a strict hit on one of the seven never narrows the search of those lists. Loading the seven can still move what they answer, because how common a word is, and whether it is a company's, is counted over every loaded list. Over 588 queries limited to those lists, loading six of the seven, all but `ca_terror`, moved none of the 538 listed parties looked for. Canada prints `Myanma Gems Enterprise (MGE)`, and that exact hit hid the `Myanma Gems Enterprise` of OFAC and the EU. Of 90 spellings that only those six lists give for a party an older list also holds, the older record was on the first page for 47 when any list settled the rest, and for 66 this way. The cost is the approximate hits below an exact one: 36 hits on average for a name one of those six publishes, against 12.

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

- **The whole names are alike.** Without their legal forms they score at least `minScore`, and the shorter is at least half as long as the longer. This catches spacing, such as `Van den Berg` and `Vandenberg`. Without the length rule, Jaro-Winkler's bonus for a shared start gives `nicolas` and `nicolas maduroo moros` 0.87, above the default floor of 0.85. False matches measured a length ratio of 0.375 or less, real spacing variants 0.83 or more. When a query's two separate letters read as initials (`query.initials`) against an entity name and no word pairs by spelling (`spelled === 0`), those two-letter `isPair` parts (and matching joined words on the candidate) are stripped before testing `whole >= minScore`.
- **A word matches, and enough of the query is accounted for.** One of the query's own words matches at `minScore` or more, and one of these holds:
  - The name accounts for half of the query's parts, or for all of its own words when those are fewer. A legal form counts as a part here, so `Rosneft Oil Company` has three, and a name that shares only `Oil` is left out.
  - Every own word of the listed name pairs by spelling, and there are at least half as many pairs as distinct words in the query, excluding initials, articles and forms. In `TRINITI JSC Singapore`, the two words are `TRINITI` and `Singapore`. A listing for `TRINITI` qualifies. A listing for `TRINITI Industries` still has to meet another rule.
  - A full fuzzy sanctions search, or a completion beside a strict hit that reads as a company, finds an exact match for every own word of a company name or alias, including at least one distinctive word. This admits `Rosneft` for `Rosneft Consulting Services` even though the extra distinctive word prevents admission by rarity alone. It applies to organizations and entity readings of untyped listings, including when every query word is distinctive. It does not change GLEIF admission.
  - The name pairs every **distinctive** word of a mixed-tier query by spelling — or every **broad** (non-place rare) word when the query has no distinctive words — using `exact`, `near`, or looser `spelling` at `minScore` or more. A non-exact pair at `minScore` or over qualifies as `near` when its Jaro-Winkler score is at least `0.94` (preserving deletions and adjacent transpositions such as `Kalashnikv` → `Kalashnikov` or `Gazprmo` → `Gazprom`) **or** its Levenshtein edit distance (substitution, insertion, or deletion — never a transposition) is at most 1 on two code-point sequences of length at least 5 (`MIN_ONE_EDIT_LENGTH = 5`, checked on both published and romanized forms, preserving 5–7 letter single-letter substitutions such as `Huavei` → `Huawei` at 0.9222, `Gasprom` → `Gazprom` at 0.9238, `Sepeh` → `Sepah` at 0.9067, `Lukeil` → `Lukoil` at 0.9222, and `Maersc` → `Maersk` at 0.9333 while leaving 4-letter neighbors like `iran`/`iraq`, `bark`/`bars`, and `nest`/`nestle` blocked). Exact or `near` matches admit any candidate; a weaker loose-only match (such as `idmon` ~ `imone` at 0.88 or `idmon` ~ `dimon` at 0.9333, both Lev = 2) also requires the candidate to hold no other own words (`holdsNoOther`) or to pair at least two words by spelling (`spelled >= 2`). Place words never trigger rare-word admission.

### Common words do not outweigh the name

On sanctions screens, non-place words are divided by distinct-designation count into three frequency tiers: **common** (`> commonLimit`, `Math.max(200, Math.ceil(totalDesignations / 250))` — 200 on 11 lists, 206 on 51,359 designations across 17 lists), **broad** (`broadLimit < d <= commonLimit`, with `broadLimit = Math.max(100, Math.ceil(totalDesignations / 400))` — 105 on 11 core lists, 129 on 17), and **distinctive** (`<= broadLimit`). Counting distinct designations rather than alias rows keeps heavily aliased brands (`gazprom` 123, `vtb` 56) distinctive while keeping generic words (`oil` 224, `services` 326, `group` 1,253) common. The middle `broad` tier separates mid-frequency commercial terms (`gas` 131, `security` 134, `logistics` 168, `marine` 192, `equipment` 199, `global` 206) and heavily listed brands or terms (`huawei` 141, `manufacturing` 142, `aircraft` 145) from both: no single cutoff recovers `Hikvision Security Services` or `Fidesys Gas Group` without demoting `huawei` and `aircraft` into `common` (which pushes `Huawei Tehran` from #1 to #18). Each word checks `broadLimit` first so distinctive words stop after one index lookup; the count is read from the index for each query, so there is no word list to maintain. For GLEIF the limit is one entity in 500 (`COMMON_LEI_WORD_SHARE`), and at least 200, with `broad` left empty. A query's only word is never common or broad, unless a two-letter acronym stands beside it.

`Surgutnfetegas Group` ranked the listed company about 622nd of 727, below every name that holds `Group`, and `Fidesys Oil Group` did not find Fidesys. With 25 misspelled names followed by `Group`, the right company is now in the first ten 24 times instead of 3. At a limit of 400, `oil` is no longer common and Fidesys is missed again. At 100, names on no list return a fifth more hits and nothing more is found.

### Each word is used once

The query's own words and the name's are paired one to one, so `yong` cannot stand for both `young` and `yong`. Exact spelling pairs are made first (`'exact'` before `'near'` — Jaro-Winkler ≥ 0.94 or one Levenshtein edit at length ≥ 5, gated by `minScore` — then looser `'spelling'` at `minScore` or more in `PAIRINGS`), as many as fit, then initials, then sound. A later pair can move an earlier one to another word it matches in the same way, but never undo it, so weak evidence does not displace strong.

### Initials stand for a person's names, on either side

`V. Putin` must reach `Vladimir Putin`, and `Vladimir Putin` a record that reads `Putin V.` In a person's name, or an untyped one that may be a person's, an initial takes a word it starts. It admits no name by itself, and neither do two of them that spell a company's word: `E.P. Ruohimbere` does not find `EP-GOL`. In a company's name a letter meets only the same letter: read as initials, the `S.A.` of `Kazan Helicopter Plant S.A.` put the listed plant 62nd of 94. In a test of 4,599 queries, reading initials this way put the right record in the first ten results for 446 of those shaped like `V. Putin`, instead of 88.

### Sound supports a match and never makes one

Two words with the same Double-Metaphone key, of three characters or more, pair if they also score at least 0.65. This lets a completion reach the same person under another transliteration. Sound never raises the score, and `queryTokenCoverage.phonetic` reports it. It admits a name only beside a word matched by spelling, or beside the same initial on both sides: `M. Kaddafi` finds `Sayed M. Gaddef Eddam`, and the shared `M.` is the pair that scores 1. The limit keeps `qasim` and `kassem` (0.70) and drops `ping` and `bank` (0.5). It also drops `oleksiy` and `alexei` (0.64). GLEIF resolution does not use sound.

### The order of approximate hits

Exact and strong hits come first. Own words in a multi-word query fall into four disjoint tiers on sanctions — **distinctive** (`!common && !place && !broad`) > **broad** (`!common && !place && broad`) > **place** (`!common && place`) > **common** (GLEIF leaves `broad` empty, keeping three tiers: rare > place > common) — and a query mixes tiers whenever at least two of those tiers are present.

Place words are derived from the mirror's own published addresses rather than a static gazetteer: `address_place` on sanctions (rebuilt on open and sync with the name index via `NAME_STAMP_VERSION` `v3:`) and `lei_address_place` with `lei_address_place_stamp` on GLEIF (built out of band by `mirror init`, `mirror refresh`, and `mirror seed`, updated incrementally on delta writes, and degrading cleanly with no words marked as places until built). Extraction splits each address on commas, drops segments containing digits, excludes street, building, unit, district, and commercial terms (`ADDRESS_NON_PLACE_WORDS`), excludes standalone directional and inverted-comma qualifiers (`ADDRESS_STANDALONE_QUALIFIERS`, such as `north` in `Korea, North` or `british` in `Virgin Islands, British`) from one-word segments only so two-word places like `North Korea`, `South Africa`, `South Sudan`, `North Kivu`, and `British Columbia` stay intact, and counts standalone alphabetic one-word segments (length ≥ 3) plus trailing alphabetic two-word segments from the last three alphabetic segments (`alphaSegments.slice(-3)`, each word length ≥ 2, second word not `st`). A one-word query token counts as a place when its address count is at least 5 (`MIN_ADDRESS_PLACE_COUNT`) and at least as large as the distinct designations holding it (or matching names on GLEIF); an adjacent two-word query pair (words or particles, such as `Hong Kong` or `Abu Dhabi`) counts as a place when its count is at least 5 and at least `min(des(a), des(b))` (the smaller of its two words' designation counts on sanctions, or name counts on GLEIF).

For a mixed-tier query, `compareNameMatch()` (`name-scoring.ts`) applies the following preferences before comparing scores. Both the choice of alias for a party and the order of the parties use the same comparison; in a completion, `compareCompletedName()` first puts the names that account for the whole query ahead.

1. **`fullNameWords`** counts a listed name's own words when they all pair exactly, more words first. If the query has distinctive words, the name must include an exact distinctive match. Otherwise, if the query has broad words, the name must include an exact broad match. With only place and common words, an exact place word, a shared legal form, or at least two words together in order qualify. This keeps `Alrosa` ahead of `International Trading` in `Alrosa International Trading` and `PJSC Gazprom` ahead of place-only matches in `Gazprom PAO Singapore`. A single common word like `Général` in `General Shoigu` gets no preference. Neither a place with a common word (`Hong Kong Group`) nor a common phrase (`Design Bureau`) earns this first preference beside a rarer word. A name that only the whole-company-name rule admits, which covers under half the query and misses one of its distinctive words, does not count here.
2. **`spelledPairs`** (`spelledRank`) maps spelling coverage on mixed-tier queries (at least one exact word) onto four disjoint scalar bands so `compareNameMatch()` stays a strict weak ordering:
   - At least as many spelled pairs as distinct own words of the query (three or more words, `spelledPairs >= queryWords`): `queryWords + spelledPairs` (`2 * queryWords` when every distinct own word pairs once, higher when a dotted entity acronym or repeated query word also pairs).
   - On sanctions (`screening !== undefined`), more than half of distinct query words spelled with at least two exact or near distinctive words (`distinctiveMajority > 0`): `queryWords + distinctiveMajority`, more pairs first. This covers both 2-of-3 queries such as `Gazprm Neft Dubai` and 3+-word parties typed beside a city or business phrase, keeping the misspelled party ahead of shorter whole-company-name hits and generic matches.
   - A name that only the whole-company-name rule admits (`wholeCompanyNameAlone && fullNameWords > 0`): `queryWords - 0.5`.
   - Any remaining match with three or more own words paired by spelling (`spelledPairs >= 3`), more pairs first. `Research Production Association Shanghai` finds the association listed with one more word of its own ahead of names that share only the place. GLEIF (`screening === undefined`) leaves `distinctiveMajority` at zero and is unchanged.
3. **`orderedCommonName`** favors a sanctions listing when its own words are all common or broad, at least two in number, and occur together in the query in exact order. Address places do not count. `Marine Industries` in `Marine Industries Consulting` qualifies. `Abu Ali` in `Abu Maryam Ali` does not. GLEIF skips this preference because it would put `TRADING GROUP S.R.L.` ahead of Maersk for `Maersc Trading Group`.
4. **`distinctiveWords`**, then **`exactDistinctiveWords`**, then **`nearDistinctiveWords`** favor more distinctive words matched by spelling or sound, then more exact pairs, then more near pairs. The last comparison separates `Malachite` from `Machine` for `Malchite Design Bureau` even when a shared word gives both names a score of 1.
5. **`rareWords`**, **`exactRareWords`** and **`nearRareWords`** apply the same three comparisons to distinctive and broad words together. GLEIF has no broad tier.
6. **`placeWords`** counts exact matches on non-common place words.
7. **`fullNameInOrder`** favors a name that earned `fullNameWords` and appears together in the query in the same order.

All queries then favor a higher `score`. At the same score, `lettersAlone` puts a name sharing only a two-letter acronym beside a rare word in a single-tier query behind other matches. With `entityType: organization`, `A.N. Tupolev` ranks the Tupolev companies above `AN …`, while `B.P. Trading` still ranks `BP …` first. The remaining comparisons favor more `rankWords` (own words matched by spelling or sound), more `exactWords`, more `covered` query tokens (including shared forms, initials and articles), then fewer `phonetic` tokens matched by sound alone. List and entry ID or LEI break ties.

A company's shorter name stands below a name that spells the whole query because, counted as held in full, `AL SHAM COMPANY` (2 of 7 words) ranked above the listed party (7 of 7) for `Islamec State of Iraq and al-Sham`. Of 600 listed names of three or more words, each with one misspelled letter, the party is first for 438, against 411 when such a name counts in `fullNameWords`. Placing it below every name with `spelledPairs` was rejected: it also gave 438, but put the party first in none of 80 queries that add `Marine Consulting Services Group` or `International Trading Consulting Services` to a listed company, against 61. Comparing distinctive words between the two groups was rejected because it can cycle.

Two alternatives to the first two were rejected. Counting any two matched words ahead of the rare one put `Alrosa International Trading` behind 88 names that hold `International` and `Trading`. Counting them only for a name in full moved the association above from second to 318th of 486.

Own words come before coverage because a shared form or letter says little. Ordered by coverage alone, `M/V Vladimir Tikhonov` ranked the vessel of that name 137th, behind names such as `Mazur Vladimir Vladimirovich`, which matched one word and both letters. The vessel now ranks first.

The 0.9.0 matching rules were compared with those of 0.8.2 on the OFAC, EU, UK, and UN lists. Of 3,555 queries made from listed names, with legal forms in many spellings, typos, initials, and Cyrillic, none lost its party and 165 found one that 0.8.2 missed. The right party came first for 2,927 of them instead of 2,576. Another 1,010 queries, for names on no list, returned 16,655 hits instead of 35,640.

### Fuzzy candidates are pooled in whole blocks, per list

For two separate letters written apart, `blockingWords()` keeps the joined two-letter lookup whenever `entityType` is not `person`, even when the query's letters read as initials (`Alantis M.Z.`, `Aler B.G. AD`), so a company typed with dotted letters beside a misspelled or unlisted word still enters the candidate pool. `B.P. Trading` can therefore reach `BP Holdings` without a shared `Trading` block. That lookup requires the whole joined word, is omitted for `entityType: person`, and never turns a legal form into a name word; `matchName()` then prevents whole-name leaks such as `EP-MNT` or `EP-MNG` by stripping those two-letter parts when `query.initials` is true and no word pairs by spelling.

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
- **A listing may leave out the legal form.** Where a GLEIF name has one, a listing that prints the name without it is a `strong` hit when the listing's name has no legal form, it is typed organization or unknown, and it is of the country of the entity's legal jurisdiction. A country code or a ship's prefix is no legal form here and stays in the name (`DOM.RF`, `Sberbank UAE`), and separate letters meet joined ones on either side (`V.M.R. Plant`, `VMR Plant`). An alias of up to three letters does not count, because the country does not tell such acronyms apart: over all of GLEIF, the eight hits they would add are other companies, such as `tro gmbh` for the Tamils Rehabilitation Organisation's `TRO`. A listing's own short name (`MTS`) does. The screens, which have no country to go by, return such a listing as `approximate`.
- **That country** is the one on the listing's addresses, identifiers, and nationalities; on `ca` also its program; on `eu_833` also the last part of each address and the country or place of registration. Annexes III, V, VI, XII, XIII, XIV, and XIX of that list print neither, and their banks and state companies count as Russia's. The broadcasters of Annex XV do not: `Lenta` there is a news site, and GLEIF's `LENTA PLC` a retailer. Any other listing without a readable country does not match this way, so no `ca_terror` entry does. Without the country, the rule adds 3,202 hits on 2,317 entities, of which about 3% are the same party or its group (a Dutch `Albatross B.V.` for the EU's Russian `Albatross`). With it, over all of GLEIF's candidate entities, it adds 82 hits on 63 entities, 16 of which had no other hit; 80 of the 82 are the same party or its group.
- **A registration number must match the country** of the entity's legal jurisdiction, since a number is unique only within its registry. Without that rule, 3,569 entities matched 1,232 designations, mostly wrongly. With it, 465 pairs remained, about 18 of them unrelated. The country table in `country-codes.ts` reads the lists' spellings, except those that stand for no one country, such as `SERBIA AND MONTENEGRO`, and the EU's `CONGO, People's Republic of`, which it also prints for parties under its measures on the Democratic Republic.
- **Neither number is compared with passports, national IDs, IMO numbers, bank codes, or wallets.**
- **The list is capped after the merge**, at 25 for an entity and 10 per node, with the full count beside it.
- **`screeningStatus` says when screening could not run.** The two mirrors load separately, and an empty list would look clean.

### A trace goes up and down, never sideways

`both` walks from the root to its parents and from the root to its children. It never reaches siblings or a child's other parents. An ultimate-parent link is shown but does not count as a step, since following it would put every group member one level below the top.

A trace follows all six GLEIF relationship types, of which two are about accounting consolidation. `includeFundLinks: false` leaves out `IS_FUND-MANAGED_BY`, `IS_SUBFUND_OF`, and `IS_FEEDER_TO`, and every entity that only such a link reaches.

- It defaults to `true`, because `false` by default would hide a fund's manager and umbrella. Most funds with another entity as manager, umbrella, or master fund have no other kind of link, and so do most fund managers.
- It names what goes and not what stays, so a type GLEIF adds later is followed and never dropped unseen.
- Branch links stay in both modes, because a branch and its head office are one legal entity.
- The filter runs after the rows are read. A filter in SQL would visit the same index entries, and a trace without fund links never reads more rows than the default one.
- The `includeFundLinks` keys in the output, a boundary, and a cursor exist only when the value is `false`, since an earlier `tools/list` refuses an unknown output key, and a default trace keeps the cursors earlier releases wrote.

### Each node says what GLEIF publishes about its parents

Most entities name no parent and file a reason: 3,192,697 of 3,442,078 for the direct parent on 2026-09-25. A walked node therefore reads `relationship`, `exception` with its reasons, `none`, or `unknown` when exceptions are not loaded. This does not affect `complete`. If a missing parent made a trace incomplete, about 96% would be, and the flag would say nothing. The filer's free text is not stored.

### Trace pages hold a fixed number of records

Nodes come first, then links, then boundaries. Every page but the last holds exactly `limit` records, so the caller controls the size. A page of 100 fully screened nodes is about 986 KB.

A boundary names a branch the walk did not follow, and the direction to continue in. `complete` needs every page read, no boundary, and no entity missing anywhere in the graph. A cursor is tied to its query and to the stored graph, and one that no longer fits, or carries a key the server did not write, fails as `invalid_cursor`. Names, statuses, and screening results are read fresh on each page.

## Known gaps

- **Text fields are not searched for facts.** Dates and document numbers that appear only in remarks or notes are not extracted. UK identifiers have no issuing country for this reason; the note that prints it is returned.
- **Some published fields are not read**: OFAC change-file `<identityDocument>` dates; EU remarks on documents, addresses, births, and citizenships, and an alias's gender and title; UN `GENDER` and `LAST_REVIEWED_ON`, notes on addresses, births, and aliases, an alias's birth details, `TYPE_OF_DOCUMENT2`, the city of issue, and the country of a document without a number; UK `Genders`; OFAC's `IssuingAuthority` and its comments on descriptive features, relationships, and the script of an address part; and the descriptive `idList` and `vesselInfo` fields of the OFAC standard files. A document without a mark or expiration date can still have expired.
- **Labels are not mapped between lists**, contact details excepted. OFAC writes `SWIFT/BIC` and the EU `SWIFT BIC`, and a UK tonnage carries no unit.
- **Only the Russian alphabet is romanized.** Arabic, Chinese, and other scripts match through the transliterations the lists publish. Letters such as `ł`, `ø`, and `ß` do not fold to a plain letter.
- **A name published in two scripts at once is indexed whole**, so its Latin part alone is `strong` and not `exact`.
- **A mirror is as current as its last refresh.** Lists often change on the day of a designation.
- **`eu_833`** holds the party annexes only, not those on goods, countries, economic zones, or crypto-assets, and no other EU regulation. A party that only an article names is missing: the Russian Direct Investment Fund (Article 5ag) and the Central Bank of Russia (Article 5a). Many of its restrictions also reach companies that a listed party owns; only the article says which. Amendments after the consolidated text's date are missing until the next text appears, and the consolidated text has no legal effect.
- **`dhs_uflpa`** leaves out subsidiaries and affiliates it covers but does not name, and the reasons for each listing, which only Federal Register notices give.
- **`dod_1260h`** leaves out the Mandarin names, and companies a listed company controls that the notice does not name.
- **`fincen_sm`** leaves out affiliates named only in an order, each measure's terms and effective date, and measures against a country or a class of transactions.
- **`ca`** holds the listings under Canada's Special Economic Measures Act and Justice for Victims of Corrupt Foreign Officials Act. Canada's United Nations measures are published elsewhere.
- **`ca_terror`** is read from a consolidated file that a new listing can take weeks to reach, and no entry has a type or a listing date.
- **`mdb_debarred`** leaves out other banks' debarments of a year or less, those the IDB does not enforce, and every other bank. A miss does not mean "not debarred".
- **Removals are OFAC's alone**, from 26 September 2022. The EU, UK, and UN files mark none. A party listed again under a new ID is a hit and a removal at once, since no published field joins the two. `sanctions_get_entity`, `sanctions_trace_ownership`, and `sanctions_list_designations` describe current listings only.
