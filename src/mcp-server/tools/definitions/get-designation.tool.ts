/**
 * @fileoverview `sanctions_get_designation` — the full record for one sanctions
 * entry by source list + entry ID, published reference number, or (UK and EU)
 * the UN reference number the entry implements. The drill-in
 * after sanctions_screen_name surfaces a candidate: all aliases, identifiers,
 * addresses, dates/places of birth, nationalities, descriptive features, program,
 * legal basis, and designation date. Still a screening aid — the record is what
 * the source published, not a determination.
 * @module mcp-server/tools/definitions/get-designation.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampPageLimit, pageLimitSchema } from '@/mcp-server/normalize-inputs.js';
import { getScreeningService } from '@/services/screening/screening-service.js';
import { earlierParserNotices, harvestNotices } from '@/services/screening/source-harvest.js';
import {
  type DesignationRelationship,
  isOfacSource,
  SOURCE_CODES,
  SOURCE_LABELS,
  type SourceCode,
} from '@/services/screening/types.js';
import {
  CSL_ENTRY_ID_TEXT,
  designationNotFound,
  HARVEST_AND_PARSER_NOTICE_TEXT,
  identifierValueText,
  renderNotice,
  SCREENING_CAVEAT,
  ValiditySchema,
} from './_shared.js';

const RELATIONSHIPS_PAGE_LIMIT = 100;

export const getDesignationTool = tool('sanctions_get_designation', {
  title: 'sanctions-screening-mcp-server: get designation',
  description:
    "Fetch the full record for one sanctions designation by source list + entry ID, the list's published reference number, or, for a UK or EU designation, the UN reference number it implements — the drill-in after sanctions_screen_name or sanctions_screen_identifier surfaces a candidate, or the lookup for a reference a notice cites (UN QDe.004, EU EU.27.28, UK OFSI Group ID, or UN TAe.010 on the UK list). Returns all published aliases, identifiers (passport, national ID, tax and registration numbers, SWIFT/BIC codes, digital-currency addresses, vessel call signs, aircraft tail and serial numbers, phone and fax numbers, email addresses, websites; validity carries the mark OFAC or the EU puts on one it knows to be fraudulent, false, expired, lost, or revoked), addresses, dates and places of birth at the precision the source published, nationalities, descriptive features (a vessel's flag, type, and tonnage; an aircraft's model and operator; a title or gender on OFAC; a person's functions or roles on eu and un; sanctions notes; the UK measures imposed and designation source), sanctioning program, legal basis, designation date, the UN reference number a UK or EU designation implements, last-updated date (on uk and un), remarks, statement of reasons, parent companies, and subsidiaries (on uk), and paged bidirectional OFAC ProfileRelationship links (on ofac_sdn and ofac_consolidated). Values are as the source published them, but the server does not read every published field (document issue and expiry dates, for example), so a missing field does not show that the source omitted it. This is a screening aid — the designation record supports a compliance review, it is not itself a determination.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  // Result rows name the entry `sourceEntryId`; each two-word alias needs both case styles.
  inputAliases: {
    list: 'source',
    source_list: 'source',
    sourceList: 'source',
    sourceEntryId: 'entryId',
    source_entry_id: 'entryId',
  },
  input: z.object({
    source: z.enum(SOURCE_CODES).describe('Which source list the entry belongs to.'),
    entryId: z
      .string()
      .min(1)
      .describe(
        `The source list's own entry ID (the sourceEntryId from sanctions_screen_name), the reference number the list publishes for the entry (UN QDe.004, EU EU.27.28, UK OFSI Group ID 14196), or, on uk and eu, the UN reference number the entry implements (TAe.010). Matched trimmed and case-insensitive: entry ID first, then reference number, then UN reference number, then a UN reference number in another zero padding (LYi.28, LYi.028). ${CSL_ENTRY_ID_TEXT}`,
      ),
    relationshipsLimit: pageLimitSchema(
      RELATIONSHIPS_PAGE_LIMIT,
      50,
      'Maximum OFAC relationships to return in one page (ofac_sdn and ofac_consolidated only).',
    ),
    relationshipsOffset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based index of the first OFAC relationship to return (ofac_sdn and ofac_consolidated only). Re-call with the returned nextOffset to page through every relationship when hasMore is true; an offset past the end returns an empty page, not an error.',
      ),
  }),
  output: z.object({
    source: z.enum(SOURCE_CODES).describe('Source list the entry belongs to.'),
    sourceLabel: z.string().describe('Human-readable name of the source list.'),
    sourceEntryId: z.string().describe(`The source list's own entry ID. ${CSL_ENTRY_ID_TEXT}`),
    referenceNumber: z
      .string()
      .optional()
      .describe(
        "The list's published reference number (UN, EU, UK OFSI Group ID); absent when the list publishes none for the entry. OFAC publishes none — its entry ID is its published number.",
      ),
    unReferenceNumber: z
      .string()
      .optional()
      .describe(
        "The UN reference number this UK or EU designation implements, as the list publishes it; absent when it publishes none. Never corrected: it can differ from the UN list's own in case or padding, name no current UN listing, or be carried by two designations — a link to check against the un record, not proof of identity.",
      ),
    entityType: z
      .enum(['person', 'organization', 'vessel', 'aircraft', 'unknown'])
      .describe('Entity classification as published.'),
    primaryName: z.string().describe('Primary published name.'),
    program: z.string().optional().describe('Sanctioning program / regime, when published.'),
    legalBasis: z
      .string()
      .optional()
      .describe(
        "Statutory / regulatory basis as the list publishes it — OFAC's legal-basis references, the EU regulation title, the UK regime's regulations — several joined with '; '. Absent when unpublished; the UN list publishes none.",
      ),
    designationDate: z
      .string()
      .optional()
      .describe(
        "Designation date in YYYY-MM-DD when known to day precision, or published date text otherwise; absent when unpublished. An OFAC party's date can differ between its ofac_sdn and ofac_consolidated records.",
      ),
    lastUpdated: z
      .string()
      .optional()
      .describe(
        'When the list last updated this record, in YYYY-MM-DD when known to day precision, or published date text otherwise (uk and un only, the latest date where un prints several; absent when unpublished or on any other list).',
      ),
    aliases: z
      .array(
        z
          .object({
            name: z.string().describe('Alias as published.'),
            nameType: z
              .enum(['primary', 'aka', 'fka', 'low-quality-aka'])
              .describe(
                'Alias provenance: a.k.a., f.k.a., or a low-quality a.k.a. The EU list notes a weak or former name in remarks instead, so an EU aka can be either.',
              ),
          })
          .describe('One published alias.'),
      )
      .describe('All published aliases / name variants.'),
    identifiers: z
      .array(
        z
          .object({
            type: z
              .string()
              .describe(
                'Identifier category as the source labels it (e.g. Passport, National ID, SWIFT/BIC, Digital Currency Address - XBT). Contact details are labelled alike on every list that publishes them: Website, Email Address, Phone Number, Fax Number.',
              ),
            value: z
              .string()
              .describe('Identifier value exactly as published, letter case included.'),
            country: z.string().optional().describe('Issuing country/authority, when published.'),
            validity: ValiditySchema,
          })
          .describe('One structured identifier.'),
      )
      .describe(
        'Published identifiers: identity documents (passport, national ID, tax, registration) and, where the source publishes them, SWIFT/BIC codes, digital-currency addresses, vessel call signs, aircraft tail and serial numbers, phone and fax numbers, email addresses, and websites.',
      ),
    addresses: z
      .array(
        z
          .object({
            full: z.string().describe('Single-line rendering of the address.'),
            country: z.string().optional().describe('Country, when published.'),
          })
          .describe('One published address.'),
      )
      .describe('Published addresses.'),
    datesOfBirth: z
      .array(
        z
          .object({
            date: z
              .string()
              .optional()
              .describe(
                'Date of birth in ISO 8601 at the precision the source published: YYYY-MM-DD, YYYY-MM, or YYYY. A range is an interval whose ends keep their own precision (1955/1957); an open end is .. (../1980). A value with no ISO form is kept as published.',
              ),
            circa: z
              .literal(true)
              .optional()
              .describe(
                'Present when the source flags the date as approximate; never without date.',
              ),
            place: z.string().optional().describe('Place of birth, when published.'),
          })
          .describe('One date/place of birth.'),
      )
      .describe('Published dates and places of birth (persons).'),
    nationalities: z.array(z.string()).describe('Published nationalities / citizenships.'),
    features: z
      .array(
        z
          .object({
            type: z
              .string()
              .describe(
                "The source's own label for the value, verbatim (e.g. Vessel Flag, VESSEL TYPE, Secondary sanctions risk:, CurrentBelievedFlagOfShip; function on eu and DESIGNATION on un both name a role or office).",
              ),
            value: z
              .string()
              .describe(
                'The value as published; a date is ISO 8601 at the precision the source published.',
              ),
            circa: z
              .literal(true)
              .optional()
              .describe('Present when the source flags a date value as approximate.'),
          })
          .describe('One published descriptive value.'),
      )
      .describe(
        "Values the source publishes to describe the party rather than identify it, in published order: OFAC's vessel flag, type, and tonnage, aircraft model and operator, title, gender, and sanctions notes; the EU list's functions, in each language it writes them; the UN list's roles or offices; the UK list's designation source and measures imposed (DesignationSource, SanctionsImposed), then its ship details. Empty when the source publishes none of these. Screening never matches on them.",
      ),
    parentCompanies: z
      .array(z.string())
      .optional()
      .describe(
        'Published parent companies as trimmed strings in document order (UK Sanctions List only; omitted when absent or on non-UK lists).',
      ),
    subsidiaries: z
      .array(z.string())
      .optional()
      .describe(
        'Published subsidiaries as trimmed strings in document order (UK Sanctions List only; omitted when absent or on non-UK lists).',
      ),
    relationships: z
      .array(
        z
          .object({
            direction: z
              .enum(['from', 'to'])
              .describe(
                "Direction relative to this entry: 'from' when this entry is OFAC's From-ProfileID (outgoing), 'to' when this entry is To-ProfileID (incoming).",
              ),
            type: z.string().describe("OFAC's published RelationType label verbatim."),
            entryId: z
              .string()
              .describe("The related designation's entry ID on the same OFAC list."),
            name: z.string().describe("The related designation's primary published name."),
            former: z
              .boolean()
              .describe('True when OFAC flags the relationship as former (Former="true").'),
          })
          .describe('One OFAC ProfileRelationship link to another designation on the same list.'),
      )
      .optional()
      .describe(
        'Published OFAC ProfileRelationship links for this page (ofac_sdn and ofac_consolidated only; empty array when none; omitted on non-OFAC lists). Ordered by direction (from before to), former (false before true), type, entry ID, and relationship ID.',
      ),
    statementOfReasons: z
      .string()
      .optional()
      .describe(
        'Official statement of reasons for designation, distinct from free-text remarks (UK Sanctions List only; omitted when absent or on non-UK lists).',
      ),
    remarks: z
      .string()
      .optional()
      .describe(
        'Free-form remarks published by the source, when present. On eu, the remark on the entity, then the notes the list prints on single names ("low quality alias", "formerly known as"), each distinct text once and separated by a line break; a name note does not say which alias it describes. EU remarks on documents, addresses, birth details, and citizenships are not read.',
      ),
    caveat: z
      .string()
      .describe(
        'Decision-support caveat — this is a screening aid, not a compliance determination.',
      ),
  }),
  enrichment: {
    relationshipsTotal: z
      .number()
      .optional()
      .describe(
        'Total OFAC relationships for this designation across all pages (ofac_sdn and ofac_consolidated only; omitted on non-OFAC lists).',
      ),
    hasMore: z
      .boolean()
      .optional()
      .describe(
        'True when more OFAC relationships exist beyond this page — re-call with nextOffset (ofac_sdn and ofac_consolidated only; omitted on non-OFAC lists).',
      ),
    nextOffset: z
      .number()
      .optional()
      .describe('The relationshipsOffset to request next. Present only when hasMore is true.'),
    notice: z
      .string()
      .optional()
      .describe(
        `Guidance when relationshipsOffset sits past the end of the relationship list, or when relationshipsLimit was clamped. ${HARVEST_AND_PARSER_NOTICE_TEXT}`,
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'designation_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No designation in the given source has that entry ID, reference number, or UN reference number (in any zero padding) in the mirror.',
      recovery:
        'Verify the source and entryId via sanctions_screen_name, which returns the exact sourceEntryId for each hit; for a UN reference number on a source other than un, look it up with source un to get the party to screen.',
    },
    {
      reason: 'reference_ambiguous',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The entry ID is a reference number or UN reference number more than one designation in the source carries.',
      recovery:
        'Call again with one of the sourceEntryIds this error names; each one identifies a single designation.',
    },
    {
      reason: 'mirror_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The sanctions mirror has never completed an initial sync.',
      retryable: true,
      recovery: 'Run the mirror:init lifecycle script to load the sanctions lists, then retry.',
    },
  ],

  async handler(input, ctx) {
    const svc = getScreeningService();
    if (!(await svc.sanctionsReady())) {
      throw ctx.fail('mirror_not_ready', 'The local sanctions mirror is not yet populated.');
    }

    const harvestStates = await svc.harvestStates([input.source]);
    const lookup = await svc.resolveDesignation(input.source as SourceCode, input.entryId);
    if (lookup.kind === 'ambiguous') {
      const held =
        lookup.key === 'referenceNumber'
          ? `Reference number "${input.entryId.trim()}" is published by`
          : `UN reference number "${input.entryId.trim()}" is carried by`;
      throw ctx.fail(
        'reference_ambiguous',
        `${held} ${lookup.sourceEntryIds.length} ${input.source} designations: ${lookup.sourceEntryIds.join(', ')}.`,
        { sourceEntryIds: lookup.sourceEntryIds },
      );
    }
    if (lookup.kind === 'not_found') {
      const { message, data } = designationNotFound(input.source, input.entryId, harvestStates);
      throw ctx.fail('designation_not_found', message, data);
    }

    const d = lookup.designation;
    let relationships: DesignationRelationship[] | undefined;
    const notices: string[] = [];

    if (isOfacSource(d.source)) {
      const limit = clampPageLimit(
        input.relationshipsLimit,
        RELATIONSHIPS_PAGE_LIMIT,
        'sanctions_get_designation',
        ctx,
        notices,
      );
      const page = await svc.getDesignationRelationships(d.source, d.sourceEntryId, {
        limit,
        offset: input.relationshipsOffset,
      });
      const hasMore = input.relationshipsOffset + page.relationships.length < page.total;
      ctx.enrich({
        relationshipsTotal: page.total,
        hasMore,
        ...(hasMore ? { nextOffset: input.relationshipsOffset + page.relationships.length } : {}),
      });
      if (input.relationshipsOffset >= page.total && page.total > 0) {
        notices.push(
          `Offset ${input.relationshipsOffset} is past the end of this designation's relationships, which holds ${page.total} relationship(s). Re-request from relationshipsOffset 0 and page forward with nextOffset.`,
        );
      }
      relationships = page.relationships;
    }
    notices.push(
      ...harvestNotices(harvestStates),
      ...earlierParserNotices(harvestStates, 'record'),
    );
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      source: d.source,
      sourceLabel: SOURCE_LABELS[d.source],
      sourceEntryId: d.sourceEntryId,
      ...(d.referenceNumber ? { referenceNumber: d.referenceNumber } : {}),
      ...(d.unReferenceNumber ? { unReferenceNumber: d.unReferenceNumber } : {}),
      entityType: d.entityType,
      primaryName: d.primaryName,
      ...(d.program ? { program: d.program } : {}),
      ...(d.legalBasis ? { legalBasis: d.legalBasis } : {}),
      ...(d.designationDate ? { designationDate: d.designationDate } : {}),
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
      ...(d.payload.remarks ? { remarks: d.payload.remarks } : {}),
      caveat: SCREENING_CAVEAT,
    };
  },

  // Every string the list publishes passes through escapeMarkdownInline here, never
  // in the handler, so content[] reads back what structuredContent carries as
  // published: an alias opening "7. " stays one list item, a remark line opening
  // "# " stays in the remark. A joined list is escaped as one string.
  format: (r) => {
    const esc = escapeMarkdownInline;
    const lines = [`# ${esc(r.primaryName)}`, ''];
    lines.push(
      `**List:** ${r.sourceLabel} (\`${r.source}\`) | **Entry ID:** ${esc(r.sourceEntryId)}${r.referenceNumber ? ` | **Reference:** ${esc(r.referenceNumber)}` : ''}${r.unReferenceNumber ? ` | **UN reference:** ${esc(r.unReferenceNumber)}` : ''}`,
    );
    lines.push(`**Type:** ${r.entityType}`);
    if (r.program) lines.push(`**Program:** ${esc(r.program)}`);
    if (r.legalBasis) lines.push(`**Legal basis:** ${esc(r.legalBasis)}`);
    if (r.designationDate) lines.push(`**Designated:** ${esc(r.designationDate)}`);
    if (r.lastUpdated) lines.push(`**Last updated:** ${esc(r.lastUpdated)}`);

    if (r.aliases.length > 0) {
      lines.push('\n## Aliases');
      for (const a of r.aliases) lines.push(`- ${esc(a.name)} (${a.nameType})`);
    }
    if (r.identifiers.length > 0) {
      lines.push('\n## Identifiers');
      for (const i of r.identifiers) {
        lines.push(`- **${esc(i.type)}:** ${esc(identifierValueText(i))}`);
      }
    }
    if (r.addresses.length > 0) {
      lines.push('\n## Addresses');
      // A normalized address renders its country as its last component; name the
      // country separately only when it is not that component.
      for (const a of r.addresses) {
        const inFull = a.full === a.country || a.full.endsWith(`, ${a.country}`);
        lines.push(`- ${esc(a.full)}${a.country && !inFull ? ` — ${esc(a.country)}` : ''}`);
      }
    }
    if (r.datesOfBirth.length > 0) {
      lines.push('\n## Dates of birth');
      // Render only what the entry publishes: a source that lists dates and places
      // separately yields date-only and place-only entries.
      for (const d of r.datesOfBirth) {
        if (d.date) {
          lines.push(
            `- ${d.circa ? 'circa ' : ''}${esc(d.date)}${d.place ? ` at ${esc(d.place)}` : ''}`,
          );
        } else if (d.place) lines.push(`- Born in ${esc(d.place)}`);
      }
    }
    if (r.nationalities.length > 0)
      lines.push(`\n**Nationalities:** ${esc(r.nationalities.join(', '))}`);
    if (r.features.length > 0) {
      lines.push('\n## Features');
      // An OFAC label can carry its own closing punctuation (`Secondary sanctions risk:`).
      for (const f of r.features) {
        const label = /[:-]$/.test(f.type) ? f.type : `${f.type}:`;
        lines.push(`- **${esc(label)}** ${f.circa ? 'circa ' : ''}${esc(f.value)}`);
      }
    }
    if (r.parentCompanies && r.parentCompanies.length > 0) {
      lines.push('\n## Parent companies');
      for (const parent of r.parentCompanies) lines.push(`- ${esc(parent)}`);
    }
    if (r.subsidiaries && r.subsidiaries.length > 0) {
      lines.push('\n## Subsidiaries');
      for (const sub of r.subsidiaries) lines.push(`- ${esc(sub)}`);
    }
    if (r.relationships && r.relationships.length > 0) {
      lines.push('\n## Relationships\n\nDirection: subject — relationship → object.\n');
      // OFAC reads a link From, type, To; an incoming one has the linked entry as its subject.
      for (const rel of r.relationships) {
        const peer = `${esc(rel.name)} (entry ${esc(rel.entryId)}${rel.former ? ', former' : ''})`;
        lines.push(
          rel.direction === 'from'
            ? `- this entry — **${esc(rel.type)}** → ${peer}`
            : `- ${peer} — **${esc(rel.type)}** → this entry`,
        );
      }
    }
    if (r.statementOfReasons) {
      lines.push(`\n## Statement of reasons\n\n${esc(r.statementOfReasons)}`);
    }
    if (r.remarks) lines.push(`\n**Remarks:** ${esc(r.remarks)}`);
    lines.push(`\n> ${r.caveat}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
