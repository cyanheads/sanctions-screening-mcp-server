/**
 * @fileoverview Shared constants for the sanctions screening surface, used by
 * tools and by the URI resources that mirror them. The decision-support caveat
 * is load-bearing — it appears in every screening tool's output so a consuming
 * model cannot present a fuzzy hit as a verdict. The sources payload is built
 * here, once, so `sanctions_list_sources` and `sanctions://sources` serve the
 * same object and cannot drift apart as sources are added or licenses change.
 * @module mcp-server/tools/definitions/_shared
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { CSL_SOURCE_CODES } from '@/services/screening/csl-ingest.js';
import type { ScreeningService } from '@/services/screening/screening-service.js';
import {
  type SourceHarvestState,
  standingNotices,
  withheldNotices,
} from '@/services/screening/source-harvest.js';
import {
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
export const LISTS_NOT_LOADED_RECOVERY = `The sanctions and export-control lists have never finished loading here, and only whoever runs this server can load them, with ${mirrorCommand('init')}. Set SANCTIONS_INIT_SKIP_GLEIF=1 to load the lists alone; without it the command also loads the GLEIF company data, which takes hours. Call again once sanctions_list_sources reports sanctionsReady true.`;

/** The `mirror_not_ready` recovery wherever GLEIF is read. */
export const GLEIF_NOT_LOADED_RECOVERY = `The GLEIF company data has never finished loading here, and only whoever runs this server can load it, with ${mirrorCommand('init')}, which takes hours. sanctions_screen_name and sanctions_screen_identifier do not need it. Call again once sanctions_list_sources reports leiReady true.`;

/** What brings a loaded GLEIF mirror the fields and names an earlier release did not store. */
export const GLEIF_RELOAD_TEXT = `a full GLEIF load, which takes hours and which whoever runs this server starts with ${mirrorCommand('init')}`;

/** What loads GLEIF reporting exceptions a mirror was never given. */
export const EXCEPTIONS_LOAD_TEXT = `Whoever runs this server loads them with ${mirrorCommand('refresh')}, or with mirror init if that command asks for it.`;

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
  'It also names each list searched whose latest refresh did not complete, that has no recorded harvest, that has no stored entries, or that kept entries its latest document leaves out, whether or not anything matched.';

/** {@link HARVEST_NOTICE_TEXT}, where the result shows fields an earlier release may not have read. */
export const HARVEST_AND_PARSER_NOTICE_TEXT = `${HARVEST_NOTICE_TEXT} A list last harvested by an earlier version of this server is named with the fields its entries may be missing.`;

/**
 * Said wherever an entry ID is described or asked for. What the ID is derived
 * from is not published; that one can change on an edit is all that is known.
 */
export const CSL_ENTRY_ID_TEXT =
  'An entry ID on the six CSL lists (bis_* and state_*) can change when the record is edited.';

/** The `designation_not_found` hint on a CSL list, whose old IDs read as unknown ones. */
const CSL_NOT_FOUND_HINT =
  'An entry ID on this list can change when the record is edited, so a miss does not show a delisting. Screen the name again with sanctions_screen_name, which returns the sourceEntryId each hit is stored under.';

/**
 * The `designation_not_found` failure of `sanctions_get_designation` and its
 * resource: a message that says when the list searched is not current, and, for
 * a CSL list, a hint in place of the declared recovery. Neither lets a miss read
 * as a delisting where the mirror cannot show one. Entries a list kept qualify
 * a match, not a miss, so they go unmentioned here.
 */
export function designationNotFound(
  source: SourceCode,
  entryId: string,
  states: readonly SourceHarvestState[],
): { data: { recovery?: { hint: string } }; message: string } {
  const harvest = standingNotices(states);
  const csl = CSL_SOURCE_CODES.some((code) => code === source);
  return {
    data: csl ? { recovery: { hint: CSL_NOT_FOUND_HINT } } : {},
    message: [
      `No ${source} designation with entry ID, reference number, or UN reference number "${entryId}".`,
      ...harvest,
      ...(harvest.length > 0 ? ['This miss does not show a delisting.'] : []),
    ].join(' '),
  };
}

/** Redistribution terms per sanctions source, surfaced for attribution. */
export const SOURCE_LICENSES: Record<SourceCode, string> = {
  ofac_sdn: 'US Government public domain',
  ofac_consolidated: 'US Government public domain',
  eu: 'EU consolidated list — freely redistributable',
  uk: 'Open Government Licence v3.0 (attribution required)',
  un: 'Freely redistributable',
  bis_el: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  bis_dpl: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  bis_uvl: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  bis_meu: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  state_dtc: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
  state_acn: 'US Government public domain; ITA terms: https://developer.trade.gov/terms-of-service',
};

/** GLEIF golden copy is CC0 — cited but no attribution required. */
const GLEIF_LICENSE = 'CC0 1.0 Universal (public domain)';

/** Display label for the synthetic GLEIF row in the sources listing. */
const GLEIF_SOURCE_LABEL = 'GLEIF LEI (Level 1 entities + Level 2 ownership)';

/**
 * The upstream URL each sanctions source is harvested from. Read from config
 * rather than a static table so an operator's own mirror endpoint is what gets
 * reported, not always the public default.
 */
export function sourceUrls(): Record<SourceCode, string> {
  const cfg = getServerConfig();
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
 * only once one is recorded, and `lastRefresh` appears only while a refresh is
 * running or after one failed. Every URL is the configured one, reported as is.
 */
export async function buildSourcesPayload(svc: ScreeningService): Promise<SourcesPayload> {
  const [counts, sanctions, lei, alternateNamesIndexed, entityStatusLoaded] = await Promise.all([
    svc.sourceCounts(),
    svc.sanctionsReadiness(),
    svc.leiReadiness(),
    svc.leiNamesIndexed(),
    svc.leiEntityStatusLoaded(),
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
        const { lastHarvestedAt, publishedAt } = harvests.get(s.code) ?? {};
        return {
          code: s.code,
          label: SOURCE_LABELS[s.code],
          recordCount: s.recordCount,
          ...(lastHarvestedAt ? { lastHarvestedAt } : {}),
          ...(publishedAt ? { publishedAt } : {}),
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
export const ValiditySchema = z
  .string()
  .optional()
  .describe(
    "The list's own mark on an identifier it knows to be bad: Fraudulent (OFAC); knownExpired, knownFalse, reportedLost, or revokedByIssuer (EU, several joined with '; '); or unknown (ValidityID N), an OFAC mark its file does not define. Absent when the list marks nothing. Only the OFAC and EU lists publish marks. Expiry dates are not read: an unmarked document can still have expired.",
  );

/** A designation's identifier, as its list publishes it, that the cross-reference matched. */
export const MatchedIdentifierSchema = z
  .object({
    type: z
      .string()
      .describe(
        'Identifier label as the list publishes it (e.g. Legal Entity Number, Registration Number).',
      ),
    value: z.string().describe('The identifier value, as published.'),
    country: z.string().optional().describe('Issuing country as published, when published.'),
    validity: ValiditySchema,
  })
  .describe(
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
 * An identifier's value as `format()` shows it, with its issuing country and its
 * list's mark: `040070827 (Mexico; validity: Fraudulent)`. Plain text, which the
 * caller escapes as one string.
 */
export function identifierValueText({
  country,
  validity,
  value,
}: Pick<z.infer<typeof MatchedIdentifierSchema>, 'country' | 'validity' | 'value'>): string {
  const details = [country, validity && `validity: ${validity}`].filter(Boolean).join('; ');
  return details ? `${value} (${details})` : value;
}

/**
 * One matched identifier as `format()` shows it: `identifier Registration ID:
 * 1027700043502 (Russia)`. Plain text, a list item like {@link screenedInputText}:
 * the caller escapes the joined list as one string.
 */
export function matchedIdentifierText(identifier: z.infer<typeof MatchedIdentifierSchema>): string {
  return `identifier ${identifier.type}: ${identifierValueText(identifier)}`;
}

/**
 * The guidance for a capped cross-reference: every name it screened, to re-run
 * with `sanctions_screen_name`, and every identifier it looked up, for
 * `sanctions_screen_identifier`. A strict `sanctions_screen_name` can also add
 * approximate matches (its fuzzy completion and its romanized read), which the
 * strict cross-reference never counts, so the guidance says the re-screen can
 * return more. `legalName` is undefined for an ownership node with no Level 1 record,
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
      ? `re-screen ${names.map((name) => `"${name}"`).join(', ')} with sanctions_screen_name and ${lookUp}; the name re-screen can add approximate matches, which this count leaves out.`
      : `${lookUp}.`,
  );
}
