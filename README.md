<div align="center">
  <h1>@cyanheads/sanctions-screening-mcp-server</h1>
  <p><b>Screen names against eleven OFAC, EU, UK, UN, BIS, and State sanctions and export-control lists and resolve legal entities against GLEIF, matched offline over a local SQLite + FTS5 mirror. A screening aid, not a compliance determination.</b>
  <div>8 Tools • 4 Resources • 1 Prompt</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.8.2-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/sanctions-screening-mcp-server/releases/latest/download/sanctions-screening-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22sanctions-screening-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fsanctions-screening-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://sanctions-screening.caseyjhand.com/mcp](https://sanctions-screening.caseyjhand.com/mcp)

</div>

---

## Overview

Sanctions and export-control screening over eleven lists plus the GLEIF LEI registry, matched offline against a local mirror. Screen a name or identifier for potential watchlist hits, resolve a company to its LEI, and trace its accounting-consolidation relationships.

| Source codes | Lists |
|:---|:---|
| `ofac_sdn`, `ofac_consolidated` | OFAC SDN and Consolidated |
| `eu`, `uk`, `un` | EU, UK Sanctions List, UN Security Council |
| `bis_el`, `bis_dpl`, `bis_uvl`, `bis_meu` | BIS Entity, Denied Persons, Unverified, Military End User |
| `state_dtc`, `state_acn` | State ITAR Debarred, Nonproliferation Sanctions |

The six BIS/State lists come from trade.gov's keyless Consolidated Screening List (CSL) bulk download. Treasury CSL copies are skipped; direct OFAC provenance and grouping remain unchanged.

> [!IMPORTANT]
> **A screening aid, not a compliance determination.** Every result is a potential match with source provenance (and a transparent score on approximate matches), never a verdict. A hit is a candidate to verify against the official source; an empty result is never a clearance. Sanctions compliance needs human review and a qualified determination. This server feeds that process and does not perform it.

### Tools

| Tool | Description |
|:---|:---|
| `sanctions_screen_name` | Screen a person, company, vessel, or aircraft name against every loaded watchlist at once |
| `sanctions_screen_identifier` | Look up an IMO number, SWIFT/BIC code, wallet address, or passport or national ID number exactly across every loaded watchlist |
| `sanctions_get_designation` | Fetch the full record for one designation by source list and entry ID, published reference number, or (UK and EU) the UN reference number it implements |
| `sanctions_list_designations` | Browse designations by source list, sanctioning program or regime, published identifier category, and/or designation date without needing a name or identifier value |
| `sanctions_resolve_entity` | Resolve a company name, optionally within a jurisdiction, to ranked GLEIF LEI candidates |
| `sanctions_get_entity` | Fetch the GLEIF Level 1 record for an LEI, with its entity status and successors and a sanctions cross-reference of its names, LEI, and registration number |
| `sanctions_trace_ownership` | Trace an LEI's parents and children, optionally cross-referencing every entity in the graph |
| `sanctions_list_sources` | List the loaded sources with record counts, licenses, mirror freshness, and each list's last harvest and document date |

### Resources

| Resource | Description |
|:---|:---|
| `sanctions://designation/{source}/{entryId}` | One sanctions designation by source and entry ID, published reference number, or (UK and EU) UN reference number |
| `sanctions://entity/{lei}` | One GLEIF Level 1 entity by LEI |
| `sanctions://sources` | Loaded sources with counts, plus each mirror's readiness and as-of timestamp |
| `skill://sanctions-screening-guide/SKILL.md` | Consumer guide for identity confirmation, ownership continuation, and screening uncertainty |

The three `sanctions://` data resources are also reachable through the tools, for clients that don't surface resources. The guide is also published in the plugin, npm package, and bundle under `skills/sanctions-screening-guide/`.

### Prompts

| Prompt | Description |
|:---|:---|
| `sanctions_vet_counterparty` | Run a counterparty due-diligence pass: screen, resolve, trace ownership, summarize |

## Capability reference

### `sanctions_screen_name` <sub>tool</sub>

- `name` in any script (at most 64 words and 1,024 characters) plus optional `sources`, `entityType`, and `minScore` filters; `matchMode` is `strict` (default) or `fuzzy`. Strict runs a fuzzy pass over each selected list it finds nothing on, or matches only by reading a legal form's letters as the form (`S.A.` as `SA`), and over the UK and UN lists either way for a name holding a letter outside the Latin script: a full pass when it matches no list in any other way, otherwise one that adds, after the strict hits, only candidates giving every word of the name other than common legal forms (`Ltd`, `LLC`), articles and other function words, and the jurisdiction codes `uk`, `usa`, `uae`, and `rf`, a word of their own, by spelling, by an initial (`V.` and `Vladimir`, on a person or a record of unknown type), or by a close sound (a common legal form in letters or words, such as `B.V.` or `Public Joint Stock Company`, may also go without when the name holds every other word exactly, and so, except in a person's name, may a ship's prefix such as `M/V` or a less common form such as `S.A.L.`, beside a single word only when the name has no other). For a name in the Russian alphabet, each other list strict matched also returns records holding every word of the name's romanization as a whole word, labeled `approximate`. `fuzzySources` names the lists a fuzzy pass or that read searched; up to 100 hits per page (`limit`, default 25) with `offset`
- Limits above 100 clamp with a notice; `SANCTIONS_NORMALIZE_INPUTS=false` restores rejection above the maximum
- Hits carry `source`, `sourceEntryId`, the list's published `referenceNumber` where it has one, `unReferenceNumber` on a UK or EU hit whose list publishes one, `matchedName` with its `matchedNameType`, and `matchType` (`exact` / `strong` / `approximate`); `strong` is every word of the name present, a legal form counting in any spelling of the same form (`Ltd` and `Limited`, `S.A.` and `SA`, `LLC` and `OOO`, `PLC` and `Public Company Limited`; never `LLC` and `Ltd`). Letters in a person's name are initials, never a legal form. The EU list notes a weak or former name in remarks, so an EU `aka` can be either
- Approximate hits add the raw Jaro-Winkler `score` (0–1) and `queryTokenCoverage`: `covered` counts query words matched one-to-one by distinct candidate words (each candidate word covering at most one query word; a stoplisted candidate word covers a distinctive query word only when identical) by spelling at the applied score floor, as an initial (`V.` and `Vladimir`, on a person or a record of unknown type), or by sound, and `phonetic` (absent when zero) how many of those matched by sound alone, through an equal primary Double-Metaphone key of three or more characters at Jaro-Winkler 0.65 or more (`gaddafi` and `qadhafi`), neither word a common legal form, article or other function word, or jurisdiction code. An initial is a lone Latin, Cyrillic, or Greek letter beside a longer word of the name; initials alone admit no candidate by its words, unless they are all the words it has (`M.S.D.`). A sound match on its own never admits a candidate or raises a score (beside one, a matched initial can), and of two hits with equal score and coverage the one with fewer sound matches ranks first. When the query holds a separate letter or a legal-form word such as `public` or `cv`, hits tied on score rank first by how many of its other words they cover, so `M/V Vladimir Tikhonov` ranks the vessel of that name above a Vladimir whose other names start with M and V
- A typed screen includes records whose source omitted the entity type; those hits remain `unknown`. Published birth dates (with `circa` where supplied), nationalities, and distinct address countries appear on each hit when available, preserving date precision and ranges for comparison before designation lookup
- Approximate screening compares native forms and deterministic Russian-alphabet romanizations in both directions, always keeping the name and alias type exactly as published. Derived equality remains approximate; it is neither an official alias nor an identity determination. Native candidates take priority within each list's independent 2,000-name fuzzy pool; romanized forms and first-four-code-point deletion signatures supplement remaining capacity, so typo recall is bounded
- `sources` names every selected list a hit's party is on. OFAC publishes a party on the SDN List and a non-SDN list under one entry ID in both of its files; with both OFAC lists selected that party is one hit, counted once, naming both even when the screen matched one record. Its other fields, the designation date included, come from the `source` record: `ofac_sdn`, unless the Consolidated record matched alone or better
- `totalAvailable`, `hasMore`, and `nextOffset` page the rest, and paging reaches every match counted; `totalAvailableBasis` marks the count `exact` (no fuzzy pass ran; the romanized read keeps it exact) or a `lower_bound` (a fuzzy pass ran), and a `notice` asks for a more distinctive word when a list's fuzzy candidate pool reached its budget
- `notice` also names each selected list whose latest refresh did not complete, that has no recorded harvest, or that has no stored entries, whether or not anything matched, and `uk` or `un` when the page holds a hit from it and an earlier version of this server harvested it without its name marks

---

### `sanctions_screen_identifier` <sub>tool</sub>

- `value` (an identifier as you hold it) plus optional `type` (`any` default, `imo`, `swift_bic`, `digital_currency_address`, `passport`, `national_id`) and `sources`
- Exact match after normalization, never fuzzy and never scored: spacing, letter case, dashes, and `.` `/` `,` `:` `#` `(` `)` `+` are ignored; one label or remark beside a number is set aside whether you or the list wrote it (`INN: 7831000122`, `Passport No. 96/184442`, `7706061801 (INN)`), and a label naming IMO or SWIFT/BIC limits `type` `any` to that category for the number; an IMO number matches with or without its `IMO` prefix; a SWIFT/BIC compares on its first eight characters, so a branch BIC11 matches its institution's BIC8; a wallet address folds case only for hex (`0x…`), bech32 (`bc1…`, `ltc1…`, `bnb1…`), and cashaddr encodings, while base58 addresses compare exactly
- `type` matches on each list's published label: `imo` includes OFAC `Vessel Registration Identification`, UK `IMO Number`, and EU `IMO (vessel identification)`; an otherwise unclassified label, including `IMO Company Number`, also qualifies when its normalized value is `IMO` followed by seven digits. Established passport, national-ID, SWIFT/BIC, and wallet labels retain their categories. `swift_bic` is `SWIFT/BIC` and `SWIFT BIC`; `digital_currency_address` is OFAC `Digital Currency Address - <code>`; `passport` covers the lists' passport labels; `national_id` covers personal identity numbers under their local names (`Cedula No.`, `C.U.R.P.`, `D.N.I.`, `SSN`). `any` also reaches every label with no category (MMSI, call signs, tail numbers, tax, electoral, residence, refugee, and registration numbers, email, websites)
- One hit per designation, ordered by list then entry ID, each with the `matchedIdentifiers` that matched as published and its `sources`, an OFAC party on both OFAC lists being one hit naming both; not paged. An identifier a list prints only in free-text remarks, or bundled with other numbers in one field, does not match
- A number its list marks fraudulent, expired, or revoked matches like any other; read `validity` on the matched identifier
- `notice` names each selected list that is not current (as on `sanctions_screen_name`) and any whose entries an earlier version of this server harvested without identifier fields this one reads

---

### `sanctions_get_designation` <sub>tool</sub>

- `source` (one of the eleven codes above) and `entryId`: the `sourceEntryId` from a screening hit, or the reference number the list publishes (UN `QDe.004`, EU `EU.27.28`, UK OFSI Group ID `14196`) or, on `uk` and `eu`, the UN reference number the entry implements (`TAe.010`). Matched trimmed and case-insensitive: entry ID first, then reference number, then UN reference number, then a UN reference number in another zero padding (`LYi.28`, `LYi.028`), each only when the earlier ones match nothing. A reference number or UN reference number two designations share fails as `reference_ambiguous`, naming both. CSL records retain the provider's opaque `id`, which can change when the record is edited, so a miss on a CSL list is not a delisting; missing entity type remains `unknown`
- Returns `referenceNumber` beside `sourceEntryId` where the list publishes one; OFAC publishes none, its entry ID being its published number
- Returns `unReferenceNumber` for a UK or EU designation whose list publishes one, as published and never corrected: it can differ from the UN list's own in case or padding (a lookup ignores both), name no current UN listing, or be carried by two designations. It is a link to check against the `un` record, not proof of identity
- The EU list publishes no primary name, so `primaryName` is its first Latin-script alias carrying a `function`; with none, when the first alias is in another script, the first Latin-script `EN` alias, then the first untagged Latin-script alias, then the first Latin-script alias. Every other published name follows as an alias in document order
- All published aliases, including the UK list's non-Latin-script names (typed `aka`) and the UN list's original-script names (typed `primary`), identifiers, addresses, dates and places of birth, nationalities, descriptive features, program, legal basis, designation date, and remarks. Nothing is filled in; not every published field is read (document issue and expiry dates, for example), so a missing field does not show that the source omitted it
- Identifiers cover identity documents plus the SWIFT/BIC codes, digital-currency addresses, vessel call signs, aircraft tail and serial numbers, phone and fax numbers, email addresses, and websites a list publishes, values verbatim and typed with the list's own label, except contact details, typed `Website`, `Email Address`, `Phone Number`, and `Fax Number` on every list that publishes them
- `validity` is the mark OFAC or the EU puts on an identifier (`Fraudulent`; `knownExpired`, `knownFalse`, `reportedLost`, `revokedByIssuer`). Its absence does not show a document is genuine or current: expiry dates are not read, and no other list's marks are
- `remarks` on `eu` holds the entity's remark and the notes on its names, which do not say which alias they describe; EU remarks on documents, addresses, birth details, and citizenships are not read
- Dates of birth are ISO 8601 at the precision the source published (`1952-10-07`, `1946-08`, `1938`, or an interval such as `1955/1957`), with `circa: true` where the source marks one approximate; `designationDate` normalizes valid complete dates to `YYYY-MM-DD`, retaining unparseable published text. CSL uses its published `start_date`, without substituting dates from remarks
- An OFAC party is dated from its entries on the lists its file publishes: the SDN List for `ofac_sdn`, the non-SDN lists for `ofac_consolidated`, earliest first. A party on both files can carry a different date on each
- `legalBasis` is the instrument the list cites, verbatim: OFAC's legal-basis references (`Executive Order 14024 (Russia)`), the EU regulation title (`2024/1488 (OJ L27052024)`), or the UK regime's regulations (`The Russia (Sanctions) (EU Exit) Regulations 2019`), several joined with `; `. The UN list publishes none
- `features` carries what a list publishes to describe the party rather than identify it, each typed with the list's own label, in published order: OFAC's vessel flag, type, owner, and tonnage, aircraft model, operator, and manufacture date, title, gender, and sanctions notes (`Secondary sanctions risk:` `See Section 11 of Executive Order 14024.`), and the UK list's designation source and measures imposed (`DesignationSource`, `SanctionsImposed`, one feature per `|`-separated part), then its ship details (`CurrentBelievedFlagOfShip`, `TypeOfShip`, `YearBuilt`, …). A date is ISO 8601 at published precision, with `circa: true` where OFAC marks it approximate. The EU list gives a party's `function` in each language it writes it, and the UN list its `DESIGNATION` (roles or offices). No screening tool matches a feature value. CSL features also retain published restrictions, order flags, end dates, country, notices, and provenance URLs without legal interpretation.
- `lastUpdated` on `uk` and `un` is when the list last updated the record, `YYYY-MM-DD` when known to the day or the published text otherwise (the latest date where `un` prints several)
- On `uk`, returns UK-published entity detail fields when present: `statementOfReasons` (official UK statement of reasons, distinct from `remarks`), `parentCompanies`, and `subsidiaries` (from `<EntityDetails><Entity>`, raw trimmed deduplicated strings in document order without `;` splitting). Omitted when absent or empty, and on non-UK lists
- On `ofac_sdn` and `ofac_consolidated`, returns paged bidirectional OFAC `ProfileRelationship` links in `relationships` (`direction`: `from` or `to`, `type`, `entryId`, `name`, `former`; empty array when none; omitted on non-OFAC lists). `from` means this entry is the subject of `type` (this entry, `type`, linked entry), `to` that the linked entry is. Links are ordered deterministically by direction (`from` before `to`), `former` (`false` before `true`), type, entry ID, and relationship ID. Page with `relationshipsLimit` (default 50, max 100 — clamped with a notice under `SANCTIONS_NORMALIZE_INPUTS=true`; `false` restores rejection above 100) and `relationshipsOffset` (default 0); enrichment reports `relationshipsTotal`, `hasMore`, and `nextOffset`
- `notice` says when `relationshipsLimit` was clamped or the offset is past the end, when the list is not current, and when an earlier version of this server harvested it, naming the fields its entries may be missing

---

### `sanctions_list_designations` <sub>tool</sub>

- Browse loaded watchlists without needing a name or identifier value: optional `sources` (default all loaded lists), `program`, `identifierType`, `designatedFrom`, and `designatedTo`
- `program` is one whole published program, never part of one (`, ` separates programs on OFAC, `; ` on CSL); case and accents are ignored, and any spacing or punctuation between words reads as one space. A program no stored entry has returns a `notice` naming the published ones. Five CSL lists (`bis_el`, `bis_dpl`, `bis_uvl`, `bis_meu`, `state_dtc`) publish none. `""` is no filter; whitespace alone fails as `program_not_searchable`
- `identifierType` (`imo`, `swift_bic`, `digital_currency_address`, `passport`, `national_id`) requires at least one published identifier in that category and reports `matchingIdentifierCount` on the kept source record
- `designatedFrom` / `designatedTo` (`YYYY-MM-DD`, inclusive, either alone) bound the designation date, not the day a list published the entry. The `notice` counts, per list, the entries left out for want of a calendar date
- Up to 100 designations per page (`limit`, default 50) with `offset`; limits above 100 clamp with a notice (`SANCTIONS_NORMALIZE_INPUTS=false` restores rejection above the maximum). Ordered by source list then entry ID, or newest designation first (ties by list then entry ID) when a date bound is set; paged via `totalAvailable`, `hasMore`, and `nextOffset`
- An OFAC party published on both OFAC lists under one entry ID collapses into one row (`source` is `ofac_sdn` unless only `ofac_consolidated` matched the active filters), with `sources` naming every selected list the party is on, counted once in `totalAvailable`
- `notice` also names each selected list that is not current
- Returns designation summaries (`source`, `sourceEntryId`, `sources`, `referenceNumber`, `unReferenceNumber`, `entityType`, `primaryName`, `program`, `designationDate`, optional `matchingIdentifierCount`) and `caveat`; pass `source` and `sourceEntryId` to `sanctions_get_designation` for full aliases, identifiers, and details

---

### `sanctions_resolve_entity` <sub>tool</sub>

- `name` in any script (same bound as `sanctions_screen_name`) plus optional `jurisdiction`, `status`, and `minScore`; `matchMode` is `strict` (default), which falls back to a fuzzy pass only when strict finds nothing, or `fuzzy`; up to 50 candidates per page (`limit`, default 10) with `offset`
- Limits above 50 clamp with a notice; `SANCTIONS_NORMALIZE_INPUTS=false` restores rejection above the maximum
- `jurisdiction` is a country code, which matches the country and every subdivision under it (`US` matches `US-DE` and `US-CA`), or an ISO 3166-2 subdivision code (`US-DE`), matched exactly; case-insensitive
- `status`: `issued` (default) matches `ISSUED`, `lapsed` matches exactly `LAPSED`, and `any` applies no filter — the only way to reach `RETIRED`, `DUPLICATE`, `ANNULLED`, `PENDING_TRANSFER`, `PENDING_ARCHIVAL`, or `MERGED` records, each candidate's `status` naming its state
- When a status filter excludes every strict match, a notice counts distinct excluded LEIs by registration status and points to `status: "any"`. It retains the jurisdiction filter, marks capped counts as lower bounds, and leaves fuzzy fallback and ranking unchanged
- Searches every name GLEIF publishes: the legal name, previous legal names, trading names, alternative-language legal names, and ASCII transliterations of a legal name in another script
- Candidates carry `lei`, `legalName`, the `matchedName` and its `matchedNameType` (`LEGAL_NAME`, `PREVIOUS_LEGAL_NAME`, `TRADING_OR_OPERATING_NAME`, …, or `UNKNOWN` for a name stored without a type), and `matchType`, with `score` and one-to-one `queryTokenCoverage` (each candidate word covering at most one query word; a stoplisted candidate word covers a distinctive query word only when identical; the letters of `S.A.` never stand for words they start) on approximate matches; one candidate per LEI, paged by the same `totalAvailable` / `totalAvailableBasis` / `hasMore` / `nextOffset` fields

---

### `sanctions_get_entity` <sub>tool</sub>

- One 20-character `lei`; returns the legal name, `otherNames`, legal and headquarters addresses, `status`, `jurisdiction`, registration authority, and `lastUpdate`
- `entityStatus` is GLEIF's `EntityStatus` as published (`ACTIVE`, `INACTIVE`, `NULL`), the legal entity's own state where `status` is the LEI's. `successors` lists every successor entity GLEIF names, each by `lei`, `name`, or both: a retired, merged, or duplicate LEI can name the entities that took it over. Successors are listed, never screened or followed; pass a successor's LEI to `sanctions_get_entity` or `sanctions_trace_ownership`. `entityStatusLoaded` is false for a record stored before status and successors were read, which says nothing about whether it has either; a GLEIF refresh that updates the record, or `mirror:init`, loads them
- Mixed-case LEIs normalize to uppercase for this tool, ownership tracing, and the entity resource, including cursor binding. `SANCTIONS_NORMALIZE_INPUTS=false` restores uppercase-only validation. Check digits are checked after a lookup miss, so held records remain accessible
- `alternateNames` lists every other and transliterated name with its GLEIF type; a name the mirror stored before types were kept reads as `UNKNOWN`
- `sanctionsHits` cross-references the entity against every watchlist: the legal name and every `alternateNames` entry screened strict (exact, then all tokens present with a legal form matching any spelling of the same form, never fuzzy), and the LEI and `registrationAuthorityEntityId` looked up exactly as non-document identifiers (never passports, national IDs, IMO numbers, SWIFT/BIC codes, or wallets). The registration number matches only an identifier published for the country of the entity's `jurisdiction`, and is skipped when the entity publishes no jurisdiction or a not-available placeholder (`N/A`, `n.a.`) in place of a number
- One hit per designation, an OFAC party on both OFAC lists being one hit whose `sources` names both, exact name and identifier matches first, then strong name matches, capped at 25 after the merge. `matchedOn` lists every input that produced a hit (`legal_name`, `other_name` with its GLEIF type, `lei`, `registration_number`); an identifier match adds `matchedIdentifiers` as the list publishes them, `validity` included, and a hit no name produced carries no `matchedName` or `matchType`. No hit carries a `score`: only an approximate (fuzzy) match has one, and every screen here is strict
- `screeningStatus` (`screened` / `not_ready`) says whether the cross-reference ran; `sanctionsScreen` counts distinct designations across every input (`totalAvailable`), flags a capped list (`hasMore`), and lists in `screenedInputs` what was screened beyond the always-screened legal name and LEI
- When the cross-reference ran, `notice` names each list that is not current and any whose entries an earlier version of this server harvested without identifier fields this one reads

---

### `sanctions_trace_ownership` <sub>tool</sub>

- Root `lei`, `direction` (`parents` / `children` / `both`, default `both`), and `depth` 1–5 (default 3); `screenNodes: true` cross-references every node as `sanctions_get_entity` does (its names strict, its LEI and country-matched registration number as identifiers), up to 10 merged hits per node; a node with no Level 1 record has no name to screen and is looked up by its LEI alone. `both` is a parents walk plus a children walk from the root, each to `depth`; it never reaches siblings or co-parents
- `limit` defaults to 50 and clamps above 100 records across `nodes`, then `edges`, then `boundaries`; every page but the last holds exactly `limit` records. Drain `nextCursor` while `hasMore` is true; `totalAvailable` counts those segment records exactly. Edges reference nodes in the assembled segment across pages. Only returned nodes are hydrated and screened. Page size follows the record count alone, so lower `limit` for smaller pages: a screened node at its ten-hit cap is the largest record
- Cursors bind the effective query and topology fingerprint; invalid or stale cursors, and a cursor carrying a key the server did not write, require restarting the segment. Entity and screening values remain current between pages, without an immutable snapshot
- `role` and `depth` retain segment placement; ultimate-parent shortcuts are unwalked leaves flagged `reachedVia: "ultimate"`. After draining a segment, re-root each boundary with its supplied direction and depth; deduplicate queued `(lei, direction)` roots and edge identities because segments overlap. Depth restarts per segment; a missing Level 1 root is accepted only if Level 2 references it
- `truncationReasons` distinguishes remaining pages, depth limits, and ultimate leaves. `complete` requires no remaining page or omitted branch and no missing Level 1 record anywhere in the segment (`missingEntityCount`); `missingEntityLeis` is page-local. This covers loaded accounting-consolidation relationships only, never beneficial ownership
- Each node whose parents the walk read carries `parentStatus.direct` / `.ultimate`: `relationship`, `exception` (a GLEIF reporting exception, with every reason, such as `NATURAL_PERSONS`), `none`, or `unknown`. `unknown` means exception data is not loaded, which `reportingExceptionsLoaded: false` states.
- `screeningStatus` (`screened` / `not_requested` / `not_ready`), `screenedNodeCount`, and `flaggedNodeCount`; each screened node carries its own `sanctionsScreen` (`hasMore`, `screenedInputs`) and hits with `matchedOn` and `matchedIdentifiers`, in the `sanctions_get_entity` shape. A page that screened a node carries the same list `notice` as `sanctions_get_entity`

---

### `sanctions_list_sources` <sub>tool</sub>

- No input; one row per sanctions list plus `gleif`, each with `recordCount`, `url` (the configured source URL), and `license`; the `gleif` row's `recordCount` is Level 1 entities and its `relationshipCount` Level 2 ownership relationships
- `sanctionsReady` / `sanctionsAsOf` and `leiReady` / `leiAsOf` report whether each mirror has synced and when; `sanctionsAsOf` is the last successful local sync in which every sanctions list refreshed, never upstream publication freshness. Not gated on readiness, so it reports an empty mirror instead of failing
- Each sanctions row carries `lastHarvestedAt`, when this server last harvested the list successfully, and `publishedAt`, the date the publisher put on that document at the precision and offset published (OFAC `DateOfIssue`, EU `generationDate`, UK `DateGenerated`, UN `dateGenerated`, each CSL list's `source_last_updated`). `publishedAt` dates the document, not the last change to the list: the UN file is regenerated daily. Both are absent until this server records a harvest of the list, which means unknown, not stale; `publishedAt` is also absent when the document carried no date this server reads. GLEIF rows carry neither
- `lastRefresh` appears only while a sanctions refresh is running (`in_progress`, which a killed refresh also reads as) or after one failed (`error`, with `failedSources` naming the lists that failed: empty when none failed and the run stopped for another reason, absent when which failed is unknown). A list that failed keeps its earlier `lastHarvestedAt` and `publishedAt`
- `reportingExceptionsLoaded`, and on the `gleif` row a `reportingExceptionCount` once the reporting exceptions are loaded
- `alternateNamesIndexed`: whether GLEIF's trading, previous, alternative-language, and transliterated names are indexed; until `mirror:init` builds the index, `sanctions_resolve_entity` searches legal names only
- `entityStatusLoaded`: whether a completed `mirror:init` golden-copy load has written entity status and successors for every entity in that copy; a `sanctions_get_entity` record's own `entityStatusLoaded` is the per-record answer

---

### `sanctions://designation/{source}/{entryId}` <sub>resource</sub>

- `source` is one of the eleven list codes, `entryId` the list's own ID, its published reference number, or (UK and EU) the UN reference number the designation implements, resolved as `sanctions_get_designation` resolves it and decoded once when percent-encoded; returns the `sanctions_get_designation` payload as `application/json`, including `lastUpdated` (on `uk` and `un`), `statementOfReasons`, `parentCompanies`, and `subsidiaries` (on `uk`), full unpaged `relationships` (on `ofac_sdn` and `ofac_consolidated`, omitted on non-OFAC lists), and the same list `notice`
- Cached for an hour, scoped `private`

---

### `sanctions://entity/{lei}` <sub>resource</sub>

- The `sanctions_get_entity` Level 1 payload for one `lei`, without the sanctions cross-reference, which is tool-only
- Cached for an hour, scoped `private`

---

### `sanctions://sources` <sub>resource</sub>

- The `sanctions_list_sources` payload, unchanged
- `ttlMs: 0`: never cached, because readiness and the as-of timestamps are the payload

---

### `sanctions_vet_counterparty` <sub>prompt</sub>

- Arguments: `name` required; `jurisdiction` optional (a country code, which includes its subdivisions, or an ISO 3166-2 subdivision code)
- Returns one user message that screens the name (and any identifier the caller holds, with `sanctions_screen_identifier`), resolves it to an LEI (treating a retired, merged, or duplicate LEI's successor as the entity to vet), traces ownership with `screenNodes: true`, pulls each hit's designation record, and asks for a summary that treats every match as a candidate to verify and says, from `matchedOn`, which of the entity's names or identifiers produced it. It names GLEIF parents as accounting-consolidation parents, not beneficial owners, and reports a reporting exception's reasons rather than reading it as "no parent"

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Sanctions-screening-specific:

- One screen covers the eleven sanctions and export-control lists above; the matching list shows up as per-hit provenance
- Offline and keyless, with no per-request upstream rate limit: all lists are normalized into local SQLite + FTS5 mirrors via the framework `MirrorService`
- Per-alias name index, so a query matches any of an entity's names in one FTS scan, and a per-identifier index for exact lookup by IMO number, SWIFT/BIC, wallet address, or document number
- Strict-then-fuzzy matching: exact-normalized, then all tokens present (FTS5, a legal form matching any spelling of the same form), then Jaro-Winkler + Double-Metaphone over a 2,000-candidate pool per list, so adding a list never pushes another list's candidates out, with every admitted candidate reachable by paging
- GLEIF Level 1 (who is who) and Level 2 (who owns whom) for entity resolution and ownership tracing

Agent-friendly output:

- Real signal with provenance: approximate hits carry the raw Jaro-Winkler `score` and a literal `queryTokenCoverage` count, never a blended confidence; every hit names its list, program, designation date, and the name that matched, typed `primary` / `aka` / `fka` / `low-quality-aka`
- Decision-support `caveat` in the output of `sanctions_screen_name`, `sanctions_screen_identifier`, `sanctions_list_designations`, `sanctions_get_designation`, `sanctions_get_entity`, and `sanctions_trace_ownership`
- Disclosed gaps: a `notice` on results over the lists says which lists are not current; `totalAvailableBasis`, `screeningStatus`, `complete` / `truncated` / `missingEntityLeis`, and each node's `parentStatus` say what a response did not cover
- Typed errors: every data tool and `sanctions://` resource except the sources listing fails as `mirror_not_ready` (retryable) until its mirror is loaded; unknown IDs fail as `designation_not_found` or `lei_not_found`, an LEI the mirror lacks whose ISO 17442 check digits fail as `invalid_lei_checksum` (a mistyped character), and a reference number or UN reference number two designations share as `reference_ambiguous`; a name with no letter or digit fails as `name_not_searchable`, one past the length bound as `name_too_long`, an identifier with nothing left once spacing and separators are removed as `identifier_not_searchable`, a whitespace-only `program` filter as `program_not_searchable`, a date bound that is not a `YYYY-MM-DD` calendar date or a `designatedFrom` after `designatedTo` as `invalid_date_filter`, and an invalid or topology-changed ownership cursor as `invalid_cursor` or `stale_cursor`

## Getting started

### Public Hosted Instance

A public instance is available at `https://sanctions-screening.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "sanctions-screening-mcp-server": {
      "type": "streamable-http",
      "url": "https://sanctions-screening.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add the following to your MCP client configuration file. The mirror is not bundled, and the npm package cannot build it: run `bun run mirror:init` from a clone ([Installation](#installation)) or inside the [Docker](#docker) image, then point `SANCTIONS_MIRROR_PATH` at the result (see [Mirror lifecycle](#mirror-lifecycle)).

```json
{
  "mcpServers": {
    "sanctions-screening-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/sanctions-screening-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "sanctions-screening-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/sanctions-screening-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).
- Disk for the local mirror; GLEIF Level 1 takes most of it. No source needs an API key.

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/sanctions-screening-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd sanctions-screening-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment:**

```sh
cp .env.example .env
# edit .env if you need to override defaults (all optional)
```

5. **Populate the mirror:**

```sh
bun run mirror:init
```

## Configuration

Every source is keyless, so nothing here is required.

| Variable | Description | Default |
|:---|:---|:---|
| `SANCTIONS_MIRROR_PATH` | Filesystem path for the SQLite mirror; use a persistent volume when hosted. | `./data/sanctions.db` |
| `SANCTIONS_REFRESH_CRON` | Cron for the scheduled refresh (HTTP transport only). A supervised child refreshes the sanctions lists and their indexes, then applies GLEIF deltas under one fresh 4-hour bound. A gap that needs `mirror:init` is logged; the schedule never loads golden copies. | `0 4 * * *` |
| `SANCTIONS_REFRESH_SKIP_GLEIF` | Set to `1` to skip the GLEIF leg of the scheduled refresh and of `mirror:refresh`. | unset |
| `SANCTIONS_FUZZY_MIN_SCORE` | Jaro-Winkler floor for fuzzy matches when `minScore` is omitted. | `0.85` |
| `SANCTIONS_NORMALIZE_INPUTS` | Uppercase mixed-case LEIs and clamp oversized page limits (`sanctions_screen_name.limit`, `sanctions_list_designations.limit`, and `sanctions_get_designation.relationshipsLimit` to 100; `sanctions_resolve_entity.limit` to 50), with logs and counters for each operation. Set to `false` to restore uppercase-only schemas and rejection above the limit maxima. Read at startup, including from `.env`. | `true` |
| `OFAC_SDN_URL` | OFAC SDN advanced-XML URL. | official OFAC URL |
| `OFAC_CONSOLIDATED_URL` | OFAC Consolidated advanced-XML URL. | official OFAC URL |
| `EU_FSF_URL` | EU consolidated XML URL. Its `token` query value is a static public path component, not a credential. | official EU URL |
| `UK_SANCTIONS_URL` | UK Sanctions List (UKSL) XML URL. | official FCDO URL |
| `UN_SC_URL` | UN Security Council consolidated XML URL. | official UN URL |
| `CSL_URL` | Mirror-download override for the shared BIS/State CSL bulk JSON; no search API key. | `https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.json` |
| `GLEIF_GOLDEN_COPY_BASE_URL` | GLEIF golden-copy and delta download API. | `https://goldencopy.gleif.org` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. `createApp()` declares `stateless`; setting the variable overrides it. | `stateless` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry) (spans, metrics, completion logs). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security, changelog sync
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Mirror lifecycle

Upgrading from 0.5.1 or earlier: run `bun run mirror:refresh` to load the six BIS/State CSL lists; optionally set `SANCTIONS_REFRESH_SKIP_GLEIF=1`. Existing readiness does not prove those lists are populated. `sanctions_list_sources` reports configured lists and stored counts, with refresh guidance for zero-row CSL sources.

The mirror loads out-of-band, never on the request path: `bun run mirror:init` does the full load once, `bun run mirror:refresh` keeps it current (HTTP deployments also refresh on `SANCTIONS_REFRESH_CRON`), and `bun run mirror:verify` reports readiness and counts. Run `SANCTIONS_REFRESH_SKIP_GLEIF=1 bun run mirror:refresh` to repopulate `sanctions.db` (including OFAC `ProfileRelationship` links and UK entity detail fields) without touching `sanctions.gleif.db`. When upgrading from an earlier release, run `mirror:refresh` once (from 0.3.0 or earlier, `mirror:init`). Failure handling, upgrade and rollback behavior, and disk sizing are in [docs/mirror.md](./docs/mirror.md).

### Docker

```sh
docker build -t sanctions-screening-mcp-server .
docker run --rm -p 3010:3010 -v sanctions-data:/usr/src/app/data sanctions-screening-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/sanctions-screening-mcp-server`. Mount a volume at `/usr/src/app/data` so the mirror survives restarts, and populate it with `bun run mirror:init` via `docker exec`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: registers the surface, inits the screening service, schedules the HTTP refresh. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`) and the shared screening caveat. |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`). |
| `src/mcp-server/prompts` | Prompt definitions (`*.prompt.ts`). |
| `src/services/screening` | Screening service: mirrors, normalized schema, OFAC/EU/UK/UN/CSL/GLEIF ingesters, matching engine. |
| `skills/sanctions-screening-guide/` | Consumer workflow guide, published through MCP, plugins, npm, and the bundle. |
| `scripts/mirror-*.ts` | Mirror lifecycle CLI: init, refresh, verify, seed. |
| `tests/` | Tool, resource, prompt, service, integration, fuzz, and smoke tests. |

## Development guide

See [`CLAUDE.md`/`AGENTS.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging; the mirror is reached through `getScreeningService()`, not `ctx.state`
- Register new tools and resources via the barrels in `src/mcp-server/*/definitions/index.ts`
- Wrap external sources: validate raw → normalize to the common schema → return the output schema; never fabricate fields a source omits, and never synthesize a confidence score

## Attribution

This server redistributes open data from these sources, cited per their terms:

| Source | Publisher | License |
|:---|:---|:---|
| OFAC SDN and Consolidated lists | US Department of the Treasury, Office of Foreign Assets Control | US Government public domain |
| BIS Entity, Denied Persons, Unverified, Military End User; State ITAR Debarred and Nonproliferation Sanctions | US Departments of Commerce and State, via [ITA CSL](https://www.trade.gov/consolidated-screening-list) | US Government public domain; [ITA terms](https://developer.trade.gov/terms-of-service) |
| EU Consolidated Financial Sanctions List | European Commission / EEAS | Freely redistributable |
| UK Sanctions List (UKSL) | UK Foreign, Commonwealth & Development Office | [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/) (attribution required) |
| UN Security Council Consolidated List | United Nations Security Council | Freely redistributable |
| GLEIF LEI data (Level 1 + Level 2) | Global Legal Entity Identifier Foundation | [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/) |

UKSL has been the single authoritative UK source since the OFSI Consolidated List closed on 28 January 2026.

This product uses the International Trade Administration’s Data API but is not endorsed or certified by the International Trade Administration.

Verify CSL candidates and their published restrictions against the official agency lists and Federal Register publications. A published end date or order flag is retained as source data, never interpreted as clearance or a legal-status determination. Mirror timestamps report successful local synchronization. A list's `publishedAt` is the publisher's date on the document harvested, not proof of when the list's content last changed.

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](./LICENSE) for details.
