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
import { isOfacSource, SOURCE_CODES, SOURCE_LABELS } from '@/services/screening/types.js';
import {
  alsoListedText,
  ENTRY_ID_TEXT,
  HARVEST_AND_PARSER_NOTICE_TEXT,
  HitSourcesSchema,
  identifierValueText,
  LISTS_NOT_LOADED_RECOVERY,
  LISTS_TEXT,
  PROGRAM_TEXT,
  REMOVAL_GROUP_TEXT,
  REMOVAL_NOTICE_TEXT,
  RemovedEntrySchema,
  removalLines,
  removalNotices,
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
      "The list whose record this hit's fields come from. For a party on both OFAC lists, ofac_sdn unless the Consolidated record matched alone; sources names both.",
    ),
    sourceLabel: z.string().describe('Human-readable name of the source list.'),
    sourceEntryId: z
      .string()
      .describe(
        `The list's own entry ID — pass to sanctions_get_designation for the full record. ${ENTRY_ID_TEXT}`,
      ),
    sources: HitSourcesSchema,
    primaryName: z.string().describe('Primary published name of the designated entity.'),
    entityType: z
      .enum(['person', 'organization', 'vessel', 'aircraft', 'unknown'])
      .describe('Entity classification as published by the source.'),
    program: z.string().optional().describe(PROGRAM_TEXT),
    matchedIdentifiers: z
      .array(MatchedIdentifierSchema)
      .describe(
        'Every identifier this designation publishes that matched, as published — several when the list prints one number more than one way. A number the list marks fraudulent, expired, or revoked matches like any other, since the designated party may present it: read validity.',
      ),
  })
  .describe('One designation that publishes a matching identifier — a candidate to verify.');

const RemovedIdentifierSchema = RemovedEntrySchema.extend({
  matchedIdentifiers: z
    .array(MatchedIdentifierSchema)
    .describe('Every identifier of the removed entry that matched, as OFAC published it.'),
}).describe('One removed entry that published a matching identifier.');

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
  description: `Look up a number or code (an IMO number, SWIFT/BIC code, wallet address, passport, national ID, tax or registration number, or any other identifier a list publishes) against every loaded list: ${LISTS_TEXT}. The match is exact, with no partial matches and no score. Spaces, dashes, letter case, and . / , : # ( ) + are ignored, except that a wallet address keeps its case where its format is case-sensitive. A label beside the number is set aside, whether you or the list wrote it (INN: 7831000122), an IMO number matches with or without its prefix, and a SWIFT/BIC branch code matches its bank. Returns every designation that publishes the identifier; open one with sanctions_get_designation. Entries that OFAC has removed from its lists and that published it come back in ofacRemovals, apart from the hits; a removal is not a clearance. A number is unique only within its own registry, so compare the label and country before treating a hit as the same party. An identifier that a list prints only in remarks, or in one field with other numbers, is not found, so screen the name too. Check sanctions_list_sources for coverage. This is a screening aid, not a compliance determination: a hit is a candidate to verify against the official source, and an empty result never means cleared.`,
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
        'Restrict to one identifier category, or "any" (default) to search all published identifiers, including MMSI, call signs, tax and registration numbers. national_id covers personal identity numbers under their local names (Cedula No., C.U.R.P., D.N.I., SSN); a number the list labels as a tax, electoral, residence, or refugee number is searched by "any" alone. imo also covers a value published as IMO and seven digits under a label of no other category, so it can be an IMO company number.',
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
        'Designations that publish a matching identifier, one per designation (an OFAC party on both OFAC lists counts once), ordered by source list then entry ID. All of them come at once: even the most widely shared identifiers belong to about a dozen designations.',
      ),
    ofacRemovals: z
      .array(RemovedIdentifierSchema)
      .optional()
      .describe(
        `Entries that OFAC has removed from its lists and that published this identifier. ${REMOVAL_GROUP_TEXT} The latest removal first, and all of them at once. Absent when none matched, when no OFAC list was searched, and when these records are not loaded, which notice says.`,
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
        `Guidance when no designation matched — what to try next, and what an empty result does NOT mean. ${HARVEST_AND_PARSER_NOTICE_TEXT} ${REMOVAL_NOTICE_TEXT}`,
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
      recovery: LISTS_NOT_LOADED_RECOVERY,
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
    const removalCoverage = sources.some(isOfacSource) ? await svc.removalCoverage() : undefined;
    const lookup = { value: input.value, type: input.type, sources };
    const hits = await svc.screenIdentifier(lookup);
    const removals =
      removalCoverage?.status === 'loaded' ? await svc.screenRemovedIdentifier(lookup) : undefined;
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
      ...(removalCoverage
        ? removalNotices(removalCoverage, 'identifier', {
            matched: hits.length > 0,
            removals: removals?.length,
          })
        : []),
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
      ...(removals?.length ? { ofacRemovals: removals } : {}),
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
    if (result.ofacRemovals) {
      // The heading of an empty result has no blank line after it, which a paragraph needs.
      if (result.hits.length === 0) lines.push('');
      lines.push(
        ...removalLines(result.ofacRemovals, ({ matchedIdentifiers }) => ({
          evidence: `**Matched identifiers:** ${escapeMarkdownInline(matchedIdentifiers.map((i) => `${i.type}: ${identifierValueText(i)}`).join('; '))}`,
        })),
      );
    }
    lines.push(`> ${result.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
