/**
 * @fileoverview `sanctions_list_designations` — browse the entries of the loaded
 * lists by source list, published program or measure,
 * published identifier category, and/or designation date without needing a name
 * or identifier value. Deterministic paged output with shared OFAC
 * SDN/Consolidated copies collapsed into one row. Still decision support, NOT a
 * compliance determination.
 * @module mcp-server/tools/definitions/list-designations.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampPageLimit, pageLimitSchema } from '@/mcp-server/normalize-inputs.js';
import {
  isCalendarDate,
  type ListDesignationsOptions,
} from '@/services/screening/designation-listing.js';
import { IDENTIFIER_TYPES } from '@/services/screening/identifier-matching.js';
import { getScreeningService } from '@/services/screening/screening-service.js';
import {
  earlierParserNotices,
  harvestNotices,
  regulationNotices,
} from '@/services/screening/source-harvest.js';
import { SOURCE_CODES, SOURCE_LABELS } from '@/services/screening/types.js';
import { listingNotices } from './_listing-notices.js';
import {
  AddressSchema,
  alsoListedText,
  ENTRY_ID_TEXT,
  formatAddress,
  HARVEST_NOTICE_TEXT,
  HitSourcesSchema,
  IdentifierSchema,
  identifierValueText,
  LISTS_NOT_LOADED_RECOVERY,
  LISTS_TEXT,
  PROGRAM_TEXT,
  renderNotice,
  SCREENING_CAVEAT,
} from './_shared.js';

const SOURCE_ENUM = z.enum(SOURCE_CODES);
const PAGE_LIMIT = 100;

const DesignationRowSchema = z
  .object({
    source: SOURCE_ENUM.describe(
      "The list whose record this row's fields come from. For a party on both OFAC lists, ofac_sdn unless only the Consolidated record matched the filters; sources names both.",
    ),
    sourceLabel: z.string().describe('Human-readable name of the source list.'),
    sourceEntryId: z
      .string()
      .describe(
        `The list's own entry ID — pass to sanctions_get_designation for the full record. ${ENTRY_ID_TEXT}`,
      ),
    sources: HitSourcesSchema,
    referenceNumber: z
      .string()
      .optional()
      .describe(
        "The list's published reference number (UN, EU, UK OFSI Group ID); absent when the list publishes none for the entry.",
      ),
    unReferenceNumber: z
      .string()
      .optional()
      .describe(
        'The UN reference number this UK or EU designation implements, as the list publishes it; absent when unpublished. Never corrected — a link to check against the un record, not proof of identity.',
      ),
    entityType: z
      .enum(['person', 'organization', 'vessel', 'aircraft', 'unknown'])
      .describe('Entity classification as published by the source.'),
    primaryName: z.string().describe('Primary published name of the designated entity.'),
    program: z.string().optional().describe(PROGRAM_TEXT),
    designationDate: z
      .string()
      .optional()
      .describe(
        "Designation date in YYYY-MM-DD when known to day precision, or published date text otherwise; absent when unpublished. For grouped OFAC parties, this is the source record's date; sanctions_get_designation under the other list returns that record's date.",
      ),
    matchingIdentifierCount: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'How many identifiers in the requested identifierType category the entry publishes, on every list in sources and each counted once. Present only when identifierType was supplied.',
      ),
    matchingIdentifiers: z
      .array(IdentifierSchema)
      .optional()
      .describe(
        'All of those identifiers, as published: as many as matchingIdentifierCount says. A number the list marks fraudulent, expired, or revoked is among them: read validity, dates, and note. Present only when includeIdentifiers was true.',
      ),
    matchingAddresses: z
      .array(AddressSchema)
      .optional()
      .describe(
        'Published addresses of the entry that matched the address filter, from every list in sources and each once (ofac_sdn first). Present only when address was supplied.',
      ),
  })
  .describe(
    'One matching designation summary — pass source and sourceEntryId to sanctions_get_designation for the full record.',
  );

export const listDesignationsTool = tool('sanctions_list_designations', {
  title: 'sanctions-screening-mcp-server: list designations',
  description: `Browse the loaded lists (${LISTS_TEXT}) by list, program, address, identifier category, or designation date, when there is no name or number to search. program matches one whole published program, never part of one; when none matches, the notice lists the published ones to choose from. address matches entries whose published address holds every query word in any order (pass a building name, or a street number and name, rather than a full address); the notice counts entries left out for having no published address, and an address match never establishes identity nor does an empty result clear an address. A date window covers designation dates, which are not the day a list published the entry, and the notice counts entries left out for having no date. Rows are summaries: open one with sanctions_get_designation, or set identifierType and includeIdentifiers for the numbers themselves, such as every listed wallet address or IMO number. They come in list and entry ID order, or newest designation first when a date is set, and are paged: pass nextOffset as offset while hasMore is true. Check sanctions_list_sources for coverage before reading an empty result; a list with no records is not searched. This is a screening aid, not a compliance determination: an empty result never means cleared.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  inputAliases: { source: 'sources' },
  input: z.object({
    sources: z
      .array(SOURCE_ENUM)
      .optional()
      .describe('Restrict to specific source lists. Omit to list across all loaded lists.'),
    program: z
      .string()
      .optional()
      .describe(
        'Filter by program: one whole program, regime, or measure as a list publishes it, such as DPRK3 (OFAC), UKR (EU), Russia (Canada), or Annex XIV: transaction ban (eu_833). Part of a program never matches, but letter case, accents, spacing, and punctuation do not matter. A row can join several programs, with ", " on OFAC and "; " on the BIS, State Department, and UFLPA lists: pass one of them. When nothing matches, notice names the published programs that contain the text, or all of them; when one matches, it names the longer programs left out (Russia is one on ca, RUSSIA-EO14024 on ofac_sdn). bis_el, bis_dpl, bis_uvl, bis_meu, and state_dtc publish no program. An empty string means no filter; whitespace alone is an error.',
      ),
    address: z
      .string()
      .optional()
      .describe(
        'Filter by published address: matches entries with at least one published address (including country when published) holding every folded word of the query in any order, treating Road/Rd, Street/St, Avenue/Ave, Building/Bldg, Room/Rm, Centre/Center/Ctr, and Boulevard/Blvd as equivalent. Pass a building name, or a street number and name, rather than a full address — words written split or joined differently (such as Wan Chai and Wanchai, or Fa Yuen and Fayuen) still miss, and St also matches St. in place names (such as St. Petersburg). Matching rows include matchingAddresses. Notice counts entries left out for having no published address (state_dtc, state_acn, ca, ca_terror, dhs_uflpa, dod_1260h, fincen_sm, and mdb_debarred publish none). An address match never establishes identity, and an empty result never clears an address. An empty string means no filter; whitespace alone is an error.',
      ),
    identifierType: z
      .enum(IDENTIFIER_TYPES)
      .optional()
      .describe(
        'Require at least one published identifier in this category (imo, swift_bic, digital_currency_address, passport, national_id). national_id covers personal identity numbers under their local names (Cedula No., C.U.R.P., D.N.I., SSN); a number the list labels as a tax, electoral, residence, or refugee number is in none of these categories. Omit for no identifier filter.',
      ),
    includeIdentifiers: z
      .boolean()
      .default(false)
      .describe(
        'Return the identifiers of the identifierType category with each entry, in matchingIdentifiers, not only their count. Needs identifierType. An entry carries all of its own, and one can hold over 100 wallet addresses, so a lower limit gives smaller pages. Values are as published: an IMO number can carry its IMO prefix, and a number can be one the list marks fraudulent.',
      ),
    designatedFrom: z
      .string()
      .optional()
      .describe(
        'Earliest designation date to list, YYYY-MM-DD, that day included. Works with or without designatedTo. This is the date a list gives the designation, not the day it published the entry, which can be later. An entry with no calendar date never matches, and notice counts those for each list (bis_uvl, state_dtc, and ca_terror publish no dates, and eu_833 dates only its Annex IV). An empty string means no bound.',
      ),
    designatedTo: z
      .string()
      .optional()
      .describe(
        'Latest designation date to list, YYYY-MM-DD, that day included. Works with or without designatedFrom, on the same date. An empty string means no bound.',
      ),
    limit: pageLimitSchema(PAGE_LIMIT, 50, 'Maximum number of designations to return in one page.'),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'How many designations to skip. Pass nextOffset from the page before while hasMore is true. An offset past the end returns an empty page, not an error.',
      ),
  }),
  output: z.object({
    designations: z
      .array(DesignationRowSchema)
      .describe(
        'Matching designations for this page (an OFAC party on both OFAC lists collapsed into one row), ordered by source list then entry ID. With designatedFrom or designatedTo set, newest designationDate first, and entries of one date by source list then entry ID.',
      ),
    caveat: z
      .string()
      .describe(
        'Decision-support caveat — this is a screening aid, not a compliance determination.',
      ),
  }),
  enrichment: {
    totalCount: z.number().describe('Number of designations returned in this page.'),
    totalAvailable: z
      .number()
      .describe(
        'Total matching designations across all pages before limit and offset were applied. An OFAC party published on both OFAC lists counts once.',
      ),
    hasMore: z
      .boolean()
      .describe(
        'True when matching designations exist beyond this page — re-call with nextOffset.',
      ),
    nextOffset: z
      .number()
      .optional()
      .describe('The offset to request next. Present only when hasMore is true.'),
    notice: z
      .string()
      .optional()
      .describe(
        `Says what to do when no designation matched (never a clearance), when offset is past the end, or when limit was lowered to the maximum. For a program that matched nothing, it says whether the selected lists publish it and names published programs by list, each with how many stored entries carry it, other filters aside. With address set, it counts on every page the entries each list left out for having no published address. With a date bound set, it counts on every page the entries each list left out for having no calendar date. ${HARVEST_NOTICE_TEXT} On a page that shows identifiers, a list last harvested by an earlier version of this server is named with the fields they may be missing.`,
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'program_not_searchable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The program filter is whitespace-only.',
      recovery:
        'Pass a program name (for example "DPRK3"), or omit program or leave it an empty string to list without a program filter.',
    },
    {
      reason: 'address_not_searchable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The address filter is whitespace-only.',
      recovery:
        'Pass a building name or street number and name (for example "One Capital Place" or "18 Luard Road"), or omit address or leave it an empty string to list without an address filter.',
    },
    {
      reason: 'invalid_date_filter',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'designatedFrom or designatedTo is not a real calendar date in YYYY-MM-DD form (whitespace alone included), or designatedFrom is after designatedTo.',
      recovery:
        'Pass whole calendar dates as YYYY-MM-DD, designatedFrom no later than designatedTo, or omit a bound or leave it an empty string to list without it.',
    },
    {
      reason: 'identifier_type_required',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'includeIdentifiers is true and identifierType is left out or empty.',
      recovery:
        'Set identifierType to the category to return (imo, swift_bic, digital_currency_address, passport, or national_id), or leave includeIdentifiers out.',
    },
    {
      reason: 'mirror_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The sanctions mirror has never completed an initial sync.',
      retryable: true,
      recovery: LISTS_NOT_LOADED_RECOVERY,
    },
  ],

  async handler(input, ctx) {
    // A form-based client sends "" for a field left blank, so "" is no filter.
    const program = input.program ? input.program.trim() : undefined;
    if (program === '') {
      throw ctx.fail('program_not_searchable', 'Program filter cannot be whitespace-only.');
    }
    const address = input.address ? input.address.trim() : undefined;
    if (address === '') {
      throw ctx.fail('address_not_searchable', 'Address filter cannot be whitespace-only.');
    }
    const readDate = (field: 'designatedFrom' | 'designatedTo'): string | undefined => {
      const value = input[field];
      if (!value) return;
      const date = value.trim();
      if (isCalendarDate(date)) return date;
      throw ctx.fail(
        'invalid_date_filter',
        `${field} "${value}" is not a calendar date in YYYY-MM-DD form.`,
      );
    };
    const from = readDate('designatedFrom');
    const to = readDate('designatedTo');
    if (from && to && from > to) {
      throw ctx.fail(
        'invalid_date_filter',
        `designatedFrom ${from} is after designatedTo ${to}, so no date is in the window.`,
      );
    }
    if (input.includeIdentifiers && input.identifierType === undefined) {
      throw ctx.fail(
        'identifier_type_required',
        'includeIdentifiers returns the identifiers of one category, and none is set.',
      );
    }

    const svc = getScreeningService();
    if (!(await svc.sanctionsReady())) {
      throw ctx.fail('mirror_not_ready', 'The local sanctions mirror is not yet populated.');
    }

    const notices: string[] = [];
    const limit = clampPageLimit(
      input.limit,
      PAGE_LIMIT,
      'sanctions_list_designations',
      ctx,
      notices,
    );
    const sources = input.sources && input.sources.length > 0 ? input.sources : [...SOURCE_CODES];
    const harvestStates = await svc.harvestStates(sources);
    const query: ListDesignationsOptions = {
      sources,
      ...(program !== undefined ? { program } : {}),
      ...(address !== undefined ? { address } : {}),
      ...(input.identifierType !== undefined ? { identifierType: input.identifierType } : {}),
      ...(from || to ? { designated: { ...(from && { from }), ...(to && { to }) } } : {}),
      includeIdentifiers: input.includeIdentifiers,
      limit,
      offset: input.offset,
    };
    const result = await svc.listDesignations(query);

    const hasMore = input.offset + result.designations.length < result.totalAvailable;
    ctx.enrich({
      totalAvailable: result.totalAvailable,
      hasMore,
      ...(hasMore ? { nextOffset: input.offset + result.designations.length } : {}),
    });
    ctx.enrich.total(result.designations.length);

    const showsIdentifiers = input.includeIdentifiers && result.designations.length > 0;
    notices.push(
      ...listingNotices(query, result),
      ...harvestNotices(harvestStates),
      ...regulationNotices(harvestStates, input.offset === 0),
      ...(showsIdentifiers ? earlierParserNotices(harvestStates, 'identifiers') : []),
    );
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      designations: result.designations.map((d) => ({
        source: d.source,
        sourceLabel: SOURCE_LABELS[d.source],
        sourceEntryId: d.sourceEntryId,
        sources: d.sources,
        ...(d.referenceNumber ? { referenceNumber: d.referenceNumber } : {}),
        ...(d.unReferenceNumber ? { unReferenceNumber: d.unReferenceNumber } : {}),
        entityType: d.entityType,
        primaryName: d.primaryName,
        ...(d.program ? { program: d.program } : {}),
        ...(d.designationDate ? { designationDate: d.designationDate } : {}),
        ...(d.matchingIdentifierCount !== undefined
          ? { matchingIdentifierCount: d.matchingIdentifierCount }
          : {}),
        ...(d.matchingIdentifiers ? { matchingIdentifiers: d.matchingIdentifiers } : {}),
        ...(d.matchingAddresses ? { matchingAddresses: d.matchingAddresses } : {}),
      })),
      caveat: SCREENING_CAVEAT,
    };
  },

  // Every string a list publishes passes through escapeMarkdownInline here, never in
  // the handler, so content[] reads back what structuredContent carries as
  // published. Source codes stay code spans.
  format: (result) => {
    const esc = escapeMarkdownInline;
    const lines: string[] = [];
    if (result.designations.length === 0) {
      lines.push('**No designations matched.**');
    } else {
      lines.push(
        `**${result.designations.length} designation(s)** — candidates to verify, not determinations:\n`,
      );
      for (const d of result.designations) {
        const also = alsoListedText(d.source, d.sources);
        lines.push(`### ${esc(d.primaryName)}`);
        lines.push(
          `**List:** ${d.sourceLabel} (\`${d.source}\`)${also ? ` | **Also listed on:** ${also}` : ''} | **Entry ID:** ${esc(d.sourceEntryId)}${d.referenceNumber ? ` | **Reference:** ${esc(d.referenceNumber)}` : ''}${d.unReferenceNumber ? ` | **UN reference:** ${esc(d.unReferenceNumber)}` : ''} | **Type:** ${d.entityType}`,
        );
        if (d.program) lines.push(`**Program:** ${esc(d.program)}`);
        if (d.designationDate) {
          lines.push(
            `**Designated:** ${esc(d.designationDate)}${also ? ` (the \`${d.source}\` record)` : ''}`,
          );
        }
        if (d.matchingIdentifierCount !== undefined) {
          lines.push(`**Matching identifiers:** ${d.matchingIdentifierCount}`);
        }
        for (const i of d.matchingIdentifiers ?? []) {
          lines.push(`- **${esc(i.type)}:** ${esc(identifierValueText(i))}`);
        }
        if (d.matchingAddresses && d.matchingAddresses.length > 0) {
          if (d.matchingIdentifiers && d.matchingIdentifiers.length > 0) lines.push('');
          lines.push('**Matching addresses:**');
          for (const a of d.matchingAddresses) {
            lines.push(`- ${formatAddress(a)}`);
          }
        }
        lines.push('');
      }
    }
    lines.push(`> ${result.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
