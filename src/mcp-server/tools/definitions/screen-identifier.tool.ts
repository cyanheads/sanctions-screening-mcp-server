/**
 * @fileoverview `sanctions_screen_identifier` — the identifier-first entry point.
 * Maritime, payment, and crypto screening start from an IMO number, a SWIFT/BIC
 * code, a wallet address, or a document number rather than a name; this looks
 * one up exactly, or a list of them at once, after normalization, against every
 * loaded list's published identifiers. No score: two identifiers are equal or they are not. Still
 * decision support, NOT a compliance determination — a hit is a candidate to
 * verify, and an empty result is never a clearance.
 * @module mcp-server/tools/definitions/screen-identifier.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  type IdentifierCategory,
  type IdentifierType,
  identifierProbes,
} from '@/services/screening/identifier-matching.js';
import { labelledNumber } from '@/services/screening/labelled-number.js';
import { getScreeningService } from '@/services/screening/screening-service.js';
import {
  earlierParserNotices,
  harvestNotices,
  regulationNotices,
} from '@/services/screening/source-harvest.js';
import { isOfacSource, SOURCE_CODES, SOURCE_LABELS } from '@/services/screening/types.js';
import {
  alsoListedText,
  ENTRY_ID_TEXT,
  HARVEST_AND_PARSER_NOTICE_TEXT,
  HitSourcesSchema,
  IdentifierSchema,
  identifierValueText,
  inWords,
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
} from './_shared.js';

const SOURCE_ENUM = z.enum(SOURCE_CODES);

/** The most identifiers one call looks up. The 500 that most entries share return about 600 KB. */
const MAX_VALUES = 500;

const MatchedIdentifierSchema = IdentifierSchema.describe(
  'One published identifier that matched the lookup.',
);

const MatchedValuesSchema = z
  .array(z.string())
  .optional()
  .describe(
    'Which of the values sent matched this entry, as you wrote them. Absent when value alone was sent.',
  );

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
    matchedValues: MatchedValuesSchema,
    matchedIdentifiers: z
      .array(MatchedIdentifierSchema)
      .describe(
        'Every identifier this designation publishes that matched, as published — several when the list prints one number more than one way, or when several values matched. A number the list marks fraudulent, expired, or revoked matches like any other, since the designated party may present it: read validity and note.',
      ),
  })
  .describe('One designation that publishes a matching identifier — a candidate to verify.');

const RemovedIdentifierSchema = RemovedEntrySchema.extend({
  matchedValues: MatchedValuesSchema,
  matchedIdentifiers: z
    .array(MatchedIdentifierSchema)
    .describe('Every identifier of the removed entry that matched, as OFAC published it.'),
}).describe('One removed entry that published a matching identifier.');

const or = new Intl.ListFormat('en', { type: 'disjunction' });

const quoted = (values: readonly string[]): string[] => values.map((value) => `"${value}"`);

/**
 * What the words in a value may have to do with its miss: a label that names a
 * category the requested type leaves out, or words beside the identifier that were
 * not read as a label, so the lookup compared them with it.
 */
function unreadWords(
  value: string,
  type: IdentifierCategory | 'any',
): IdentifierType | 'words' | undefined {
  const labelled = labelledNumber(value);
  if (labelled) {
    const { category } = labelled;
    return category && type !== 'any' && category !== type ? category : undefined;
  }
  return /\p{L}/u.test(value) && /\S[\s:]+\S/u.test(value) ? 'words' : undefined;
}

/**
 * What a miss owes a caller about {@link unreadWords}, a sentence for each kind. Of
 * `several` values looked up at once, it names those it applies to.
 */
function labelHints(
  unmatched: readonly string[],
  type: IdentifierCategory | 'any',
  several: boolean,
): string[] {
  return [...Map.groupBy(unmatched, (value) => unreadWords(value, type))].flatMap(
    ([kind, values]) => {
      if (kind === undefined) return [];
      return kind === 'words'
        ? `If ${several ? or.format(quoted(values)) : 'the value'} holds a label or other words beside the identifier, pass the identifier without them.`
        : `The label in ${several ? inWords.format(quoted(values)) : 'the value'} names the ${kind} category, which type "${type}" leaves out.`;
    },
  );
}

/** The values of a list that have no hit, or were not looked up, as `format()` shows them under what became of them. */
function valueLines(
  values: readonly string[] | undefined,
  outcome: string,
  meaning: string,
): string[] {
  if (!values) return [];
  return [
    `**${values.length} ${values.length === 1 ? 'value' : 'values'} ${outcome}** — ${meaning}:\n`,
    ...quoted(values).map((value) => `- ${escapeMarkdownInline(value)}`),
    '',
  ];
}

/** The values of a list that one entry matched, as `format()` shows them; nothing for a lookup of one. */
const matchedValuesLines = (values: readonly string[] | undefined): string[] =>
  values ? [`**Matched values:** ${escapeMarkdownInline(quoted(values).join(', '))}`] : [];

export const screenIdentifierTool = tool('sanctions_screen_identifier', {
  title: 'sanctions-screening-mcp-server: screen identifier',
  description: `Look up a number or code (an IMO number, SWIFT/BIC code, wallet address, passport, national ID, tax or registration number, or any other identifier a list publishes) against every loaded list: ${LISTS_TEXT}. The match is exact, with no partial matches and no score. Spaces, dashes, letter case, and . / , : # ( ) + are ignored, except that a wallet address keeps its case where its format is case-sensitive. A label beside the number is set aside, whether you or the list wrote it (INN: 7831000122), an IMO number matches with or without its prefix, and a SWIFT/BIC branch code matches its bank. Returns every designation that publishes the identifier; open one with sanctions_get_designation. To look up several (a crew's passports, a fleet's IMO numbers, the wallets of a trace), pass them together in values: each hit names the values it matched, and the values that matched nothing are listed. Entries that OFAC has removed from its lists and that published it come back in ofacRemovals, apart from the hits; a removal is not a clearance. A number is unique only within its own registry, so compare the label and country before treating a hit as the same party. An identifier that a list prints only in remarks or in a note, or in one field with other numbers, is not found, so screen the name too. Check sanctions_list_sources for coverage. This is a screening aid, not a compliance determination: a hit is a candidate to verify against the official source, and an empty result never means cleared.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  inputAliases: { identifier: 'value', query: 'value', identifiers: 'values', source: 'sources' },
  input: z.object({
    value: z
      .string()
      .min(1)
      .optional()
      .describe(
        'One identifier to look up, as you hold it (e.g. "IMO 7406784", "DCBKKPPY", a wallet address, a passport number). Required unless values is sent, which takes several. A label beside it is recognized in the common forms (a colon, "No.", a known abbreviation such as INN or BIC), and one that names IMO or SWIFT/BIC limits type "any" to that category for the number; leave out any other text. Must contain at least one character other than whitespace, dashes, and . / , : # ( ) +',
      ),
    values: z
      .array(z.string().describe('One identifier, written as in value.'))
      .max(MAX_VALUES)
      .optional()
      .describe(
        `Up to ${MAX_VALUES} identifiers to look up in one call, with or without value. Each is read as value is, and type and sources apply to all of them. The result says which of them each hit matched, which matched no listed designation, and which held nothing to compare. An exact repeat counts once.`,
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
        'Designations that publish a matching identifier, one per designation (an OFAC party on both OFAC lists counts once), ordered by source list then entry ID. All of them come at once: even the most widely shared identifiers belong to about a dozen designations each, but 500 of those in values can return over 1,000 hits.',
      ),
    ofacRemovals: z
      .array(RemovedIdentifierSchema)
      .optional()
      .describe(
        `Entries that OFAC has removed from its lists and that published a matching identifier. ${REMOVAL_GROUP_TEXT} The latest removal first, and all of them at once. Absent when none matched, when no OFAC list was searched, and when these records are not loaded, which notice says.`,
      ),
    unmatchedValues: z
      .array(z.string())
      .optional()
      .describe(
        'Of the values sent, those no listed designation matched, as you wrote them. This is not a clearance of any of them. One found only in ofacRemovals is here too. Absent when values was not sent or each of them matched.',
      ),
    unsearchableValues: z
      .array(z.string())
      .optional()
      .describe(
        'Of the values sent, those that were not looked up, as you wrote them: nothing is left of them to compare once whitespace, dashes, and . / , : # ( ) + are removed (or, for type imo, a bare IMO label). Absent when values was not sent or there were none.',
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
        `Guidance when no designation matched, or when some of the values sent matched none — what to try next, and what a miss does NOT mean. ${HARVEST_AND_PARSER_NOTICE_TEXT} ${REMOVAL_NOTICE_TEXT}`,
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'identifier_required',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Neither value nor values holds an identifier: each is left out or empty.',
      recovery: `Pass one identifier in value, or a list of up to ${MAX_VALUES} in values, or both.`,
    },
    {
      reason: 'identifier_not_searchable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The value, or every one of values, is left with nothing to compare once whitespace, dashes, and the characters . / , : # ( ) + are removed (or, for type imo, a bare IMO label).',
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
    const { type, value, values = [] } = input;
    // A list, even of one, gets an answer that says what became of each value.
    const several = values.length > 0;
    const asked = [...new Set(value === undefined ? values : [value, ...values])];
    if (asked.length === 0) {
      throw ctx.fail(
        'identifier_required',
        'Neither value nor values holds an identifier to look up.',
      );
    }
    const { searchable = [], unsearchable } = Object.groupBy(asked, (one) =>
      identifierProbes(one, type).length > 0 ? 'searchable' : 'unsearchable',
    );
    const narrowed = type === 'any' ? '' : ` (type: ${type})`;
    const [first] = searchable;
    if (first === undefined) {
      throw ctx.fail(
        'identifier_not_searchable',
        `${asked.length === 1 ? `"${asked[0]}" has nothing` : `None of the ${asked.length} values has anything`} left to compare once whitespace and separators are removed${narrowed}.`,
      );
    }
    const svc = getScreeningService();
    if (!(await svc.sanctionsReady())) {
      throw ctx.fail('mirror_not_ready', 'The local sanctions mirror is not yet populated.');
    }

    const sources = input.sources && input.sources.length > 0 ? input.sources : [...SOURCE_CODES];
    const harvestStates = await svc.harvestStates(sources);
    const removalCoverage = sources.some(isOfacSource) ? await svc.removalCoverage() : undefined;
    const lookup = { value: several ? searchable : first, type, sources, signal: ctx.signal };
    const hits = await svc.screenIdentifier(lookup);
    const removals =
      removalCoverage?.status === 'loaded' ? await svc.screenRemovedIdentifier(lookup) : undefined;
    ctx.enrich.total(hits.length);

    /** The values looked up that one of `matches` answers: those it names, or the one value. */
    const reached = (matches: readonly { matchedValues?: string[] }[]) =>
      new Set(matches.flatMap((match) => match.matchedValues ?? searchable));
    const [listed, removed] = [reached(hits), reached(removals ?? [])];
    const unmatched = searchable.filter((one) => !listed.has(one));
    const notices: string[] = [];
    if (unmatched.length > 0) {
      notices.push(
        `No stored designation on the selected lists publishes an identifier matching ${several ? 'any value in unmatchedValues' : `"${first}"`} (type: ${type}).`,
        `This is NOT a clearance — a list may print the identifier only in free-text remarks or notes, bundle it with other numbers in one field, or file it under another label${type === 'any' ? '' : ' (retry with type "any")'}.`,
        ...labelHints(unmatched, type, several),
        "Screen the holder's name with sanctions_screen_name, or verify directly against the official source.",
      );
    }
    if (unsearchable) {
      notices.push(
        `The values in unsearchableValues were not looked up: nothing is left of them to compare once whitespace and separators are removed${narrowed}.`,
      );
    }
    notices.push(
      ...harvestNotices(harvestStates),
      ...regulationNotices(harvestStates),
      ...earlierParserNotices(harvestStates, 'identifiers'),
      ...(removalCoverage
        ? removalNotices(removalCoverage, 'identifier', {
            matched: unmatched.length === 0,
            removals: removals?.length,
            unfound: unmatched.some((one) => !removed.has(one)),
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
        ...(h.matchedValues ? { matchedValues: h.matchedValues } : {}),
        matchedIdentifiers: h.matchedIdentifiers,
      })),
      ...(removals?.length ? { ofacRemovals: removals } : {}),
      ...(several && unmatched.length > 0 ? { unmatchedValues: unmatched } : {}),
      ...(unsearchable ? { unsearchableValues: unsearchable } : {}),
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
        lines.push(...matchedValuesLines(h.matchedValues), '**Matched identifiers:**');
        for (const i of h.matchedIdentifiers) {
          lines.push(
            `- **${escapeMarkdownInline(i.type)}:** ${escapeMarkdownInline(identifierValueText(i))}`,
          );
        }
        lines.push('');
      }
    }
    const groups = [
      ...(result.ofacRemovals
        ? removalLines(result.ofacRemovals, ({ matchedIdentifiers, matchedValues }) => ({
            evidence: [
              ...matchedValuesLines(matchedValues),
              `**Matched identifiers:** ${escapeMarkdownInline(matchedIdentifiers.map((i) => `${i.type}: ${identifierValueText(i)}`).join('; '))}`,
            ].join('\n'),
          }))
        : []),
      ...valueLines(result.unmatchedValues, 'with no hit', 'not a clearance'),
      ...valueLines(
        result.unsearchableValues,
        'not looked up',
        'nothing is left to compare once whitespace and separators are removed',
      ),
    ];
    // The heading of an empty result has no blank line after it, which a paragraph needs.
    if (result.hits.length === 0 && groups.length > 0) lines.push('');
    lines.push(...groups, `> ${result.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
