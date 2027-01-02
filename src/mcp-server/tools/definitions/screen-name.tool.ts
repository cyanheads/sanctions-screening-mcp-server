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
import {
  earlierParserNotices,
  harvestNotices,
  regulationNotices,
} from '@/services/screening/source-harvest.js';
import { fold, tokenize } from '@/services/screening/text-matching.js';
import { isOfacSource, SOURCE_CODES, SOURCE_LABELS } from '@/services/screening/types.js';
import {
  alsoListedText,
  ENTRY_ID_TEXT,
  HARVEST_NOTICE_TEXT,
  HitSourcesSchema,
  LISTS_NOT_LOADED_RECOVERY,
  LISTS_TEXT,
  MAX_NAME_CHARS,
  MAX_NAME_WORDS,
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
const PAGE_LIMIT = 100;

const HitSchema = z
  .object({
    source: SOURCE_ENUM.describe(
      "The list whose record this hit's fields come from. For a party on both OFAC lists, ofac_sdn unless the Consolidated record matched alone or better; sources names both.",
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
        'exact: the same name, ignoring case, accents, and punctuation. strong: the listed name holds every word of the query and may hold more, so it can be another party (a parent, a relative, a subsidiary), or matches the same letters with different spacing (Ansar Allah and Ansarallah, Gazpromneft and Gazprom Neft); spellings of one legal form count as equal (Ltd and Limited, LLC and OOO), different forms do not (LLC and Ltd). approximate: similar in spelling or sound, or equal once a Russian-alphabet name is written in Latin letters.',
      ),
    score: z
      .number()
      .optional()
      .describe(
        'Spelling similarity (raw Jaro-Winkler, 0–1) of the closest pair of words, or of the two whole names where that is higher; legal forms and articles never set it. It is not a confidence that the parties are the same: one shared word scores 1, so read it with queryTokenCoverage. Absent for exact and strong hits.',
      ),
    queryTokenCoverage: z
      .object({
        covered: z
          .number()
          .int()
          .describe(
            'Words of the query, as typed, that the matched name accounts for: by spelling at the score floor, by an initial on either side (V. for Vladimir, on a person or an entry of unknown type), or by sound. A legal form that both names have counts for every word it is typed with (Public Joint Stock Company: 4), however the list spells it.',
          ),
        phonetic: z
          .number()
          .int()
          .optional()
          .describe(
            'Of covered, the words matched by sound alone (gaddafi and qadhafi). Sound never raises score. Absent when zero.',
          ),
        total: z.number().int().describe('Words in the query.'),
      })
      .optional()
      .describe(
        'How many of the query words the matched name accounts for: a count, never part of score. Absent for exact and strong hits.',
      ),
    program: z.string().optional().describe(PROGRAM_TEXT),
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

const RemovedNameSchema = RemovedEntrySchema.extend({
  matchedName: z
    .string()
    .describe('The specific name or alias of the removed entry that matched the query.'),
  matchedNameType: z
    .enum(['primary', 'aka', 'fka', 'low-quality-aka'])
    .describe('Provenance of the matched name: primary, a.k.a., f.k.a., or a low-quality a.k.a.'),
  matchType: z
    .enum(['exact', 'strong'])
    .describe(
      'exact: the same name. strong: the name holds every word of the query (and may hold more, so it can be another party) or matches the same letters with different spacing. As for hits.',
    ),
}).describe('One removed entry that matched by name.');

export const screenNameTool = tool('sanctions_screen_name', {
  title: 'sanctions-screening-mcp-server: screen name',
  description: `Screen a name (person, company, vessel, or aircraft) against every loaded list, with every alias they publish: ${LISTS_TEXT}. They restrict different things, so name the list with a hit. Each hit gives the list, the program, the designation date, and the listed name that matched. Strict mode (default) finds the same name (exact) and names holding every word of it or matching the same letters with different spacing (strong), with spellings of one legal form equal (Ltd and Limited). It then searches the lists that did not settle for approximate matches, scored by spelling: each list with no strict hit, or with hits only through the letters of a legal form (S.A. as SA), and the UK and UN lists for any name with a letter outside the Latin script. When an OFAC, EU, UK, UN, BIS, or State Department list did settle, only names accounting for every word of the query except legal forms and articles are kept, by spelling, sound, or initial, and, when a strict hit reads as a company, organizations whose whole name is inside the query (Sberbank for Sberbank of Russia), which can be other parties; a hit on another list alone leaves those lists searched in full and narrows only the rest. A name in the Russian alphabet is also compared in Latin letters. fuzzySources names the lists searched for approximate matches. Fuzzy mode searches every selected list that way. Entries that OFAC has removed from its lists come back in ofacRemovals, apart from the hits, when they match strictly (same name, every word, or spacing variant); a removal is not a clearance. Pass one name per call, without titles or job descriptions, since a strict match needs every word. Results are paged: pass nextOffset as offset while hasMore is true. Check sanctions_list_sources for coverage before reading an empty result; a list with no records is not searched. This is a screening aid, not a compliance determination: a hit is a candidate to verify against the official source, and an empty result never means cleared.`,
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
        'Restrict to one entity class, or "any" (default) to screen across all. A class filter excludes records whose known type differs; unknown types remain eligible. It also decides how two letters written apart are read. person: as initials, which find no company by those letters. organization, vessel, or aircraft: as an acronym (B.P. finds BP). any: as an acronym only when the name has a legal form such as Ltd, a word that at least three differently named listed companies have, and fewer people (B.P. Trading), or no other word; otherwise as initials, so set organization for a company typed this way.',
      ),
    matchMode: z
      .enum(['strict', 'fuzzy'])
      .default('strict')
      .describe(
        'Strict (default) finds exact names, then names holding every word or matching the same letters with different spacing, with spellings of one legal form equal (Ltd and Limited). In this mode, lists without a settled match also get approximate matches, as the tool description explains. Fuzzy mode adds a scored similarity and sound pass over every selected list. Either mode can find an organization or untyped listing by its entire name or alias within a longer query when every name word matches exactly and at least one is distinctive; the tool description says when strict mode does.',
      ),
    minScore: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        "Lowest score an approximate hit may have (0–1), in strict mode as well as fuzzy: lower it for loose transliterations, raise it to drop weak matches. Exact and strong hits are unaffected. Defaults to the server's configured floor (0.85 unless changed).",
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
        'Potential matches appear in order of exact, strong, then approximate. In strict mode, once an OFAC, EU, UK, UN, BIS, or State Department list settled, approximate names accounting for the whole query come before organizations named by a part of it. Then, when distinctive, broad, place, and common words mix, approximate hits favor a whole listed name matched exactly, more words first. It must include a distinctive word if present, else a broad word if present, otherwise an exact place, a shared legal form, or two or more words together in order. Next come names that spell every distinct own word of the query (three or more, at least one exact), then names that spell more than half of those words (at least one exact) with at least two exact or near distinctive words, more first, then an organization whose whole name covers under half the query and misses a distinctive word of it, then other names with three or more words paired by spelling (at least one exact), more first. Then comes a whole name of two or more common or broad words together in order, excluding places. Then come more distinctive words, more rare words (distinctive or broad), more exact place words, and a whole name in order. For both distinctive and rare words, exact spellings beat near ones, then looser matches. Next come score, name words matched by spelling or sound (exact before loose), queryTokenCoverage, then fewer tokens matched by sound alone. At the same score, a name that shares only a two-letter acronym comes last beside a rare word. List and entry ID break remaining ties without implying relevance.',
      ),
    ofacRemovals: z
      .array(RemovedNameSchema)
      .optional()
      .describe(
        `Entries that OFAC has removed from its lists and that match strictly: the same name, one holding every word of it, or a spacing variant, never an approximate match. ${REMOVAL_GROUP_TEXT} Exact before strong, then the latest removal first. Absent when none matched, on later pages, when no OFAC list was searched, and when these records are not loaded, which notice says.`,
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
        'fuzzy when every selected list was searched for approximate matches: in fuzzy mode, or in strict mode when no list settled. strict otherwise, even when fuzzySources names lists that were.',
      ),
    fuzzySources: z
      .array(SOURCE_ENUM)
      .optional()
      .describe(
        'The lists searched for approximate matches, in list order; absent when none was. A list with no records can appear here, and notice then says that nothing was searched on it.',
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
        'exact: totalAvailable counts every match. lower_bound: a similarity search ran, which compares a limited pool of names, so more approximate matches may exist; a more distinctive name narrows it.',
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
    ofacRemovalsTotal: z
      .number()
      .optional()
      .describe(
        'How many removed OFAC entries matched. ofacRemovals holds at most limit of them; a more specific name narrows it. Present with ofacRemovals.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        `Guidance when no candidate matched — how to broaden, and what an empty result does NOT mean — when the requested offset sits past the end of the result set, when the fuzzy pass reached its candidate bound and a more distinctive word would narrow it, or when limit was clamped. ${HARVEST_NOTICE_TEXT} uk or un is also named when the page holds a hit from it and an earlier version of this server harvested it, since its entries may be missing name marks. ${REMOVAL_NOTICE_TEXT}`,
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
      recovery: LISTS_NOT_LOADED_RECOVERY,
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
    const removalCoverage = sources.some(isOfacSource) ? await svc.removalCoverage() : undefined;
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
    // Beside the hits and never among them: offset does not page through the group, so
    // it is on the first page alone.
    const removed =
      removalCoverage?.status === 'loaded' && input.offset === 0
        ? await svc.screenRemovedName({
            query: input.name,
            entityType: input.entityType,
            sources,
            limit,
          })
        : undefined;

    const hasMore = input.offset + result.hits.length < result.totalAvailable;
    ctx.enrich({
      normalizedQuery: result.normalizedQuery,
      matchModeUsed: result.modeUsed,
      ...(result.fuzzySources ? { fuzzySources: result.fuzzySources } : {}),
      totalAvailable: result.totalAvailable,
      totalAvailableBasis: result.totalAvailableBasis,
      hasMore,
      ...(hasMore ? { nextOffset: input.offset + result.hits.length } : {}),
      ...(removed?.total ? { ofacRemovalsTotal: removed.total } : {}),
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
      ...regulationNotices(harvestStates, input.offset === 0),
      ...earlierParserNotices(
        harvestStates.filter((state) => shown.has(state.code)),
        'names',
      ),
      ...(removalCoverage
        ? removalNotices(removalCoverage, 'name', {
            removals: removed?.total,
            unfound: !removed?.total && result.hits.every((hit) => hit.matchType === 'approximate'),
          })
        : []),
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
      ...(removed?.total ? { ofacRemovals: removed.matches } : {}),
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
    if (result.ofacRemovals) {
      // The heading of an empty result has no blank line after it, which a paragraph needs.
      if (result.hits.length === 0) lines.push('');
      lines.push(
        ...removalLines(result.ofacRemovals, ({ matchedName, matchedNameType, matchType }) => ({
          type: matchType,
          evidence: `**Matched on:** "${escapeMarkdownInline(matchedName)}" (${matchedNameType})`,
        })),
      );
    }
    lines.push(`> ${result.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
