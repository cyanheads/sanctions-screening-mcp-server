/**
 * @fileoverview `sanctions_list_designations` — browse loaded sanctions and
 * export-control designations by source list, sanctioning program/regime,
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
import { harvestNotices } from '@/services/screening/source-harvest.js';
import { SOURCE_CODES, SOURCE_LABELS } from '@/services/screening/types.js';
import { listingNotices } from './_listing-notices.js';
import {
  alsoListedText,
  CSL_ENTRY_ID_TEXT,
  HARVEST_NOTICE_TEXT,
  HitSourcesSchema,
  renderNotice,
  SCREENING_CAVEAT,
} from './_shared.js';

const SOURCE_ENUM = z.enum(SOURCE_CODES);
const PAGE_LIMIT = 100;

const DesignationRowSchema = z
  .object({
    source: SOURCE_ENUM.describe(
      "The watchlist whose record this row's fields come from — its provenance. For an OFAC party both OFAC lists publish, ofac_sdn unless only ofac_consolidated matched the active filters; sources names every selected list.",
    ),
    sourceLabel: z.string().describe('Human-readable name of the source list.'),
    sourceEntryId: z
      .string()
      .describe(
        `The list's own entry ID — pass to sanctions_get_designation for the full record. ${CSL_ENTRY_ID_TEXT}`,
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
    program: z
      .string()
      .optional()
      .describe('Sanctioning program / regime, when published by the source.'),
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
        'Number of published identifiers in the requested identifierType category on the kept source record. Present only when identifierType was supplied.',
      ),
  })
  .describe(
    'One matching designation summary — pass source and sourceEntryId to sanctions_get_designation for the full record.',
  );

export const listDesignationsTool = tool('sanctions_list_designations', {
  title: 'sanctions-screening-mcp-server: list designations',
  description:
    'List designations from loaded sanctions and export-control watchlists — OFAC SDN + Consolidated, EU, UK, UN, and the six BIS/State CSL lists — by source list, sanctioning program or regime, published identifier category, and/or designation date without needing a name or identifier value. Check sanctions_list_sources for coverage before interpreting an empty result; zero-record CSL lists are not loaded. program matches one whole published program, never part of one, and a program no stored entry has comes back with the published ones to choose from; five CSL lists (bis_el, bis_dpl, bis_uvl, bis_meu, state_dtc) publish no program. identifierType requires at least one published identifier in that category and reports matchingIdentifierCount for the kept source record; pass source and sourceEntryId to sanctions_get_designation for full aliases, identifiers, and details. designatedFrom and designatedTo bound the designation date, which is not the day a list published the entry; the notice counts the entries left out because their list gives them no date. An OFAC party published on both OFAC lists under one entry ID collapses into one row with sources naming both lists and counts once in totalAvailable. Results are deterministically paged by source list then entry ID, or newest designation first when a date bound is set: totalAvailable and hasMore report records beyond this page, and nextOffset retrieves them. This is a screening AID for a human/compliance review, NOT a compliance determination: an empty result never means "cleared."',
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
        'Filter by sanctioning program or regime: one whole program as a list publishes it, such as DPRK3 (OFAC), UKR (EU), or The Russia (Sanctions) (EU Exit) Regulations 2019 (UK). Part of a program never matches. Letter case and accents are ignored, and any spacing or punctuation between words reads as one space. A row can join several programs, with ", " on OFAC and "; " on CSL lists: pass one of them. When no stored entry on the selected lists has the program, the notice names the published ones that contain the text, or every one if none does. Five CSL lists (bis_el, bis_dpl, bis_uvl, bis_meu, state_dtc) publish no program. An empty string is the same as omitting it; whitespace alone is an error.',
      ),
    identifierType: z
      .enum(IDENTIFIER_TYPES)
      .optional()
      .describe(
        'Require at least one published identifier in this category (imo, swift_bic, digital_currency_address, passport, national_id). national_id covers personal identity numbers under their local names (Cedula No., C.U.R.P., D.N.I., SSN); a number the list labels as a tax, electoral, residence, or refugee number is in none of these categories. Omit for no identifier filter.',
      ),
    designatedFrom: z
      .string()
      .optional()
      .describe(
        'Earliest designation date to list, YYYY-MM-DD, that day included; usable with or without designatedTo. It bounds the designation date a list gives an entry, not the day the list published the entry, which can be later. An entry with no date, or with date text that is not a calendar date, never matches: the notice counts those per list (bis_uvl and state_dtc publish no dates). An empty string is the same as omitting it.',
      ),
    designatedTo: z
      .string()
      .optional()
      .describe(
        'Latest designation date to list, YYYY-MM-DD, that day included; usable with or without designatedFrom, and bounding the same date. An empty string is the same as omitting it.',
      ),
    limit: pageLimitSchema(PAGE_LIMIT, 50, 'Maximum number of designations to return in one page.'),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based index of the first designation to return. Re-call with the returned nextOffset to page through every designation when hasMore is true; an offset past the end returns an empty page, not an error.',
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
        `Guidance when no designation matched (not a clearance), when offset sits past the end of the result set, or when limit was clamped. For a program filter that matched nothing, it says whether the selected lists publish the program and names published programs by list, each with the number of stored entries on that list that carry it whatever other filters are set. With a date bound set, on every page, it counts the entries each list left out because they have no calendar date. ${HARVEST_NOTICE_TEXT}`,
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
      reason: 'invalid_date_filter',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'designatedFrom or designatedTo is not a real calendar date in YYYY-MM-DD form (whitespace alone included), or designatedFrom is after designatedTo.',
      recovery:
        'Pass whole calendar dates as YYYY-MM-DD, designatedFrom no later than designatedTo, or omit a bound or leave it an empty string to list without it.',
    },
    {
      reason: 'mirror_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The sanctions mirror has never completed an initial sync.',
      retryable: true,
      recovery:
        'Run the mirror:init lifecycle script to load the sanctions lists, then retry; check sanctions_list_sources for readiness.',
    },
  ],

  async handler(input, ctx) {
    // A form-based client sends "" for a field left blank, so "" is no filter.
    const program = input.program ? input.program.trim() : undefined;
    if (program === '') {
      throw ctx.fail('program_not_searchable', 'Program filter cannot be whitespace-only.');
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
      ...(input.identifierType !== undefined ? { identifierType: input.identifierType } : {}),
      ...(from || to ? { designated: { ...(from && { from }), ...(to && { to }) } } : {}),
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

    notices.push(...listingNotices(query, result), ...harvestNotices(harvestStates));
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
        lines.push('');
      }
    }
    lines.push(`> ${result.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
