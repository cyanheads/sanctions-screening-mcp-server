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
import { gleifNameTypeText, MAX_NAME_CHARS, MAX_NAME_WORDS, renderNotice } from './_shared.js';

const PAGE_LIMIT = 50;

export const resolveEntityTool = tool('sanctions_resolve_entity', {
  title: 'sanctions-screening-mcp-server: resolve entity',
  description:
    "Resolve a company or organization name (with an optional jurisdiction: a country code, which includes its subdivisions, or an ISO 3166-2 subdivision code) to candidate GLEIF Legal Entity Identifiers (LEIs), ranked. This turns a free-text counterparty name into a stable global identifier that sanctions_get_entity and sanctions_trace_ownership key off. Every name GLEIF publishes takes part: the legal name, previous legal names, trading names, alternative-language legal names, and ASCII transliterations of a legal name in another script — each candidate reports the name it matched on and that name's type, one candidate per LEI. Strict mode (default) matches exact-normalized then all-tokens-present; fuzzy mode (or auto when strict is empty) adds Jaro-Winkler scoring labeled approximate with a raw 0–1 score plus the count of query tokens the matched name covers, which orders candidates that tie on score (beside separate letters or a legal form such as A.O. or Public Joint Stock Company, the name's own words the candidate covers count first). Results are paged: totalAvailable and hasMore report candidates beyond the returned page, and nextOffset retrieves them. Returns potential matches to confirm against the GLEIF record — name resolution is a candidate ranking, not an authoritative identification.",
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
        'strict (default): exact then all-tokens-present. fuzzy: also scored Jaro-Winkler.',
      ),
    status: z
      .enum(['any', 'issued', 'lapsed'])
      .default('issued')
      .describe(
        "Registration status filter. issued (default) matches ISSUED; lapsed matches exactly LAPSED; any also reaches other or missing statuses. If the filter leaves no strict match, notice reports strict candidates it excluded. Each candidate's status field names its published state.",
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
                'exact = normalized equality; strong = all tokens present; approximate = fuzzy.',
              ),
            score: z
              .number()
              .optional()
              .describe(
                'Raw Jaro-Winkler similarity (0–1) for approximate hits only — a real measurement.',
              ),
            queryTokenCoverage: z
              .object({
                covered: z
                  .number()
                  .int()
                  .describe(
                    "Query tokens matched one-to-one by the matched name's tokens (each name token covering at most one query token) at the applied score floor. A lone Latin, Cyrillic, or Greek letter beside a longer word that is not a common legal form, article, or other function word (the S and A of Acme S.A.) is compared like any other token, never read as an initial of a longer one, and such letters alone admit no candidate by its words, unless they are all the words it has (M.S.D.).",
                  ),
                total: z.number().int().describe('Total tokens in the normalized query.'),
              })
              .optional()
              .describe(
                'How much of the query the matched name explains, as a literal token count — a second real measurement, never folded into score. It breaks ties in score, because one shared exact token pins several candidates at the same score. When the query holds a separate letter (A.O.) or a legal-form word such as public or cv, the candidate covering more of its other words ranks first, even at a lower count here. Absent for exact/strong matches.',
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
        'LEI candidates, ranked by match type, then score, then how much of the query each matched name explains (see queryTokenCoverage).',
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
      recovery:
        'Run the mirror:init lifecycle script to load the GLEIF golden copy, then retry; check sanctions_list_sources for readiness.',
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
      notices.push(
        `The registration-status filter excluded ${bound}${count} strict candidates (${buckets.join(', ')}). Set status:"any" to include them.`,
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
        "Alternate names — GLEIF's trading, previous, alternative-language, and ASCII-transliterated names — are not yet indexed on this mirror, so only legal names were searched; an entity published only under one of them cannot be found until mirror:init reloads the GLEIF golden copy.",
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
