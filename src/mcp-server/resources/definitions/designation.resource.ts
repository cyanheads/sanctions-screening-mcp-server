/**
 * @fileoverview `sanctions://designation/{source}/{entryId}` — read-only mirror
 * of sanctions_get_designation for clients that inject context by URI. All data
 * here is reachable via the tool, which is the primary path for tool-only
 * clients. Resolves the entry ID the way the tool does — entry ID, published
 * reference number, then (UK and EU) UN reference number, trimmed and
 * case-insensitive, a UN reference number regardless of zero padding.
 * @module mcp-server/resources/definitions/designation.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  CSL_ENTRY_ID_TEXT,
  designationNotFound,
  SCREENING_CAVEAT,
} from '@/mcp-server/tools/definitions/_shared.js';
import { getScreeningService } from '@/services/screening/screening-service.js';
import { earlierParserNotices, harvestNotices } from '@/services/screening/source-harvest.js';
import {
  isOfacSource,
  SOURCE_CODES,
  SOURCE_LABELS,
  type SourceCode,
} from '@/services/screening/types.js';

/**
 * A URI template variable as the caller meant it. The variable reaches the
 * handler exactly as it appeared in the URI, so a client that percent-encodes
 * an entry ID per RFC 3986 (`%52US0251`) would otherwise miss a designation that
 * exists. Decoded once — an escaped `%` stays literal. A malformed escape names
 * no entry, so it resolves to nothing rather than throwing.
 */
function decodeVariable(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return;
  }
}

export const designationResource = resource('sanctions://designation/{source}/{entryId}', {
  name: 'sanctions-screening-mcp-server: designation',
  title: 'sanctions-screening-mcp-server: designation',
  description:
    "Fetch one sanctions designation by source list + entry ID, the list's published reference number, or, for a UK or EU designation, the UN reference number it implements — a read-only URI mirror of sanctions_get_designation, including last-updated date (on uk and un), statement of reasons, parent companies, and subsidiaries (on uk) and full unpaged OFAC ProfileRelationship links (on ofac_sdn and ofac_consolidated). On each link, direction says which side this entry is on: from, this entry is the subject of type (this entry, type, linked entry); to, the linked entry is the subject (linked entry, type, this entry). notice, when present, says that the list's latest refresh did not complete, that no harvest of it is recorded, or that an earlier version of this server harvested it, with the fields its entries may be missing. Values are as the source published them, but the server does not read every published field, so a missing field does not show that the source omitted it. A screening aid, not a determination.",
  mimeType: 'application/json',
  // A designation only changes when its source list republishes, which this
  // server picks up on the daily refresh cron. Scoped private, not public: the
  // record is public-domain, but the deployment may be auth-gated and a shared
  // cache would serve it past that gate.
  cacheHint: { ttlMs: 3_600_000, cacheScope: 'private' },
  params: z.object({
    source: z.enum(SOURCE_CODES).describe('Source list the entry belongs to.'),
    entryId: z
      .string()
      .min(1)
      .describe(
        `The source list's own entry ID, the reference number the list publishes for the entry, or, on uk and eu, the UN reference number the entry implements, percent-encoded as a URI segment. Matched trimmed and case-insensitive: entry ID first, then reference number, then UN reference number, then a UN reference number in another zero padding (LYi.28, LYi.028). ${CSL_ENTRY_ID_TEXT}`,
      ),
  }),
  errors: [
    {
      reason: 'designation_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No designation in the given source has that entry ID, reference number, or UN reference number (in any zero padding) in the mirror.',
      recovery:
        'Use sanctions_screen_name to discover valid source/entryId pairs first; for a UN reference number on a source other than un, read it with source un to get the party to screen.',
    },
    {
      reason: 'reference_ambiguous',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The entry ID is a reference number or UN reference number more than one designation in the source carries.',
      recovery:
        'Read the resource again with one of the sourceEntryIds this error names; each one identifies a single designation.',
    },
    {
      reason: 'mirror_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The sanctions mirror has never completed an initial sync.',
      retryable: true,
      recovery: 'Run the mirror:init lifecycle script to load the sanctions lists, then retry.',
    },
  ],

  async handler(params, ctx) {
    const svc = getScreeningService();
    // Readiness first, mirroring sanctions_get_designation: without this gate an
    // unsynced corpus reports a valid entry as absent rather than as unavailable.
    if (!(await svc.sanctionsReady())) {
      throw ctx.fail('mirror_not_ready', 'The local sanctions mirror is not yet populated.');
    }
    const harvestStates = await svc.harvestStates([params.source]);
    const entryId = decodeVariable(params.entryId);
    const lookup = entryId
      ? await svc.resolveDesignation(params.source as SourceCode, entryId)
      : ({ kind: 'not_found' } as const);
    if (lookup.kind === 'ambiguous') {
      const held =
        lookup.key === 'referenceNumber'
          ? `Reference number "${entryId?.trim()}" is published by`
          : `UN reference number "${entryId?.trim()}" is carried by`;
      throw ctx.fail(
        'reference_ambiguous',
        `${held} ${lookup.sourceEntryIds.length} ${params.source} designations: ${lookup.sourceEntryIds.join(', ')}.`,
        { sourceEntryIds: lookup.sourceEntryIds },
      );
    }
    if (lookup.kind === 'not_found') {
      const { message, data } = designationNotFound(
        params.source,
        entryId ?? params.entryId,
        harvestStates,
      );
      throw ctx.fail('designation_not_found', message, data);
    }
    const d = lookup.designation;
    const relationships = isOfacSource(d.source)
      ? (await svc.getDesignationRelationships(d.source, d.sourceEntryId)).relationships
      : undefined;
    const notice = [
      ...harvestNotices(harvestStates),
      ...earlierParserNotices(harvestStates, 'record'),
    ].join(' ');
    return {
      source: d.source,
      sourceLabel: SOURCE_LABELS[d.source],
      sourceEntryId: d.sourceEntryId,
      referenceNumber: d.referenceNumber,
      unReferenceNumber: d.unReferenceNumber,
      entityType: d.entityType,
      primaryName: d.primaryName,
      program: d.program,
      legalBasis: d.legalBasis,
      designationDate: d.designationDate,
      ...(d.payload.lastUpdated ? { lastUpdated: d.payload.lastUpdated } : {}),
      aliases: d.payload.aliases,
      identifiers: d.payload.identifiers,
      addresses: d.payload.addresses,
      datesOfBirth: d.payload.datesOfBirth,
      nationalities: d.payload.nationalities,
      // A record stored before the group existed carries none.
      features: d.payload.features ?? [],
      ...(d.payload.parentCompanies?.length ? { parentCompanies: d.payload.parentCompanies } : {}),
      ...(d.payload.subsidiaries?.length ? { subsidiaries: d.payload.subsidiaries } : {}),
      ...(relationships !== undefined ? { relationships } : {}),
      ...(d.payload.statementOfReasons ? { statementOfReasons: d.payload.statementOfReasons } : {}),
      remarks: d.payload.remarks,
      ...(notice ? { notice } : {}),
      caveat: SCREENING_CAVEAT,
    };
  },
});
