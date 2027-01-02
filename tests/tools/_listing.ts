/**
 * @fileoverview Test helpers for `sanctions_list_designations`: one call through
 * its full contract with both surfaces, and a designation with only the fields a
 * case is about.
 * @module tests/tools/_listing
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect } from 'vitest';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import type {
  AddressRecord,
  IdentifierRecord,
  NormalizedDesignation,
} from '@/services/screening/types.js';

interface ListedRow {
  designationDate?: string;
  entityType: string;
  matchingAddresses?: AddressRecord[];
  matchingIdentifierCount?: number;
  matchingIdentifiers?: IdentifierRecord[];
  primaryName: string;
  program?: string;
  referenceNumber?: string;
  source: string;
  sourceEntryId: string;
  sourceLabel: string;
  sources: string[];
  unReferenceNumber?: string;
}

/** A successful call's structured output, its rows as `source:entryId`, and its rendered text. */
interface ListedResult {
  caveat: string;
  designations: ListedRow[];
  hasMore: boolean;
  ids: string[];
  nextOffset?: number;
  notice?: string;
  text: string;
  totalAvailable: number;
  totalCount: number;
}

/** Run `sanctions_list_designations` through its full contract and return both surfaces. */
export async function list(input: Record<string, unknown> = {}): Promise<ListedResult> {
  const result = await runToolContract(listDesignationsTool, input as never);
  expect(result.isError, JSON.stringify(result.structuredContent).slice(0, 500)).toBeFalsy();
  const structured = result.structuredContent as unknown as Omit<ListedResult, 'ids' | 'text'>;
  return {
    ...structured,
    ids: structured.designations.map((row) => `${row.source}:${row.sourceEntryId}`),
    text: result.content.map((block) => ('text' in block ? block.text : '')).join('\n'),
  };
}

/** Every page of a listing from offset 0, following `nextOffset`, `limit` rows at a time. */
export async function walk(input: Record<string, unknown>, limit: number): Promise<ListedResult[]> {
  const pages: ListedResult[] = [];
  for (let offset: number | undefined = 0; offset !== undefined; ) {
    const page: ListedResult = await list({ ...input, limit, offset });
    pages.push(page);
    offset = page.nextOffset;
  }
  return pages;
}

/** Build a designation with minimal boilerplate for targeted test cases. */
export function makeDesignation(
  overrides: Partial<NormalizedDesignation> &
    Pick<NormalizedDesignation, 'source' | 'sourceEntryId' | 'primaryName'>,
): NormalizedDesignation {
  const { payload, ...rest } = overrides;
  return {
    id: `${overrides.source}:${overrides.sourceEntryId}`,
    entityType: 'organization',
    ...rest,
    payload: {
      aliases: [],
      identifiers: [],
      addresses: [],
      datesOfBirth: [],
      nationalities: [],
      ...payload,
    },
  };
}

/** The payload of a designation that publishes only `identifiers`. */
export const withIdentifiers = (
  ...identifiers: IdentifierRecord[]
): NormalizedDesignation['payload'] => ({
  aliases: [],
  identifiers,
  addresses: [],
  datesOfBirth: [],
  nationalities: [],
});
