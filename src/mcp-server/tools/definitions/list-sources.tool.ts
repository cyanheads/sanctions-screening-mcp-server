/**
 * @fileoverview `sanctions_list_sources` — provenance and freshness for any
 * result. Lists the sanctions watchlists and GLEIF datasets currently loaded in
 * the local mirror, each with its record count, source URL, license, and — per
 * sanctions list — its last harvest and the publisher's document date, plus the
 * mirror's readiness + as-of timestamp and a refresh that is running or failed,
 * and how much of the record of entries OFAC has removed is loaded.
 * Lets an agent judge staleness before trusting (or distrusting) a screen. The
 * payload comes from the shared `buildSourcesPayload()`, which
 * `sanctions://sources` serves unchanged.
 * @module mcp-server/tools/definitions/list-sources.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getScreeningService } from '@/services/screening/screening-service.js';
import { SOURCE_CODES } from '@/services/screening/types.js';
import {
  buildSourcesPayload,
  EXCEPTIONS_LOAD_TEXT,
  GLEIF_RELOAD_TEXT,
  LISTS_TEXT,
  REMOVALS_NOT_LOADED_TEXT,
} from './_shared.js';

/** A refresh as `lastRefresh` carries it: running, or failed. */
const LastRefreshSchema = z
  .discriminatedUnion('status', [
    z
      .object({
        status: z
          .literal('in_progress')
          .describe(
            'A sanctions refresh is running, until its index rebuild commits — or was killed before it finished, which reads the same way.',
          ),
        startedAt: z
          .string()
          .optional()
          .describe('When the running refresh started (UTC ISO 8601).'),
      })
      .describe('A sanctions refresh that is running.'),
    z
      .object({
        status: z.literal('error').describe('The last sanctions refresh failed.'),
        startedAt: z
          .string()
          .optional()
          .describe('When the failed refresh started (UTC ISO 8601).'),
        failedSources: z
          .array(z.enum(SOURCE_CODES))
          .optional()
          .describe(
            "The lists whose harvest failed in that refresh, in list order; each keeps any earlier lastHarvestedAt and publishedAt. Empty when the run recorded its lists' outcomes and none failed: it stopped for another reason (cancelled or out of time). Absent when no list's outcome is recorded for that run — one an earlier server version made, one that stopped before any list finished, or one whose index rebuild failed — so which lists failed is unknown.",
          ),
      })
      .describe('A sanctions refresh that failed.'),
  ])
  .optional()
  .describe(
    'The last sanctions refresh, present only while one is running (in_progress) or after one failed (error); absent before any refresh and once the last one succeeded. While a refresh runs, each list keeps the values of the last run that finished it.',
  );

/** One payload `lastRefresh`. */
type LastRefresh = NonNullable<z.infer<typeof LastRefreshSchema>>;

/** The `format()` line for a running or failed refresh. `asOf` is the payload's `sanctionsAsOf`. */
function lastRefreshLine(refresh: LastRefresh, asOf: string | undefined): string {
  const started = refresh.startedAt ? `, started ${refresh.startedAt}` : '';
  switch (refresh.status) {
    case 'in_progress':
      return `**Last sanctions refresh:** in_progress${started} — each list below shows its last finished harvest until this run ends; a run killed before it finished also reads as in_progress.`;
    case 'error': {
      const failed = refresh.failedSources;
      const which =
        failed === undefined
          ? "no list's outcome is recorded for this run, so which lists failed is unknown."
          : failed.length === 0
            ? "no list's harvest failed: the run stopped before it finished (cancelled or out of time), and a list whose last harvest is earlier than that start was not refreshed by it."
            : `the harvest failed for ${failed.map((code) => `\`${code}\``).join(', ')}; each keeps any earlier harvest below.`;
      return `**Last sanctions refresh:** error${started} — ${which} ${asOf ? 'sanctionsAsOf stays at the last refresh in which every list harvested.' : 'No refresh has harvested every list yet, so there is no sanctionsAsOf.'}`;
    }
    default: {
      const unreachable: never = refresh;
      throw new Error(`Unknown refresh status ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * The tool's output schema — named so `buildSourcesPayload()` can type the payload
 * it builds against exactly the fields declared here.
 */
export const SourcesPayloadSchema = z.object({
  coverageNotice: z
    .string()
    .optional()
    .describe(
      'Lists that hold no records, so nothing is searched on them, and lists that kept entries their latest document leaves out, so a match may be an earlier copy under another ID or a party no longer listed. Absent when there are neither.',
    ),
  sanctionsReady: z
    .boolean()
    .describe(
      'True once the lists can be screened: a refresh has loaded every list, or every one but eu_833, ca, ca_terror, dhs_uflpa, dod_1260h, fincen_sm, or mdb_debarred. coverageNotice names a list that holds no records.',
    ),
  sanctionsAsOf: z
    .string()
    .optional()
    .describe(
      "ISO 8601 timestamp of the last completed sanctions sync — the last refresh in which every list harvested. Absent until one has, even when sanctionsReady is true. A list that harvested in a later, partly failed refresh carries a later lastHarvestedAt; neither is a publisher's date.",
    ),
  lastRefresh: LastRefreshSchema,
  leiReady: z
    .boolean()
    .describe('True once the GLEIF (LEI) mirror has completed at least one full sync.'),
  leiAsOf: z
    .string()
    .optional()
    .describe('ISO 8601 timestamp of the last completed GLEIF sync, when available.'),
  reportingExceptionsLoaded: z
    .boolean()
    .describe(
      'Whether GLEIF reporting exceptions are loaded. When false, sanctions_trace_ownership reads a parent level with no published relationship as unknown.',
    ),
  alternateNamesIndexed: z
    .boolean()
    .describe(
      'Whether sanctions_resolve_entity can search previous, trading, alternative-language, and transliterated names. When false it searches legal names only. Says nothing while leiReady is false.',
    ),
  entityStatusLoaded: z
    .boolean()
    .describe(
      'Whether entity status and successors are loaded for every GLEIF company. When false, some records lack them: each says so in its own entityStatusLoaded.',
    ),
  sources: z
    .array(
      z
        .object({
          code: z.string().describe('Source code (ofac_sdn, eu, …, or gleif).'),
          label: z.string().describe('Human-readable source name.'),
          recordCount: z
            .number()
            .describe(
              'Records currently loaded for this source — for gleif, Level 1 entity records.',
            ),
          relationshipCount: z
            .number()
            .optional()
            .describe(
              'GLEIF Level 2 relationships loaded, the links that sanctions_trace_ownership follows (gleif only).',
            ),
          reportingExceptionCount: z
            .number()
            .optional()
            .describe(
              'GLEIF reporting-exception records loaded (gleif only). Absent when the dataset has never been loaded — never read as zero.',
            ),
          lastHarvestedAt: z
            .string()
            .optional()
            .describe(
              "When this list's last successful harvest completed (UTC ISO 8601; every source but gleif). When fromLocalCopy is true, this is the local file's modification time (clamped at harvest time) rather than when the refresh ran. Absent until this server records a successful harvest of the list — so on a mirror an earlier server version wrote, until its next refresh — which means unknown, not stale. sanctionsAsOf is the mirror-wide value, not this list's.",
            ),
          fromLocalCopy: z
            .literal(true)
            .optional()
            .describe(
              "True when this list's stored entries were harvested from an operator-supplied local file copy, whose lastHarvestedAt is the file's modification time (clamped at harvest time). Absent when harvested over HTTP or when no harvest is recorded.",
            ),
          publishedAt: z
            .string()
            .optional()
            .describe(
              "The date the publisher put on the document that harvest read, ISO 8601 at the precision and offset published (a date-only value stays YYYY-MM-DD): OFAC DateOfIssue, EU generationDate, UK DateGenerated, UN dateGenerated, each CSL list's source_last_updated, the date of the consolidated text of eu_833, the day up to which the regulation behind ca_terror is consolidated, the page date of dhs_uflpa, and the latest notice read for dod_1260h. It dates the document, not the last change to the list's content: some publishers move it when nothing in the list changed (the UN file is regenerated daily), and amendments to eu_833 after its date are missing until the next text. Absent with lastHarvestedAt, or when the document carried no date this server reads.",
            ),
          newerRegulations: z
            .object({
              checkedAt: z
                .string()
                .describe(
                  'When they were last looked up (UTC ISO 8601). A look-up that fails changes neither this nor the regulations found before it.',
                ),
              regulations: z
                .array(
                  z
                    .object({
                      number: z.string().describe('The regulation as it is cited, e.g. 2026/2829.'),
                      publishedOn: z
                        .string()
                        .describe('The day the Official Journal published it, YYYY-MM-DD.'),
                      url: z.string().describe('The regulation on EUR-Lex.'),
                    })
                    .describe('One EU sanctions regulation.'),
                )
                .describe(
                  "Those found, earliest first. Empty when none was found. There can be more, since the Publications Office's answers sometimes leave acts out.",
                ),
            })
            .optional()
            .describe(
              'EU sanctions regulations published after the day of publishedAt, so nothing they change is in the stored list (eu only). Many change entries, or only articles, and add nobody: read the regulation itself. Those that amend Regulation 833/2014 are left out, since eu_833 is that list. Absent until a look-up has finished, which means unknown, not none.',
            ),
          url: z
            .string()
            .describe(
              'Upstream URL the mirror harvests this source from, as configured — for gleif, the golden-copy API base. Where the operator keeps a local copy, the address of the publisher.',
            ),
          license: z.string().describe('Redistribution license / terms for this source.'),
        })
        .describe(
          "One supported source with current mirrored count, provenance, and license, and for a screened list its last harvest and that document's date. A list with no records is not loaded.",
        ),
    )
    .describe(
      "All supported sources, the screened lists then the GLEIF dataset. coverageNotice names those with nothing loaded or with withheld removals. A miss says nothing of what a list leaves out: restrictions on many lists, eu_833 and the OFAC, EU, and UK sanctions among them, also reach companies that a listed party owns, named there or not; eu_833 leaves out parties that the regulation names only in an article, such as the Russian Direct Investment Fund; ca holds the listings under Canada's two autonomous sanctions acts, not its United Nations measures; ca_terror comes from a consolidated text that a new listing can take weeks to reach; mdb_debarred leaves out other banks' debarments of a year or less, those the IDB does not enforce, and every other bank, and keeps an entry whose end date has passed; fincen_sm leaves out rescinded measures, affiliates named only in an order, and measures against a country or a class of transactions.",
    ),
  ofacRemovals: z
    .object({
      loaded: z.boolean().describe('Whether any OFAC change file has been read.'),
      recordCount: z
        .number()
        .describe('Removed entries that a screen can return: those that no OFAC list holds now.'),
      coversFrom: z
        .string()
        .optional()
        .describe(
          'Date of the earliest change file read, YYYY-MM-DD: an entry removed before then is not here. Absent when loaded is false.',
        ),
      coversThrough: z
        .string()
        .optional()
        .describe('Date of the latest change file read, YYYY-MM-DD. Absent when loaded is false.'),
      lastCheckedAt: z
        .string()
        .optional()
        .describe(
          "When OFAC's archive was last checked for new change files (UTC ISO 8601). When it is earlier than an OFAC list's lastHarvestedAt, a newer removal can be missing. Absent when loaded is false.",
        ),
      unreadFiles: z
        .number()
        .optional()
        .describe(
          'Change files in the archive that have not been read yet, so their removals are missing. Absent when loaded is false.',
        ),
      url: z.string().describe("Base URL of OFAC's change-file archive, as configured."),
      license: z.string().describe('Redistribution license / terms for the change files.'),
    })
    .describe(
      "The record of entries OFAC has removed, read from OFAC's change files. loaded false means a removed entry looks the same as one never listed.",
    ),
});

/** The `format()` line for the regulations newer than the `eu` file, for a harvested list. */
function newerRegulationsLine(
  newer: z.infer<typeof SourcesPayloadSchema>['sources'][number]['newerRegulations'],
): string {
  const label = '**EU sanctions regulations published after this document:**';
  if (!newer) return `${label} unknown, no look-up for them has finished`;
  const checked = `last looked up ${newer.checkedAt}`;
  if (newer.regulations.length === 0) return `${label} none found, ${checked}`;
  const named = newer.regulations.map(
    ({ number, publishedOn, url }) => `${markdownLink(number, url)} (${publishedOn})`,
  );
  return `${label} at least ${named.length}, ${checked}: ${named.join(', ')}`;
}

export const listSourcesTool = tool('sanctions_list_sources', {
  title: 'sanctions-screening-mcp-server: list sources',
  description: `Report which lists (${LISTS_TEXT}) and which GLEIF company data are loaded, how many records each holds, and how current it is. Call it before treating an empty result as meaningful, and for the dates to cite with any result. lastHarvestedAt is when this server last read a list; publishedAt is the date the publisher put on that document, which does not show when the list last changed. coverageNotice names lists with nothing loaded or with withheld removals, and lastRefresh a refresh that is running or failed, with the lists that failed. ofacRemovals says whether the entries OFAC has removed are loaded, and the dates they cover. Also gives each source's URL and license. Attribution: each license says how to credit its source; UK data is under the Open Government Licence v3.0; BIS and State CSL data is supplied by the International Trade Administration under its published terms. This product uses the International Trade Administration’s Data API but is not endorsed or certified by the International Trade Administration.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: z.object({}),
  output: SourcesPayloadSchema,

  async handler(_input, ctx) {
    const payload = await buildSourcesPayload(getScreeningService());
    ctx.log.debug('Listed sources', {
      sanctionsReady: payload.sanctionsReady,
      leiReady: payload.leiReady,
    });
    return payload;
  },

  format: (r) => {
    const lines = ['# Loaded sources', ''];
    if (r.coverageNotice) lines.push(`**Coverage:** ${r.coverageNotice}`, '');
    lines.push(
      `**Sanctions mirror:** ${r.sanctionsReady ? 'ready' : 'NOT ready'}${r.sanctionsAsOf ? ` (as of ${r.sanctionsAsOf})` : ''}`,
    );
    if (r.lastRefresh) lines.push(lastRefreshLine(r.lastRefresh, r.sanctionsAsOf));
    const listRows = r.sources.filter((s) => s.code !== 'gleif');
    const unrecorded = listRows.filter((s) => s.lastHarvestedAt === undefined);
    if (unrecorded.length > 0) {
      const which =
        unrecorded.length === listRows.length
          ? 'any list'
          : unrecorded.map((s) => `\`${s.code}\``).join(', ');
      lines.push(
        `**Per-list harvest:** not recorded yet for ${which} — this server records a list's harvest time and document date from its next successful harvest on, so an absent date is unknown, not old. sanctionsAsOf dates the whole mirror, not any one list.`,
      );
    }
    lines.push(
      `**GLEIF mirror:** ${r.leiReady ? 'ready' : 'NOT ready'}${r.leiAsOf ? ` (as of ${r.leiAsOf})` : ''}`,
    );
    if (!r.reportingExceptionsLoaded) {
      lines.push(
        `**GLEIF reporting exceptions:** not loaded — ownership traces read an unpublished parent as unknown.${r.leiReady ? ` ${EXCEPTIONS_LOAD_TEXT}` : ''}`,
      );
    }
    lines.push(
      !r.leiReady
        ? `**GLEIF alternate-name index:** none yet — the GLEIF mirror has never completed a load. It needs ${GLEIF_RELOAD_TEXT}.`
        : r.alternateNamesIndexed
          ? '**GLEIF alternate-name index:** built'
          : `**GLEIF alternate-name index:** not built — sanctions_resolve_entity searches legal names only, so a company cannot be found by a trading, previous, alternative-language, or transliterated name. It needs ${GLEIF_RELOAD_TEXT}.`,
    );
    if (r.leiReady) {
      lines.push(
        r.entityStatusLoaded
          ? '**GLEIF entity status and successors:** loaded for every entity in the last full GLEIF load'
          : `**GLEIF entity status and successors:** not loaded for every entity — a record without them says so in its own entityStatusLoaded. Loading them all needs ${GLEIF_RELOAD_TEXT}.`,
      );
    }
    lines.push('');
    for (const s of r.sources) {
      lines.push(`### ${s.label} (\`${s.code}\`)`);
      const records =
        s.relationshipCount === undefined
          ? `${s.recordCount}`
          : `${s.recordCount} Level 1 entities · ${s.relationshipCount} Level 2 relationships`;
      lines.push(`**Records:** ${records} | **License:** ${s.license}`);
      if (s.code !== 'gleif') {
        lines.push(
          s.lastHarvestedAt === undefined
            ? '**Last harvested:** not recorded'
            : `**Last harvested:** ${s.lastHarvestedAt}${s.fromLocalCopy ? ' (from a local copy)' : ''} | **Document date:** ${s.publishedAt ?? 'none read from the document'}`,
        );
      }
      if (s.newerRegulations || (s.code === 'eu' && s.lastHarvestedAt !== undefined)) {
        lines.push(newerRegulationsLine(s.newerRegulations));
      }
      if (s.reportingExceptionCount !== undefined) {
        lines.push(`**Reporting exceptions:** ${s.reportingExceptionCount}`);
      }
      lines.push(`**Source:** ${markdownLink(s.url, s.url)}`);
      lines.push('');
    }
    const removals = r.ofacRemovals;
    lines.push(
      '### Entries OFAC has removed',
      `**Records:** ${removals.recordCount} | **License:** ${removals.license}`,
      removals.loaded
        ? `**Covers:** ${removals.coversFrom} to ${removals.coversThrough} | **Last checked:** ${removals.lastCheckedAt} | **Unread change files:** ${removals.unreadFiles}`
        : `**Not loaded**${r.sanctionsReady ? ` — ${REMOVALS_NOT_LOADED_TEXT}` : ''}`,
      `**Source:** ${markdownLink(removals.url, removals.url)}`,
      '',
    );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
