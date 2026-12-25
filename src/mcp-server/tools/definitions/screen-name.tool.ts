/**
 * @fileoverview `sanctions_screen_name` — the 80% entry point. Screens a name
 * against loaded sanctions and export-control watchlists at once,
 * alias- and fuzzy-aware, and returns scored potential matches with source
 * provenance. This is decision support, NOT a compliance determination: a hit is
 * a candidate to verify against the official source, and an empty result is
 * never a clearance.
 * @module mcp-server/tools/definitions/screen-name.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampPageLimit, pageLimitSchema } from '@/mcp-server/normalize-inputs.js';
import { getScreeningService } from '@/services/screening/screening-service.js';
import { earlierParserNotices, harvestNotices } from '@/services/screening/source-harvest.js';
import { fold, tokenize } from '@/services/screening/text-matching.js';
import { SOURCE_CODES, SOURCE_LABELS } from '@/services/screening/types.js';
import {
  alsoListedText,
  CSL_ENTRY_ID_TEXT,
  HARVEST_NOTICE_TEXT,
  HitSourcesSchema,
  MAX_NAME_CHARS,
  MAX_NAME_WORDS,
  renderNotice,
  SCREENING_CAVEAT,
} from './_shared.js';

const SOURCE_ENUM = z.enum(SOURCE_CODES);
const PAGE_LIMIT = 100;

/** The query words a completion candidate need not cover — `FUZZY_STOPLIST` in words. */
const UNCOUNTED_WORDS =
  'common legal forms (Ltd, LLC), articles and other function words, and the jurisdiction codes uk, usa, uae, and rf';

const HitSchema = z
  .object({
    source: SOURCE_ENUM.describe(
      "The watchlist whose record this hit's fields come from — its provenance. For an OFAC party both OFAC lists publish, ofac_sdn unless the Consolidated record matched alone or better; sources names every list.",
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
        "The UN reference number a UK or EU hit's designation implements, as the list publishes it; absent when it publishes none. Never corrected, and two designations can carry one — a link to check against the un record, not proof of identity.",
      ),
    entityType: z
      .enum(['person', 'organization', 'vessel', 'aircraft', 'unknown'])
      .describe('Entity classification as published by the source.'),
    primaryName: z.string().describe('Primary published name of the designated entity.'),
    matchedName: z.string().describe('The specific name or alias string that matched the query.'),
    matchedNameType: z
      .enum(['primary', 'aka', 'fka', 'low-quality-aka'])
      .describe(
        'Provenance of the matched name: primary, a.k.a., f.k.a., or a low-quality a.k.a. The EU list notes a weak or former name in remarks instead, so an EU aka can be either.',
      ),
    matchType: z
      .enum(['exact', 'strong', 'approximate'])
      .describe(
        'exact = native normalized name equality; strong = all native query tokens present, a legal form counting in any spelling of the same form (Ltd and Limited, S.A. and SA, LLC and OOO, PLC and Public Company Limited; never LLC and Ltd); approximate = fuzzy/phonetic, optionally comparing Russian-alphabet romanizations, or a whole-word read of the romanization of a Russian-alphabet name, retaining the published matchedName.',
      ),
    score: z
      .number()
      .optional()
      .describe(
        'Raw Jaro-Winkler similarity (0–1) for approximate hits only, measured on native or Russian-alphabet romanized comparison forms — not a confidence verdict or an official alias. Absent for exact/strong hits.',
      ),
    queryTokenCoverage: z
      .object({
        covered: z
          .number()
          .int()
          .describe(
            `Query tokens matched one-to-one by this candidate's tokens (each candidate token covering at most one query token): by spelling at the applied score floor, by a candidate token that starts with an initial of the query (V. and Vladimir; on a person or a record of unknown type only), or by sound (counted again in phonetic). An initial is a lone Latin, Cyrillic, or Greek letter beside a longer word of the name, and neither that word nor the token it matches is among ${UNCOUNTED_WORDS}. Initials alone admit no candidate by its words, unless they are all the words it has (M.S.D.).`,
          ),
        phonetic: z
          .number()
          .int()
          .optional()
          .describe(
            `Of covered, the query tokens matched by sound alone: paired one-to-one with a candidate token sharing their primary Double-Metaphone key (at least three characters long, e.g. gaddafi and qadhafi, both KTF) at Jaro-Winkler 0.65 or more, with neither word among ${UNCOUNTED_WORDS}. A sound match on its own never admits a candidate or raises its score; beside one, a matched initial can (M. Gaddafi and M. Qadhafi). Absent when zero.`,
          ),
        total: z.number().int().describe('Total tokens in the normalized query.'),
      })
      .optional()
      .describe(
        'How much of the query this candidate explains, as a literal token count — a second real measurement, never folded into score. It breaks ties in score, because one shared exact token pins several candidates at the same score; of two equal counts, the one with fewer words matched by sound ranks first. When the query holds a separate letter (V., M/V) or a legal-form word such as public or cv, the candidate covering more of its other words ranks first, even at a lower count here. Absent for exact/strong hits.',
      ),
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
    birthDates: z
      .array(
        z
          .object({
            date: z.string().describe('Stored birth date with its original precision or range.'),
            circa: z
              .literal(true)
              .optional()
              .describe('Present when the source marks the date approximate.'),
          })
          .describe('One published birth date.'),
      )
      .optional()
      .describe('Birth dates from the source record, omitted when none are published.'),
    nationalities: z
      .array(z.string())
      .optional()
      .describe('Published nationalities from the source record, omitted when absent.'),
    addressCountries: z
      .array(z.string())
      .optional()
      .describe(
        'Distinct countries from published addresses on the source record, omitted when absent.',
      ),
  })
  .describe('One potential match — a candidate to verify, never a determination.');

export const screenNameTool = tool('sanctions_screen_name', {
  title: 'sanctions-screening-mcp-server: screen name',
  description: `Screen a name (person, company, vessel, aircraft) against loaded sanctions and export-control watchlists — OFAC SDN + Consolidated, EU, UK, UN, and the six BIS/State CSL lists — alias- and fuzzy-aware. Check sanctions_list_sources for coverage before interpreting an empty result; zero-record CSL lists are not loaded. Returns scored potential matches with the source list, sanctioning program, designation date, and the matched alias; an OFAC party both OFAC lists publish under one entry ID is one hit, its sources naming both lists. Strict mode (default) matches exact-normalized then all-tokens-present, a legal form matching any spelling of the same form (Ltd and Limited, S.A. and SA, LLC and OOO), then runs a fuzzy pass over each selected list strict finds nothing on, or matches only by reading a legal form's letters as the form (S.A. as SA), and over the UK and UN lists either way for a name holding a letter outside the Latin script: a full pass when strict matches no list in any other way, otherwise one that adds only candidates giving every word of the name other than ${UNCOUNTED_WORDS} a word of their own, by spelling, by an initial (V. and Vladimir, on a person or a record of unknown type), or by a close sound (a common legal form in letters or words, such as S.A. or Public Joint Stock Company, may go without when the name holds every other word exactly, and so may a ship's prefix such as M/V, beside a single word only when the name has no other), ranked after the strict hits. For a name in the Russian alphabet, each other list strict found something on is also read for names holding every word of the name's romanization as a whole word, labeled approximate. Fuzzy mode runs the fuzzy pass over every selected list. It adds Jaro-Winkler and phonetic matching and labels hits approximate with a raw 0–1 similarity score plus the count of query tokens the candidate covers, which orders candidates that tie on score (beside separate letters or a legal form such as M/V or Public Joint Stock Company, the name's own words the candidate covers count first); fuzzySources names the lists a fuzzy pass or that read searched. Results are paged: totalAvailable and hasMore report matches beyond the returned page, and nextOffset retrieves them. This is a screening AID for a human/compliance review, NOT a compliance determination: a hit means "review this candidate against the official source," and an empty result never means "cleared."`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  inputAliases: { mode: 'matchMode', query: 'name', source: 'sources' },
  input: z.object({
    name: z
      .string()
      .min(1)
      .describe(
        `The name to screen (person, organization, vessel, or aircraft), in any script. It must contain at least one letter or digit, and at most ${MAX_NAME_WORDS} words and ${MAX_NAME_CHARS} characters.`,
      ),
    entityType: z
      .enum(['any', 'person', 'organization', 'vessel', 'aircraft'])
      .default('any')
      .describe(
        'Restrict to one entity class, or "any" (default) to screen across all. A class filter excludes records whose known type differs; unknown types remain eligible.',
      ),
    matchMode: z
      .enum(['strict', 'fuzzy'])
      .default('strict')
      .describe(
        `strict (default): exact-normalized, then all-tokens-present with a legal form matching any spelling of the same form (Ltd and Limited, S.A. and SA, LLC and OOO), then a fuzzy pass over each selected list strict finds nothing on, or matches only by reading a legal form's letters as the form (S.A. as SA), and over the UK and UN lists either way for a name holding a letter outside the Latin script — a full pass when strict matches no list in any other way, otherwise adding only candidates that give every word of the name other than ${UNCOUNTED_WORDS} a word of their own, by spelling, by an initial (V. and Vladimir, on a person or a record of unknown type), or by a close sound (a common legal form in letters or words, such as S.A. or Public Joint Stock Company, may go without when the name holds every other word exactly, and so may a ship's prefix such as M/V, beside a single word only when the name has no other); for a name in the Russian alphabet, each other list strict found something on is also read for names holding every word of its romanization as a whole word, labeled approximate. fuzzy: a scored Jaro-Winkler + phonetic pass over every selected list.`,
      ),
    minScore: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        "Score floor for approximate hits (0–1), applied uniformly to every fuzzy candidate regardless of how it was matched (Jaro-Winkler, token, or phonetic); a query token counts toward queryTokenCoverage by spelling only when its match clears it too, an initial also when a token of a person's name, or of a record of unknown type, starts with it, and a token matched by sound counts toward coverage without admitting a candidate on its own. It governs every fuzzy pass: fuzzy mode, and in strict mode the pass that follows strict matching, so raising it can remove approximate hits from a strict screen as well. Exact and strong hits are unaffected. Defaults to the server's configured floor.",
      ),
    sources: z
      .array(SOURCE_ENUM)
      .optional()
      .describe('Restrict to specific source lists. Omit to screen all loaded lists.'),
    limit: pageLimitSchema(
      PAGE_LIMIT,
      25,
      'Maximum number of potential matches to return in one page.',
    ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based index of the first potential match to return. Re-call with the returned nextOffset to page through every match when hasMore is true; an offset past the end returns an empty page, not an error.',
      ),
  }),
  output: z.object({
    hits: z
      .array(HitSchema)
      .describe(
        'Potential matches, ranked by match type, then score, then how much of the query each candidate explains (see queryTokenCoverage). Candidates tied on all three are ordered by source list, then entry ID — not by relevance.',
      ),
    caveat: z
      .string()
      .describe(
        'Decision-support caveat — this is a screening aid, not a compliance determination.',
      ),
  }),
  enrichment: {
    normalizedQuery: z.string().describe('The name as the server folded it for matching.'),
    matchModeUsed: z
      .string()
      .describe(
        "fuzzy when a full fuzzy pass searched every selected list (fuzzy mode, or a strict screen that matched no list, or matched only by reading a legal form's letters as the form, S.A. as SA); strict otherwise, including a strict screen completed by a fuzzy pass over the lists strict found nothing on or matched only that way and, for a name holding a letter outside the Latin script, the UK and UN lists, and one that also read the other strict-matched lists for the romanized words of a Russian-alphabet name.",
      ),
    fuzzySources: z
      .array(SOURCE_ENUM)
      .optional()
      .describe(
        `The selected lists a fuzzy pass or the romanized read searched, in list order; absent when neither ran. With matchModeUsed strict, the fuzzy pass searched the lists strict found nothing on or matched only by reading a legal form's letters as the form (S.A. as SA), plus the UK and UN lists for a name holding a letter outside the Latin script, and only its candidates giving every word of the name other than ${UNCOUNTED_WORDS} a word of their own, by spelling, by an initial (V. and Vladimir, on a person or a record of unknown type), or by a close sound (a common legal form in letters or words, such as S.A. or Public Joint Stock Company, may go without when the name holds every other word exactly, and so may a ship's prefix such as M/V, beside a single word only when the name has no other), were added. For a Russian-alphabet name the read searched every other list strict found something on, and added only names holding every word of the name's romanization as a whole word.`,
      ),
    totalCount: z.number().describe('Number of potential matches returned in this page.'),
    totalAvailable: z
      .number()
      .describe(
        'Potential matches in the result set across all pages, before limit and offset were applied — every one is reachable by paging. An OFAC party both OFAC lists publish counts once.',
      ),
    totalAvailableBasis: z
      .enum(['exact', 'lower_bound'])
      .describe(
        'How to read totalAvailable: exact = no fuzzy pass ran: the strict set plus any romanized-read hits (fuzzySources is absent unless that read ran); lower_bound = a fuzzy pass ran (fuzzySources is present), which scores only the candidates blocking pooled, so more matches may exist beyond the result set.',
      ),
    hasMore: z
      .boolean()
      .describe(
        'True when the result set holds matches beyond this page — re-call with nextOffset. It describes pages only: false on the last page, whatever totalAvailableBasis says.',
      ),
    nextOffset: z
      .number()
      .optional()
      .describe('The offset to request next. Present only when hasMore is true.'),
    notice: z
      .string()
      .optional()
      .describe(
        `Guidance when no candidate matched — how to broaden, and what an empty result does NOT mean — when the requested offset sits past the end of the result set, when the fuzzy pass reached its candidate bound and a more distinctive word would narrow it, or when limit was clamped. ${HARVEST_NOTICE_TEXT} uk or un is also named when the page holds a hit from it and an earlier version of this server harvested it, since its entries may be missing name marks.`,
      ),
  },
  enrichmentTrailer: {
    fuzzySources: { render: (sources) => `**fuzzySources:** ${(sources ?? []).join(', ')}` },
    notice: { render: renderNotice },
  },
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
      recovery: `Pass one name of at most ${MAX_NAME_WORDS} words and ${MAX_NAME_CHARS} characters; screen several names with one call each.`,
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
    const notices: string[] = [];
    const limit = clampPageLimit(input.limit, PAGE_LIMIT, 'sanctions_screen_name', ctx, notices);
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
    if (!(await svc.sanctionsReady())) {
      throw ctx.fail('mirror_not_ready', 'The local sanctions mirror is not yet populated.');
    }

    const sources = input.sources && input.sources.length > 0 ? input.sources : [...SOURCE_CODES];
    const harvestStates = await svc.harvestStates(sources);
    const result = await svc.screenName(
      {
        query: input.name,
        entityType: input.entityType,
        matchMode: input.matchMode,
        ...(input.minScore !== undefined ? { minScore: input.minScore } : {}),
        sources,
        limit,
        offset: input.offset,
        includeDetails: true,
      },
      ctx,
    );

    const hasMore = input.offset + result.hits.length < result.totalAvailable;
    ctx.enrich({
      normalizedQuery: result.normalizedQuery,
      matchModeUsed: result.modeUsed,
      ...(result.fuzzySources ? { fuzzySources: result.fuzzySources } : {}),
      totalAvailable: result.totalAvailable,
      totalAvailableBasis: result.totalAvailableBasis,
      hasMore,
      ...(hasMore ? { nextOffset: input.offset + result.hits.length } : {}),
    });
    ctx.enrich.total(result.hits.length);
    // An empty page has two very different causes; conflating them would either
    // hide an out-of-range offset or read a paging artifact as "nothing is listed".
    // An empty result always follows a fuzzy pass (an empty strict pass falls
    // back), so the notice never suggests one.
    if (result.totalAvailable === 0) {
      notices.push(
        `No potential match for "${input.name}" across the selected lists (mode: ${result.modeUsed}). ` +
          'This is NOT a clearance — the entity may be listed under a name variant the mirror does not index, ' +
          'or under a transliteration. Try a broader name, or verify directly against the official source.',
      );
    } else if (result.hits.length === 0) {
      notices.push(
        `Offset ${input.offset} is past the end of this result set, which holds ${result.totalAvailable} potential match(es)${result.totalAvailableBasis === 'lower_bound' ? ' — a lower bound: more may exist beyond it' : ''}. Re-request from offset 0 and page forward with nextOffset.`,
      );
    }
    if (result.poolBounded) {
      notices.push(
        'The fuzzy pass reached its candidate bound, so not every name sharing a common word with the query was scored, and more matches may exist. Narrow with a more distinctive word from the name.',
      );
    }
    // The name type a hit shows is the one field here an earlier release may have
    // left unmarked, so a list is named only when the page holds a hit from it.
    const shown = new Set(result.hits.map((hit) => hit.source));
    notices.push(
      ...harvestNotices(harvestStates),
      ...earlierParserNotices(
        harvestStates.filter((state) => shown.has(state.code)),
        'names',
      ),
    );
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      hits: result.hits.map((h) => ({
        source: h.source,
        sourceLabel: SOURCE_LABELS[h.source],
        sourceEntryId: h.sourceEntryId,
        sources: h.sources,
        ...(h.referenceNumber ? { referenceNumber: h.referenceNumber } : {}),
        ...(h.unReferenceNumber ? { unReferenceNumber: h.unReferenceNumber } : {}),
        entityType: h.entityType,
        primaryName: h.primaryName,
        matchedName: h.matchedName,
        matchedNameType: h.matchedNameType,
        matchType: h.matchType,
        ...(h.score !== undefined ? { score: h.score } : {}),
        ...(h.queryTokenCoverage ? { queryTokenCoverage: h.queryTokenCoverage } : {}),
        ...(h.program ? { program: h.program } : {}),
        ...(h.designationDate ? { designationDate: h.designationDate } : {}),
        ...(h.birthDates?.length ? { birthDates: h.birthDates } : {}),
        ...(h.nationalities?.length ? { nationalities: h.nationalities } : {}),
        ...(h.addressCountries?.length ? { addressCountries: h.addressCountries } : {}),
      })),
      caveat: SCREENING_CAVEAT,
    };
  },

  // Every string a list publishes passes through escapeMarkdownInline here, never in
  // the handler, so content[] reads back what structuredContent carries as
  // published. A joined list is escaped as one string. Source codes stay code spans.
  format: (result) => {
    const lines: string[] = [];
    if (result.hits.length === 0) {
      lines.push('**No potential matches found.**');
    } else {
      lines.push(
        `**${result.hits.length} potential match(es)** — candidates to verify, not determinations:\n`,
      );
      for (const h of result.hits) {
        const scoreStr = h.score !== undefined ? ` · score ${h.score}` : '';
        const cov = h.queryTokenCoverage;
        const coverStr = cov
          ? ` · covers ${cov.covered}/${cov.total} query tokens${cov.phonetic ? ` (${cov.phonetic} by sound)` : ''}`
          : '';
        const also = alsoListedText(h.source, h.sources);
        lines.push(
          `### ${escapeMarkdownInline(h.primaryName)} — ${h.matchType}${scoreStr}${coverStr}`,
        );
        lines.push(
          `**List:** ${h.sourceLabel} (\`${h.source}\`)${also ? ` | **Also listed on:** ${also}` : ''} | **Entry ID:** ${escapeMarkdownInline(h.sourceEntryId)}${h.referenceNumber ? ` | **Reference:** ${escapeMarkdownInline(h.referenceNumber)}` : ''}${h.unReferenceNumber ? ` | **UN reference:** ${escapeMarkdownInline(h.unReferenceNumber)}` : ''} | **Type:** ${h.entityType}`,
        );
        lines.push(
          `**Matched on:** "${escapeMarkdownInline(h.matchedName)}" (${h.matchedNameType})`,
        );
        if (h.program) lines.push(`**Program:** ${escapeMarkdownInline(h.program)}`);
        if (h.designationDate) {
          lines.push(
            `**Designated:** ${escapeMarkdownInline(h.designationDate)}${also ? ` (the \`${h.source}\` record)` : ''}`,
          );
        }
        if (h.birthDates?.length) {
          const dates = h.birthDates.map(({ date, circa }) => `${circa ? 'circa ' : ''}${date}`);
          lines.push(`**Birth dates:** ${escapeMarkdownInline(dates.join(', '))}`);
        }
        if (h.nationalities?.length) {
          lines.push(`**Nationalities:** ${escapeMarkdownInline(h.nationalities.join(', '))}`);
        }
        if (h.addressCountries?.length) {
          lines.push(
            `**Address countries:** ${escapeMarkdownInline(h.addressCountries.join(', '))}`,
          );
        }
        lines.push('');
      }
    }
    lines.push(`> ${result.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
