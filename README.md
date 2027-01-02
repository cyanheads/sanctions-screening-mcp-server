<div align="center">
  <h1>@cyanheads/sanctions-screening-mcp-server</h1>
  <p><b>Screen names and identifiers against OFAC, EU, UK, UN, BIS, State Department, and Canadian sanctions and export-control lists and against forced-labor, military-company, FinCEN, and development-bank lists, and look up companies and their corporate parents in GLEIF, via MCP. A screening aid, not a compliance determination.</b>
  <div>8 Tools • 3 Resources • 1 Prompt</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.9.7-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/sanctions-screening-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/sanctions-screening-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/sanctions-screening-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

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

Sanctions, export-control, and restricted-party screening over eighteen lists plus the GLEIF LEI registry, matched offline against a local mirror. Screen a name or identifier for potential watchlist hits, resolve a company to its Legal Entity Identifier (LEI), and trace its GLEIF relationships: accounting consolidation, fund managers, umbrella and master funds, and head offices. Ships the `sanctions-screening-guide` agent skill (`skill://sanctions-screening-guide/SKILL.md`), which covers confirming an identity, finishing an ownership trace, and reading an uncertain result.

| Source codes | Lists |
|:---|:---|
| `ofac_sdn`, `ofac_consolidated` | OFAC SDN and Consolidated |
| `eu`, `uk`, `un` | EU, UK Sanctions List, UN Security Council |
| `bis_el`, `bis_dpl`, `bis_uvl`, `bis_meu` | BIS Entity, Denied Persons, Unverified, Military End User |
| `state_dtc`, `state_acn` | State ITAR Debarred, Nonproliferation Sanctions |
| `eu_833` | Parties named in EU Regulation 833/2014: export, port, transaction, capital-market, and broadcasting restrictions |
| `ca` | Consolidated Canadian Autonomous Sanctions List |
| `ca_terror` | Terrorist entities listed under Canada's Criminal Code |
| `dhs_uflpa` | UFLPA Entity List (Homeland Security): import restriction |
| `dod_1260h` | Section 1260H Chinese military companies (Defense): procurement restriction |
| `fincen_sm` | FinCEN special measures, final and proposed: limits on US financial institutions |
| `mdb_debarred` | Development bank debarments (IDB, World Bank, ADB, EBRD, AfDB): barred from bank-financed contracts |

The lists restrict different things: `eu_833`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, and `mdb_debarred` are not asset freezes, so a hit must be reported with the list it is on.

The six BIS and State lists come from trade.gov's keyless Consolidated Screening List (CSL) download. That file also repeats Treasury entries, which are skipped because the OFAC lists are loaded from OFAC.

> [!IMPORTANT]
> **A screening aid, not a compliance determination.** Every result is a potential match with source provenance (and a transparent score on approximate matches), never a verdict. A hit is a candidate to verify against the official source; an empty result is never a clearance. Sanctions compliance needs human review and a qualified determination. This server feeds that process and does not perform it.

### Tools

| Tool | Description |
|:---|:---|
| `sanctions_screen_name` | Screen a person, company, vessel, or aircraft name against every loaded watchlist at once |
| `sanctions_screen_identifier` | Look up IMO numbers, SWIFT/BIC codes, wallet addresses, or passport or national ID numbers exactly across every loaded watchlist, one or up to 500 in a call |
| `sanctions_get_designation` | Fetch the full record for one designation by source list and entry ID, published reference number, or (UK and EU) the UN reference number it implements |
| `sanctions_list_designations` | Browse designations by source list, sanctioning program or regime, published address, published identifier category, and/or designation date without needing a name or identifier value, optionally with the listed identifiers of a category |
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

All three are also reachable through the tools, for clients that don't surface resources.

### Prompts

| Prompt | Description |
|:---|:---|
| `sanctions_vet_counterparty` | Run a counterparty due-diligence pass: screen, resolve, trace ownership, summarize |

## Capability reference

### `sanctions_screen_name` <sub>tool</sub>

- One `name` in any script, up to 64 words and 1,024 characters. `sources` and `entityType` narrow the search; an entry whose list gives no type is always included. `entityType` also decides whether two separate letters are an acronym or a person's initials: set `organization` for a company typed as `B.P. Kwinana`. Up to 100 hits per page
- `matchMode: "strict"` (the default) finds the exact name, then names holding every word or matching the same letters with different spacing (`Ansar Allah` and `Ansarallah`, `Gazpromneft` and `Gazprom Neft`), with spellings of one legal form treated as equal (`Ltd` and `Limited`). It also returns approximate matches from lists where it finds nothing. When it finds a company, those can include an organization listed by a shorter name inside the query (`Sberbank` for `Sberbank of Russia`). `"fuzzy"` looks for approximate matches on every list
- Each hit names its list, program, designation date, the listed name that matched, and a `matchType` of `exact`, `strong`, or `approximate`. Approximate hits add the raw similarity `score` (0–1) and `queryTokenCoverage`, how many words of the query the match explains. `totalAvailableBasis: "lower_bound"` means more matches may exist
- `ofacRemovals` holds entries OFAC has removed since 26 September 2022 that match `exact` or `strong`, never approximately, apart from `hits`: at most `limit`, on the first page, with `ofacRemovalsTotal`. A removal is not a clearance

---

### `sanctions_screen_identifier` <sub>tool</sub>

- One `value` as you hold it, or up to 500 in `values`, or both: an IMO number, SWIFT/BIC code, wallet address, passport, national ID, or any other number a list publishes. A label beside it is fine (`INN: 7831000122`). `type` limits the search to one category; leave it at `any` for tax and registration numbers, which have none
- Matches are exact once spacing, case, and punctuation are set aside, and never approximate. A branch's SWIFT/BIC code finds its institution. A number a list prints only in its remarks, or in a note on another identifier, is not found
- Returns every matching designation, unpaged, with the identifiers that matched as the list publishes them, including published document dates (`issueDate`, `validFrom`, and `expirationDate` on OFAC, EU, and UN, with `issueDateCirca`/`expirationDateCirca` on approximate OFAC dates), any mark that a document is fraudulent, expired, or revoked (`validity`, never inferred from `expirationDate`), and the list's own `note` on it
- With `values`, each hit names the values it matched in `matchedValues`. `unmatchedValues` lists those no listed designation matched and `unsearchableValues` those with nothing to compare. A miss is not a clearance
- Entries OFAC has removed that published the identifier come back in `ofacRemovals`, apart from the hits

---

### `sanctions_get_designation` <sub>tool</sub>

- `source` plus `entryId`, which takes the entry ID from a hit, the list's own reference number (UN `QDe.004`, EU `EU.27.28`, UK `14196`), or, on `uk` and `eu`, the UN reference number the entry implements. An unknown ID fails as `designation_not_found`, with `data.removal` for an entry OFAC has removed, and a reference two entries share as `reference_ambiguous`. On every list but `ofac_*`, `eu`, `uk`, `un`, and `ca_terror`, an entry ID can change when the record is edited
- Returns aliases, identifiers (with published document dates on OFAC, EU, and UN and the list's notes on them), addresses, birth details, nationalities, program, legal basis, dates, remarks (on OFAC, its comment on the party), and what only some lists publish, such as a vessel's flag, a UK or UN title, a UK position or entity type, or the UK statement of reasons. The server does not read every published field, so a missing one does not show the list left it out
- OFAC entries add `relationships`, their links to other OFAC parties, up to 100 per page

---

### `sanctions_list_designations` <sub>tool</sub>

- Optional filters: `sources`, `program`, `address`, `identifierType`, and `designatedFrom` / `designatedTo`. Up to 100 designations per page
- `program` takes one whole published program, such as `RUSSIA-EO14024`, ignoring case, accents, spacing, and punctuation (`South Sudan`/`SouthSudan`, `DPRK3`/`DPRK-3`). Part of a name matches nothing, but the `notice` then lists the programs that contain it. Where the text is one list's whole program, only that list's entries match, and the `notice` lists the longer ones: `Russia` is Canada's program, `RUSSIA-EO14024` OFAC's. Five of the six BIS and State lists publish no program. What `program` holds differs by list: on `fincen_sm` it is the stage of the rulemaking, not whether the measure is in effect
- `address` matches entries with a published address (including country) holding every query word in any order, returning the matched addresses in `matchingAddresses` and counting lists with entries that publish no address in `notice`. Pass a building name or street number and name rather than a full address: seven street-word equivalences are folded (`Road`/`Rd`, `Street`/`St`, `Avenue`/`Ave`, `Building`/`Bldg`, `Room`/`Rm`, `Centre`/`Center`/`Ctr`, `Boulevard`/`Blvd`), words written split or joined differently (`Wan Chai`/`Wanchai`, `Fa Yuen`/`Fayuen`) still miss, and `St` overlaps with `St.` in place names (`St. Petersburg`). An address match never establishes identity, and an empty result never clears an address
- The date filters use the designation date, which can be earlier than the day the list published the entry. Undated entries are left out and counted in the `notice`
- `includeIdentifiers`, with `identifierType`, returns each entry's identifiers in that category, all of them, including published document dates, `validity`, and `note`. One entry can hold over 100 wallet addresses, so a lower `limit` gives smaller pages

---

### `sanctions_resolve_entity` <sub>tool</sub>

- A company `name` in any script, with an optional `jurisdiction`: `US` includes every state, `US-DE` only Delaware. Up to 50 candidates per page, one per LEI. `matchMode` works as in `sanctions_screen_name`
- Searches legal, previous, trading, other-language, and transliterated names, and reports which one matched and its type
- `status` defaults to `issued`, which leaves out lapsed, retired, and merged registrations; `any` includes them

---

### `sanctions_get_entity` <sub>tool</sub>

- One 20-character `lei`. Returns names, addresses, jurisdiction, registration number, the status of both the LEI and the company, and the `successors` that took over a retired or merged one. A mistyped LEI fails as `invalid_lei_checksum`, an unknown one as `lei_not_found`
- `sanctionsHits` checks the company's names (strict matching only), LEI, and registration number against every list, up to 25 hits, and `matchedOn` says which of them produced each hit. A listing in the company's own country that leaves out the legal form counts as `strong`
- `screeningStatus: "not_ready"` means the sanctions lists are not loaded, so nothing was checked

---

### `sanctions_trace_ownership` <sub>tool</sub>

- An `lei`, a `direction` (`parents`, `children`, or the default `both`), and a `depth` of 1–5 (default 3). `screenNodes: true` checks each entity as `sanctions_get_entity` does, up to 10 hits each. `includeFundLinks: false` leaves out the links between a fund and its manager, umbrella fund, or master fund, for a group whose funds bury its subsidiaries
- Up to 100 records per page, continued with `nextCursor`. `boundaries` lists the branches the trace stopped at, each with the inputs for a new trace that picks it up
- `relationshipType` on each link says what the parent is: a company that consolidates the child's accounts, a fund's manager, umbrella fund, or master fund, or a branch's head office. No link names an owner. `parentStatus` covers consolidation alone: when a company reports no parent, it gives the stated reason, such as `NATURAL_PERSONS`

---

### `sanctions_list_sources` <sub>tool</sub>

- No input. Returns each list's record count, source URL, license, `lastHarvestedAt` (when this server last loaded it, or the file's modification time clamped at read time when `fromLocalCopy` is true), and `publishedAt` (the publisher's date on the file, which can move when nothing in the list changed). `ofacRemovals` gives the dates the removal records cover and the change files not read yet
- On `eu`, `newerRegulations` gives when the EU sanctions regulations published after the list's file were last looked up (`checkedAt`), and each one's `number`, `publishedOn`, and EUR-Lex `url`
- Works before any data is loaded: `sanctionsReady` and `leiReady` say what can be searched, and `lastRefresh` appears while a refresh is running or after one failed

---

### `sanctions://designation/{source}/{entryId}` <sub>resource</sub>

- The `sanctions_get_designation` record as `application/json`, with every OFAC relationship on one page. `entryId` takes the same three forms
- Clients may cache it for an hour

---

### `sanctions://entity/{lei}` <sub>resource</sub>

- The GLEIF record from `sanctions_get_entity`, without the sanctions check
- Clients may cache it for an hour

---

### `sanctions://sources` <sub>resource</sub>

- The `sanctions_list_sources` payload, unchanged
- Never cached, because freshness is what it reports

---

### `sanctions_vet_counterparty` <sub>prompt</sub>

- Arguments: `name` required; `jurisdiction` optional, as in `sanctions_resolve_entity`
- Returns one user message that walks through the whole check: screen the name, find and confirm the LEI, trace it and screen every entity in the graph, open each candidate's record, and write a summary that reports every match as something to verify

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Sanctions-screening-specific:

- No API keys, and no request leaves the machine to answer a tool call: the lists and GLEIF sit in local SQLite databases with full-text search
- Every published alias is searchable, including the original-script names on the UK and UN lists. Names in the Russian alphabet are also compared with their Latin spellings
- An OFAC party on both the SDN and Consolidated lists is one hit, with both named in `sources`
- When one list fails to download, the others still update and the failed list keeps its earlier data

Agent-friendly output:

- Measured signal only: a raw similarity score and a word count on approximate matches, never a confidence percentage
- A `caveat` in every screening result, stating that a hit is not a finding and an empty result is not a clearance
- Disclosed gaps: `notice` names each list that is behind or was never loaded, and `totalAvailableBasis`, `screeningStatus`, `complete`, and `parentStatus` say what a response did not cover
- Typed errors: a search before the data is loaded fails as `mirror_not_ready` rather than returning an empty result

## Getting started

The hosted instance has all the data loaded and needs no install:

```sh
claude mcp add --transport http sanctions-screening-mcp-server https://sanctions-screening.caseyjhand.com/mcp
```

A local install starts empty. Load the lists once, then add the server:

```sh
SANCTIONS_INIT_SKIP_GLEIF=1 npx -y @cyanheads/sanctions-screening-mcp-server mirror init
claude mcp add sanctions-screening-mcp-server -- npx -y @cyanheads/sanctions-screening-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "sanctions-screening-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/sanctions-screening-mcp-server"]
    }
  }
}
```

`SANCTIONS_INIT_SKIP_GLEIF=1` loads the lists and OFAC's removals without GLEIF, which is enough to screen names and identifiers. This first load can take 25–30 minutes, because of OFAC's removals. The three company tools (`sanctions_resolve_entity`, `sanctions_get_entity`, `sanctions_trace_ownership`) also need GLEIF: run `mirror init` without the variable, and expect hours and several gigabytes of disk. For updates, Docker, or a source build, see [Running the server](#running-the-server).

## Configuration

Every source is keyless, so nothing here is required.

| Variable | Description | Default |
|:---|:---|:---|
| `SANCTIONS_MIRROR_PATH` | Path of the sanctions database. GLEIF goes beside it, as `sanctions.gleif.db`. | `$XDG_DATA_HOME/sanctions-screening-mcp-server/sanctions.db`, or under `~/.local/share` when `XDG_DATA_HOME` is unset |
| `SANCTIONS_INIT_SKIP_GLEIF` | Set to `1` to have `mirror init` load everything but GLEIF. | unset |
| `SANCTIONS_REFRESH_SKIP_GLEIF` | Set to `1` to have `mirror refresh` and the scheduled refresh update the lists without GLEIF. | unset |
| `SANCTIONS_REFRESH_CRON` | Schedule for the automatic refresh, on the HTTP transport only. | `0 4 * * *` |
| `SANCTIONS_FUZZY_MIN_SCORE` | Lowest similarity score an approximate match may have when the call sets no `minScore`. | `0.85` |
| `SANCTIONS_NORMALIZE_INPUTS` | Accept lowercase LEIs and reduce oversized page limits to the maximum. `false` rejects both, though `sanctions_trace_ownership` always reduces its `limit`. | `true` |
| `OFAC_SDN_URL`, `OFAC_CONSOLIDATED_URL`, `EU_FSF_URL`, `UK_SANCTIONS_URL`, `UN_SC_URL` | Download URL of one list's XML file. | the publisher's URL |
| `CSL_URL` | Download URL of the trade.gov file that holds all six BIS and State lists. | the publisher's URL |
| `EU_PUBLICATIONS_BASE_URL` | Base URL of the EU Publications Office, for the text of Regulation 833/2014 (`eu_833`) and the EU sanctions regulations newer than the `eu` file. | `https://publications.europa.eu` |
| `CA_SANCTIONS_URL` | Download URL of Canada's XML file (`ca`). | the publisher's URL |
| `CA_TERROR_URL` | Download URL of the regulation that lists terrorist entities (`ca_terror`). | the publisher's URL |
| `DHS_UFLPA_URL` | URL of the UFLPA Entity List page. | the publisher's URL |
| `DOD_1260H_URL` | Federal Register API search URL for the section 1260H notices. | the publisher's URL |
| `FINCEN_SM_URL` | URL of the FinCEN special measures page. | the publisher's URL |
| `MDB_DEBARRED_URL` | URL of the IDB's JSON dataset of debarments. | the publisher's URL |
| `OFAC_CHANGES_URL` | Base URL of OFAC's change-file archive. | `https://sanctionslistservice.ofac.treas.gov/changes` |
| `GLEIF_GOLDEN_COPY_BASE_URL` | Base URL of the GLEIF download API. | `https://goldencopy.gleif.org` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log the arguments and result of each failed tool call. Redaction goes by key name, so a secret inside a free-form value is kept. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

`CA_SANCTIONS_URL`, `CA_TERROR_URL`, `DHS_UFLPA_URL`, `FINCEN_SM_URL`, and `MDB_DEBARRED_URL` also take the `file:` address of a saved copy, for restricted networks or proxies. For a local copy, `lastHarvestedAt` is the file's modification time (clamped at read time), `sanctions_list_sources` sets `fromLocalCopy: true` (`(from a local copy)` in formatted output, cleared on an HTTP harvest), and `mirror verify` prints `(local copy)`; no file path is ever exposed. Replace the copy before each refresh: refreshing over an unchanged file (same modification time and SHA-256) fails that list without changing its stored entries, holds `sanctionsAsOf`, and emits the `behind` notice on screens and lookups until the file is replaced or switched back to HTTP.

See [`.env.example`](./.env.example) for every server setting and the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Loading and updating the data

`sanctions-screening-mcp-server mirror <command>` manages the local copy of the lists and GLEIF:

| Command | Purpose |
|:---|:---|
| `mirror init` | Download and index the lists and OFAC's removals, then GLEIF. An interrupted run starts over, except the removals, which resume |
| `mirror refresh` | Reload the lists, read what OFAC has removed since, then apply GLEIF's changes since the last load |
| `mirror verify` | Report what is loaded, how many records, and how current each list is. On `eu`, also the newer EU regulations known and when they were looked up |
| `mirror seed` | Load a few invented records for a smoke test. Refuses a database that holds real data |

| Install | How to run one |
|:---|:---|
| npm, on Node or Bun | `npx -y @cyanheads/sanctions-screening-mcp-server mirror refresh` |
| Docker | `docker exec <container> bun run mirror:refresh` |
| Clone | `bun run rebuild` once, then `bun run mirror:refresh` |

The commands and the server read the same `SANCTIONS_MIRROR_PATH`, so they find the same files from any directory. An HTTP server refreshes itself on `SANCTIONS_REFRESH_CRON`. A stdio server does not, so schedule `mirror refresh` yourself, with `SANCTIONS_REFRESH_SKIP_GLEIF=1` if you never loaded GLEIF.

If a list fails to download, the rest still load and the command exits 1. After a first load, nothing can be screened until the OFAC, EU, UK, UN, BIS, and State lists have all loaded; a failure on one of the other seven does not block screening, and results name the list that was not searched. Run `mirror refresh` to retry, with `SANCTIONS_REFRESH_SKIP_GLEIF=1` if you skipped GLEIF.

After upgrading the server, run `mirror refresh` once so the stored records gain any fields the new version reads. [docs/mirror.md](./docs/mirror.md) covers older versions, failed sources, rollbacks, and disk use.

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install**:

  ```sh
  git clone https://github.com/cyanheads/sanctions-screening-mcp-server.git
  cd sanctions-screening-mcp-server && bun install
  cp .env.example .env   # every setting is optional
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:

  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

```sh
docker run -d --name sanctions-screening -p 3010:3010 -v sanctions-data:/usr/src/app/data ghcr.io/cyanheads/sanctions-screening-mcp-server:latest
docker exec sanctions-screening bun run mirror:init
```

The server listens at `http://localhost:3010/mcp`, and the volume keeps the data when the container is replaced. To load the lists without GLEIF, use `docker exec -e SANCTIONS_INIT_SKIP_GLEIF=1`. The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/sanctions-screening-mcp-server`. To build locally, `docker build -t sanctions-screening-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | Entry point. Starts the server, or runs a `mirror` command. |
| `src/cli/mirror.ts` | The `mirror` commands. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`) and the shared screening caveat. |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`). |
| `src/mcp-server/prompts` | Prompt definitions (`*.prompt.ts`). |
| `src/services/screening` | Downloads and parses the lists and GLEIF, stores them, and does the matching. |
| `tests/` | Unit, integration, fuzz, and smoke tests. |
| `skills/` | The published `sanctions-screening-guide` agent skill, served over MCP and shipped in the package, the `.mcpb` bundle, and the Docker image. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, and reach the data through `getScreeningService()`, not `ctx.state`
- Register new tools and resources in `src/mcp-server/*/definitions/index.ts`
- Store what a list publishes and nothing more: never fill in a missing field or compute a confidence score

## Attribution

The server redistributes open data from these sources:

| Source | Publisher | License |
|:---|:---|:---|
| OFAC SDN and Consolidated lists | US Department of the Treasury, Office of Foreign Assets Control | US Government public domain |
| BIS Entity, Denied Persons, Unverified, Military End User; State ITAR Debarred and Nonproliferation Sanctions | US Departments of Commerce and State, via [ITA CSL](https://www.trade.gov/consolidated-screening-list) | US Government public domain; [ITA terms](https://developer.trade.gov/terms-of-service) |
| EU Consolidated Financial Sanctions List | European Commission / EEAS | Reuse permitted with acknowledgement of the source: © European Union |
| UK Sanctions List (UKSL) | UK Foreign, Commonwealth & Development Office | [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/) (attribution required) |
| UN Security Council Consolidated List | United Nations Security Council | Freely redistributable |
| Regulation (EU) No 833/2014, consolidated text | European Union | [CC BY 4.0](https://eur-lex.europa.eu/content/legal-notice/legal-notice.html): © European Union, https://eur-lex.europa.eu. This server divided the annexes into entries. Only the Official Journal of the European Union is authentic |
| Consolidated Canadian Autonomous Sanctions List | Global Affairs Canada | [Open Government Licence – Canada](https://open.canada.ca/en/open-government-licence-canada): Contains information licensed under the Open Government Licence – Canada. |
| Regulations Establishing a List of Entities (SOR/2002-284) | Department of Justice Canada | [Open Government Licence – Canada](https://open.canada.ca/en/open-government-licence-canada): Contains information licensed under the Open Government Licence – Canada. |
| UFLPA Entity List | US Department of Homeland Security | US Government public domain |
| Section 1260H notices | US Department of Defense, in the Federal Register | US Government public domain |
| FinCEN special measures | Financial Crimes Enforcement Network | US Government public domain |
| Development bank debarments | Inter-American Development Bank | CC BY 4.0: Inter-American Development Bank, et al. (2026). Dataset of Sanctioned firms and individuals. IDB Open Data. https://doi.org/10.60966/7pfpgt0f. This server divided some titles into names and numbers |
| OFAC change files (removed entries) | US Department of the Treasury, Office of Foreign Assets Control | US Government public domain |
| GLEIF LEI data (Level 1 + Level 2) | Global Legal Entity Identifier Foundation | [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/) |

The UK Sanctions List replaced the OFSI Consolidated List, which closed on 28 January 2026.

This product uses the International Trade Administration’s Data API but is not endorsed or certified by the International Trade Administration. Verify BIS and State candidates against the agencies' own lists and Federal Register publications.

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
