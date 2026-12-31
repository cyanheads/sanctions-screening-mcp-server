/**
 * @fileoverview `sanctions_vet_counterparty` — frames the full counterparty
 * due-diligence workflow over the existing tools: resolve the name to an LEI,
 * pull its GLEIF graph, screen the named entity and every other entity in that
 * graph against the loaded lists, and summarize hits with provenance and
 * the decision-support caveat. GLEIF links an entity to the companies that
 * consolidate its accounts, and also to fund managers, umbrella funds, master funds,
 * and head offices, never to beneficial owners, and the prompt keeps them apart. No
 * new capability — a reusable framing of the cross-tool workflow.
 * @module mcp-server/prompts/definitions/vet-counterparty.prompt
 */

import { prompt, z } from '@cyanheads/mcp-ts-core';

export const vetCounterpartyPrompt = prompt('sanctions_vet_counterparty', {
  title: 'sanctions-screening-mcp-server: vet counterparty',
  description:
    'Structure a full counterparty due-diligence pass: resolve the name to an LEI, pull its GLEIF graph, screen the named entity and every other entity in that graph against every loaded list, and summarize hits with provenance and the decision-support caveat.',
  args: z.object({
    name: z.string().describe('The counterparty name to vet (person or organization).'),
    jurisdiction: z
      .string()
      .optional()
      .describe(
        'Optional jurisdiction to disambiguate the entity: an ISO 3166-1 alpha-2 country code, which also matches every subdivision under it ("US" matches US-DE and US-CA), or an ISO 3166-2 subdivision code ("US-DE").',
      ),
  }),
  generate: (args) => {
    const jurisdictionClause = args.jurisdiction
      ? ` The entity is based in or registered in ${args.jurisdiction}; pass that as the jurisdiction filter when resolving.`
      : '';
    return [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Run a counterparty due-diligence pass on "${args.name}".${jurisdictionClause}\n\nFollow this workflow with the sanctions-screening tools, then summarize:\n\n1. Call sanctions_list_sources first: a list with no records was not loaded, so report it as not screened. Then screen the name with sanctions_screen_name (matchMode "strict", which also looks for approximate matches on lists where it finds nothing), across every loaded list: leave sources unset, and do not exclude unknown entity types. Read every page of results before calling them complete. ofacRemovals holds entries OFAC has removed from its lists: report them apart from hits, never as current entries and never as a clearance. If you hold identifiers, look them up with sanctions_screen_identifier, up to 500 in one call as values.\n\n2. Resolve "${args.name}" to a GLEIF LEI with sanctions_resolve_entity. Confirm identity using jurisdiction, addresses, and registry details from sanctions_get_entity; rank alone does not identify the counterparty. If unresolved, report the uncertainty rather than choosing silently. A retired, merged, or duplicate LEI may name successors in sanctions_get_entity: a successor is the entity to vet, by its LEI or, when it has none, its name, while a record with entityStatusLoaded false says nothing about whether it has one.\n\n3. For a confirmed LEI, call sanctions_trace_ownership with direction "both" and screenNodes true. For a group whose funds hide its subsidiaries, such as a bank's or an insurer's, set includeFundLinks to false; leave it true when the counterparty is itself a fund or a fund manager. While hasMore is true, call it again with nextCursor as cursor and every other input unchanged, then put the nodes, edges, and boundaries of all pages together: an edge can name a node from another page. Next, start a new trace from each entry in boundaries, with its lei, direction, depth, and any includeFundLinks, and screenNodes true. Branches can overlap, so skip a lei and direction already traced, and count a repeated edge once. A new trace counts depth and role from its own root, so keep each entity's place in the first trace. On invalid_cursor or stale_cursor, start that trace again without a cursor. Each page reads the data loaded at that moment, so entity details and screening results can change between pages. Reaching the last page never proves that you have the whole ownership picture.\n\n4. The trace follows GLEIF's links up and down, never to siblings or a child's other parents. It returns accounting-consolidation parents and subsidiaries, and also fund managers, umbrella funds, master funds, and the head offices of international branches: relationshipType on each edge says which. Call an entity linked only as a fund manager a manager, not a parent company, and vet a branch through its head office, which is the same legal entity. No link shows who owns a company or gives a percentage. Each returned node is screened by its legal name and every other and transliterated name (strict, never fuzzy) and looked up by its LEI and registration number. A hit's matchedOn names which inputs produced it; one with matchedIdentifiers and no matchedName came from an identifier alone. A node in missingEntityLeis has no GLEIF record here, so only its LEI was looked up: report it as unresolved. parentStatus covers accounting consolidation alone. Where it is a reporting exception (e.g. NATURAL_PERSONS or NON_CONSOLIDATING), report every reason; it does not name a parent to screen. A parentStatus of unknown means that reporting exceptions are not loaded. A screeningStatus of not_ready means that nothing was screened, never that nothing was found.\n\n5. A node with sanctionsScreen.hasMore true has more hits than the trace returned. To see them all, screen its legal name and every name in screenedInputs with sanctions_screen_name, reading every page, and look up its LEI and registration number with sanctions_screen_identifier. A registration number is unique only within its own registry, so check a hit's country. Count each designation once, by source and sourceEntryId; a party on both OFAC lists is already one hit. sanctions_screen_name can also return approximate matches, which the trace never looks for, so a hit it adds was not necessarily cut off. The other way round, a listing without the legal form that the trace counted as strong is approximate there, and can need matchMode "fuzzy" to show.\n\n6. For every potential match, call sanctions_get_designation for full aliases, identifiers, features, programs, dates, restrictions, notices, and provenance URLs. Verify CSL candidates against official agency lists and Federal Register publications. An entity type of unknown stays unknown, and a published end_date or standard_order flag supports no legal conclusion of its own.\n\nThen write a summary that names every list in the hit's sources (an OFAC party on both files is one hit, not two), what that list restricts, the program, and what produced it from matchedOn, for a name match its match type, and its score when approximate (an identifier match has neither); quote the exact matched name or identifier. Not every list is a sanctions list: eu_833, dhs_uflpa, dod_1260h, fincen_sm, and mdb_debarred restrict trade, imports, procurement, transactions, or bank-financed contracts, so never call a party found only there sanctioned. Group hits by the flagged entity, say by which type of link the trace reached it (from relationshipType), and keep what is still open: unresolved identity, missing records, reporting exceptions, branches not traced, fund links left out, and hits not read.\n\nCritically: present every result as a POTENTIAL MATCH TO VERIFY, never a determination. State that this is a screening aid, not sanctions-compliance certification; an absence of matches is NOT a clearance. Report the last harvest and the document date that sanctions_list_sources gives for each list screened, and any refresh that is running or failed; a document date is the publisher stamp on the file, not proof of when the list last changed. This product uses the International Trade Administration’s Data API but is not endorsed or certified by the International Trade Administration.`,
        },
      },
    ];
  },
});
