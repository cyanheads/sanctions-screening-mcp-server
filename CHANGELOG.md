# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.9.7](changelog/0.9.x/0.9.7.md) — 2027-01-01

Adds published-address filtering and document dates, tightens name and program matching, and validates cited EU 833 annex titles.

## [0.9.6](changelog/0.9.x/0.9.6.md) — 2026-12-31

Screens the terrorist entities Canada lists, looks up as many as 500 identifiers in one call, and returns the notes and titles that OFAC, the UK, and the UN publish.

## [0.9.5](changelog/0.9.x/0.9.5.md) — 2026-12-30

Name searches favor closer spellings of rare words, and sanctions screens recover complete listed names in longer queries.

## [0.9.4](changelog/0.9.x/0.9.4.md) — 2026-12-29

Require highest-tier rare words for exact full-name ranking, split distinctive and broad sanctions terms, and admit 5+ code-point single-edit typos as near matches.

## [0.9.3](changelog/0.9.x/0.9.3.md) — 2026-12-29

Ranks approximate matches by rare, address-place, and common words, tightens document parsing and pruning, loads Canada's list over Bun via node:https fallback, waits out OFAC 429 limits, and tracks local file copy freshness.

## [0.9.2](changelog/0.9.x/0.9.2.md) — 2026-12-28

Screens six more lists (EU Regulation 833/2014, Canada, UFLPA, Section 1260H, FinCEN, development banks), shows entries OFAC has removed, and ranks approximate name matches by the words that tell parties apart.

## [0.9.1](changelog/0.9.x/0.9.1.md) — 2026-12-26

Sanctions screening and GLEIF searches find dotted acronyms and give full names more weight when a query adds a place or branch.

## [0.9.0](changelog/0.9.x/0.9.0.md) — 2026-12-25 · ⚠️ Breaking

Ships the compiled mirror CLI with a breaking XDG default path, tracks withheld list removals, and moves name matching to part-based reading and form-isolated scoring.

## [0.8.2](changelog/0.8.x/0.8.2.md) — 2026-12-25

The fuzzy pass no longer drops a party over a common legal form or ship's prefix typed beside its name; identifier matches survive an older release opening the mirror; six tools accept common input names.

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-12-21

Screening reads dotted legal forms, initials, and labelled identifiers; results name lists that are not current; OFAC and EU document marks, a designation-date filter, and more EU and UN fields.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-13

Add sanctions_list_designations, OFAC ProfileRelationship links, UK designation details, mode alias for matchMode, one-to-one fuzzy and LEI token coverage, opt-in usage reporting, and mcp-ts-core 0.13.27.

## [0.7.1](changelog/0.7.x/0.7.1.md) — 2026-11-25

List and GLEIF text reaches content[] as escaped Markdown, strict completion pairs each query word with its own name word, a strict screen of a Russian-alphabet name also reads the lists it matched for its romanization, and Public Company Limited, Public Company Ltd, and Public Ltd read as PLC.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-11-19 · ⚠️ Breaking

Screen UK and UN designations by native-script name, match legal-form spellings and sound-alike transliterations, look designations up by UN reference number, and read per-list harvest and document dates. Ownership traces page by record count alone, and GLEIF records carry entity status and successors.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-11-11

Screening keeps more potential matches visible and accepts common LEI and page-limit inputs.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-10-31

Screen BIS and State export-control lists and continue ownership investigations across bounded pages.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-10-20

Fuzzy recall across early typos and Russian comparison forms, with scheduled refreshes isolated from serving requests.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-10-03 · ⚠️ Breaking

sanctions_screen_name pages every match it counts, pools fuzzy candidates per list, and returns an OFAC party both OFAC lists publish as one hit; sanctions_get_entity and trace nodes also screen other names and look up the LEI and registration number. Existing mirrors need mirror:refresh for the data fixes.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-09-25 · ⚠️ Breaking

GLEIF refresh applies the delta window its checkpoint calls for, deletions included, and now runs on the HTTP cron; sanctions_resolve_entity searches every name GLEIF publishes; ownership traces report each node's parent status from GLEIF reporting exceptions. Existing mirrors need one mirror:init.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-09-25 · ⚠️ Breaking

New sanctions_screen_identifier looks up an IMO number, SWIFT/BIC, wallet address, or document number exactly; sanctions_get_designation resolves published reference numbers; dates keep the precision their source published; and a failing source no longer stops a sanctions refresh.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-09-24 · ⚠️ Breaking · 🛡️ Security

Native-script names are indexed and screenable, XML entities are decoded at parse time, sanctions_get_designation returns the details each list publishes, and a refresh removes delisted designations. Both name tools now reject unmatchable and oversized names.

## [0.1.12](changelog/0.1.x/0.1.12.md) — 2026-09-20 · ⚠️ Breaking

Adopts mcp-ts-core 0.13.6: an out-of-schema tool call now returns InvalidParams instead of ValidationError, and snake_case/kebab-case argument spellings are rewritten instead of rejected. Also declares node-cron so the scheduled sanctions-mirror refresh registers on HTTP boot (#28).

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-08-25

Adopt @cyanheads/mcp-ts-core 0.12: tool inputs are strict at the root, so an undeclared argument key is rejected by name instead of silently ignored — and the docs that named parameters in snake_case now match the camelCase the schemas declare

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-08-16

Stream every sanctions source instead of buffering the whole document — the mirror:init sanctions leg now peaks at 480 MiB where it previously OOM-killed the run — and drop records with no source identifier or no usable name rather than minting a fresh UUID each harvest

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-08-16

Rank fuzzy candidates that one shared exact token ties on query-token coverage, and disclose what the ownership graph and the cross-reference screens could not do — depth truncation, unhydrated nodes, unavailable screening, and capped hit lists

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-08-16

Make capped screening results page-retrievable with an honest exact-vs-lower_bound count, gate the designation and entity URI resources on mirror readiness, and restore per-source url/license on sanctions://sources

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-07-04

Fix a whole-string Jaro-Winkler prefix-inflation false positive in fuzzy screening admission with a folded-length-ratio guard shared by the sanctions and LEI fuzzy paths

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-07-04 · 🛡️ Security

Fix a fuzzy-match single-token false positive and namespace-prefixed GLEIF XML parsing, advance GLEIF delta freshness reporting, stream the golden-copy ingest, and clear a moderate js-yaml DoS advisory via the mcp-ts-core ^0.10.10 bump

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-06-20

Adopt @cyanheads/mcp-ts-core ^0.10.9 — re-synced scripts/ guards add a dependency-specifier check that rejects floating specifiers (latest/*/dist-tags) in package.json + bun.lock, and the packaging lint now validates the Codex/Claude plugin marketplace manifests

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-19

Adopt @cyanheads/mcp-ts-core ^0.10.8 — ctx.content media collector, canvas invalid_sql classification, DuckdbProvider.describe() filter fix, fresh-scaffold devcheck guards; @types/node 26 + dependency refresh

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-19

Fixes: uniform minScore floor in fuzzy screening, mirror-script logger output, screenNodes doc correction

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-15

Public hosted endpoint at https://sanctions-screening.caseyjhand.com/mcp

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-14

Scope the README title to the published npm name, @cyanheads/sanctions-screening-mcp-server.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-06-13

Initial release: screen names against OFAC, EU, UK, and UN sanctions lists and resolve legal entities against GLEIF, fuzzy-matched offline over a local SQLite + FTS5 mirror. A screening aid, not a compliance determination.
