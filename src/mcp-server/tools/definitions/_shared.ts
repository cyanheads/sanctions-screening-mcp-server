/**
 * @fileoverview Shared constants for the sanctions screening surface, used by
 * tools and by the URI resources that mirror them. The decision-support caveat
 * is load-bearing — it appears in every screening tool's output so a consuming
 * model cannot present a fuzzy hit as a verdict. The sources payload is built
 * here, once, so `sanctions_list_sources` and `sanctions://sources` serve the
 * same object and cannot drift apart as sources are added or licenses change.
 * What is said of the entries OFAC has removed is here too: their fields, how
 * they print, and what the records behind them cannot show.
 * @module mcp-server/tools/definitions/_shared
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { DEFAULT_SOURCE_URLS, getServerConfig } from '@/config/server-config.js';
import { isLocalCopy } from '@/services/screening/document-ingest.js';
import { regulationNumber, regulationUrl } from '@/services/screening/eu-regulations.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';
import {
  regulationNotices,
  type SourceHarvestState,
  standingNotices,
  withheldNotices,
} from '@/services/screening/source-harvest.js';
import {
  entryIdCanChange,
  isOfacSource,
  type OfacSource,
  type RemovalCoverage,
  type RemovedEntry,
  SOURCE_CODES,
  SOURCE_LABELS,
  type SourceCode,
  UNKNOWN_NAME_TYPE,
} from '@/services/screening/types.js';
import type { SourcesPayloadSchema } from './list-sources.tool.js';

/**
 * The decision-support caveat carried in every screening tool's output. States
 * the three load-bearing facts: results are potential matches to verify, a hit
 * is not a finding of fact, and an empty result is not a clearance.
 */
export const SCREENING_CAVEAT =
  'Screening aid, not a compliance determination. Results are potential matches to verify against the official source — a hit is not a finding of fact, and an empty result is not a clearance. Real sanctions compliance is a legal process this server feeds, not one it performs. Check sanctions_list_sources for coverage: a list with no records is not loaded and was not screened. Verify CSL export-control entries against agency lists and Federal Register publications. This product uses the International Trade Administration’s Data API but is not endorsed or certified by the International Trade Administration.';

/** A `mirror` command as someone types it, for an npm install and for the image or a clone. */
const mirrorCommand = (action: 'init' | 'refresh'): string =>
  `npx -y @cyanheads/sanctions-screening-mcp-server mirror ${action} (in the Docker image or a clone: bun run mirror:${action})`;

/**
 * The `mirror_not_ready` recovery wherever the lists are read. The caller often
 * cannot run a command on the server, so each text says who has to.
 */
export const LISTS_NOT_LOADED_RECOVERY = `The lists have never finished loading here, and only whoever runs this server can load them, with ${mirrorCommand('init')}. Set SANCTIONS_INIT_SKIP_GLEIF=1 to load the lists alone; without it the command also loads the GLEIF company data, which takes hours. Call again once sanctions_list_sources reports sanctionsReady true.`;

/** The `mirror_not_ready` recovery wherever GLEIF is read. */
export const GLEIF_NOT_LOADED_RECOVERY = `The GLEIF company data has never finished loading here, and only whoever runs this server can load it, with ${mirrorCommand('init')}, which takes hours. sanctions_screen_name and sanctions_screen_identifier do not need it. Call again once sanctions_list_sources reports leiReady true.`;

/** What brings a loaded GLEIF mirror the fields and names an earlier release did not store. */
export const GLEIF_RELOAD_TEXT = `a full GLEIF load, which takes hours and which whoever runs this server starts with ${mirrorCommand('init')}`;

/** What loads GLEIF reporting exceptions a mirror was never given. */
export const EXCEPTIONS_LOAD_TEXT = `Whoever runs this server loads them with ${mirrorCommand('refresh')}, or with mirror init if that command asks for it.`;

/** What is missing while OFAC's removal records are not loaded, and what loads them. */
export const REMOVALS_NOT_LOADED_TEXT = `an entry that OFAC listed and later removed looks the same as one it never listed. Whoever runs this server can load them with ${mirrorCommand('refresh')}.`;

/**
 * The most characters and words `sanctions_screen_name` and
 * `sanctions_resolve_entity` match on. A fuzzy pass makes index lookups per
 * distinct word and scores every pooled candidate against every word, so its
 * work grows with the name. The longest
 * published sanctions name is 245 characters and 34 words. Checked in the
 * handlers rather than as a schema `.max()`, which would change the input schema
 * clients already validate against.
 */
export const MAX_NAME_CHARS = 1024;
/** See {@link MAX_NAME_CHARS}. */
export const MAX_NAME_WORDS = 64;

/** Render raw notice text as a Markdown blockquote without interpreting its markup. */
export function renderNotice(notice: string | undefined): string {
  return escapeMarkdownInline(notice ?? '')
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/** What every `notice` over the lists says beside its own guidance, on hits as on empty results. */
export const HARVEST_NOTICE_TEXT =
  'It also names each list searched whose latest refresh did not complete, that has no recorded harvest, that has no stored entries, or that kept entries its latest document leaves out, whether or not anything matched. Where eu is covered, a first page also says how many EU sanctions regulations are known to be published after the day of the file it was read from, and sanctions_list_sources names them. The absence of that sentence does not show that the file is current.';

/** {@link HARVEST_NOTICE_TEXT}, where the result shows fields an earlier release may not have read. */
export const HARVEST_AND_PARSER_NOTICE_TEXT = `${HARVEST_NOTICE_TEXT} A list last harvested by an earlier version of this server is named with the fields its entries may be missing.`;

/** The lists a screen or a browse covers, by what they restrict. */
export const LISTS_TEXT =
  "OFAC, EU, UK, UN, BIS, State Department, and Canadian sanctions and export controls, the terrorist entities listed under Canada's Criminal Code, EU Regulation 833/2014, UFLPA, Section 1260H, FinCEN special measures, and development-bank debarments";

/** What a `program` field holds, which on some lists is no program. */
export const PROGRAM_TEXT =
  'What the list published the entry under: a sanctions program or regime, or a measure, section, country, or debarring body. On fincen_sm it is the published stage of the rulemaking, not whether the measure is in effect. Absent when unpublished.';

/** Said wherever an entry ID is described or asked for: {@link entryIdCanChange}, in words. */
export const ENTRY_ID_TEXT =
  'On every list but ofac_*, eu, uk, un, and ca_terror, an entry ID can change when the record is edited.';

/** The `designation_not_found` hint where {@link entryIdCanChange}: an old ID reads as an unknown one. */
const CHANGED_ID_HINT =
  'An entry ID on this list can change when the record is edited, so a miss does not show a delisting. Screen the name again with sanctions_screen_name, which returns the sourceEntryId each hit is stored under.';

/**
 * An entry OFAC has removed, as every surface that returns one describes it. A screen
 * adds how the entry matched. OFAC marks a deleted duplicate as it marks a delisting,
 * so every text here says that an entry was removed, never a party.
 */
export const RemovedEntrySchema = z.object({
  sourceEntryId: z
    .string()
    .describe(
      "OFAC's entry ID for the removed entry. A party that OFAC lists again can have a new one.",
    ),
  sources: z
    .array(z.enum(['ofac_sdn', 'ofac_consolidated']))
    .describe(
      'The searched OFAC lists the entry was removed from. ofac_consolidated is any OFAC list other than the SDN List.',
    ),
  entityType: z
    .enum(['person', 'organization', 'vessel', 'aircraft', 'unknown'])
    .describe('Entity classification as published by OFAC.'),
  primaryName: z.string().describe('Primary name of the entry when it was removed.'),
  program: z
    .string()
    .optional()
    .describe(
      'The sanctions programs the entry was listed under when it was removed, several joined with ", ".',
    ),
  designationDate: z
    .string()
    .optional()
    .describe('When OFAC put the entry on the list, YYYY-MM-DD.'),
  removalDate: z
    .string()
    .describe(
      "The date of the OFAC publication that removed the entry, YYYY-MM-DD. It is OFAC's publication date, not a legal effective date.",
    ),
  changeFileUrl: z
    .string()
    .describe('The OFAC change file that removed the entry: the official record to check.'),
});

type RemovedEntryOutput = z.infer<typeof RemovedEntrySchema>;

/** What the description of `ofacRemovals` says on every screen, after which entries match and before when it is absent. */
export const REMOVAL_GROUP_TEXT =
  "They are not listed now and are not counted in hits. A removal is not a clearance: OFAC also removes duplicate entries and lists some parties again, so the party can be listed under another entry ID or on another list. Covers OFAC removals published since 26 September 2022 only; no other list's removals are recorded.";

/** What a screen's `notice` says of the removals behind it: {@link removalNotices}, in words. */
export const REMOVAL_NOTICE_TEXT =
  "When an OFAC list was searched, it also says how to read ofacRemovals, and when OFAC's removal records are not loaded, not all read, or older than the lists.";

/** What a result owes a caller about the records its removals come from, when they cannot show every one. */
function removalCoverageNotices(coverage: RemovalCoverage): string[] {
  if (coverage.status === 'not_loaded') {
    return [`OFAC's removal records are not loaded here, so ${REMOVALS_NOT_LOADED_TEXT}`];
  }
  const { behind, filesListed, filesUnread, lastCheckedAt } = coverage;
  return [
    ...(filesUnread > 0
      ? [
          `${filesUnread.toLocaleString('en-US')} of ${filesListed.toLocaleString('en-US')} OFAC change files ${filesUnread === 1 ? 'has' : 'have'} not been read yet, so some OFAC removals may not be shown.`,
        ]
      : []),
    ...(behind
      ? [
          `OFAC's removal records were last checked ${lastCheckedAt.slice(0, 10)}, so a removal published since then is not shown.`,
        ]
      : []),
  ];
}

/**
 * What a screen over an OFAC list says of OFAC's removals, after its other notices:
 * how to read the group when it holds one, what the records cannot show, and, when
 * something searched for is `unfound`, matched exactly by no listed entry and by no
 * removal, which removals were never looked for. `removals` is undefined where none
 * were looked for: on a later page, or with no records loaded.
 */
export function removalNotices(
  coverage: RemovalCoverage,
  screened: 'identifier' | 'name',
  { removals, unfound }: { removals: number | undefined; unfound: boolean },
): string[] {
  const said = [
    ...(removals
      ? [
          "ofacRemovals holds entries that OFAC has removed from its lists; hits does not count them. A removal is not a clearance. OFAC also removes duplicate entries, and lists some parties again under a new entry ID, so check hits and screen the party's other names before reading it as delisted.",
        ]
      : []),
    ...removalCoverageNotices(coverage),
  ];
  if (coverage.status === 'not_loaded' || removals === undefined || !unfound) return said;
  const start = `OFAC's removal records start on ${coverage.coversFrom}`;
  return [
    ...said,
    screened === 'name'
      ? `${start} and are never searched for approximate matches, so an entry removed before then is not shown, and one under another spelling may not be.`
      : `${start}, so an entry removed before then is not shown.`,
  ];
}

/**
 * The entries OFAC has removed as `format()` shows them, below the hits and apart from
 * them. `matchOf` says how one matched, as Markdown the caller has escaped, and the
 * match type its heading carries, if it has one.
 */
export function removalLines<Removal extends RemovedEntryOutput>(
  removals: readonly Removal[],
  matchOf: (removal: Removal) => { evidence: string; type?: string },
): string[] {
  const esc = escapeMarkdownInline;
  return [
    `**${removals.length} ${removals.length === 1 ? 'entry' : 'entries'} OFAC has removed** — not listed now, and not counted as a match:\n`,
    ...removals.flatMap((removal) => {
      const { evidence, type } = matchOf(removal);
      const from = removal.sources.map((code) => `${SOURCE_LABELS[code]} (\`${code}\`)`).join(', ');
      return [
        `### ${esc(removal.primaryName)} — ${type ? `${type} · ` : ''}removed ${esc(removal.removalDate)}`,
        `**Removed from:** ${from} | **Entry ID:** ${esc(removal.sourceEntryId)} | **Type:** ${removal.entityType}`,
        evidence,
        ...(removal.program ? [`**Program:** ${esc(removal.program)}`] : []),
        ...(removal.designationDate ? [`**Designated:** ${esc(removal.designationDate)}`] : []),
        `**Change file:** ${markdownLink(removal.changeFileUrl, removal.changeFileUrl)}`,
        '',
      ];
    }),
  ];
}

/** A list as a sentence names it: `a, b, and c`. */
export const inWords = new Intl.ListFormat('en', { type: 'conjunction' });

/** `designation_not_found` data: a hint that replaces the declared recovery, and the removal that explains the miss. */
interface NotFoundData extends Record<string, unknown> {
  recovery?: { hint: string };
  removal?: RemovedEntry & { sameNameEntries?: { source: SourceCode; sourceEntryId: string }[] };
}

/**
 * Why an OFAC list does not hold `entryId`, as far as the mirror knows: OFAC removed
 * the entry, or has it on its other list, or neither. Only an OFAC list can say, since
 * no other list's removals are recorded.
 */
async function ofacMiss(
  svc: ScreeningService,
  source: OfacSource,
  entryId: string,
): Promise<{ data: NotFoundData; says: string[] }> {
  // Before the lookups, so a refresh that ends in between leaves a sentence too many, not one too few.
  const coverage = await svc.removalCoverage();
  const removed = await svc.getRemoval(entryId);
  if (removed) {
    const { removal, sameName } = removed;
    const { changeFileUrl, designationDate, entityType, primaryName, program } = removal;
    const details = [
      primaryName,
      `type ${entityType}`,
      ...(program ? [`program ${program}`] : []),
      ...(designationDate ? [`designated ${designationDate}`] : []),
    ].join(', ');
    const listed = sameName.map((entry) => `${entry.source} ${entry.sourceEntryId}`);
    return {
      data: {
        recovery: {
          hint: `A removal is not a clearance: OFAC also removes duplicate entries and lists some parties again, so the party can be listed under another entry ID. Screen its names with sanctions_screen_name, and check the removal in ${changeFileUrl}.`,
        },
        removal: { ...removal, ...(sameName.length > 0 ? { sameNameEntries: sameName } : {}) },
      },
      says: [
        `OFAC removed entry ${removal.sourceEntryId} (${details}) from ${inWords.format(removal.sources)} on ${removal.removalDate}.`,
        ...(listed.length > 0
          ? [
              `OFAC now lists the same name under ${inWords.format(listed)}, ${listed.length === 1 ? 'which' : 'each of which'} can be the same party or a namesake.`,
            ]
          : []),
      ],
    };
  }
  const other = source === 'ofac_sdn' ? 'ofac_consolidated' : 'ofac_sdn';
  const elsewhere = await svc.resolveDesignation(other, entryId);
  if (elsewhere.kind === 'found') {
    return {
      data: { recovery: { hint: `Call again with source ${other}.` } },
      says: [`Entry ${elsewhere.designation.sourceEntryId} is on ${other}, not on ${source}.`],
    };
  }
  return {
    data: {},
    says: [
      ...(coverage.status === 'loaded'
        ? [`OFAC's removal records, which start on ${coverage.coversFrom}, hold no such entry.`]
        : []),
      ...removalCoverageNotices(coverage),
    ],
  };
}

/**
 * The `designation_not_found` failure of `sanctions_get_designation` and its
 * resource: a message that says what became of an OFAC entry ({@link ofacMiss}), when
 * the list searched is not current, and which newer regulations `eu` does not reflect,
 * and a hint in place of the declared recovery
 * where the miss calls for another step. None of it lets a miss read as a delisting
 * where the mirror cannot show one. Entries a list kept qualify a match, not a miss,
 * so they go unmentioned here.
 */
export async function designationNotFound(
  svc: ScreeningService,
  source: SourceCode,
  entryId: string,
  states: readonly SourceHarvestState[],
): Promise<{ data: NotFoundData; message: string }> {
  const harvest = standingNotices(states);
  const { data, says } = isOfacSource(source)
    ? await ofacMiss(svc, source, entryId)
    : {
        data: entryIdCanChange(source) ? { recovery: { hint: CHANGED_ID_HINT } } : {},
        says: [],
      };
  return {
    data,
    message: [
      `No ${source} designation with entry ID, reference number, or UN reference number "${entryId}".`,
      ...says,
      ...harvest,
      ...regulationNotices(states),
      ...(harvest.length > 0 && !data.removal ? ['This miss does not show a delisting.'] : []),
    ].join(' '),
  };
}

/** Redistribution terms per sanctions source, surfaced for attribution. */
export const SOURCE_LICENSES: Record<SourceCode, string> = {
  ofac_sdn: 'US Government public domain',
  ofac_consolidated: 'US Government public domain',
  eu: 'Reuse permitted with acknowledgement of the source: © European Union',
  uk: 'Open Government Licence v3.0 (attribution required)',
  un: 'Freely redistributable',
  bis_el: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  bis_dpl: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  bis_uvl: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  bis_meu: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  state_dtc: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  state_acn: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  eu_833:
    'CC BY 4.0: © European Union, https://eur-lex.europa.eu. This server divided the annexes into entries. Only the Official Journal of the European Union is authentic',
  ca: 'Open Government Licence – Canada: Contains information licensed under the Open Government Licence – Canada.',
  ca_terror:
    'Open Government Licence – Canada: Contains information licensed under the Open Government Licence – Canada.',
  dhs_uflpa: 'US Government public domain',
  dod_1260h: 'US Government public domain',
  fincen_sm: 'US Government public domain',
  mdb_debarred:
    'CC BY 4.0: Inter-American Development Bank, et al. (2026). Dataset of Sanctioned firms and individuals. IDB Open Data. https://doi.org/10.60966/7pfpgt0f. This server divided some titles into names and numbers',
};

/** GLEIF golden copy is CC0 — cited but no attribution required. */
const GLEIF_LICENSE = 'CC0 1.0 Universal (public domain)';

/** Display label for the synthetic GLEIF row in the sources listing. */
const GLEIF_SOURCE_LABEL = 'GLEIF LEI (Level 1 entities + Level 2 ownership)';

/**
 * The upstream URL each sanctions source is harvested from. Read from config
 * rather than a static table so an operator's own mirror endpoint is what gets
 * reported, not always the public default. A local copy's path says nothing to a
 * caller, so the publisher's address stands in for it.
 */
export function sourceUrls(): Record<SourceCode, string> {
  const cfg = getServerConfig();
  const orPublished = (configured: string, published: string) =>
    isLocalCopy(configured) ? published : configured;
  return {
    ofac_sdn: cfg.ofacSdnUrl,
    ofac_consolidated: cfg.ofacConsolidatedUrl,
    eu: cfg.euFsfUrl,
    uk: cfg.ukSanctionsUrl,
    un: cfg.unScUrl,
    bis_el: cfg.cslUrl,
    bis_dpl: cfg.cslUrl,
    bis_uvl: cfg.cslUrl,
    bis_meu: cfg.cslUrl,
    state_dtc: cfg.cslUrl,
    state_acn: cfg.cslUrl,
    eu_833: orPublished(cfg.euPublicationsBaseUrl, DEFAULT_SOURCE_URLS.euPublicationsBase),
    ca: orPublished(cfg.caSanctionsUrl, DEFAULT_SOURCE_URLS.caSanctions),
    ca_terror: orPublished(cfg.caTerrorUrl, DEFAULT_SOURCE_URLS.caTerror),
    dhs_uflpa: orPublished(cfg.dhsUflpaUrl, DEFAULT_SOURCE_URLS.dhsUflpa),
    dod_1260h: orPublished(cfg.dod1260hUrl, DEFAULT_SOURCE_URLS.dod1260h),
    fincen_sm: orPublished(cfg.fincenSmUrl, DEFAULT_SOURCE_URLS.fincenSm),
    mdb_debarred: orPublished(cfg.mdbDebarredUrl, DEFAULT_SOURCE_URLS.mdbDebarred),
  };
}

/** The provenance payload: `sanctions_list_sources`' output, served unchanged by `sanctions://sources`. */
export type SourcesPayload = z.infer<typeof SourcesPayloadSchema>;

/**
 * Build the whole sources payload: one row per sanctions list, then the GLEIF
 * row, plus each mirror's readiness and freshness, whether GLEIF reporting
 * exceptions are loaded, whether the GLEIF alternate-name index is built, and
 * whether the last full GLEIF load wrote entity status and successors. A
 * sanctions row carries its list's last recorded harvest and document date
 * only once one is recorded, `eu` the regulations newer than its document only once a
 * look-up for them has finished, and `lastRefresh` appears only while a refresh is
 * running or after one failed. `ofacRemovals` dates and counts its record only once
 * some of it is loaded. Every URL is the configured one, reported as is.
 */
export async function buildSourcesPayload(svc: ScreeningService): Promise<SourcesPayload> {
  const [
    counts,
    sanctions,
    lei,
    alternateNamesIndexed,
    entityStatusLoaded,
    removals,
    removalCount,
  ] = await Promise.all([
    svc.sourceCounts(),
    svc.sanctionsReadiness(),
    svc.leiReadiness(),
    svc.leiNamesIndexed(),
    svc.leiEntityStatusLoaded(),
    svc.removalCoverage(),
    svc.removalCount(),
  ]);
  const urlFor = sourceUrls();
  const unloaded = counts.filter(({ recordCount }) => recordCount === 0).map(({ code }) => code);
  const coverage = [
    ...(unloaded.length > 0
      ? [
          `No records are loaded for ${unloaded.join(', ')}, so nothing here is searched on ${unloaded.length === 1 ? 'that list' : 'those lists'}; sanctionsReady and sanctionsAsOf can predate a list. Whoever runs this server can load the lists with ${mirrorCommand('refresh')}, adding SANCTIONS_REFRESH_SKIP_GLEIF=1 to leave GLEIF alone.`,
        ]
      : []),
    ...withheldNotices(sanctions.sources),
  ];
  const refresh = sanctions.lastRefresh;
  const lastRefresh =
    refresh.status === 'error'
      ? refresh
      : refresh.status === 'in_progress'
        ? {
            status: 'in_progress' as const,
            ...(refresh.startedAt ? { startedAt: refresh.startedAt } : {}),
          }
        : undefined;
  const harvests = new Map(sanctions.sources.map((source) => [source.code, source]));
  return {
    sanctionsReady: sanctions.ready,
    ...(coverage.length > 0 ? { coverageNotice: coverage.join(' ') } : {}),
    ...(sanctions.completedAt ? { sanctionsAsOf: sanctions.completedAt } : {}),
    ...(lastRefresh ? { lastRefresh } : {}),
    leiReady: lei.ready,
    ...(lei.completedAt ? { leiAsOf: lei.completedAt } : {}),
    reportingExceptionsLoaded: lei.exceptionsLoaded,
    alternateNamesIndexed,
    entityStatusLoaded,
    sources: [
      ...counts.map((s) => {
        const { fromLocalCopy, lastHarvestedAt, publishedAt, regulationCheck } =
          harvests.get(s.code) ?? {};
        return {
          code: s.code,
          label: SOURCE_LABELS[s.code],
          recordCount: s.recordCount,
          ...(lastHarvestedAt ? { lastHarvestedAt } : {}),
          ...(fromLocalCopy ? { fromLocalCopy } : {}),
          ...(publishedAt ? { publishedAt } : {}),
          ...(regulationCheck
            ? {
                newerRegulations: {
                  checkedAt: regulationCheck.checkedAt,
                  regulations: regulationCheck.regulations.map(({ celex, publishedOn }) => ({
                    number: regulationNumber(celex),
                    publishedOn,
                    url: regulationUrl(celex),
                  })),
                },
              }
            : {}),
          url: urlFor[s.code],
          license: SOURCE_LICENSES[s.code],
        };
      }),
      {
        code: 'gleif',
        label: GLEIF_SOURCE_LABEL,
        recordCount: lei.entityCount,
        relationshipCount: lei.relationshipCount,
        ...(lei.exceptionsLoaded ? { reportingExceptionCount: lei.exceptionCount } : {}),
        url: getServerConfig().gleifGoldenCopyBaseUrl,
        license: GLEIF_LICENSE,
      },
    ],
    ofacRemovals: {
      loaded: removals.status === 'loaded',
      recordCount: removalCount,
      ...(removals.status === 'loaded'
        ? {
            coversFrom: removals.coversFrom,
            coversThrough: removals.coversThrough,
            lastCheckedAt: removals.lastCheckedAt,
            unreadFiles: removals.filesUnread,
          }
        : {}),
      url: getServerConfig().ofacChangesUrl,
      license: SOURCE_LICENSES.ofac_sdn,
    },
  };
}

/**
 * One published value of a GLEIF entity that the cross-reference in
 * `sanctions_get_entity` and `sanctions_trace_ownership` screened — the shape of
 * each hit's `matchedOn` and of `sanctionsScreen.screenedInputs`.
 */
export const ScreenedInputSchema = z
  .object({
    input: z
      .enum(['legal_name', 'other_name', 'lei', 'registration_number'])
      .describe(
        'Which value: legal_name, or other_name (an other or transliterated name), each screened as a name, strict; lei, or registration_number (the ID at the registration authority), each looked up as a non-document identifier.',
      ),
    value: z.string().describe('The value as GLEIF publishes it.'),
    nameType: z
      .string()
      .optional()
      .describe(
        "GLEIF's type for an other_name (e.g. TRADING_OR_OPERATING_NAME, AUTO_ASCII_TRANSLITERATED_LEGAL_NAME), or UNKNOWN for a name the mirror stored without one. Present on other_name only.",
      ),
  })
  .describe('One value of the entity the cross-reference screened.');

/** An identifier's `validity`, on every surface that returns a designation's identifiers. */
const ValiditySchema = z
  .string()
  .optional()
  .describe(
    "The list's own mark on an identifier it knows to be bad: Fraudulent (OFAC); Not valid (a removed OFAC entry); knownExpired, knownFalse, reportedLost, or revokedByIssuer (EU, several joined with '; '); or unknown (ValidityID N), an OFAC mark its file does not define. Absent when the list marks nothing. Only the OFAC and EU lists publish marks. Never inferred from expirationDate: a document with a past expirationDate can stay unmarked, and note can say that an unmarked or undated document is cancelled, revoked, forged, or expired.",
  );

/**
 * One published address, on every surface that returns a designation's addresses
 * (`sanctions_get_designation` and `sanctions_list_designations`).
 */
export const AddressSchema = z
  .object({
    full: z.string().describe('Single-line rendering of the address.'),
    country: z.string().optional().describe('Country, when published.'),
  })
  .describe('One published address.');

/**
 * Render one published address as escaped inline Markdown, naming `country`
 * separately only when it is not already the last component of `full`.
 */
export function formatAddress(address: z.infer<typeof AddressSchema>): string {
  const esc = escapeMarkdownInline;
  const inFull = address.full === address.country || address.full.endsWith(`, ${address.country}`);
  return `${esc(address.full)}${address.country && !inFull ? ` — ${esc(address.country)}` : ''}`;
}

/**
 * One identifier a designation publishes, on every surface that returns one. A use
 * says which identifiers it holds with a `.describe()` of its own; the fields are
 * described here alone.
 */
export const IdentifierSchema = z
  .object({
    type: z
      .string()
      .describe(
        'Identifier label as the list publishes it (e.g. Passport, Registration Number, Vessel Registration Identification, SWIFT BIC, Digital Currency Address - ETH). Contact details are labelled alike on every list that publishes them: Website, Email Address, Phone Number, Fax Number.',
      ),
    value: z.string().describe('Identifier value exactly as published, letter case included.'),
    country: z.string().optional().describe('Issuing country/authority, when published.'),
    issueDate: z
      .string()
      .optional()
      .describe(
        'Document issue date as published on ofac_*, eu, and un, in ISO 8601 at the precision published (YYYY-MM-DD, YYYY-MM, YYYY, or an interval such as 2023-08-15/2024-08-15); text with no ISO form stays as published. Distinct from validFrom on eu. Absent when unpublished.',
      ),
    issueDateCirca: z
      .literal(true)
      .optional()
      .describe('Present when the source flags issueDate as approximate; never without issueDate.'),
    validFrom: z
      .string()
      .optional()
      .describe(
        'Date from which the document is valid (eu validFrom only, YYYY-MM-DD), distinct from issueDate. Absent when unpublished.',
      ),
    expirationDate: z
      .string()
      .optional()
      .describe(
        'Document expiration date as published on ofac_*, eu (validTo), and un, in ISO 8601 at the precision published (YYYY-MM-DD, YYYY-MM, YYYY, or an interval); text with no ISO form stays as published. Never sets validity and never suppresses a match. Absent when unpublished.',
      ),
    expirationDateCirca: z
      .literal(true)
      .optional()
      .describe(
        'Present when the source flags expirationDate as approximate; never without expirationDate.',
      ),
    validity: ValiditySchema,
    note: z
      .string()
      .optional()
      .describe(
        "The list's own note on this identifier, as published (on ofac_*, uk, and un only): what kind of number it is, who issued it and in what name, issue or expiry dates printed only as free text, a status such as cancelled, revoked, or expired, or another number. Nothing is read out of it, so a number or date printed only in a note is not indexed or moved to the date fields. Absent when the list prints none.",
      ),
  })
  .describe('One identifier the designation publishes.');

/** A designation's identifier, as its list publishes it, that the cross-reference matched. */
export const MatchedIdentifierSchema = IdentifierSchema.describe(
  "An identifier the designation publishes that equals the entity's LEI, or its registration number published for the country of its legal jurisdiction.",
);

/**
 * A hit's `sources`, on every tool that returns sanctions hits. OFAC publishes a
 * party on the SDN List and a non-SDN list under one entry ID in both of its
 * files; a screen of both lists returns that party as one hit naming both.
 */
export const HitSourcesSchema = z
  .array(z.enum(SOURCE_CODES))
  .describe(
    'Every searched list this party is on: one, or ofac_sdn and ofac_consolidated together when OFAC publishes it on both under one entry ID, which makes one hit, not two. That ID opens in sanctions_get_designation under each list.',
  );

/** The lists beyond `source` a hit's party is on, as `format()` names them; undefined for a hit on one list. */
export function alsoListedText(
  source: SourceCode,
  sources: readonly SourceCode[],
): string | undefined {
  const others = sources.filter((code) => code !== source);
  return others.length > 0
    ? others.map((code) => `${SOURCE_LABELS[code]} (\`${code}\`)`).join(', ')
    : undefined;
}

/**
 * A cross-reference hit's entry as `format()` shows it: `entry 123 also listed on
 * <lists>`, escaped as Markdown. The `;` after the entry ID is escaped with it, as
 * a joined list is: one ending `&amp` would otherwise complete an entity reference.
 */
export function entryRefText(sourceEntryId: string, also: string | undefined): string {
  const entry = escapeMarkdownInline(also ? `${sourceEntryId};` : sourceEntryId);
  return `entry ${entry}${also ? ` also listed on ${also}` : ''}`;
}

/** A cross-reference hit's `score`, declared because the hit shape is shared, and never set. */
export const CrossReferenceScoreSchema = z
  .number()
  .optional()
  .describe(
    'Never set here: name matches are exact or strong, and only approximate ones are scored. To see those too, screen the name with sanctions_screen_name.',
  );

/** A screened input as the tools' output carries it. */
type ScreenedInputOutput = z.infer<typeof ScreenedInputSchema>;

/**
 * GLEIF's name type as `format()` shows it: a name stored without one reads "type
 * not recorded". Plain text, not Markdown: the caller escapes the line it goes into.
 */
export function gleifNameTypeText(type: string): string {
  return type === UNKNOWN_NAME_TYPE ? 'type not recorded' : type;
}

/**
 * One screened input as `format()` shows it: `other_name "Rosneft"
 * (TRADING_OR_OPERATING_NAME)`, `lei 2534…`. Plain text, not Markdown: it is a
 * list item, and a joined list is escaped as one string —
 * `escapeMarkdownInline(inputs.map(screenedInputText).join('; '))` — since the
 * authored `; ` after a value ending `&amp` would complete an entity reference.
 */
export function screenedInputText({ input, value, nameType }: ScreenedInputOutput): string {
  if (input === 'lei' || input === 'registration_number') return `${input} ${value}`;
  return `${input} "${value}"${nameType ? ` (${gleifNameTypeText(nameType)})` : ''}`;
}

/**
 * An identifier's value as `format()` shows it, with its issuing country,
 * published dates, its list's mark, and its list's note:
 * `040070827 (Mexico; issued 1997-10-17; expires 2005-10-01; validity: Fraudulent)`,
 * `BP4199631 (note: Pakistan. Expired 25 June 2014.)`. Plain text, which the
 * caller escapes as one string.
 */
export function identifierValueText({
  country,
  expirationDate,
  expirationDateCirca,
  issueDate,
  issueDateCirca,
  note,
  validFrom,
  validity,
  value,
}: Omit<z.infer<typeof IdentifierSchema>, 'type'>): string {
  const details = [
    country,
    issueDate && `issued ${issueDateCirca ? 'circa ' : ''}${issueDate}`,
    validFrom && `valid from ${validFrom}`,
    expirationDate && `expires ${expirationDateCirca ? 'circa ' : ''}${expirationDate}`,
    validity && `validity: ${validity}`,
    note && `note: ${note}`,
  ]
    .filter(Boolean)
    .join('; ');
  return details ? `${value} (${details})` : value;
}

/**
 * One matched identifier as `format()` shows it: `identifier Registration ID:
 * 1027700043502 (Russia)`. Plain text, a list item like {@link screenedInputText}:
 * the caller escapes the joined list as one string.
 */
export function matchedIdentifierText(identifier: z.infer<typeof IdentifierSchema>): string {
  return `identifier ${identifier.type}: ${identifierValueText(identifier)}`;
}

/** What `matchType` says of a cross-reference hit, on `sanctions_get_entity` and `sanctions_trace_ownership`. */
export const CROSS_REFERENCE_MATCH_TYPE_TEXT =
  'Exact or strong, never approximate. strong: the listed name holds every word of a screened name, and can hold more, or matches the same letters with different spacing, or it is that name without the legal form (Sovcomflot for PAO Sovcomflot), where the list gives the country of the jurisdiction. The annexes of Russian banks and state companies on eu_833 print no country and count as Russia. Absent when only an identifier matched.';

/**
 * The guidance for a capped cross-reference: every name it screened, to re-run
 * with `sanctions_screen_name`, and every identifier it looked up, for
 * `sanctions_screen_identifier`. A strict `sanctions_screen_name` can also add
 * approximate matches (its fuzzy completion and its romanized read), which the
 * strict cross-reference never counts, so the guidance says the re-screen can
 * return more. A listing without the legal form, which the cross-reference counts as
 * strong, is one of those matches there, and a list that a strict hit settles is not
 * searched for them. `legalName` is undefined for an ownership node with no Level 1 record,
 * which had no name screened: the guidance is its LEI lookup alone. Returned as
 * Markdown, the whole clause escaped as one string, its quoted names and joined
 * identifiers included; interpolate it as is.
 */
export function crossReferencePointer(
  legalName: string | undefined,
  lei: string,
  screenedInputs: readonly ScreenedInputOutput[],
): string {
  const valuesOf = (input: ScreenedInputOutput['input']) =>
    screenedInputs.filter((screened) => screened.input === input).map((screened) => screened.value);
  const names = [
    ...new Set([...(legalName === undefined ? [] : [legalName]), ...valuesOf('other_name')]),
  ];
  const lookUp = `look up ${[lei, ...valuesOf('registration_number')].join(', ')} with sanctions_screen_identifier to see the rest`;
  return escapeMarkdownInline(
    names.length > 0
      ? `re-screen ${names.map((name) => `"${name}"`).join(', ')} with sanctions_screen_name and ${lookUp}; the name re-screen can add approximate matches, which this count leaves out. A listing without the legal form is approximate there, and beside a strict hit on the same list can need matchMode fuzzy to show.`
      : `${lookUp}.`,
  );
}
