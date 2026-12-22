/**
 * @fileoverview What every result over the sanctions lists says about a list
 * its last refresh left behind, one with no recorded harvest, one with nothing
 * stored, and one an earlier release harvested: on hits and on empty results,
 * after any other notice, and on the assembled `content[]` as well as
 * `structuredContent`. The states themselves are tabled in
 * `tests/services/source-harvest`; this file proves each surface carries them.
 * @module tests/tools/harvest-notices
 */

import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { designationResource } from '@/mcp-server/resources/definitions/designation.resource.js';
import { getDesignationTool } from '@/mcp-server/tools/definitions/get-designation.tool.js';
import { getEntityTool } from '@/mcp-server/tools/definitions/get-entity.tool.js';
import { listDesignationsTool } from '@/mcp-server/tools/definitions/list-designations.tool.js';
import { screenIdentifierTool } from '@/mcp-server/tools/definitions/screen-identifier.tool.js';
import { screenNameTool } from '@/mcp-server/tools/definitions/screen-name.tool.js';
import { traceOwnershipTool } from '@/mcp-server/tools/definitions/trace-ownership.tool.js';
import { CSL_SOURCE_CODES } from '@/services/screening/csl-ingest.js';
import { SOURCE_CODES, type SourceCode } from '@/services/screening/types.js';
import {
  DAY_1,
  DAY_2,
  EU_UNREAD,
  failed,
  harvested,
  OFAC_UNREAD,
  recordAsV080,
  recordRun,
  storeOnEach,
  UK_UNREAD,
  UN_UNREAD,
} from '../services/_harvests.js';
import { type SeededService, seededGlobalService } from '../services/_helpers.js';

/** The fixture entity with a parent, a child, and a name on the Consolidated list. */
const LEI = '5493001KJTIIGC8Y1R12';

const behind = (code: SourceCode) =>
  `${code} was last harvested 2026-12-01 and its latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.`;

let seeded: SeededService | undefined;
afterEach(async () => {
  await seeded?.cleanup();
  seeded = undefined;
});

/** The fixture mirror with an entry on every list, each one harvested in the last run. */
async function currentMirror(): Promise<SeededService['service']> {
  seeded = await seededGlobalService();
  await storeOnEach(seeded.service, CSL_SOURCE_CODES);
  await recordRun(seeded.service, DAY_1, 'complete', harvested(DAY_1));
  return seeded.service;
}

/** {@link currentMirror}, then a refresh that failed on `codes` alone. */
async function mirrorBehindOn(...codes: SourceCode[]): Promise<SeededService['service']> {
  const service = await currentMirror();
  await recordRun(service, DAY_2, 'error', [
    ...harvested(
      DAY_2,
      SOURCE_CODES.filter((code) => !codes.includes(code)),
    ),
    ...failed(...codes),
  ]);
  return service;
}

/** The fixture mirror as 0.8.0 left it: every list harvested, none by this release. */
async function mirrorFromV080(): Promise<SeededService['service']> {
  const service = await currentMirror();
  recordAsV080((await service.designations.raw()) as SqliteHandle, DAY_2, harvested(DAY_2));
  await service.designations.store.writeState({
    status: 'complete',
    mode: 'refresh',
    startedAt: DAY_2.start,
    completedAt: DAY_2.end,
  });
  return service;
}

type Result = Awaited<ReturnType<typeof runToolContract>>;

const textOf = (result: Result): string =>
  (result.content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('\n');

/**
 * A result's notice, having checked `content[]` ends on it as a blockquote of
 * the same text: Markdown escapes the underscores of a list code.
 */
function noticeOf(result: Result): string | undefined {
  expect(result.isError, textOf(result)).toBeFalsy();
  const { notice } = result.structuredContent as { notice?: string };
  const quoted = textOf(result).replaceAll('\\', '');
  if (notice) expect(quoted).toContain(`> ${notice}`);
  else expect(quoted).not.toMatch(/harvested|not searched/);
  return notice;
}

const readDesignation = (source: SourceCode, entryId: string) =>
  designationResource.handler(
    { source, entryId },
    createMockContext({ errors: designationResource.errors }) as Parameters<
      typeof designationResource.handler
    >[1],
  );

/** Every tool call over the lists that returns a hit, and one that returns none. */
const CALLS: [string, () => Promise<Result>][] = [
  [
    'screen_name hit',
    () => runToolContract(screenNameTool, { name: 'Katarina Beispiel', sources: ['eu'] }),
  ],
  [
    'screen_name empty',
    () => runToolContract(screenNameTool, { name: 'Zzqxwv Qqpzm', sources: ['eu'] }),
  ],
  [
    'screen_identifier empty',
    () => runToolContract(screenIdentifierTool, { value: 'ZZ99887766', sources: ['eu'] }),
  ],
  ['list_designations hit', () => runToolContract(listDesignationsTool, { sources: ['eu'] })],
  [
    'list_designations empty',
    () => runToolContract(listDesignationsTool, { sources: ['eu'], program: 'NOPE' }),
  ],
  [
    'get_designation',
    () => runToolContract(getDesignationTool, { source: 'eu', entryId: 'FX-3003' }),
  ],
  ['get_entity', () => runToolContract(getEntityTool, { lei: LEI })],
  ['trace_ownership', () => runToolContract(traceOwnershipTool, { lei: LEI, screenNodes: true })],
];

describe('a list its last refresh left behind', () => {
  it.each(CALLS)('is named last in the notice of %s', async (_case, call) => {
    await mirrorBehindOn('eu');
    const notice = noticeOf(await call());
    expect(notice?.endsWith(behind('eu'))).toBe(true);
    expect(notice?.split('last harvested')).toHaveLength(2);
  });

  it.each(CALLS)('is not mentioned by %s once every list is current', async (_case, call) => {
    await currentMirror();
    expect(noticeOf(await call()) ?? '').not.toMatch(/harvest|refresh/);
  });

  it('is named only to a call that covers it', async () => {
    await mirrorBehindOn('eu');
    const others = [
      await runToolContract(screenNameTool, { name: 'Mohammed Al-Testi', sources: ['un'] }),
      await runToolContract(screenIdentifierTool, { value: 'X1234567', sources: ['ofac_sdn'] }),
      await runToolContract(listDesignationsTool, { sources: ['un', 'uk'] }),
      await runToolContract(getDesignationTool, { source: 'un', entryId: 'FX-6006' }),
      // A trace that screens no node searched no list.
      await runToolContract(traceOwnershipTool, { lei: LEI }),
    ];
    expect(others.map(noticeOf)).toEqual(others.map(() => undefined));
  });

  it('is named on an identifier hit too', async () => {
    await mirrorBehindOn('ofac_sdn');
    const result = await runToolContract(screenIdentifierTool, { value: 'X1234567' });
    expect(result.structuredContent).toMatchObject({ hits: [{ sourceEntryId: 'FX-1001' }] });
    expect(noticeOf(result)).toBe(behind('ofac_sdn'));
  });
});

describe('the harvest notice beside the others', () => {
  it('follows a clamp and what the page means', async () => {
    await mirrorBehindOn('ofac_sdn', 'eu');
    const pastEnd = noticeOf(
      await runToolContract(screenNameTool, {
        name: 'Katarina Beispiel',
        sources: ['eu'],
        limit: 500,
        offset: 9,
      }),
    );
    expect(pastEnd).toMatch(/^Requested limit 500 clamped to 100 records\. Offset 9 is past the /);
    expect(pastEnd?.endsWith(` ${behind('eu')}`)).toBe(true);

    const listed = noticeOf(
      await runToolContract(listDesignationsTool, { sources: ['eu'], limit: 500, offset: 9 }),
    );
    expect(listed).toMatch(/^Requested limit 500 clamped to 100 records\. Offset 9 is past the /);
    expect(listed?.endsWith(` ${behind('eu')}`)).toBe(true);

    expect(
      noticeOf(
        await runToolContract(getDesignationTool, {
          source: 'ofac_sdn',
          entryId: 'FX-1001',
          relationshipsLimit: 500,
        }),
      ),
    ).toBe(`Requested limit 500 clamped to 100 records. ${behind('ofac_sdn')}`);

    expect(
      noticeOf(await runToolContract(traceOwnershipTool, { lei: LEI, limit: 500 })),
      'a trace that screened nothing',
    ).toBe('Requested limit 500 clamped to 100 records.');
    expect(
      noticeOf(
        await runToolContract(traceOwnershipTool, { lei: LEI, limit: 500, screenNodes: true }),
      ),
    ).toBe(
      'Requested limit 500 clamped to 100 records. ofac_sdn and eu were last harvested 2026-12-01 and their latest refresh did not complete, so entries added, changed, or removed since then may not be reflected here.',
    );
  });

  it('is left off a trace page that holds no node to screen', async () => {
    await mirrorBehindOn('eu');
    let cursor: string | undefined;
    const pages: { nodes: number; notice: string | undefined }[] = [];
    do {
      const result: Result = await runToolContract(traceOwnershipTool, {
        lei: LEI,
        screenNodes: true,
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      const page = result.structuredContent as { nextCursor?: string; nodes: unknown[] };
      pages.push({ nodes: page.nodes.length, notice: noticeOf(result) });
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages.some((page) => page.nodes === 0)).toBe(true);
    for (const { nodes, notice } of pages) {
      expect(notice).toBe(nodes > 0 ? behind('eu') : undefined);
    }
  });
});

describe('an empty identifier screen', () => {
  it('says no stored designation matched, in the notice and in the content heading', async () => {
    await currentMirror();
    const result = await runToolContract(screenIdentifierTool, { value: 'ZZ99887766' });
    expect(noticeOf(result)).toMatch(
      /^No stored designation on the selected lists publishes an identifier matching "ZZ99887766"/,
    );
    expect(textOf(result)).toContain('**No stored designation publishes a matching identifier.**');
  });
});

describe('a designation that is not found on a list that is not current', () => {
  const missing =
    'No eu designation with entry ID, reference number, or UN reference number "NOPE".';

  it.each([
    ['behind', () => mirrorBehindOn('eu'), behind('eu')],
    [
      'unrecorded',
      async () => {
        const service = await currentMirror();
        ((await service.designations.raw()) as SqliteHandle).exec('DELETE FROM source_harvest');
      },
      'eu has no recorded harvest of its own; the last refresh in which every list succeeded finished 2026-12-01.',
    ],
    [
      'not stored',
      async () => {
        const service = await currentMirror();
        ((await service.designations.raw()) as SqliteHandle).exec(
          "DELETE FROM designation WHERE source = 'eu'",
        );
      },
      'eu has no stored entries, so it was not searched.',
    ],
  ] as const)(
    'says so, and that the miss shows no delisting: %s',
    async (_state, arrange, says) => {
      await arrange();
      const message = `${missing} ${says} This miss does not show a delisting.`;
      const wire = await runToolContract(getDesignationTool, { source: 'eu', entryId: 'NOPE' });
      expect(wire.isError).toBe(true);
      expect(wire.structuredContent).toMatchObject({
        error: { message, data: { reason: 'designation_not_found' } },
      });
      expect(textOf(wire)).toContain(message);
      await expect(readDesignation('eu', 'NOPE')).rejects.toMatchObject({ message });
    },
  );

  it('keeps the bare message on a list that is current', async () => {
    await mirrorBehindOn('un');
    const wire = await runToolContract(getDesignationTool, { source: 'eu', entryId: 'NOPE' });
    expect(wire.structuredContent).toMatchObject({ error: { message: missing } });
    await expect(readDesignation('eu', 'NOPE')).rejects.toMatchObject({ message: missing });
  });
});

describe('sanctions://designation/{source}/{entryId}', () => {
  it('carries the tool’s notice, and no such key when there is nothing to say', async () => {
    await mirrorBehindOn('eu');
    expect(await readDesignation('eu', 'FX-3003')).toMatchObject({ notice: behind('eu') });
    expect(await readDesignation('un', 'FX-6006')).not.toHaveProperty('notice');
  });
});

describe('a list an earlier release harvested', () => {
  it('is named, with what its entries may lack, wherever those fields are shown', async () => {
    await mirrorFromV080();
    const unread: Partial<Record<SourceCode, string | undefined>> = {
      eu: EU_UNREAD,
      uk: UK_UNREAD,
      un: UN_UNREAD,
      ofac_sdn:
        'ofac_sdn was last harvested by an earlier version of this server, so document validity may be missing from its entries until its next successful refresh.',
      bis_el: undefined,
    };
    for (const [source, entryId] of [
      ['eu', 'FX-3003'],
      ['uk', 'FX-4004'],
      ['un', 'FX-6006'],
      ['ofac_sdn', 'FX-1001'],
      ['bis_el', 'HARVEST-1'],
    ] as const) {
      expect(noticeOf(await runToolContract(getDesignationTool, { source, entryId })), source).toBe(
        unread[source],
      );
      expect(((await readDesignation(source, entryId)) as { notice?: string }).notice, source).toBe(
        unread[source],
      );
    }

    const identifiers = `${OFAC_UNREAD} ${EU_UNREAD}`;
    expect(
      noticeOf(await runToolContract(screenIdentifierTool, { value: 'X1234567' })),
      'identifier hit',
    ).toBe(identifiers);
    expect(
      noticeOf(await runToolContract(screenIdentifierTool, { value: 'ZZ99887766' }))?.endsWith(
        identifiers,
      ),
      'identifier miss',
    ).toBe(true);
    expect(noticeOf(await runToolContract(getEntityTool, { lei: LEI }))).toBe(identifiers);
    expect(
      noticeOf(await runToolContract(traceOwnershipTool, { lei: LEI, screenNodes: true })),
    ).toBe(identifiers);
  });

  it('is named on a name screen whose page shows a name type that list may have left unmarked', async () => {
    await mirrorFromV080();
    const service = seeded?.service;
    const primaryName = async (source: SourceCode, entryId: string) =>
      (await service?.getDesignation(source, entryId))?.primaryName ?? '';
    for (const [source, entryId, unread] of [
      ['uk', 'FX-4004', UK_UNREAD],
      ['un', 'FX-6006', UN_UNREAD],
    ] as const) {
      const name = await primaryName(source, entryId);
      const hit = await runToolContract(screenNameTool, { name, sources: [source] });
      expect(noticeOf(hit), source).toBe(unread);
      // The mark changes no match, so a page without a hit from the list has nothing to say.
      const miss = await runToolContract(screenNameTool, {
        name: 'Zzqxwv Qqpzm',
        sources: [source],
      });
      expect(noticeOf(miss), source).not.toContain('earlier version');
    }
  });

  it('is not named where none of those fields is shown', async () => {
    await mirrorFromV080();
    const others = [
      await runToolContract(screenNameTool, { name: 'Katarina Beispiel' }),
      await runToolContract(listDesignationsTool, {}),
      await runToolContract(screenIdentifierTool, { value: '1234567', sources: ['uk', 'un'] }),
      await runToolContract(traceOwnershipTool, { lei: LEI }),
    ];
    expect(others.map(noticeOf)).toEqual(others.map(() => undefined));
  });

  it('follows the harvest notice for the same list', async () => {
    const service = await mirrorFromV080();
    await recordRun(service, { ...DAY_2, start: '2026-12-03T04:00:00.000Z' }, 'error', [
      ...harvested(
        DAY_2,
        SOURCE_CODES.filter((code) => code !== 'eu'),
      ),
      ...failed('eu'),
    ]);
    expect(
      noticeOf(await runToolContract(getDesignationTool, { source: 'eu', entryId: 'FX-3003' })),
    ).toBe(`${behind('eu').replace('2026-12-01', '2026-12-02')} ${EU_UNREAD}`);
  });
});
