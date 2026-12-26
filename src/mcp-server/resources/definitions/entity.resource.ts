/**
 * @fileoverview `sanctions://entity/{lei}` — read-only mirror of
 * sanctions_get_entity's GLEIF Level 1 payload (without the screening
 * cross-reference, which is tool-only). For clients that inject context by URI.
 * @module mcp-server/resources/definitions/entity.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { canonicalLei, LeiInputSchema } from '@/mcp-server/normalize-inputs.js';
import { GLEIF_NOT_LOADED_RECOVERY } from '@/mcp-server/tools/definitions/_shared.js';
import { leiChecksumValid } from '@/services/screening/lei-checksum.js';
import { getScreeningService } from '@/services/screening/screening-service.js';

export const entityResource = resource('sanctions://entity/{lei}', {
  name: 'sanctions-screening-mcp-server: entity',
  title: 'sanctions-screening-mcp-server: entity',
  description:
    'The GLEIF record of one company or other legal entity, by LEI: what sanctions_get_entity returns, without its screening against the lists, which only the tool runs.',
  mimeType: 'application/json',
  // A GLEIF record changes only when a refresh applies a GLEIF delta or load.
  // Private for the same reason as the designation resource.
  cacheHint: { ttlMs: 3_600_000, cacheScope: 'private' },
  params: z.object({
    lei: LeiInputSchema.describe('The 20-character GLEIF Legal Entity Identifier.'),
  }),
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
      recovery: GLEIF_NOT_LOADED_RECOVERY,
    },
  ],

  async handler(params, ctx) {
    const lei = canonicalLei(params.lei, 'sanctions://entity/{lei}', ctx);
    const svc = getScreeningService();
    // Readiness first, mirroring sanctions_get_entity, and gated on the GLEIF
    // mirror alone — the two mirrors sync independently.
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
    return entity;
  },
});
