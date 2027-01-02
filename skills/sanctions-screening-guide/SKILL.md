---
name: sanctions-screening-guide
description: Gates and identifier chains for the sanctions_* tools over OFAC, EU, UK, UN, BIS, State Department, Canadian, and other restricted-party lists and the GLEIF company registry. Covers confirming that a match is the right party, what an empty result proves, picking a company's LEI, finishing an ownership trace, and wording a finding. Use when screening a person, company, vessel, or wallet, or vetting a counterparty and its corporate parents.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.9"
---

## Scope

- Eighteen lists, as they stand now: OFAC, EU, UK, UN, BIS, State Department, and Canadian sanctions and export controls, the terrorist entities listed under Canada's Criminal Code, EU Regulation 833/2014, UFLPA, Section 1260H, FinCEN special measures, and development-bank debarments.
- An entry leaves its list at the next refresh. For OFAC removals published since 26 September 2022, `ofacRemovals` still shows it. For every other list, these tools cannot say whether someone used to be listed.
- Not covered: politically exposed persons, adverse media, and lists these eighteen leave out.
- Company records and corporate parents come from GLEIF, which holds only entities with a Legal Entity Identifier (LEI). Some listed companies have none: Transneft is on the OFAC and UK lists, while GLEIF has only a record for Transneft Invest. Screen those by name and identifier alone.
- Results feed a person's review. A hit is a candidate to verify at the official source, and an empty result is never a clearance.

## Identifiers

| Identifier | Where it comes from | Where it goes |
|:---|:---|:---|
| List code and entry ID | Every hit, and every row of `sanctions_list_designations` | `sanctions_get_designation` |
| Published reference (UN `QDe.004`, EU `EU.27.28`, UK `14196`) | A notice or press release the user quotes | `sanctions_get_designation` directly, with no name search first. OFAC publishes only its entry ID |
| `unReferenceNumber` | A UK or EU record that implements a UN listing | `sanctions_get_designation` on the `un` list, to compare the two records. It is a lead: it can be out of date or shared by two entries |
| LEI | `sanctions_resolve_entity`, a `successors` entry, or a node or boundary of a trace | `sanctions_get_entity`, `sanctions_trace_ownership` |
| Passport, tax, registration, IMO, SWIFT/BIC, or wallet number | The user, or a designation record | `sanctions_screen_identifier`, up to 500 in one call in `values` |

Entry IDs can change when a record is edited, on every list but `ofac_*`, `eu`, `uk`, `un`, and `ca_terror`. If a saved one is not found, screen the name again; the party has not necessarily been delisted.

## Gates

### Before calling a match the same party

- Compare the hit with what you know. For a person, that means birth date, nationality, address country, and document numbers; for a company, its registration number and address; for a vessel, its IMO number. Open the full record for anything the hit leaves out. If nothing beyond the name can be compared, say so.
- Read `matchType` as a statement about names. A `strong` hit holds every word of the query (and may hold more) or matches the same letters with different spacing (`Ansar Allah` and `Ansarallah`, `Gazpromneft` and `Gazprom Neft`). A search for Muammar Gaddafi can also match his son Hannibal Muammar Gaddafi that way. In a company record or a trace, a `strong` hit can also be the company's name without its legal form (`Sovcomflot` for `PAO Sovcomflot`), listed in the company's own country.
- Keep approximate hits in the order returned. The `score` measures spelling similarity for the closest word pair or, when higher, the whole names. One shared word can give a score of 1. Check `matchedName` and `queryTokenCoverage` to see which name matched and how much of the query it accounts for. On a company, a low coverage such as 1/4 can be the same party under a shorter name (`PKK`) or another company that shares the word (`RED` for `RED BOX ENERGY SERVICES PTE LTD`). About half of those a strict screen adds are the party or its group, so compare the record.
- Ask for the full given name when you have only an initial. `V. Putin` also returns other people named Putin and Putina.
- Treat a different legal form as a difference to explain. `Ltd` and `Limited` are one form, while `Ltd` and `LLC` point to two companies until a registration number says otherwise.
- In a company cross-reference, read `matchedOn` before the hit itself. An LEI or registration number is strong evidence. A short trading name is weak: "Rosneft" alone matches Rosneft Trading S.A. and Rosneft Marine (UK) Limited.
- Keep a match on a document marked fraudulent, expired, or revoked, or carrying a past `expirationDate`, since the listed party may still present it, and report the mark or date. Read `issueDate`, `validFrom`, `expirationDate` (with `issueDateCirca`/`expirationDateCirca` on approximate OFAC dates), `validity`, and `note` together: OFAC, the EU, and the UN publish structured document dates (`validFrom` on the EU only), while only OFAC and the EU publish `validity` marks, and `validity` is never inferred from `expirationDate`. UK document dates appear only in `note`, and dates or status terms printed only in `note` (such as cancelled, revoked, or expired on the UK or UN lists) are never extracted into `validity` or the date fields. A document with none of these has not been shown to be genuine or current.
- Keep a birth date at the precision the list gives (`1942`, `1955/1957`, `circa`). Do not join a date to a birthplace the record lists separately.

### Before describing what a match means

- Name the list and the program with every hit instead of calling the party "sanctioned". The lists restrict different things. A BIS entry restricts exports, not assets. An OFAC Consolidated entry can be narrower than an asset freeze: Huawei Technologies is there under `CMIC-EO13959`, which restricts trading in its securities.
- Never call an entry on these five lists sanctioned. Say what the list does:
  - `eu_833`: export, port, transaction, capital-market, or broadcasting restrictions under the annex the hit names. Many also reach companies a listed party owns; the cited article says which. Verify in the Official Journal, since the consolidated text read here has no legal effect.
  - `dhs_uflpa`: an import restriction on the company's goods.
  - `dod_1260h`: a restriction on US Defense Department procurement. The date is when the current notice was published, not when the company was first listed. The grounds are on the parent's record, so open the parent from a subsidiary.
  - `fincen_sm`: limits on what US financial institutions may do with the institution. `program` is the published stage (`Finding`, `Notice of Proposed Rulemaking`, or `Final Rule`), not whether the measure is in effect; the linked notice has the effective date.
  - `mdb_debarred`: barred from bank-financed contracts when the measure was published. Never call the debarment active: the end date (`To`) may have passed, and an entry can be a letter of reprimand.
- Treat an OFAC entry in `ofacRemovals` as removed, never as cleared. OFAC also deletes duplicates of entries it keeps and lists some parties again. Read the change file it links, and look for the same party under another entry ID.
- Check `features` and `remarks` on the full record for the terms, such as an OFAC directive, whose link OFAC puts in `remarks`. Published end dates and order flags are the list's own text, so do not turn one into a legal conclusion.
- Leave an `unknown` entity type unknown. The BIS and State lists often omit it, and `ca_terror` never gives one, so an entry there can be a person.
- On `ca_terror`, `inforce-start-date` is the day the entry's present wording took effect, not the day of listing. The list gives no listing date.

### Before reporting no match

- Write "no match on these lists as of this date", with the names and numbers you searched. From a call with `values`, those in `unmatchedValues` were searched and have no listed match, and those in `unsearchableValues` were not searched, so never report them as searched. Never write "clear". Take the dates from `sanctions_list_sources`; when a list carries `fromLocalCopy: true`, its `lastHarvestedAt` is the saved file's modification time rather than a live download from the publisher.
- Read `notice` on every result, hits included. It names each list that is behind (including a local `file:` copy that was not replaced before a refresh), was never loaded, was read by an older version of the server, or kept entries that its latest document dropped (so a hit on that list may be a party no longer listed, or on a list whose entry IDs can change, an earlier copy under another ID). Carry those gaps into the answer.
- A result over `eu` can give the day of its file and how many EU sanctions regulations are known to be published later. For a party that could have been listed since, open those regulations from `sanctions_list_sources`. The absence of that sentence does not show that the file is current.
- Search each name separately: legal, former, and trading names. Pass the name alone, without titles or job descriptions, because strict matching needs every word.
- Search a company typed as two separate letters and a word (`B.P. Kwinana`) again with `entityType: organization`, or with the letters joined (`BP Kwinana`). Otherwise they can be read as a person's initials, which finds nothing by those letters alone.
- A miss does not cover what a list leaves out. `mdb_debarred` omits other banks' debarments of a year or less, those the IDB does not enforce, and every other bank, so it never shows "not debarred". `eu_833` misses amendments made after its `publishedAt`, the date of the consolidated text, and parties the regulation names only in an article, such as the Russian Direct Investment Fund. `ca` holds the listings under Canada's two autonomous sanctions acts, not its United Nations measures. A new listing can take weeks to reach `ca_terror`, so check Public Safety Canada's list of terrorist entities when a listing may be recent. `dhs_uflpa` and `dod_1260h` cover companies they do not name, and `fincen_sm` omits affiliates named only in an order.
- Before saying OFAC never removed an entry, check `ofacRemovals` in `sanctions_list_sources`: the dates covered, and the change files not read yet.
- Search a name from another script in both scripts. Only the Russian alphabet is converted to Latin letters for matching, so an Arabic or Chinese name reaches just the spellings a list publishes.
- Do not count an empty hit list beside `screeningStatus: not_ready` as a search. The company record loaded, but the sanctions lists did not.
- Search both the name and the number. An entry can match on one list by number and on another only by name: Rosneft's registration number finds its OFAC entry, while its UK and BIS entries turn up by name.
- Search a tax or registration number across all identifier categories. A Russian INN searched as a national ID finds nothing, because the lists label it a tax or registration number.
- When a count is a `lower_bound`, the search did not look at every possible variant. Add a more distinctive word before treating the pages as the whole answer.

### Before choosing or trusting a company record

- Search GLEIF with any registration status. The default leaves out lapsed, retired, and merged companies. By default "Credit Suisse AG" returns affiliates and a branch; the bank's own retired record appears only with every status included. The `notice` says when the filter hid a record that has exactly the name you searched, or every name that matched.
- Confirm the jurisdiction, registration number, and address before tracing ownership. If two records still fit, ask which is meant. Do not combine their ownership trees.
- If the record names `successors`, vet the successor. It is listed by LEI, name, or both, and has not been screened for you. When `entityStatusLoaded` is false, whether there is a successor is unknown.
- Screen the company's own name with `sanctions_screen_name` too. The cross-reference in the company and ownership tools uses strict matching only, so it misses other spellings.
- When a company shows no parent, read its `parentStatus`. A trace can report `complete: true` for a subsidiary that told GLEIF it has no known parent. Report the stated reason. `parentStatus` covers consolidation alone, and an international branch usually reads `none` at both levels because GLEIF takes no parent report from one: vet its head office, which is the same legal entity.
- Do not call a GLEIF parent an owner, and read `relationshipType` before naming one. `IS_DIRECTLY_CONSOLIDATED_BY` and `IS_ULTIMATELY_CONSOLIDATED_BY` are about consolidation. The other types make the parent a fund's manager, umbrella fund, or master fund, or a head office, so call a fund manager a manager. No link shows ownership or gives a percentage, so the links cannot settle a rule based on ownership share. An `INACTIVE` `relationshipStatus` means the link has ended and the trace still returns it, so say so when a finding rests on one.
- Look for ownership in the sanctions records as well. OFAC records link parties to each other in `relationships`, and UK records can name parents and subsidiaries, which are leads to confirm. For OFAC, `from` reads "this entry, link type, linked entry" and `to` reads the other way round. Say when a link is marked `former`.

## Core chain

1. Screen every name and every number you hold. The numbers fit in one `values` call.
2. For a company, find its LEI and confirm the record.
3. Trace its parents and subsidiaries with node screening on.
4. Open the designation record behind each candidate.
5. Read the list dates, then report the candidates, the gaps, and what you could not confirm.

## Workflows

### Finish an ownership trace

1. Read every page of the trace before doing anything else. An edge can name a company that arrives on another page.
2. Start a new trace from each entry in `boundaries`, using the LEI, direction, depth, and any `includeFundLinks` it gives. Dropping `includeFundLinks: false` brings the fund links back. Keep a list of the LEI and direction pairs already done, because branches overlap.
3. Depth starts again at zero in each new trace. Keep each company's distance from the original one yourself.
4. If a cursor is rejected, start that trace again without it. `stale_cursor` means the links changed; `invalid_cursor` means the cursor was damaged or sent with other inputs, a changed `includeFundLinks` included.
5. For a group whose funds hide its subsidiaries, such as a bank's or an insurer's, set `includeFundLinks: false`, and say in the report that fund links were left out. Keep `true` when the counterparty is itself a fund or a fund manager.
6. Report companies counted in `missingEntityCount` as unresolved. Their name is only their LEI repeated, so do not screen it as a name.

### Recover hits left out by a cap

A company record returns up to 25 hits and a trace node up to 10. When either says there are more:

1. Screen the legal name and each name in `screenedInputs` with `sanctions_screen_name`, and look up the LEI and registration number together in `values` with `sanctions_screen_identifier`.
2. Merge the results by list and entry ID.
3. Check the issuing country on a registration-number match. The cross-reference requires the company's own country, and a direct lookup does not.
4. List approximate matches separately. The cross-reference never counted them, with one exception: a listing without the company's legal form, which the record or trace counts as `strong`, is `approximate` in `sanctions_screen_name`, and on a list with a strict hit can need `matchMode: "fuzzy"` to show.

### Browse by program or date

- For every listed wallet address, IMO number, or other number of one category, call `sanctions_list_designations` with `identifierType` and `includeIdentifiers`, and follow `nextOffset` to the last page. Each row carries `matchingIdentifiers`. An IMO number can carry its `IMO` prefix, and a number can be one its list marks fraudulent.
- Guess a program name and read the `notice`. Whole programs ignore case, accents, spacing, and punctuation (`South Sudan` and `SouthSudan`, `DPRK3` and `DPRK-3`), while part of a name never matches. When nothing matches, the `notice` lists the published names that contain your text. When one list has that name, only its entries come back, and the `notice` lists the longer names: `Russia` returns Canada's entries and names `RUSSIA-EO14024`, among others. Browse each one you need. The BIS lists and State's debarred list publish no program. On other lists `program` holds an annex, country, section, rulemaking stage, or bank.
- A date window covers designation dates, so it is not a full record of what a list added. Report the entries the `notice` counts as undated.
- `publishedAt` dates the publisher's file. It does not show that the list changed that day, since the UN file is regenerated daily.

### Screen a consignee or street address

- Call `sanctions_list_designations` with `address` to find entries publishing a street address, building, or freight-forwarder location (such as BIS Entity List `Address 01`–`Address 18` records). Matching rows include `matchingAddresses`, and you can combine `address` with `sources`, `program`, `identifierType`, or date bounds.
- Pass a building name, or a street number and street name, rather than a full address. Every query word must appear in the same published address (including country), in any order.
- Seven street-word equivalences are folded (`Road`/`Rd`, `Street`/`St`, `Avenue`/`Ave`, `Building`/`Bldg`, `Room`/`Rm`, `Centre`/`Center`/`Ctr`, `Boulevard`/`Blvd`). Words written split or joined differently (`Wan Chai`/`Wanchai`, `Fa Yuen`/`Fayuen`) still miss, so try both forms when an initial search misses. Because `St` folds to `Street`, queries containing `St` also match `St.` in place names such as `St. Petersburg`.
- Read the `notice` for lists left out for publishing no addresses: `state_dtc`, `state_acn`, `ca`, `ca_terror`, `dhs_uflpa`, `dod_1260h`, `fincen_sm`, and `mdb_debarred` publish none, and some entries on other lists omit addresses.
- Treat an address match as a lead to investigate, never proof of identity (many unrelated firms share a commercial building, registered agent, or freight forwarder), and never treat an empty result as clearing an address.
