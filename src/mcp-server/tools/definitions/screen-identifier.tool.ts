/**
 * @fileoverview `sanctions_screen_identifier` — the identifier-first entry point.
 * Maritime, payment, and crypto screening start from an IMO number, a SWIFT/BIC
 * code, a wallet address, or a document number rather than a name; this looks
 * one up exactly, after normalization, against every loaded list's published
 * identifiers. No score: two identifiers are equal or they are not. Still
 * decision support, NOT a compliance determination — a hit is a candidate to
 * verify, and an empty result is never a clearance.
 * @module mcp-server/tools/definitions/screen-identifier.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  type IdentifierCategory,
  identifierProbes,
} from '@/services/screening/identifier-matching.js';
import { labelledNumber } from '@/services/screening/labelled-number.js';
import { getScreeningService } from '@/services/screening/screening-service.js';
import { earlierParserNotices, harvestNotices } from '@/services/screening/source-harvest.js';
import { SOURCE_CODES, SOURCE_LABELS } from '@/services/screening/types.js';
import {
  alsoListedText,
  CSL_ENTRY_ID_TEXT,
  HARVEST_AND_PARSER_NOTICE_TEXT,
  HitSourcesSchema,
  identifierValueText,
  renderNotice,
  SCREENING_CAVEAT,
  ValiditySchema,
} from './_shared.js';

const SOURCE_ENUM = z.enum(SOURCE_CODES);

const MatchedIdentifierSchema = z
  .object({
    type: z
      .string()
      .describe(
        'Identifier label as the list publishes it (e.g. Vessel Registration Identification, IMO Number, SWIFT BIC, Digital Currency Address - ETH, Passport).',
      ),
    value: z.string().describe('Identifier value exactly as published, letter case included.'),
    country: z.string().optional().describe('Issuing country/authority, when published.'),
    validity: ValiditySchema,
  })
  .describe('One published identifier that matched the lookup.');

const HitSchema = z
  .object({
    source: SOURCE_ENUM.describe(
      "The watchlist whose record this hit's fields come from — its provenance. For an OFAC party both OFAC lists publish, ofac_sdn unless the Consolidated record matched alone; sources names every list.",
    ),
    sourceLabel: z.string().describe('Human-readable name of the source list.'),
    sourceEntryId: z
      .string()
      .describe(
        `The list's own entry ID — pass to sanctions_get_designation for the full record. ${CSL_ENTRY_ID_TEXT}`,
      ),
    sources: HitSourcesSchema,
    primaryName: z.string().describe('Primary published name of the designated entity.'),
    entityType: z
      .enum(['person', 'organization', 'vessel', 'aircraft', 'unknown'])
      .describe('Entity classification as published by the source.'),
    program: z
      .string()
      .optional()
      .describe('Sanctioning program / regime, when published by the source.'),
    matchedIdentifiers: z
      .array(MatchedIdentifierSchema)
      .describe(
        'Every identifier this designation publishes that matched, as published — several when the list prints one number more than one way. A number the list marks fraudulent, expired, or revoked matches like any other, since the designated party may present it: read validity.',
      ),
  })
  .describe('One designation that publishes a matching identifier — a candidate to verify.');

/**
 * What an empty result owes a caller about the words in the value: a label that
 * names a category the requested type leaves out, or words beside the identifier
 * that were not read as a label, so the lookup compared them with it.
 */
function labelHint(value: string, type: IdentifierCategory | 'any'): string {
  const labelled = labelledNumber(value);
  if (labelled) {
    const { category } = labelled;
    return category && type !== 'any' && category !== type
      ? `The label in the value names the ${category} category, which type "${type}" leaves out. `
      : '';
  }
  return /\p{L}/u.test(value) && /\S[\s:]+\S/u.test(value)
    ? 'If the value holds a label or other words beside the identifier, pass the identifier without them. '
    : '';
}

export const screenIdentifierTool = tool('sanctions_screen_identifier', {
  title: 'sanctions-screening-mcp-server: screen identifier',
  description:
    'Look up an identifier — a vessel or company IMO number, a SWIFT/BIC code, a digital-currency wallet address, a passport or national ID number, or any other identifier a list publishes — against loaded sanctions and export-control watchlists — OFAC SDN + Consolidated, EU, UK, UN, and the six BIS/State CSL lists. Check sanctions_list_sources for coverage. Exact match after normalization, with no fuzzy or partial matching and no score: spacing, letter case, dashes, and the characters . / , : # ( ) + are ignored, one label or remark beside a number is set aside whether you or the list wrote it (INN: 7831000122, Passport No. 96/184442, 7706061801 (INN)), an IMO number matches with or without its IMO prefix, a SWIFT/BIC code compares on its first eight characters so a branch code matches its institution, and a wallet address folds case only where its encoding is case-insensitive (hex, bech32, cashaddr — never base58). Returns every designation that publishes a matching identifier, one per designation — an OFAC party both OFAC lists publish under one entry ID is one hit, its sources naming both lists — with the identifiers that matched as published; sanctions_get_designation pulls the full record. This is a screening AID for a human/compliance review, NOT a compliance determination: a hit means "review this candidate against the official source," and an empty result never means "cleared" — an identifier a list prints only in free-text remarks, or bundled with other numbers in one field, does not match.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  inputAliases: { identifier: 'value', query: 'value', source: 'sources' },
  input: z.object({
    value: z
      .string()
      .min(1)
      .describe(
        'The identifier to look up, as you hold it (e.g. "IMO 7406784", "DCBKKPPY", a wallet address, a passport number). One identifier per call. A label beside it is recognized in the common forms (a colon, "No.", a known abbreviation such as INN or BIC), and one that names IMO or SWIFT/BIC limits type "any" to that category for the number; leave out any other text. Must contain at least one character other than whitespace, dashes, and . / , : # ( ) +',
      ),
    type: z
      .enum(['any', 'imo', 'swift_bic', 'digital_currency_address', 'passport', 'national_id'])
      .default('any')
      .describe(
        'Restrict to one identifier category, or "any" (default) to search all published identifiers, including MMSI, call signs, tax and registration numbers. national_id covers personal identity numbers under their local names (Cedula No., C.U.R.P., D.N.I., SSN); a number the list labels as a tax, electoral, residence, or refugee number is searched by "any" alone. Published label categories take precedence. An otherwise unclassified label with an IMO prefix and exactly seven digits is indexed as imo, including company numbers.',
      ),
    sources: z
      .array(SOURCE_ENUM)
      .optional()
      .describe('Restrict to specific source lists. Omit to search all loaded lists.'),
  }),
  output: z.object({
    hits: z
      .array(HitSchema)
      .describe(
        'Designations that publish a matching identifier, one per designation (an OFAC party on both OFAC lists once), ordered by source list then entry ID. Not paged — the most widely shared published identifiers map to about a dozen designations.',
      ),
    caveat: z
      .string()
      .describe(
        'Decision-support caveat — this is a screening aid, not a compliance determination.',
      ),
  }),
  enrichment: {
    totalCount: z.number().describe('Number of designations returned.'),
    notice: z
      .string()
      .optional()
      .describe(
        `Guidance when no designation matched — what to try next, and what an empty result does NOT mean. ${HARVEST_AND_PARSER_NOTICE_TEXT}`,
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'identifier_not_searchable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The value is left with nothing to compare once whitespace, dashes, and the characters . / , : # ( ) + are removed (or, for type imo, a bare IMO label).',
      recovery:
        'Pass the identifier itself — letters or digits, not only spaces, dashes, and separators such as . / : #',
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
    if (identifierProbes(input.value, input.type).length === 0) {
      throw ctx.fail(
        'identifier_not_searchable',
        `"${input.value}" has nothing left to compare once whitespace and separators are removed${input.type === 'any' ? '' : ` (type: ${input.type})`}.`,
      );
    }
    const svc = getScreeningService();
    if (!(await svc.sanctionsReady())) {
      throw ctx.fail('mirror_not_ready', 'The local sanctions mirror is not yet populated.');
    }

    const sources = input.sources && input.sources.length > 0 ? input.sources : [...SOURCE_CODES];
    const harvestStates = await svc.harvestStates(sources);
    const hits = await svc.screenIdentifier({ value: input.value, type: input.type, sources });
    ctx.enrich.total(hits.length);
    const notices: string[] = [];
    if (hits.length === 0) {
      notices.push(
        `No stored designation on the selected lists publishes an identifier matching "${input.value}" (type: ${input.type}). ` +
          'This is NOT a clearance — a list may print the identifier only in free-text remarks, bundle it with other numbers in one field, or file it under another label' +
          `${input.type === 'any' ? '' : ' (retry with type "any")'}. ` +
          labelHint(input.value, input.type) +
          "Screen the holder's name with sanctions_screen_name, or verify directly against the official source.",
      );
    }
    notices.push(
      ...harvestNotices(harvestStates),
      ...earlierParserNotices(harvestStates, 'identifiers'),
    );
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      hits: hits.map((h) => ({
        source: h.source,
        sourceLabel: SOURCE_LABELS[h.source],
        sourceEntryId: h.sourceEntryId,
        sources: h.sources,
        primaryName: h.primaryName,
        entityType: h.entityType,
        ...(h.program ? { program: h.program } : {}),
        matchedIdentifiers: h.matchedIdentifiers,
      })),
      caveat: SCREENING_CAVEAT,
    };
  },

  // Every string a list publishes passes through escapeMarkdownInline here, never in
  // the handler, so content[] reads back what structuredContent carries as
  // published. Source codes stay code spans.
  format: (result) => {
    const lines: string[] = [];
    if (result.hits.length === 0) {
      lines.push('**No stored designation publishes a matching identifier.**');
    } else {
      lines.push(
        `**${result.hits.length} designation(s) publish a matching identifier** — candidates to verify, not determinations:\n`,
      );
      for (const h of result.hits) {
        const also = alsoListedText(h.source, h.sources);
        lines.push(`### ${escapeMarkdownInline(h.primaryName)}`);
        lines.push(
          `**List:** ${h.sourceLabel} (\`${h.source}\`)${also ? ` | **Also listed on:** ${also}` : ''} | **Entry ID:** ${escapeMarkdownInline(h.sourceEntryId)} | **Type:** ${h.entityType}`,
        );
        if (h.program) lines.push(`**Program:** ${escapeMarkdownInline(h.program)}`);
        lines.push('**Matched identifiers:**');
        for (const i of h.matchedIdentifiers) {
          lines.push(
            `- **${escapeMarkdownInline(i.type)}:** ${escapeMarkdownInline(identifierValueText(i))}`,
          );
        }
        lines.push('');
      }
    }
    lines.push(`> ${result.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
