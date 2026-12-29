/**
 * @fileoverview `sanctions_resolve_entity` — resolves a company/organization
 * name (+ optional jurisdiction) to candidate GLEIF LEIs, ranked. The bridge
 * from a free-text counterparty name to a stable global identifier other tools
 * key off. Decision support: candidates to confirm, not an authoritative
 * identification.
 * @module mcp-server/tools/definitions/resolve-entity.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampPageLimit, pageLimitSchema } from '@/mcp-server/normalize-inputs.js';
import {
  getScreeningService,
  LEI_STRICT_SCAN_BOUND,
} from '@/services/screening/screening-service.js';
import { fold, tokenize } from '@/services/screening/text-matching.js';
import {
  GLEIF_NOT_LOADED_RECOVERY,
  GLEIF_RELOAD_TEXT,
  gleifNameTypeText,
  MAX_NAME_CHARS,
  MAX_NAME_WORDS,
  renderNotice,
} from './_shared.js';

const PAGE_LIMIT = 50;

export const resolveEntityTool = tool('sanctions_resolve_entity', {
  title: 'sanctions-screening-mcp-server: resolve entity',
  description:
    'Find the Legal Entity Identifier (LEI) of a company or organization in the GLEIF registry, the identifier that sanctions_get_entity and sanctions_trace_ownership take. Searches every name GLEIF publishes: legal, previous, trading, and alternative-language names, and transliterations. Returns ranked candidates, one per LEI, each with the name that matched and its type. Strict mode (default) finds the same name (exact) and names holding every word of it (strong), and falls back to scored approximate matches when there are none. By default only companies whose registration is current are returned: set status to any for one that failed, merged, or let its LEI lapse. A jurisdiction narrows the search to a country, subdivisions included, or to one subdivision. Results are paged: pass nextOffset as offset while hasMore is true. A candidate is not an identification: confirm it with the address and registration number from sanctions_get_entity. A company without an LEI is not in GLEIF at all, so an empty result does not mean that it does not exist.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  inputAliases: { mode: 'matchMode', query: 'name' },
  input: z.object({
    name: z
      .string()
      .min(1)
      .describe(
        `The company / organization name to resolve to an LEI, in any script. It must contain at least one letter or digit, and at most ${MAX_NAME_WORDS} words and ${MAX_NAME_CHARS} characters.`,
      ),
    jurisdiction: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(
            /^[A-Za-z]{2}(-[A-Za-z0-9]{1,3})?$/,
            'ISO 3166-1 alpha-2 country (e.g. US) or ISO 3166-2 subdivision (e.g. US-DE)',
          )
          .describe(
            'ISO 3166-1 alpha-2 country code (e.g. US) or ISO 3166-2 subdivision code (e.g. US-DE), case-insensitive.',
          ),
      ])
      .optional()
      .describe(
        'Optional legal-jurisdiction filter. A country code ("US") matches that country and every subdivision under it (US-DE, US-CA); a subdivision code ("US-DE") matches exactly. Case-insensitive. Empty string disables it.',
      ),
    matchMode: z
      .enum(['strict', 'fuzzy'])
      .default('strict')
      .describe(
        'strict (default): exact names, then names holding every word, then approximate matches if there are none. fuzzy: always adds approximate matches, scored by spelling.',
      ),
    status: z
      .enum(['any', 'issued', 'lapsed'])
      .default('issued')
      .describe(
        'Which registrations to return. issued (default) leaves out every company whose registration is lapsed, retired, merged, or otherwise no longer current, so use any for a counterparty that failed, merged, or was dissolved. lapsed returns exactly LAPSED. When the filter hides every strict match, or an exact match with none left in the results, notice says how many it hid and their statuses.',
      ),
    minScore: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        "Jaro-Winkler floor for fuzzy hits (0–1); defaults to the server's configured floor.",
      ),
    limit: pageLimitSchema(PAGE_LIMIT, 10, 'Maximum LEI candidates to return in one page.'),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based index of the first LEI candidate to return. Re-call with the returned nextOffset to page through every candidate when hasMore is true; an offset past the end returns an empty page, not an error.',
      ),
  }),
  output: z.object({
    matches: z
      .array(
        z
          .object({
            lei: z.string().describe('20-character GLEIF Legal Entity Identifier.'),
            legalName: z.string().describe('Registered legal name of the entity.'),
            matchedName: z
              .string()
              .describe(
                'The name that matched the query — the legal name or one of the other or transliterated names GLEIF publishes for the entity.',
              ),
            matchedNameType: z
              .string()
              .describe(
                "Type of matchedName: LEGAL_NAME, PREVIOUS_LEGAL_NAME (a former legal name, not the current one), TRADING_OR_OPERATING_NAME, ALTERNATIVE_LANGUAGE_LEGAL_NAME, PREFERRED_ASCII_TRANSLITERATED_LEGAL_NAME, AUTO_ASCII_TRANSLITERATED_LEGAL_NAME, or UNKNOWN for a name the mirror stored without GLEIF's type.",
              ),
            matchType: z
              .enum(['exact', 'strong', 'approximate'])
              .describe(
                'exact: the same name, ignoring case, accents, and punctuation. strong: the name holds every word of the query and may hold more, so it can be another company of the group. approximate: similar spelling.',
              ),
            score: z
              .number()
              .optional()
              .describe(
                'Spelling similarity (raw Jaro-Winkler, 0–1) of the closest pair of words, or of the two whole names where that is higher; legal forms and articles never set it. One shared word scores 1, so read it with queryTokenCoverage. Absent for exact and strong matches.',
              ),
            queryTokenCoverage: z
              .object({
                covered: z
                  .number()
                  .int()
                  .describe(
                    'Words of the query, as typed, that the matched name accounts for by spelling at the score floor. A legal form that both names have counts for every word it is typed with (Public Joint Stock Company: 4), however the name spells it.',
                  ),
                total: z.number().int().describe('Words in the query.'),
              })
              .optional()
              .describe(
                'How many of the query words the matched name accounts for: a count, never part of score. Absent for exact and strong matches.',
              ),
            jurisdiction: z
              .string()
              .optional()
              .describe('Legal jurisdiction (ISO code), when published.'),
            status: z.string().optional().describe('Registration status (e.g. ISSUED, LAPSED).'),
          })
          .describe('One LEI candidate — confirm against the GLEIF record before relying on it.'),
      )
      .describe(
        'LEI candidates: exact, then strong, then approximate. When rare, place, and common words mix, approximate candidates rank before the score by: a name whose own words all match the query exactly (an exact rare word, an exact place word when none is rare, a shared legal form, or two or more words in order when none is rare; place-only names excluded beside a rare word), more words first; three or more words matched, more first; more rare words matched, exact before loose; more exact place words matched; and a full name whose words stand together in order. Next come score, matched name words (exact before loose), and queryTokenCoverage. At the same score, a name that shares only a two-letter acronym comes last beside a rare word. LEI order breaks remaining ties without implying relevance.',
      ),
  }),
  enrichment: {
    normalizedQuery: z.string().describe('The name as the server folded it for matching.'),
    matchModeUsed: z
      .string()
      .describe('The match mode actually applied (strict may upgrade to fuzzy).'),
    totalCount: z.number().describe('Number of LEI candidates returned in this page.'),
    totalAvailable: z
      .number()
      .describe(
        'LEI candidates in the result set across all pages, before limit and offset were applied — every one is reachable by paging.',
      ),
    totalAvailableBasis: z
      .enum(['exact', 'lower_bound'])
      .describe(
        `How to read totalAvailable: exact = the complete strict candidate set; lower_bound = a fuzzy pass ran, which scores only the candidates blocking pooled, or the strict scan stopped at its ${LEI_STRICT_SCAN_BOUND.toLocaleString('en-US')}-name bound, so more candidates may exist beyond the result set.`,
      ),
    hasMore: z
      .boolean()
      .describe(
        'True when the result set holds candidates beyond this page — re-call with nextOffset. It describes pages only: false on the last page, whatever totalAvailableBasis says.',
      ),
    nextOffset: z
      .number()
      .optional()
      .describe('The offset to request next. Present only when hasMore is true.'),
    notice: z
      .string()
      .optional()
      .describe(
        "Guidance when no LEI matched and how to broaden, when the requested offset sits past the end of the result set, when a bound cut the candidate set and how to narrow the name, or when the mirror has not indexed GLEIF's other and transliterated names yet, so only legal names were searched. It also reports a clamped limit or strict candidates excluded by the registration-status filter.",
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'name_not_searchable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The name contains no letter or digit, so nothing in it can be matched.',
      recovery:
        'Pass a name that contains at least one letter or digit; punctuation, symbols, and whitespace alone match nothing.',
    },
    {
      reason: 'name_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: `The name is longer than ${MAX_NAME_WORDS} words or ${MAX_NAME_CHARS} characters.`,
      recovery: `Pass one name of at most ${MAX_NAME_WORDS} words and ${MAX_NAME_CHARS} characters; resolve several names with one call each.`,
    },
    {
      reason: 'mirror_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The GLEIF (LEI) mirror has never completed an initial sync.',
      retryable: true,
      recovery: GLEIF_NOT_LOADED_RECOVERY,
    },
  ],

  async handler(input, ctx) {
    const notices: string[] = [];
    const limit = clampPageLimit(input.limit, PAGE_LIMIT, 'sanctions_resolve_entity', ctx, notices);
    const words = tokenize(fold(input.name)).length;
    if (words === 0) {
      throw ctx.fail('name_not_searchable', 'The name contains no letter or digit to match on.');
    }
    if (words > MAX_NAME_WORDS || input.name.length > MAX_NAME_CHARS) {
      throw ctx.fail(
        'name_too_long',
        `The name is past the ${MAX_NAME_WORDS}-word / ${MAX_NAME_CHARS}-character bound (words: ${words}, characters: ${input.name.length}).`,
      );
    }
    const svc = getScreeningService();
    if (!(await svc.leiReady())) {
      throw ctx.fail('mirror_not_ready', 'The local GLEIF (LEI) mirror is not yet populated.');
    }

    const jurisdiction = input.jurisdiction ? input.jurisdiction.toUpperCase() : undefined;
    const result = await svc.resolveEntity(
      {
        query: input.name,
        ...(jurisdiction ? { jurisdiction } : {}),
        matchMode: input.matchMode,
        status: input.status,
        ...(input.minScore !== undefined ? { minScore: input.minScore } : {}),
        limit,
        offset: input.offset,
      },
      ctx,
    );

    const hasMore = input.offset + result.matches.length < result.totalAvailable;
    ctx.enrich({
      normalizedQuery: result.normalizedQuery,
      matchModeUsed: result.modeUsed,
      totalAvailable: result.totalAvailable,
      totalAvailableBasis: result.totalAvailableBasis,
      hasMore,
      ...(hasMore ? { nextOffset: input.offset + result.matches.length } : {}),
    });
    ctx.enrich.total(result.matches.length);
    // An empty page has two very different causes; conflating them would either
    // hide an out-of-range offset or read a paging artifact as "no LEI exists".
    // An empty result always follows a fuzzy pass (an empty strict pass falls
    // back), so the notice never suggests one.
    if (result.totalAvailable === 0) {
      const broaden = [
        jurisdiction ? 'drop the jurisdiction filter' : '',
        input.status === 'any' ? '' : 'set status:"any"',
      ].filter(Boolean);
      notices.push(
        `No LEI candidate for "${input.name}"${jurisdiction ? ` in ${jurisdiction}` : ''} (mode: ${result.modeUsed}). ` +
          `${broaden.length > 0 ? `Try a broader name, or ${broaden.join(' or ')}` : 'Try a broader name'} — an unmatched name is not proof the entity has no LEI.`,
      );
    } else if (result.matches.length === 0) {
      notices.push(
        `Offset ${input.offset} is past the end of this result set, which holds ${result.totalAvailable} LEI candidate(s)${result.totalAvailableBasis === 'lower_bound' ? ' — a lower bound: more may exist beyond it' : ''}. Re-request from offset 0 and page forward with nextOffset.`,
      );
    }
    if (result.excludedStrict) {
      const { count, countBasis, statuses } = result.excludedStrict;
      const buckets = statuses.map(({ status, count }) =>
        status === undefined ? `no published status: ${count}` : `${status}: ${count}`,
      );
      const bound = countBasis === 'lower_bound' ? 'at least ' : '';
      // True in both cases the service reports: no strict match left, and strict
      // matches left but none of them exact.
      notices.push(
        `None of the results has exactly this name, and the status filter "${input.status}" hid ${bound}${count} ${count === 1 ? 'record' : 'records'} whose name holds every word of it (${buckets.join(', ')}). The company you are looking for may be among them: repeat with status "any".`,
      );
    }
    if (result.strictScanBounded) {
      notices.push(
        `The strict scan stopped at its ${LEI_STRICT_SCAN_BOUND.toLocaleString('en-US')}-name bound, so more candidates holding these words may exist beyond this result set. Narrow with another word from the name${jurisdiction ? '' : ' or a jurisdiction'}.`,
      );
    }
    if (result.poolBounded) {
      notices.push(
        'The fuzzy pass reached its candidate bound, so not every name sharing a word with the query was scored, and more candidates may exist. Narrow with a more distinctive word from the name.',
      );
    }
    if (!result.alternateNamesIndexed) {
      notices.push(
        `Only legal names were searched: GLEIF's alternate names (previous, trading, alternative-language, and transliterated) are not yet indexed here, so a company cannot be found by one. Search its legal name. The index needs ${GLEIF_RELOAD_TEXT}.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      matches: result.matches.map((m) => ({
        lei: m.lei,
        legalName: m.legalName,
        matchedName: m.matchedName,
        matchedNameType: m.matchedNameType,
        matchType: m.matchType,
        ...(m.score !== undefined ? { score: m.score } : {}),
        ...(m.queryTokenCoverage ? { queryTokenCoverage: m.queryTokenCoverage } : {}),
        ...(m.jurisdiction ? { jurisdiction: m.jurisdiction } : {}),
        ...(m.status ? { status: m.status } : {}),
      })),
    };
  },

  /**
   * GLEIF text is escaped with escapeMarkdownInline at this boundary, never in the
   * handler, so content[] reads back what structuredContent carries as published.
   * LEIs stay code spans.
   */
  format: (r) => {
    if (r.matches.length === 0) return [{ type: 'text', text: '**No LEI candidates found.**' }];
    const lines = [`**${r.matches.length} LEI candidate(s)** — confirm before relying on:\n`];
    for (const m of r.matches) {
      const scoreStr = m.score !== undefined ? ` · score ${m.score}` : '';
      const cov = m.queryTokenCoverage;
      const coverStr = cov ? ` · covers ${cov.covered}/${cov.total} query tokens` : '';
      lines.push(`### ${escapeMarkdownInline(m.legalName)} — ${m.matchType}${scoreStr}${coverStr}`);
      lines.push(`**LEI:** \`${m.lei}\``);
      lines.push(
        `**Matched on:** "${escapeMarkdownInline(m.matchedName)}" (${escapeMarkdownInline(gleifNameTypeText(m.matchedNameType))})`,
      );
      const meta = [
        m.jurisdiction ? `Jurisdiction: ${escapeMarkdownInline(m.jurisdiction)}` : null,
        m.status ? `Status: ${escapeMarkdownInline(m.status)}` : null,
      ]
        .filter(Boolean)
        .join(' | ');
      if (meta) lines.push(`**${meta}**`);
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
