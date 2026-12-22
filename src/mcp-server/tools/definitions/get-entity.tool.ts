/**
 * @fileoverview `sanctions_get_entity` — the full GLEIF Level 1 record for one
 * LEI, plus the sanctions cross-reference of that entity: its legal name and
 * every other and transliterated name screened strict, and its LEI and
 * country-matched registration number looked up as identifiers. Combines the
 * who-is-who reference data with a cross-reference screen so an agent sees both
 * "who is this entity" and "is it on a watchlist" in one call. The
 * cross-reference says what it could not do: `screeningStatus` reports whether
 * it ran at all, and `sanctionsScreen` reports whether its hit list was capped.
 * @module mcp-server/tools/definitions/get-entity.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { canonicalLei, LeiInputSchema } from '@/mcp-server/normalize-inputs.js';
import { crossReferenceEntity } from '@/services/screening/cross-reference.js';
import { leiChecksumValid } from '@/services/screening/lei-checksum.js';
import { getScreeningService } from '@/services/screening/screening-service.js';
import { earlierParserNotices, harvestNotices } from '@/services/screening/source-harvest.js';
import { SOURCE_CODES, SOURCE_LABELS } from '@/services/screening/types.js';
import {
  alsoListedText,
  CSL_ENTRY_ID_TEXT,
  crossReferencePointer,
  entryRefText,
  gleifNameTypeText,
  HARVEST_AND_PARSER_NOTICE_TEXT,
  HitSourcesSchema,
  MatchedIdentifierSchema,
  matchedIdentifierText,
  renderNotice,
  SCREENING_CAVEAT,
  ScreenedInputSchema,
  screenedInputText,
} from './_shared.js';

/**
 * Potential matches the cross-reference returns, after merging every input's
 * hits to one per designation. The cross-reference sits beside a Level 1 record
 * rather than replacing the screening surface, so its hit list is a preview, not
 * the whole set: `sanctionsScreen` reports `totalAvailable` / `hasMore`, and an
 * entity with more matches than this is re-screened in full with
 * `sanctions_screen_name` and `sanctions_screen_identifier`.
 */
const CROSS_REFERENCE_SCREEN_LIMIT = 25;

export const getEntityTool = tool('sanctions_get_entity', {
  title: 'sanctions-screening-mcp-server: get entity',
  description:
    "Fetch the full GLEIF Level 1 record for one LEI: legal name, other/trading names, legal and headquarters addresses, registration status, entity status and successor entities, jurisdiction, registration authority and ID, and last-update date — plus a sanctions cross-reference against all loaded watchlists. The cross-reference screens the legal name and every other and transliterated name strict (exact, then all tokens present with a legal form matching any spelling of the same form, such as Ltd and Limited or LLC and OOO — never fuzzy, unlike sanctions_screen_name), and looks up the LEI and the registration number as exact non-document identifiers, the registration number matching only an identifier published for the country of the entity's legal jurisdiction. Hits merge to one per designation, an OFAC party both OFAC lists publish to one hit whose sources names both: matchedOn names every input that produced each, and a hit only an identifier produced carries matchedIdentifiers and no matchedName. The screening cross-reference is a screening AID: a hit is a candidate to verify against the official source, and no hit is not a clearance. screeningStatus says whether that cross-reference actually ran — an empty sanctionsHits under not_ready means the sanctions mirror was unavailable, not that nothing matched. sanctionsScreen says whether the hit list is the whole set: it reports how many potential matches existed before the cap, so a capped cross-reference is distinguishable from a complete one. A retired, merged, or duplicate LEI can name successors, the entities that took it over: pass a successor's LEI to sanctions_get_entity or sanctions_trace_ownership, since successors are listed, never screened or followed; entityStatusLoaded false means the record was stored before entity status and successors were read, not that it has none. LEI must be a 20-character GLEIF identifier (18 alphanumerics + 2 check digits).",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: z.object({
    lei: LeiInputSchema.describe('The 20-character GLEIF Legal Entity Identifier to look up.'),
  }),
  output: z.object({
    lei: z.string().describe('The 20-character GLEIF Legal Entity Identifier.'),
    legalName: z.string().describe('Registered legal name.'),
    otherNames: z
      .array(z.string())
      .describe(
        'Other names published in the LEI record (trading, previous, and alternative-language legal names), as plain strings.',
      ),
    alternateNames: z
      .array(
        z
          .object({
            name: z.string().describe('The name as published.'),
            type: z
              .string()
              .describe(
                'Published GLEIF name type, or UNKNOWN if missing. PREVIOUS_LEGAL_NAME is a former name.',
              ),
          })
          .describe('One name GLEIF publishes beside the legal name.'),
      )
      .describe(
        'Every other and transliterated name with its type, in the order published — the typed view of otherNames plus the ASCII transliterations of a legal name in another script.',
      ),
    jurisdiction: z.string().optional().describe('Legal jurisdiction (ISO code), when published.'),
    status: z.string().optional().describe('Registration status (e.g. ISSUED, LAPSED).'),
    entityStatus: z
      .string()
      .optional()
      .describe(
        "GLEIF entity status as published (ACTIVE, INACTIVE, NULL): the legal entity's own state, where status is the LEI's. Absent when entityStatusLoaded is false.",
      ),
    successors: z
      .array(
        z
          .object({
            lei: z
              .string()
              .optional()
              .describe(
                'Successor LEI — pass to sanctions_get_entity or sanctions_trace_ownership.',
              ),
            name: z
              .string()
              .optional()
              .describe('Successor name as published, for a successor without an LEI.'),
          })
          .describe('One entity GLEIF names as having taken this one over, by LEI, name, or both.'),
      )
      .optional()
      .describe(
        'Every successor entity GLEIF publishes, in order. Listed, never screened or followed. Absent when none is published, or when entityStatusLoaded is false.',
      ),
    entityStatusLoaded: z
      .boolean()
      .describe(
        'False when this record was stored before entity status and successors were read: their absence then says nothing. A GLEIF refresh that updates the record, or mirror:init, loads them.',
      ),
    legalAddress: z.string().optional().describe('Single-line legal address, when published.'),
    headquartersAddress: z
      .string()
      .optional()
      .describe('Single-line headquarters address, when published.'),
    registrationAuthorityId: z
      .string()
      .optional()
      .describe('Registration authority (RA) code, when published.'),
    registrationAuthorityEntityId: z
      .string()
      .optional()
      .describe("The entity's ID at its registration authority, when published."),
    lastUpdate: z
      .string()
      .optional()
      .describe('ISO 8601 last-update timestamp from the LEI record.'),
    sanctionsHits: z
      .array(
        z
          .object({
            source: z
              .enum(SOURCE_CODES)
              .describe(
                'Source of primaryName. Grouped OFAC hits use SDN unless Consolidated matched alone or better. Evidence and sources cover both records.',
              ),
            sourceLabel: z.string().describe('Human-readable source list name.'),
            sourceEntryId: z
              .string()
              .describe(
                `Source entry ID — pass to sanctions_get_designation. ${CSL_ENTRY_ID_TEXT}`,
              ),
            sources: HitSourcesSchema,
            primaryName: z.string().describe('Primary published name of the designation.'),
            matchedName: z
              .string()
              .optional()
              .describe(
                'Strongest matching designation name or alias. Absent for identifier-only hits.',
              ),
            matchType: z
              .enum(['exact', 'strong', 'approximate'])
              .optional()
              .describe('Exact or strong, never approximate. Absent for identifier-only hits.'),
            score: z
              .number()
              .optional()
              .describe('Never set here: the cross-reference uses strict matching.'),
            matchedIdentifiers: z
              .array(MatchedIdentifierSchema)
              .optional()
              .describe(
                'Published identifiers matching the LEI or country-matched registration number. Absent for name-only hits.',
              ),
            matchedOn: z
              .array(ScreenedInputSchema)
              .describe('All matching name and identifier inputs, in screening order.'),
          })
          .describe(
            "A potential watchlist match on one or more of the entity's names or identifiers — verify, do not assume.",
          ),
      )
      .describe(
        'Sanctions screening cross-reference of the entity, one hit per designation (an OFAC party both OFAC lists publish once): exact name and identifier matches first, then strong name matches.',
      ),
    sanctionsScreen: z
      .object({
        totalAvailable: z
          .number()
          .int()
          .describe('Distinct designations before the cap, grouping duplicate OFAC parties.'),
        totalAvailableBasis: z
          .enum(['exact', 'lower_bound'])
          .describe('Always exact: all strict name and exact identifier hits are counted.'),
        hasMore: z
          .boolean()
          .describe(
            'True if capped. Recover with sanctions_screen_name for names and sanctions_screen_identifier for LEI and registration number.',
          ),
        screenedInputs: z
          .array(ScreenedInputSchema)
          .describe(
            'Inputs beyond legal name and LEI: other and transliterated names, then a published registration number with jurisdiction, excluding placeholders such as N/A. Empty with no extras.',
          ),
      })
      .optional()
      .describe("Coverage and cap disclosure. Present only when screeningStatus is 'screened'."),
    screeningStatus: z
      .enum(['screened', 'not_ready'])
      .describe(
        'screened = all loaded lists searched; not_ready = sanctions mirror never synced and empty sanctionsHits is inconclusive.',
      ),
    caveat: z
      .string()
      .describe(
        'Decision-support caveat — the screening cross-reference is an aid, not a determination.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        `What the cross-reference's lists may not reflect; absent when it did not run. ${HARVEST_AND_PARSER_NOTICE_TEXT}`,
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'lei_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No GLEIF entity in the mirror carries the LEI, and its check digits are valid.',
      recovery:
        'Resolve the entity name with sanctions_resolve_entity to obtain a valid LEI first.',
    },
    {
      reason: 'invalid_lei_checksum',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'No GLEIF entity in the mirror carries the LEI, and its ISO 17442 check digits fail.',
      recovery:
        'Re-check the LEI for a mistyped or transposed character, or resolve the entity name with sanctions_resolve_entity to obtain a valid LEI.',
    },
    {
      reason: 'mirror_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The GLEIF (LEI) mirror has never completed an initial sync.',
      retryable: true,
      recovery: 'Run the mirror:init lifecycle script to load the GLEIF golden copy, then retry.',
    },
  ],

  async handler(input, ctx) {
    const lei = canonicalLei(input.lei, 'sanctions_get_entity', ctx);
    const svc = getScreeningService();
    if (!(await svc.leiReady())) {
      throw ctx.fail('mirror_not_ready', 'The local GLEIF (LEI) mirror is not yet populated.');
    }

    const entity = await svc.getLeiEntity(lei);
    if (!entity) {
      throw leiChecksumValid(lei)
        ? ctx.fail('lei_not_found', `No GLEIF entity with LEI "${lei}".`)
        : ctx.fail(
            'invalid_lei_checksum',
            `LEI "${lei}" fails its ISO 17442 check digits, and no GLEIF entity carries it.`,
          );
    }

    // The cross-reference runs only when the sanctions mirror is ready. When it
    // isn't, `screeningStatus` carries that: an empty `sanctionsHits` from a
    // screen that never ran must not read like a clean one.
    const sanctionsReady = await svc.sanctionsReady();
    const screeningStatus: 'screened' | 'not_ready' = sanctionsReady ? 'screened' : 'not_ready';
    const harvestStates = sanctionsReady ? await svc.harvestStates(SOURCE_CODES) : [];
    const screen = sanctionsReady
      ? await crossReferenceEntity(svc, entity, CROSS_REFERENCE_SCREEN_LIMIT, ctx)
      : undefined;
    const notices = [
      ...harvestNotices(harvestStates),
      ...earlierParserNotices(harvestStates, 'identifiers'),
    ];
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      lei: entity.lei,
      legalName: entity.legalName,
      otherNames: entity.otherNames,
      alternateNames: entity.alternateNames,
      ...(entity.jurisdiction ? { jurisdiction: entity.jurisdiction } : {}),
      ...(entity.status ? { status: entity.status } : {}),
      ...(entity.entityStatus ? { entityStatus: entity.entityStatus } : {}),
      ...(entity.successors?.length ? { successors: entity.successors } : {}),
      entityStatusLoaded: entity.entityStatusLoaded,
      ...(entity.legalAddress ? { legalAddress: entity.legalAddress } : {}),
      ...(entity.headquartersAddress ? { headquartersAddress: entity.headquartersAddress } : {}),
      ...(entity.registrationAuthorityId
        ? { registrationAuthorityId: entity.registrationAuthorityId }
        : {}),
      ...(entity.registrationAuthorityEntityId
        ? { registrationAuthorityEntityId: entity.registrationAuthorityEntityId }
        : {}),
      ...(entity.lastUpdate ? { lastUpdate: entity.lastUpdate } : {}),
      sanctionsHits: (screen?.hits ?? []).map((h) => ({
        source: h.source,
        sourceLabel: SOURCE_LABELS[h.source],
        sourceEntryId: h.sourceEntryId,
        sources: h.sources,
        primaryName: h.primaryName,
        ...(h.matchedName !== undefined ? { matchedName: h.matchedName } : {}),
        ...(h.matchType !== undefined ? { matchType: h.matchType } : {}),
        ...(h.score !== undefined ? { score: h.score } : {}),
        ...(h.matchedIdentifiers ? { matchedIdentifiers: h.matchedIdentifiers } : {}),
        matchedOn: h.matchedOn,
      })),
      ...(screen
        ? {
            sanctionsScreen: {
              totalAvailable: screen.totalAvailable,
              totalAvailableBasis: screen.totalAvailableBasis,
              // The cross-reference never pages, so whatever the cap left behind
              // is everything past the hits returned here.
              hasMore: screen.hits.length < screen.totalAvailable,
              screenedInputs: screen.screenedInputs,
            },
          }
        : {}),
      screeningStatus,
      caveat: SCREENING_CAVEAT,
    };
  },

  /**
   * GLEIF and list text is escaped with escapeMarkdownInline at this boundary, never
   * in the handler, so content[] reads back what structuredContent carries as
   * published (crossReferencePointer returns its clause already escaped). A joined
   * list is escaped as one string: an authored `; ` after a value ending `&amp`
   * would otherwise complete an entity reference. LEIs stay code spans.
   */
  format: (r) => {
    const lines = [`# ${escapeMarkdownInline(r.legalName)}`, '', `**LEI:** \`${r.lei}\``];
    if (r.otherNames.length > 0) {
      lines.push(`**Other names:** ${escapeMarkdownInline(r.otherNames.join('; '))}`);
    }
    if (r.alternateNames.length > 0) {
      lines.push(
        `**Names by type:** ${escapeMarkdownInline(r.alternateNames.map((n) => `${n.name} (${gleifNameTypeText(n.type)})`).join('; '))}`,
      );
    }
    if (r.jurisdiction) lines.push(`**Jurisdiction:** ${escapeMarkdownInline(r.jurisdiction)}`);
    if (r.status) lines.push(`**Registration status:** ${escapeMarkdownInline(r.status)}`);
    if (r.entityStatus) lines.push(`**Entity status:** ${escapeMarkdownInline(r.entityStatus)}`);
    if (!r.entityStatusLoaded) {
      lines.push(
        '**Entity status and successors:** not loaded for this record — it was stored before they were read, so this does not mean no successor. A GLEIF refresh that updates the record, or mirror:init, loads them.',
      );
    } else if (r.successors?.length) {
      // GLEIF names a successor by LEI, by name (one without an LEI), or both.
      const named = r.successors.map((s) => {
        const name = s.name === undefined ? '' : escapeMarkdownInline(s.name);
        if (!s.lei) return `${name} (no LEI)`;
        return name ? `\`${s.lei}\` (${name})` : `\`${s.lei}\``;
      });
      lines.push(
        `**Successor entities:** ${named.join('; ')} — pass a successor LEI to sanctions_get_entity or sanctions_trace_ownership; successors are not screened here.`,
      );
    } else {
      lines.push('**Successor entities:** none published');
    }
    if (r.legalAddress) lines.push(`**Legal address:** ${escapeMarkdownInline(r.legalAddress)}`);
    if (r.headquartersAddress) {
      lines.push(`**HQ address:** ${escapeMarkdownInline(r.headquartersAddress)}`);
    }
    if (r.registrationAuthorityId) {
      lines.push(
        `**Registration authority:** ${escapeMarkdownInline(r.registrationAuthorityId)}${r.registrationAuthorityEntityId ? ` (entity ${escapeMarkdownInline(r.registrationAuthorityEntityId)})` : ''}`,
      );
    }
    if (r.lastUpdate) lines.push(`**Last update:** ${escapeMarkdownInline(r.lastUpdate)}`);

    lines.push('\n## Sanctions screening cross-reference');
    if (r.screeningStatus === 'not_ready') {
      lines.push(
        'The sanctions mirror has never synced, so this cross-reference did not run. No screening was performed — this is NOT a clearance. Check sanctions_list_sources for mirror readiness and retry.',
      );
    } else if (r.sanctionsHits.length === 0) {
      lines.push(
        'No potential watchlist matches on any screened name or identifier (NOT a clearance).',
      );
    } else {
      for (const h of r.sanctionsHits) {
        const scoreStr = h.score !== undefined ? ` · score ${h.score.toFixed(3)}` : '';
        const matched = [
          ...(h.matchedName !== undefined
            ? [`${h.matchType}${scoreStr}, matched "${h.matchedName}"`]
            : []),
          ...(h.matchedIdentifiers ?? []).map(matchedIdentifierText),
        ].join('; ');
        const matchedOn = h.matchedOn.map(screenedInputText).join('; ');
        const entry = entryRefText(h.sourceEntryId, alsoListedText(h.source, h.sources));
        lines.push(
          `- **${escapeMarkdownInline(h.primaryName)}** — ${h.sourceLabel} (\`${h.source}\`, ${entry}), ${escapeMarkdownInline(matched)} — matched on: ${escapeMarkdownInline(matchedOn)}`,
        );
      }
      // A blank line ends the list; the coverage lines would otherwise continue the last hit.
      lines.push('');
    }
    if (r.sanctionsScreen) {
      const s = r.sanctionsScreen;
      lines.push(
        `Screen coverage: showing ${r.sanctionsHits.length} of ${s.totalAvailable} potential match(es) (count basis: ${s.totalAvailableBasis}); more available: ${s.hasMore}${
          s.hasMore ? ` — ${crossReferencePointer(r.legalName, r.lei, s.screenedInputs)}` : ''
        }`,
      );
      const screened = [
        screenedInputText({ input: 'legal_name', value: r.legalName }),
        screenedInputText({ input: 'lei', value: r.lei }),
        ...s.screenedInputs.map(screenedInputText),
      ].join('; ');
      lines.push(`Screened: ${escapeMarkdownInline(screened)}`);
    }
    lines.push(`\n> ${r.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
