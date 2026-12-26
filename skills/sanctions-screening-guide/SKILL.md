---
name: sanctions-screening-guide
description: Gates and identifier chains for the sanctions_* tools over OFAC, EU, UK, UN, BIS, and State Department lists and the GLEIF company registry. Covers confirming that a match is the right party, what an empty result proves, picking a company's LEI, finishing an ownership trace, and wording a finding. Use when screening a person, company, vessel, or wallet, or vetting a counterparty and its corporate parents.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.5"
---

## Scope

- Eleven OFAC, EU, UK, UN, BIS, and State Department lists, as they stand now. A delisted party drops out at the next refresh, so these tools cannot say whether someone used to be listed.
- Not covered: politically exposed persons, adverse media, and lists from other governments.
- Company records and corporate parents come from GLEIF, which holds only entities with a Legal Entity Identifier (LEI). Some listed companies have none: Transneft is on the OFAC and UK lists, while GLEIF has only a record for Transneft Invest. Screen those by name and identifier alone.
- Results feed a person's review. A hit is a candidate to verify at the official source, and an empty result is never a clearance.

## Identifiers

| Identifier | Where it comes from | Where it goes |
|:---|:---|:---|
| List code and entry ID | Every hit, and every row of `sanctions_list_designations` | `sanctions_get_designation` |
| Published reference (UN `QDe.004`, EU `EU.27.28`, UK `14196`) | A notice or press release the user quotes | `sanctions_get_designation` directly, with no name search first. OFAC publishes only its entry ID |
| `unReferenceNumber` | A UK or EU record that implements a UN listing | `sanctions_get_designation` on the `un` list, to compare the two records. It is a lead: it can be out of date or shared by two entries |
| LEI | `sanctions_resolve_entity`, a `successors` entry, or a node or boundary of a trace | `sanctions_get_entity`, `sanctions_trace_ownership` |
| Passport, tax, registration, IMO, SWIFT/BIC, or wallet number | The user, or a designation record | `sanctions_screen_identifier` |

Entry IDs on the BIS and State lists can change when a record is edited. If a saved one is not found, screen the name again; the party has not necessarily been delisted.

## Gates

### Before calling a match the same party

- Compare the hit with what you know. For a person, that means birth date, nationality, address country, and document numbers; for a company, its registration number and address; for a vessel, its IMO number. Open the full record for anything the hit leaves out. If nothing beyond the name can be compared, say so.
- Read `matchType` as a statement about names. `strong` means the listed name holds every word of the query: a search for Muammar Gaddafi is also `strong` on his son Hannibal Muammar Gaddafi. An approximate `score` is the spelling similarity of the closest pair of words, so one shared word is enough for a 1. Read it with `queryTokenCoverage`, which counts the words of the query the name accounts for.
- Ask for the full given name when you have only an initial. `V. Putin` also returns other people named Putin and Putina.
- Treat a different legal form as a difference to explain. `Ltd` and `Limited` are one form, while `Ltd` and `LLC` point to two companies until a registration number says otherwise.
- In a company cross-reference, read `matchedOn` before the hit itself. An LEI or registration number is strong evidence. A short trading name is weak: "Rosneft" alone matches Rosneft Trading S.A. and Rosneft Marine (UK) Limited.
- Keep a match on a document marked fraudulent, expired, or revoked, since the listed party may still present it, and report the mark. A document with no `validity` has not been shown to be genuine or current: only OFAC and the EU publish marks, and expiry dates are not read.
- Keep a birth date at the precision the list gives (`1942`, `1955/1957`, `circa`). Do not join a date to a birthplace the record lists separately.

### Before describing what a match means

- Name the list and the program with every hit instead of calling the party "sanctioned". The lists restrict different things. A BIS entry restricts exports, not assets. An OFAC Consolidated entry can be narrower than an asset freeze: Huawei Technologies is there under `CMIC-EO13959`, which restricts trading in its securities.
- Check `features` and `remarks` on the full record for the terms, such as an OFAC directive. Published end dates and order flags are the list's own text, so do not turn one into a legal conclusion.
- Leave an `unknown` entity type unknown. The BIS and State lists often omit it.

### Before reporting no match

- Write "no match on these lists as of this date", with the names and numbers you searched. Never write "clear". Take the dates from `sanctions_list_sources`.
- Read `notice` on every result, hits included. It names each list that is behind, was never loaded, was read by an older version of the server, or kept entries that its latest document dropped (so a hit on that list may be a party no longer listed). Carry those gaps into the answer.
- Search each name separately: legal, former, and trading names. Pass the name alone, without titles or job descriptions, because strict matching needs every word.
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
- When a company shows no parent, read its `parentStatus`. A trace can report `complete: true` for a subsidiary that told GLEIF it has no known parent. Report the stated reason.
- Do not call a GLEIF parent an owner. The links record which company consolidates another's accounts, with no percentages, so they cannot settle a rule based on ownership share.
- Look for ownership in the sanctions records as well. OFAC records link parties to each other in `relationships`, and UK records can name parents and subsidiaries, which are leads to confirm. For OFAC, `from` reads "this entry, link type, linked entry" and `to` reads the other way round. Say when a link is marked `former`.

## Core chain

1. Screen every name and every number you hold.
2. For a company, find its LEI and confirm the record.
3. Trace its parents and subsidiaries with node screening on.
4. Open the designation record behind each candidate.
5. Read the list dates, then report the candidates, the gaps, and what you could not confirm.

## Workflows

### Finish an ownership trace

1. Read every page of the trace before doing anything else. An edge can name a company that arrives on another page.
2. Start a new trace from each entry in `boundaries`, using the LEI, direction, and depth it gives. Keep a list of the LEI and direction pairs already done, because branches overlap.
3. Depth starts again at zero in each new trace. Keep each company's distance from the original one yourself.
4. If a cursor is rejected, the ownership data has changed. Start that trace again without it.
5. Report companies counted in `missingEntityCount` as unresolved. Their name is only their LEI repeated, so do not screen it as a name.

### Recover hits left out by a cap

A company record returns up to 25 hits and a trace node up to 10. When either says there are more:

1. Screen the legal name and each name in `screenedInputs` with `sanctions_screen_name`, and look up the LEI and registration number with `sanctions_screen_identifier`.
2. Merge the results by list and entry ID.
3. Check the issuing country on a registration-number match. The cross-reference requires the company's own country, and a direct lookup does not.
4. List approximate matches separately. The cross-reference never counted them.

### Browse by program or date

- Guess a program name and read the `notice`. When nothing matches exactly, it lists the published names that contain your text: `Russia` leads to `RUSSIA-EO14024`, among others. The BIS lists and State's debarred list publish no program.
- A date window covers designation dates, so it is not a full record of what a list added. Report the entries the `notice` counts as undated.
- `publishedAt` dates the publisher's file. It does not show that the list changed that day, since the UN file is regenerated daily.
